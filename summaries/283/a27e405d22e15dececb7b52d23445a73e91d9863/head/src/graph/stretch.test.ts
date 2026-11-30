import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonBinary } from '../audiod/client.js';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { buildLabels, explainLabel } from '../commands/build.js';
import { check } from '../commands/check.js';
import { createSong } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { PITCH_STRETCHER } from '../generators/stretch.js';
import { diagnosticErrors } from '../model/project.js';
import { compactSong, writeCompactSong } from '../testing/compact-song.js';

// An `audio:` entry with a `stretch:` plays its audio's stretched render
// (song-packages.md §9.15): a node the graph mints for the audio, the
// speed, and whether the pitch is kept, keyed on all three and on the
// stretcher's version, and rendered by the daemon at the audio's rate.
//
// A package holds no `stretch:` entry: the reader makes one for each part
// a time record plays at another speed, so these songs are written as
// that, each tone placed in its own stretch of source time.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

let root: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'field-stretch-'));
  init({ dir: root, name: 'stretch' });
  createSong(root, 'creek');
  const path = join(root, '..', `field-stretch-${Date.now()}.wav`);
  // A 440 Hz sine, 0.1 s at 48 kHz.
  writeWavFloat32(path, 48000, [Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000))]);
  try {
    await importAsset(root, 'creek', path, 'tone');
  } finally {
    rmSync(path, { force: true });
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const inputs = (lines: string[]) => ({ tracks: { a: ['inputs:', ...lines] } });

// Flicks, the package's time unit, of a sample count at 48 kHz.
const f = (samples: number) => samples * 14700;

// The song a plays, the tone placed every `every` samples once for each
// stretch, each replacing that stretch of source time with a time record
// at the stretch's speed.
const sped = (every: number, stretches: { speed: string; tempo: number; keeps_pitch?: false }[]) =>
  writeCompactSong(root, 'creek', {
    ...inputs(stretches.flatMap((_, i) => ['  - audio: tone', '    anchor: absolute', `    at: ${i * every}`, `    duration: ${every}`])),
    files: Object.fromEntries(
      stretches.map(({ speed, tempo, keeps_pitch }, i) => [
        `time/s${i + 1}.yaml`,
        [
          'replaces:',
          '  - segment: a',
          '    source: s1',
          `    range: [${f(i * every)}, ${f((i + 1) * every)}]`,
          `tempo: ${tempo}`,
          'meter: { numerator: 4, denominator: 4 }',
          `speed: ${speed}`,
          ...(keeps_pitch === false ? ['keeps_pitch: false'] : []),
        ],
      ]),
    ),
  });

describe('a stretched entry', () => {
  it('plays a node keyed on its audio, its speed, whether it keeps its pitch, and the stretcher', async () => {
    sped(3200, [
      { speed: '3/2', tempo: 180 },
      // The same speed spelled another way is the same render.
      { speed: '6/4', tempo: 180 },
      { speed: '3/2', tempo: 180, keeps_pitch: false },
    ]);
    expect((await check(root)).diagnostics).toEqual([]);
    const track = await explainLabel(root, '//songs/creek/track:a');
    expect(track.inputs.map((i) => i.label).filter((l) => l.includes('stretch'))).toEqual([
      '//songs/creek/stretch:tone-3-2',
      '//songs/creek/stretch:tone-3-2-tape',
    ]);
    const kept = await explainLabel(root, '//songs/creek/stretch:tone-3-2');
    expect(kept).toMatchObject({
      rule: 'stretch',
      inputs: [{ label: '//songs/creek/asset:tone' }],
      parameters: { speed: '3/2', keeps_pitch: true, stretcher: 'signalsmith-stretch 1.4.0' },
    });
    const tape = await explainLabel(root, '//songs/creek/stretch:tone-3-2-tape');
    expect(tape.parameters).toEqual({ speed: '3/2', keeps_pitch: false, stretcher: 'field-cli tape 1' });
    expect(tape.actionKey).not.toBe(kept.actionKey);
  });

  it('stretches only committed audio, never loops, and takes its speed as a fraction', () => {
    // Diagnostics of the compact entry itself, which a package never holds.
    const errors = (lines: string[]) =>
      diagnosticErrors(compactSong(root, 'creek', { tracks: { ...inputs(lines).tracks, b: 'inputs: []\n' } }).project.diagnostics).map((d) => d.message);
    expect(errors(['  - track: b', '    stretch: { speed: 3/2 }'])).toContainEqual(expect.stringContaining('only an audio: entry stretches'));
    expect(errors(['  - audio: tone', '    stretch: { speed: 3/2 }', '    anchor: absolute', '    duration: 9600', '    loop: { every: 3200 }'])).toContainEqual(
      expect.stringContaining('a stretched entry does not loop'),
    );
    expect(errors(['  - audio: tone', '    stretch: { speed: "1.5" }'])).toContainEqual(expect.stringContaining('a speed is a fraction p/q of two positive integers'));
    expect(errors(['  - audio: tone', '    stretch: { speed: 4294967296/1 }'])).toContainEqual(expect.stringContaining('a speed holds parts below 2³¹'));
  });

  it('names the stretcher by the release the daemon builds', () => {
    // A new release in the daemon's build must move the version every
    // stretch is keyed by, or a cached stretch would outlive the code that
    // made it.
    const cmake = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../native/audiod/CMakeLists.txt'), 'utf8');
    const pinned = /signalsmith-stretch\.git\n\s*GIT_TAG [0-9a-f]{40} # ([0-9.]+)/.exec(cmake)?.[1];
    expect(PITCH_STRETCHER).toBe(`signalsmith-stretch ${pinned}`);
  });

  describe.skipIf(binary === undefined)('rendered', () => {
    it('renders the audio divided by the speed, keeping its pitch or playing it like tape', async () => {
      sped(4800, [
        { speed: '3/2', tempo: 180 },
        { speed: '2/3', tempo: 80, keeps_pitch: false },
      ]);
      await buildLabels(root, ['//songs/creek/stretch:tone-3-2', '//songs/creek/stretch:tone-2-3-tape']);
      const kept = readWav(join(root, '.field/out/songs/creek/stretch/tone-3-2.wav')).channels[0]!;
      const tape = readWav(join(root, '.field/out/songs/creek/stretch/tone-2-3-tape.wav')).channels[0]!;
      expect(kept.length).toBe(3200);
      expect(tape.length).toBe(7200);
      // Upward zero crossings across the middle half: 440 Hz kept, and two
      // thirds of it like tape.
      const hz = (samples: Float32Array) => {
        const crossings: number[] = [];
        for (let i = Math.floor(samples.length / 4) + 1; i < (samples.length * 3) / 4; i++) {
          if (samples[i - 1]! < 0 && samples[i]! >= 0) crossings.push(i);
        }
        return (48000 * (crossings.length - 1)) / (crossings.at(-1)! - crossings[0]!);
      };
      expect(hz(kept)).toBeCloseTo(440, -1);
      expect(hz(tape)).toBeCloseTo((440 * 2) / 3, -1);
    });
  });
});
