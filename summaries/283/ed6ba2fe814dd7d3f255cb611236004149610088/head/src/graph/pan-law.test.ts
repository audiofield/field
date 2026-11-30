import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonBinary } from '../audiod/client.js';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { buildLabels, explainLabel } from '../commands/build.js';
import { check } from '../commands/check.js';
import { createSong } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { formatReach } from '../model/levels.js';
import { diagnosticErrors } from '../model/project.js';
import { compactSong, writeCompactSong } from '../testing/compact-song.js';

// `pan_law: equal_power` pans a mono source by equal power raised 3 dB,
// as the Field app does, and a stereo source by the balance. A balance
// placement keeps the key it had before the law existed.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-pan-law-'));
  init({ dir: root, name: 'pan' });
  createSong(root, 'creek');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function source(name: string, channels: number): Promise<void> {
  const path = join(root, '..', `field-pan-${name}-${Date.now()}.wav`);
  writeWavFloat32(path, 48000, Array.from({ length: channels }, () => new Float32Array(4800).fill(0.5)));
  try {
    await importAsset(root, 'creek', path, name);
  } finally {
    rmSync(path, { force: true });
  }
}

// The song's tracks, each placing the entries its text spells.
const placing = (tracks: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(tracks).map(([track, entries]) => [track, `inputs:\n${entries}`]));
const song = (tracks: Record<string, string>) => writeCompactSong(root, 'creek', { tracks: placing(tracks) });

const clips = async (label: string) =>
  (await explainLabel(root, label)).parameters?.['clips'] as { pan?: number; pan_law?: string }[];

// The sample the middle of the render plays on each side.
function sides(track: string): [number, number] {
  const wav = readWav(join(root, '.field/out/songs/creek/track', `${track}.wav`));
  return [wav.channels[0]![2400]!, wav.channels[1]![2400]!];
}

const theta = (pan: number) => ((pan + 1) * Math.PI) / 4;

describe('pan_law', () => {
  it('plans equal power only on a panned clip over a mono file', async () => {
    await source('mono', 1);
    await source('wide', 2);
    // One after another, since a package's track holds no overlapping parts.
    song({
      a:
        '  - audio: mono\n    pan: -0.5\n    pan_law: equal_power\n' +
        '  - audio: wide\n    anchor: absolute\n    at: 4800\n    pan: -0.5\n    pan_law: equal_power\n' +
        '  - audio: mono\n    anchor: absolute\n    at: 9600\n    pan_law: equal_power\n',
    });
    expect((await check(root)).ok).toBe(true);
    const planned = await clips('//songs/creek/track:a');
    expect(planned.filter((c) => c.pan_law === 'equal_power')).toEqual([expect.objectContaining({ pan: -0.5 })]);
  });

  it('keeps a balance placement keyed as it was, with no pan_law in its plan', async () => {
    await source('mono', 1);
    song({ a: '  - audio: mono\n    pan: -0.5\n' });
    const before = (await explainLabel(root, '//songs/creek/track:a')).actionKey;
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    song({ a: '  - audio: mono\n    pan: -0.5\n    pan_law: balance\n' });
    const after = await explainLabel(root, '//songs/creek/track:a');
    expect(after.actionKey).toBe(before);
    expect(JSON.stringify(after.parameters)).not.toContain('pan_law');
  });

  it('carries the law through a track whose placements are all mono', async () => {
    await source('mono', 1);
    song({ voice: '  - audio: mono\n', master: '  - track: voice\n    pan: 0.25\n    pan_law: equal_power\n' });
    expect(await clips('//songs/creek/track:master')).toEqual([expect.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('plans the balance for a track that pans a mono file inside itself', async () => {
    await source('mono', 1);
    song({ voice: '  - audio: mono\n    pan: -0.5\n', master: '  - track: voice\n    pan: 0.25\n    pan_law: equal_power\n' });
    expect(await clips('//songs/creek/track:master')).toEqual([expect.not.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('reads a track as mono when only a muted placement in it is stereo', async () => {
    await source('mono', 1);
    await source('wide', 2);
    song({
      voice: '  - audio: mono\n  - audio: wide\n    anchor: absolute\n    at: 4800\n    mute: true\n',
      master: '  - track: voice\n    pan: 1\n    pan_law: equal_power\n',
    });
    expect(await clips('//songs/creek/track:master')).toEqual([expect.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('reads a track as mono when the only cable into it is silent', async () => {
    await source('mono', 1);
    await source('wide', 2);
    writeCompactSong(root, 'creek', {
      tracks: {
        keys: 'sends:\n  verb: {}\ninputs:\n  - audio: wide\n',
        ...placing({
          room: '  - audio: mono\n  - receive: verb\n',
          master: '  - track: keys\n    mute: true\n  - track: room\n    pan: 1\n    pan_law: equal_power\n',
        }),
      },
    });
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
    expect(await clips('//songs/creek/track:master')).toEqual([expect.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('explains a mono track placed under two laws as two routes, naming the equal-power one', async () => {
    await source('mono', 1);
    await source('wide', 2);
    song({
      voice: '  - audio: mono\n',
      pad: '  - audio: wide\n',
      master:
        '  - track: voice\n    pan: 1\n  - track: voice\n    pan: 1\n    pan_law: equal_power\n' +
        '  - track: pad\n    pan: 1\n  - track: pad\n    pan: 1\n    pan_law: equal_power\n',
    });
    expect((await check(root)).ok).toBe(true);
    const voice = (await explainLabel(root, '//songs/creek/track:voice')).levels!.reaches;
    expect(voice.map((r) => [r.paths, r.pans.map((p) => p.law)])).toEqual([
      [1, ['balance']],
      [1, ['equal_power']],
    ]);
    expect(voice.map(formatReach)).toEqual([
      'track:master 0.0 dB, pan 1',
      'track:master 0.0 dB, pan 1 equal power',
    ]);
    // A stereo track balances whatever its placement says, so both of
    // pad's placements are one route.
    const pad = (await explainLabel(root, '//songs/creek/track:pad')).levels!.reaches;
    expect(pad.map((r) => [r.paths, r.pans.map((p) => p.law)])).toEqual([[2, ['balance']]]);
  });

  it('plans the balance for a track that a reverb may widen', async () => {
    await source('mono', 1);
    writeCompactSong(root, 'creek', {
      tracks: {
        voice: 'inserts:\n  - effect: freeverb\ninputs:\n  - audio: mono\n',
        ...placing({ master: '  - track: voice\n    pan: 0.25\n    pan_law: equal_power\n' }),
      },
    });
    expect(await clips('//songs/creek/track:master')).toEqual([expect.not.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('refuses a law that is neither balance nor equal_power', async () => {
    await source('mono', 1);
    // A package holds no such law, so the track's own file refuses it.
    const { project } = compactSong(root, 'creek', { tracks: placing({ a: '  - audio: mono\n    pan_law: linear\n' }) });
    const errors = diagnosticErrors(project.diagnostics);
    expect(errors).not.toEqual([]);
    expect(errors[0]!.file).toBe('songs/creek.field/tracks/a.yaml');
  });

  describe.skipIf(binary === undefined)('rendered', () => {
    it('plays a mono file at √2·cos θ and √2·sin θ, unity at centre', async () => {
      await source('mono', 1);
      song(
        Object.fromEntries(
          ([['left', -0.5], ['centre', 0], ['hard', 1]] as const).map(([name, pan]) => [name, `  - audio: mono\n    pan: ${pan}\n    pan_law: equal_power\n`]),
        ),
      );
      await buildLabels(root, ['//songs/creek/track:left', '//songs/creek/track:centre', '//songs/creek/track:hard']);
      const [l, r] = sides('left');
      expect(l).toBeCloseTo(0.5 * Math.SQRT2 * Math.cos(theta(-0.5)), 6);
      expect(r).toBeCloseTo(0.5 * Math.SQRT2 * Math.sin(theta(-0.5)), 6);
      expect(sides('centre')).toEqual([0.5, 0.5]);
      const [hl, hr] = sides('hard');
      expect(hl).toBeCloseTo(0, 6);
      expect(hr).toBeCloseTo(0.5 * Math.SQRT2, 6);
    });

    it('balances a stereo file under equal_power, as it does under the default', async () => {
      await source('wide', 2);
      song({ a: '  - audio: wide\n    pan: -0.5\n    pan_law: equal_power\n', b: '  - audio: wide\n    pan: -0.5\n' });
      await buildLabels(root, ['//songs/creek/track:a', '//songs/creek/track:b']);
      expect(sides('a')).toEqual(sides('b'));
      expect(sides('a')[0]).toBe(0.5);
    });
  });
});
