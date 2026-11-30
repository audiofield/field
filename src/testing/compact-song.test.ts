import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import { createSong } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { diagnosticErrors, loadProject } from '../model/project.js';
import { Unwritable } from '../package/write.js';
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

  it('pins audio whose bytes it is given, and takes them out again when it refuses the song', () => {
    const path = join(root, '..', `field-compact-hum-${Date.now()}.wav`);
    writeWavFloat32(path, 48000, [new Float32Array(480).fill(0.25)]);
    const bytes = readFileSync(path);
    rmSync(path);
    const assets = [
      'assets:',
      '  - name: hum',
      '    file: audio/hum/hum.wav',
      `    sha256: ${createHash('sha256').update(bytes).digest('hex')}`,
      `    bytes: ${bytes.length}`,
      '    sample_rate: 48000',
      '    bit_depth: 32',
      '    channels: 1',
      '    frames: 480',
    ];
    const wav = join(root, 'songs/creek.field/audio/hum/hum.wav');
    expect(() =>
      writeCompactSong(root, 'creek', { assets, tracks: { a: ['inputs:', '  - audio: nothing'] }, files: { 'audio/hum/hum.wav': bytes } }),
    ).toThrow(/doesn't load/);
    expect(existsSync(wav)).toBe(false);
    writeCompactSong(root, 'creek', { assets, tracks: { a: ['inputs:', '  - audio: hum'] }, files: { 'audio/hum/hum.wav': bytes } });
    expect(readFileSync(wav)).toEqual(bytes);
    expect(diagnosticErrors(loadProject(root).diagnostics)).toEqual([]);
    expect(tracks().get('a')!.inputs).toEqual([expect.objectContaining({ audio: 'hum' })]);
  });

  it("puts back the audio it was given when the writer can't hold the song", () => {
    const riff = join(root, 'songs/creek.field/audio/riff/riff.wav');
    const was = readFileSync(riff);
    const louder = Buffer.from(was);
    louder.writeUInt8((louder.readUInt8(louder.length - 1) + 1) % 256, louder.length - 1);
    // An output with a time of its own, which a package's output can't hold.
    expect(() =>
      writeCompactSong(root, 'creek', {
        tracks: { master: ['time:', '  tempo:', '    - { at: 0, bpm: 90 }', 'inputs: []'] },
        files: { 'audio/riff/riff.wav': louder, 'audio/hum/hum.wav': was },
      }),
    ).toThrow(Unwritable);
    expect(readFileSync(riff)).toEqual(was);
    expect(existsSync(join(root, 'songs/creek.field/audio/hum/hum.wav'))).toBe(false);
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
