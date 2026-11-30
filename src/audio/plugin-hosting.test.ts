// Hosted plugins, chunk 1 (plugin-hosting.md): the fixture plugin is
// the plugin these tests own (decision 12), scanned and rendered
// hermetically — FIELD_PLUGIN_PATH points the daemon at the built
// artefact, so nothing here touches the machine's real plugin folders.
// VST3 is the format under test because it exists on every platform CI
// runs; the AU path is exercised by the same code and proven on the
// local gate, the same split the workflow header records for CoreAudio.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { daemonBinary } from '../audiod/client.js';
import { pluginInfoSchema, type PluginInfo } from './plugins.js';
import { renderInsertChain } from './render-daemon.js';
import { writeWavFloat32 } from './wav.js';
import { writeCompactSong } from '../testing/compact-song.js';
import { removeTempProject } from '../testing/temp.js';

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

// The built fixture sits beside the daemon binary's build tree.
const fixtureDir =
  binary === undefined
    ? undefined
    : join(dirname(binary), '..', '..', 'field-fixture_artefacts', 'Release', 'VST3');
const haveFixture = fixtureDir !== undefined && existsSync(fixtureDir);

const RATE = 48000;

function scanFixture(): PluginInfo {
  const out = execFileSync(binary!, ['--scan', 'vst3'], {
    encoding: 'utf8',
    env: { ...process.env, FIELD_PLUGIN_PATH: fixtureDir! },
  });
  const lines = out.split('\n').filter((line) => line.trim() !== '');
  const plugins = lines.map((line) => pluginInfoSchema.parse(JSON.parse(line)));
  const fixture = plugins.find((p) => p.name === 'Field Fixture');
  if (fixture === undefined) throw new Error(`fixture not found in scan: ${out}`);
  return fixture;
}

function readWavData(path: string): { channels: Float32Array[]; frames: number } {
  const bytes = readFileSync(path);
  // Minimal float32 WAV reader for assertions: find the data chunk.
  let offset = 12;
  let dataOffset = -1;
  let dataLength = 0;
  let channels = 2;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === 'fmt ') channels = bytes.readUInt16LE(offset + 10);
    if (id === 'data') {
      dataOffset = offset + 8;
      dataLength = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (dataOffset < 0) throw new Error('no data chunk');
  const sampleCount = dataLength / 4;
  const frames = sampleCount / channels;
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < sampleCount; i++) {
    out[i % channels]![Math.floor(i / channels)] = bytes.readFloatLE(dataOffset + i * 4);
  }
  return { channels: out, frames };
}

const constantTransport = { segments: [{ sample: 0, ppq: 0, bpm: 120, numerator: 4, denominator: 4 }] };

describe.skipIf(!binary || !haveFixture)('hosted plugin renders (plugin-hosting.md chunk 1)', () => {
  let dir: string;
  let fixture: PluginInfo;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'field-hosting-test-'));
    process.env['FIELD_PLUGIN_PATH'] = fixtureDir!;
    fixture ??= scanFixture();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env['FIELD_PLUGIN_PATH'];
  });

  function inputWav(samples?: Float32Array): string {
    const path = join(dir, 'in.wav');
    const data =
      samples ??
      Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / RATE));
    writeWavFloat32(path, RATE, [data, data]);
    return path;
  }

  function pluginInsert(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      effect: 'plugin',
      format: 'vst3',
      identifier: fixture.identifier,
      name: fixture.name,
      version: fixture.version,
      latency: 0,
      params: [],
      transport: constantTransport,
      path: fixture.path,
      ...overrides,
    };
  }

  async function render(insert: Record<string, unknown>, input?: string): Promise<string> {
    const output = join(dir, `out-${Math.random().toString(36).slice(2)}.wav`);
    await renderInsertChain({
      op: 'stem',
      output,
      sample_rate: RATE,
      inputs: [input ?? inputWav()],
      clips: [
        { input: 0, start: 0, duration: 4800, read_offset: 0, gain_db: 0, fade_in: 0, fade_out: 0 },
      ],
      // The wire type is exercised by the real path in stem.execute;
      // here the plan is hand-built, which is what the daemon validates.
      inserts: [insert] as never,
    });
    return output;
  }

  it('scan describes the fixture: identity, params, the duplicate Trim pair', () => {
    expect(fixture.format).toBe('vst3');
    expect(fixture.version).toBe('1.0.0');
    const trims = fixture.params.filter((p) => p.name === 'Trim');
    expect(trims).toHaveLength(2);
    expect(new Set(trims.map((t) => t.id)).size).toBe(2);
    expect(fixture.params.some((p) => p.name === 'Gain')).toBe(true);
    // Discreteness and labels ride the scan (decision 3's split).
    const ratio = fixture.params.find((p) => p.name === 'Ratio');
    expect(ratio?.discrete).toBe(true);
    expect(ratio?.labels).toContain('4:1');
  });

  it('refuses a string spelling on a continuous parameter (decision 3, minjudd)', async () => {
    await expect(
      render(pluginInsert({ params: [{ name: 'Gain', value: '3.1 ms' }] })),
    ).rejects.toThrow(/takes a number/);
  });

  it('renders deterministically and applies natural-unit params', async () => {
    const input = inputWav();
    const a = await render(pluginInsert({ params: [{ name: 'Gain', value: 6 }] }), input);
    const b = await render(pluginInsert({ params: [{ name: 'Gain', value: 6 }] }), input);
    expect(readFileSync(a).equals(readFileSync(b))).toBe(true);

    const plain = await render(pluginInsert(), input);
    const gained = readWavData(a).channels[0]!;
    const flat = readWavData(plain).channels[0]!;
    // +6 dB is ×1.995; measure at a hot sample well past the start.
    const k = 55; // near the 220 Hz peak
    expect(gained[k]! / flat[k]!).toBeCloseTo(Math.pow(10, 6 / 20), 3);
  });

  it('restores the blob first, then overlays params (decision 5)', async () => {
    // Blobs are captured, never hand-written (decision 7): a hosted
    // instance's state stream has framing of its own, which is the whole
    // reason the chunk is opaque. The capture carries a DC offset no
    // parameter exposes (the fixture's env hook) plus a gain the render
    // params contradict — the offset must survive, the params must win.
    const blobPath = join(dir, 'blob.state');
    execFileSync(
      binary!,
      ['--state-capture', 'vst3', fixture.identifier, JSON.stringify([{ name: 'Gain', value: -24 }]), blobPath],
      { env: { ...process.env, FIELD_PLUGIN_PATH: fixtureDir!, FIELD_FIXTURE_OFFSET: '0.25' } },
    );

    const silent = new Float32Array(4800); // silence isolates the offset
    const out = await render(
      pluginInsert({ state_path: blobPath, params: [{ name: 'Gain', value: 0 }] }),
      inputWav(silent),
    );
    const data = readWavData(out).channels[0]!;
    // Offset present: the blob's non-param state was restored…
    expect(data[100]).toBeCloseTo(0.25, 5);
    // …and a render with the blob's gain -24 NOT overlaid would differ on
    // real content; prove the overlay by measuring tone through both.
    const tone = await render(
      pluginInsert({ state_path: blobPath, params: [{ name: 'Gain', value: 0 }] }),
    );
    const flat = await render(pluginInsert({ params: [{ name: 'Gain', value: 0 }] }));
    const toneData = readWavData(tone).channels[0]!;
    const flatData = readWavData(flat).channels[0]!;
    // Same tone amplitude (params won over the blob's -24), plus the DC.
    expect(toneData[55]! - 0.25).toBeCloseTo(flatData[55]!, 3);
  });

  it('supplies the playhead both ways: the beat gate follows the plan tempo (decision 13)', async () => {
    const loud = Float32Array.from({ length: 4800 }, () => 0.5);
    const input = inputWav(loud);
    const gated120 = await render(
      pluginInsert({ params: [{ name: 'Beat Gate', value: 1 }] }),
      input,
    );
    const data = readWavData(gated120).channels[0]!;
    // At 120 bpm a beat is 24000 samples; the first half of beat one is
    // full level, so inside 4800 samples everything is ungated…
    expect(data[1000]).toBeCloseTo(0.5, 4);

    // …at 600 bpm a beat is 4800 samples, so sample 3000 sits in the
    // second half: gated to a quarter.
    const gated600 = await render(
      pluginInsert({
        params: [{ name: 'Beat Gate', value: 1 }],
        transport: { segments: [{ sample: 0, ppq: 0, bpm: 600, numerator: 4, denominator: 4 }] },
      }),
      input,
    );
    const fast = readWavData(gated600).channels[0]!;
    expect(fast[1000]).toBeCloseTo(0.5, 4);
    expect(fast[3000]).toBeCloseTo(0.125, 4);
  });

  it('trims declared latency so the output stays aligned (decision 11)', async () => {
    const impulse = new Float32Array(4800);
    impulse[300] = 1;
    const out = await render(
      pluginInsert({
        latency: 128,
        params: [{ name: 'Latency', value: 128 }],
      }),
      inputWav(impulse),
    );
    const data = readWavData(out).channels[0]!;
    expect(data[300]).toBeCloseTo(1, 4);
    expect(Math.abs(data[300 - 128]!)).toBeLessThan(1e-6);
  });

  it('refuses a latency the plugin does not report (decision 11, Bugbot)', async () => {
    // The Latency param makes the fixture actually exhibit 64 samples;
    // the insert still declares 0, which is exactly the stale-pin case
    // that used to render with PDC quietly wrong.
    await expect(
      render(pluginInsert({ params: [{ name: 'Latency', value: 64 }] })),
    ).rejects.toThrow(/reports 64 samples of latency but the insert declares 0/);
  });

  it('splits blocks at tempo-segment boundaries mid-block (decision 13, Bugbot)', async () => {
    // Segment 2 lands at sample 960 — inside the [512, 1024) block. At
    // bpm 1 the gate never leaves its first half; at bpm 60000 a beat
    // is 48 samples, so sample 990 sits in a gated quarter-level span.
    // Without the split, the block would carry segment 1's playhead and
    // render 990 at full level.
    const loud = Float32Array.from({ length: 4800 }, () => 0.5);
    const out = await render(
      pluginInsert({
        params: [{ name: 'Beat Gate', value: 1 }],
        transport: {
          segments: [
            { sample: 0, ppq: 0, bpm: 1, numerator: 4, denominator: 4 },
            { sample: 960, ppq: 1 / 3000, bpm: 60000, numerator: 4, denominator: 4 },
          ],
        },
      }),
      inputWav(loud),
    );
    const data = readWavData(out).channels[0]!;
    expect(data[970]).toBeCloseTo(0.5, 4); // first half of a fast beat
    expect(data[990]).toBeCloseTo(0.125, 4); // second half: quarter level
  });

  it('renders a declared tail exactly and rings out an undeclared one (decision 11)', async () => {
    const declared = await render(pluginInsert({ tail: 0.01 }));
    expect(readWavData(declared).frames).toBe(4800 + 480);

    // The fixture decays instantly, so ring-out truncates at the input
    // edge rather than padding a cap's worth of silence.
    const detected = await render(pluginInsert());
    expect(readWavData(detected).frames).toBe(4800);
  });

  it('pads the render by latency so lengths survive the trim (Codex)', async () => {
    // Declared tail with latency: the run renders tail + latency and
    // trims back to exactly input + tail — the pre-fix code delivered
    // input + tail − latency.
    const declared = await render(
      pluginInsert({ tail: 0.01, latency: 128, params: [{ name: 'Latency', value: 128 }] }),
    );
    expect(readWavData(declared).frames).toBe(4800 + 480);

    // A silent stem under ring-out keeps its full length too; the
    // pre-fix code returned it short by the latency.
    const silent = await render(
      pluginInsert({ latency: 128, params: [{ name: 'Latency', value: 128 }] }),
      inputWav(new Float32Array(4800)),
    );
    expect(readWavData(silent).frames).toBe(4800);
  });

  it('sets a Name#<id> by its id when the plugin names that id otherwise (decision 15)', async () => {
    const gainId = fixture.params.find((p) => p.name === 'Gain')!.id;
    const input = inputWav();
    const renamed = readWavData(
      await render(pluginInsert({ params: [{ name: `Verstärkung#${gainId}`, value: 6 }] }), input),
    ).channels[0]!;
    const named = readWavData(
      await render(pluginInsert({ params: [{ name: 'Gain', value: 6 }] }), input),
    ).channels[0]!;
    const flat = readWavData(await render(pluginInsert(), input)).channels[0]!;
    expect(renamed[55]! / flat[55]!).toBeCloseTo(Math.pow(10, 6 / 20), 3);
    expect(renamed[55]).toBe(named[55]);
  });

  it('sets a bound key by its id whatever its name, and skips one whose id the plugin lacks (decision 14)', async () => {
    const gainId = fixture.params.find((p) => p.name === 'Gain')!.id;
    const input = inputWav();
    const bound = readWavData(
      await render(
        pluginInsert({
          params: [
            { name: `Gain#${gainId}`, value: 6, bound: true },
            { name: 'Gain#0~mix', value: 0.4, bound: true },
            { name: 'Mix', value: 0.4, bound: true },
          ],
        }),
        input,
      ),
    ).channels[0]!;
    const named = readWavData(
      await render(pluginInsert({ params: [{ name: 'Gain', value: 6 }] }), input),
    ).channels[0]!;
    expect(bound[55]).toBe(named[55]);

    // Unbound, the same key is still a refusal.
    await expect(
      render(pluginInsert({ params: [{ name: 'Gain#0~mix', value: 0.4 }] })),
    ).rejects.toThrow(/has no parameter "Gain#0~mix"/);
  });

  it('labeled params take their label; unrecognized spellings refuse (Codex)', async () => {
    const input = inputWav();
    const halved = await render(
      pluginInsert({ params: [{ name: 'Ratio', value: '4:1' }] }),
      input,
    );
    const flat = await render(pluginInsert(), input);
    const a = readWavData(halved).channels[0]!;
    const b = readWavData(flat).channels[0]!;
    expect(a[55]! / b[55]!).toBeCloseTo(0.5, 3);

    await expect(render(pluginInsert({ params: [{ name: 'Ratio', value: 3 }] }))).rejects.toThrow(
      /spell the value as the plugin displays it/,
    );
  });

  it('refuses a bare name matching two params and takes Name#<id> (decision 3)', async () => {
    await expect(render(pluginInsert({ params: [{ name: 'Trim', value: 2 }] }))).rejects.toThrow(
      /2 parameters named "Trim"/,
    );

    const trims = fixture.params.filter((p) => p.name === 'Trim');
    const out = await render(
      pluginInsert({
        params: trims.map((t) => ({ name: `Trim#${t.id}`, value: 3 })),
      }),
    );
    const data = readWavData(out).channels[0]!;
    const flat = readWavData(await render(pluginInsert())).channels[0]!;
    expect(data[55]! / flat[55]!).toBeCloseTo(Math.pow(10, 6 / 20), 3);
  });

  it('refuses a version drift at instantiation, naming both versions (decision 9)', async () => {
    await expect(render(pluginInsert({ version: '9.9.9' }))).rejects.toThrow(
      /pinned at 9\.9\.9 but the installed version is 1\.0\.0/,
    );
  });

  it('refuses a plan whose plugin insert carries no transport (decision 13)', async () => {
    await expect(render(pluginInsert({ transport: { segments: [] } }))).rejects.toThrow(
      /tempo segment/,
    );
  });

  it('refuses an uninstalled plugin by name, format, identity and version', async () => {
    await expect(render(pluginInsert({ identifier: 'deadbeef' }))).rejects.toThrow(
      /needs Field Fixture \(vst3 deadbeef 1\.0\.0\), which is not installed/,
    );
  });
});

describe.skipIf(!binary || !haveFixture)('hosted chains live (plugin-hosting.md chunk 2)', () => {
  let root: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'field-hosting-live-'));
    process.env['FIELD_PLUGIN_PATH'] = fixtureDir!;
    fixture ??= scanFixture();
    const { init } = await import('../commands/init.js');
    const { createSong } = await import('../commands/create.js');
    init({ dir: root, name: 'test-album' });
    createSong(root, 'opener');
    const tone = Float32Array.from({ length: 4800 }, (_, i) =>
      0.4 * Math.sin((2 * Math.PI * 220 * i) / RATE),
    );
    writeWavFloat32(join(root, 'tone.wav'), RATE, [tone, tone]);
    const { importAsset } = await import('../commands/import.js');
    await importAsset(root, 'opener', join(root, 'tone.wav'), 'tone');
    // The full chain surface in one insert: natural-unit gain, the
    // playhead-reading gate, real exhibited latency, a declared tail.
    lead = [
      'inserts:',
      '  - plugin: Field Fixture',
      `    vst3: ${fixture.identifier}`,
      `    version: ${fixture.version}`,
      '    latency: 128',
      '    tail: 0.01',
      '    params:',
      '      Gain: 6',
      '      Beat Gate: 1',
      '      Latency: 128',
      'inputs:',
      '  - audio: tone',
    ];
    opener();
  });

  // The lead's text, which a test may replace before it writes the song.
  let lead!: string[];
  // Writes the opener: the lead, under the main given or one placing it,
  // and a tempo change mid-content, so segment boundaries land inside
  // blocks on both render paths — the identity decision 13 is about.
  const opener = (master?: string[]) =>
    writeCompactSong(root, 'opener', {
      song: [
        'time:',
        '  tempo:',
        '    - at: 0',
        '      bpm: 120',
        '    - at: 1920',
        '      bpm: 174',
        '  meter:',
        '    - at: 0',
        '      numerator: 4',
        '      denominator: 4',
      ],
      tracks: { lead, ...(master !== undefined ? { master } : {}) },
    });

  afterEach(async () => {
    await removeTempProject(root);
    delete process.env['FIELD_PLUGIN_PATH'];
  });

  let fixture!: PluginInfo;

  it('renders a live hosted chain byte-identically to the offline stem', async () => {
    // Compile before anything builds, so the hosted chain evaluates
    // live; the offline build afterwards renders the same chain. The
    // fixture computes per-sample from the playhead, so with segment-
    // split blocks on both paths the two are byte-identical — proving
    // decision 13's plumbing exactly, as a fixture property; for
    // arbitrary plugins the docs claim only the warmup bound.
    const { compileSession } = await import('../graph/live.js');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);

    const compiled = await compileSession(root, 'opener');
    expect(JSON.stringify(compiled.session)).toContain('"effect":"plugin"');
    expect(compiled.dirty).toContain('//songs/opener/track:lead');

    const sessionPath = join(root, 'session.json');
    writeFileSync(sessionPath, JSON.stringify(compiled.session));
    const livePath = join(root, 'live.wav');
    await run(binary!, ['--render-live', sessionPath, livePath], { cwd: root });

    const { buildLabels } = await import('../commands/build.js');
    const offline = await buildLabels(root, ['//songs/opener/track:master']);
    const artifact = offline.find((o) => o.label.endsWith('track:master'))!.outputPath!;

    const dataOf = (path: string): Buffer => {
      const bytes = readFileSync(path);
      const at = bytes.indexOf('data');
      return bytes.subarray(at + 8, at + 8 + bytes.readUInt32LE(at + 4));
    };
    const live = dataOf(livePath);
    const stem = dataOf(artifact);
    expect(live.length).toBe(stem.length);
    expect(live.equals(stem)).toBe(true);
  });

  it('freezes behind the build: the recompile serves the stem, no plugin arm', async () => {
    const { compileSession } = await import('../graph/live.js');
    const { buildLabels } = await import('../commands/build.js');
    const first = await compileSession(root, 'opener');
    expect(first.dirty).toContain('//songs/opener/track:lead');
    await buildLabels(root, first.dirty);
    const second = await compileSession(root, 'opener');
    expect(second.dirty).toEqual([]);
    const serialized = JSON.stringify(second.session);
    expect(serialized).not.toContain('"effect":"plugin"');
    expect(serialized).toContain('track/lead.wav');
  });

  it('hosts on the output track with latency: primed at load, byte-identical to offline', async () => {
    // The master chain is the one that streams in the callback, and a
    // latency plugin there exercises primeOutput plus the pending
    // drain: the load consumes the latency window off the callback,
    // and the rendered bytes must still equal the offline stem.
    opener([
      'inserts:',
      '  - plugin: Field Fixture',
      `    vst3: ${fixture.identifier}`,
      `    version: ${fixture.version}`,
      '    latency: 96',
      '    params:',
      '      Gain: 3',
      '      Latency: 96',
      'inputs:',
      '  - track: lead',
    ]);
    const { compileSession } = await import('../graph/live.js');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const compiled = await compileSession(root, 'opener');
    const main = (compiled.session as { tracks: { name: string; chain: { effect: string }[] }[] }).tracks.find(
      (t) => t.name === 'master',
    );
    expect(main?.chain.some((c) => c.effect === 'plugin')).toBe(true);

    const sessionPath = join(root, 'master.json');
    writeFileSync(sessionPath, JSON.stringify(compiled.session));
    const livePath = join(root, 'master-live.wav');
    await run(binary!, ['--render-live', sessionPath, livePath], { cwd: root });

    const { buildLabels } = await import('../commands/build.js');
    const offline = await buildLabels(root, ['//songs/opener/track:master']);
    const artifact = offline.find((o) => o.label.endsWith('track:master'))!.outputPath!;
    const dataOf = (path: string): Buffer => {
      const bytes = readFileSync(path);
      const at = bytes.indexOf('data');
      return bytes.subarray(at + 8, at + 8 + bytes.readUInt32LE(at + 4));
    };
    expect(dataOf(livePath).equals(dataOf(artifact))).toBe(true);
  });

  it('loads and plays a hosted session over the socket (minjudd on #150)', { timeout: 30000 }, async () => {
    // The path field play takes — and the one --render-live is
    // structurally incapable of exercising: --render-live runs before
    // the server loop exists, already on the message thread, so
    // instantiation there is direct. Over the socket it must marshal,
    // and the request handler must not be holding the
    // MessageManagerLock while it waits — the self-deadlock that hung
    // field play for two minutes of probing before this test existed.
    const { AudiodClient } = await import('../audiod/client.js');
    const { compileSession } = await import('../graph/live.js');
    // Looping, so the ~100 ms session cannot finish under the status
    // probes below — the test is about the request path, not timing.
    const compiled = await compileSession(root, 'opener', { loop: true });
    expect(JSON.stringify(compiled.session)).toContain('"effect":"plugin"');
    const client = await AudiodClient.connect(root, { nullOutput: true, idleSeconds: 60 });
    try {
      const loaded = await client.session(compiled.session);
      expect(loaded.sample_rate).toBe(48000);
      await client.play();
      await new Promise((r) => setTimeout(r, 300));
      const playing = await client.status();
      expect(playing.state).toBe('playing');
      expect(playing.sample).toBeGreaterThan(0);
      // A far seek mid-play takes locate's rebuild branch under the
      // request lock — the path that must reset the hosted stage in
      // place, because reinstantiating there marshals to a message
      // thread this request is holding (minjudd's P2 on #150).
      await client.locate(0);
      const relocated = await client.status();
      expect(relocated.state).toBe('playing');
      await client.stop();
    } finally {
      try {
        await client.quit();
      } catch {
        // already gone
      }
      client.close();
    }
  });

  // The AU arm of the socket path, local-gate only: AU resolution is
  // registry-based, so FIELD_PLUGIN_PATH cannot make it hermetic —
  // chunk 1's recorded split. It exists because AU teardown is the
  // format that marshals: ~AudioUnitPluginInstance posts its dispose to
  // the message thread and waits unconditionally, so a session retired
  // on a thread holding the MessageManagerLock deadlocks the daemon —
  // music keeps playing (the callback only needs liveLock), and every
  // later request, ctrl-c's stop included, blocks on the blanket lock
  // behind the corpse. Measured live on a creek AUDelay watch edit; the
  // VST3 fixture destructor never marshals, which is how the rest of
  // this file stayed green around it.
  const fixtureComponent = join(
    homedir(),
    'Library/Audio/Plug-Ins/Components/Field Fixture.component',
  );
  it.skipIf(!existsSync(fixtureComponent))(
    'swaps and drops a hosted AU session over the socket (teardown off the request lock)',
    { timeout: 30000 },
    async () => {
      // A minimal inventory, so toPluginWire attaches the AU identity
      // hint and the daemon resolves it directly — without one it falls
      // back to describing every registered AU on the machine, which is
      // this machine's whole plugin folder, not a test's business.
      mkdirSync(join(root, '.field'), { recursive: true });
      writeFileSync(
        join(root, '.field/plugins.json'),
        JSON.stringify({
          plugins: [
            {
              format: 'au',
              name: 'Field Fixture',
              identifier: 'aufx/Ffx1/Fldf',
              version: '1.0.0',
              manufacturer: 'Field',
              path: 'AudioUnit:Effects/aufx,Ffx1,Fldf',
              latency: 0,
              params: [],
            },
          ],
          failed: [],
        }),
      );
      lead = ['inserts:', '  - plugin: Field Fixture', '    au: aufx/Ffx1/Fldf', '    version: 1.0.0', 'inputs:', '  - audio: tone'];
      opener();
      const { AudiodClient } = await import('../audiod/client.js');
      const { compileSession } = await import('../graph/live.js');
      const compiled = await compileSession(root, 'opener', { loop: true });
      const client = await AudiodClient.connect(root, { nullOutput: true, idleSeconds: 60 });
      try {
        const loaded = await client.session(compiled.session);
        expect(loaded.sample_rate).toBe(48000);
        await client.play();
        // The swap: a second session op retires the first — the AU
        // teardown that must not die under loadSession's own
        // MessageManagerLock. The daemon swaps whatever arrives; the
        // session needn't differ for the retire path to run.
        const swapped = await client.session(compiled.session);
        expect(swapped.sample_rate).toBe(48000);
        const status = await client.status();
        expect(status.state).toBe('playing');
        // The other retire site: a file load drops the live session
        // while dispatch holds the blanket lock — same teardown, same
        // requirement that it never runs under a held lock.
        const file = await client.load(join(root, 'tone.wav'));
        expect(file.samples).toBeGreaterThan(0);
      } finally {
        try {
          await client.quit();
        } catch {
          // already gone
        }
        client.close();
      }
    },
  );

  it('refuses a latency the plugin does not report at live load (decision 11)', async () => {
    // Declared 0, exhibited 64: the refusal fires after prepareToPlay
    // on the load thread, which is also the constructor-throw teardown
    // path — a clean load error must stay a clean load error.
    lead = [
      'inserts:',
      '  - plugin: Field Fixture',
      `    vst3: ${fixture.identifier}`,
      `    version: ${fixture.version}`,
      '    params:',
      '      Latency: 64',
      'inputs:',
      '  - audio: tone',
    ];
    opener();
    const { compileSession } = await import('../graph/live.js');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const compiled = await compileSession(root, 'opener');
    const sessionPath = join(root, 'drift.json');
    writeFileSync(sessionPath, JSON.stringify(compiled.session));
    await expect(
      run(binary!, ['--render-live', sessionPath, join(root, 'out.wav')], { cwd: root }),
    ).rejects.toThrow(/reports 64 samples of latency but the insert declares 0/);
  });

  it('refuses a version drift at live load, naming both versions (decision 9)', async () => {
    const { compileSession } = await import('../graph/live.js');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const compiled = await compileSession(root, 'opener');
    const session = JSON.parse(JSON.stringify(compiled.session)) as {
      tracks: { name: string; chain: { effect: string; version?: string }[] }[];
    };
    const lead = session.tracks.find((t) => t.name === 'lead')!;
    lead.chain.find((c) => c.effect === 'plugin')!.version = '9.9.9';
    const sessionPath = join(root, 'drifted.json');
    writeFileSync(sessionPath, JSON.stringify(session));
    await expect(
      run(binary!, ['--render-live', sessionPath, join(root, 'out.wav')], { cwd: root }),
    ).rejects.toThrow(/pinned at 9\.9\.9 but the installed version is/);
  });
});

describe('inventory cache', () => {
  // A real inventory runs to tens of megabytes and one compile reads
  // it twice, so readInventory caches the parsed object by file
  // identity — most of a second off every live-watch swap on a
  // 482-plugin machine. Reference equality is the observable claim:
  // a cache hit returns the same object, never a re-parse.
  let root: string;

  const entry = (name: string) => ({
    format: 'vst3',
    name,
    identifier: `id-${name}`,
    version: '1.0.0',
    manufacturer: 'Test',
    path: `/plugins/${name}.vst3`,
    latency: 0,
    params: [],
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'field-inventory-cache-'));
    mkdirSync(join(root, '.field'));
  });

  afterEach(async () => {
    await removeTempProject(root);
  });

  it('serves an unchanged file from cache and re-reads a changed one', async () => {
    const { readInventory } = await import('./plugins.js');
    const path = join(root, '.field/plugins.json');
    writeFileSync(path, JSON.stringify({ plugins: [entry('one')], failed: [] }));
    const first = readInventory(root);
    expect(first?.plugins.map((p) => p.name)).toEqual(['one']);
    // Unchanged file: the very same object, not an equal re-parse.
    expect(readInventory(root)).toBe(first);
    // A rewrite — a fresh scan — is picked up, not served stale.
    writeFileSync(path, JSON.stringify({ plugins: [entry('one'), entry('two')], failed: [] }));
    const second = readInventory(root);
    expect(second?.plugins.map((p) => p.name)).toEqual(['one', 'two']);
    expect(second).not.toBe(first);
    // Same byte length, different bytes — a version bump is the real
    // shape of this — so size cannot catch it; the timestamps do.
    const sameSize = JSON.stringify({ plugins: [entry('one'), entry('TWO')], failed: [] });
    expect(sameSize.length).toBe(
      JSON.stringify({ plugins: [entry('one'), entry('two')], failed: [] }).length,
    );
    // On Windows this rewrite can land in the same timestamp tick as the
    // write above, so no timestamp moves and the cache serves 'two'. The
    // next test gives the inferred cause and waits out a tick the same way.
    if (process.platform === 'win32') await new Promise((done) => setTimeout(done, 50));
    writeFileSync(path, sameSize);
    const third = readInventory(root);
    expect(third).not.toBe(second);
    expect(third?.plugins.map((p) => p.name)).toEqual(['one', 'TWO']);
    // A missing inventory is still simply absent, cached or not.
    expect(readInventory(join(root, 'nowhere'))).toBeUndefined();
  });

  it('re-reads a same-size replacement that preserves mtime (Codex on #152)', async () => {
    // The case mtime + size cannot see — cp -p, a restored backup: the
    // rewrite keeps the byte length and the timestamp. ctime is what
    // catches it, because the filesystem stamps it on any write and
    // userland cannot set it back.
    const { readInventory } = await import('./plugins.js');
    const path = join(root, '.field/plugins.json');
    const pinned = new Date('2026-01-01T00:00:00Z');
    writeFileSync(path, JSON.stringify({ plugins: [entry('aaa')], failed: [] }));
    utimesSync(path, pinned, pinned);
    const first = readInventory(root);
    expect(first?.plugins[0]?.name).toBe('aaa');
    // On Windows the rewrite below can land inside the same change-time
    // tick as the write above, so ctime does not move and the cache keeps
    // serving 'aaa'. The cause is inferred, not measured: NTFS stamps
    // ChangeTime from the system clock, which advances in ticks of about
    // 15.6 ms. A real cp -p or restore is never that close to the read
    // before it, so the test waits out one tick there.
    if (process.platform === 'win32') await new Promise((done) => setTimeout(done, 50));
    // Same length, same pinned mtime — only ctime and content differ.
    writeFileSync(path, JSON.stringify({ plugins: [entry('bbb')], failed: [] }));
    utimesSync(path, pinned, pinned);
    const replaced = readInventory(root);
    expect(replaced?.plugins[0]?.name).toBe('bbb');
  });
});

describe.skipIf(!binary || !haveFixture)('scan output shape', () => {
  it('emits parseable NDJSON the inventory schema accepts', () => {
    const out = execFileSync(binary!, ['--scan', 'vst3'], {
      encoding: 'utf8',
      env: { ...process.env, FIELD_PLUGIN_PATH: fixtureDir! },
    });
    const lines = out.split('\n').filter((line) => line.trim() !== '');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const parsed: unknown = JSON.parse(line);
      const failure = z.object({ failed: z.string() }).safeParse(parsed);
      if (!failure.success) pluginInfoSchema.parse(parsed);
    }
  });
});
