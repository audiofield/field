import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import { check } from '../commands/check.js';
import { createTrack } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { loadProject } from '../model/project.js';
import { addPackageInsert } from './edit.js';

// The edits Field makes to a song package write only the files they
// change, in the app's own shapes.

let root: string;
let pkg: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-package-edit-'));
  init({ dir: root, name: 'album' });
  pkg = join(root, 'songs', 'creek.field');
  write('song.yaml', 'name: creek\nversion: 16\nrate: 48000\n');
  write('app.yaml', 'version: 16\nhistory_step: 11656FE8\n');
  write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\n');
  write('tracks/master/track.yaml', 'name: master\n');
  write('tracks/bass/track.yaml', 'name: bass\n');
  write('tracks/master/inputs/bass.yaml', 'position: 3.5\nnumber: 1\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  mkdirSync(dirname(join(pkg, rel)), { recursive: true });
  writeFileSync(join(pkg, rel), text);
}

const read = (rel: string) => readFileSync(join(pkg, rel), 'utf8');

describe('editing a song package', () => {
  it('adds a track as a folder and a lane after the last, leaving the rest alone', async () => {
    const before = read('tracks/master/inputs/bass.yaml');
    createTrack(root, 'creek', 'keys');
    expect(read('tracks/keys/track.yaml')).toBe('name: keys\n');
    expect(read('tracks/master/inputs/keys.yaml')).toBe('position: 4.5\nnumber: 2\n');
    expect(read('tracks/master/inputs/bass.yaml')).toBe(before);
    expect(read('app.yaml')).toBe('version: 16\nhistory_step: 11656FE8\n');
    const master = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'master')!.data;
    expect(master.inputs.map((e) => e.track)).toEqual(['bass', 'keys']);
    expect((await check(root)).ok).toBe(true);
    expect(() => createTrack(root, 'creek', 'keys')).toThrow('track "keys" already exists');
    expect(() => createTrack(root, 'creek', 'main')).toThrow('"main" is reserved');
  });

  it('imports a file as audio pinned in its own audio.yaml, which check verifies', async () => {
    const source = join(root, '..', `field-edit-src-${Date.now()}.wav`);
    writeWavFloat32(source, 48000, [new Float32Array(480).fill(0.25)]);
    try {
      const result = await importAsset(root, 'creek', source, 'riff');
      expect(result.file).toBe('audio/riff/riff.wav');
      await expect(importAsset(root, 'creek', source, 'riff')).rejects.toThrow('audio "riff" already exists');
    } finally {
      rmSync(source, { force: true });
    }
    expect(existsSync(join(pkg, 'assets.yaml'))).toBe(false);
    expect(read('audio/riff/audio.yaml')).toMatch(/^type: import\nfile: riff\.wav\n/);
    const asset = loadProject(root).songs[0]!.assets!.data.assets[0]!;
    expect(asset).toMatchObject({ name: 'riff', file: 'audio/riff/riff.wav', sample_rate: 48000, channels: 1, frames: 480 });
    expect((await check(root)).ok).toBe(true);
    writeFileSync(join(pkg, 'audio/riff/riff.wav'), 'changed');
    expect((await check(root)).ok).toBe(false);
  });

  it('places an insert between its neighbours by position, so no other file moves', () => {
    write('tracks/bass/inserts/eq.yaml', 'effect: eq\nposition: 1\n');
    write('tracks/bass/inserts/fader.yaml', 'effect: fader\nposition: 2\ncontrol: lane\n');
    write('tracks/bass/inserts/insert-a.yaml', 'effect: limit\nposition: 3\n');
    addPackageInsert(pkg, 'bass', { plugin: 'Crush', au: 'aufx/crsh/Demo', version: '1.0' }, 1, 'insert-b');
    expect(read('tracks/bass/inserts/insert-b.yaml')).toBe('plugin: Crush\nau: aufx/crsh/Demo\nversion: "1.0"\nposition: 2\n');
    expect(read('tracks/bass/inserts/insert-a.yaml')).toBe('effect: limit\nposition: 3\n');
    const chain = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'bass')!.data.inserts;
    expect(chain.map((i) => ('plugin' in i ? i.plugin : i.effect))).toEqual(['eq', 'Crush', 'limit']);
  });
});
