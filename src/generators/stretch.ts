import { renderInsertChain } from '../audio/render-daemon.js';
import type { Generator } from './types.js';

// stretch: a committed sound at another speed (song-packages.md §9.15),
// which the graph mints for an `audio:` entry that carries a `stretch:`,
// the way it mints a resample for one at another rate. Never declared.
// Frame f of the render is frame f × speed of the sound, so the render
// holds the sound's frames divided by the speed, rounded, at the sound's
// own rate. The daemon stretches it with Signalsmith Stretch where the
// pitch is kept, and like tape otherwise.
export interface StretchSpec {
  name: string;
  type: 'stretch';
  // The ref being stretched, as the entry spells it. Wiring, so it never
  // reaches the action key; its content hash does.
  source: string;
  speed: string; // an exact fraction p/q, reduced
  keeps_pitch: boolean;
  // What stretches it, by version, so a new release of the stretcher or a
  // change to the tape filter re-renders every stretch it made.
  stretcher: string;
}

// The stretcher's version for each way: the library's release that
// native/audiod/CMakeLists.txt pins, and field-cli's own tape filter.
export const PITCH_STRETCHER = 'signalsmith-stretch 1.4.0';
export const TAPE_STRETCHER = 'field-cli tape 1';

export function stretcherFor(keepsPitch: boolean): string {
  return keepsPitch ? PITCH_STRETCHER : TAPE_STRETCHER;
}

export const stretchGenerator: Generator<StretchSpec> = {
  version: 1,
  wiringFields: ['source'],
  sources: (spec) => [spec.source],

  validate() {
    // Synthesized, like a resample: the entry that minted it was checked
    // on its track, and its speed by the schema.
  },

  async execute(spec, inputPaths, outputPath, ctx) {
    const [numerator, denominator] = spec.speed.split('/').map(Number) as [number, number];
    await renderInsertChain(
      {
        op: 'stretch',
        input: inputPaths[0]!,
        output: outputPath,
        speed_numerator: numerator,
        speed_denominator: denominator,
        keeps_pitch: spec.keeps_pitch,
      },
      { ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}) },
    );
  },
};
