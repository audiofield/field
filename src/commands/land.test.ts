import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import type { MidiTake, Take } from '../audiod/protocol.js';
import { loadProject } from '../model/project.js';
import { compactSong, writeCompactSong } from '../testing/compact-song.js';
import { buildLabels } from './build.js';
import { check } from './check.js';
import { createSong, scaffoldSong } from './create.js';
import { init } from './init.js';
import { chooseTake, landAnyTake, landTake, readTransaction, recordNodeFor, trackOrigin } from './land.js';

// Landing without a daemon (recording.md §3, chunk 2): a finalized
// transaction is a directory of files, so the arithmetic that turns the
// daemon's position into a placement on the track — the origin walk,
// the rate changes, the latency — is testable from a manifest written
// by hand. The daemon path is record-daemon.test.ts. The song is a
// package, songs/creek.field/, at 120 bpm 4/4 and 48 kHz: a beat is
// 24000 samples, a bar 96000.

let root: string;
let pkg: string;
let tracks: Record<string, string[]>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-land-'));
  init({ dir: root, name: 'landing' });
  createSong(root, 'creek');
  pkg = join(root, 'songs/creek.field');
  tracks = {};
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// The song's tracks in the compact layout, written into the package.
// Writing rewrites the package's own files, so a test writes its tracks
// before it lands anything.
function writeTracks(texts: Record<string, string[]>): void {
  Object.assign(tracks, texts);
  writeCompactSong(root, 'creek', { tracks });
}

// A transaction the daemon would have left: a mono float32 take whose
// samples count up, so a placement can be checked by value.
function writeTransaction(id: string, take: Partial<Take> & { track: string }, frames = 4800): Take {
  const dir = join(root, '.field', 'recording', id);
  mkdirSync(dir, { recursive: true });
  const samples = Float32Array.from({ length: frames }, (_, i) => (i + 1) / 100000);
  writeWavFloat32(join(dir, 'take.wav'), take.sample_rate ?? 48000, [samples]);
  const manifest: Take = {
    id,
    file: `.field/recording/${id}/take.wav`,
    device: 'Apollo Twin X',
    input: 1,
    sample_rate: 48000,
    timeline_rate: 48000,
    channels: 1,
    bit_depth: 32,
    format: 'float',
    input_latency: 0,
    output_latency: 0,
    started_wall: '2026-09-07T10:00:00.000-04:00',
    daemon: '0.12.0',
    complete: true,
    frames,
    dropped: 0,
    song: 'creek',
    ...take,
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'journal.json'), JSON.stringify({ frames, dropped: 0 }));
  return manifest;
}

// The stem a build of the track renders.
async function stemOf(track: string): Promise<Float32Array> {
  const built = (await buildLabels(root, [`creek/track:${track}`])).find((o) => o.label === `//songs/creek/track:${track}`)!;
  return readWav(built.outputPath!).channels[0]!;
}

const inputsOf = (track: string) => loadProject(root).songs[0]!.tracks.find((t) => t.data.name === track)!.data.inputs;

describe('trackOrigin', () => {
  it('sums the placements down the first path, in seconds', () => {
    const { project, song } = compactSong(root, 'creek', {
      tracks: {
        master: ['inputs:', '  - track: verse', '    at: [5]'], // bar 5 = 8 s
        verse: ['inputs:', '  - track: vox', '    at: [1, 3]'], // beat 3 = 1 s in
        vox: ['inputs: []'],
      },
    });
    expect(trackOrigin(project, song, 'vox')).toEqual({ seconds: 9, placements: 1 });
    expect(trackOrigin(project, song, 'verse')).toEqual({ seconds: 8, placements: 1 });
    expect(trackOrigin(project, song, 'master')).toEqual({ seconds: 0, placements: 1 });
  });

  it('a track placed twice counts from the earliest, and says how many', () => {
    const { project, song } = compactSong(root, 'creek', {
      tracks: {
        master: [
          'inputs:',
          '  - track: phrase',
          '    at: [9]',
          '  - track: phrase',
          '    at: [5]',
          '  - track: phrase',
          '    anchor: absolute',
          '    at: 480000', // 10 s, the earliest as it happens
        ],
        phrase: ['inputs: []'],
      },
    });
    expect(trackOrigin(project, song, 'phrase')).toEqual({ seconds: 8, placements: 3 });
  });

  it('a track the song never places keeps its own timeline from zero', () => {
    const { project, song } = compactSong(root, 'creek', { tracks: { master: ['inputs: []'], scratch: ['inputs: []'] } });
    expect(trackOrigin(project, song, 'scratch')).toEqual({ seconds: 0, placements: 0 });
  });
});

describe('recordNodeFor', () => {
  it('names the record node, and refuses the output and a MIDI track with two entries', () => {
    writeFileSync(join(root, 'shared/instruments/pad.scd'), '// a voice\n');
    writeTracks({ keys: ['instrument: pad', 'inputs:', '  - id: v2', '    record:'], vox: ['inputs: []'] });
    let project = loadProject(root);
    expect(recordNodeFor(project, '//songs/creek/track:keys')).toMatchObject({ trackName: 'keys', node: 'keys-v2' });
    // An audio track records with no entry, into a node named for it.
    expect(recordNodeFor(project, '//songs/creek/track:vox')).toMatchObject({ trackName: 'vox', node: 'vox' });
    expect(() => recordNodeFor(project, '//songs/creek/track:master')).toThrow("the output, master, doesn't record in a song package");
    writeTracks({ keys: ['instrument: pad', 'inputs:', '  - id: a', '    record:', '  - id: b', '    record:'] });
    project = loadProject(root);
    expect(() => recordNodeFor(project, '//songs/creek/track:keys')).toThrow('carries 2 record entries');
  });
});

describe('landTake', () => {
  it('lands the bytes and the take\'s record on the track timeline, on top', async () => {
    // vox sits at bar 5 of the song (8 s = 384000 samples), so a take the
    // daemon started at song sample 432000 (9 s) begins one second into
    // the track; the device's 142 + 128 samples of latency pull it back.
    writeTracks({ master: ['inputs:', '  - track: vox', '    at: [5]'], vox: ['inputs: []'] });
    const manifest = writeTransaction('take-20260907-100000', {
      track: '//songs/creek/track:vox',
      started_at_samples: 432000,
      input_latency: 142,
      output_latency: 128,
    });

    const landed = await landTake(root, manifest, { monitoring: 'apollo-direct', consolePreset: 'vocal' });
    expect(landed).toMatchObject({
      song: 'creek',
      track: 'vox',
      node: 'vox',
      asset: 'take-20260907-100000',
      file: 'audio/take-20260907-100000/take-20260907-100000.wav',
      placedAt: 48000 - 270,
      placements: 1,
      frames: 4800,
      sampleRate: 48000,
    });
    expect(landed.row).toEqual({
      asset: 'take-20260907-100000',
      started_at_samples: 48000,
      musical_position: [5, 3], // bar 5, beat 3 on the song's map
      latency: 270,
      device: 'Apollo Twin X',
      input: 1,
      monitoring: 'apollo-direct',
      console_preset: 'vocal',
      recorded_at: '2026-09-07T10:00:00.000-04:00',
    });
    expect(existsSync(join(root, '.field/recording/take-20260907-100000'))).toBe(false);
    // The take's record pins its bytes and keeps how it was recorded.
    const record = readFileSync(join(pkg, 'audio/take-20260907-100000/audio.yaml'), 'utf8');
    expect(record).toMatch(
      /^type: take\nrecording: punch\nfile: take-20260907-100000\.wav\ntrack: vox\nstarted: \{ source: s1, at: 701631000 \}\nlatency: 270\n/,
    );
    expect(record).toContain(
      'device: Apollo Twin X\ninput: 1\nmusical_position:\n  - 5\n  - 3\nmonitoring: apollo-direct\nconsole_preset: vocal\nrecorded_at: 2026-09-07T10:00:00.000-04:00\n',
    );
    expect(record).toContain('sample_rate: 48000\nbit_depth: 32\nchannels: 1\nframes: 4800\n');
    expect(inputsOf('vox')).toEqual([expect.objectContaining({ audio: 'take-20260907-100000', at: 48000 - 270, duration: 4800 })]);
    expect((await check(root)).diagnostics).toEqual([]);

    // The stem places it: silence to 48000 − 270, then the take's
    // samples counting up from 1/100000, inside the 5 ms fades the app
    // plays at a part's edges.
    const stem = await stemOf('vox');
    expect(stem.length).toBe(48000 - 270 + 4800);
    expect(stem.subarray(0, 48000 - 270).every((s) => s === 0)).toBe(true);
    expect(stem[48000 - 270 + 240]).toBeCloseTo(241 / 100000, 9);
    expect(stem[48000 - 270 + 4799 - 240]).toBeCloseTo((4800 - 240) / 100000, 7);

    // Landing the same transaction again is refused by name.
    writeTransaction('take-20260907-100000', { track: '//songs/creek/track:vox' });
    await expect(landTake(root, manifest)).rejects.toThrow('already a name in creek');
  });

  it('a take that started before the track reads into itself by the difference', async () => {
    writeTracks({ master: ['inputs:', '  - track: vox', '    anchor: absolute', '    at: 1000'], vox: ['inputs: []'] });
    const manifest = writeTransaction('take-20260907-100100', {
      track: '//songs/creek/track:vox',
      started_at_samples: 400, // 600 samples before vox's origin
    });
    const landed = await landTake(root, manifest);
    expect(landed.row.started_at_samples).toBe(-600);
    expect(landed.placedAt).toBe(-600);
    const stem = await stemOf('vox');
    expect(stem.length).toBe(4800 - 600);
    expect(stem[0]).toBeCloseTo(601 / 100000, 9); // the take's 601st sample is the track's first
  });

  it('reads the musical position off a song artifact bed too, but not off a foreign file', async () => {
    writeTracks({ vox: ['inputs: []'] });
    // The bed was a file of the song's — a render under
    // .field/out/songs/creek/, its label package's path, or audio of its
    // own in the package — so the song's map applies; a file from
    // elsewhere says nothing.
    const renderedBed = writeTransaction('take-20260907-130000', {
      track: '//songs/creek/track:vox',
      song: undefined,
      source: join(root, '.field/out/songs/creek/track/master.wav'),
      started_at_samples: 120000,
    });
    expect((await landTake(root, renderedBed)).row.musical_position).toEqual([2, 2]);
    const assetBed = writeTransaction('take-20260907-130100', {
      track: '//songs/creek/track:vox',
      song: undefined,
      source: join(pkg, 'audio/bed/bed.wav'),
      started_at_samples: 120000,
    });
    expect((await landTake(root, assetBed)).row.musical_position).toEqual([2, 2]);
    const foreignBed = writeTransaction('take-20260907-130200', {
      track: '//songs/creek/track:vox',
      song: undefined,
      source: '/tmp/elsewhere/loop.wav',
      started_at_samples: 120000,
    });
    expect((await landTake(root, foreignBed)).row.musical_position).toBeUndefined();
  });

  it('converts the daemon\'s rates into the track\'s', async () => {
    writeTracks({ vox: ['rate: 96000', 'inputs: []'] });
    // The bed ran at 48 kHz and the device at 44.1 kHz; the track is at 96.
    const manifest = writeTransaction('take-20260907-100200', {
      track: '//songs/creek/track:vox',
      started_at_samples: 24000, // 0.5 s of song
      timeline_rate: 48000,
      sample_rate: 44100,
      input_latency: 441, // 10 ms
      output_latency: 0,
    });
    const landed = await landTake(root, manifest);
    expect(landed.row.started_at_samples).toBe(48000); // 0.5 s at 96 kHz
    expect(landed.row.latency).toBe(960); // 10 ms at 96 kHz
    expect(landed.row.musical_position).toEqual([1, 2]);
  });

  it('refuses an incomplete transaction, and a project that does not check', async () => {
    writeTracks({ vox: ['inputs: []'] });
    const manifest = writeTransaction('take-20260907-100300', {
      track: '//songs/creek/track:vox',
      complete: false,
      frames: undefined,
    });
    await expect(landTake(root, manifest)).rejects.toThrow('not complete');
    expect(() => readTransaction(root, 'take-20260907-100300')).toThrow('not complete');
    expect(() => readTransaction(root, 'take-nope')).toThrow('no recording transaction');
    // A track the package can't name is an error of the song's.
    mkdirSync(join(pkg, 'tracks/Bad_Name'), { recursive: true });
    writeFileSync(join(pkg, 'tracks/Bad_Name/track.yaml'), 'name: Bad_Name\n');
    const complete = writeTransaction('take-20260907-100400', { track: '//songs/creek/track:vox' });
    await expect(landTake(root, complete)).rejects.toThrow('project has errors');
  });
});

// What an audio record entry's own window means, which a song package
// can't hold: its track records with no entry, counted from its own
// start. It goes with the old layout.
describe('landTake in the old layout', () => {
  it("counts started_at_samples from the record entry's own at, as the graph reads it", async () => {
    // main places vox at song zero; the entry sits at bar 3 (192000
    // samples). A take that began at bed sample 0 sounds at bar 1 — it
    // was sung there — so the row counts back from the window: −192000.
    // Reading the row the graph's way puts the clip at track sample 0,
    // which is what minjudd's finding on #167 caught the writer and the
    // reader disagreeing about (a bare entry hid it: window start 0).
    rmSync(pkg, { recursive: true });
    scaffoldSong(root, 'creek');
    const writeTrack = (name: string, lines: string[]) =>
      writeFileSync(join(root, 'songs/creek/tracks', `${name}.yaml`), [`name: ${name}`, ...lines, ''].join('\n'));
    writeTrack('master', ['inputs:', '  - track: vox']);
    writeTrack('vox', ['inputs:', '  - record:', '    at: [3]']);
    const first = writeTransaction('take-20260907-120000', {
      track: '//songs/creek/track:vox',
      started_at_samples: 0,
    });
    const landedFirst = await landTake(root, first);
    expect(landedFirst.row.started_at_samples).toBe(-192000);
    expect(landedFirst.row.musical_position).toEqual([1]);
    expect(landedFirst.placedAt).toBe(0);
    let stem = await stemOf('vox');
    expect(stem.length).toBe(4800);
    expect(stem[0]).toBeCloseTo(1 / 100000, 9);

    // And one sung at bar 3.2 (bed sample 216000): 24000 past the
    // entry's window, placed at 216000 on the track.
    const second = writeTransaction('take-20260907-120100', {
      track: '//songs/creek/track:vox',
      started_at_samples: 216000,
    });
    const landedSecond = await landTake(root, second);
    expect(landedSecond.row.started_at_samples).toBe(24000);
    expect(landedSecond.row.musical_position).toEqual([3, 2]);
    expect(landedSecond.placedAt).toBe(216000);
    stem = await stemOf('vox');
    expect(stem.length).toBe(216000 + 4800);
    expect(stem.subarray(0, 216000).every((s) => s === 0)).toBe(true);
    expect(stem[216000]).toBeCloseTo(1 / 100000, 9);
  });
});

describe('chooseTake', () => {
  it('raises the chosen take above the later one, and refuses names it does not have', async () => {
    writeTracks({ vox: ['inputs: []'] });
    await landTake(root, writeTransaction('take-20260907-110000', { track: '//songs/creek/track:vox' }));
    await landTake(root, writeTransaction('take-20260907-110100', { track: '//songs/creek/track:vox' }));
    expect(inputsOf('vox').map((e) => e.audio)).toEqual(['take-20260907-110100']); // the new take plays
    expect(await chooseTake(root, 'creek', 'vox', 'take-20260907-110000')).toEqual({
      previous: 'take-20260907-110100',
      files: ['tracks/vox/parts/take-20260907-110000.yaml'],
    });
    expect(inputsOf('vox').map((e) => e.audio)).toEqual(['take-20260907-110000']);
    expect(existsSync(join(pkg, 'comps/take-20260907-110100.yaml'))).toBe(true); // both takes still there
    await expect(chooseTake(root, 'creek', 'vox', 'take-20260907-999999')).rejects.toThrow(
      'no take "take-20260907-999999" on vox — the takes are: take-20260907-110000, take-20260907-110100',
    );
    await expect(chooseTake(root, 'creek', 'master', 'take-20260907-110000')).rejects.toThrow('master has no takes yet');
    await expect(chooseTake(root, 'creek', 'ghost', 'take-20260907-110000')).rejects.toThrow('no record entry "ghost"');
    expect((await check(root)).diagnostics).toEqual([]);
  });
});

// A MIDI transaction the daemon would have left (keyboard-instrument.md
// §12.4): the captured messages, one line each, and the manifest.
function writeMidiTransaction(id: string, take: Partial<MidiTake> & { track: string }, lines: object[]): MidiTake {
  const dir = join(root, '.field', 'recording', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'take.midi.ndjson'), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  const manifest: MidiTake = {
    id,
    file: `.field/recording/${id}/take.midi.ndjson`,
    kind: 'midi',
    sources: ['Field Keys'],
    sample_rate: 48000,
    timeline_rate: 48000,
    output_latency: 0,
    started_wall: '2026-10-10T10:00:00.000-04:00',
    daemon: '0.14.0',
    complete: true,
    frames: 48000,
    events: lines.length,
    song: 'creek',
    ...take,
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

// A MIDI take lands into the package as the app's take of kind midi: its
// notes and its takes file in its entry's folder, and its record in its
// own, pinning the notes where the old layout's ledger did.
describe('landMidiTake', () => {
  beforeEach(() => {
    writeFileSync(join(root, 'shared/instruments/pad.scd'), '// a voice\n');
  });

  it('writes the take in ticks from where it started on the track, pins it, and chooses it', async () => {
    // keys sits at bar 5 (384000 samples), so a take started at song
    // sample 432000 begins one second into the track: beat 3 of keys' own
    // bar 1, and 1920 ticks at 120 bpm.
    writeTracks({ master: ['inputs:', '  - track: keys', '    at: [5]'], keys: ['instrument: pad', 'inputs:', '  - record:'] });
    const manifest = writeMidiTransaction(
      'take-20261010-100000',
      { track: '//songs/creek/track:keys', started_at_samples: 432000 },
      [
        { at: 0, midi: [144, 60, 100] },
        { at: 6000, midi: [176, 64, 127] },
        { at: 12000, midi: [144, 64, 90] },
        { at: 24000, midi: [128, 60, 0] },
      ],
    );

    const landed = await landAnyTake(root, readTransaction(root, manifest.id));
    expect(landed).toMatchObject({
      node: 'keys',
      file: 'audio/keys/take-20261010-100000.notes.yaml',
      placedAt: 48000,
      frames: 48000,
      sampleRate: 48000,
      events: 4,
    });
    expect(landed.row).toEqual({
      asset: 'take-20261010-100000',
      started_at_samples: 48000,
      started_at_ticks: 1920,
      musical_position: [1, 3],
      latency: 0,
      sources: ['Field Keys'],
      recorded_at: '2026-10-10T10:00:00.000-04:00',
    });
    const notes = [
      'length: 1920',
      'notes:',
      '  - {at: 0, length: 960, note: 60, velocity: 100}',
      // Still held when the take stopped: it lasts to the end.
      '  - {at: 480, length: 1440, note: 64, velocity: 90}',
      'controls:',
      '  - {at: 240, cc: 64, value: 127}',
      'bends: []',
      '',
    ].join('\n');
    expect(readFileSync(join(pkg, 'audio/keys/take-20261010-100000.notes.yaml'), 'utf8')).toBe(notes);
    const takes = readFileSync(join(pkg, 'audio/keys/takes.yaml'), 'utf8');
    expect(takes).toContain('    sources: [Field Keys]\n');
    expect(takes).toContain('chosen: take-20261010-100000\n');
    const record = readFileSync(join(pkg, 'audio/take-20261010-100000/audio.yaml'), 'utf8');
    expect(record).toMatch(
      /^type: take\nkind: midi\nfile: \.\.\/keys\/take-20261010-100000\.notes\.yaml\ntrack: keys\nlatency: 0\nsources:\n {2}- Field Keys\nrecorded_at: 2026-10-10T10:00:00\.000-04:00\nsha256: [0-9a-f]{64}\nbytes: \d+\n$/,
    );
    expect(record).toContain(`bytes: ${Buffer.byteLength(notes)}\n`);
    expect(existsSync(join(pkg, 'assets.yaml'))).toBe(false);
    expect(existsSync(join(root, '.field/recording/take-20261010-100000'))).toBe(false);
    expect((await check(root)).diagnostics).toEqual([]);
    // The song reads the take as the entry's chosen take.
    const song = loadProject(root).songs[0]!;
    expect(song.recordTakes.get('keys')?.data.chosen).toBe('take-20261010-100000');
    expect(song.takeNotes.has('take-20261010-100000')).toBe(true);
  });

  it('writes the record entry of a track that holds none, as the package writer writes one', async () => {
    writeTracks({ keys: ['instrument: pad', 'inputs: []'] });
    expect(inputsOf('keys')).toEqual([]);
    await landAnyTake(
      root,
      writeMidiTransaction('take-20261010-100010', { track: '//songs/creek/track:keys', started_at_samples: 96000 }, [
        { at: 0, midi: [144, 60, 100] },
        { at: 12000, midi: [128, 60, 0] },
      ]),
    );
    expect(readFileSync(join(pkg, 'tracks/keys/parts/keys.yaml'), 'utf8')).toBe('anchor: bar\nbar: [1]\nat: 0\nentry:\n  record: null\n');
    expect(inputsOf('keys')).toEqual([expect.objectContaining({ record: {} })]);
    expect(loadProject(root).songs[0]!.recordTakes.get('keys')?.data.chosen).toBe('take-20261010-100010');
    expect((await check(root)).diagnostics).toEqual([]);

    // A second take lands in the same entry.
    await landAnyTake(
      root,
      writeMidiTransaction('take-20261010-100020', { track: '//songs/creek/track:keys', started_at_samples: 96000 }, []),
    );
    expect(inputsOf('keys').filter((e) => e.record !== undefined)).toHaveLength(1);
    expect(loadProject(root).songs[0]!.recordTakes.get('keys')?.data.takes.map((t) => t.asset)).toEqual([
      'take-20261010-100010',
      'take-20261010-100020',
    ]);
    await expect(
      landAnyTake(root, writeMidiTransaction('take-20261010-100020', { track: '//songs/creek/track:keys' }, [])),
    ).rejects.toThrow('already a name in creek');
  });

  it('counts started_at_ticks from the tick its record entry starts on', async () => {
    writeTracks({ keys: ['instrument: pad', 'inputs:', '  - record:', '    at: [3]'] });
    // Beat 3 of bar 3 is two beats after the entry's at.
    const landed = await landAnyTake(
      root,
      writeMidiTransaction('take-20261010-100030', { track: '//songs/creek/track:keys', started_at_samples: 2 * 96000 + 48000 }, [
        { at: 0, midi: [144, 60, 100] },
        { at: 12000, midi: [128, 60, 0] },
      ]),
    );
    expect(landed).toMatchObject({
      placedAt: 2 * 96000 + 48000,
      row: { started_at_samples: 48000, started_at_ticks: 1920, musical_position: [3, 3] },
    });
  });

  it('takes the output latency off every note, and starts a note pressed that early with the take', async () => {
    writeTracks({ keys: ['instrument: pad', 'inputs:', '  - record:'] });
    // 600 samples of output latency is 24 ticks at 120 bpm: the player
    // heard the playhead that late, so each note lands that much earlier.
    const landed = await landAnyTake(
      root,
      writeMidiTransaction('take-20261010-100050', { track: '//songs/creek/track:keys', started_at_samples: 96000, output_latency: 600 }, [
        { at: 0, midi: [144, 60, 100] }, // heard before the take began
        { at: 100, midi: [144, 72, 80] }, // ended before the take began
        { at: 500, midi: [128, 72, 0] },
        { at: 12600, midi: [144, 64, 90] },
        { at: 24600, midi: [128, 60, 0] },
        { at: 36600, midi: [128, 64, 0] },
      ]),
    );
    // The take starts where the capture did, at bar 2, which is where
    // its notes count from.
    expect(landed).toMatchObject({ placedAt: 96000, row: { musical_position: [2], latency: 600 } });
    expect(readFileSync(join(pkg, landed.file), 'utf8')).toBe(
      [
        'length: 1896',
        'notes:',
        '  - {at: 0, length: 960, note: 60, velocity: 100}',
        '  - {at: 480, length: 960, note: 64, velocity: 90}',
        'controls: []',
        'bends: []',
        '',
      ].join('\n'),
    );
  });

  it('drops a note that ended before its track starts, and starts one still sounding there with the track', async () => {
    // keys sits at bar 5, 384000 samples into the song, and the take starts
    // 96000 samples before that.
    writeTracks({ master: ['inputs:', '  - track: keys', '    at: [5]'], keys: ['instrument: pad', 'inputs:', '  - record:'] });
    const landed = await landAnyTake(
      root,
      writeMidiTransaction('take-20261010-100060', { track: '//songs/creek/track:keys', started_at_samples: 288000, frames: 192000 }, [
        { at: 0, midi: [144, 60, 100] }, // over 48000 samples before the track starts
        { at: 48000, midi: [128, 60, 0] },
        { at: 72000, midi: [144, 62, 100] }, // over exactly as the track starts
        { at: 96000, midi: [128, 62, 0] },
        { at: 84000, midi: [144, 64, 90] }, // sounds across the track's start
        { at: 120000, midi: [128, 64, 0] },
        { at: 144000, midi: [144, 67, 80] }, // inside the track
        { at: 168000, midi: [128, 67, 0] },
      ]),
    );
    expect(readFileSync(join(pkg, landed.file), 'utf8')).toBe(
      [
        'length: 3840',
        'notes:',
        '  - {at: 0, length: 0, note: 62, velocity: 100}',
        '  - {at: 0, length: 960, note: 64, velocity: 90}',
        '  - {at: 1920, length: 960, note: 67, velocity: 80}',
        'controls: []',
        'bends: []',
        '',
      ].join('\n'),
    );
  });

  it('refuses a take of the other kind than the track records', async () => {
    writeTracks({ keys: ['inputs: []'] });
    const midi = writeMidiTransaction('take-20261010-100100', { track: '//songs/creek/track:keys' }, []);
    await expect(landAnyTake(root, midi)).rejects.toThrow('keys has no instrument to play it');

    writeTracks({ keys: ['instrument: pad', 'inputs:', '  - record:'] });
    const audio = writeTransaction('take-20261010-100200', { track: '//songs/creek/track:keys' });
    await expect(landAnyTake(root, audio)).rejects.toThrow('records MIDI for pad');
  });

  it('check refuses a missing instrument and a take of the wrong kind', async () => {
    writeTracks({ keys: ['instrument: pad', 'inputs:', '  - record:'] });
    await landAnyTake(root, writeMidiTransaction('take-20261010-100300', { track: '//songs/creek/track:keys' }, []));

    // The instrument resolves by the supercollider rule's path checks.
    const trackFile = (lines: string[]) => writeFileSync(join(pkg, 'tracks/keys/track.yaml'), [...lines, ''].join('\n'));
    const instrumentProblem = async (instrument: string): Promise<string[]> => {
      trackFile(['name: keys', `instrument: ${instrument}`]);
      return (await check(root)).diagnostics.map((d) => d.message).filter((m) => m.startsWith('instrument '));
    };
    expect(await instrumentProblem('ghost')).toEqual(['instrument file not found: shared/instruments/ghost.scd']);
    expect(await instrumentProblem('../synths/pad')).toEqual(['instrument file path escapes the project: ../synths/pad.scd']);
    mkdirSync(join(root, 'shared/instruments/folder.scd'));
    expect(await instrumentProblem('folder')).toEqual(['instrument file is not a regular file: shared/instruments/folder.scd']);
    trackFile(['name: keys']);
    expect((await check(root)).diagnostics.map((d) => d.message)).toContainEqual(
      'take "take-20261010-100300" is a MIDI take, and keys has no instrument to play it',
    );
  });

  it('check refuses an instrument on the record entry, naming the move to the track', () => {
    const { project } = compactSong(root, 'creek', { tracks: { keys: ['inputs:', '  - record:', '      instrument: pad'] } });
    expect(project.diagnostics).toContainEqual({
      file: 'songs/creek.field/tracks/keys.yaml',
      message:
        "the instrument is the track's: move `instrument: pad` up beside the track's `name:`, and leave " +
        '`- record:` bare (sequencer.md §3.4) at inputs.0.record',
    });
  });
});
