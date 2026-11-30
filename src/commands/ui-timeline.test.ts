import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import { loadProject } from '../model/project.js';
import { createSong, createTrack, scaffoldSong } from './create.js';
import { importAsset } from './import.js';
import { init } from './init.js';
import { projectTimeline } from './ui-timeline.js';
import { writeCompactSong, type CompactTexts } from '../testing/compact-song.js';

// A lane's `entry` is what every socket op writes through, into the
// document's `inputs:` list. Receives draw no lane, so the lane list is
// shorter than `inputs:` whenever one is present, and the index has to be
// the entry's place in the document, not its place among the lanes.

describe('timeline lanes', () => {
  let root: string;

  const importAudio = async () => {
    for (const name of ['riff', 'pad']) {
      const src = join(root, `${name}.wav`);
      writeWavFloat32(src, 48000, [new Float32Array(4800)]);
      await importAsset(root, 'creek', src, name);
    }
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'field-ui-timeline-'));
    init({ dir: root, name: 'album' });
    createSong(root, 'creek');
    await importAudio();
  });

  // creek as a song directory, for what only a track file has: a receive
  // in its inputs:, and a record entry with no takes yet. A package keeps
  // a receive in a file of its own, outside the lanes' order, and holds a
  // record entry only by its takes.
  const directoryCreek = async () => {
    rmSync(join(root, 'songs/creek.field'), { recursive: true });
    scaffoldSong(root, 'creek');
    await importAudio();
  };

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const song = (tracks: NonNullable<CompactTexts['tracks']>) => writeCompactSong(root, 'creek', { tracks });

  function lanesOf(song = 'creek') {
    const project = loadProject(root);
    const loaded = project.songs.find((s) => s.name === song)!;
    return projectTimeline(root, loaded, 48000, 96000, 8).lanes;
  }

  it('names a placement by its index in inputs:, past a receive ahead of it', async () => {
    await directoryCreek();
    writeFileSync(
      join(root, 'songs/creek/tracks/master.yaml'),
      ['name: master', 'inputs:', '  - receive: verb', '  - audio: riff', '  - audio: pad', ''].join('\n'),
    );
    expect(lanesOf().map((l) => [l.name, l.entry])).toEqual([
      ['riff', 1],
      ['pad', 2],
    ]);
  });

  it("does the same for a placed track's children", async () => {
    await directoryCreek();
    createTrack(root, 'creek', 'keys');
    writeFileSync(
      join(root, 'songs/creek/tracks/keys.yaml'),
      ['name: keys', 'inputs:', '  - receive: verb', '  - audio: pad', ''].join('\n'),
    );
    writeFileSync(join(root, 'songs/creek/tracks/master.yaml'), ['name: master', 'inputs:', '  - track: keys', ''].join('\n'));
    const [keys] = lanesOf();
    expect(keys?.children?.map((l) => [l.name, l.entry])).toEqual([['pad', 1]]);
  });

  it('names a record entry by its generator name, not by its position', async () => {
    await directoryCreek();
    createTrack(root, 'creek', 'vocal');
    writeFileSync(
      join(root, 'songs/creek/tracks/vocal.yaml'),
      ['name: vocal', 'inputs:', '  - id: lead', '    record:', '  - id: dub', '    record:', ''].join('\n'),
    );
    createTrack(root, 'creek', 'harmony');
    writeFileSync(join(root, 'songs/creek/tracks/harmony.yaml'), ['name: harmony', 'inputs:', '  - record:', ''].join('\n'));
    writeFileSync(
      join(root, 'songs/creek/tracks/master.yaml'),
      ['name: master', 'inputs:', '  - track: vocal', '  - track: harmony', ''].join('\n'),
    );
    const [vocal, harmony] = lanesOf();
    expect(vocal?.children?.map((l) => l.name)).toEqual(['vocal-lead', 'vocal-dub']);
    expect(harmony?.children?.map((l) => l.name)).toEqual(['harmony']);
  });

  it("carries each placed track's own rate, which its EQ designs at", () => {
    // An audio lane has no rate of its own. A package places audio only
    // on a track, so the audio lane is plain's child.
    song({
      hi: ['rate: 96000', 'inputs: []'],
      plain: ['inputs:', '  - audio: riff'],
      master: ['inputs:', '  - track: hi', '  - track: plain'],
    });
    const lanes = lanesOf();
    expect(lanes.map((l) => [l.name, l.trackRate])).toEqual([
      ['hi', 96000],
      ['plain', 48000],
    ]);
    expect(lanes[1]!.children?.map((l) => [l.name, l.trackRate])).toEqual([['riff', null]]);
  });

  it('names supercollider entries by their generator name too', () => {
    writeFileSync(join(root, 'shared/instruments/pad.scd'), '{ SinOsc.ar(220) }');
    const sc = (id: string, at: string) => [`  - id: ${id}`, `    at: ${at}`, '    supercollider:', '      source: pad.scd', '      seed: 1', '      duration: 1'];
    song({ synth: ['inputs:', ...sc('high', '[1]'), ...sc('low', '[2]')] });
    const [synth] = lanesOf();
    expect(synth?.children?.map((l) => l.name)).toEqual(['synth-high', 'synth-low']);
  });

  it('draws an open window as long as its source plays, not to the song end', () => {
    // riff is 4800 frames; the song here is 96000 samples long. An open
    // window plays the source from its read offset to its end.
    song({ a: ['inputs:', '  - audio: riff'], b: ['inputs:', '  - audio: pad', '    source_offset: 1200'] });
    expect(lanesOf().map((l) => l.children?.map((c) => [c.name, c.duration]))).toEqual([[['riff', 4800]], [['pad', 3600]]]);
  });

  it("draws a placed track's children where they sound, past its slip and source offset", () => {
    // keys plays its render from source_offset - slip = 4800 - 1200 =
    // 3600 at the window start (sample 0), so its child at local 0
    // sounds at -3600 on the song's timeline.
    song({
      keys: ['inputs:', '  - audio: pad'],
      master: ['inputs:', '  - track: keys', '    source_offset: 4800', '    slip: 1200'],
    });
    const [keys] = lanesOf();
    expect(keys?.start).toBe(0);
    expect(keys?.children?.map((l) => l.start)).toEqual([-3600]);
  });
});
