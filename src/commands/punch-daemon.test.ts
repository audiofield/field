import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { AudiodClient, daemonBinary } from '../audiod/client.js';
import type { AnyTake, AudiodEvent } from '../audiod/protocol.js';
import { compileSession } from '../graph/live.js';
import { loadProject } from '../model/project.js';
import { createSong } from './create.js';
import { importAsset } from './import.js';
import { init } from './init.js';
import { playLiveSession } from './play.js';
import { passesNote, recordTake } from './record.js';
import { writeCompactSong } from '../testing/compact-song.js';
import { removeTempProject } from '../testing/temp.js';

// Punch-out, the region loop, and loop takes (recording.md §10.4,
// chunk 4). The null clock's sawtooth (player.cpp) is what makes the
// loop handoff provable: consecutive takes must meet on consecutive
// steps of the input clock, or a sample was lost or repeated at the
// wrap.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

const NULL_RATE = 48000;
const SAW_STEP = 2 / NULL_RATE;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function assertGapless(samples: Float32Array): void {
  for (let i = 1; i < samples.length; i++) {
    const d = samples[i]! - samples[i - 1]!;
    if (Math.abs(d - SAW_STEP) >= 1e-6 && Math.abs(d - (SAW_STEP - 2)) >= 1e-6) {
      throw new Error(`discontinuity at sample ${i}: ${samples[i - 1]} → ${samples[i]}`);
    }
  }
}

// Where a sample of the null input's sawtooth falls on its one-second
// ramp, in input-clock samples (player.cpp).
const clockOf = (sample: number): number => Math.round(((sample + 1) / 2) * NULL_RATE) % NULL_RATE;

// Two consecutive loop takes meet on the input clock across their wrap:
// the second's first sample is one step past the first's last, plus any
// whole passes the daemon skipped between them for want of a take ready
// at a wrap (recording.md §15.4). A sample lost or repeated at the wrap
// moves it off that grid.
function assertMeetsAcrossPasses(previous: Float32Array, next: Float32Array, pass: number): void {
  const steps = (clockOf(next[0]!) - clockOf(previous[previous.length - 1]!) + NULL_RATE) % NULL_RATE;
  expect((steps - 1) % pass).toBe(0);
}

// Polls status until `count` takes have landed. Every poll must still
// report the loop, a recording record with its take count, because a
// daemon that lost track of the pass it is on reports neither (#203).
async function followLoop(client: AudiodClient, takes: AnyTake[], count: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (takes.length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} passes to land`);
    const { record } = await client.status();
    expect(record).toMatchObject({ state: 'recording', loop: true });
    expect(record?.loop_takes).toBeTypeOf('number');
    await sleep(50);
  }
}

describe('the loop line', () => {
  it('names the pass, and says how many passes were lost whenever any were', () => {
    expect(passesNote({})).toBe('');
    expect(passesNote({ loop: true, loop_takes: 0, missed: 0 })).toBe('  take 1');
    expect(passesNote({ loop: true, loop_takes: 5 })).toBe('  take 6');
    expect(passesNote({ loop: true, loop_takes: 5, missed: 1 })).toBe('  take 6, 1 pass missed');
    expect(passesNote({ loop: true, loop_takes: 7, missed: 2 })).toBe('  take 8, 2 passes missed');
  });
});

describe.skipIf(!binary)('punch-out and loop takes', () => {
  let root: string;

  beforeEach(async () => {
    process.env['FIELD_AUDIOD_NULL'] = '1';
    root = mkdtempSync(join(tmpdir(), 'field-punch-'));
    init({ dir: root, name: 'punch' });
    createSong(root, 'creek'); // 120 bpm 4/4: a beat is 24000 samples, a bar 96000
    await bedSong('creek', NULL_RATE * 12); // 12 s
  });

  // A song whose output plays a bed of `frames` on a track of its own, as a
  // package places audio, beside any `tracks` given.
  async function bedSong(song: string, frames: number, tracks: Record<string, string[]> = {}): Promise<void> {
    const src = join(root, '..', `field-punch-bed-${Math.random()}.wav`);
    writeWavFloat32(src, NULL_RATE, [new Float32Array(frames).fill(0.1)]);
    try {
      await importAsset(root, song, src, 'bed');
    } finally {
      rmSync(src, { force: true });
    }
    writeCompactSong(root, song, { tracks: { bed: ['inputs:', '  - audio: bed', '    anchor: absolute', '    at: 0'], ...tracks } });
  }

  const bedFile = () => join(root, 'songs/creek.field/audio/bed/bed.wav');

  afterEach(async () => {
    delete process.env['FIELD_AUDIOD_NULL'];
    delete process.env['FIELD_AUDIOD_SERVICE_STALL_MS'];
    delete process.env['FIELD_AUDIOD_OPEN_STALL_MS'];
    delete process.env['FIELD_AUDIOD_LATCH_STALL_MS'];
    try {
      const client = await AudiodClient.connect(root, { spawnIfNeeded: false });
      await client.quit();
      client.close();
    } catch {
      // no daemon left behind
    }
    await removeTempProject(root);
  });

  it('a take at `at` on a bed already playing starts there, however long its transactions take to open', { timeout: 15_000 }, async () => {
    // Opening a take's transactions outlasts many blocks here, as a slow
    // disk would; a bed already playing must not carry the take past `at`
    // meanwhile, live or from a file. Each block also waits between its
    // pull and its latch, which is where record's jump can land, so a
    // block that read its position before the jump must not latch it.
    process.env['FIELD_AUDIOD_OPEN_STALL_MS'] = '200';
    process.env['FIELD_AUDIOD_LATCH_STALL_MS'] = '4';
    const client = await AudiodClient.connect(root, { nullOutput: true });
    try {
      const { session } = await compileSession(root, 'creek');
      for (const load of [() => client.session(session), () => client.load(bedFile())]) {
        await load();
        await client.arm('//songs/creek/track:master', 1);
        for (let i = 0; i < 4; i++) {
          await client.locate(NULL_RATE * 3);
          await client.play();
          await sleep(150);
          const started = await client.record(24000);
          expect(started.started_at_samples).toBe(24000);
          const take = (await client.stop()).take!;
          expect(take.started_at_samples).toBe(24000);
        }
        // An `at` past the bed's end is refused once the transactions are
        // open, and leaves none of them behind.
        const before = (await client.recordings()).recordings.length;
        await expect(client.record(NULL_RATE * 100)).rejects.toThrow('locate out of range');
        expect((await client.recordings()).recordings).toHaveLength(before);
        await client.disarm();
      }
    } finally {
      client.close();
    }
  });

  it('a loop take refused at its jump leaves the session unlooped, as a stop does', { timeout: 15_000 }, async () => {
    const client = await AudiodClient.connect(root, { nullOutput: true });
    try {
      await client.session((await compileSession(root, 'creek')).session);
      await client.arm('//songs/creek/track:master', 1);
      // The region fits, so record sets it, and the pre-roll before zero
      // is refused at the jump, once the transactions are open.
      await expect(client.record(24000, -100, 48000, true)).rejects.toThrow('locate out of range');
      const status = await client.status();
      expect(status.looping).toBe(false);
      expect(status.loop_from).toBeUndefined();
      expect(status.record?.state).toBe('armed');
      await client.disarm();
    } finally {
      client.close();
    }
  });

  it('a region loop wraps the live session between its bounds, and clears', { timeout: 15_000 }, async () => {
    const client = await AudiodClient.connect(root, { nullOutput: true });
    try {
      expect(client.supports('loop-region')).toBe(true);
      expect(client.supports('record-until')).toBe(true);
      const { session } = await compileSession(root, 'creek');
      await client.session(session);
      await expect(client.loop(48000, 24000)).rejects.toThrow('0 <= from < to');
      await expect(client.loop(0, NULL_RATE * 100)).rejects.toThrow('past the session');
      // A half-second region from beat 2: positions stay inside it and
      // come back around.
      await client.loop(24000, 48000);
      let status = await client.status();
      expect(status.loop_from).toBe(24000);
      expect(status.loop_to).toBe(48000);
      expect(status.looping).toBe(true);
      await client.locate(24000);
      await client.play();
      const seen: number[] = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 1600) {
        seen.push((await client.status()).sample);
        await sleep(60);
      }
      expect(seen.every((s) => s >= 24000 && s < 48000)).toBe(true);
      expect(seen.some((s, i) => i > 0 && s < seen[i - 1]!)).toBe(true); // it wrapped
      expect((await client.status()).state).toBe('playing'); // and never finished
      await client.stop();
      await client.loop(); // clears
      status = await client.status();
      expect(status.loop_from).toBeUndefined();
      expect(status.looping).toBe(false);
      // A file bed has no region loop.
      await client.load(bedFile());
      await expect(client.loop(0, 1000)).rejects.toThrow('needs a live session');
    } finally {
      client.close();
    }
  });

  it('a punch-out ends the take on the exact sample while the transport rolls on', { timeout: 15_000 }, async () => {
    const client = await AudiodClient.connect(root, { nullOutput: true });
    const events: AudiodEvent[] = [];
    client.on('event', (e: AudiodEvent) => events.push(e));
    try {
      // Against the live session, whose positions are exact; a file
      // bed's transport position leads its output by the resampler's
      // prefetch (a few samples — recording.md §15), which is why the
      // song is the bed every record flow chooses.
      const { session } = await compileSession(root, 'creek');
      await client.session(session);
      await client.arm('//songs/creek/track:master', 1);
      await expect(client.record(48000, undefined, 24000)).rejects.toThrow('until must be after at');
      await expect(client.record(undefined, undefined, 24000)).rejects.toThrow('needs at');
      await client.record(48000, undefined, 72000); // half a second, beat 3 to beat 4
      expect((await client.status()).record?.until).toBe(72000);
      await waitFor(async () => (await client.status()).record?.state === 'armed', 5000, 'the take to end');
      const landed = events.find((e) => e.event === 'take');
      expect(landed?.event).toBe('take');
      const take = (landed as { take: AnyTake }).take;
      expect(take.started_at_samples).toBe(48000);
      expect(take.frames).toBe(24000); // exactly until − at
      expect((await client.status()).state).toBe('playing'); // the mix played on
      const wav = readWav(join(root, take.file)).channels[0]!;
      expect(wav.length).toBe(24000);
      assertGapless(wav);
      await client.stop();
    } finally {
      client.close();
    }
  });

  it('a loop take lands one take per pass, gapless across the wrap', { timeout: 20_000 }, async () => {
    const client = await AudiodClient.connect(root, { nullOutput: true });
    const takes: AnyTake[] = [];
    client.on('event', (e: AudiodEvent) => {
      if (e.event === 'take') takes.push(e.take);
    });
    try {
      await client.load(bedFile());
      await client.arm('//songs/creek/track:master', 1);
      await expect(client.record(24000, undefined, 48000, true)).rejects.toThrow('need a live session');
      const { session } = await compileSession(root, 'creek');
      await client.session(session);
      await client.arm('//songs/creek/track:master', 1);
      await expect(client.record(24000, undefined, undefined, true)).rejects.toThrow('needs until');
      // Beat 2 to beat 3, looping: every half second a take.
      await client.record(24000, undefined, 48000, true);
      let status = await client.status();
      expect(status.loop_from).toBe(24000);
      expect(status.loop_to).toBe(48000);
      expect(status.record).toMatchObject({ state: 'recording', loop: true, until: 48000 });
      await waitFor(async () => takes.length >= 3, 6000, 'three passes to land');
      status = await client.status();
      expect(status.record?.loop_takes).toBeGreaterThanOrEqual(3);
      // Whether a pass is skipped is the scheduler's: the message thread
      // opens each pass's take once the wrap before it took the last one
      // over, and a runner that holds it, or the null clock, for longer
      // than a pass skips one, which the daemon counts and goes on past.
      // The skipping tests below hold that; this one holds the takes.
      expect(status.record?.missed).toBeTypeOf('number');
      const partial = (await client.stop()).take!;
      // Every full pass is exactly the region long and starts at its top,
      // however many landed before the stop.
      const full = takes.slice(0, -1);
      expect(full.length).toBeGreaterThanOrEqual(3);
      for (const take of full) {
        expect(take.started_at_samples).toBe(24000);
        expect(take.frames).toBe(24000);
      }
      // The partial pass the stop ended is a take too, shorter than a pass.
      expect(partial.started_at_samples).toBe(24000);
      expect(partial.frames!).toBeLessThan(24000);
      // Gapless: each take is itself continuous, and consecutive takes
      // meet on consecutive steps of the input clock, or on whole passes
      // past them where one was skipped.
      const wavs = takes.map((t) => readWav(join(root, t.file)).channels[0]!);
      for (const wav of wavs) assertGapless(wav);
      for (let i = 1; i < wavs.length; i++) assertMeetsAcrossPasses(wavs[i - 1]!, wavs[i]!, 24000);
      // The region was the take's: gone with it.
      expect((await client.status()).loop_from).toBeUndefined();
      expect((await client.status()).record?.state).toBe('armed');
      // No standby was left behind as an empty transaction: every
      // transaction on disk is a finalized take, and the stop's partial
      // one reached the event stream like the rest.
      expect(takes.at(-1)!.id).toBe(partial.id);
      const { recordings } = await client.recordings();
      expect(recordings.every((r) => r.complete)).toBe(true);
      expect(recordings).toHaveLength(takes.length);
    } finally {
      client.close();
    }
  });

  // Blocks start on a grid the locate to `at` sets. A region a whole
  // number of blocks long ends a block exactly on `until` every pass,
  // and the block after it already begins at `at`, so that is the only
  // block that can end the pass.
  it('a region a whole number of blocks long ends every pass on its until', { timeout: 20_000 }, async () => {
    const client = await AudiodClient.connect(root, { nullOutput: true });
    const takes: AnyTake[] = [];
    client.on('event', (e: AudiodEvent) => {
      if (e.event === 'take') takes.push(e.take);
    });
    try {
      const { session } = await compileSession(root, 'creek');
      await client.session(session);
      await client.arm('//songs/creek/track:master', 1);
      await client.record(24000, undefined, 24000 + 48 * 512, true); // 48 null-clock blocks
      await followLoop(client, takes, 3, 8000);
      const passes = [...takes];
      await client.stop();
      for (const take of passes) {
        expect(take.started_at_samples).toBe(24000);
        expect(take.frames).toBe(48 * 512);
        assertGapless(readWav(join(root, take.file)).channels[0]!);
      }
    } finally {
      client.close();
    }
  });

  // A pass the heartbeat could not open a take for ahead of its wrap is
  // skipped whole and counted, and the loop goes on (recording.md §15.4).
  // These two hold that when the message thread falls behind the wraps:
  // once by a region shorter than the heartbeat's tick, once by the
  // heartbeat stalling while it finalizes (#203).
  it('a loop shorter than the heartbeat tick goes on landing whole passes, and counts the ones it skips', { timeout: 20_000 }, async () => {
    const client = await AudiodClient.connect(root, { nullOutput: true });
    const takes: AnyTake[] = [];
    client.on('event', (e: AudiodEvent) => {
      if (e.event === 'take') takes.push(e.take);
    });
    try {
      const { session } = await compileSession(root, 'creek');
      await client.session(session);
      await client.arm('//songs/creek/track:master', 1);
      // A tenth of a second from beat 2. The heartbeat ticks every 250
      // ms, so at least two wraps fall between any two ticks.
      await client.record(24000, undefined, 28800, true);
      await followLoop(client, takes, 4, 10_000);
      const status = await client.status();
      expect(status.record?.missed).toBeGreaterThan(0);
      expect(status.record?.loop_takes).toBeGreaterThanOrEqual(4);
      await client.stop();
      // Every take is a whole pass, never one begun mid-pass, and the
      // passes skipped between two takes are whole ones too.
      const wavs = takes.slice(0, 4).map((take) => readWav(join(root, take.file)).channels[0]!);
      for (const take of takes.slice(0, 4)) {
        expect(take.started_at_samples).toBe(24000);
        expect(take.frames).toBe(4800);
      }
      for (const wav of wavs) assertGapless(wav);
      for (let i = 1; i < wavs.length; i++) assertMeetsAcrossPasses(wavs[i - 1]!, wavs[i]!, 4800);
      // The take opened for a pass the stop cut off before it began is
      // not left behind.
      const { recordings } = await client.recordings();
      expect(recordings.every((r) => r.complete)).toBe(true);
      expect(recordings).toHaveLength(takes.length);
    } finally {
      client.close();
    }
  });

  it('a heartbeat that stalls across a wrap keeps the loop, its count, and whole passes', { timeout: 30_000 }, async () => {
    // Longer than the region, so a wrap falls inside every finalize.
    process.env['FIELD_AUDIOD_SERVICE_STALL_MS'] = '600';
    const client = await AudiodClient.connect(root, { nullOutput: true });
    const takes: AnyTake[] = [];
    client.on('event', (e: AudiodEvent) => {
      if (e.event === 'take') takes.push(e.take);
    });
    try {
      const { session } = await compileSession(root, 'creek');
      await client.session(session);
      await client.arm('//songs/creek/track:master', 1);
      await client.record(24000, undefined, 48000, true);
      await followLoop(client, takes, 3, 20_000);
      await client.stop();
      for (const take of takes.slice(0, 3)) {
        expect(take.started_at_samples).toBe(24000);
        expect(take.frames).toBe(24000);
        assertGapless(readWav(join(root, take.file)).channels[0]!);
      }
      const { recordings } = await client.recordings();
      expect(recordings.every((r) => r.complete)).toBe(true);
      expect(recordings).toHaveLength(takes.length);
    } finally {
      client.close();
    }
  });

  // `field play --watch` swaps the session on an edit, and landing a
  // loop take is one. The region is the take's, so the swap must carry
  // it, or the clock runs past `until` and every block ends a pass.
  it('a session swap mid-loop carries the take region, and one it does not fit is refused', { timeout: 20_000 }, async () => {
    // A second song whose bed, three quarters of a second, ends before
    // the region does.
    createSong(root, 'rill');
    await bedSong('rill', 36000);
    const client = await AudiodClient.connect(root, { nullOutput: true });
    const takes: AnyTake[] = [];
    client.on('event', (e: AudiodEvent) => {
      if (e.event === 'take') takes.push(e.take);
    });
    try {
      const { session } = await compileSession(root, 'creek');
      const { session: short } = await compileSession(root, 'rill');
      await client.session(session);
      await client.arm('//songs/creek/track:master', 1);
      await client.record(24000, undefined, 48000, true);
      await followLoop(client, takes, 1, 6000);
      await expect(client.session(short)).rejects.toThrow('does not fit');
      await client.session(session);
      const landed = takes.length;
      const status = await client.status();
      expect(status.loop_from).toBe(24000);
      expect(status.loop_to).toBe(48000);
      // The swap fell in pass `landed`, or in the next one when its wrap
      // had not been serviced yet, so the pass after those is wholly the
      // swapped session's.
      await followLoop(client, takes, landed + 3, 8000);
      const passes = [...takes]; // whole passes; the stop's partial one lands after
      await client.stop();
      for (const take of passes) {
        expect(take.started_at_samples).toBe(24000);
        expect(take.frames).toBeGreaterThanOrEqual(24000);
        assertGapless(readWav(join(root, take.file)).channels[0]!);
      }
      // A block the callback misses while the swap holds the session's
      // lock still records, so only the passes clear of the swap are
      // held to the region's length exactly.
      expect(passes[0]!.frames).toBe(24000);
      expect(passes[landed + 2]!.frames).toBe(24000);
      const { recordings } = await client.recordings();
      expect(recordings.every((r) => r.complete)).toBe(true);
      expect(recordings).toHaveLength(takes.length);
    } finally {
      client.close();
    }
  });

  it('field record --until lands the take and stops; --loop lands one per pass until ctrl-c', { timeout: 30_000 }, async () => {
    // A package's track records with no record entry to name.
    writeCompactSong(root, 'creek', {
      tracks: { bed: ['inputs:', '  - audio: bed', '    anchor: absolute', '    at: 0'], 'lead-vocal': ['inputs: []'] },
    });
    const project = loadProject(root);
    await expect(recordTake(root, project, 'creek/track:lead-vocal', { loop: true }, {})).rejects.toThrow(
      '--loop needs --until',
    );
    await expect(recordTake(root, project, 'creek/track:lead-vocal', { until: '2' }, {})).rejects.toThrow(
      '--until needs --at',
    );

    // Punch-out: bar 1 beat 2 to bar 1 beat 4 lands exactly two beats
    // and the command returns on its own.
    const lines: string[] = [];
    const punched = await recordTake(
      root,
      project,
      'creek/track:lead-vocal',
      { input: 1, at: '1.2', until: '1.4' },
      { onStarted: (line) => lines.push(line) },
    );
    expect(lines[0]).toMatch(/^recording take-\S+ from 1\.2\.1 \(0:00\.5\) to 1\.4\.1 \(0:01\.5\)$/);
    expect(punched.takes).toHaveLength(1);
    expect(punched.takes[0]!.take.frames).toBe(48000);
    expect(punched.takes[0]!.landed.row.started_at_samples).toBe(24000);
    let client = await AudiodClient.connect(root, { spawnIfNeeded: false });
    expect((await client.status()).state).toBe('stopped');
    client.close();

    // Loop takes: a half-bar region, three passes, then ctrl-c.
    const landedLines: string[] = [];
    let interrupted = false;
    const looped = await recordTake(
      root,
      project,
      'creek/track:lead-vocal',
      { input: 1, at: '2.1', until: '2.3', loop: true },
      {
        onStarted: (line) => lines.push(line),
        onTake: (landed) => {
          landedLines.push(`${landed.asset} ${landed.row.started_at_samples} ${landed.frames}`);
          if (landedLines.length >= 3) interrupted = true;
        },
        interrupted: () => interrupted,
      },
    );
    expect(lines[1]).toMatch(/to 2\.3\.1 \(0:03\.0\), looping — a take per pass$/);
    expect(looped.missed).toBe(0); // a bar-long region is well past the daemon's tick
    // Three full passes and the partial one ctrl-c ended, all landed, all
    // at the region's top, the last one on top.
    expect(looped.takes.length).toBeGreaterThanOrEqual(4);
    for (const { landed } of looped.takes) expect(landed.row.started_at_samples).toBe(96000);
    for (const { take } of looped.takes.slice(0, 3)) expect(take.frames).toBe(48000);
    // Each take is the app's take on the track, with its own part; the
    // punch-out take's is there too.
    const pkg = join(root, 'songs/creek.field');
    const assets = [punched.takes[0]!.landed.asset, ...looped.takes.map(({ landed }) => landed.asset)];
    for (const asset of assets) {
      expect(parse(readFileSync(join(pkg, 'audio', asset, 'audio.yaml'), 'utf8'))).toMatchObject({ type: 'take', track: 'lead-vocal' });
    }
    const parts = readdirSync(join(pkg, 'tracks/lead-vocal/parts')).filter((f) => f.endsWith('.yaml'));
    expect(parts.sort()).toEqual(assets.map((a) => `${a}.yaml`).sort());
    // The newest pass plays over the ones before it: where the region
    // starts, the track plays the last take, which the stop cut short.
    const raised = (asset: string) =>
      Date.parse((parse(readFileSync(join(pkg, 'tracks/lead-vocal/parts', `${asset}.yaml`), 'utf8')) as { raised: { at: string } }).raised.at);
    const last = looped.takes.at(-1)!.landed.asset;
    for (const asset of assets.slice(0, -1)) expect(raised(asset)).toBeLessThan(raised(last));
    const vocal = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'lead-vocal')!.data.inputs;
    expect(vocal.find((e) => e.at === 96000)?.audio).toBe(last);
    expect(existsSync(join(root, '.field/recording', last))).toBe(false);
    client = await AudiodClient.connect(root, { spawnIfNeeded: false });
    const status = await client.status();
    expect(status.state).toBe('stopped');
    expect(status.loop_from).toBeUndefined();
    expect(status.record?.state).toBe('idle');
    client.close();
  });

  it('field play <song> --from --loop is the region loop now, not a refusal', { timeout: 15_000 }, async () => {
    const project = loadProject(root);
    const samples: number[] = [];
    let interrupted = false;
    await playLiveSession(
      root,
      project,
      'creek',
      { from: '1.3', loop: true },
      {
        onPosition: (_line, at) => {
          if (at !== undefined) samples.push(at);
          if (samples.length >= 8) interrupted = true;
        },
        interrupted: () => interrupted,
      },
    );
    // Never before beat 3 (48000), and it came back around at least once
    // in two seconds of a bed that is twelve seconds long.
    expect(samples.every((s) => s >= 48000)).toBe(true);
    const client = await AudiodClient.connect(root, { spawnIfNeeded: false });
    expect((await client.status()).loop_from).toBeUndefined(); // cleared with the play
    client.close();
  });
});
