import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BuildOutcome, GeneratorRunner } from '../graph/build.js';
import { sha256Text } from '../hash.js';
import { TAKES_FILENAME } from '../schema/index.js';
import { createSong } from './create.js';
import { importAsset } from './import.js';
import { init } from './init.js';
import { watchBuild, type WatchOptions } from './watch.js';
import { writeCompactSong, type CompactTexts } from '../testing/compact-song.js';

// The watch loop against a real project and real FS events (FSEvents via
// fs.watch — macOS is the charter): baseline build, hash-moved reporting,
// the check-gate, and no-op silence. Debounce is shrunk so the tests wait
// on outcomes, not the clock.

let root: string;

// A tiny valid 48 kHz 16-bit mono WAV (100 samples of silence).
function writeWav(path: string): void {
  const n = 100;
  const data = Buffer.alloc(n * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(96000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
}

// The song's tracks so far, which each writeSound writes again as the
// package, with any other files the texts name.
let sounds: Record<string, string>;
const writeSound = (name: string, yaml: string, files?: CompactTexts['files']) => {
  sounds[name] = yaml;
  writeCompactSong(root, 'creek', { tracks: sounds, ...(files !== undefined ? { files } : {}) });
};
const pkg = () => join(root, 'songs/creek.field');

const eqYaml = (frequency: number) =>
  [
    'name: pad-eq',
    'inserts:',
    '  - effect: eq',
    '    bands:',
    '      - type: lowpass',
    `        frequency: ${frequency}`,
    'inputs:',
    '  - audio: pad',
    '',
  ].join('\n');

const runner: GeneratorRunner = async (node, _inputPaths, outputPath) => {
  // Parameter-sensitive fake: output content tracks the spec, so a
  // parameter edit moves the output hash the way a real render would.
  writeFileSync(outputPath, JSON.stringify({ label: node.label, spec: node.spec }));
};

type Recorded =
  | { kind: 'outcomes'; outcomes: BuildOutcome[]; changed: BuildOutcome[] }
  | { kind: 'diagnostics'; lines: string[] }
  | { kind: 'error'; message: string; phase: string };

function startWatch(patterns: string[], extra: Partial<WatchOptions> = {}) {
  const events: Recorded[] = [];
  // Each event the watch found unchanged and built nothing for, with how
  // many events came before it.
  const unchanged: { filename: string; after: number }[] = [];
  const abort = new AbortController();
  const done = watchBuild(
    root,
    patterns,
    { debounceMs: 50, signal: abort.signal, runner, ...extra },
    {
      onOutcomes: (outcomes, changed) => events.push({ kind: 'outcomes', outcomes, changed }),
      onDiagnostics: (lines) => events.push({ kind: 'diagnostics', lines }),
      onError: (err, phase) => events.push({ kind: 'error', message: err.message, phase }),
      onUnchanged: (filename) => unchanged.push({ filename, after: events.length }),
    },
  );
  return { events, unchanged, abort, done };
}

// Waits for the watch to stop emitting: two consecutive windows with no
// new events. FSEvents delivers on its own schedule, so "nothing happened
// because of what I just did" is only measurable from a quiet baseline.
async function quiet(events: Recorded[], window = 300, deadlineMs = 6000): Promise<void> {
  const start = Date.now();
  for (;;) {
    const before = events.length;
    await new Promise((r) => setTimeout(r, window));
    if (events.length === before) return;
    // A watcher that never settles is a failure to report, not a reason
    // to hang until vitest's timeout kills the whole file.
    if (Date.now() - start > deadlineMs) {
      throw new Error(`watch never settled: ${events.length} events and still arriving`);
    }
  }
}

// Polls until get() returns something, or the deadline passes.
async function until<T>(get: () => T | undefined, ms = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() - start > ms) throw new Error('timed out waiting for a watch event');
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'field-watch-'));
  init({ dir: root, name: 'test-album' });
  createSong(root, 'creek');
  sounds = {};
  const src = join(root, '..', `field-watch-src-${Math.random()}.wav`);
  writeWav(src);
  await importAsset(root, 'creek', src, 'pad');
  rmSync(src);
  writeSound('pad-eq', eqYaml(700));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('watchBuild', { timeout: 20_000 }, () => {
  it("bounces a song package's generated renders on each pass, and settles", async () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    writeCompactSong(root, 'creek', {
      tracks: { tone: 'inputs:\n  - supercollider:\n      source: tone.scd\n      seed: 1\n      duration: 1\n' },
    });
    const { events, abort, done } = startWatch(['//songs/creek/track:master']);
    await until(() => events.find((e) => e.kind === 'outcomes'));
    await quiet(events);
    abort.abort();
    await done;
    const renders = readdirSync(join(pkg(), 'renders'));
    expect(renders).toHaveLength(1);
    expect(readFileSync(join(pkg(), 'tracks/tone/parts/tone.yaml'), 'utf8').split('\n')[0]).toBe(`render: ${renders[0]!.slice(0, -4)}`);
  });

  it('baselines, then reports the label whose output hash moved', async () => {
    const { events, abort, done } = startWatch(['//songs/creek/track:pad-eq']);
    const first = await until(() => events.find((e) => e.kind === 'outcomes'));
    expect(first.kind).toBe('outcomes');
    if (first.kind !== 'outcomes') return;
    expect(first.changed).toEqual([]); // the baseline is not a change
    expect(first.outcomes.some((o) => o.label.endsWith(':pad-eq'))).toBe(true);

    writeSound('pad-eq', eqYaml(400));
    const moved = await until(() => {
      const later = events.filter((e) => e.kind === 'outcomes').slice(1);
      return later.find((e) => e.kind === 'outcomes' && e.changed.length > 0);
    });
    if (moved.kind !== 'outcomes') return;
    expect(moved.changed.map((o) => o.label)).toEqual(['//songs/creek/track:pad-eq']);

    abort.abort();
    await done;
  });

  it('a red project prints diagnostics, keeps the baseline, and recovers', async () => {
    const { events, abort, done } = startWatch(['//songs/creek/track:pad-eq']);
    await until(() => events.find((e) => e.kind === 'outcomes'));

    // A package's YAML is the writer's, so the break goes in the track's
    // file in place, as a type of track this Field doesn't read. (Its
    // reader passes over a file that isn't YAML without a diagnostic.)
    writeFileSync(join(pkg(), 'tracks/pad-eq/track.yaml'), 'name: pad-eq\ntype: bus\n');
    const red = await until(() => events.find((e) => e.kind === 'diagnostics'));
    if (red.kind !== 'diagnostics') return;
    expect(red.lines.join('\n')).toContain('pad-eq');

    // Fixing the file rebuilds against the last GOOD baseline: the rate
    // moved from 96000 to 44100, so the recovery reports a change.
    writeSound('pad-eq', eqYaml(400));
    const recovered = await until(() =>
      events.find((e) => e.kind === 'outcomes' && e.changed.length > 0),
    );
    if (recovered.kind !== 'outcomes') return;
    expect(recovered.changed.map((o) => o.label)).toEqual(['//songs/creek/track:pad-eq']);

    abort.abort();
    await done;
  });

  it('a warning reports and the build still proceeds (nested-tracks.md §19 chunk 4)', async () => {
    const { events, abort, done } = startWatch(['//songs/creek/track:pad-eq']);
    await until(() => events.find((e) => e.kind === 'outcomes'));

    // An effect Field doesn't play yet is a warning: the edit must report
    // it AND rebuild — the frequency moved in the same write, so a change
    // proves the build ran rather than waiting for the file to come clean.
    // (A dangling send was the warning here, which a package can't hold.)
    writeSound('pad-eq', eqYaml(400), { 'tracks/pad-eq/inserts/squash.yaml': ['effect: compressor', 'position: 2'] });
    const warned = await until(() =>
      events.find((e) => e.kind === 'diagnostics' && e.lines.join().includes('warning:')),
    );
    if (warned.kind !== 'diagnostics') return;
    expect(warned.lines.join()).toContain('tracks/pad-eq/inserts/squash.yaml: warning:');
    expect(warned.lines.join()).toContain('which this Field does not play yet');
    const rebuilt = await until(() =>
      events.find((e) => e.kind === 'outcomes' && e.changed.length > 0),
    );
    if (rebuilt.kind !== 'outcomes') return;
    expect(rebuilt.changed.map((o) => o.label)).toEqual(['//songs/creek/track:pad-eq']);

    abort.abort();
    await done;
  });

  it('a no-op edit rebuilds to silence: cache hits, nothing changed', async () => {
    const { events, abort, done } = startWatch(['//songs/creek/track:pad-eq']);
    await until(() => events.find((e) => e.kind === 'outcomes'));

    // A comment is invisible to the parsed spec — the action key holds,
    // the output hash holds, and the report says so (watch.md §1.3: a
    // fmt pass is all cache hits).
    const file = join(pkg(), 'tracks/pad-eq/track.yaml');
    writeFileSync(file, `# tweaked comment\n${readFileSync(file, 'utf8')}`);
    const quiet = await until(() => {
      const later = events.filter((e) => e.kind === 'outcomes').slice(1);
      return later[0];
    });
    if (quiet.kind !== 'outcomes') return;
    expect(quiet.changed).toEqual([]);
    expect(quiet.outcomes.every((o) => o.cached)).toBe(true);

    abort.abort();
    await done;
  });

  it('a loader throw routes to onError and the watch survives (P2)', async () => {
    const { events, abort, done } = startWatch(['//songs/creek/track:pad-eq']);
    await until(() => events.find((e) => e.kind === 'outcomes'));

    // The reviewer's repro: a dangling symlink directly under songs/
    // makes loadProject itself throw (statSync on the song scan) — not a
    // diagnostic, a loader crash. The session must report and wait, not
    // die (§1.2).
    const ghost = join(root, 'songs/ghost');
    symlinkSync(join(root, 'nowhere-to-be-found'), ghost);
    const crashed = await until(() => events.find((e) => e.kind === 'error'));
    if (crashed.kind !== 'error') return;
    expect(crashed.message).toBeTruthy();
    expect(crashed.phase).toBe('load'); // the report never blames the build

    // Removing the wreckage plus a real edit: the same session recovers
    // and reports against the last good baseline.
    rmSync(ghost);
    writeSound('pad-eq', eqYaml(400));
    const recovered = await until(() =>
      events.find((e) => e.kind === 'outcomes' && e.changed.length > 0),
    );
    if (recovered.kind !== 'outcomes') return;
    expect(recovered.changed.map((o) => o.label)).toEqual(['//songs/creek/track:pad-eq']);

    abort.abort();
    await done;
  });

  it('a chosen-variant repoint reports with the committed path (#35 P2)', async () => {
    // A hand-authored generative leaf: two committed takes, chosen: 1.
    const writeGenerative = (chosen: number): void => {
      const songDir = pkg();
      mkdirSync(join(songDir, 'audio/gen1'), { recursive: true });
      const variants = ['variant one bytes', 'variant two bytes'].map((content, i) => {
        writeFileSync(join(songDir, `audio/gen1/${i + 1}.wav`), content);
        return { file: `audio/gen1/${i + 1}.wav`, sha256: sha256Text(content) };
      });
      writeSound(
        'gen1',
        [
          'name: gen1',
          'inputs:',
          '  - generative:',
          '      prompt: test keys',
          '      duration_seconds: 10',
          '',
        ].join('\n'),
      );
      // The pick lives beside the audio (bloom-in-tree.md §7), so this is
      // the file `field choose` rewrites and the one watch must notice.
      writeFileSync(
        join(songDir, 'audio/gen1', TAKES_FILENAME),
        [
          'gen: gen1',
          `chosen: ${chosen}`,
          'variants:',
          ...variants.flatMap((v, i) => [
            `  - file: ${v.file}`,
            '    model: acestep-v15-turbo',
            `    seed: ${7 + i}`,
            `    sha256: ${v.sha256}`,
            "    generated_at: '2026-08-06T00:00:00.000Z'",
          ]),
          '',
        ].join('\n'),
      );
    };
    writeGenerative(1);
    const { events, abort, done } = startWatch(['//songs/creek/gen:gen1']);
    const first = await until(() => events.find((e) => e.kind === 'outcomes'));
    if (first.kind !== 'outcomes') return;
    const base = first.outcomes.find((o) => o.label === '//songs/creek/gen:gen1')!;
    // outputPath is a native absolute path; compare the suffix in the
    // platform separator.
    expect(base.outputPath!.endsWith(['audio', 'gen1', '1.wav'].join(sep))).toBe(true);

    // field choose is exactly this YAML edit (watch.md §1.5): the label's
    // hash moves and the report carries the newly chosen committed file —
    // the path play --watch hands the daemon.
    writeGenerative(2);
    const moved = await until(() =>
      events.find((e) => e.kind === 'outcomes' && e.changed.length > 0),
    );
    if (moved.kind !== 'outcomes') return;
    const repointed = moved.changed.find((o) => o.label === '//songs/creek/gen:gen1')!;
    expect(repointed.outputPath!.endsWith(['audio', 'gen1', '2.wav'].join(sep))).toBe(true);
    expect(repointed.sha256).toBe(sha256Text('variant two bytes'));

    abort.abort();
    await done;
  });

  it('a seeded baseline reports drift on the first build (#35 review)', async () => {
    // play --watch seeds what the daemon started looping; a stale seed
    // (an edit landing before the watcher's first pass) must be reported,
    // not silently absorbed as the baseline.
    const { events, abort, done } = startWatch(
      ['//songs/creek/track:pad-eq'],
      { baseline: new Map([['//songs/creek/track:pad-eq', 'deadbeef'.repeat(8)]]) },
    );
    const first = await until(() => events.find((e) => e.kind === 'outcomes'));
    if (first.kind !== 'outcomes') return;
    expect(first.changed.map((o) => o.label)).toEqual(['//songs/creek/track:pad-eq']);
    abort.abort();
    await done;
  });

  it('an abort landing mid-build suppresses the report (#35 review)', async () => {
    const events: Recorded[] = [];
    const abort = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let executions = 0;
    const stallingRunner: GeneratorRunner = async (node, _inputs, outputPath) => {
      executions++;
      if (executions > 1) await gate; // stall only the rebuild
      writeFileSync(outputPath, JSON.stringify({ spec: node.spec }));
    };
    const done = watchBuild(
      root,
      ['//songs/creek/track:pad-eq'],
      { debounceMs: 50, signal: abort.signal, runner: stallingRunner },
      { onOutcomes: (outcomes, changed) => events.push({ kind: 'outcomes', outcomes, changed }) },
    );
    await until(() => events.find((e) => e.kind === 'outcomes'));

    // Edit, then ctrl-c inside the render — an ordinary way to quit. The
    // stalled build completes after the abort and must report nothing.
    writeSound('pad-eq', eqYaml(400));
    await until(() => (executions >= 2 ? true : undefined));
    abort.abort();
    release();
    await done;
    await new Promise((r) => setTimeout(r, 150)); // a wrong report would land here
    expect(events.filter((e) => e.kind === 'outcomes')).toHaveLength(1); // baseline only
  });

  it('ignores its own output tree, and stays live for real edits', async () => {
    // The build writes .field/ on every pass, so watching it would
    // self-trigger forever (§2). Nothing pinned that until now — and the
    // second half is what makes the first half mean anything: a watcher
    // that had simply died would also report no rebuild.
    const { events, abort, done } = startWatch(['//songs/creek/track:pad-eq']);
    await until(() => events.find((e) => e.kind === 'outcomes'));
    // Settle first: the fixture's own writes (init, createSong, import)
    // can still be in FSEvents' pipeline when the baseline lands, and a
    // straggler rebuild would otherwise be blamed on the probe below.
    await quiet(events);

    const before = events.length;
    mkdirSync(join(root, '.field/out/songs/creek/sounds'), { recursive: true });
    writeFileSync(join(root, '.field/out/songs/creek/sounds/probe.wav'), 'not a rebuild trigger');
    writeFileSync(join(root, '.field/cache/probe.json'), '{}');
    await new Promise((r) => setTimeout(r, 400)); // 8× the debounce
    expect(events).toHaveLength(before);

    writeSound('pad-eq', eqYaml(400));
    const moved = await until(() =>
      events.find((e) => e.kind === 'outcomes' && e.changed.length > 0),
    );
    if (moved.kind !== 'outcomes') return;
    expect(moved.changed.map((o) => o.label)).toEqual(['//songs/creek/track:pad-eq']);

    abort.abort();
    await done;
  });

  it("takes its bounce's writes for its own, and still builds an edit to the part it wrote", async () => {
    // A build writes into a song package: the generated part takes its
    // render's key, and renders/ takes the render. FSEvents reports those
    // writes as it reports an edit, so a watch that took them for one
    // would build twice for every pass that bounced.
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    writeCompactSong(root, 'creek', {
      tracks: { tone: 'inputs:\n  - supercollider:\n      source: tone.scd\n      seed: 1\n      duration: 1\n' },
    });
    const partFile = join('songs/creek.field', 'tracks/tone/parts/tone.yaml');
    const part = join(root, partFile);
    const render = () => readFileSync(part, 'utf8').split('\n')[0];
    const outcomes = (events: Recorded[]) => events.filter((e) => e.kind === 'outcomes');
    const { events, unchanged, abort, done } = startWatch(['//songs/creek/track:master']);
    await until(() => events.find((e) => e.kind === 'outcomes'));

    // A user's new seed in the part's entry builds, and the bounce writes
    // the new render's key into that part. Returns how many events there
    // were up to the edit's report.
    const reseed = async (from: number, to: number): Promise<number> => {
      const after = events.length;
      const was = render();
      writeFileSync(part, readFileSync(part, 'utf8').replace(`seed: ${from}`, `seed: ${to}`));
      const moved = await until(() => {
        const at = events.findIndex((e, i) => i >= after && e.kind === 'outcomes' && e.changed.length > 0);
        return at === -1 ? undefined : at;
      });
      const report = events[moved];
      expect(report?.kind === 'outcomes' && report.changed.map((o) => o.label)).toContain('//songs/creek/gen:tone');
      expect(render()).not.toBe(was);
      return moved + 1;
    };
    const reported = await reseed(1, 2);

    // FSEvents reports the bounce's rewrite of the part after the build
    // reports, and the watch finds it unchanged, so no build follows: one
    // would begin a debounce after the event.
    await until(() => unchanged.find((u) => u.filename === partFile && u.after >= reported));
    await new Promise((r) => setTimeout(r, 400)); // 8x the debounce
    expect(outcomes(events.slice(reported))).toEqual([]);

    // The part the bounce just wrote is still the user's to edit.
    await reseed(2, 3);

    abort.abort();
    await done;
  });

  it('an aborted session resolves', async () => {
    const { abort, done } = startWatch(['//songs/creek/track:pad-eq']);
    abort.abort();
    await done;
  });
});
