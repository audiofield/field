import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import type { Take } from '../audiod/protocol.js';
import { check } from '../commands/check.js';
import { landTake, recordNodeFor } from '../commands/land.js';
import { init } from '../commands/init.js';
import { loadProject } from '../model/project.js';

// A take recorded into a song package lands as the app lands one: its
// audio and record in audio/<take>/, a comp, and a part on top.

let root: string;
let pkg: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-package-record-'));
  init({ dir: root, name: 'album' });
  pkg = join(root, 'songs', 'creek.field');
  write('song.yaml', 'name: creek\nversion: 16\nrate: 48000\n');
  write('app.yaml', 'version: 16\n');
  write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\n');
  write('tracks/master/track.yaml', 'name: master\n');
  write('tracks/bass/track.yaml', 'name: bass\n');
  write('tracks/master/inputs/bass.yaml', 'position: 1\nnumber: 1\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  mkdirSync(dirname(join(pkg, rel)), { recursive: true });
  writeFileSync(join(pkg, rel), text);
}

// The transaction the daemon leaves: a mono take whose samples count up.
function transaction(id: string, startedAt: number, frames = 4800): Take {
  const dir = join(root, '.field', 'recording', id);
  mkdirSync(dir, { recursive: true });
  writeWavFloat32(join(dir, 'take.wav'), 48000, [Float32Array.from({ length: frames }, (_, i) => (i + 1) / 100000)]);
  const take: Take = {
    id,
    file: `.field/recording/${id}/take.wav`,
    track: '//songs/creek/track:bass',
    device: 'Apollo Twin X',
    input: 1,
    sample_rate: 48000,
    timeline_rate: 48000,
    channels: 1,
    bit_depth: 32,
    format: 'float',
    input_latency: 100,
    output_latency: 20,
    started_wall: '2026-09-07T10:00:00.000-04:00',
    started_at_samples: startedAt,
    daemon: '0.12.0',
    complete: true,
    frames,
    dropped: 0,
    song: 'creek',
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(take));
  writeFileSync(join(dir, 'journal.json'), JSON.stringify({ frames, dropped: 0 }));
  return take;
}

const bass = () =>
  loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'bass')!.data.inputs.filter((e) => e.audio !== undefined);

describe('recording into a song package', () => {
  it('arms any track, with no record entry to name', () => {
    expect(recordNodeFor(loadProject(root), '//songs/creek/track:bass')).toMatchObject({ trackName: 'bass', node: 'bass' });
  });

  it("refuses to arm a track in a song whose bars the Field app doubled, cut, or retimed", () => {
    write('time/b.yaml', 'type: removal\nsegment: a\nrange: [705600000, 1411200000]\n');
    expect(() => recordNodeFor(loadProject(root), '//songs/creek/track:bass')).toThrow(
      "creek's bars were doubled, cut, or retimed in the Field app, and a take can't land through its time order yet",
    );
  });

  it('lands a take as audio of its own, placed where it was heard, on top of the track', async () => {
    const landed = await landTake(root, transaction('take-20260907-100000', 48000));
    // 48000 less the 120 samples of round-trip latency
    expect(landed.placedAt).toBe(47880);
    const record = readFileSync(join(pkg, 'audio/take-20260907-100000/audio.yaml'), 'utf8');
    expect(record).toMatch(/^type: take\nrecording: punch\nfile: take-20260907-100000\.wav\ntrack: bass\nstarted: \{ source: s1, at: 703836000 \}\nlatency: 120\n/);
    expect(existsSync(join(pkg, 'comps/take-20260907-100000.yaml'))).toBe(true);
    expect(readFileSync(join(pkg, 'tracks/bass/parts/take-20260907-100000.yaml'), 'utf8')).toMatch(
      /^source: s1\ncomp: take-20260907-100000\nat: 703836000\nduration: 70560000\nraised: \{ at: .*Z, device: field \}\n$/,
    );
    expect(existsSync(join(root, '.field/recording/take-20260907-100000'))).toBe(false);
    expect(bass()).toEqual([expect.objectContaining({ audio: 'take-20260907-100000', at: 47880, duration: 4800 })]);
    expect((await check(root)).ok).toBe(true);
  });

  it('plays the newer of two overlapping takes where they meet', async () => {
    await landTake(root, transaction('take-20260907-100000', 1120));
    await landTake(root, transaction('take-20260907-100100', 2120, 1000));
    expect(bass().map((e) => [e.audio, e.at ?? 0])).toEqual([
      ['take-20260907-100000', 1000],
      ['take-20260907-100100', 2000],
      ['take-20260907-100000', 2760],
    ]);
  });

  it('starts a take heard before the song began at the song, reading on into its file', async () => {
    await landTake(root, transaction('take-20260907-100000', 0));
    expect(bass()).toEqual([expect.objectContaining({ at: 0, duration: 4680, source_offset: 120 })]);
  });

  it("places a take on the source the song's addition plays, counted from where it starts", () => {
    write('time/a.yaml', 'source: s7\nrange: [14700000]\nat: start\ntempo: 120\n'); // source frame 1000
    return landTake(root, transaction('take-20260907-100000', 48000)).then(() => {
      const part = readFileSync(join(pkg, 'tracks/bass/parts/take-20260907-100000.yaml'), 'utf8');
      // source frame 1000 plus the 47880 the take was heard at
      expect(part).toMatch(/^source: s7\ncomp: take-20260907-100000\nat: 718536000\n/);
      expect(bass()).toEqual([expect.objectContaining({ at: 47880, duration: 4800 })]);
    });
  });

  it("refuses to arm the output, whose parts the app doesn't play, before capturing anything", () => {
    expect(() => recordNodeFor(loadProject(root), '//songs/creek/track:master')).toThrow("the output, master, doesn't record in a song package");
  });

  it('arms a MIDI track into its record entry, or into one named for the track when it holds none', () => {
    write('tracks/bass/track.yaml', 'name: bass\ninstrument: pad\n');
    writeFileSync(join(root, 'shared/instruments/pad.scd'), '// a voice\n');
    expect(recordNodeFor(loadProject(root), '//songs/creek/track:bass')).toMatchObject({ trackName: 'bass', node: 'bass', instrument: 'pad' });
    write('tracks/bass/parts/bass-v2.yaml', 'at: 0\nentry:\n  id: v2\n  record: null\n');
    expect(recordNodeFor(loadProject(root), '//songs/creek/track:bass')).toMatchObject({ node: 'bass-v2' });
    write('tracks/bass/parts/bass-v3.yaml', 'at: 0\nentry:\n  id: v3\n  record: null\n');
    expect(() => recordNodeFor(loadProject(root), '//songs/creek/track:bass')).toThrow('bass carries 2 record entries');
  });

  it('lands a take again where an earlier landing stopped before writing its part', async () => {
    const take = transaction('take-20260907-100000', 48000);
    mkdirSync(join(pkg, 'audio/take-20260907-100000'), { recursive: true });
    writeFileSync(join(pkg, 'audio/take-20260907-100000/take-20260907-100000.wav'), 'half a file');
    await landTake(root, take);
    expect(bass().map((e) => e.audio)).toEqual(['take-20260907-100000']);
    expect((await check(root)).ok).toBe(true);
  });

  it("refuses a take id that another track's take already holds, leaving that audio as it was", async () => {
    write('tracks/keys/track.yaml', 'name: keys\n');
    write('tracks/master/inputs/keys.yaml', 'position: 2\nnumber: 2\n');
    await landTake(root, transaction('take-20260907-100000', 48000));
    const before = readFileSync(join(pkg, 'audio/take-20260907-100000/take-20260907-100000.wav'));
    const again = { ...transaction('take-20260907-100000', 0, 100), track: '//songs/creek/track:keys' };
    writeFileSync(join(root, '.field/recording/take-20260907-100000/manifest.json'), JSON.stringify(again));
    await expect(landTake(root, again)).rejects.toThrow('"take-20260907-100000" is already a name in creek');
    expect(readFileSync(join(pkg, 'audio/take-20260907-100000/take-20260907-100000.wav'))).toEqual(before);
  });

  it('refuses a take id whose part the app moved to another track, leaving that take as it was', async () => {
    write('tracks/guitar/track.yaml', 'name: guitar\n');
    write('tracks/master/inputs/guitar.yaml', 'position: 2\nnumber: 2\n');
    await landTake(root, transaction('take-20260907-100000', 48000));
    const part = join(pkg, 'tracks/bass/parts/take-20260907-100000.yaml');
    const moved = readFileSync(part, 'utf8') + 'relocated: { generation: 1, device: test }\n';
    rmSync(part);
    write('tracks/guitar/parts/take-20260907-100000.yaml', moved);
    const before = readFileSync(join(pkg, 'audio/take-20260907-100000/take-20260907-100000.wav'));
    await expect(landTake(root, transaction('take-20260907-100000', 0, 2400))).rejects.toThrow('is already a name in creek');
    expect(readFileSync(join(pkg, 'audio/take-20260907-100000/take-20260907-100000.wav'))).toEqual(before);
  });

  it("refuses a take id whose comp another part places, and lands past a comp it can't read", async () => {
    await landTake(root, transaction('take-20260907-100000', 48000));
    const part = join(pkg, 'tracks/bass/parts/take-20260907-100000.yaml');
    write('tracks/bass/parts/copy.yaml', readFileSync(part, 'utf8'));
    rmSync(part);
    await expect(landTake(root, transaction('take-20260907-100000', 0, 2400))).rejects.toThrow('is already a name in creek');

    write('comps/odd.yaml', 'inputs: not a list\nparts: { also: wrong }\n');
    await landTake(root, transaction('take-20260907-100100', 48000));
    expect(existsSync(join(pkg, 'tracks/bass/parts/take-20260907-100100.yaml'))).toBe(true);
  });

  it("refuses a take id an erased take's retained audio still holds, and lands again only the same capture", async () => {
    await landTake(root, transaction('take-20260907-100000', 48000));
    const audioFile = join(pkg, 'audio/take-20260907-100000/take-20260907-100000.wav');
    const before = readFileSync(audioFile);
    // The take's only part is erased; its audio, record, and comp stay.
    rmSync(join(pkg, 'tracks/bass/parts/take-20260907-100000.yaml'));
    write('part-deletions/20260907-110000-test.yaml', 'type: deletion\npart: take-20260907-100000\nrelocated: { generation: 1, device: test }\n');
    const other = { ...transaction('take-20260907-100000', 0, 2400), started_wall: '2026-09-07T10:00:00.500-04:00' };
    writeFileSync(join(root, '.field/recording/take-20260907-100000/manifest.json'), JSON.stringify(other));
    await expect(landTake(root, other)).rejects.toThrow('is already a name in creek');
    expect(readFileSync(audioFile)).toEqual(before);

    // The same capture, landing again after it stopped before its part,
    // lands.
    rmSync(join(pkg, 'part-deletions'), { recursive: true });
    const same = transaction('take-20260907-100000', 48000);
    await landTake(root, same);
    expect(existsSync(join(pkg, 'tracks/bass/parts/take-20260907-100000.yaml'))).toBe(true);
  });
});
