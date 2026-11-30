import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import { createSong } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { diagnosticErrors, loadProject } from '../model/project.js';
import { compactSong, writeCompactSong } from './compact-song.js';

let root: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'field-compact-'));
  init({ dir: root, name: 'album' });
  createSong(root, 'creek');
  const path = join(root, '..', `field-compact-${Date.now()}.wav`);
  writeWavFloat32(path, 48000, [new Float32Array(4800).fill(0.5)]);
  try {
    await importAsset(root, 'creek', path, 'riff');
  } finally {
    rmSync(path, { force: true });
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const tracks = () => new Map(loadProject(root).songs.find((s) => s.name === 'creek')!.tracks.map((t) => [t.data.name, t.data]));

describe('writeCompactSong', () => {
  it('writes a package that reads back as the song, with the output placing each top track', () => {
    writeCompactSong(root, 'creek', {
      tracks: { keys: ['inputs:', '  - track: hook'], hook: ['inputs:', '  - audio: riff'], bass: 'inputs: []\n' },
    });
    const project = loadProject(root);
    expect(diagnosticErrors(project.diagnostics)).toEqual([]);
    expect(project.songs.map((s) => s.dir)).toEqual(['songs/creek.field']);
    const read = tracks();
    expect(read.get('keys')).toMatchObject({ inputs: [expect.objectContaining({ track: 'hook' })] });
    expect(read.get('hook')!.inputs).toEqual([expect.objectContaining({ audio: 'riff' })]);
    expect(read.get('master')!.inputs.map((e) => e.track)).toEqual(['keys', 'bass']);
  });

  it('replaces the YAML of an earlier write and keeps its audio', () => {
    writeCompactSong(root, 'creek', { tracks: { a: ['inputs:', '  - audio: riff'] } });
    writeCompactSong(root, 'creek', { tracks: { b: ['inputs:', '  - audio: riff'] } });
    expect([...tracks().keys()].sort()).toEqual(['b', 'master']);
    expect(existsSync(join(root, 'songs/creek.field/audio/riff/riff.wav'))).toBe(true);
  });

  it('writes other files as they are', () => {
    writeCompactSong(root, 'creek', { files: { 'notes/hum.yaml': ['notes:', '  - at: 0', '    length: 480', '    note: 60'] } });
    expect(loadProject(root).songs[0]!.parts.has('hum')).toBe(true);
  });

  it('refuses a song with errors', () => {
    expect(() => writeCompactSong(root, 'creek', { tracks: { a: ['inputs:', '  - audio: nothing'] } })).toThrow(/doesn't load/);
  });
});

describe('compactSong', () => {
  it("reports a track file's diagnostics at the package's path", () => {
    const { project } = compactSong(root, 'creek', { tracks: { a: ['inputs:', '  - audio: 3'] } });
    expect(diagnosticErrors(project.diagnostics)).toContainEqual(expect.objectContaining({ file: 'songs/creek.field/tracks/a.yaml' }));
  });

  it('reads the song without writing it', () => {
    const { song } = compactSong(root, 'creek', { tracks: { a: ['inputs:', '  - audio: riff'] } });
    expect(song.tracks.map((t) => t.data.name)).toEqual(['a', 'master']);
    expect([...tracks().keys()]).toEqual(['master']);
  });
});
