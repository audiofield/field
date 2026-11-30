import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonBinary } from '../audiod/client.js';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { buildLabels } from '../commands/build.js';
import { check } from '../commands/check.js';
import { init } from '../commands/init.js';
import { timeHash } from './time.js';
import { loadProject, type LoadedSong } from '../model/project.js';
import type { InputEntry, Track } from '../schema/index.js';
import { bounceRenders } from './renders.js';
import { timeRecords, yamlText } from './write.js';

// A song package as the Field app saves one: song.yaml at version 16, one
// addition in time/, the output in tracks/master/, and each track a folder
// whose parts place comps of takes.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

const RATE = 48000;
const FLICKS = 14700; // a frame at 48 kHz
const f = (frames: number) => frames * FLICKS;

let root: string;
let pkg: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-package-'));
  init({ dir: root, name: 'album' });
  pkg = join(root, 'songs', 'creek.field');
  write('song.yaml', 'name: creek\ntitle: Creek\nid: 46DB578F-684C-4DDC-8427-BA5E1D9F08F8\nversion: 16\nrate: 48000\n');
  write('app.yaml', 'version: 16\nhistory_step: 11656FE8-017F-42CA-8B4F-2B0556925F4F\n');
  write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 90\nmeter: { numerator: 3, denominator: 4 }\n');
  write('tracks/master/track.yaml', 'name: master\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  const path = join(pkg, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `# saved: 0000\n${text}`);
}

// A take of `frames` frames whose sample i is `value(i)`, with its pin.
function take(id: string, frames: number, value: (i: number) => number, track = 'track-1', channels = 1): void {
  const file = join(pkg, 'audio', id, `${id}.wav`);
  mkdirSync(dirname(file), { recursive: true });
  const data = Float32Array.from({ length: frames }, (_, i) => value(i));
  writeWavFloat32(file, RATE, Array.from({ length: channels }, () => data));
  const bytes = readFileSync(file);
  write(
    `audio/${id}/audio.yaml`,
    [
      'type: take',
      'recording: punch',
      `file: ${id}.wav`,
      `track: ${track}`,
      'started: { source: s1, at: 0 }',
      `sha256: ${createHash('sha256').update(bytes).digest('hex')}`,
      `bytes: ${statSync(file).size}`,
      'sample_rate: 48000',
      'bit_depth: 32',
      `channels: ${channels}`,
      `frames: ${frames}`,
      '',
    ].join('\n'),
  );
}

function lane(parent: string, child: string, fields = 'position: 1\n'): void {
  write(`tracks/${parent}/inputs/${child}.yaml`, fields);
}

const song = (): LoadedSong => loadProject(root).songs.find((s) => s.name === 'creek')!;
const track = (name: string): Track => song().tracks.find((t) => t.data.name === name)!.data;
const audio = (name: string): InputEntry[] => track(name).inputs.filter((e) => e.audio !== undefined);
const messages = async () => (await check(root)).diagnostics.map((d) => `${d.file}: ${d.severity ?? 'error'}: ${d.message}`);

describe('reading a song package', () => {
  it('reads the song, its time, its output, and its lanes in position order', async () => {
    write('tracks/bass/track.yaml', 'name: bass\ncolor: "#7A78FF"\n');
    write('tracks/keys/track.yaml', 'name: keys\n');
    write('tracks/group-1/track.yaml', 'name: group-1\ntype: group\ntitle: Drums\n');
    write('tracks/kick/track.yaml', 'name: kick\n');
    lane('master', 'keys', 'position: 2\nnumber: 2\ngain_db: -3.5\npan: 0.25\npan_law: equal_power\n');
    lane('master', 'bass', 'position: 1\nnumber: 1\nmute: true\n');
    lane('master', 'group-1', 'position: 3\n');
    lane('group-1', 'kick');
    expect((await check(root)).ok).toBe(true);

    const loaded = song();
    expect(loaded.package?.version).toBe(16);
    expect(loaded.song?.data).toMatchObject({ name: 'creek', title: 'Creek', rate: 48000 });
    expect(loaded.time).toEqual({
      tempo: [{ at: 0, bpm: 90 }],
      meter: [{ at: 0, numerator: 3, denominator: 4 }],
    });
    const main = track('master');
    expect(main.inputs.map((e) => [e.track, e.gain_db, e.pan, e.pan_law, e.mute])).toEqual([
      ['bass', 0, 0, 'balance', true],
      ['keys', -3.5, 0.25, 'equal_power', false],
      ['group-1', 0, 0, 'balance', false],
    ]);
    expect(track('group-1').inputs.map((e) => e.track)).toEqual(['kick']);
    expect(song().tracks[0]!.path).toBe('songs/creek.field/tracks/master/track.yaml');
  });

  it('places a stray track that no lane places at the end of the output', () => {
    write('tracks/kick/track.yaml', 'name: kick\n');
    write('tracks/bass/inserts/eq.yaml', 'effect: eq\nposition: 1\npower: false\nbank: a\n');
    write('tracks/empty/eq.yaml', 'effect: eq\n'); // a retired eq.yaml alone holds nothing
    lane('master', 'kick');
    expect(track('master').inputs.map((e) => e.track)).toEqual(['kick', 'bass']);
    expect(song().tracks.map((t) => t.data.name)).not.toContain('empty');
  });

  it("plays a part's take from its handle, in samples, fading out at its end", async () => {
    take('take-1', 4000, (i) => i / 4000);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    source_offset: 1000\n    duration: ${f(2500)}\n`);
    write('tracks/track-1/parts/p1.yaml', `source: s1\ncomp: c1\nat: ${f(480)}\nduration: ${f(2500)}\nraised: { at: 1970-01-01T00:00:00.000Z }\n`);
    lane('master', 'track-1');
    expect((await check(root)).ok).toBe(true);
    expect(audio('track-1')).toEqual([
      expect.objectContaining({ audio: 'take-1', anchor: 'absolute', at: 480, duration: 2500, source_offset: 1000, fade_out: 240, fade_in: 240 }),
    ]);
    expect(song().assets?.data.assets.map((a) => [a.name, a.file])).toEqual([['take-1', 'audio/take-1/take-1.wav']]);
  });

  it('plays the part raised last on top, crossfading into it where the part below plays on', () => {
    take('take-1', 6000, () => 0.25);
    take('take-2', 6000, () => 0.5);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(4000)}\n`);
    write('comps/c2.yaml', `inputs:\n  - audio: take-2\n    duration: ${f(1000)}\n`);
    write('tracks/track-1/parts/low.yaml', `comp: c1\nduration: ${f(4000)}\nraised: { at: 2026-11-04T14:30:00.000Z }\n`);
    write('tracks/track-1/parts/high.yaml', `comp: c2\nat: ${f(1000)}\nduration: ${f(1000)}\nraised: { at: 2026-11-04T14:31:00.000Z, device: phone }\n`);
    lane('master', 'track-1');
    const windows = audio('track-1').map((e) => [e.audio, e.at, e.duration, e.source_offset, e.fade_in, e.fade_out]);
    // take-1 plays on past 1000, so take-2 fades in inside its own run
    // while take-1 fades out over the same frames. At 2000 take-2's audio
    // ends, and take-1 holds audio before the seam, so the crossfade lies
    // inside take-2's run: take-1 comes back 240 frames early.
    expect(windows).toEqual([
      ['take-1', 0, 1240, 0, 0, 240],
      ['take-2', 1000, 1000, 0, 240, 240],
      ['take-1', 1760, 2240, 1760, 240, 240],
    ]);
  });

  it("fades only the windows a part plays, not another part's raised over it", () => {
    take('take-1', 4800, () => 0.25);
    take('take-2', 4800, () => 0.5);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(4800)}\n`);
    write('comps/c2.yaml', `inputs:\n  - audio: take-2\n    duration: ${f(1000)}\n`);
    // The lower part fades in over its first 480 samples, but the higher
    // part plays over that start, so the window there isn't the lower one's.
    write('tracks/track-1/parts/low.yaml', `comp: c1\nduration: ${f(4800)}\nfade_in: 480\n`);
    write('tracks/track-1/parts/high.yaml', `comp: c2\nduration: ${f(1000)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
    lane('master', 'track-1');
    expect(audio('track-1')[0]).toMatchObject({ audio: 'take-2', fade_in: 0 });
  });

  it("keeps a part's fade off a newer part that plays on in the same file", () => {
    take('take-1', 48000, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(48000)}\n`);
    write('comps/c2.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(48000)}\n`);
    // The newer part plays the same file at the same alignment from 24000.
    write('tracks/track-1/parts/low.yaml', `comp: c1\nduration: ${f(48000)}\nfade_out: 4800\n`);
    write(
      'tracks/track-1/parts/high.yaml',
      `comp: c2\nat: ${f(24000)}\nsource_offset: ${f(24000)}\nduration: ${f(24000)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`,
    );
    lane('master', 'track-1');
    const windows = audio('track-1').map((e) => [e.at ?? 0, e.duration, e.fade_in, e.fade_out]);
    // Two windows that meet with no fade between them, the file playing
    // on, and the lower part's fade on neither, since its window ends where
    // the newer part takes over.
    expect(windows).toEqual([
      [0, 24000, 0, 0],
      [24000, 24000, 0, 240],
    ]);
  });

  it("plays a comp's pick over the take listed above it", () => {
    take('take-1', 3000, () => 0.25);
    take('take-2', 3000, () => 0.5);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write(
      'comps/c1.yaml',
      `inputs:\n  - audio: take-1\n    duration: ${f(3000)}\n  - audio: take-2\n    duration: ${f(3000)}\npicks:\n  - { from: 0, to: ${f(1000)}, audio: take-1 }\n`,
    );
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(3000)}\n`);
    lane('master', 'track-1');
    expect(audio('track-1').map((e) => [e.audio, e.at ?? 0, e.duration])).toEqual([
      ['take-1', 0, 1240],
      ['take-2', 1000, 2000],
    ]);
  });

  it('plays no copy of a part an erasure stamped above it, and the moved copy with the higher stamp', () => {
    take('take-1', 2000, () => 0.25);
    write('tracks/a/track.yaml', 'name: a\n');
    write('tracks/b/track.yaml', 'name: b\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(2000)}\n`);
    write('tracks/a/parts/gone.yaml', `comp: c1\nduration: ${f(2000)}\n`);
    write('part-deletions/20261121-192607-phone.yaml', 'type: deletion\npart: gone\nrelocated: { generation: 1, device: phone }\n');
    write('tracks/a/parts/moved.yaml', `comp: c1\nduration: ${f(2000)}\n`);
    write('tracks/b/parts/moved.yaml', `comp: c1\nduration: ${f(2000)}\nrelocated: { generation: 1, device: phone }\n`);
    lane('master', 'a');
    lane('master', 'b', 'position: 2\n');
    expect(audio('a')).toEqual([]);
    expect(audio('b').map((e) => e.audio)).toEqual(['take-1']);
  });

  it('plays several EQs in chain order, each its own, and the master section last', async () => {
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write(
      'tracks/track-1/inserts/eq.yaml',
      'effect: eq\nposition: 1\nbanks:\n  a:\n' +
        [
          '    - { type: highpass, enabled: false, frequency: 30, bandwidth: 1.9 }',
          '    - { type: lowshelf, frequency: 90, gain_db: 2 }',
          '    - { type: bell, enabled: false, frequency: 220 }',
          '    - { type: bell, enabled: false, frequency: 500 }',
          '    - { type: bell, enabled: false, frequency: 1200 }',
          '    - { type: bell, enabled: false, frequency: 3200 }',
          '    - { type: highshelf, enabled: false, frequency: 8000 }',
          '    - { type: lowpass, enabled: false, frequency: 18000, bandwidth: 1.9 }',
        ].join('\n') +
        '\n',
    );
    write(
      'tracks/track-1/inserts/insert-extra.yaml',
      'effect: eq\nposition: 0.5\ncontrol: own\nmode: fyra\nbank: b\nbanks:\n  b:\n' +
        [
          '    - { type: highpass, enabled: false, frequency: 30, bandwidth: 1.9 }',
          '    - { type: lowshelf, frequency: 90 }',
          '    - { type: bell, enabled: false, frequency: 220 }',
          '    - { type: bell, frequency: 500, gain_db: -3 }',
          '    - { type: bell, enabled: false, frequency: 1200 }',
          '    - { type: bell, enabled: false, frequency: 3200 }',
          '    - { type: highshelf, enabled: false, frequency: 8000 }',
          '    - { type: lowpass, enabled: false, frequency: 18000, bandwidth: 1.9 }',
        ].join('\n') +
        '\n',
    );
    write('tracks/track-1/eq.yaml', 'effect: eq\nbanks: { a: [] }\n'); // retired, ignored
    write('tracks/master/inserts/insert-m.yaml', 'effect: eq\nposition: 0\ncontrol: own\nbanks:\n  a:\n' +
      [
        '    - { type: highpass, frequency: 40, bandwidth: 1.9 }',
        '    - { type: lowshelf, enabled: false, frequency: 90 }',
        '    - { type: bell, enabled: false, frequency: 220 }',
        '    - { type: bell, enabled: false, frequency: 500 }',
        '    - { type: bell, enabled: false, frequency: 1200 }',
        '    - { type: bell, enabled: false, frequency: 3200 }',
        '    - { type: highshelf, enabled: false, frequency: 8000 }',
        '    - { type: lowpass, enabled: false, frequency: 18000, bandwidth: 1.9 }',
      ].join('\n') + '\n');
    write('tracks/master/inserts/mastering.yaml', 'effect: mastering\nposition: 1\nbands_on: true\nceiling_db: -0.5\n');
    lane('master', 'track-1');
    expect((await check(root)).ok).toBe(true);
    const eqs = track('track-1').inserts;
    expect(eqs.map((i) => ('bands' in i ? i.bands.length : 0))).toEqual([2, 1]);
    expect(eqs[0]).toEqual({
      effect: 'eq',
      normalize: true,
      bands: [
        { type: 'lowshelf', frequency: 90, gain_db: 0, bandwidth: 2 },
        { type: 'bell', frequency: 500, gain_db: -3, bandwidth: 2 },
      ],
    });
    // The master section's own EQ is at its defaults and plays nothing;
    // the extra EQ before it plays its high-pass.
    expect(track('master').inserts.map((i) => ('effect' in i ? i.effect : i.plugin))).toEqual(['eq', 'limit']);
    expect(track('master').inserts[1]).toMatchObject({ ceiling_db: -0.5 });
  });

  it("plays the app's gain, a fader off the lane, and the master's output fader as Field's gain", async () => {
    write('tracks/track-1/inserts/gain.yaml', 'effect: gain\nposition: 1\npower: true\ngain_db: 4\n');
    write('tracks/track-1/inserts/fader-2.yaml', 'effect: fader\nposition: 2\npower: true\ngain_db: -3\n');
    write('tracks/track-1/inserts/off.yaml', 'effect: gain\nposition: 3\npower: false\ngain_db: 9\n');
    write('tracks/master/track.yaml', 'name: master\noutput_gain_db: -6\n');
    write('tracks/master/inserts/mastering.yaml', 'effect: mastering\nposition: 1\nbands_on: true\nceiling_db: -1\n');
    lane('master', 'track-1');
    expect(await messages()).toEqual([]);
    expect(track('track-1').inserts).toEqual([
      { effect: 'gain', gain_db: 4 },
      { effect: 'gain', gain_db: -3 },
    ]);
    expect(track('master').inserts).toEqual([
      { effect: 'gain', gain_db: -6 },
      expect.objectContaining({ effect: 'limit', ceiling_db: -1 }),
    ]);
  });

  it("fails a channel with two EQs of its own, and warns of effects it doesn't play", async () => {
    write('tracks/track-1/inserts/eq.yaml', 'effect: eq\nposition: 1\n');
    write('tracks/track-1/inserts/eq-2.yaml', 'effect: eq\nposition: 2\n');
    write('tracks/track-1/inserts/delay.yaml', 'effect: delay\nposition: 3\npower: true\n');
    write('tracks/track-1/inserts/fader.yaml', 'effect: fader\nposition: 4\npower: true\ncontrol: lane\n');
    lane('master', 'track-1');
    expect(await messages()).toEqual([
      "songs/creek.field/tracks/track-1/inserts/eq-2.yaml: error: is a second EQ of the channel's own — a channel holds one, and any other says control: own",
      'songs/creek.field/tracks/track-1/inserts/delay.yaml: warning: is a delay, which this Field does not play yet — the song plays without it',
    ]);
  });

  it('reads tracks/main/ as the output before version 16, and refuses it at 16', async () => {
    write('song.yaml', 'name: creek\nversion: 15\nrate: 48000\n');
    write('app.yaml', 'version: 15\n');
    write('tracks/main/track.yaml', 'name: master\n');
    write('tracks/kick/track.yaml', 'name: kick\n');
    lane('master', 'kick');
    rmSync(join(pkg, 'tracks/master'), { recursive: true });
    expect((await check(root)).ok).toBe(true);
    expect(track('master').inputs.map((e) => e.track)).toEqual(['kick']);

    write('song.yaml', 'name: creek\nversion: 16\nrate: 48000\n');
    write('app.yaml', 'version: 16\n');
    expect((await messages())[0]).toContain('songs/creek.field/tracks/main: error: is the output');
  });

  it('warns of a version newer than it reads', async () => {
    write('song.yaml', 'name: creek\nversion: 18\nrate: 48000\n');
    expect(await messages()).toEqual([
      'songs/creek.field/song.yaml: warning: is version 18, newer than the 17 this Field reads — it plays what it can',
    ]);
  });

  describe('a song of several segments', () => {
    // A bar at 120 in 4/4: 2 s, 96000 frames.
    const BAR = 96000;
    const placed = () => audio('track-1').map((e) => [e.at, e.source_offset]);
    beforeEach(() => {
      take('take-1', 3 * BAR, (i) => i / (3 * BAR));
      write('tracks/track-1/track.yaml', 'name: track-1\n');
      write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(3 * BAR)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(3 * BAR)}\n`);
      lane('master', 'track-1');
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n');
    });

    it('plays doubled bars twice, and a marker in them at both passes', async () => {
      write('time/b.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: { segment: a, position: ${f(BAR)} }\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`);
      write('markers/m1.yaml', `start: { source: s1, position: ${f(BAR / 2)} }\nname: Hit\n`);
      // Bar 1, then bar 1 again, which plays on into bars 2 and 3 with no
      // seam, since the source carries on there.
      expect(audio('track-1').map((e) => [e.at, e.source_offset, e.duration])).toEqual([
        [0, 0, BAR],
        [BAR, 0, 3 * BAR],
      ]);
      expect(song().markers?.data.markers).toEqual([
        { at: BAR / 2, name: 'Hit' },
        { at: BAR + BAR / 2, name: 'Hit' },
      ]);
      expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
    });

    it('moves a generated part with the time order, and plays one in a cut nowhere', async () => {
      write('tracks/track-2/track.yaml', 'name: track-2\n');
      lane('master', 'track-2', 'position: 2\n');
      const generated = (at: number) =>
        write(
          'tracks/track-2/parts/track-2.yaml',
          `at: ${f(at)}\nduration: ${f(BAR)}\nentry:\n  supercollider: { source: tone.scd, seed: 1, duration: 1 }\n  anchor: absolute\n  at: ${at}\n`,
        );
      const placed = () => track('track-2').inputs.map((e) => [e.at, e.duration]);
      generated(2 * BAR);
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(BAR)}, ${f(2 * BAR)}]\n`);
      // Bar 3 plays as bar 2 once bar 2 is cut.
      expect(placed()).toEqual([[BAR, BAR]]);
      rmSync(join(pkg, 'time/r.yaml'));
      write('time/b.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: { segment: a, position: ${f(BAR)} }\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`);
      // And as bar 4 once bar 1 plays twice.
      expect(placed()).toEqual([[3 * BAR, BAR]]);
      rmSync(join(pkg, 'time/b.yaml'));
      generated(BAR);
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(BAR)}, ${f(2 * BAR)}]\n`);
      // Cut, it stays, muted, so its takes are still its own.
      expect(track('track-2').inputs.map((e) => [e.at, e.mute])).toEqual([[0, true]]);
      expect(await messages()).toContain(
        "songs/creek.field/tracks/track-2/parts/track-2.yaml: warning: sits where the song's time cuts, so it plays nowhere",
      );
    });

    it("plays a generated window up to a cut it crosses, and none of what the cut took", async () => {
      write('tracks/track-2/track.yaml', 'name: track-2\n');
      lane('master', 'track-2', 'position: 2\n');
      // Half a bar to three and a half, across a cut of bar 2.
      write(
        'tracks/track-2/parts/track-2.yaml',
        `at: ${f(BAR / 2)}\nduration: ${f(3 * BAR)}\nentry:\n  supercollider: { source: tone.scd, seed: 1, duration: 1 }\n  anchor: absolute\n  at: ${BAR / 2}\n  duration: ${3 * BAR}\n`,
      );
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(BAR)}, ${f(2 * BAR)}]\n`);
      expect(track('track-2').inputs.map((e) => [e.at, e.duration, e.source_offset])).toEqual([[BAR / 2, BAR / 2, 0]]);
      expect(await messages()).toContain(
        "songs/creek.field/tracks/track-2/parts/track-2.yaml: warning: crosses where the song's time cuts or repeats it, which this Field plays only up to the first edit",
      );
      // One that starts inside the cut plays from where the cut ends,
      // reading on into its render from there.
      write(
        'tracks/track-2/parts/track-2.yaml',
        `at: ${f(BAR + BAR / 2)}\nduration: ${f(BAR)}\nentry:\n  supercollider: { source: tone.scd, seed: 1, duration: 1 }\n  anchor: absolute\n  at: ${BAR + BAR / 2}\n  duration: ${BAR}\n`,
      );
      expect(track('track-2').inputs.map((e) => [e.at, e.duration, e.source_offset])).toEqual([[BAR, BAR / 2, BAR / 2]]);
    });

    it('plays a generated part on across a tempo change, which neither cuts nor repeats it', async () => {
      write('tracks/track-2/track.yaml', 'name: track-2\n');
      lane('master', 'track-2', 'position: 2\n');
      // 120 for bar 1, then 60.
      write('time/a.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`);
      write('time/a-0002.yaml', `source: s1\nrange: [${f(BAR)}]\nat: start\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n`);
      write(
        'tracks/track-2/parts/track-2.yaml',
        `duration: ${f(3 * BAR)}\nentry:\n  supercollider: { source: tone.scd, seed: 1, duration: 1 }\n  anchor: absolute\n`,
      );
      expect(track('track-2').inputs.map((e) => [e.at, e.duration, e.source_offset])).toEqual([[0, 3 * BAR, 0]]);
      expect((await messages()).filter((m) => m.includes('crosses'))).toEqual([]);
    });

    it("measures a notes part with no window of its own through its track's own tempo", () => {
      write('tracks/track-2/track.yaml', 'name: track-2\ninstrument: pad\ntime:\n  tempo:\n    - { at: 0, bpm: 60 }\n');
      lane('master', 'track-2', 'position: 2\n');
      // Its last note ends a bar and a half in: 3 s at the song's 120, and
      // 6 s at the track's 60.
      write('notes/riff.yaml', 'notes:\n  - {at: [1], length: [1], note: C3}\n  - {at: [2], length: [0, 2], note: D3}\ncontrols: []\nbends: []\n');
      write('tracks/track-2/parts/track-2.yaml', `at: ${f(4 * BAR)}\nentry:\n  notes: riff\n  anchor: absolute\n  at: ${4 * BAR}\n`);
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(BAR)}, ${f(2 * BAR)}]\n`);
      write('markers/after.yaml', `start: { source: s1, position: ${f(12 * BAR)} }\n`);
      // On past the last note for the voices' 4 s release.
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, 6 * 48000 + 4 * 48000]]);
    });

    it("measures a notes part's bars through each meter its track's own time changes to", () => {
      // 60 on the track, 4/4 for bar 1 and 16/4 from bar 2: a note two
      // bars long is 4 s and then 16 s.
      write(
        'tracks/track-2/track.yaml',
        'name: track-2\ninstrument: pad\ntime:\n  tempo:\n    - { at: 0, bpm: 60 }\n  meter:\n    - { at: 0, numerator: 4, denominator: 4 }\n    - { at: 3840, numerator: 16, denominator: 4 }\n',
      );
      lane('master', 'track-2', 'position: 2\n');
      write('notes/long.yaml', 'notes:\n  - {at: [1], length: [2], note: C3}\ncontrols: []\nbends: []\n');
      write('tracks/track-2/parts/track-2.yaml', 'entry:\n  notes: long\n  anchor: absolute\n  at: 0\n');
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(30 * RATE)}, ${f(31 * RATE)}]\n`);
      write('markers/after.yaml', `start: { source: s1, position: ${f(40 * RATE)} }\n`);
      // On past the note for the voices' 4 s release.
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[0, (20 + 4) * RATE]]);
    });

    it("bounds a notes part by its track's own slower tempo, so a cut within its reach still cuts it", async () => {
      // 60 on the track against the song's 120: 32 beats are 32 s there,
      // and a cut at 25 s falls inside them.
      write('tracks/track-2/track.yaml', 'name: track-2\ninstrument: pad\ntime:\n  tempo:\n    - { at: 0, bpm: 60 }\n');
      lane('master', 'track-2', 'position: 2\n');
      write('notes/long.yaml', 'notes:\n  - {at: 0, length: 30720, note: C3}\ncontrols: []\nbends: []\n');
      write('tracks/track-2/parts/track-2.yaml', 'entry:\n  notes: long\n  anchor: absolute\n  at: 0\n');
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(25 * RATE)}, ${f(26 * RATE)}]\n`);
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[0, 25 * RATE]]);
      expect(await messages()).toContain(
        "songs/creek.field/tracks/track-2/parts/track-2.yaml: warning: crosses where the song's time cuts or repeats it, which this Field plays only up to the first edit",
      );
    });

    it("skips a generated window's cut start in its render's own frames, and reaches its whole render", async () => {
      write('tracks/track-2/track.yaml', 'name: track-2\n');
      lane('master', 'track-2', 'position: 2\n');
      // A chosen variant at 44.1 kHz on the 48 kHz track.
      const variant = join(pkg, 'audio/track-2/1.wav');
      mkdirSync(dirname(variant), { recursive: true });
      writeWavFloat32(variant, 44100, [new Float32Array(441000)]);
      write(
        'audio/track-2/variants.yaml',
        `gen: track-2\nchosen: 1\nvariants:\n  - file: audio/track-2/1.wav\n    model: test\n    seed: 1\n    sha256: ${createHash('sha256').update(readFileSync(variant)).digest('hex')}\n    generated_at: 2026-11-29T00:00:00.000Z\n`,
      );
      write(
        'tracks/track-2/parts/track-2.yaml',
        `at: ${f(BAR + BAR / 2)}\nduration: ${f(BAR)}\nentry:\n  generative: { prompt: pad, duration_seconds: 10 }\n  anchor: absolute\n  at: ${BAR + BAR / 2}\n  duration: ${BAR}\n`,
      );
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(BAR)}, ${f(2 * BAR)}]\n`);
      // Half a bar, 1 s, is 44100 of the variant's own frames.
      expect(track('track-2').inputs.map((e) => [e.at, e.duration, e.source_offset])).toEqual([[BAR, BAR / 2, 44100]]);
      // With no window of its own past bar 4, where nothing else reaches,
      // it plays its whole 10 s render, which the song's end reaches too.
      write(
        'tracks/track-2/parts/track-2.yaml',
        `at: ${f(4 * BAR)}\nentry:\n  generative: { prompt: pad, duration_seconds: 10 }\n  anchor: absolute\n  at: ${4 * BAR}\n`,
      );
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, undefined]]);
      // Something after it, its window is its render's 480000 frames.
      write('markers/after.yaml', `start: { source: s1, position: ${f(12 * BAR)} }\n`);
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, 480000]]);
      // Read from 1 s in, 44100 of its own frames, it plays the 9 s left.
      write(
        'tracks/track-2/parts/track-2.yaml',
        `at: ${f(4 * BAR)}\nentry:\n  generative: { prompt: pad, duration_seconds: 10 }\n  anchor: absolute\n  at: ${4 * BAR}\n  source_offset: 44100\n`,
      );
      expect(track('track-2').inputs.map((e) => [e.at, e.duration, e.source_offset])).toEqual([[3 * BAR, 432000, 44100]]);
      rmSync(join(pkg, 'markers/after.yaml'));
      // A notes part with no window of its own reaches as far as the render
      // a build bounced for it, here 2 s.
      mkdirSync(join(pkg, 'renders'), { recursive: true });
      writeWavFloat32(join(pkg, 'renders/notes-key.wav'), 48000, [new Float32Array(96000)]);
      write('tracks/track-2/track.yaml', 'name: track-2\ninstrument: pad\n');
      write(
        'tracks/track-2/parts/track-2.yaml',
        `render: notes-key\nat: ${f(4 * BAR)}\nentry:\n  notes: riff\n  anchor: absolute\n  at: ${4 * BAR}\n`,
      );
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, undefined]]);
      // A recipe changed since that bounce goes by the recipe: the render
      // a build bounced names the recipe it came from, which may be older.
      writeWavFloat32(join(pkg, 'renders/stale.wav'), 48000, [new Float32Array(12000)]);
      write(
        'tracks/track-2/parts/track-2.yaml',
        `render: stale\nat: ${f(4 * BAR)}\nentry:\n  supercollider: { source: tone.scd, seed: 1, duration: 0.5 }\n  anchor: absolute\n  at: ${4 * BAR}\n`,
      );
      write('markers/after.yaml', `start: { source: s1, position: ${f(12 * BAR)} }\n`);
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, 24000]]);
      rmSync(join(pkg, 'markers/after.yaml'));
      // A notes part plays its whole render where nothing follows it, so a
      // stale bounce can't crop it; with something after it, its window is
      // its own length, or, left out, where its last note ends, a bar and a
      // half.
      write('notes/riff.yaml', 'notes:\n  - {at: [1], length: [1], note: C3}\n  - {at: [2], length: [0, 2], note: D3}\ncontrols: []\nbends: []\n');
      write(
        'tracks/track-2/parts/track-2.yaml',
        `render: stale\nat: ${f(4 * BAR)}\nentry:\n  notes: riff\n  anchor: absolute\n  at: ${4 * BAR}\n`,
      );
      write('tracks/track-2/track.yaml', 'name: track-2\ninstrument: pad\n');
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, undefined]]);
      // And on past the last note for the voices' 4 s release.
      write('markers/after.yaml', `start: { source: s1, position: ${f(12 * BAR)} }\n`);
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, BAR + BAR / 2 + 4 * 48000]]);
      // A notes file with its own rate counts samples: 48000 is 1 s.
      write('notes/riff.yaml', 'sample_rate: 48000\nlength: 48000\nnotes: []\ncontrols: []\nbends: []\n');
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[3 * BAR, 48000 + 4 * 48000]]);
      rmSync(join(pkg, 'markers/after.yaml'));
      write('tracks/track-2/track.yaml', 'name: track-2\n');
      // Wholly in the cut, it plays nothing and still claims its takes.
      write(
        'tracks/track-2/parts/track-2.yaml',
        `at: ${f(BAR + BAR / 4)}\nduration: ${f(BAR / 4)}\nentry:\n  generative: { prompt: pad, duration_seconds: 10 }\n  anchor: absolute\n  at: ${BAR + BAR / 4}\n  duration: ${BAR / 4}\n`,
      );
      expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
    });

    it('closes up the bars a removal cuts', () => {
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(BAR)}, ${f(2 * BAR)}]\n`);
      expect(placed()).toEqual([
        [0, 0],
        [BAR, 2 * BAR],
      ]);
    });

    it('changes the tempo where a replacement does, leaving the audio where it is', () => {
      write('time/c.yaml', `replaces:\n  - segment: a\n    source: s1\n    range: [${f(BAR)}, ${f(2 * BAR)}]\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n`);
      // One bar at 120 is 3840 ticks.
      expect(song().time?.tempo).toEqual([
        { at: 0, bpm: 120 },
        { at: 3840, bpm: 60 },
        { at: 3840 + 1920, bpm: 120 },
      ]);
      // The audio stays put, so the part still plays as one window.
      expect(audio('track-1').map((e) => [e.at, e.duration])).toEqual([[0, 3 * BAR]]);
    });

    it('keeps one meter change where two wait for the same bar line', async () => {
      // 4/4 from 0 s, 3/4 from 1 s, and 5/4 from 1.5 s, at 120: both
      // changes wait for the bar line at tick 3840, where the later holds.
      write('time/a.yaml', `source: s1\nrange: [0, ${f(48000)}]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`);
      write('time/b.yaml', `source: s1\nrange: [${f(48000)}, ${f(72000)}]\nat: start\ntempo: 120\nmeter: { numerator: 3, denominator: 4 }\n`);
      write('time/c.yaml', `source: s1\nrange: [${f(72000)}]\nat: start\ntempo: 120\nmeter: { numerator: 5, denominator: 4 }\n`);
      expect(song().time?.meter).toEqual([
        { at: 0, numerator: 4, denominator: 4 },
        { at: 3840, numerator: 5, denominator: 4 },
      ]);
      expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
    });

    it('keeps its tempo and meter when a removal cuts the whole song', async () => {
      write('time/a.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: start\ntempo: 100\nmeter: { numerator: 3, denominator: 4 }\n`);
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [0, ${f(BAR)}]\n`);
      expect(song().time).toEqual({ tempo: [{ at: 0, bpm: 100 }], meter: [{ at: 0, numerator: 3, denominator: 4 }] });
      expect(audio('track-1')).toEqual([]);
      expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
    });

    it("plays a stretch at another speed from its audio's stretched render, its window divided by the speed", async () => {
      // Bar 2 at 3/2 the speed, so 180 bpm: two thirds of a bar of song time.
      write('time/c.yaml', `replaces:\n  - segment: a\n    source: s1\n    range: [${f(BAR)}, ${f(2 * BAR)}]\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n`);
      const short = (2 * BAR) / 3;
      expect(audio('track-1').map((e) => [e.at, e.duration, e.source_offset, e.stretch, e.fade_in, e.fade_out])).toEqual([
        [0, BAR, 0, undefined, 0, 240],
        [BAR + short, BAR, 2 * BAR, undefined, 240, 240],
        // Frame f of the render is frame 3f/2 of the take, so the take's
        // bar 2 starts 64000 frames into it, and its fades shrink too.
        [BAR, short, short, { speed: '3/2', keeps_pitch: true }, 160, 160],
      ]);
      expect(song().time?.tempo).toEqual([
        { at: 0, bpm: 120 },
        { at: 3840, bpm: 180 },
        { at: 7680, bpm: 120 },
      ]);
      expect((await messages()).filter((m) => m.includes('speed'))).toEqual([]);
      expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
    });

    it('plays a song of one addition at another speed, like tape where it keeps no pitch', () => {
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 80\nmeter: { numerator: 4, denominator: 4 }\nspeed: 2/3\nkeeps_pitch: false\n');
      // Two thirds the speed: the take's three bars play for four and a half.
      expect(audio('track-1').map((e) => [e.at, e.duration, e.source_offset, e.stretch])).toEqual([
        [0, (9 * BAR) / 2, 0, { speed: '2/3', keeps_pitch: false }],
      ]);
    });

    it('keeps a generated part where it sits on its source through a build, in a song of one addition at another speed', () => {
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n');
      write('tracks/track-2/track.yaml', 'name: track-2\n');
      lane('master', 'track-2', 'position: 2\n');
      const part = `at: ${f(48000)}\nduration: ${f(BAR)}\nentry:\n  supercollider: { source: tone.scd, seed: 1, duration: 1 }\n  anchor: absolute\n  at: 48000\n  duration: ${BAR}\n`;
      write('tracks/track-2/parts/track-2.yaml', part);
      // Source frame 48000 plays two thirds as far into the song.
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[32000, (2 * BAR) / 3]]);
      // A build's bounce leaves the part's place on its source as it was,
      // however many times it runs, since the song's time isn't its source's.
      for (let i = 0; i < 3; i++) bounceRenders(loadProject(root), []);
      expect(readFileSync(join(pkg, 'tracks/track-2/parts/track-2.yaml'), 'utf8')).toBe(`# saved: 0000\n${part}`);
      expect(track('track-2').inputs.map((e) => [e.at, e.duration])).toEqual([[32000, (2 * BAR) / 3]]);
    });

    it('plays a part anchored to its bar unstretched, from where a stretch at another speed puts its bar', () => {
      write('time/c.yaml', `replaces:\n  - segment: a\n    source: s1\n    range: [${f(BAR)}, ${f(2 * BAR)}]\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n`);
      // Half a bar of the take on bar 2, which plays at 3/2 for two thirds
      // of a bar of song time; the take plays at its own speed there.
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [2, 1, 1]\nat: ${f(BAR)}\nduration: ${f(BAR / 2)}\n`);
      expect(audio('track-1').map((e) => [e.at, e.duration, e.source_offset, e.stretch])).toEqual([[BAR, BAR / 2, 0, undefined]]);
      // Running past the stretch, it stops where the stretch ends.
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [2, 1, 1]\nat: ${f(BAR)}\nduration: ${f(BAR)}\n`);
      expect(audio('track-1').map((e) => [e.at, e.duration, e.stretch])).toEqual([[BAR, (2 * BAR) / 3, undefined]]);
    });

    it("counts a part's bar on its source, so a double before it leaves the part on the music it named", () => {
      // Bar 1 plays twice, so the source's bar 2 plays third, at song bar 3.
      write('time/b.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: { segment: a, position: ${f(BAR)} }\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [2]\nat: ${f(BAR)}\nduration: ${f(BAR)}\n`);
      expect(audio('track-1').map((e) => [e.at, e.duration])).toEqual([[2 * BAR, BAR]]);
    });

    it("counts a part's bar on its source, so a cut of the first bar renumbers nothing", () => {
      // With the source's bar 1 cut, its bar 3 plays at song bar 2. The
      // part's `at` is out of step, so only its bar can place it there, and
      // a marker past the end lets the song reach that bar.
      write('time/r.yaml', `type: removal\nsegment: a\nrange: [0, ${f(BAR)}]\n`);
      write('markers/after.yaml', `start: { source: s1, position: ${f(12 * BAR)} }\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [3]\nat: ${f(BAR)}\nduration: ${f(BAR)}\n`);
      expect(audio('track-1').map((e) => [e.at, e.duration])).toEqual([[BAR, BAR]]);
    });

    // field-cli writes a part's `bar` from the song's bars only where the
    // song's time has no double or cut, so in a song whose time has one, a
    // build leaves every bar part's file, and its place, as they were.
    it.each([
      ['a double of bar 1', 'time/b.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: { segment: a, position: ${f(BAR)} }\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`],
      ['a cut of bar 1', 'time/r.yaml', `type: removal\nsegment: a\nrange: [0, ${f(BAR)}]\n`],
    ])("keeps each bar part's file and place through a build after %s", (_, path, record) => {
      write(path, record);
      write('markers/after.yaml', `start: { source: s1, position: ${f(12 * BAR)} }\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [2]\nat: ${f(BAR)}\nduration: ${f(BAR)}\n`);
      write('tracks/track-2/track.yaml', 'name: track-2\n');
      lane('master', 'track-2', 'position: 2\n');
      write(
        'tracks/track-2/parts/track-2.yaml',
        `anchor: bar\nbar: [3]\nat: ${f(2 * BAR)}\nduration: ${f(BAR)}\nentry:\n  supercollider: { source: tone.scd, seed: 1, duration: 1 }\n  anchor: absolute\n  at: ${2 * BAR}\n  duration: ${BAR}\n`,
      );
      const files = ['tracks/track-1/parts/p1.yaml', 'tracks/track-2/parts/track-2.yaml'];
      const texts = () => files.map((file) => readFileSync(join(pkg, file), 'utf8'));
      const places = () => [audio('track-1'), track('track-2').inputs].map((inputs) => inputs.map((e) => [e.at, e.duration]));
      const before = { texts: texts(), places: places() };
      for (let i = 0; i < 2; i++) bounceRenders(loadProject(root), []);
      expect({ texts: texts(), places: places() }).toEqual(before);
    });

    it('plays only the part raised last where a stretched part and one anchored to its bar meet', () => {
      // One addition at 3/2: the lower part stretches the take's first bar
      // over song frames 0 to 64000, and the part raised over it, anchored
      // to bar 1, plays another take unstretched for its first 48000.
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n');
      take('take-2', BAR, () => 0.5);
      write('comps/c2.yaml', `inputs:\n  - audio: take-2\n    duration: ${f(BAR)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(BAR)}\n`);
      write('tracks/track-1/parts/p2.yaml', `comp: c2\nanchor: bar\nbar: [1, 1, 1]\nduration: ${f(BAR / 2)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      expect(audio('track-1').map((e) => [e.audio, e.at, e.duration, e.source_offset, e.stretch])).toEqual([
        ['take-2', 0, BAR / 2, 0, undefined],
        // The lower part plays only past the upper one, reading on into
        // its render from there.
        ['take-1', BAR / 2, (2 * BAR) / 3 - BAR / 2, BAR / 2, { speed: '3/2', keeps_pitch: true }],
      ]);
    });

    it('hides a stretched part under one anchored to its bar that is raised over it and muted, or in its loop\'s gap', () => {
      // The same two parts, the upper one muted: it still covers the lower
      // part's first 48000 frames, so they play nothing, as at speed 1.
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n');
      take('take-2', BAR, () => 0.5);
      write('comps/c2.yaml', `inputs:\n  - audio: take-2\n    duration: ${f(BAR)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(BAR)}\n`);
      write('tracks/track-1/parts/p2.yaml', `comp: c2\nanchor: bar\nbar: [1, 1, 1]\nduration: ${f(BAR / 2)}\nmuted: true\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      expect(audio('track-1').map((e) => [e.audio, e.at, e.duration, e.source_offset, e.stretch])).toEqual([
        ['take-1', BAR / 2, (2 * BAR) / 3 - BAR / 2, BAR / 2, { speed: '3/2', keeps_pitch: true }],
      ]);
      // A loop's gap hides it the same way: the upper part plays a quarter
      // bar of every half, and the lower one still plays only past it.
      write('tracks/track-1/parts/p2.yaml', `comp: c2\nanchor: bar\nbar: [1, 1, 1]\nduration: ${f(BAR / 2)}\nloop: { every: ${f(BAR / 4)}, duration: ${f(BAR / 8)} }\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      expect(audio('track-1').map((e) => [e.audio, e.at, e.duration])).toEqual([
        ['take-2', 0, BAR / 8],
        ['take-2', BAR / 4, BAR / 8],
        ['take-1', BAR / 2, (2 * BAR) / 3 - BAR / 2],
      ]);
    });

    it('plays a part anchored to its bar at every pass of a stretch at another speed', () => {
      // Bar 1 at 3/2, then bar 1 again at 3/2: two passes of two thirds of a bar.
      write('time/a.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: start\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n`);
      write('time/b.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: { segment: a, position: ${f(BAR)} }\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [1, 1, 1]\nduration: ${f(BAR / 2)}\n`);
      const short = (2 * BAR) / 3;
      expect(audio('track-1').map((e) => [e.at, e.duration, e.stretch])).toEqual([
        [0, BAR / 2, undefined],
        [short, BAR / 2, undefined],
      ]);
    });
  });

  it('reads each marker at its sample, leaving loops and skips to the app', () => {
    write('markers/marker-1.yaml', `start: { source: s1, position: ${f(96000)} }\nname: Chorus\n`);
    write('markers/marker-2.yaml', 'start: { source: s1, position: 0 }\n');
    write('markers/loop-1.yaml', `type: loop\nstart: { segment: a, position: 0 }\nend: { segment: a, position: ${f(100)} }\n`);
    expect(song().markers?.data.markers).toEqual([{ at: 0 }, { at: 96000, name: 'Chorus' }]);
  });

  it("plays the stretch of its source the song's one addition holds, from the song's start to its end", () => {
    write('time/a.yaml', `source: s1\nrange: [${f(1000)}, ${f(3000)}]\nat: start\ntempo: 120\n`);
    take('take-1', 6000, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
    // Placed at source frame 500, before the song begins at 1000, and
    // running to 6500, past where it ends at 3000.
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nat: ${f(500)}\nduration: ${f(6000)}\n`);
    lane('master', 'track-1');
    expect(audio('track-1').map((e) => [e.at ?? 0, e.duration, e.source_offset])).toEqual([[0, 2000, 500]]);
  });

  it("cuts a part's window to the song's stretch before its slip, which then moves the window's audio", () => {
    write('time/a.yaml', `source: s1\nrange: [0, ${f(3000)}]\nat: start\ntempo: 120\n`);
    take('take-1', 6000, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(4000)}\nslip: ${f(1000)}\n`);
    lane('master', 'track-1');
    // The stretch keeps the window's first 3000 frames, and the slip plays
    // them at 1000 to 4000, as a part trimmed to 3000 frames would.
    expect(audio('track-1').map((e) => [e.at ?? 0, e.duration])).toEqual([[1000, 3000]]);
  });

  it("cuts a part slipped earlier at the stretch's end, then slips what's left", () => {
    take('take-1', 6000, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(4000)}\nslip: ${-f(1000)}\n`);
    lane('master', 'track-1');
    const open = audio('track-1').map((e) => [e.at ?? 0, e.duration]);
    expect(open).toEqual([[0, 3000]]);
    write('time/a.yaml', `source: s1\nrange: [0, ${f(3000)}]\nat: start\ntempo: 120\n`);
    // The window keeps frames 0 to 3000, and the −1000 slip plays the
    // part of them after song frame 0.
    expect(audio('track-1').map((e) => [e.at ?? 0, e.duration])).toEqual([[0, 2000]]);
  });

  it("places a part's over range on the song, as its position is, after a source trim", () => {
    write('time/a.yaml', `source: s1\nrange: [${f(1000)}, ${f(3000)}]\nat: start\ntempo: 120\n`);
    take('take-1', 6000, () => 0.25);
    take('take-2', 6000, () => 0.75);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
    write('comps/c2.yaml', `inputs:\n  - audio: take-2\n    duration: ${f(6000)}\n`);
    // The lower part claims source frames 1500 to 2500, song frames 500 to 1500.
    write('tracks/track-1/parts/low.yaml', `comp: c1\nduration: ${f(4000)}\nover:\n  - { from: ${f(1500)}, to: ${f(2500)} }\n`);
    write('tracks/track-1/parts/high.yaml', `comp: c2\nduration: ${f(4000)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
    lane('master', 'track-1');
    const played = audio('track-1').map((e) => [e.audio, e.at ?? 0]);
    // The higher part plays until its claim, which begins at song frame
    // 500, and plays on past it into the crossfade.
    expect(played.slice(0, 2)).toEqual([
      ['take-2', 0],
      ['take-1', 500],
    ]);
  });

  it("places a part anchored to its bar by its bar, which a tempo change moves", () => {
    write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n');
    take('take-1', 6000, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
    // `at` is stale, as a write before a tempo change would leave it; the
    // bar decides.
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [2, 3]\nat: ${f(100)}\nduration: ${f(4000)}\n`);
    lane('master', 'track-1');
    // Bar 2, beat 3 at 120 in 4/4 is 6 beats in, 3 s.
    expect(audio('track-1')[0]).toMatchObject({ at: 144000, duration: 4000 });
    write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n');
    // At 60 the same bar and beat are 6 s in, and the audio isn't stretched.
    expect(audio('track-1')[0]).toMatchObject({ at: 288000, duration: 4000 });
  });

  it("warns of a bar the song's meter doesn't have, and plays the part at its at", async () => {
    write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 3, denominator: 4 }\n');
    take('take-1', 6000, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
    // Beat 4 was in bar 2 while the meter was 4/4; in 3/4 there's none.
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [2, 4]\nat: ${f(100)}\nduration: ${f(4000)}\n`);
    lane('master', 'track-1');
    expect(audio('track-1')[0]).toMatchObject({ at: 100, duration: 4000 });
    expect(await messages()).toContain(
      "songs/creek.field/tracks/track-1/parts/p1.yaml: warning: is anchored to bar 2.4, which the song's meter doesn't have, so it plays at its `at`",
    );
  });

  describe('sends', () => {
    const cable = (source: string, parent: string, insert: string) =>
      `cable-${createHash('sha256').update(`${source}\0${parent}\0${insert}`).digest('hex')}`;
    const receive = (dest: string, source: string, parent: string, insert: string, name = cable(source, parent, insert)) =>
      write(`tracks/${dest}/receives/${name}.yaml`, `source: ${source}\nparent: ${parent}\ninsert: ${insert}\n`);
    const tracks = (...names: string[]) => {
      for (const name of names) write(`tracks/${name}/track.yaml`, `name: ${name}\n`);
    };

    it('plays a send where its cable names the lane, at its level, tapped after the inserts before the fader', () => {
      tracks('keys', 'room');
      write('tracks/keys/inserts/eq.yaml', 'effect: eq\nposition: 1\n');
      write('tracks/keys/inserts/gain.yaml', 'effect: gain\nposition: 1.2\ngain_db: -3\n');
      write('tracks/keys/inserts/fader.yaml', 'effect: fader\nposition: 2\ncontrol: lane\n');
      write('tracks/keys/inserts/verb.yaml', 'effect: send\nposition: 1.5\ngain_db: -12\ndestination: room\n');
      // No gain_db: the app's send starts at -96 dB.
      write('tracks/keys/inserts/quiet.yaml', 'effect: send\nposition: 1.6\ndestination: room\n');
      lane('master', 'keys');
      lane('master', 'room', 'position: 2\n');
      receive('room', 'keys', 'master', 'verb');
      receive('room', 'keys', 'master', 'quiet');
      expect(track('keys').sends).toEqual({ verb: { gain_db: -12, tap: 'post' }, quiet: { gain_db: -96, tap: 'post' } });
      expect(track('room').inputs.filter((e) => e.receive !== undefined).map((e) => e.receive)).toEqual(['verb', 'quiet']);
    });

    it("plays nothing from a cable whose name isn't its lane's, or a send that's off", () => {
      tracks('keys', 'room');
      write('tracks/keys/inserts/verb.yaml', 'effect: send\nposition: 1\ngain_db: -12\ndestination: room\n');
      write('tracks/keys/inserts/off.yaml', 'effect: send\nposition: 2\npower: false\ngain_db: 0\ndestination: room\n');
      lane('master', 'keys');
      lane('master', 'room', 'position: 2\n');
      receive('room', 'keys', 'master', 'verb', cable('keys', 'group', 'verb'));
      receive('room', 'keys', 'master', 'off');
      expect(track('keys').sends).toEqual({});
      expect(track('room').inputs.filter((e) => e.receive !== undefined)).toEqual([]);
    });

    it('taps before the inserts, and past the fader adds the lane level', () => {
      tracks('keys', 'room');
      write('tracks/keys/inserts/gain.yaml', 'effect: gain\nposition: 1\ngain_db: -3\n');
      write('tracks/keys/inserts/fader.yaml', 'effect: fader\nposition: 2\ncontrol: lane\n');
      write('tracks/keys/inserts/pre.yaml', 'effect: send\nposition: 0.5\ngain_db: -6\ndestination: room\n');
      write('tracks/keys/inserts/post.yaml', 'effect: send\nposition: 2.5\ngain_db: -6\ndestination: room\n');
      lane('master', 'keys', 'position: 1\ngain_db: -4\n');
      lane('master', 'room', 'position: 2\n');
      receive('room', 'keys', 'master', 'pre');
      receive('room', 'keys', 'master', 'post');
      expect(track('keys').sends).toEqual({ pre: { gain_db: -6, tap: 'pre' }, post: { gain_db: -10, tap: 'post' } });
    });

    it('leaves a loop of placements alone to the containment check', async () => {
      tracks('a', 'b');
      lane('master', 'a');
      lane('a', 'b');
      lane('b', 'a');
      expect((await messages()).some((m) => m.includes('track containment cycle'))).toBe(true);
    });

    it('turns off the last send in a loop, as the Field app breaks one', async () => {
      tracks('a', 'b');
      write('tracks/a/inserts/to-b.yaml', 'effect: send\nposition: 1\ngain_db: -6\ndestination: b\n');
      write('tracks/b/inserts/to-a.yaml', 'effect: send\nposition: 1\ngain_db: -6\ndestination: a\n');
      lane('master', 'a');
      lane('master', 'b', 'position: 2\n');
      receive('b', 'a', 'master', 'to-b');
      receive('a', 'b', 'master', 'to-a');
      // `to-b` sorts after `to-a`, so it's the one off.
      expect(track('a').sends).toEqual({});
      expect(track('b').sends).toEqual({ 'to-a': { gain_db: -6, tap: 'post' } });
      expect(await messages()).toContain(
        'songs/creek.field/tracks/a/inserts/to-b.yaml: warning: closes a loop through its cables and lanes, so it plays nothing, as the Field app turns off the last send in a loop',
      );
    });
  });

  describe("a looped part's seams", () => {
    // The last repetition fades out where the take stops, as any part does.
    const windows = () => audio('track-1').map((e) => [e.at ?? 0, e.duration, e.source_offset, e.fade_in, e.fade_out]);
    beforeEach(() => {
      take('take-1', 1000, () => 0.25);
      write('tracks/track-1/track.yaml', 'name: track-1\n');
      write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(1000)}\n`);
      lane('master', 'track-1');
    });

    it('joins repetitions with no fade where the loop has none', () => {
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(300)}\nloop: { every: ${f(100)} }\n`);
      expect(windows()).toEqual([
        [0, 100, 0, 0, 0],
        [100, 100, 0, 0, 0],
        [200, 100, 0, 0, 50],
      ]);
    });

    it("lets a loop another part hides change no seam it doesn't play", () => {
      take('take-2', 1000, () => 0.5);
      write('comps/c2.yaml', `inputs:\n  - audio: take-2\n    duration: ${f(1000)}\n`);
      // A plays 0 to 300, and B, raised over it, 100 to 200.
      write('tracks/track-1/parts/a.yaml', `comp: c1\nduration: ${f(300)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      write(
        'tracks/track-1/parts/b.yaml',
        `comp: c2\nat: ${f(100)}\nsource_offset: ${f(100)}\nduration: ${f(100)}\nraised: { at: 2026-11-04T14:32:00.000Z }\n`,
      );
      const heard = windows();
      // A loop under both, with seams at 100 and 200, plays nowhere.
      write(
        'tracks/track-1/parts/hidden.yaml',
        `comp: c1\nduration: ${f(300)}\nloop: { every: ${f(100)}, fade: ${f(10)} }\nraised: { at: 2026-11-04T14:30:00.000Z }\n`,
      );
      expect(windows()).toEqual(heard);
    });

    it('keeps apart two loops of one take at one frame in different comps', () => {
      // A comp's audio loops in the file's own frames.
      write('comps/plain.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(300)}\n    loop: { every: 100 }\n`);
      write('comps/faded.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(300)}\n    loop: { every: 100, fade: 10 }\n`);
      write('tracks/track-1/parts/heard.yaml', `comp: plain\nduration: ${f(300)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      const heard = windows();
      // The same loop with a fade, muted and under it, is heard nowhere.
      write('tracks/track-1/parts/hidden.yaml', `comp: faded\nduration: ${f(300)}\nmuted: true\nraised: { at: 2026-11-04T14:30:00.000Z }\n`);
      expect(windows()).toEqual(heard);
    });

    it("fades an imported loop's repetition out where its sound ends inside its slot", () => {
      // 100 frames of an import, repeated every 200 with no length of its
      // own: the file runs out halfway through each repetition.
      take('hit', 100, () => 0.25);
      write('audio/hit/audio.yaml', readFileSync(join(pkg, 'audio/hit/audio.yaml'), 'utf8').replace('type: take', 'type: import'));
      write('comps/c2.yaml', `inputs:\n  - audio: hit\n    duration: ${f(100)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c2\nduration: ${f(300)}\nloop: { every: ${f(200)}, fade: ${f(10)} }\n`);
      expect(windows().map(([at, , , , out]) => [at, out])).toEqual([
        [0, 50],
        [200, 50],
      ]);
    });

    it("fades an imported loop's repetition out into its loop's gap, where its edge meets the file's end", () => {
      // 100 frames of an import, each repetition 100 long every 200: the
      // repetition's own edge falls where the file ends, and silence
      // follows until the next.
      take('hit', 100, () => 0.25);
      write('audio/hit/audio.yaml', readFileSync(join(pkg, 'audio/hit/audio.yaml'), 'utf8').replace('type: take', 'type: import'));
      write('comps/c2.yaml', `inputs:\n  - audio: hit\n    duration: ${f(100)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c2\nduration: ${f(300)}\nloop: { every: ${f(200)}, duration: ${f(100)}, fade: ${f(10)} }\n`);
      expect(windows().map(([at, , , , out]) => [at, out])).toEqual([
        [0, 50],
        [200, 50],
      ]);
    });

    it("crossfades each seam for the loop's fade, reading on into the file", () => {
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(300)}\nloop: { every: ${f(100)}, fade: ${f(10)} }\n`);
      expect(windows()).toEqual([
        [0, 110, 0, 0, 10],
        [100, 110, 0, 10, 10],
        [200, 100, 0, 10, 50],
      ]);
    });
  });

  it('warns of a loop past the 4096 repetitions the app plays, and plays those', async () => {
    take('take-1', 100, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(100)}\n`);
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(500000)}\nloop: { every: ${f(100)} }\n`);
    lane('master', 'track-1');
    expect(await messages()).toEqual([
      'songs/creek.field/tracks/track-1: warning: loops "p1" more than 4096 times, past what the Field app plays — it plays the first 4096',
    ]);
    const windows = audio('track-1');
    expect(Math.max(...windows.map((e) => (e.at ?? 0) + e.duration!))).toBe(409600);
  });

  it('warns of audio at a sample rate no file has, and still loads the song', async () => {
    take('take-1', 100, () => 0.25);
    const record = join(pkg, 'audio/take-1/audio.yaml');
    writeFileSync(record, readFileSync(record, 'utf8').replace('sample_rate: 48000', 'sample_rate: 0'));
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(100)}\n`);
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(100)}\n`);
    lane('master', 'track-1');
    const found = await messages();
    expect(found[0]).toBe(
      'songs/creek.field/audio/take-1/audio.yaml: warning: has sample_rate 0, which no file plays at — it plays nothing',
    );
    expect(audio('track-1')).toEqual([]);
  });

  describe.skipIf(binary === undefined)('rendered', () => {
    it('renders the take from its handle, sample for sample until the fade', async () => {
      take('take-1', 4000, (i) => (i % 100) / 100);
      write('tracks/track-1/track.yaml', 'name: track-1\n');
      write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    source_offset: 1000\n    duration: ${f(2500)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(2500)}\n`);
      lane('master', 'track-1');
      await buildLabels(root, ['//songs/creek/track:track-1']);
      const rendered = readWav(join(root, '.field/out/songs/creek/track/track-1.wav')).channels[0]!;
      expect(rendered.length).toBe(2500);
      for (const i of [0, 1, 99, 1234, 2259]) expect(rendered[i]).toBeCloseTo(((i + 1000) % 100) / 100, 6);
      expect(rendered[2499]).toBe(0);
    });

    it('renders a part in a stretch at another speed for its length divided by the speed, at its pitch', async () => {
      // One second of 440 Hz, played at 3/2 the speed with its pitch kept.
      take('take-1', 48000, (i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / RATE));
      write('tracks/track-1/track.yaml', 'name: track-1\n');
      write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(48000)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(48000)}\n`);
      lane('master', 'track-1');
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 180\nmeter: { numerator: 4, denominator: 4 }\nspeed: 3/2\n');
      await buildLabels(root, ['//songs/creek/track:track-1']);
      const stretched = readWav(join(root, '.field/out/songs/creek/stretch/take-1-3-2.wav')).channels[0]!;
      const rendered = readWav(join(root, '.field/out/songs/creek/track/track-1.wav')).channels[0]!;
      expect(stretched.length).toBe(32000);
      expect(rendered.length).toBe(32000);
      const crossings: number[] = [];
      for (let i = 8001; i < 24000; i++) if (rendered[i - 1]! < 0 && rendered[i]! >= 0) crossings.push(i);
      expect((RATE * (crossings.length - 1)) / (crossings.at(-1)! - crossings[0]!)).toBeCloseTo(440, -1);
    });
  });

  describe("field-cli's own keys, which the app reads past", () => {
    it("reads a track's own time", () => {
      write('tracks/seven/track.yaml', 'name: seven\ntime:\n  meter:\n    - { at: 0, numerator: 7, denominator: 8 }\n');
      lane('master', 'seven');
      expect(track('seven').time).toEqual({ meter: [{ at: 0, numerator: 7, denominator: 8 }] });
    });

    it("plays a part's pan inside its track, by its law", () => {
      take('take-1', 1000, () => 0.25);
      write('tracks/track-1/track.yaml', 'name: track-1\n');
      write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(1000)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(1000)}\npan: -0.5\n`);
      write('tracks/track-1/parts/p2.yaml', `comp: c1\nat: ${f(1000)}\nduration: ${f(1000)}\npan: 0.25\npan_law: equal_power\n`);
      lane('master', 'track-1');
      expect(audio('track-1').map((e) => [e.pan, e.pan_law])).toEqual([
        [-0.5, 'balance'],
        [0.25, 'equal_power'],
      ]);
    });

    it('keeps a tempo ramp while the time records are the ones it was written beside', async () => {
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n');
      const hash = timeHash([readFileSync(join(pkg, 'time/a.yaml'), 'utf8')]);
      const ramp = { tempo: [{ at: 0, bpm: 120, ramp: 'linear' }, { at: 7680, bpm: 90 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] };
      write('song.yaml', `name: creek\nversion: 16\nrate: 48000\ntime: ${JSON.stringify(ramp)}\ntime_sha256: ${hash}\n`);
      expect(song().time).toEqual(ramp);
      expect(await messages()).toEqual([]);
      // Once the app edits the time, the records say what plays.
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 100\nmeter: { numerator: 4, denominator: 4 }\n');
      expect(song().time!.tempo).toEqual([{ at: 0, bpm: 100 }]);
      expect(await messages()).toEqual([
        "songs/creek.field/song.yaml: warning: keeps a tempo ramp for time records the app has since changed, so the song plays the records' steady tempos",
      ]);
    });

    it('places a part anchored to its bar through a kept tempo ramp', () => {
      write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n');
      const hash = timeHash([readFileSync(join(pkg, 'time/a.yaml'), 'utf8')]);
      const ramp = { tempo: [{ at: 0, bpm: 120, ramp: 'linear' }, { at: 7680, bpm: 60 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] };
      write('song.yaml', `name: creek\nversion: 16\nrate: 48000\ntime: ${JSON.stringify(ramp)}\ntime_sha256: ${hash}\n`);
      take('take-1', 6000, () => 0.25);
      write('tracks/track-1/track.yaml', 'name: track-1\n');
      write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: [2]\nat: ${f(100)}\nduration: ${f(4000)}\n`);
      lane('master', 'track-1');
      // Four beats slowing from 120 by 7.5 a beat: 8 ln(4/3) s.
      expect(audio('track-1')[0]).toMatchObject({ at: Math.round(8 * Math.log(4 / 3) * RATE), duration: 4000 });
    });

    // The package writer's own time records for `time`, which a part's bar
    // then counts through.
    const writeTime = (time: Parameters<typeof timeRecords>[0]) => {
      rmSync(join(pkg, 'time'), { recursive: true, force: true });
      for (const [path, record] of timeRecords(time)) write(path, yamlText(record));
    };
    const barPart = (bar: string) => {
      take('take-1', 6000, () => 0.25);
      write('tracks/track-1/track.yaml', 'name: track-1\n');
      write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(6000)}\n`);
      write('tracks/track-1/parts/p1.yaml', `comp: c1\nanchor: bar\nbar: ${bar}\nat: ${f(100)}\nduration: ${f(4000)}\n`);
      // The part's `at` is out of step, so a marker past the end lets the
      // song's time reach the part's bar.
      write('markers/after.yaml', `start: { source: s1, position: ${f(12 * RATE)} }\n`);
      lane('master', 'track-1');
    };

    it('places a part anchored to its bar through a kept tempo ramp the time records step through', () => {
      // The ramp's steps are two records, which the kept ramp holds for.
      writeTime({ tempo: [{ at: 0, bpm: 120 }, { at: 3840, bpm: 60 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] });
      const hash = timeHash(['a', 'a-0002'].map((id) => readFileSync(join(pkg, `time/${id}.yaml`), 'utf8')));
      const ramp = { tempo: [{ at: 0, bpm: 120, ramp: 'linear' }, { at: 7680, bpm: 60 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] };
      write('song.yaml', `name: creek\nversion: 16\nrate: 48000\ntime: ${JSON.stringify(ramp)}\ntime_sha256: ${hash}\n`);
      barPart('[2]');
      // Four beats slowing from 120 by 7.5 a beat: 8 ln(4/3) s, not the
      // 2 s the records' steady 120 gives.
      expect(audio('track-1')[0]).toMatchObject({ at: Math.round(8 * Math.log(4 / 3) * RATE), duration: 4000 });
    });

    it('places a beat after a tempo change inside its bar at the tempo that change sets', () => {
      // 120 for the bar's first two beats, then 60: beat 4 starts 1 s
      // after beat 3, at 2 s, not at 1.5 s.
      writeTime({ tempo: [{ at: 0, bpm: 120 }, { at: 1920, bpm: 60 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] });
      barPart('[1, 4]');
      expect(audio('track-1')[0]).toMatchObject({ at: 2 * RATE, duration: 4000 });
    });

    describe('a MIDI take', () => {
      const TAKE = 'take-20261010-100000';
      const NOTES = 'length: 3840\nnotes:\n  - {at: 0, length: 960, note: 60, velocity: 100}\ncontrols: []\nbends: []\n';
      beforeEach(() => {
        writeFileSync(join(root, 'shared/instruments/pad.scd'), '(\nSynthDef(\\pad, { |freq = 440, gate = 1, out = 0| Out.ar(out, SinOsc.ar(freq) ! 2) });\n)\n');
        const file = join(pkg, 'audio', 'keys', `${TAKE}.notes.yaml`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, NOTES);
        write(
          `audio/${TAKE}/audio.yaml`,
          [
            'type: take',
            'kind: midi',
            `file: ../keys/${TAKE}.notes.yaml`,
            'track: keys',
            'latency: 0',
            `sha256: ${createHash('sha256').update(NOTES).digest('hex')}`,
            `bytes: ${Buffer.byteLength(NOTES)}`,
            '',
          ].join('\n'),
        );
        write(
          'audio/keys/takes.yaml',
          `record: keys\nchosen: ${TAKE}\ntakes:\n  - asset: ${TAKE}\n    started_at_samples: 0\n    started_at_ticks: 0\n    latency: 0\n    sources: [keys]\n    recorded_at: 2026-10-10T10:00:00.000-04:00\n`,
        );
        write('tracks/keys/track.yaml', 'name: keys\ninstrument: pad\n');
        lane('master', 'keys');
      });

      it('pins its notes in the ledger and places nothing as audio', async () => {
        write('tracks/keys/parts/keys.yaml', 'entry:\n  record: null\n');
        expect(song().assets?.data.assets.find((a) => a.name === TAKE)).toEqual({
          name: TAKE,
          file: `audio/keys/${TAKE}.notes.yaml`,
          sha256: createHash('sha256').update(NOTES).digest('hex'),
          bytes: Buffer.byteLength(NOTES),
        });
        expect(audio('keys')).toEqual([]);
        expect(track('keys').inputs.map((e) => e.record !== undefined)).toEqual([true]);
        expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
      });

      it('plays a record part with no window of its own after a tempo change, where its take reaches', async () => {
        // 120 for bar 1, then 60: bar 3 starts 2 + 4 seconds in.
        write('time/a.yaml', `source: s1\nrange: [0, ${f(96000)}]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`);
        write('time/a-0002.yaml', `source: s1\nrange: [${f(96000)}]\nat: start\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n`);
        write('tracks/keys/parts/keys.yaml', `at: ${f(6 * 48000)}\nentry:\n  record: null\n`);
        expect(track('keys').inputs).toMatchObject([{ anchor: 'absolute', at: 6 * 48000 }]);
        expect(track('keys').inputs[0]!.mute).not.toBe(true);
        expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
      });

      it("measures a take in ticks from the whole tick its part starts on, as it plays, across its track's meter change", () => {
        // A bar-long note, on a track that goes from 4/4 to 16/4 at tick
        // 3840. Its part starts a sample before that tick, which plays the
        // take from the tick itself, in 16/4: 8 s at 120.
        const notes = 'notes:\n  - {at: [1], length: [1], note: 60, velocity: 100}\ncontrols: []\nbends: []\n';
        writeFileSync(join(pkg, 'audio', 'keys', `${TAKE}.notes.yaml`), notes);
        write(
          `audio/${TAKE}/audio.yaml`,
          `type: take\nkind: midi\nfile: ../keys/${TAKE}.notes.yaml\ntrack: keys\nlatency: 0\nsha256: ${createHash('sha256').update(notes).digest('hex')}\nbytes: ${Buffer.byteLength(notes)}\n`,
        );
        write(
          'tracks/keys/track.yaml',
          'name: keys\ninstrument: pad\ntime:\n  meter:\n    - { at: 0, numerator: 4, denominator: 4 }\n    - { at: 3840, numerator: 16, denominator: 4 }\n',
        );
        write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n');
        write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(30 * RATE)}, ${f(31 * RATE)}]\n`);
        write('markers/after.yaml', `start: { source: s1, position: ${f(40 * RATE)} }\n`);
        write('tracks/keys/parts/keys.yaml', `at: ${f(95999)}\nentry:\n  record: null\n`);
        // From tick 3840, 2 s in, through 16 beats to 10 s, and on for the
        // voices' 4 s release.
        expect(track('keys').inputs.map((e) => [e.at, e.duration])).toEqual([[95999, 10 * RATE - 95999 + 4 * RATE]]);
      });

      it('measures a take in ticks from the track frame its part plays at, at a rate whose frames the package falls between', () => {
        // The same bar-long note and meter change, on a 44.1 kHz track. The
        // part sits at frame 88188.51, which plays at frame 88189 and so from
        // tick 3840, in 16/4, though the frame before it is tick 3839.
        const notes = 'notes:\n  - {at: [1], length: [1], note: 60, velocity: 100}\ncontrols: []\nbends: []\n';
        writeFileSync(join(pkg, 'audio', 'keys', `${TAKE}.notes.yaml`), notes);
        write(
          `audio/${TAKE}/audio.yaml`,
          `type: take\nkind: midi\nfile: ../keys/${TAKE}.notes.yaml\ntrack: keys\nlatency: 0\nsha256: ${createHash('sha256').update(notes).digest('hex')}\nbytes: ${Buffer.byteLength(notes)}\n`,
        );
        write(
          'tracks/keys/track.yaml',
          'name: keys\ninstrument: pad\nrate: 44100\ntime:\n  meter:\n    - { at: 0, numerator: 4, denominator: 4 }\n    - { at: 3840, numerator: 16, denominator: 4 }\n',
        );
        write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n');
        write('time/r.yaml', `type: removal\nsegment: a\nrange: [${f(30 * RATE)}, ${f(31 * RATE)}]\n`);
        write('markers/after.yaml', `start: { source: s1, position: ${f(40 * RATE)} }\n`);
        write('tracks/keys/parts/keys.yaml', 'at: 1411016160\nentry:\n  record: null\n');
        // From tick 3840 through 16 beats to 10 s, and on for the voices'
        // 4 s release, in the track's frames.
        expect(track('keys').inputs.map((e) => [e.at, e.duration])).toEqual([[88189, 10 * 44100 - 88189 + 4 * 44100]]);
      });
    });
  });
});

// What a hand edit can break in a package, which field-cli reports, as it
// reported the same mistakes in a track file, so no build goes ahead past
// it.
describe('a hand-edited package', () => {
  it("reports a file that isn't YAML, naming it, rather than loading without it", async () => {
    write('tracks/keys/track.yaml', 'name: keys\n');
    lane('master', 'keys');
    writeFileSync(join(pkg, 'tracks/keys/track.yaml'), 'name: keys\ninstrument: [pad\n');
    writeFileSync(join(pkg, 'tracks/master/inputs/keys.yaml'), '- position\n');
    const errors = (await messages()).filter((m) => !m.includes('warning'));
    expect(errors).toEqual([
      expect.stringMatching(/^songs\/creek\.field\/tracks\/keys\/track\.yaml: error: invalid YAML: /),
      'songs/creek.field/tracks/master/inputs/keys.yaml: error: holds a list or a single value, where a map of keys belongs',
    ]);
    await expect(buildLabels(root, ['//songs/creek/...'])).rejects.toThrow('project has errors');
  });

  it("reports a part whose comp isn't there, and a comp placing audio the song doesn't have", async () => {
    take('take-1', 4000, () => 0.25);
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', `inputs:\n  - audio: take-1\n    duration: ${f(1000)}\n  - audio: gone\n    at: ${f(1000)}\n    duration: ${f(1000)}\n`);
    write('tracks/track-1/parts/p1.yaml', `comp: c1\nduration: ${f(2000)}\n`);
    write('tracks/track-1/parts/p2.yaml', `comp: lost\nat: ${f(3000)}\nduration: ${f(1000)}\n`);
    lane('master', 'track-1');
    expect(await messages()).toEqual([
      'songs/creek.field/comps/c1.yaml: error: references unknown audio "gone", which has no audio/gone/audio.yaml',
      'songs/creek.field/tracks/track-1/parts/p2.yaml: error: references unknown comp "lost", which has no comps/lost.yaml',
    ]);
    await expect(buildLabels(root, ['//songs/creek/...'])).rejects.toThrow('project has errors');
  });

  it("plays an import whose record leaves out the file's facts by the WAV's header", async () => {
    const file = join(pkg, 'audio/riff/riff.wav');
    mkdirSync(dirname(file), { recursive: true });
    writeWavFloat32(file, 44100, [new Float32Array(4410).fill(0.25), new Float32Array(4410).fill(0.25)]);
    const bytes = readFileSync(file);
    write(
      'audio/riff/audio.yaml',
      `type: import\nfile: riff.wav\nsha256: ${createHash('sha256').update(bytes).digest('hex')}\nbytes: ${bytes.length}\n`,
    );
    write('tracks/track-1/track.yaml', 'name: track-1\n');
    write('comps/c1.yaml', 'inputs:\n  - audio: riff\n');
    write('tracks/track-1/parts/p1.yaml', 'comp: c1\n');
    lane('master', 'track-1');
    expect((await messages()).filter((m) => !m.includes('warning'))).toEqual([]);
    // A tenth of a second at 44.1 kHz is 4800 frames of the 48 kHz track.
    expect(audio('track-1')).toEqual([expect.objectContaining({ audio: 'riff', at: 0, duration: 4800 })]);
  });
});
