import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonBinary } from '../audiod/client.js';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { buildLabels } from '../commands/build.js';
import { check } from '../commands/check.js';
import { convertSong } from '../commands/convert.js';
import { createSong, createTrack } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { loadProject } from '../model/project.js';
import type { Track } from '../schema/index.js';
import { stableSongId } from './write.js';

// A song in Field's own layout, rewritten as a song package, reads back
// as the same song and renders the same audio.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-convert-'));
  init({ dir: root, name: 'album' });
  createSong(root, 'creek'); // 120 bpm 4/4 at 48 kHz: a bar is 96000 samples
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function source(name: string, frames: number, value: (i: number) => number): Promise<void> {
  const path = join(root, '..', `field-convert-${name}-${Date.now()}.wav`);
  writeWavFloat32(path, 48000, [Float32Array.from({ length: frames }, (_, i) => value(i))]);
  try {
    await importAsset(root, 'creek', path, name);
  } finally {
    rmSync(path, { force: true });
  }
}

function trackFile(dir: string, name: string, lines: string[]): void {
  writeFileSync(join(root, 'songs', dir, 'tracks', `${name}.yaml`), [`name: ${name}`, ...lines, ''].join('\n'));
}

const tracks = (): Map<string, Track> =>
  new Map(loadProject(root).songs.find((s) => s.name === 'creek')!.tracks.map((t) => [t.data.name, t.data]));

// `reverbs` puts a reverb on keys and a plate on drums. The render test
// leaves them out: the app's fade at a take's edge reaches a reverb's
// tail, which is the one place a converted song is meant to differ.
async function legacySong(reverbs = true): Promise<void> {
  await source('riff', 200000, (i) => Math.sin(i / 20) * 0.5);
  await source('hit', 30000, (i) => (i % 400) / 800);
  createTrack(root, 'creek', 'keys');
  createTrack(root, 'creek', 'drums');
  createTrack(root, 'creek', 'kick');
  trackFile('creek', 'keys', [
    'inserts:',
    '  - effect: eq',
    '    bands:',
    '      - type: lowshelf',
    '        frequency: 120',
    '        gain_db: 3',
    '      - type: bell',
    '        frequency: 900',
    '        gain_db: -2',
    '        bandwidth: 1.5',
    '  - effect: eq',
    '    normalize: false',
    '    bands:',
    '      - type: highpass',
    '        frequency: 60',
    ...(reverbs ? ['  - effect: reverb', '    mix: 0.2'] : []),
    'inputs:',
    '  - audio: riff',
    '    at: [2]',
    '    duration: [1]',
    '    source_offset: 1000',
    '    slip: 200',
    '    gain_db: -3',
    '    fade_in: 480',
  ]);
  trackFile('creek', 'kick', ['inputs:', '  - audio: hit', '    anchor: absolute', '    at: 4800', '    mute: false']);
  trackFile('creek', 'drums', [
    ...(reverbs ? ['inserts:', '  - effect: plate', '    mix: 0.1'] : []),
    'inputs:',
    '  - track: kick',
    '    gain_db: -1.5',
  ]);
  trackFile('creek', 'master', [
    'inserts:',
    '  - effect: limit',
    '    ceiling_db: -0.5',
    'inputs:',
    '  - track: keys',
    '    pan: -0.3',
    '    pan_law: equal_power',
    '  - track: drums',
    '    gain_db: -2',
    '    mute: false',
    '  - track: kick',
    '    at: [3]',
    '    duration: [1]',
    '    mute: true',
  ]);
  writeFileSync(join(root, 'songs/creek/markers.yaml'), 'markers:\n  - at: 96000\n    name: Verse\n');
  const result = await check(root);
  expect(result.diagnostics).toEqual([]);
}

describe('field song convert', () => {
  it('writes a package that reads back as the same tracks, lanes, and inserts', async () => {
    await legacySong();
    const before = tracks();
    expect(convertSong(root, 'creek')).toEqual({ dir: 'songs/creek.field', version: 17 });
    expect(existsSync(join(root, 'songs/creek'))).toBe(false);
    const after = tracks();

    for (const name of ['master', 'keys', 'drums', 'kick']) {
      expect(after.get(name)!.inserts, name).toEqual(before.get(name)!.inserts);
      expect(after.get(name)!.inputs.filter((e) => e.track !== undefined), name).toEqual(
        before.get(name)!.inputs.filter((e) => e.track !== undefined),
      );
    }
    const song = loadProject(root).songs[0]!;
    expect(song.package?.version).toBe(17);
    expect(song.markers?.data.markers).toEqual([{ at: 96000, name: 'Verse' }]);
    expect(readFileSync(join(root, 'songs/creek.field/song.yaml'), 'utf8')).toContain(`id: ${stableSongId('creek')}`);
    expect((await check(root)).ok).toBe(true);
  });

  it('places each file where it played, its offsets, slip, level, and fades with it', async () => {
    await legacySong();
    convertSong(root, 'creek');
    const [riff] = tracks().get('keys')!.inputs;
    // Bar 2 at 120 bpm is sample 96000; a bar plays 96000 samples, the
    // file from 1000 less the slip.
    expect(riff).toMatchObject({ audio: 'riff', anchor: 'absolute', at: 96000, duration: 96000, source_offset: 800, gain_db: -3, fade_in: 480 });
  });

  it('keeps audio that nothing places in the ledger', async () => {
    await source('riff', 1000, () => 0.25);
    convertSong(root, 'creek');
    const song = loadProject(root).songs[0]!;
    expect(song.assets?.data.assets.map((a) => [a.name, a.file])).toEqual([['riff', 'audio/riff/riff.wav']]);
    expect((await check(root)).ok).toBe(true);
  });

  it("refuses what a package can't hold yet, naming it, and leaves the song as it was", async () => {
    await source('riff', 1000, () => 0.25);
    createTrack(root, 'creek', 'keys');
    trackFile('creek', 'keys', ['inputs:', '  - audio: riff', '  - audio: riff', '    at: [1, 1, 10]']);
    trackFile('creek', 'master', ['inputs:', '  - track: keys']);
    expect(() => convertSong(root, 'creek')).toThrow(
      'songs/creek/tracks/keys.yaml: input 2: overlaps input 1, and a package plays one placement where two meet',
    );
    trackFile('creek', 'keys', ['inputs:', '  - supercollider:', '      source: tone', '      seed: 1', '      duration: 1']);
    expect(() => convertSong(root, 'creek')).toThrow("plays a supercollider: render, which Field doesn't write yet");
    expect(existsSync(join(root, 'songs/creek/tracks/keys.yaml'))).toBe(true);
    expect(existsSync(join(root, 'songs/creek.field'))).toBe(false);
  });

  describe.skipIf(binary === undefined)('rendered', () => {
    it("renders the converted song's output as the song did, but for the app's 5 ms fades at each take's edges", async () => {
      await legacySong(false);
      await buildLabels(root, ['//songs/creek/track:master']);
      const before = readWav(join(root, '.field/out/songs/creek/track/master.wav'));
      convertSong(root, 'creek');
      await buildLabels(root, ['//songs/creek/track:master']);
      const after = readWav(join(root, '.field/out/songs/creek/track/master.wav'));
      expect(after.channels[0]!.length).toBe(before.channels[0]!.length);
      // A take that starts after silence fades in over 240 samples, and
      // one that ends before it fades out: the hit plays 4800 to 34800,
      // and the riff, whose own 480-sample fade in covers its start, ends
      // at 192000.
      const fading = (i: number) =>
        (i >= 4800 && i < 5040) || (i >= 34560 && i < 34800) || (i >= 191760 && i < 192000);
      let worst = 0;
      for (let c = 0; c < 2; c++) {
        for (let i = 0; i < before.channels[c]!.length; i++) {
          if (fading(i)) continue;
          worst = Math.max(worst, Math.abs(before.channels[c]![i]! - after.channels[c]![i]!));
        }
      }
      expect(worst).toBeLessThan(1e-6);
    });
  });
});
