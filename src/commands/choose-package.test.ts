import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import type { Take } from '../audiod/protocol.js';
import { sha256FileSync } from '../hash.js';
import { loadProject } from '../model/project.js';
import { writeCompactSong } from '../testing/compact-song.js';
import { check } from './check.js';
import { createSong } from './create.js';
import { init } from './init.js';
import { chooseTake, landTake } from './land.js';

// `field choose <song>/<node> --take <take>` in a song package
// (song-packages.md §9.16). An audio track's takes are the app's, kept in
// a comp whose pick plays one, so choosing moves the pick; a MIDI record
// entry keeps its takes file, which chooses as it does in the old layout.

let root: string;
let pkg: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-choose-package-'));
  init({ dir: root, name: 'choosing' });
  createSong(root, 'creek');
  pkg = join(root, 'songs/creek.field');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const first = 'take-20260907-100000';
const second = 'take-20260907-100500';

const inputsOf = (track: string) => loadProject(root).songs[0]!.tracks.find((t) => t.data.name === track)!.data.inputs;

describe('choosing an audio take in a song package', () => {
  // The vox track's record entry held two takes of 24000 samples each,
  // the second chosen, which the package writer keeps as the app's takes
  // in one comp with a pick for the chosen one.
  beforeEach(() => {
    const rows: string[] = [];
    const assets: string[] = [];
    for (const [i, take] of [first, second].entries()) {
      const file = `audio/vox/${take}.wav`;
      mkdirSync(join(pkg, 'audio/vox'), { recursive: true });
      writeWavFloat32(join(pkg, file), 48000, [new Float32Array(24000).fill(0.1 * (i + 1))]);
      assets.push(
        `  - name: ${take}`,
        `    file: ${file}`,
        `    sha256: ${sha256FileSync(join(pkg, file))}`,
        `    bytes: ${statSync(join(pkg, file)).size}`,
        '    sample_rate: 48000',
        '    bit_depth: 32',
        '    channels: 1',
        '    frames: 24000',
      );
      rows.push(
        `  - asset: ${take}`,
        '    started_at_samples: 0',
        '    latency: 0',
        '    device: Interface',
        '    input: 1',
        `    recorded_at: 2026-09-07T10:0${i * 5}:00.000-04:00`,
      );
    }
    writeCompactSong(root, 'creek', {
      tracks: { vox: ['inputs:', '  - record:', '    anchor: absolute', '    at: 9600'] },
      assets: ['assets:', ...assets],
      files: { 'audio/vox/takes.yaml': ['record: vox', `chosen: ${second}`, 'takes:', ...rows] },
    });
    // The writer holds these takes as the app's and drops the takes file,
    // which writeCompactSong copies in as one of the song's files.
    rmSync(join(pkg, 'audio/vox/takes.yaml'));
  });

  it('moves the pick to the chosen take, keeping the comp and both its takes', async () => {
    const before = readFileSync(join(pkg, 'comps/vox-1.yaml'), 'utf8');
    expect(before).toContain(`picks:\n  - from: 0\n    to: ${24000 * 14700}\n    audio: ${second}\n`);
    expect(inputsOf('vox').map((e) => [e.audio, e.at])).toEqual([[second, 9600]]);

    expect(await chooseTake(root, 'creek', 'vox', first)).toEqual({ previous: second, files: ['comps/vox-1.yaml'] });
    const comp = readFileSync(join(pkg, 'comps/vox-1.yaml'), 'utf8');
    expect(comp).toBe(before.replace(`    audio: ${second}\n`, `    audio: ${first}\n`));
    expect(comp).toContain(`  - audio: ${second}\n`); // still one of the comp's takes
    expect(inputsOf('vox').map((e) => [e.audio, e.at])).toEqual([[first, 9600]]);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);

    // Choosing it again changes nothing but says so.
    expect(await chooseTake(root, 'creek', 'vox', first)).toEqual({ previous: first, files: ['comps/vox-1.yaml'] });
  });

  it('plays a converted take chosen over a take recorded on top of it since, and the recorded one chosen back', async () => {
    // A new take recorded over the same stretch of vox lands as a part of
    // its own, raised over the converted comp's.
    const landed = 'take-20260908-090000';
    const dir = join(root, '.field/recording', landed);
    mkdirSync(dir, { recursive: true });
    writeWavFloat32(join(dir, 'take.wav'), 48000, [new Float32Array(24000).fill(0.3)]);
    const take: Take = {
      id: landed,
      file: `.field/recording/${landed}/take.wav`,
      track: '//songs/creek/track:vox',
      device: 'Interface',
      input: 1,
      sample_rate: 48000,
      timeline_rate: 48000,
      channels: 1,
      bit_depth: 32,
      format: 'float',
      input_latency: 0,
      output_latency: 0,
      started_wall: '2026-09-08T09:00:00.000-04:00',
      started_at_samples: 9600,
      daemon: '0.12.0',
      complete: true,
      frames: 24000,
      dropped: 0,
      song: 'creek',
    };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(take));
    await landTake(root, take);
    const played = () => inputsOf('vox').map((e) => [e.audio, e.at, e.duration]);
    expect(played()).toEqual([[landed, 9600, 24000]]);

    expect(await chooseTake(root, 'creek', 'vox', first)).toMatchObject({ previous: landed });
    expect(played()).toEqual([[first, 9600, 24000]]);
    expect(readFileSync(join(pkg, 'comps/vox-1.yaml'), 'utf8')).toContain(`  - audio: ${second}\n`);

    expect(await chooseTake(root, 'creek', 'vox', landed)).toMatchObject({ previous: first });
    expect(played()).toEqual([[landed, 9600, 24000]]);

    expect(await chooseTake(root, 'creek', 'vox', second)).toMatchObject({ previous: landed });
    expect(played()).toEqual([[second, 9600, 24000]]);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });

  it('refuses a take the track never recorded', async () => {
    await expect(chooseTake(root, 'creek', 'vox', 'take-20260907-999999')).rejects.toThrow(
      `no take "take-20260907-999999" on vox — the takes are: ${first}, ${second}`,
    );
  });
});

// A take landed by `field record` onto vox, `value` its every sample.
async function landOnVox(id: string, value: number, recorded: string): Promise<void> {
  const dir = join(root, '.field/recording', id);
  mkdirSync(dir, { recursive: true });
  writeWavFloat32(join(dir, 'take.wav'), 48000, [new Float32Array(24000).fill(value)]);
  const take: Take = {
    id,
    file: `.field/recording/${id}/take.wav`,
    track: '//songs/creek/track:vox',
    device: 'Interface',
    input: 1,
    sample_rate: 48000,
    timeline_rate: 48000,
    channels: 1,
    bit_depth: 32,
    format: 'float',
    input_latency: 0,
    output_latency: 0,
    started_wall: recorded,
    started_at_samples: 9600,
    daemon: '0.12.0',
    complete: true,
    frames: 24000,
    dropped: 0,
    song: 'creek',
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(take));
  await landTake(root, take);
}

describe('choosing an audio take on a track that kept a record entry with no takes', () => {
  it("chooses among the takes landed since, in the comps that hold them", async () => {
    // The track's record entry had no takes when the song was written, so
    // it stays a part holding the entry, and takes land beside it as the
    // app's.
    writeCompactSong(root, 'creek', { tracks: { vox: ['inputs:', '  - record:'] } });
    await landOnVox(first, 0.1, '2026-09-07T10:00:00.000-04:00');
    await landOnVox(second, 0.2, '2026-09-07T10:05:00.000-04:00');
    const played = () => inputsOf('vox').flatMap((e) => (e.audio !== undefined ? [e.audio] : []));
    expect(played()).toEqual([second]);

    expect(await chooseTake(root, 'creek', 'vox', first)).toMatchObject({ previous: second });
    expect(played()).toEqual([first]);
    expect(inputsOf('vox').some((e) => e.record !== undefined)).toBe(true);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });
});

describe('choosing a MIDI take in a song package', () => {
  it("sets chosen in its record entry's takes file", async () => {
    writeFileSync(join(root, 'shared/instruments/pad.scd'), '// a voice\n');
    const notes = 'length: 1920\nnotes: []\ncontrols: []\nbends: []\n';
    const assets: string[] = [];
    const rows: string[] = [];
    const files: Record<string, string | string[]> = {};
    for (const take of [first, second]) {
      const file = `audio/keys/${take}.notes.yaml`;
      files[file] = notes;
      mkdirSync(join(pkg, 'audio/keys'), { recursive: true });
      writeFileSync(join(pkg, file), notes);
      assets.push(`  - name: ${take}`, `    file: ${file}`, `    sha256: ${sha256FileSync(join(pkg, file))}`, `    bytes: ${Buffer.byteLength(notes)}`);
      rows.push(
        `  - asset: ${take}`,
        '    started_at_samples: 0',
        '    started_at_ticks: 0',
        '    latency: 0',
        '    sources: [Field Keys]',
        '    recorded_at: 2026-10-10T10:00:00.000-04:00',
      );
    }
    files['audio/keys/takes.yaml'] = ['record: keys', `chosen: ${second}`, 'takes:', ...rows];
    writeCompactSong(root, 'creek', { tracks: { keys: ['instrument: pad', 'inputs:', '  - record:'] }, assets: ['assets:', ...assets], files });

    expect(await chooseTake(root, 'creek', 'keys', first)).toEqual({ previous: second, files: ['audio/keys/takes.yaml'] });
    const takes = readFileSync(join(pkg, 'audio/keys/takes.yaml'), 'utf8');
    expect(takes).toContain(`chosen: ${first}\n`);
    expect(takes.split('  - asset: ')).toHaveLength(3); // both rows still there
    expect(loadProject(root).songs[0]!.recordTakes.get('keys')?.data.chosen).toBe(first);
    await expect(chooseTake(root, 'creek', 'keys', 'take-20260907-999999')).rejects.toThrow(
      'no take "take-20260907-999999" in audio/keys/',
    );
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });
});
