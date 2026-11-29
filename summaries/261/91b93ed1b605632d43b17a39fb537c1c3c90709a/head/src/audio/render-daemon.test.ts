import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonBinary } from '../audiod/client.js';
import { RENDER_PLAN_VERSION, renderInsertChain } from './render-daemon.js';
import { writeWavFloat32 } from './wav.js';

// The render subprocess (render-pipeline.md decision 6), and the
// cross-platform byte lock its chunk 6 asks for.
//
// §4 scoped the determinism claim honestly and called it work to be done
// rather than an assumption. This is where it stops being a hope: the
// fixture below renders to the same bytes on macOS arm64, Linux arm64 and
// Linux x86-64, and both CI jobs check the same constant, so the two
// platforms are compared through the golden rather than against each
// other. A divergence fails on whichever platform moved.
//
// What makes it hold is `-ffp-contract=off` in the daemon's compile
// options plus IEEE arithmetic — measured, not assumed: 40 randomised
// chains across three sample rates and both channel counts came out
// byte-identical between macOS and Linux, and this fixture came out
// identical on x86-64 too.
//
// If this fails after an intentional DSP change, the hash is what needs
// updating, and the `rule_version` of every affected rule needs a bump in
// the same breath — the whole point of the constant is that it cannot
// change quietly.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

const execFileAsync = promisify(execFile);

const RATE = 48000;

// Deterministic, and deliberately hostile: content that actually limits
// (chunk 6 requires the fixture to exercise the limiter's per-sample
// `pow`, not just its zero-gain guard), a full three-effect chain, and
// frequencies that are not round numbers so the transcendentals are
// genuinely exercised.
function fixture(): Float32Array[] {
  let state = 4242 >>> 0;
  const next = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return (state / 4294967296) * 2 - 1;
  };
  const left = new Float32Array(24000);
  const right = new Float32Array(24000);
  for (let i = 0; i < left.length; i++) {
    left[i] = 1.6 * Math.sin((2 * Math.PI * 220 * i) / RATE) + 0.5 * next();
    right[i] = 1.4 * Math.sin((2 * Math.PI * 330 * i) / RATE) + 0.5 * next();
  }
  return [left, right];
}

describe.skipIf(!binary)('render subprocess', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'field-render-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('renders the same bytes on every platform', async () => {
    // The full-chain lock: constant-power pan, loop folding, and all
    // three effects in one plan, so the transcendentals (cosine pan
    // taper, biquad design, the limiter's per-sample pow) are exercised
    // together against one constant.
    const input = join(dir, 'in.wav');
    const output = join(dir, 'out.wav');
    writeWavFloat32(input, RATE, fixture());

    await renderInsertChain({
      op: 'stem',
      output,
      sample_rate: RATE,
      inputs: [input],
      clips: [
        { input: 0, start: 0, duration: 24000, read_offset: 0, gain_db: 0, pan: -0.6, fade_in: 0, fade_out: 0 },
        { input: 0, start: 6000, duration: 12000, read_offset: 3000, gain_db: -2.5, pan: 0.35, fade_in: 250, fade_out: 400 },
      ],
      inserts: [
        {
          effect: 'eq',
          normalize: true,
          bands: [{ type: 'bell', frequency: 777.7, gain_db: 6.6, bandwidth: 1.1 }],
        },
        { effect: 'freeverb', mix: 0.29, decay: 0.9, predelay_ms: 17.5, damping: 0.63 },
        { effect: 'limit', ceiling_db: -2.5, lookahead_ms: 4.1, release_ms: 88.8 },
      ],
      length_samples: 18000,
      loop: true,
    });

    const digest = createHash('sha256').update(readFileSync(output)).digest('hex');
    expect(digest).toBe('a90dc4b0ecf8f190c1d8d239065aece68d8fe4aecefa7fcb8a47214f0c7f2416');
  });

  // The summing paths get their own lock (chunk 3) — clip fades, mono
  // sources on a stereo stem, overlapping windows — with no chain in the
  // way.
  it('renders a stem to the same bytes on every platform', async () => {
    const stereo = join(dir, 'a.wav');
    const mono = join(dir, 'b.wav');
    writeWavFloat32(stereo, RATE, fixture());
    writeWavFloat32(mono, RATE, [fixture()[0]!.subarray(0, 12000)]);

    const output = join(dir, 'stem.wav');
    await renderInsertChain({
      op: 'stem',
      output,
      sample_rate: RATE,
      inputs: [stereo, mono],
      // Deliberately awkward: a negative read offset, a clip running past
      // its source, mono content on a stereo stem, overlapping windows,
      // and fades short enough to be a single-sample ramp.
      clips: [
        { input: 0, start: 0, duration: 8000, read_offset: -500, gain_db: -3, fade_in: 1000, fade_out: 2000 },
        { input: 1, start: 4000, duration: 9000, read_offset: 2000, gain_db: 2.5, fade_in: 333, fade_out: 777 },
        { input: 0, start: 11000, duration: 15000, read_offset: 9000, gain_db: 0, fade_in: 0, fade_out: 0 },
        { input: 1, start: 15000, duration: 6000, read_offset: 11000, gain_db: -6, fade_in: 2, fade_out: 3 },
      ],
      inserts: [{ effect: 'limit', ceiling_db: -1.5, lookahead_ms: 6, release_ms: 120 }],
    });

    expect(createHash('sha256').update(readFileSync(output)).digest('hex')).toBe('ed46895161b919ffc51be663f43a400003f5f4924928160e18f3f86444afce58');
  });

  it('renders a normalize to the same bytes on every platform', async () => {
    // The resampler's cross-platform lock, and it is doing more work than
    // the other goldens: designing the prototype calls libm `sin` several
    // thousand times, and every one of those has to agree between Apple's
    // libm and glibc or this digest moves on one job and not the other
    // (§4). Downsampling on purpose — 96k to 44.1k is the direction with
    // the anti-alias filter actually engaged — and 24-bit so the dither
    // sequence is in the bytes too.
    const input = join(dir, 'in96.wav');
    const output = join(dir, 'norm.wav');
    const n = 96000;
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      left[i] = 0.6 * Math.sin((2 * Math.PI * 997 * i) / 96000) + 0.2 * Math.sin((2 * Math.PI * 31000 * i) / 96000);
      right[i] = 0.4 * Math.sin((2 * Math.PI * 1500 * i) / 96000);
    }
    writeWavFloat32(input, 96000, [left, right]);

    await renderInsertChain({
      op: 'normalize',
      input,
      output,
      sample_rate: 44100,
      bit_depth: 24,
    });

    expect(createHash('sha256').update(readFileSync(output)).digest('hex')).toBe('df49c4806bed239689092dee3cc07356f8095cbbed2f4bbe9ade837630a3b1c5');
  });

  it('refuses a clip naming an input that is not there', async () => {
    // Shipped as a silent skip and caught in review (#54): the clip was
    // dropped, the render exited 0, and the result cached under an action
    // key that still described the missing clip. The same fail-closed
    // rule as the unknown effect and the unknown band type — this one had
    // a legitimate `continue` three lines below it, which is what made it
    // look ordinary.
    const only = join(dir, 'a.wav');
    writeWavFloat32(only, RATE, [new Float32Array(256)]);
    await expect(
      renderInsertChain({
        op: 'stem',
        output: join(dir, 'stem.wav'),
        sample_rate: RATE,
        inputs: [only],
        clips: [
          { input: 1, start: 0, duration: 3, read_offset: 0, gain_db: 0, fade_in: 0, fade_out: 0 },
        ],
      }),
    ).rejects.toThrow(/plan\.clips\[0\]\.input: out of range/);
  });

  it('still treats reads outside a source as silence, which is not the same thing', async () => {
    // The distinction the bug above blurred: slip may run past either
    // edge and that is declared behaviour, so this must render rather
    // than throw (project-core.md §3.2).
    const only = join(dir, 'a.wav');
    writeWavFloat32(only, RATE, [Float32Array.from({ length: 64 }, () => 0.5)]);
    const output = join(dir, 'stem.wav');
    await renderInsertChain({
      op: 'stem',
      output,
      sample_rate: RATE,
      inputs: [only],
      clips: [
        { input: 0, start: 0, duration: 128, read_offset: -32, gain_db: 0, fade_in: 0, fade_out: 0 },
      ],
    });
    expect(readFileSync(output).length).toBeGreaterThan(0);
  });

  it('refuses a plan whose required arrays are absent or the wrong type', async () => {
    // `clips` and `inputs` are always serialized, so an absent one is a
    // shape mismatch rather than a shorthand. Treating it as empty
    // rendered a no-op stem under a track's action key (#54 review). A
    // non-array did the same, which the report did not cover.
    const input = join(dir, 'a.wav');
    writeWavFloat32(input, RATE, [new Float32Array(256)]);
    const render = async (plan: Record<string, unknown>) => {
      const planPath = join(dir, 'plan.json');
      writeFileSync(planPath, JSON.stringify({ version: RENDER_PLAN_VERSION, ...plan }));
      await execFileAsync(binary!, ['--render', planPath]);
    };
    const stem = { op: 'stem', output: join(dir, 'out.wav'), sample_rate: RATE, inputs: [input] };

    await expect(render(stem)).rejects.toThrow(/plan\.clips: is required/);
    await expect(render({ ...stem, clips: 'nope' })).rejects.toThrow(
      /plan\.clips: expected an array/,
    );
  });

  it('renders a zero-length clip, which is a placement of an empty track', async () => {
    // A placement's window is resolved from the rendered child, and an
    // empty track renders to nothing — so zero is a length the control
    // plane produces rather than one anybody authored. An authored
    // zero-length clip is still refused upstream, where `timeSpan` is
    // positive. This was rejected by the daemon until a song's output
    // became a track that starts empty.
    const input = join(dir, 'zero-src.wav');
    writeWavFloat32(input, RATE, [Float32Array.from([1, 0.5])]);
    const output = join(dir, 'zero-out.wav');
    await renderInsertChain({
      op: 'stem',
      output,
      sample_rate: RATE,
      inputs: [input],
      clips: [{ input: 0, start: 0, duration: 0, read_offset: 0, gain_db: 0, fade_in: 0, fade_out: 0 }],
    });
    // A valid, zero-frame WAV — the same assertion the empty-clip-list
    // case below makes, and for the same reason: there is no audio to
    // inspect, only a well-formed file.
    expect(readFileSync(output).length).toBeGreaterThan(0);
  });

  it('still renders a stem with an explicitly empty clip list', async () => {
    // The other half of the same rule, and the reason the check is
    // "present and an array" rather than "non-empty": a track with no
    // clips is a legitimate stem of nothing, and the reference produced
    // exactly this. Without this test, a later tightening would turn a
    // valid state into an error and look like a fix.
    const input = join(dir, 'a.wav');
    writeWavFloat32(input, RATE, [new Float32Array(256)]);
    const output = join(dir, 'empty.wav');
    await renderInsertChain({
      op: 'stem',
      output,
      sample_rate: RATE,
      inputs: [input],
      clips: [],
    });
    expect(readFileSync(output).length).toBeGreaterThan(0); // a valid, zero-frame WAV
  });

  it('enforces the chain shape, absent or malformed', async () => {
    // The same required-vs-optional line as the arrays above, applied to
    // the chain — and the one place it was still missing (#54 review).
    // Absent is allowed; present-but-not-an-array is a shape mismatch,
    // and rendering as though the chain were not there caches audio
    // under a key that still names it.
    const input = join(dir, 'a.wav');
    writeWavFloat32(input, RATE, [new Float32Array(256)]);
    const output = join(dir, 'out.wav');
    const render = async (plan: Record<string, unknown>) => {
      const planPath = join(dir, 'plan.json');
      writeFileSync(planPath, JSON.stringify({ version: RENDER_PLAN_VERSION, ...plan }));
      await execFileAsync(binary!, ['--render', planPath]);
    };
    const stem = { op: 'stem', output, sample_rate: RATE, inputs: [input], clips: [] };

    await expect(render({ ...stem, inserts: 5 })).rejects.toThrow(
      /plan\.inserts: expected an array/,
    );

    // …and omitting the chain entirely still renders, which is what
    // keeps insert-less stems on their pre-inserts action keys.
    await render(stem);
  });

  it('rejects the whole malformed-plan matrix before rendering anything', async () => {
    // The audit that found this class ran 263 mutations and 126 were
    // accepted (#54 review). These are the shapes it named, and they all
    // now fail in `plan.cpp` before a value is read — which is the point
    // of validating once rather than at each use site.
    const input = join(dir, 'a.wav');
    writeWavFloat32(input, RATE, [new Float32Array(64)]);
    const output = join(dir, 'out.wav');
    const render = async (plan: Record<string, unknown>) => {
      const planPath = join(dir, 'plan.json');
      writeFileSync(planPath, JSON.stringify({ version: RENDER_PLAN_VERSION, ...plan }));
      await execFileAsync(binary!, ['--render', planPath]);
    };
    const clip = (over: Record<string, unknown> = {}) => ({
      input: 0, start: 0, duration: 4, read_offset: 0, gain_db: 0, fade_in: 0, fade_out: 0, ...over,
    });
    const stem = { op: 'stem', output, sample_rate: RATE, inputs: [input] };

    const cases: [string, Record<string, unknown>, RegExp][] = [
      // Memory safety: a negative start indexed before the allocation.
      ['negative start', { ...stem, clips: [clip({ start: -1, duration: 5 })] }, /start: out of range/],
      ['negative duration', { ...stem, clips: [clip({ duration: -4 })] }, /duration: out of range/],
      // Truncation past an "exact" version gate.
      ['fractional version', { ...stem, version: 2.9, clips: [] }, /version: expected an integer/],
      // juce::var coercion: objects, strings and bools answering casts.
      ['object as number', { ...stem, clips: [clip({ duration: {} })] }, /duration: expected an integer/],
      ['object as rate', { ...stem, sample_rate: {}, clips: [] }, /sample_rate: expected an integer/],
      ['numeric string', { ...stem, clips: [clip({ gain_db: '3' })] }, /gain_db: expected a number/],
      // Additive fields the binary does not know.
      ['unknown plan field', { ...stem, clips: [clip()], future_mode: true }, /future_mode: is not a field/],
      // Cardinality and cross-field state.
      ['empty eq bands', { ...stem, clips: [clip()], inserts: [{ effect: 'eq', normalize: true, bands: [] }] }, /must hold 1–8 bands/],
      ['negative length', { ...stem, clips: [clip()], length_samples: -1 }, /length_samples: out of range/],
      ['loop without length', { ...stem, clips: [clip()], loop: true }, /loop: needs "length_samples"/],
      ['loop at zero length', { ...stem, clips: [clip()], loop: true, length_samples: 0 }, /needs a positive "length_samples"/],
      ['clip input out of range', { ...stem, clips: [clip({ input: 1 })] }, /input: out of range/],
    ];

    for (const [name, plan, expected] of cases) {
      await expect(render(plan), name).rejects.toThrow(expected);
    }
  });

  it('enforces the schema domains, not just the types', async () => {
    // The second half of the audit (#54 review): 23 plans that were type-
    // correct and still described work the binary would not do.
    // `bandwidth: 0` is an identity filter and `ceiling_db: 1` leaves
    // audio untouched — both produced output byte-identical to the input
    // under keys naming an EQ and a limiter.
    //
    // The bounds come from `plan-limits.h`, generated from the same zod
    // schemas the control plane validates against, so this is one
    // contract rather than two copies of one.
    const input = join(dir, 'a.wav');
    writeWavFloat32(input, RATE, [new Float32Array(64)]);
    const output = join(dir, 'out.wav');
    const render = async (plan: Record<string, unknown>) => {
      const planPath = join(dir, 'plan.json');
      writeFileSync(planPath, JSON.stringify({ version: RENDER_PLAN_VERSION, ...plan }));
      await execFileAsync(binary!, ['--render', planPath]);
    };
    const band = (over: Record<string, unknown> = {}) => ({
      type: 'bell', frequency: 1000, gain_db: 3, bandwidth: 1, ...over,
    });
    const clip = (over: Record<string, unknown> = {}) => ({
      input: 0, start: 0, duration: 8, read_offset: 0, gain_db: 0, fade_in: 0, fade_out: 0, ...over,
    });
    const stem = { op: 'stem', output, sample_rate: RATE, inputs: [input] };
    const fx = (inserts: unknown[]) => ({ ...stem, clips: [clip()], inserts });

    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['bandwidth 0 (identity filter)', fx([{ effect: 'eq', normalize: true, bands: [band({ bandwidth: 0 })] }]), /bandwidth: out of range/],
      ['frequency 0', fx([{ effect: 'eq', normalize: true, bands: [band({ frequency: 0 })] }]), /frequency: out of range/],
      ['gain beyond ±24', fx([{ effect: 'eq', normalize: true, bands: [band({ gain_db: 99 })] }]), /gain_db: out of range/],
      ['ceiling above 0 dB (no-op limiter)', fx([{ effect: 'limit', ceiling_db: 1, lookahead_ms: 5, release_ms: 100 }]), /ceiling_db: out of range/],
      ['zero lookahead', fx([{ effect: 'limit', ceiling_db: -1, lookahead_ms: 0, release_ms: 100 }]), /lookahead_ms: out of range/],
      ['zero decay', fx([{ effect: 'freeverb', mix: 0.3, decay: 0, predelay_ms: 0, damping: 0.5 }]), /decay: out of range/],
      ['nine bands', fx([{ effect: 'eq', normalize: true, bands: Array.from({ length: 9 }, () => band()) }]), /must hold 1–8 bands/],
      ['unsupported sample rate', { ...stem, sample_rate: 12345, clips: [clip()] }, /is not a rate this project supports/],
      // normalize takes rate and depth and nothing else. The depth set is
      // generated from zod like the rate set is (#54's rule: a partial
      // copy of a schema is itself schema drift), and a chain here would
      // describe processing this op does not do.
      ['normalize depth off the set', { op: 'normalize', input, output, sample_rate: RATE, bit_depth: 20 }, /is not a depth normalize can write/],
      ['normalize rate off the set', { op: 'normalize', input, output, sample_rate: 12345, bit_depth: 16 }, /is not a rate this project supports/],
      ['normalize missing bit_depth', { op: 'normalize', input, output, sample_rate: RATE }, /bit_depth: is required/],
      ['normalize carrying a chain', { op: 'normalize', input, output, sample_rate: RATE, bit_depth: 16, inserts: [] }, /inserts: is not a field this field-audiod knows/],
      ['fractional fade', { ...stem, clips: [clip({ fade_in: 1.5 })] }, /fade_in: expected an integer/],
      ['fades exceeding the clip', { ...stem, clips: [clip({ fade_in: 5, fade_out: 5 })] }, /fades total 10 samples/],
      // Negative stays refused; zero moved out of this list deliberately
      // and is asserted to render below.
      ['negative duration', { ...stem, clips: [clip({ duration: -1 })] }, /duration: out of range/],
    ];

    for (const [name, plan, expected] of cases) {
      await expect(render(plan), name).rejects.toThrow(expected);
    }
  });

  it('still renders a zero-length stem when it is not looping', async () => {
    // The valid side of the same rule (#54 review). A declared length of
    // zero is an empty bounce — the reference produced exactly that — so
    // only *looping* needs it positive, because that is where the fold
    // stride would be zero. Rejecting both narrowed behaviour while
    // looking like rigour.
    const input = join(dir, 'a.wav');
    writeWavFloat32(input, RATE, [new Float32Array(64)]);
    const output = join(dir, 'out.wav');
    await renderInsertChain({
      op: 'stem',
      output,
      sample_rate: RATE,
      inputs: [input],
      clips: [],
      length_samples: 0,
    });
    expect(readFileSync(output).length).toBeGreaterThan(0); // a valid, zero-frame WAV
  });

  it('reports the daemon’s own error rather than the exec wrapper’s', async () => {
    await expect(
      renderInsertChain({
        op: 'stem',
        output: join(dir, 'out.wav'),
        sample_rate: RATE,
        inputs: [join(dir, 'missing.wav')],
        clips: [],
      }),
    ).rejects.toThrow('cannot open');
  });

  // Everything the binary does not understand must be an error, not a
  // plausible render. `daemonBinary()` reuses whatever build already
  // exists, so "control plane newer than binary" is the ordinary case;
  // the failure it produces has to be loud, because the alternative is
  // audio cached under an action key that describes a different chain.
  it('refuses an eq band type it does not know', async () => {
    // This one shipped broken: `design` returned an identity filter for
    // an unfamiliar type, so a +12 dB band rendered as though it were not
    // there and the output was byte-identical to the input (#53 review).
    const input = join(dir, 'in.wav');
    writeWavFloat32(input, RATE, [new Float32Array(256)]);
    await expect(
      renderInsertChain({
        op: 'stem',
        output: join(dir, 'out.wav'),
        sample_rate: RATE,
        inputs: [input],
        clips: [{ input: 0, start: 0, duration: 8, read_offset: 0, gain_db: 0, fade_in: 0, fade_out: 0 }],
        inserts: [
          {
            effect: 'eq',
            normalize: false,
            bands: [
              { type: 'future-band', frequency: 1000, gain_db: 12, bandwidth: 1 },
            ],
          } as unknown as never,
        ],
      }),
    ).rejects.toThrow(/plan\.inserts\[0\]\.bands\[0\]\.type: unknown band type/);
  });

  it('refuses a plan version it does not speak', async () => {
    const input = join(dir, 'in.wav');
    writeWavFloat32(input, RATE, [new Float32Array(256)]);
    const planPath = join(dir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        version: RENDER_PLAN_VERSION + 1,
        op: 'stem',
        output: join(dir, 'out.wav'),
        sample_rate: RATE,
        inputs: [input],
        clips: [],
      }),
    );
    await expect(execFileAsync(binary!, ['--render', planPath])).rejects.toThrow(
      /render plan version .* but this field-audiod speaks/,
    );
  });

  it('refuses an insert missing a field rather than defaulting it', async () => {
    // The schema fills every field before serializing, so an absent one
    // means the two sides disagree about the shape.
    const input = join(dir, 'in.wav');
    writeWavFloat32(input, RATE, [new Float32Array(256)]);
    await expect(
      renderInsertChain({
        op: 'stem',
        output: join(dir, 'out.wav'),
        sample_rate: RATE,
        inputs: [input],
        clips: [],
        inserts: [{ effect: 'limit', ceiling_db: -1 } as unknown as never],
      }),
    ).rejects.toThrow(/plan\.inserts\[0\]\.lookahead_ms: is required/);
  });

  it('refuses an insert it does not know instead of dropping it', async () => {
    // A chain the binary renders without one of its links would cache
    // audio that does not match what was declared — silently, under an
    // action key that says it does.
    const input = join(dir, 'in.wav');
    writeWavFloat32(input, RATE, [new Float32Array(128)]);
    await expect(
      renderInsertChain({
        op: 'stem',
        output: join(dir, 'out.wav'),
        sample_rate: RATE,
        inputs: [input],
        clips: [],
        // Version skew is the real case: a control plane newer than the
        // binary. Cast because the schema cannot express one.
        inserts: [{ effect: 'chorus' } as unknown as never],
      }),
    ).rejects.toThrow(/plan\.inserts\[0\]\.effect: unknown insert effect/);
  });
});
