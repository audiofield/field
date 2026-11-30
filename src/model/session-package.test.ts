import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { check } from '../commands/check.js';
import { createSong, createTrack } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { buildGraph } from '../graph/graph.js';
import { compactSong } from '../testing/compact-song.js';
import { loadProject } from './project.js';

// The Field app saves a session as songs/<slug>.field/, a package iOS
// shows as one item, beside app state field-cli doesn't read.

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-session-'));
  init({ dir: root, name: 'album' });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function sessionSong(name: string): string {
  return createSong(root, name);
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

  it("names the package's directory when song.yaml's name doesn't match its slug", async () => {
    const dir = sessionSong('creek');
    renameSync(dir, join(root, 'songs', 'brook.field'));
    const result = await check(root);
    expect(result.diagnostics.map((d) => d.message)).toContain('name "creek" must match directory "brook.field"');
  });

  it('writes new tracks and imports into the package a song lives in', async () => {
    const dir = sessionSong('creek');
    createTrack(root, 'creek', 'bass');
    expect(existsSync(join(dir, 'tracks', 'bass', 'track.yaml'))).toBe(true);
    const source = join(root, '..', `field-session-src-${Date.now()}.wav`);
    writeFileSync(source, 'not really audio');
    try {
      const result = await importAsset(root, 'creek', source, 'riff');
      expect(existsSync(join(dir, result.file))).toBe(true);
      expect(loadProject(root).songs[0]!.assets?.data.assets.map((a) => a.name)).toEqual(['riff']);
    } finally {
      rmSync(source, { force: true });
    }
    expect(existsSync(join(root, 'songs', 'creek'))).toBe(false);
  });

  it('refuses to create a song a session package already holds', () => {
    sessionSong('creek');
    expect(() => createSong(root, 'creek')).toThrow('already exists');
  });

  it(".snapshots/ goes in the project's .gitignore", () => {
    expect(readFileSync(join(root, '.gitignore'), 'utf8').split('\n')).toContain('.snapshots/');
  });
});

describe('markers', () => {
  // A song's markers, as the compact texts the tests write them in, which
  // the loader validates whichever files hold them.
  beforeEach(() => {
    createSong(root, 'creek');
  });

  it('accepts named and unnamed markers in absolute samples', () => {
    const { project, song } = compactSong(root, 'creek', { markers: 'markers:\n  - at: 0\n  - at: 96000\n    name: Chorus\n' });
    expect(project.diagnostics).toEqual([]);
    expect(song.markers?.data.markers).toEqual([{ at: 0 }, { at: 96000, name: 'Chorus' }]);
  });

  it('reports a marker that is not at a whole sample', () => {
    const { project } = compactSong(root, 'creek', { markers: 'markers:\n  - { at: 1.5 }\n' });
    expect(project.diagnostics[0]!.file).toBe('songs/creek.field/markers.yaml');
  });
});

describe('artwork.jpg', () => {
  it('passes with a JPEG and without the file', async () => {
    createSong(root, 'creek');
    expect((await check(root)).ok).toBe(true);
    writeFileSync(join(root, 'songs/creek.field/artwork.jpg'), Buffer.concat([JPEG_HEAD, Buffer.alloc(64)]));
    expect((await check(root)).ok).toBe(true);
  });

  it('fails, naming the file, when artwork.jpg is not a JPEG', async () => {
    createSong(root, 'creek');
    writeFileSync(join(root, 'songs/creek.field/artwork.jpg'), Buffer.from('\x89PNG\r\n\x1a\n'));
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([
      { file: 'songs/creek.field/artwork.jpg', message: "is not a JPEG — the song's image must be one, or remove the file" },
    ]);
  });

  it('fails on an empty artwork.jpg and on a directory of that name', async () => {
    createSong(root, 'creek');
    writeFileSync(join(root, 'songs/creek.field/artwork.jpg'), '');
    expect((await check(root)).ok).toBe(false);
    rmSync(join(root, 'songs/creek.field/artwork.jpg'));
    mkdirSync(join(root, 'songs/creek.field/artwork.jpg'));
    expect((await check(root)).ok).toBe(false);
  });
});
