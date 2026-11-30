import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonBinary } from '../audiod/client.js';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { buildLabels, explainLabel } from '../commands/build.js';
import { check } from '../commands/check.js';
import { scaffoldSong, createTrack } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { formatReach } from '../model/levels.js';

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
  scaffoldSong(root, 'creek');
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

function placing(track: string, entry: string): void {
  writeFileSync(join(root, 'songs/creek/tracks', `${track}.yaml`), `name: ${track}\ninputs:\n${entry}`);
}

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
    createTrack(root, 'creek', 'a');
    placing('a', '  - audio: mono\n    pan: -0.5\n    pan_law: equal_power\n  - audio: wide\n    pan: -0.5\n    pan_law: equal_power\n  - audio: mono\n    pan_law: equal_power\n');
    expect((await check(root)).ok).toBe(true);
    const planned = await clips('//songs/creek/track:a');
    expect(planned.filter((c) => c.pan_law === 'equal_power')).toEqual([expect.objectContaining({ pan: -0.5 })]);
  });

  it('keeps a balance placement keyed as it was, with no pan_law in its plan', async () => {
    await source('mono', 1);
    createTrack(root, 'creek', 'a');
    placing('a', '  - audio: mono\n    pan: -0.5\n');
    const before = (await explainLabel(root, '//songs/creek/track:a')).actionKey;
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    placing('a', '  - audio: mono\n    pan: -0.5\n    pan_law: balance\n');
    const after = await explainLabel(root, '//songs/creek/track:a');
    expect(after.actionKey).toBe(before);
    expect(JSON.stringify(after.parameters)).not.toContain('pan_law');
  });

  it('carries the law through a track whose placements are all mono', async () => {
    await source('mono', 1);
    createTrack(root, 'creek', 'voice');
    placing('voice', '  - audio: mono\n');
    placing('master', '  - track: voice\n    pan: 0.25\n    pan_law: equal_power\n');
    expect(await clips('//songs/creek/track:master')).toEqual([expect.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('plans the balance for a track that pans a mono file inside itself', async () => {
    await source('mono', 1);
    createTrack(root, 'creek', 'voice');
    placing('voice', '  - audio: mono\n    pan: -0.5\n');
    placing('master', '  - track: voice\n    pan: 0.25\n    pan_law: equal_power\n');
    expect(await clips('//songs/creek/track:master')).toEqual([expect.not.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('reads a track as mono when only a muted placement in it is stereo', async () => {
    await source('mono', 1);
    await source('wide', 2);
    createTrack(root, 'creek', 'voice');
    placing('voice', '  - audio: mono\n  - audio: wide\n    mute: true\n');
    placing('master', '  - track: voice\n    pan: 1\n    pan_law: equal_power\n');
    expect(await clips('//songs/creek/track:master')).toEqual([expect.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('reads a track as mono when the only cable into it is silent', async () => {
    await source('mono', 1);
    await source('wide', 2);
    createTrack(root, 'creek', 'keys');
    createTrack(root, 'creek', 'room');
    writeFileSync(join(root, 'songs/creek/tracks/keys.yaml'), 'name: keys\nsends:\n  verb: {}\ninputs:\n  - audio: wide\n');
    placing('room', '  - audio: mono\n  - receive: verb\n');
    placing('master', '  - track: keys\n    mute: true\n  - track: room\n    pan: 1\n    pan_law: equal_power\n');
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
    expect(await clips('//songs/creek/track:master')).toEqual([expect.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('explains a mono track placed under two laws as two routes, naming the equal-power one', async () => {
    await source('mono', 1);
    await source('wide', 2);
    createTrack(root, 'creek', 'voice');
    createTrack(root, 'creek', 'pad');
    placing('voice', '  - audio: mono\n');
    placing('pad', '  - audio: wide\n');
    placing(
      'master',
      '  - track: voice\n    pan: 1\n  - track: voice\n    pan: 1\n    pan_law: equal_power\n' +
        '  - track: pad\n    pan: 1\n  - track: pad\n    pan: 1\n    pan_law: equal_power\n',
    );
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
    createTrack(root, 'creek', 'voice');
    writeFileSync(
      join(root, 'songs/creek/tracks/voice.yaml'),
      'name: voice\ninserts:\n  - effect: freeverb\ninputs:\n  - audio: mono\n',
    );
    placing('master', '  - track: voice\n    pan: 0.25\n    pan_law: equal_power\n');
    expect(await clips('//songs/creek/track:master')).toEqual([expect.not.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('refuses a law that is neither balance nor equal_power', async () => {
    await source('mono', 1);
    createTrack(root, 'creek', 'a');
    placing('a', '  - audio: mono\n    pan_law: linear\n');
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]!.file).toBe('songs/creek/tracks/a.yaml');
  });

  describe.skipIf(binary === undefined)('rendered', () => {
    it('plays a mono file at √2·cos θ and √2·sin θ, unity at centre', async () => {
      await source('mono', 1);
      for (const [name, pan] of [['left', -0.5], ['centre', 0], ['hard', 1]] as const) {
        createTrack(root, 'creek', name);
        placing(name, `  - audio: mono\n    pan: ${pan}\n    pan_law: equal_power\n`);
      }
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
      createTrack(root, 'creek', 'a');
      createTrack(root, 'creek', 'b');
      placing('a', '  - audio: wide\n    pan: -0.5\n    pan_law: equal_power\n');
      placing('b', '  - audio: wide\n    pan: -0.5\n');
      await buildLabels(root, ['//songs/creek/track:a', '//songs/creek/track:b']);
      expect(sides('a')).toEqual(sides('b'));
      expect(sides('a')[0]).toBe(0.5);
    });
  });
});
