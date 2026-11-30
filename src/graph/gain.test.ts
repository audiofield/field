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

// `gain` sets a level inside a chain, so what follows it hears the
// signal at that level.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

let root: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'field-gain-'));
  init({ dir: root, name: 'gain' });
  scaffoldSong(root, 'creek');
  const path = join(root, '..', `field-gain-${Date.now()}.wav`);
  writeWavFloat32(path, 48000, [new Float32Array(4800).fill(0.5)]);
  try {
    await importAsset(root, 'creek', path, 'tone');
  } finally {
    rmSync(path, { force: true });
  }
  createTrack(root, 'creek', 'a');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const chain = (lines: string[]) =>
  writeFileSync(join(root, 'songs/creek/tracks/a.yaml'), ['name: a', 'inserts:', ...lines, 'inputs:', '  - audio: tone', ''].join('\n'));

describe('the gain insert', () => {
  it('keeps a mono track mono through a gain, so its pan law still applies', async () => {
    chain(['  - effect: gain', '    gain_db: -3']);
    writeFileSync(join(root, 'songs/creek/tracks/master.yaml'), 'name: master\ninputs:\n  - track: a\n    pan: 0.5\n    pan_law: equal_power\n');
    const clips = (await explainLabel(root, '//songs/creek/track:master')).parameters?.['clips'] as { pan_law?: string }[];
    expect(clips).toEqual([expect.objectContaining({ pan_law: 'equal_power' })]);
  });

  it('refuses a level outside −96 to +24 dB', async () => {
    chain(['  - effect: gain', '    gain_db: 30']);
    expect((await check(root)).ok).toBe(false);
  });

  describe.skipIf(binary === undefined)('rendered', () => {
    it('scales every sample by its level, before what follows it in the chain', async () => {
      chain(['  - effect: gain', '    gain_db: -6']);
      await buildLabels(root, ['//songs/creek/track:a']);
      const quieter = readWav(join(root, '.field/out/songs/creek/track/a.wav')).channels[0]![100]!;
      expect(quieter).toBeCloseTo(0.5 * 10 ** (-6 / 20), 6);

      // +12 dB into a −6 dB ceiling limits; the same level after the
      // limiter would not.
      chain(['  - effect: gain', '    gain_db: 12', '  - effect: limit', '    ceiling_db: -6']);
      await buildLabels(root, ['//songs/creek/track:a']);
      const limited = readWav(join(root, '.field/out/songs/creek/track/a.wav')).channels[0]![2400]!;
      expect(limited).toBeLessThanOrEqual(10 ** (-6 / 20) + 1e-6);
    });
  });
});
