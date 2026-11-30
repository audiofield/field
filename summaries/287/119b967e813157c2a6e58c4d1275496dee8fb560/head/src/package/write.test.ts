import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, parseDocument } from 'yaml';
import { bounceRenders, type Touched } from './renders.js';
import { packageFiles, yamlText } from './write.js';
import { daemonBinary } from '../audiod/client.js';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { buildLabels, explainLabel } from '../commands/build.js';
import { check } from '../commands/check.js';
import { createSong } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { withTakes } from '../graph/graph.js';
import { loadProject } from '../model/project.js';
import { compactSong, writeCompactSong, type CompactTexts } from '../testing/compact-song.js';
import { TempoMap } from '../time/tempo.js';
import type { Track } from '../schema/index.js';
import { stableSongId } from './write.js';

// The daemon a rendered test builds through, where one is built.
const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

// The package writer, packageFiles, which the tests' compact songs are
// written through (src/testing/compact-song.ts): a song described in the
// compact one-file-per-track YAML, written as a song package, reads back
// as the same song.

let root: string;
// The song each test describes, which writeSong writes as
// songs/creek.field/.
let texts: CompactTexts;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-write-'));
  init({ dir: root, name: 'album' });
  createSong(root, 'creek'); // 120 bpm 4/4 at 48 kHz: a bar is 96000 samples
  texts = { tracks: {}, files: {} };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function source(name: string, frames: number, value: (i: number) => number): Promise<void> {
  const path = join(root, '..', `field-write-${name}-${Date.now()}.wav`);
  writeWavFloat32(path, 48000, [Float32Array.from({ length: frames }, (_, i) => value(i))]);
  try {
    await importAsset(root, 'creek', path, name);
  } finally {
    rmSync(path, { force: true });
  }
}

// A track of the song, in the compact YAML.
function trackFile(name: string, lines: string[]): void {
  texts.tracks![name] = lines;
}

// A track with nothing in it yet, unless the song already has it.
function track(name: string): void {
  texts.tracks![name] ??= ['inputs: []'];
}

const writeSong = (): string => writeCompactSong(root, 'creek', texts);

// The song as the texts describe it, loaded in memory, before it's
// written.
const described = () => compactSong(root, 'creek', texts);
const describedTracks = (): Map<string, Track> => new Map(described().song.tracks.map((t) => [t.data.name, t.data]));
const describedErrors = () => described().project.diagnostics.filter((d) => d.severity !== 'warning');

const tracks = (): Map<string, Track> =>
  new Map(loadProject(root).songs.find((s) => s.name === 'creek')!.tracks.map((t) => [t.data.name, t.data]));

// A song of three tracks, with inserts, lanes, offsets, and a marker.
async function mixedSong(): Promise<void> {
  await source('riff', 200000, (i) => Math.sin(i / 20) * 0.5);
  await source('hit', 30000, (i) => (i % 400) / 800);
  trackFile('keys', [
    'inserts:',
    '  - effect: eq',
    '    bands:',
    '      - type: lowshelf',
    '        frequency: 120',
    '        gain_db: 3',
    '      - type: bell',
    '        frequency: 900',
    '        gain_db: -2',
    '        bandwidth: 1.5',
    '  - effect: eq',
    '    normalize: false',
    '    bands:',
    '      - type: highpass',
    '        frequency: 60',
    '  - effect: freeverb',
    '    mix: 0.2',
    'inputs:',
    '  - audio: riff',
    '    at: [2]',
    '    duration: [1]',
    '    source_offset: 1000',
    '    slip: 200',
    '    gain_db: -3',
    '    fade_in: 480',
  ]);
  trackFile('kick', ['inputs:', '  - audio: hit', '    anchor: absolute', '    at: 4800', '    mute: false']);
  trackFile('drums', [
    'inserts:',
    '  - effect: plate',
    '    mix: 0.1',
    'inputs:',
    '  - track: kick',
    '    gain_db: -1.5',
  ]);
  trackFile('master', [
    'inserts:',
    '  - effect: limit',
    '    ceiling_db: -0.5',
    'inputs:',
    '  - track: keys',
    '    pan: -0.3',
    '    pan_law: equal_power',
    '  - track: drums',
    '    gain_db: -2',
    '    mute: false',
    '  - track: kick',
    '    at: [3]',
    '    duration: [1]',
    '    mute: true',
  ]);
  texts.markers = 'markers:\n  - at: 96000\n    name: Verse\n';
  expect(described().project.diagnostics).toEqual([]);
}

describe('the package writer', () => {
  it('writes a package that reads back as the same tracks, lanes, and inserts', async () => {
    await mixedSong();
    const before = describedTracks();
    writeSong();
    const after = tracks();

    for (const name of ['master', 'keys', 'drums', 'kick']) {
      expect(after.get(name)!.inserts, name).toEqual(before.get(name)!.inserts);
      expect(after.get(name)!.inputs.filter((e) => e.track !== undefined), name).toEqual(
        before.get(name)!.inputs.filter((e) => e.track !== undefined),
      );
    }
    const song = loadProject(root).songs[0]!;
    expect(song.package?.version).toBe(17);
    expect(song.markers?.data.markers).toEqual([{ at: 96000, name: 'Verse' }]);
    expect(readFileSync(join(root, 'songs/creek.field/song.yaml'), 'utf8')).toContain(`id: ${stableSongId('creek')}`);
    expect((await check(root)).ok).toBe(true);
  });

  it('places each file where it played, its offsets, slip, level, and fades with it', async () => {
    await mixedSong();
    writeSong();
    const [riff] = tracks().get('keys')!.inputs;
    // Bar 2 at 120 bpm is sample 96000; a bar plays 96000 samples, the
    // file from 1000 less the slip.
    expect(riff).toMatchObject({ audio: 'riff', anchor: 'absolute', at: 96000, duration: 96000, source_offset: 800, gain_db: -3, fade_in: 480 });
  });

  it('keeps audio that nothing places in the ledger', async () => {
    await source('riff', 1000, () => 0.25);
    writeSong();
    const song = loadProject(root).songs[0]!;
    expect(song.assets?.data.assets.map((a) => [a.name, a.file])).toEqual([['riff', 'audio/riff/riff.wav']]);
    expect((await check(root)).ok).toBe(true);
  });

  it('anchors a placement in bars to its bar, and one in samples to its time', async () => {
    await mixedSong();
    writeSong();
    const keys = readFileSync(join(root, 'songs/creek.field/tracks/keys/parts/keys-1.yaml'), 'utf8');
    expect(keys).toMatch(/^source: s1\ncomp: keys-1\nanchor: bar\nbar: \[2\]\nat: /);
    const kick = readFileSync(join(root, 'songs/creek.field/tracks/kick/parts/kick-1.yaml'), 'utf8');
    expect(kick).not.toContain('anchor');
  });

  it("refuses what a package can't hold yet, naming it", async () => {
    await source('riff', 1000, () => 0.25);
    trackFile('keys', ['inputs:', '  - audio: riff', '  - audio: riff', '    at: [1, 1, 10]']);
    trackFile('master', ['inputs:', '  - track: keys']);
    expect(() => writeSong()).toThrow(
      'songs/creek.field/tracks/keys.yaml: input 2: overlaps input 1, and a package plays one placement where two meet',
    );
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    trackFile('keys', ['inputs:', '  - receive: verb']);
    expect(() => writeSong()).toThrow('songs/creek.field/tracks/keys.yaml: input 1: receives "verb", which no track sends on');
  });

  it('refuses audio placed on the output, which a package places only tracks on', async () => {
    await source('riff', 1000, () => 0.25);
    trackFile('master', ['inputs:', '  - audio: riff']);
    expect(() => writeSong()).toThrow('plays audio on the output, where a package places only tracks');
  });

  it('refuses a stretched entry, whose speed a package holds only in its time', async () => {
    await source('riff', 1000, () => 0.25);
    trackFile('keys', ['inputs:', '  - audio: riff', '    stretch: { speed: 3/2 }', '    anchor: absolute']);
    trackFile('master', ['inputs:', '  - track: keys']);
    expect(() => writeSong()).toThrow(
      "songs/creek.field/tracks/keys.yaml: input 1: plays its audio stretched, which a package's part can't hold",
    );
  });

  it("keeps a file's length at another rate, and places bars at the track's rate", async () => {
    const path = join(root, '..', `field-write-slow-${Date.now()}.wav`);
    writeWavFloat32(path, 44100, [new Float32Array(44100).fill(0.25)]);
    try {
      await importAsset(root, 'creek', path, 'slow', { allowMismatch: true });
    } finally {
      rmSync(path, { force: true });
    }
    track('hi');
    trackFile('keys', ['inputs:', '  - audio: slow']);
    trackFile('hi', ['rate: 96000', 'inputs:', '  - audio: slow', '    at: [2]', '    duration: [1]']);
    trackFile('master', ['inputs:', '  - track: keys', '  - track: hi']);
    expect(describedErrors()).toEqual([]);
    writeSong();
    // One second of a 44.1 kHz file is 48000 samples of a 48 kHz track,
    // and bar 2 of a 96 kHz track is sample 192000, a bar long.
    expect(tracks().get('keys')!.inputs[0]).toMatchObject({ at: 0, duration: 48000 });
    expect(tracks().get('hi')!.inputs[0]).toMatchObject({ at: 192000, duration: 192000 });
  });

  it("writes a render or a generation as a part holding its entry and no comp, and reads it back as the entry", async () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    track('pad');
    trackFile('tone', [
      'inputs:',
      '  - supercollider:',
      '      source: tone.scd',
      '      seed: 1',
      '      duration: 1',
      '    at: [2]',
      '    duration: [1]',
      '    gain_db: -6',
    ]);
    trackFile('pad', ['inputs:', '  - generative:', '      prompt: warm pad', '      duration_seconds: 4']);
    trackFile('master', ['inputs:', '  - track: tone', '  - track: pad']);
    expect(describedErrors()).toEqual([]);
    const before = describedTracks();

    writeSong();
    // Bar 2 at 120 in 4/4 is 2 s in, and the window is a bar long; the
    // part is anchored to its bar, and the entry stays as the track file
    // wrote it.
    expect(readFileSync(join(root, 'songs/creek.field/tracks/tone/parts/tone.yaml'), 'utf8')).toBe(
      [
        'anchor: bar',
        'bar: [2]',
        `at: ${2 * 705600000}`,
        `duration: ${2 * 705600000}`,
        'gain_db: -6',
        'entry:',
        '  supercollider:',
        '    source: tone.scd',
        '    seed: 1',
        '    duration: 1',
        '  at:',
        '    - 2',
        '  duration:',
        '    - 1',
        '  gain_db: -6',
        '',
      ].join('\n')
    );
    const after = tracks();
    for (const name of ['tone', 'pad']) expect(after.get(name)!.inputs, name).toEqual(before.get(name)!.inputs);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });

  it("records the key of each generated part's render, and carries that render in renders/", async () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    trackFile('tone', ['inputs:', '  - supercollider:', '      source: tone.scd', '      seed: 1', '      duration: 1']);
    trackFile('master', ['inputs:', '  - track: tone']);
    writeSong();
    const pkg = join(root, 'songs/creek.field');
    const part = join(pkg, 'tracks/tone/parts/tone.yaml');
    const wav = (name: string, value: number) => {
      const path = join(root, '..', `field-bounce-${name}-${Date.now()}.wav`);
      writeWavFloat32(path, 48000, [Float32Array.from({ length: 100 }, () => value)]);
      return path;
    };
    const outcome = (key: string, outputPath: string) => ({ label: '//songs/creek/gen:tone', cached: false, outputPath, key, sha256: 'unused' });
    const project = () => loadProject(root);
    // What each bounce says it touched, which field build --watch takes
    // for its own writes: the part a bounce rewrote also carries the time
    // it had before.
    // Each path relative to the package, with `/` on every platform.
    const touched = (paths: Touched[]) =>
      paths.map((t) => `${relative(pkg, t.path).split(sep).join('/')}${t.before === undefined ? '' : ' (rewritten)'}`);
    const tmp = (key: string) => `renders/${key}.wav.tmp-${process.pid}`;

    const first = wav('first', 0.25);
    expect(touched(bounceRenders(project(), [outcome('key-1', first)]))).toEqual([
      'renders',
      tmp('key-1'),
      'renders/key-1.wav',
      'tracks/tone/parts/tone.yaml (rewritten)',
    ]);
    expect(readFileSync(part, 'utf8').split('\n')[0]).toBe('render: key-1');
    expect(readFileSync(join(pkg, 'renders/key-1.wav'))).toEqual(readFileSync(first));

    // A changed render replaces the one before it, which no part names now.
    const second = wav('second', 0.5);
    expect(touched(bounceRenders(project(), [outcome('key-2', second)]))).toEqual([
      tmp('key-2'),
      'renders/key-2.wav',
      'tracks/tone/parts/tone.yaml (rewritten)',
      'renders/key-1.wav',
    ]);
    expect(readFileSync(part, 'utf8').split('\n')[0]).toBe('render: key-2');
    expect(readdirSync(join(pkg, 'renders'))).toEqual(['key-2.wav']);

    // A build that didn't reach the part leaves its key and its render, and
    // a render nothing names goes.
    writeFileSync(join(pkg, 'renders/stray.wav'), '');
    expect(touched(bounceRenders(project(), []))).toEqual(['renders/stray.wav']);
    expect(readFileSync(part, 'utf8').split('\n')[0]).toBe('render: key-2');
    expect(readdirSync(join(pkg, 'renders'))).toEqual(['key-2.wav']);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
    rmSync(first);
    rmSync(second);
  });

  it('refuses a generated entry on the output, where a package places only tracks', async () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    trackFile('master', ['inputs:', '  - supercollider:', '      source: tone.scd', '      seed: 1', '      duration: 1']);
    expect(() => writeSong()).toThrow(
      'songs/creek.field/tracks/master.yaml: input 1: plays a supercollider: render on the output, where a package places only tracks',
    );
  });

  it("gives a generated part an id of its own where an audio part's would take it", async () => {
    await source('riff', 4800, () => 0.25);
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    track('keys-1');
    trackFile('keys', ['inputs:', '  - audio: riff']);
    trackFile('keys-1', ['inputs:', '  - supercollider:', '      source: tone.scd', '      seed: 1', '      duration: 1']);
    trackFile('master', ['inputs:', '  - track: keys', '  - track: keys-1']);
    const before = describedTracks();
    writeSong();
    const after = tracks();
    // Each keeps its own: the audio reads back resolved, as audio does,
    // and the render as its entry.
    expect(after.get('keys')!.inputs.map((e) => e.audio)).toEqual(['riff']);
    expect(after.get('keys-1')!.inputs).toEqual(before.get('keys-1')!.inputs);
  });

  it('carries a notes entry and its written part through a package', async () => {
    writeFileSync(join(root, 'shared/instruments/pad.scd'), '(\nSynthDef(\\pad, { |freq = 440, gate = 1, out = 0| Out.ar(out, SinOsc.ar(freq) ! 2) });\n)\n');
    texts.files!['notes/riff.yaml'] = 'length: [1]\nnotes:\n  - {at: [1], length: [0, 1], note: C3}\ncontrols: []\nbends: []\n';
    trackFile('keys', ['instrument: pad', 'inputs:', '  - notes: riff', '    at: [2]']);
    trackFile('master', ['inputs:', '  - track: keys']);
    expect(describedErrors()).toEqual([]);
    const before = describedTracks();
    writeSong();
    expect(existsSync(join(root, 'songs/creek.field/notes/riff.yaml'))).toBe(true);
    expect(tracks().get('keys')!.inputs).toEqual(before.get('keys')!.inputs);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });

  it("keeps a generated part's render under any file name, and its place in step with a tempo change", async () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    trackFile('tone', ['inputs:', '  - supercollider:', '      source: tone.scd', '      seed: 1', '      duration: 1', '    at: [2]']);
    trackFile('master', ['inputs:', '  - track: tone']);
    writeSong();
    const pkg = join(root, 'songs/creek.field');
    const render = join(root, '..', `field-bounce-tone-${Date.now()}.wav`);
    writeWavFloat32(render, 48000, [Float32Array.from({ length: 100 }, () => 0.25)]);
    bounceRenders(loadProject(root), [{ label: '//songs/creek/gen:tone', cached: false, outputPath: render, key: 'key-1', sha256: 'unused' }]);
    rmSync(render);
    // Renamed, the part still names its render, which stays.
    renameSync(join(pkg, 'tracks/tone/parts/tone.yaml'), join(pkg, 'tracks/tone/parts/custom.yaml'));
    // At 60, bar 2 starts 4 s in.
    writeFileSync(join(pkg, 'time/a.yaml'), 'source: s1\nrange: [0]\nat: start\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n');
    bounceRenders(loadProject(root), []);
    expect(readdirSync(join(pkg, 'renders'))).toEqual(['key-1.wav']);
    // An editor's lock beside it, a link to a file that isn't there, is no
    // part, as the reader has it.
    symlinkSync('nowhere', join(pkg, 'tracks/tone/parts/.#custom.yaml'));
    bounceRenders(loadProject(root), []);
    const part = readFileSync(join(pkg, 'tracks/tone/parts/custom.yaml'), 'utf8');
    expect(part.split('\n').slice(0, 4)).toEqual(['render: key-1', 'anchor: bar', 'bar: [2]', `at: ${4 * 705600000}`]);
  });

  it("writes a part's commented list as a list that parses back the same, with its comments", () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    trackFile('tone', ['inputs:', '  - supercollider:', '      source: tone.scd', '      seed: 1', '      duration: 1', '    at: [1, 2]']);
    trackFile('master', ['inputs:', '  - track: tone']);
    writeSong();
    const part = join(root, 'songs/creek.field/tracks/tone/parts/tone.yaml');
    const written = readFileSync(part, 'utf8');
    expect(written).toContain('bar: [1, 2]\n');
    // A recipe that explains its bar a list item at a time, as bloom's do.
    writeFileSync(part, `# the tone, a beat into the song\n${written.replace('bar: [1, 2]\n', 'bar:\n  - 1 # first bar\n  - 2 # second beat\n')}`);
    const before = parseDocument(readFileSync(part, 'utf8')).toJS() as Record<string, unknown>;
    const render = join(root, '..', `field-bounce-tone-${Date.now()}.wav`);
    writeWavFloat32(render, 48000, [Float32Array.from({ length: 100 }, () => 0.25)]);
    bounceRenders(loadProject(root), [{ label: '//songs/creek/gen:tone', cached: false, outputPath: render, key: 'key-1', sha256: 'unused' }]);
    rmSync(render);
    const text = readFileSync(part, 'utf8');
    const after = parseDocument(text, { prettyErrors: false });
    expect(after.errors).toEqual([]);
    expect(after.toJS()).toEqual({ render: 'key-1', ...before });
    expect(text).toContain('# first bar');
    expect(text).toContain('# second beat');
  });

  it("keeps a generated part's comments when a build records its render and moves it with the tempo", async () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    trackFile('tone', ['inputs:', '  - supercollider:', '      source: tone.scd', '      seed: 1', '      duration: 1', '    at: [2]']);
    trackFile('master', ['inputs:', '  - track: tone']);
    writeSong();
    const pkg = join(root, 'songs/creek.field');
    const part = join(pkg, 'tracks/tone/parts/tone.yaml');
    const written = readFileSync(part, 'utf8');
    expect(written).toContain('bar: [2]\n');
    expect(written).toContain('seed: 1\n');
    writeFileSync(
      part,
      `# The tone, a bar in.\n#\n# Any seed would do.\n${written.replace('bar: [2]\n', 'bar: [2] # its bar\n').replace('seed: 1\n', 'seed: 1 # the first\n')}`,
    );
    const render = join(root, '..', `field-bounce-tone-${Date.now()}.wav`);
    writeWavFloat32(render, 48000, [Float32Array.from({ length: 100 }, () => 0.25)]);
    bounceRenders(loadProject(root), [{ label: '//songs/creek/gen:tone', cached: false, outputPath: render, key: 'key-1', sha256: 'unused' }]);
    rmSync(render);
    // At 60, bar 2 starts 4 s in, and a build that reaches nothing still
    // moves the part.
    writeFileSync(join(pkg, 'time/a.yaml'), 'source: s1\nrange: [0]\nat: start\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n');
    bounceRenders(loadProject(root), []);
    const text = readFileSync(part, 'utf8');
    expect(text.split('\n').slice(0, 7)).toEqual([
      '# The tone, a bar in.',
      '#',
      '# Any seed would do.',
      'render: key-1',
      'anchor: bar',
      'bar: [2] # its bar',
      `at: ${4 * 705600000}`,
    ]);
    expect(text).toContain('seed: 1 # the first\n');
  });

  it("bounces a chosen variant on field build, keyed by its hash", async () => {
    trackFile('pad', ['inputs:', '  - generative:', '      prompt: warm pad', '      duration_seconds: 1']);
    trackFile('master', ['inputs:', '  - track: pad']);
    const variant = join(root, '..', `field-write-pad-${Date.now()}.wav`);
    writeWavFloat32(variant, 48000, [Float32Array.from({ length: 4800 }, (_, i) => Math.sin(i / 10) * 0.25)]);
    const bytes = readFileSync(variant);
    rmSync(variant);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    mkdirSync(join(root, 'songs/creek.field/audio/pad'), { recursive: true });
    writeFileSync(join(root, 'songs/creek.field/audio/pad/1.wav'), bytes);
    texts.files!['audio/pad/variants.yaml'] =
      `gen: pad\nchosen: 1\nvariants:\n  - file: audio/pad/1.wav\n    model: test\n    seed: 1\n    sha256: ${sha256}\n    generated_at: 2026-11-29T00:00:00.000Z\n`;
    expect(describedErrors()).toEqual([]);
    writeSong();
    await buildLabels(root, ['//songs/creek/track:master']);
    const pkg = join(root, 'songs/creek.field');
    expect(readFileSync(join(pkg, `renders/${sha256}.wav`))).toEqual(readFileSync(join(pkg, 'audio/pad/1.wav')));
    expect(readFileSync(join(pkg, 'tracks/pad/parts/pad.yaml'), 'utf8').split('\n')[0]).toBe(`render: ${sha256}`);
  });

  it("writes tempo and meter changes as the app's segments, and reads them back as the same time and placements", async () => {
    await source('riff', 48000, (i) => Math.sin(i / 20) * 0.5);
    track('keys');
    texts.song = (
      [
        'name: creek',
        'time:',
        '  tempo:',
        '    - at: 0',
        '      bpm: 120',
        '    - at: 7680',
        '      bpm: 90',
        '  meter:',
        '    - at: 0',
        '      numerator: 4',
        '      denominator: 4',
        '    - at: 15360',
        '      numerator: 3',
        '      denominator: 4',
        '',
      ].join('\n')
    );
    trackFile('keys', ['inputs:', '  - audio: riff', '    at: [4, 2]', '  - audio: riff', '    at: [6]']);
    trackFile('master', ['inputs:', '  - track: keys']);
    expect(described().project.diagnostics).toEqual([]);
    const time = described().song.time;
    const at = (t: Map<string, Track>) => t.get('keys')!.inputs.map((e) => e.at);
    const before = describedTracks();

    writeSong();
    expect(readdirSync(join(root, 'songs/creek.field/time')).sort()).toEqual(['a-0002.yaml', 'a-0003.yaml', 'a.yaml']);
    const song = loadProject(root).songs[0]!;
    expect(song.time).toEqual(time);
    // Each placement reads back at the sample it played at.
    expect(at(tracks())).toEqual(
      before.get('keys')!.inputs.map((e) => Math.round(new TempoMap(time!.tempo, 48000).ticksToSamples(e.at))),
    );
    expect((await check(root)).diagnostics).toEqual([]);
  });

  it('names eleven sections so the app plays them in order', async () => {
    track('keys');
    // A tempo change at every bar from bar 2 to bar 11.
    const tempo = Array.from({ length: 11 }, (_, k) => [`    - at: ${k * 3840}`, `      bpm: ${k % 2 === 0 ? 120 : 100}`]).flat();
    texts.song = (
      ['name: creek', 'time:', '  tempo:', ...tempo, '  meter:', '    - at: 0', '      numerator: 4', '      denominator: 4', ''].join('\n')
    );
    trackFile('master', ['inputs:', '  - track: keys']);
    // A marker a beat into the last section, so the song reaches it: a
    // section nothing on its source reaches plays nothing in the app.
    // Five bars at 120 and five at 100 come before it.
    texts.markers = `markers:\n  - at: ${5 * 96000 + 5 * 115200 + 12000}\n`;
    expect(described().project.diagnostics).toEqual([]);
    const time = described().song.time;
    writeSong();
    // The app orders the ids as text, which puts them in time order.
    const ids = readdirSync(join(root, 'songs/creek.field/time')).map((n) => n.slice(0, -'.yaml'.length));
    expect([...ids].sort()).toEqual(['a', ...Array.from({ length: 10 }, (_, k) => `a-${String(k + 2).padStart(4, '0')}`)]);
    expect(loadProject(root).songs[0]!.time).toEqual(time);
  });

  it("plans a loop with every to dip where its file ends, and to crossfade where the file runs on", async () => {
    const clips = async () =>
      ((await explainLabel(root, '//songs/creek/track:keys')).parameters!['clips'] as { duration: number; fade_in: number; fade_out: number }[]).map(
        (c) => [c.duration, c.fade_in, c.fade_out],
      );
    const loop = (name: string) => {
      trackFile('keys', ['inputs:', `  - audio: ${name}`, '    anchor: absolute', '    duration: 24000', '    loop:', '      every: 12000']);
      writeSong();
    };
    await source('hit', 12000, () => 0.5);
    await source('long', 30000, () => 0.5);
    trackFile('master', ['inputs:', '  - track: keys']);
    // Nothing of the file is left past the first slot, so the seam dips,
    // each repetition fading over the app's 5 ms where its sound ends.
    loop('hit');
    expect(await clips()).toEqual([
      [12000, 0, 240],
      [12000, 240, 240],
    ]);
    // Here the first repetition reads on into the file for the crossfade,
    // and the last fades out at the loop's end.
    loop('long');
    expect(await clips()).toEqual([
      [12480, 0, 480],
      [12000, 480, 240],
    ]);
  });

  // A song whose keys track records into `entry` and holds a take of
  // 24000 samples for each row, beside its takes file in audio/keys/, as
  // `field record` lands them, with `chosen` chosen.
  async function recordedSong(entry: string[], rows: { asset: string; lines: string[] }[], chosen?: string): Promise<void> {
    for (const [n, { asset }] of rows.entries()) await source(asset, 24000, () => 0.25 * (n + 1));
    const pkg = join(root, 'songs/creek.field');
    const assets = loadProject(root).songs[0]!.assets!.data.assets.map((a) => ({ ...a, file: `audio/keys/${a.name}.wav` }));
    mkdirSync(join(pkg, 'audio/keys'), { recursive: true });
    for (const { asset } of rows) {
      renameSync(join(pkg, `audio/${asset}/${asset}.wav`), join(pkg, `audio/keys/${asset}.wav`));
      rmSync(join(pkg, `audio/${asset}`), { recursive: true });
    }
    texts.assets = yamlText({ assets });
    trackFile('keys', ['inputs:', '  - record:', ...entry.map((l) => `    ${l}`)]);
    texts.files!['audio/keys/takes.yaml'] = (
      [
        'record: keys',
        ...(chosen !== undefined ? [`chosen: ${chosen}`] : []),
        'takes:',
        ...rows.flatMap(({ asset, lines }) => [`  - asset: ${asset}`, ...lines.map((l) => `    ${l}`)]),
        '',
      ].join('\n')
    );
    trackFile('master', ['inputs:', '  - track: keys']);
  }

  const takeRow = (startedAt: number, latency: number, recorded: string, extra: string[] = []) => [
    `started_at_samples: ${startedAt}`,
    `latency: ${latency}`,
    'device: Interface',
    'input: 1',
    ...extra,
    `recorded_at: ${recorded}`,
  ];

  // Where field-cli plays the keys track's chosen take, and from which of
  // its samples, in the song as the texts describe it.
  const playedTake = () => {
    const { song } = described();
    const keys = song.tracks.find((t) => t.data.name === 'keys')!.data;
    return withTakes(keys, song, new TempoMap(song.time!.tempo, 48000), 48000, () => 48000).inputs.map((e) => {
      const read = e.source_offset - e.slip;
      return { audio: e.audio, at: e.at, duration: e.duration ?? 24000 - read, read };
    });
  };
  const readBack = () =>
    tracks()
      .get('keys')!
      .inputs.map((e) => ({ audio: e.audio, at: e.at, duration: e.duration, read: e.source_offset - e.slip }));

  it("writes a record entry's takes as the app's takes, one comp holding them, and a pick for the chosen take", async () => {
    await recordedSong(
      ['anchor: absolute', 'at: 9600', 'pan: 0.25'],
      [
        { asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') },
        { asset: 'take-20260907-100500', lines: takeRow(4800, 200, '2026-09-07T10:05:00.000-04:00') },
      ],
      'take-20260907-100500',
    );
    expect(describedErrors()).toEqual([]);

    writeSong();
    const pkg = join(root, 'songs/creek.field');
    expect(readFileSync(join(pkg, 'audio/take-20260907-100500/audio.yaml'), 'utf8')).toMatch(/^type: take\n/);
    const comp = readFileSync(join(pkg, 'comps/keys-1.yaml'), 'utf8');
    // Both takes, from where the chosen one starts, 4600 samples into the
    // window, and the chosen one picked over its 24000.
    expect(comp).toContain('audio: take-20260907-100000');
    expect(comp).toContain(`picks:\n  - from: 0\n    to: ${24000 * 14700}\n    audio: take-20260907-100500\n`);
    // It plays the chosen take where field-cli placed it, panned as it was.
    expect(tracks().get('keys')!.inputs.map((e) => [e.audio, e.at, e.pan])).toEqual([['take-20260907-100500', 9600 + 4600, 0.25]]);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });

  it('plays a chosen take that starts before its window from where it starts, whole', async () => {
    // Heard 200 samples before the entry's start, and played to its end.
    await recordedSong(
      ['anchor: absolute', 'at: 9600'],
      [{ asset: 'take-20260907-100000', lines: takeRow(0, 200, '2026-09-07T10:00:00.000-04:00') }],
      'take-20260907-100000',
    );
    const before = playedTake();
    expect(before).toEqual([{ audio: 'take-20260907-100000', at: 9400, duration: 24000, read: 0 }]);
    writeSong();
    expect(readBack()).toEqual(before);
  });

  it("plays a chosen take that starts inside its window for the window's length, from where it starts", async () => {
    await recordedSong(
      ['anchor: absolute', 'at: 9600', 'duration: 10000'],
      [{ asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') }],
      'take-20260907-100000',
    );
    const before = playedTake();
    expect(before).toEqual([{ audio: 'take-20260907-100000', at: 14200, duration: 10000, read: 0 }]);
    writeSong();
    expect(readBack()).toEqual(before);
  });

  it("reads a chosen take from the entry's source offset less its slip, and every take by the same edit", async () => {
    await recordedSong(
      ['anchor: absolute', 'at: 9600', 'source_offset: 1000', 'slip: 200'],
      [
        { asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') },
        { asset: 'take-20260907-100500', lines: takeRow(5800, 200, '2026-09-07T10:05:00.000-04:00') },
      ],
      'take-20260907-100000',
    );
    const before = playedTake();
    expect(before).toEqual([{ audio: 'take-20260907-100000', at: 14200, duration: 24000 - 800, read: 800 }]);
    writeSong();
    expect(readBack()).toEqual(before);
    // The other take was heard 1000 samples after the chosen one, so it
    // sits 1000 samples into the comp, read from the same 800.
    const comp = readFileSync(join(root, 'songs/creek.field/comps/keys-1.yaml'), 'utf8');
    expect(comp).toContain(`  - audio: take-20260907-100500\n    at: ${1000 * 14700}\n    source_offset: 800\n    duration: ${23200 * 14700}\n`);
  });

  it('plays an alternate take picked in the comp where field-cli plays it when it is chosen', async () => {
    const later = 'take-20260907-100500';
    await recordedSong(
      ['anchor: absolute', 'at: 9600', 'duration: 10000', 'source_offset: 1000', 'slip: 200'],
      [
        { asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') },
        { asset: later, lines: takeRow(5800, 200, '2026-09-07T10:05:00.000-04:00') },
      ],
      later,
    );
    // Chosen, the later take plays from 15200, read from 800.
    expect(playedTake()).toEqual([{ audio: later, at: 15200, duration: 10000, read: 800 }]);
    const takes = texts.files!['audio/keys/takes.yaml'] as string;
    texts.files!['audio/keys/takes.yaml'] = takes.replace(`chosen: ${later}`, 'chosen: take-20260907-100000');
    writeSong();
    // Picked in the package, it plays from the same place and sample, to
    // the end of the part the first take placed, 1000 samples earlier.
    // Before it starts, the pick falls back to the first take.
    const comp = join(root, 'songs/creek.field/comps/keys-1.yaml');
    writeFileSync(comp, readFileSync(comp, 'utf8').replace(/audio: take-20260907-100000\n$/, `audio: ${later}\n`));
    expect(readBack().filter((e) => e.audio === later)).toEqual([{ audio: later, at: 15200, duration: 9000, read: 800 }]);
  });

  it("anchors a take's part to its bar only where it starts on the entry's bar", async () => {
    await recordedSong(
      ['at: [2]'],
      [
        { asset: 'take-20260907-100000', lines: takeRow(200, 200, '2026-09-07T10:00:00.000-04:00') },
        { asset: 'take-20260907-100500', lines: takeRow(4800, 200, '2026-09-07T10:05:00.000-04:00') },
      ],
      'take-20260907-100000',
    );
    writeSong();
    const part = () => readFileSync(join(root, 'songs/creek.field/tracks/keys/parts/keys-1.yaml'), 'utf8');
    expect(part()).toMatch(/^source: s1\ncomp: keys-1\nanchor: bar\nbar: \[2\]\nat: /);
    expect(readBack()).toEqual([{ audio: 'take-20260907-100000', at: 96000, duration: 24000, read: 0 }]);
  });

  it("anchors a take heard off its entry's bar to its time, where field-cli plays it", async () => {
    await recordedSong(
      ['at: [2]'],
      [{ asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') }],
      'take-20260907-100000',
    );
    const before = playedTake();
    expect(before).toEqual([{ audio: 'take-20260907-100000', at: 96000 + 4600, duration: 24000, read: 0 }]);
    writeSong();
    expect(readFileSync(join(root, 'songs/creek.field/tracks/keys/parts/keys-1.yaml'), 'utf8')).not.toContain('anchor');
    expect(readBack()).toEqual(before);
  });

  it('keeps the silence a slip past the source offset puts before a chosen take', async () => {
    await recordedSong(
      ['anchor: absolute', 'at: 9600', 'slip: 300'],
      [{ asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') }],
      'take-20260907-100000',
    );
    const before = playedTake();
    expect(before).toEqual([{ audio: 'take-20260907-100000', at: 14200, duration: 24300, read: -300 }]);
    writeSong();
    // The same sound, read back with the silence before it left out.
    expect(readBack()).toEqual([{ audio: 'take-20260907-100000', at: 14500, duration: 24000, read: 0 }]);
  });

  it('refuses a chosen take silent where another take sounds, which the pick would play there instead', async () => {
    // The slip puts 300 samples of silence before the chosen take, and
    // the other take, heard 300 samples earlier, sounds through them.
    await recordedSong(
      ['anchor: absolute', 'at: 9600', 'slip: 300'],
      [
        { asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') },
        { asset: 'take-20260907-100500', lines: takeRow(4500, 200, '2026-09-07T10:05:00.000-04:00') },
      ],
      'take-20260907-100000',
    );
    expect(describedErrors()).toEqual([]);
    expect(() => writeSong()).toThrow(
      'songs/creek.field/tracks/keys.yaml: input 1: is silent in its chosen take where another take sounds, which a package\'s pick would play there',
    );
  });

  it("keeps how each take was monitored and where it started in bars in the take's record", async () => {
    await recordedSong(
      ['anchor: absolute', 'at: 9600'],
      [
        {
          asset: 'take-20260907-100000',
          lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00', [
            'musical_position: [1, 2]',
            'monitoring: apollo-direct',
            'console_preset: vocal-tracking',
          ]),
        },
      ],
      'take-20260907-100000',
    );
    writeSong();
    const record = parse(readFileSync(join(root, 'songs/creek.field/audio/take-20260907-100000/audio.yaml'), 'utf8'));
    expect(record).toMatchObject({ musical_position: [1, 2], monitoring: 'apollo-direct', console_preset: 'vocal-tracking' });
  });

  it("keeps a take's record whole when an audio: placement on an earlier track plays it", async () => {
    const take = 'take-20260907-100000';
    await recordedSong(
      ['anchor: absolute', 'at: 9600'],
      [{ asset: take, lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00', ['monitoring: apollo-direct']) }],
      take,
    );
    trackFile('aaa', ['inputs:', `  - audio: ${take}`, '    anchor: absolute']);
    trackFile('master', ['inputs:', '  - track: aaa', '  - track: keys']);
    expect(describedErrors()).toEqual([]);
    writeSong();
    const record = parse(readFileSync(join(root, `songs/creek.field/audio/${take}/audio.yaml`), 'utf8'));
    expect(record).toMatchObject({ type: 'take', track: 'keys', latency: 200, device: 'Interface', monitoring: 'apollo-direct' });
    expect(record.recorded_at).toBe('2026-09-07T10:00:00.000-04:00');
    expect(tracks().get('aaa')!.inputs.map((e) => [e.audio, e.at, e.duration])).toEqual([[take, 0, 24000]]);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });

  it('refuses takes with none chosen, which a pick has nothing to play', async () => {
    await recordedSong(
      ['anchor: absolute', 'at: 9600'],
      [{ asset: 'take-20260907-100000', lines: takeRow(4800, 200, '2026-09-07T10:00:00.000-04:00') }],
    );
    const { project, song } = described();
    expect(() => packageFiles(project, song)).toThrow(/has takes but none chosen/);
    expect(() => writeSong()).toThrow(/doesn't load/);
  });

  // A keys track whose instrument plays a chosen MIDI take of one bar in
  // ticks, recorded into `entry`, as `field record` lands one.
  function midiSong(entry: string[] = []): { take: string; notes: string; text: string; sha256: string } {
    writeFileSync(join(root, 'shared/instruments/pad.scd'), '(\nSynthDef(\\pad, { |freq = 440, gate = 1, out = 0| Out.ar(out, SinOsc.ar(freq) ! 2) });\n)\n');
    trackFile('keys', ['instrument: pad', 'inputs:', '  - record:', ...entry.map((l) => `    ${l}`)]);
    const take = 'take-20261010-100000';
    const notes = `audio/keys/${take}.notes.yaml`;
    const text = 'length: 3840\nnotes:\n  - {at: 0, length: 960, note: 60, velocity: 100}\ncontrols: []\nbends: []\n';
    mkdirSync(join(root, 'songs/creek.field/audio/keys'), { recursive: true });
    writeFileSync(join(root, 'songs/creek.field', notes), text);
    const sha256 = createHash('sha256').update(text).digest('hex');
    texts.assets = `assets:\n  - name: ${take}\n    file: ${notes}\n    sha256: ${sha256}\n    bytes: ${Buffer.byteLength(text)}\n`;
    texts.files!['audio/keys/takes.yaml'] = (
      `record: keys\nchosen: ${take}\ntakes:\n  - asset: ${take}\n    started_at_samples: 0\n    started_at_ticks: 0\n    latency: 0\n    sources: [keys]\n    recorded_at: 2026-10-10T10:00:00.000-04:00\n`
    );
    trackFile('master', ['inputs:', '  - track: keys']);
    return { take, notes, text, sha256 };
  }

  it("writes a MIDI record entry as a part holding it, and each take as the app's take of kind midi", async () => {
    const { take, text, sha256 } = midiSong();
    expect(describedErrors()).toEqual([]);
    const before = describedTracks();

    writeSong();
    const pkg = join(root, 'songs/creek.field');
    // The take is the app's take of kind midi, its notes file pinned in its
    // record, and the takes file still chooses it.
    expect(readFileSync(join(pkg, `audio/${take}/audio.yaml`), 'utf8')).toBe(
      [
        'type: take',
        'kind: midi',
        `file: ../keys/${take}.notes.yaml`,
        'track: keys',
        'latency: 0',
        'sources:',
        '  - keys',
        'recorded_at: 2026-10-10T10:00:00.000-04:00',
        `sha256: ${sha256}`,
        `bytes: ${Buffer.byteLength(text)}`,
        '',
      ].join('\n')
    );
    expect(readFileSync(join(pkg, 'audio/keys/takes.yaml'), 'utf8')).toContain(`chosen: ${take}\n`);
    expect(readFileSync(join(pkg, 'tracks/keys/parts/keys.yaml'), 'utf8')).toContain('entry:\n  record: null\n');
    expect(tracks().get('keys')!.inputs).toEqual(before.get('keys')!.inputs);
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });

  it('plays a MIDI record entry with no window of its own after a tempo change, where field-cli plays it', async () => {
    midiSong(['at: [3]']);
    // 120 bpm for bar 1, then 60: bar 3 starts 2 + 4 seconds in.
    texts.song = (
      [
        'name: creek',
        'time:',
        '  tempo:',
        '    - at: 0',
        '      bpm: 120',
        '    - at: 3840',
        '      bpm: 60',
        '  meter:',
        '    - at: 0',
        '      numerator: 4',
        '      denominator: 4',
        '',
      ].join('\n')
    );
    expect(describedErrors()).toEqual([]);

    writeSong();
    const [entry, ...rest] = tracks().get('keys')!.inputs;
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ record: {}, anchor: 'absolute', at: 6 * 48000, mute: false });
    expect(entry!.duration).toBeUndefined();
    expect((await check(root)).diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  });

  it("keeps a MIDI record part's place in step with a tempo change when a build records its render", async () => {
    midiSong(['at: [2]']);
    writeSong();
    const pkg = join(root, 'songs/creek.field');
    // At 60, bar 2 starts 4 s in.
    writeFileSync(join(pkg, 'time/a.yaml'), 'source: s1\nrange: [0]\nat: start\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n');
    bounceRenders(loadProject(root), []);
    expect(readFileSync(join(pkg, 'tracks/keys/parts/keys.yaml'), 'utf8').split('\n').slice(0, 3)).toEqual([
      'anchor: bar',
      'bar: [2]',
      `at: ${4 * 705600000}`,
    ]);
  });

  it("keeps a track's own time, a clip's pan inside its track, and a tempo ramp in keys the app reads past", async () => {
    await source('riff', 48000, (i) => Math.sin(i / 20) * 0.5);
    track('seven');
    track('keys');
    texts.song = ['name: creek', 'time:', '  tempo:', '    - at: 0', '      bpm: 120', '      ramp: linear', '    - at: 7680', '      bpm: 90', '  meter:', '    - at: 0', '      numerator: 4', '      denominator: 4', ''].join('\n');
    trackFile('seven', ['time:', '  meter:', '    - at: 0', '      numerator: 7', '      denominator: 8', 'inputs:', '  - audio: riff', '    at: [2]']);
    trackFile('keys', ['inputs:', '  - audio: riff', '    anchor: absolute', '    pan: -0.5', '    pan_law: equal_power']);
    trackFile('master', ['inputs:', '  - track: seven', '  - track: keys']);
    // A marker at 10 s, so the song reaches past the change at bar 3.
    texts.markers = 'markers:\n  - at: 480000\n';
    expect(described().project.diagnostics).toEqual([]);
    const time = described().song.time;
    const before = describedTracks();
    const seven = before.get('seven')!;
    const sevenAt = new TempoMap(time!.tempo, 48000).ticksToSamples(seven.inputs[0]!.at);

    writeSong();
    const after = tracks();
    // The track keeps its 7/8, and its clip plays where it did, anchored
    // to its time, since the app would count its bar in the song's 4/4.
    expect(after.get('seven')!.time).toEqual(seven.time);
    expect(after.get('seven')!.inputs.map((e) => e.at)).toEqual([Math.round(sevenAt)]);
    expect(readFileSync(join(root, 'songs/creek.field/tracks/seven/parts/seven-1.yaml'), 'utf8')).not.toContain('anchor');
    // The pan rides the part.
    expect(after.get('keys')!.inputs.map((e) => [e.pan, e.pan_law])).toEqual([[-0.5, 'equal_power']]);
    // The ramp holds while the time records are as they were written.
    expect(loadProject(root).songs[0]!.time).toEqual(time);
    expect((await check(root)).diagnostics).toEqual([]);
    // Once the app edits the time, its records say what plays.
    const record = join(root, 'songs/creek.field/time/a-0002.yaml');
    writeFileSync(record, readFileSync(record, 'utf8').replace('tempo: 90', 'tempo: 100'));
    expect(loadProject(root).songs[0]!.time!.tempo.map((e) => e.bpm)).toEqual([120, 100]);
    expect((await check(root)).diagnostics.map((d) => d.message)).toContain(
      "keeps a tempo ramp for time records the app has since changed, so the song plays the records' steady tempos",
    );
  });

  it("keeps a generated part on a track with its own time anchored to its time through a build", async () => {
    writeFileSync(join(root, 'shared/instruments/tone.scd'), '{ SinOsc.ar(440) }');
    trackFile('seven', [
      'time:',
      '  meter:',
      '    - at: 0',
      '      numerator: 7',
      '      denominator: 8',
      'inputs:',
      '  - supercollider:',
      '      source: tone.scd',
      '      seed: 1',
      '      duration: 1',
      '    at: [2]',
    ]);
    trackFile('master', ['inputs:', '  - track: seven']);
    writeSong();
    const part = join(root, 'songs/creek.field/tracks/seven/parts/seven.yaml');
    // Bar 2 of 7/8 at 120 is 1.75 s in.
    const placed = [`at: ${1.75 * 705600000}`];
    expect(readFileSync(part, 'utf8').split('\n').slice(0, 1)).toEqual(placed);
    bounceRenders(loadProject(root), []);
    bounceRenders(loadProject(root), []);
    expect(readFileSync(part, 'utf8').split('\n').slice(0, 1)).toEqual(placed);
  });

  it("refuses the output's own time, which would move what it places", async () => {
    track('keys');
    trackFile('master', ['time:', '  tempo:', '    - at: 0', '      bpm: 60', 'inputs:', '  - track: keys', '    at: [2]']);
    expect(describedErrors()).toEqual([]);
    expect(() => writeSong()).toThrow(
      "songs/creek.field/tracks/master.yaml: has a time: of its own, which a package's output can't hold, so what it places would move",
    );
  });

  it("writes a cable as the app's send and one receive for each lane that plays the sender, and reads it back", async () => {
    await source('riff', 48000, (i) => Math.sin(i / 20) * 0.5);
    track('group');
    track('room');
    trackFile('keys', [
      'inserts:',
      '  - effect: gain',
      '    gain_db: -3',
      'sends:',
      '  verb:',
      '    gain_db: -12',
      '  dry:',
      '    gain_db: -20',
      '    tap: pre',
      'inputs:',
      '  - audio: riff',
    ]);
    trackFile('group', ['inputs:', '  - track: keys']);
    trackFile('room', ['inserts:', '  - effect: freeverb', '    mix: 1', 'inputs:', '  - receive: verb', '  - receive: dry']);
    trackFile('master', ['inputs:', '  - track: keys', '  - track: group', '  - track: room']);
    expect(describedErrors()).toEqual([]);
    const before = describedTracks();

    writeSong();
    const pkg = join(root, 'songs/creek.field');
    // After the gain at 1 for a post tap, and before it for a pre one.
    expect(readFileSync(join(pkg, 'tracks/keys/inserts/verb.yaml'), 'utf8')).toBe(
      'effect: send\nposition: 2\npower: true\ngain_db: -12\ndestination: room\n',
    );
    expect(readFileSync(join(pkg, 'tracks/keys/inserts/dry.yaml'), 'utf8')).toContain('position: 0.5\n');
    // keys plays under master and under group, so each of its sends has
    // two cables, named for the lane and the send.
    const name = (parent: string, insert: string) =>
      `cable-${createHash('sha256').update(`keys\0${parent}\0${insert}`).digest('hex')}.yaml`;
    expect(readdirSync(join(pkg, 'tracks/room/receives')).sort()).toEqual(
      [name('master', 'verb'), name('group', 'verb'), name('master', 'dry'), name('group', 'dry')].sort(),
    );
    expect(readFileSync(join(pkg, 'tracks/room/receives', name('group', 'verb')), 'utf8')).toBe(
      'source: keys\nparent: group\ninsert: verb\n',
    );

    const after = tracks();
    expect(after.get('keys')!.sends).toEqual(before.get('keys')!.sends);
    expect(after.get('room')!.inputs.filter((e) => e.receive !== undefined).map((e) => e.receive).sort()).toEqual(['dry', 'verb']);
  });

  it("gives each send a file of its own when its label is another insert's id", async () => {
    await source('riff', 4800, () => 0.25);
    track('keys');
    track('room');
    // The gain is written as insert-1, and a second send is already named
    // for the first's fallback.
    trackFile('keys', [
      'inserts:',
      '  - effect: gain',
      '    gain_db: -3',
      'sends:',
      '  insert-1:',
      '    gain_db: -6',
      '  send-insert-1:',
      '    gain_db: -9',
      'inputs:',
      '  - audio: riff',
    ]);
    trackFile('room', ['inputs:', '  - receive: insert-1', '  - receive: send-insert-1']);
    trackFile('master', ['inputs:', '  - track: keys', '  - track: room']);
    writeSong();
    const inserts = readdirSync(join(root, 'songs/creek.field/tracks/keys/inserts')).sort();
    expect(inserts).toEqual(['insert-1.yaml', 'send-insert-1.yaml', 'send-send-insert-1.yaml']);
    expect(Object.values(tracks().get('keys')!.sends).map((s) => s.gain_db).sort((a, b) => a - b)).toEqual([-9, -6]);
    expect(tracks().get('room')!.inputs.filter((e) => e.receive !== undefined)).toHaveLength(2);
  });

  it("refuses a cable a package can't hold: to the output, past +6 dB, or with one end", async () => {
    await source('riff', 1000, () => 0.25);
    track('room');
    trackFile('keys', ['sends:', '  verb:', '    gain_db: 9', 'inputs:', '  - audio: riff']);
    trackFile('room', ['inputs:', '  - receive: verb']);
    trackFile('master', ['inputs:', '  - track: keys', '  - track: room']);
    expect(() => writeSong()).toThrow(
      `songs/creek.field/tracks/keys.yaml: the send "verb": sends at 9 dB, and the app's send reaches from -96 to +6 dB`,
    );
    trackFile('keys', ['sends:', '  verb:', 'inputs:', '  - audio: riff']);
    trackFile('room', ['inputs: []']);
    trackFile('master', ['inputs:', '  - track: keys', '  - track: room', '  - receive: verb']);
    expect(() => writeSong()).toThrow(`the send "verb": feeds the output, which can't receive in a package`);
    trackFile('master', ['inputs:', '  - track: keys', '  - track: room']);
    expect(() => writeSong()).toThrow('the send "verb": has no receive, and a package names the track a send feeds');
  });

  it("writes a gain above the app's +12 dB as gains that add to it, which read back as the level", async () => {
    await source('riff', 1000, () => 0.25);
    trackFile('keys', ['inserts:', '  - effect: gain', '    gain_db: 24', '  - effect: limit', 'inputs:', '  - audio: riff']);
    trackFile('master', ['inputs:', '  - track: keys']);
    writeSong();
    expect(readFileSync(join(root, 'songs/creek.field/tracks/keys/inserts/insert-1-2.yaml'), 'utf8')).toBe('effect: gain\nposition: 1.5\ngain_db: 12\n');
    const chain = tracks().get('keys')!.inserts.map((i) => ('effect' in i ? [i.effect, 'gain_db' in i ? i.gain_db : undefined] : []));
    expect(chain).toEqual([['gain', 12], ['gain', 12], ['limit', undefined]]);
  });

  it("writes a loop's every and fade into its part, in flicks", async () => {
    await source('riff', 30000, (i) => Math.sin(i / 7) * 0.5);
    trackFile('keys', ['inputs:', '  - audio: riff', '    anchor: absolute', '    duration: 48000', '    loop:', '      every: 12000', '      fade: 480']);
    trackFile('master', ['inputs:', '  - track: keys']);
    writeSong();
    const part = readFileSync(join(root, 'songs/creek.field/tracks/keys/parts/keys-1.yaml'), 'utf8');
    expect(part).toContain(`loop: { every: ${12000 * 14700}, fade: ${480 * 14700} }`);
  });
});

// A song written as a package and read back, through the writer the tests
// write their songs with, as brook beside creek.
describe('a written package, read back', () => {
  const brook = () => loadProject(root).songs.find((s) => s.name === 'brook')!;

  it("keeps a meter change past the end of what's placed, out to the song's length", () => {
    // 4/4 for 8 bars, then 3/4, and nothing placed: 12 bars end 4 bars of
    // 3/4 after the change.
    const texts = {
      song: [
        'length: [12]',
        'time:',
        '  tempo:',
        '    - { at: 0, bpm: 120 }',
        '  meter:',
        '    - { at: 0, numerator: 4, denominator: 4 }',
        '    - { at: 30720, numerator: 3, denominator: 4 }',
      ],
    };
    writeCompactSong(root, 'brook', texts);
    expect(brook().time).toEqual(compactSong(root, 'brook', texts).song.time);
    expect(brook().song?.data.length).toBe(30720 + 4 * 3 * 960);
    expect(loadProject(root).diagnostics.filter((d) => d.file.startsWith('songs/brook'))).toEqual([]);
  });

  // A second of shared audio at bar 2, where 120 bpm becomes 60: two
  // seconds in, in a package whose time is two records.
  const sharedHit = (frames: number): void => {
    const wav = join(root, 'shared/samples/hit.wav');
    mkdirSync(dirname(wav), { recursive: true });
    writeWavFloat32(wav, 48000, [new Float32Array(frames).fill(0.25)]);
    const bytes = readFileSync(wav);
    writeFileSync(
      join(root, 'shared/assets.yaml'),
      `assets:\n  - name: hit\n    file: samples/hit.wav\n    sha256: ${createHash('sha256').update(bytes).digest('hex')}\n    bytes: ${bytes.length}\n`,
    );
  };
  const writeHit = () =>
    writeCompactSong(root, 'brook', {
      song: ['time:', '  tempo:', '    - { at: 0, bpm: 120 }', '    - { at: 3840, bpm: 60 }', '  meter:', '    - { at: 0, numerator: 4, denominator: 4 }'],
      tracks: { drums: ['inputs:', '  - audio: //shared/asset:hit', '    at: [2]'] },
    });
  const hit = () => brook().tracks.find((t) => t.data.name === 'drums')!.data.inputs[0];

  it('places a shared asset with no window of its own after a tempo change, before any build has carried it', () => {
    sharedHit(48000);
    writeHit();
    expect(hit()).toMatchObject({ audio: '//shared/asset:hit', anchor: 'absolute', at: 96000, duration: 48000 });
    expect(hit()!.mute).toBe(false);
  });

  it('plays a longer shared file put in its place whole, by the file and never by the length written beside it', () => {
    sharedHit(48000);
    writeHit();
    // The part says one second, which is the Field app's to read, and the
    // file is two seconds now.
    sharedHit(96000);
    expect(hit()).toMatchObject({ at: 96000, duration: 96000 });
    // A build keeps the part's written length in step for the Field app.
    bounceRenders(loadProject(root), []);
    expect(parse(readFileSync(join(root, 'songs/brook.field/tracks/drums/parts/drums-1.yaml'), 'utf8'))).toMatchObject({ duration: 2 * 705600000 });
    expect(hit()).toMatchObject({ at: 96000, duration: 96000 });
  });

  it.skipIf(binary === undefined)('renders the whole of a longer shared file on the first build after it replaced a shorter one', async () => {
    sharedHit(48000);
    writeHit();
    await buildLabels(root, ['//songs/brook/track:master']);
    expect(readWav(join(root, '.field/out/songs/brook/track/master.wav')).channels[0]!.length).toBe(144000);
    sharedHit(96000);
    await buildLabels(root, ['//songs/brook/track:master']);
    expect(readWav(join(root, '.field/out/songs/brook/track/master.wav')).channels[0]!.length).toBe(192000);
  });

  it('keeps a record entry with no takes yet as a part holding the entry', () => {
    const texts = { tracks: { vocal: ['inputs:', '  - id: lead', '    record:', '    at: [2]'] } };
    writeCompactSong(root, 'brook', texts);
    expect(parse(readFileSync(join(root, 'songs/brook.field/tracks/vocal/parts/vocal-lead.yaml'), 'utf8'))).toEqual({
      anchor: 'bar',
      bar: [2],
      at: 2 * 705600000,
      entry: { id: 'lead', record: null, at: [2] },
    });
    const read = (t: Track[]) => t.find((x) => x.name === 'vocal')!.inputs;
    expect(read(brook().tracks.map((t) => t.data))).toEqual(read(compactSong(root, 'brook', texts).song.tracks.map((t) => t.data)));
  });
});

describe('yamlText', () => {
  it("pads a flow map and not a flow list, and leaves text that looks like either as it is", () => {
    const text = yamlText({
      title: 'Echo [ far ] { near }',
      range: [0, 100],
      raised: { at: '2026-11-04T14:31:00.000Z', device: 'field' },
      loop: { range: [0, 48000] },
      tags: ['[ a ]', 'b'],
    });
    expect(text).toBe(
      [
        'title: Echo [ far ] { near }',
        'range: [0, 100]',
        'raised: { at: 2026-11-04T14:31:00.000Z, device: field }',
        'loop: { range: [0, 48000] }',
        'tags:',
        '  - "[ a ]"',
        '  - b',
        '',
      ].join('\n')
    );
  });
});
