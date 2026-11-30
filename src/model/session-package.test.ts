import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { check } from '../commands/check.js';
import { scaffoldSong, createTrack } from '../commands/create.js';
import { chooseVariant, generateVariants } from '../commands/generate.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { chooseTake, recordNodeFor } from '../commands/land.js';
import { buildGraph } from '../graph/graph.js';
import { loadProject } from './project.js';

// The Field app saves a session as songs/<slug>.field/, a package iOS
// shows as one item, beside app state Field doesn't read.

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-session-'));
  init({ dir: root, name: 'album' });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function sessionSong(name: string): string {
  scaffoldSong(root, name);
  const dir = join(root, 'songs', `${name}.field`);
  renameSync(join(root, 'songs', name), dir);
  return dir;
}

const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

describe('session packages', () => {
  it('reads songs/<slug>.field as the song <slug>, under labels that spell the slug', async () => {
    sessionSong('creek');
    const result = await check(root);
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);

    const project = loadProject(root);
    expect(project.songs.map((s) => [s.name, s.dir, s.pkg])).toEqual([['creek', 'songs/creek.field', 'songs/creek']]);
    expect(buildGraph(project).nodes.has('//songs/creek/track:master')).toBe(true);
  });

  it("ignores the app's own state: app.yaml and the undo history in .history/", async () => {
    const dir = sessionSong('creek');
    writeFileSync(join(dir, 'app.yaml'), 'version: 16\nhistory_step: 11656FE8\nanything: [the app keeps]\n');
    mkdirSync(join(dir, '.history', 'device', 'files'), { recursive: true });
    writeFileSync(join(dir, '.history', 'device', '000001.ndjson'), '{not yaml at all\n');
    writeFileSync(join(dir, '.history', 'device', 'stray.yaml'), ': : not yaml');
    expect((await check(root)).ok).toBe(true);
  });

  it('refuses a song held both as a directory and as a session package', async () => {
    scaffoldSong(root, 'creek');
    sessionSong('creek-copy');
    renameSync(join(root, 'songs', 'creek-copy.field'), join(root, 'songs', 'creek.field'));
    writeFileSync(join(root, 'songs', 'creek.field', 'song.yaml'), 'name: creek\ntime:\n  tempo:\n    - at: 0\n      bpm: 120\n  meter:\n    - at: 0\n      numerator: 4\n      denominator: 4\n');
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((d) => d.message)).toContain(
      'songs/creek and songs/creek.field are both the song "creek" — keep one',
    );
  });

  it('refuses to write into a song held both as a directory and as a session package', async () => {
    scaffoldSong(root, 'creek');
    mkdirSync(join(root, 'songs', 'creek.field', 'tracks'), { recursive: true });
    writeFileSync(join(root, 'songs', 'creek.field', 'song.yaml'), readFileSync(join(root, 'songs', 'creek', 'song.yaml')));
    const ambiguous = 'songs/creek and songs/creek.field are both the song "creek" — keep one';
    const source = join(root, '..', `field-session-src-${Date.now()}.wav`);
    writeFileSync(source, 'not really audio');
    try {
      expect(() => createTrack(root, 'creek', 'bass')).toThrow(ambiguous);
      await expect(importAsset(root, 'creek', source, 'riff')).rejects.toThrow(ambiguous);
      await expect(
        generateVariants(root, 'line', { song: 'creek', seed: 1, variants: 1, text: 'hello' }),
      ).rejects.toThrow(ambiguous);
      await expect(chooseVariant(root, 'line', { song: 'creek', variant: 1 })).rejects.toThrow(ambiguous);
      await expect(chooseTake(root, 'creek', 'vox', 'take-1')).rejects.toThrow(ambiguous);
      expect(() => recordNodeFor(loadProject(root), '//songs/creek/track:master')).toThrow(ambiguous);
    } finally {
      rmSync(source, { force: true });
    }
    for (const dir of ['songs/creek', 'songs/creek.field']) {
      expect(existsSync(join(root, dir, 'tracks', 'bass.yaml'))).toBe(false);
      expect(existsSync(join(root, dir, 'audio', 'line'))).toBe(false);
      expect(existsSync(join(root, dir, 'assets.yaml'))).toBe(false);
    }
  });

  it("names the package's directory when song.yaml's name doesn't match its slug", async () => {
    const dir = sessionSong('creek');
    renameSync(dir, join(root, 'songs', 'brook.field'));
    const result = await check(root);
    expect(result.diagnostics.map((d) => d.message)).toContain('name "creek" must match directory "brook.field"');
  });

  it('writes new tracks and imports into the package a song lives in', async () => {
    const dir = sessionSong('creek');
    createTrack(root, 'creek', 'bass');
    expect(existsSync(join(dir, 'tracks', 'bass.yaml'))).toBe(true);
    const source = join(root, '..', `field-session-src-${Date.now()}.wav`);
    writeFileSync(source, 'not really audio');
    try {
      const result = await importAsset(root, 'creek', source, 'riff');
      expect(existsSync(join(dir, result.file))).toBe(true);
      expect(loadProject(root).songs[0]!.assets?.path).toBe('songs/creek.field/assets.yaml');
    } finally {
      rmSync(source, { force: true });
    }
    expect(existsSync(join(root, 'songs', 'creek'))).toBe(false);
  });

  it('refuses to create a song a session package already holds', () => {
    sessionSong('creek');
    expect(() => scaffoldSong(root, 'creek')).toThrow('already exists');
  });

  it(".snapshots/ goes in the project's .gitignore", () => {
    expect(readFileSync(join(root, '.gitignore'), 'utf8').split('\n')).toContain('.snapshots/');
  });
});

describe('markers.yaml', () => {
  it('accepts named and unnamed markers in absolute samples', async () => {
    scaffoldSong(root, 'creek');
    writeFileSync(join(root, 'songs/creek/markers.yaml'), 'markers:\n  - at: 0\n  - at: 96000\n    name: Chorus\n');
    const result = await check(root);
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
    expect(loadProject(root).songs[0]!.markers?.data.markers).toEqual([{ at: 0 }, { at: 96000, name: 'Chorus' }]);
  });

  it('reports a marker that is not at a whole sample', async () => {
    scaffoldSong(root, 'creek');
    writeFileSync(join(root, 'songs/creek/markers.yaml'), 'markers:\n  - { at: 1.5 }\n');
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]!.file).toBe('songs/creek/markers.yaml');
  });
});

describe('artwork.jpg', () => {
  it('passes with a JPEG and without the file', async () => {
    scaffoldSong(root, 'creek');
    expect((await check(root)).ok).toBe(true);
    writeFileSync(join(root, 'songs/creek/artwork.jpg'), Buffer.concat([JPEG_HEAD, Buffer.alloc(64)]));
    expect((await check(root)).ok).toBe(true);
  });

  it('fails, naming the file, when artwork.jpg is not a JPEG', async () => {
    scaffoldSong(root, 'creek');
    writeFileSync(join(root, 'songs/creek/artwork.jpg'), Buffer.from('\x89PNG\r\n\x1a\n'));
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([
      { file: 'songs/creek/artwork.jpg', message: "is not a JPEG — the song's image must be one, or remove the file" },
    ]);
  });

  it('fails on an empty artwork.jpg and on a directory of that name', async () => {
    scaffoldSong(root, 'creek');
    writeFileSync(join(root, 'songs/creek/artwork.jpg'), '');
    expect((await check(root)).ok).toBe(false);
    rmSync(join(root, 'songs/creek/artwork.jpg'));
    mkdirSync(join(root, 'songs/creek/artwork.jpg'));
    expect((await check(root)).ok).toBe(false);
  });
});
