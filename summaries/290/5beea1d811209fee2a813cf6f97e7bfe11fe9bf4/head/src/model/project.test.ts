import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { init } from '../commands/init.js';
import { createSong, createTrack } from '../commands/create.js';
import { check } from '../commands/check.js';
import { fmt } from '../commands/fmt.js';
import { importAsset } from '../commands/import.js';
import { sha256Text } from '../hash.js';
import { writeWavFloat32 } from '../audio/wav.js';
import { compactSong, writeCompactSong, type CompactTexts } from '../testing/compact-song.js';
import { committedFileResolver, findProjectRoot, loadProject, unformattedFiles, verifyAssetHashes } from './project.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-test-'));
  init({ dir: root, name: 'test-album' });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// A source file to import, created outside the project.
function sourceFile(content = 'not really audio'): string {
  const path = join(root, '..', `field-test-src-${Date.now()}-${Math.random()}.wav`);
  writeFileSync(path, content);
  return path;
}

// A one-channel 48 kHz WAV of `frames` samples to import, created outside
// the project.
function wavFile(frames = 4): string {
  const path = join(root, '..', `field-test-wav-${Date.now()}-${Math.random()}.wav`);
  writeWavFloat32(path, 48000, [Float32Array.from({ length: frames }, (_, i) => (i % 2 ? -0.5 : 0.5))]);
  return path;
}

// The song the compact texts describe, as field-cli loads it, with what
// field check adds by reading the bytes: its diagnostics' messages, one
// per line.
async function messagesOf(texts: CompactTexts, name = 'opener'): Promise<string> {
  const { project } = compactSong(root, name, texts);
  return [...project.diagnostics, ...(await verifyAssetHashes(project))].map((d) => d.message).join('\n');
}

// An imported piece of audio's pinned sha256, from its audio.yaml.
function pinnedSha(song: string, name: string): string {
  const record = readFileSync(join(root, `songs/${song}.field/audio/${name}/audio.yaml`), 'utf8');
  return /sha256:\s*([0-9a-f]{64})/.exec(record)![1]!;
}

describe('init', () => {
  it('creates a valid, canonically formatted project', async () => {
    const result = await check(root);
    expect(result.diagnostics).toEqual([]);
    expect(result.unformatted).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('writes .gitkeep so empty structure survives clone', () => {
    expect(existsSync(join(root, 'shared/instruments/.gitkeep'))).toBe(true);
    expect(existsSync(join(root, 'songs/.gitkeep'))).toBe(true);
    createSong(root, 'opener');
    expect(existsSync(join(root, 'songs/opener.field/audio/.gitkeep'))).toBe(true);
  });

  it('refuses to reinitialize', () => {
    expect(() => init({ dir: root })).toThrow('already');
  });

  it('is discoverable from a subdirectory', () => {
    mkdirSync(join(root, 'songs', 'x'), { recursive: true });
    expect(findProjectRoot(join(root, 'songs', 'x'))).toBe(root);
  });
});

describe('song and track creation', () => {
  it('creates songs and tracks that pass check', async () => {
    createSong(root, 'opener');
    createTrack(root, 'opener', 'lead-vocal');
    expect((await check(root)).ok).toBe(true);

    const project = loadProject(root);
    expect(project.songs).toHaveLength(1);
    expect(project.songs[0]!.tracks.map((t) => t.data.name).sort()).toEqual(['lead-vocal', 'master']);
  });

  it("refuses a track named main, which the output's name was, before writing anything", () => {
    createSong(root, 'opener');
    expect(() => createTrack(root, 'opener', 'main')).toThrow('"main" is reserved — the song\'s output is "master"');
    expect(existsSync(join(root, 'songs/opener.field/tracks/main'))).toBe(false);
  });

  it('rejects non-slug names', () => {
    expect(() => createSong(root, 'My Song')).toThrow('slug');
    createSong(root, 'opener');
    expect(() => createTrack(root, 'opener', 'Lead_Vocal')).toThrow('slug');
  });

  it('rejects tracks in missing songs', () => {
    expect(() => createTrack(root, 'nope', 'lead-vocal')).toThrow('does not exist');
  });

  it('recovers from a partially created song', async () => {
    createSong(root, 'opener');
    // Simulate a crash mid-create: the existence marker (song.yaml) is
    // missing, so createSong must succeed again.
    rmSync(join(root, 'songs/opener.field/song.yaml'));
    expect(() => createSong(root, 'opener')).not.toThrow();
    expect((await check(root)).ok).toBe(true);
  });

  it('ignores editor dotfiles that end in .yaml', async () => {
    createSong(root, 'opener');
    createTrack(root, 'opener', 'lead-vocal');
    // Emacs marks an unsaved buffer with a dangling symlink whose name
    // ends in .yaml. Loading it throws ENOENT rather than producing a
    // diagnostic, so under --watch merely opening a track's file would
    // end the rebuild (#34 review footnote).
    symlinkSync('justin@Mac.12345:1754500000', join(root, 'songs/opener.field/tracks/.#lead-vocal.yaml'));
    symlinkSync('justin@Mac.12345:1754500000', join(root, 'songs/opener.field/tracks/master/inputs/.#lead-vocal.yaml'));
    expect(() => loadProject(root)).not.toThrow();
    expect((await check(root)).ok).toBe(true);
    const names = loadProject(root).songs[0]!.tracks.map((t) => t.data.name).sort();
    expect(names).toEqual(['lead-vocal', 'master']);
  });

  it("reports a song's file that is there but can't be read, rather than passing over it", async () => {
    createSong(root, 'opener');
    const unreadable = async () =>
      (await check(root)).diagnostics.filter((d) => d.message.startsWith('unreadable:')).map((d) => d.file);
    // A link to nowhere where a time record, a part, and song.yaml are.
    const pkg = join(root, 'songs/opener.field');
    symlinkSync('nowhere.yaml', join(pkg, 'time/nowhere.yaml'));
    mkdirSync(join(pkg, 'notes'), { recursive: true });
    symlinkSync('nowhere.yaml', join(pkg, 'notes/riff.yaml'));
    expect(await unreadable()).toEqual(
      expect.arrayContaining(['songs/opener.field/time/nowhere.yaml', 'songs/opener.field/notes/riff.yaml']),
    );
    expect((await check(root)).ok).toBe(false);
    rmSync(join(pkg, 'song.yaml'));
    symlinkSync('nowhere.yaml', join(pkg, 'song.yaml'));
    expect(await unreadable()).toContain('songs/opener.field/song.yaml');
    // A song.yaml its reader may not open, where the system enforces that:
    // not for root, and not on Windows, whose file modes can't take away
    // reading.
    rmSync(join(pkg, 'song.yaml'));
    writeFileSync(join(pkg, 'song.yaml'), 'name: opener\n', { mode: 0o000 });
    if (process.platform !== 'win32' && process.getuid?.() !== 0) expect(await unreadable()).toContain('songs/opener.field/song.yaml');
  });

  it("reports a track's file that is there but can't be read", async () => {
    createSong(root, 'opener');
    const track = join(root, 'songs/opener.field/tracks/master/track.yaml');
    rmSync(track);
    symlinkSync('nowhere.yaml', track);
    const result = await check(root);
    expect(result.diagnostics.filter((d) => d.message.startsWith('unreadable:')).map((d) => d.file)).toContain(
      'songs/opener.field/tracks/master/track.yaml',
    );
  });
});

describe('songs that are not packages', () => {
  it("reports a directory under songs/ that isn't a package, and reads nothing in it", async () => {
    // A song left in field-cli's old one-file-per-track layout.
    mkdirSync(join(root, 'songs/tall-grass/tracks'), { recursive: true });
    writeFileSync(
      join(root, 'songs/tall-grass/song.yaml'),
      'name: tall-grass\ntime:\n  tempo:\n    - at: 0\n      bpm: 120\n  meter:\n    - at: 0\n      numerator: 4\n      denominator: 4\n',
    );
    writeFileSync(join(root, 'songs/tall-grass/tracks/master.yaml'), 'name: master\ninputs: []\n');
    createSong(root, 'creek');
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        file: 'songs/tall-grass',
        message:
          "isn't a song package, so field-cli doesn't read it — keep the song as a package, songs/tall-grass.field/, or remove the directory",
      },
    ]);
    expect(loadProject(root).songs.map((s) => s.dir)).toEqual(['songs/creek.field']);
  });

  it("reads a package whose song.yaml isn't YAML as a package, and reports the file", () => {
    createSong(root, 'creek');
    writeFileSync(join(root, 'songs/creek.field/song.yaml'), 'name: [creek\n');
    const project = loadProject(root);
    expect(project.songs.map((s) => [s.dir, s.package !== undefined])).toEqual([['songs/creek.field', true]]);
    expect(project.diagnostics).toContainEqual({
      file: 'songs/creek.field/song.yaml',
      message: expect.stringMatching(/^invalid YAML/),
    });
  });
});

// Another app can write the package layout under an extension of its own,
// such as songs/creek.tune/ for the song creek.
describe('packages under another extension', () => {
  it('reads one as the song its name gives, and check passes', async () => {
    createSong(root, 'creek');
    renameSync(join(root, 'songs/creek.field'), join(root, 'songs/creek.tune'));
    const project = loadProject(root);
    expect(project.songs.map((s) => [s.name, s.dir, s.package?.version])).toEqual([['creek', 'songs/creek.tune', 16]]);
    expect(await check(root)).toMatchObject({ ok: true, diagnostics: [] });
  });

  it("doesn't read one whose song.yaml gives no version of 5 or more", () => {
    mkdirSync(join(root, 'songs/creek.bak'), { recursive: true });
    writeFileSync(join(root, 'songs/creek.bak/song.yaml'), 'name: creek\nversion: 4\n');
    const project = loadProject(root);
    expect(project.songs).toEqual([]);
    expect(project.diagnostics).toEqual([
      {
        file: 'songs/creek.bak',
        message:
          "isn't a song package, so field-cli doesn't read it — a directory under songs/ is one when its name ends in .field, or when its song.yaml says version: 5 or more",
      },
    ]);
  });

  it('takes a command that names the song into that package, not a new .field one', async () => {
    createSong(root, 'creek');
    renameSync(join(root, 'songs/creek.field'), join(root, 'songs/creek.tune'));
    await importAsset(root, 'creek', wavFile(), 'kick');
    expect(existsSync(join(root, 'songs/creek.field'))).toBe(false);
    const project = loadProject(root);
    expect(project.songs.map((s) => [s.dir, s.assets?.data.assets.map((a) => a.name)])).toEqual([['songs/creek.tune', ['kick']]]);
  });

  it('reports a second package that holds the same song, and reads only the first', () => {
    createSong(root, 'creek');
    cpSync(join(root, 'songs/creek.field'), join(root, 'songs/creek.tune'), { recursive: true });
    const project = loadProject(root);
    expect(project.songs.map((s) => s.dir)).toEqual(['songs/creek.field']);
    expect(project.diagnostics).toEqual([
      {
        file: 'songs/creek.tune',
        message: 'holds the song "creek", as songs/creek.field does, so field-cli doesn\'t read it — rename one of the two',
      },
    ]);
  });
});

describe('import', () => {
  it('copies the file, records name + sha256 + size, and passes check', async () => {
    createSong(root, 'opener');
    const src = sourceFile('hello audio');
    const result = await importAsset(root, 'opener', src, 'first-take');

    expect(result.file).toBe('audio/first-take/first-take.wav');
    expect(result.sha256).toBe(sha256Text('hello audio'));
    expect(existsSync(join(root, 'songs/opener.field/audio/first-take/first-take.wav'))).toBe(true);
    expect((await check(root)).ok).toBe(true);
    rmSync(src);
  });

  it('pre-flights past an editor lock file in tracks/', async () => {
    createSong(root, 'opener');
    // The name-collision pre-flight reads the song's tracks, and a
    // dangling `.#hum.yaml` made the sounds/-era equivalent throw ENOENT
    // before it could parse — crashing the command it exists to protect
    // (#38 review P2).
    symlinkSync('justin@Mac.12345:1754500000', join(root, 'songs/opener.field/tracks/.#hum.yaml'));
    const src = sourceFile('hello audio');
    await expect(importAsset(root, 'opener', src, 'first-take')).resolves.toBeDefined();
    rmSync(src);
  });

  it('derives a slug name from the filename', async () => {
    createSong(root, 'opener');
    const src = sourceFile();
    const result = await importAsset(root, 'opener', src);
    expect(result.name).toMatch(/^field-test-src-/);
    rmSync(src);
  });

  it('rejects duplicate asset names', async () => {
    createSong(root, 'opener');
    const src = sourceFile();
    await importAsset(root, 'opener', src, 'take-one');
    await expect(importAsset(root, 'opener', src, 'take-one')).rejects.toThrow('already');
    rmSync(src);
  });

  it('recovers from a partial import (copied file, no audio.yaml)', async () => {
    createSong(root, 'opener');
    const src = sourceFile('good bytes');
    await importAsset(root, 'opener', src, 'good-take');
    // Simulate a crash between the copy and the audio.yaml that pins it,
    // which is written last.
    rmSync(join(root, 'songs/opener.field/audio/good-take/audio.yaml'));
    await expect(importAsset(root, 'opener', src, 'good-take')).resolves.toBeDefined();
    expect((await check(root)).ok).toBe(true);
    rmSync(src);
  });

  it('records forward-slash file paths', async () => {
    createSong(root, 'opener');
    const src = sourceFile();
    const result = await importAsset(root, 'opener', src, 'first');
    expect(result.file).toBe('audio/first/first.wav');
    rmSync(src);
  });
});

describe('check', () => {
  beforeEach(() => {
    createSong(root, 'opener');
  });

  it('flags clips referencing undeclared assets', async () => {
    const messages = await messagesOf({
      tracks: {
        vox: ['inputs:', '  - id: intro-vox-abc12', '    track: nonexistent', '    at: 0', '    duration: 960'],
      },
    });
    expect(messages).toContain('unknown track');
  });

  it('diagnoses loop sources exhausted by their read offset — check, not a graph crash', async () => {
    // A real one-second wav, so validate can learn its true frame count.
    const wavPath = wavFile(48000);
    await importAsset(root, 'opener', wavPath, 'hit');
    rmSync(wavPath);
    const messages = await messagesOf({
      tracks: {
        vox: [
          'inputs:',
          '  - id: loop-vox-abc12',
          '    audio: hit',
          '    at: 0',
          '    duration: 3840',
          '    loop:',
          '      enabled: true',
          '    source_offset: 48000',
        ],
      },
    });
    expect(messages).toContain('source content after its read offset');
  });

  it('diagnoses loop fades that outgrow their slots', async () => {
    // As long as one slot, so no seam has audio to crossfade into and
    // each dips out and back in instead.
    const wavPath = wavFile(750);
    await importAsset(root, 'opener', wavPath, 'hit');
    rmSync(wavPath);
    const messages = await messagesOf({
      tracks: {
        vox: [
          'inputs:',
          '  - id: loop-vox-abc12',
          '    audio: hit',
          '    at: 0',
          '    duration: 960',
          '    loop:',
          '      every: 30', // 750-sample slots at 120; the default 480+480 seam dips overlap
        ],
      },
    });
    expect(messages).toContain('loop fades');
  });

  it('flags loops over renders without loop.every', async () => {
    const messages = await messagesOf({
      tracks: {
        pad: ['inputs:', '  - supercollider:', '      source: sc/pad.scd', '      seed: 1', '      duration: 2'],
        bed: [
          'inputs:',
          '  - id: loop-pad-abc12',
          '    track: pad',
          '    at: 0',
          '    duration: 3840',
          '    loop:',
          '      enabled: true',
        ],
      },
    });
    expect(messages).toContain('set loop.every');
  });

  it('flags tampered asset content', async () => {
    const src = sourceFile('original bytes');
    await importAsset(root, 'opener', src, 'take-one');
    writeFileSync(join(root, 'songs/opener.field/audio/take-one/take-one.wav'), 'tampered bytes');
    const result = await check(root);
    expect(result.diagnostics.map((d) => d.message).join()).toContain('does not match its recorded sha256');
    rmSync(src);
  });

  it('flags a voice request whose reference recording is missing or drifted', async () => {
    // The hash has to be a *pin*, not a field. Both of these parsed fine
    // and left `field check` green (#58 review): the schema pairs
    // `voice_ref` with its sha, but nothing resolved the name or compared
    // the bytes, so the recording could be absent or swapped under a
    // recipe still claiming to describe it — which is exactly the
    // provenance guarantee §1.3 offers in place of a vendor's voice ID.
    const src = sourceFile('reference recording');
    await importAsset(root, 'opener', src, 'ref-voice');
    rmSync(src);

    const recipe = (lines: string[]) => ({
      tracks: { line: ['inputs:', '  - generative:', '      text: I walked the fence line', ...lines] },
    });

    const missing = await messagesOf(recipe([`      voice_ref: ghost`, `      voice_ref_sha256: ${'b'.repeat(64)}`]));
    expect(missing).toContain('voice_ref references unknown asset "ghost"');

    const drifted = await messagesOf(recipe([`      voice_ref: ref-voice`, `      voice_ref_sha256: ${'b'.repeat(64)}`]));
    expect(drifted).toContain('the reference recording changed under the request');
  });

  it('scopes reference hashes to the song that owns the name', async () => {
    // Bare asset names are per-song, so two songs may each have a
    // `ref-voice` with different bytes. A single project-wide map lets
    // the second overwrite the first — false drift for one recipe and a
    // silent pass for the other, both from the same off-by-one-scope
    // (#58 review). Correctly pinned recipes in both songs must produce
    // no diagnostics at all.
    createSong(root, 'closer');
    for (const [song, contents] of [
      ['opener', 'first reference'],
      ['closer', 'second reference'],
    ] as const) {
      const src = sourceFile(contents);
      await importAsset(root, song, src, 'ref-voice');
      rmSync(src);
    }
    // Different bytes must mean different hashes, or the test proves
    // nothing about scoping.
    expect(pinnedSha('opener', 'ref-voice')).not.toBe(pinnedSha('closer', 'ref-voice'));

    for (const song of ['opener', 'closer']) {
      writeCompactSong(root, song, {
        tracks: {
          line: [
            'inputs:',
            '  - generative:',
            '      text: I walked the fence line',
            '      voice_ref: ref-voice',
            `      voice_ref_sha256: ${pinnedSha(song, 'ref-voice')}`,
          ],
        },
      });
    }

    const result = await check(root);
    expect(result.diagnostics.map((d) => d.message).join()).not.toContain('voice_ref');
  });

  it('accepts a voice request with no reference — the default voice', async () => {
    // The other half of the same rule: absent is legal and must stay so,
    // or bloom's current configuration becomes a diagnostic.
    const messages = await messagesOf({
      tracks: { line: ['inputs:', '  - generative:', '      text: I walked the fence line'] },
    });
    expect(messages).not.toContain('voice_ref');
  });

  it('flags absolute and project-escaping asset file paths', async () => {
    const entry = (file: string) => [
      'assets:',
      '  - name: bad-asset',
      `    file: ${file}`,
      `    sha256: ${'a'.repeat(64)}`,
      '    bytes: 1',
    ];

    expect(await messagesOf({ assets: entry('/etc/hosts') })).toContain('must be relative');

    // An escaping path whose target exists: diagnosed once, never hashed.
    const outside = sourceFile('outside bytes');
    const escaped = await messagesOf({ assets: entry(`../../../../${outside.split('/').pop()}`) });
    expect(escaped).toContain('escapes the project');
    expect(escaped).not.toContain('sha256');
    rmSync(outside);
  });

  it('diagnoses a directory asset path instead of crashing (EISDIR)', async () => {
    const messages = await messagesOf({
      assets: ['assets:', '  - name: oops', '    file: audio', `    sha256: ${'a'.repeat(64)}`, '    bytes: 1'],
    });
    expect(messages).toContain('not a regular file');
  });

  it('flags a bytes field that disagrees with the file', async () => {
    const src = sourceFile('twelve bytes');
    await importAsset(root, 'opener', src, 'sized');
    const recordPath = join(root, 'songs/opener.field/audio/sized/audio.yaml');
    writeFileSync(recordPath, readFileSync(recordPath, 'utf8').replace(/bytes: \d+/, 'bytes: 999999'));
    const result = await check(root);
    expect(result.diagnostics.map((d) => d.message).join()).toContain('999999 recorded');
    rmSync(src);
  });

  it('flags meter changes off the bar boundary', async () => {
    const messages = await messagesOf({
      song: [
        'name: opener',
        'time:',
        '  tempo:',
        '    - at: 0',
        '      bpm: 120',
        '  meter:',
        '    - at: 0',
        '      numerator: 4',
        '      denominator: 4',
        '    - at: 100',
        '      numerator: 3',
        '      denominator: 4',
      ],
    });
    expect(messages).toContain('bar boundary');
  });

  it('flags schema violations with paths', () => {
    const { project } = compactSong(root, 'opener', { song: 'name: opener\nbogus: true\n' });
    expect(project.diagnostics[0]!.file).toBe('songs/opener.field/song.yaml');
  });
});

describe('musical time (musical-time.md)', () => {
  // 4/4 at PPQ 960: a bar is 3840 ticks.
  const BAR = 3840;

  const musicalSong = 'name: opener\nlength: [12]\nloop: true\ntime:\n  tempo:\n    - at: 0\n      bpm: 120\n  meter:\n    - at: 0\n      numerator: 4\n      denominator: 4\n';
  const musicalKeys = ['inputs:', '  - id: keys-1', '    audio: hit', '    at: [2]', '    duration: [4]', '    loop:', '      every: [1]'];

  beforeEach(async () => {
    createSong(root, 'opener');
    const src = sourceFile('pretend audio');
    await importAsset(root, 'opener', src, 'hit');
    rmSync(src);
  });

  const keysOf = (song: ReturnType<typeof compactSong>['song']) => song.tracks.find((t) => t.data.name === 'keys')!.data;

  it('resolves arrays to ticks at load — the graph never sees them', () => {
    const { project, song } = compactSong(root, 'opener', { song: musicalSong, tracks: { keys: musicalKeys } });
    expect(project.diagnostics).toEqual([]);
    expect(song.song?.data.length).toBe(BAR * 12);
    const entry = keysOf(song).inputs[0]!;
    expect(entry.at).toBe(BAR);
    expect(entry.duration).toBe(BAR * 4);
    expect(entry.loop?.every).toBe(BAR);
  });

  it('loads array and tick spellings to identical data', () => {
    const musical = compactSong(root, 'opener', { song: musicalSong, tracks: { keys: musicalKeys } });
    const ticks = compactSong(root, 'opener', {
      song: `name: opener\nlength: ${BAR * 12}\nloop: true\ntime:\n  tempo:\n    - at: 0\n      bpm: 120\n  meter:\n    - at: 0\n      numerator: 4\n      denominator: 4\n`,
      tracks: {
        keys: ['inputs:', '  - id: keys-1', '    audio: hit', `    at: ${BAR}`, `    duration: ${BAR * 4}`, '    loop:', `      every: ${BAR}`],
      },
    });
    expect(musical.project.diagnostics).toEqual([]);
    expect(ticks.project.diagnostics).toEqual([]);
    expect(keysOf(musical.song)).toEqual(keysOf(ticks.song));
    expect(musical.song.song?.data).toEqual(ticks.song.song?.data);
  });

  it('flags out-of-range beats through the meter map', async () => {
    const messages = await messagesOf({
      song: musicalSong,
      tracks: { keys: ['inputs:', '  - id: keys-1', '    audio: hit', '    at: [2, 5]', '    duration: [4]'] },
    });
    expect(messages).toContain('beat 5 out of range for 4/4');
  });

  it('flags musical arrays on absolute clips instead of unit-punning', async () => {
    const messages = await messagesOf({
      song: musicalSong,
      tracks: {
        keys: ['inputs:', '  - id: keys-1', '    audio: hit', '    anchor: absolute', '    at: [2]', '    duration: 960'],
      },
    });
    expect(messages).toContain('anchor: musical');
  });

  it('flags spans that resolve to zero ticks', async () => {
    const messages = await messagesOf({
      song: musicalSong,
      tracks: { keys: ['inputs:', '  - id: keys-1', '    audio: hit', '    at: [2]', '    duration: [0]'] },
    });
    expect(messages).toContain('resolves to zero ticks');
  });

  it('diagnoses musical time when the meter map itself is invalid', async () => {
    const messages = await messagesOf({
      song: [
        'name: opener',
        'length: [12]',
        'loop: true',
        'time:',
        '  tempo:',
        '    - at: 0',
        '      bpm: 120',
        '  meter:',
        '    - at: 0',
        '      numerator: 4',
        '      denominator: 4',
        '    - at: 2880', // off the bar boundary: the map will not construct
        '      numerator: 3',
        '      denominator: 4',
      ],
      tracks: { keys: musicalKeys },
    });
    expect(messages).toContain('bar boundary');
    expect(messages).toContain('no valid meter map');
  });
});

describe('fmt', () => {
  it('refuses to format an invalid project', () => {
    createSong(root, 'opener');
    writeFileSync(join(root, 'songs/opener.field/song.yaml'), 'name: [opener\n');
    const result = fmt(root);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe('placed tracks (nested-tracks.md §1.3)', () => {
  // A child worth placing, so every diagnosis below is about the
  // placement rather than about the child being empty.
  let tracks: Record<string, string[]>;

  function writeTrack(name: string, body: string[]): void {
    tracks[name] = body;
  }

  const messages = (): Promise<string> => messagesOf({ tracks });

  beforeEach(async () => {
    createSong(root, 'opener');
    const wavPath = wavFile();
    await importAsset(root, 'opener', wavPath, 'hit');
    rmSync(wavPath);
    tracks = {};
    writeTrack('inner', ['inputs:', '  - id: c1', '    audio: hit', '    anchor: absolute', '    at: 0', '    duration: 4']);
  });

  it('accepts a placement, forward reference and all', async () => {
    writeTrack('outer', ['inputs:', '  - track: inner', '    at: 0']);
    expect(await messages()).toBe('');
  });

  it('names an unknown track', async () => {
    writeTrack('outer', ['inputs:', '  - track: ghost', '    at: 0']);
    expect(await messages()).toContain('input 1 ("ghost") references unknown track "ghost"');
  });

  it('names a track placed inside itself, rather than reporting a cycle', async () => {
    writeTrack('outer', ['inputs:', '  - track: outer', '    at: 0']);
    const out = await messages();
    expect(out).toContain('input 1 ("outer") places this track inside itself');
    expect(out).not.toContain('cycle');
  });

  it('names a containment cycle before the build walker can trip on it', async () => {
    writeTrack('a', ['inputs:', '  - track: b', '    at: 0']);
    writeTrack('b', ['inputs:', '  - track: a', '    at: 0']);
    expect(await messages()).toContain('track containment cycle: a → b → a');
  });

  it('accepts a placed track with nothing in it — silence is content', async () => {
    // An empty audio track renders as silence (stem.ts renderableTrack),
    // so placing one places silence rather than dangling an edge. This was
    // an error until a song's output became a track that starts empty.
    writeTrack('empty', ['inputs: []']);
    writeTrack('outer', ['inputs:', '  - track: empty', '    at: 0']);
    expect(await messages()).toBe('');
  });

  it('has no track-level fader: a level lives on the placement', async () => {
    // nested-tracks.md §1.13. `gain_db` on a track is not a field — the
    // strict schema refuses it rather than letting it sit there meaning
    // nothing.
    writeTrack('inner', ['gain_db: -3', ...tracks['inner']!]);
    expect(await messages()).toContain('Unrecognized key');
  });

  it('refuses musical time on an absolute placement', async () => {
    writeTrack('outer', ['inputs:', '  - track: inner', '    anchor: absolute', '    at: [5]']);
    expect(await messages()).toContain('musical arrays need anchor: musical');
  });

  it('resolves a musical placement through the meter map', async () => {
    writeTrack('outer', ['inputs:', '  - track: inner', '    at: [5]']);
    expect(await messages()).toBe('');
  });

  it('catches fades that outgrow a declared window, and holds off without one', async () => {
    writeTrack('outer', [
      'inputs:',
      '  - track: inner',
      '    anchor: absolute',
      '    at: 0',
      '    duration: 100',
      '    fade_in: 80',
      '    fade_out: 80',
    ]);
    expect(await messages()).toContain('fades (80 + 80 samples) exceed its 100-sample window');

    // No declared window, nothing to measure against until the child
    // renders — the daemon is the backstop, so check stays quiet.
    writeTrack('outer', ['inputs:', '  - track: inner', '    anchor: absolute', '    at: 0', '    fade_in: 80', '    fade_out: 80']);
    expect(await messages()).toBe('');
  });
});

describe('input entries with ids (nested-tracks.md §18)', () => {
  // One list: an entry that places a track carries the same checks the
  // placement always had, plus an optional id — and the id, not the
  // entry's kind, is how it is named in diagnostics.
  let tracks: Record<string, string[]>;

  function writeTrack(name: string, body: string[]): void {
    tracks[name] = body;
  }

  const messages = (): Promise<string> => messagesOf({ tracks });

  beforeEach(async () => {
    createSong(root, 'opener');
    const wavPath = wavFile();
    await importAsset(root, 'opener', wavPath, 'hit');
    rmSync(wavPath);
    tracks = {};
    writeTrack('inner', ['inputs:', '  - id: c1', '    audio: hit', '    anchor: absolute', '    at: 0', '    duration: 4']);
  });

  it('accepts a track entry with an id and a window, forward reference and all', async () => {
    writeTrack('outer', ['inputs:', '  - id: k1', '    track: inner', '    at: 0']);
    expect(await messages()).toBe('');
  });

  it('names an unknown track by the entry id when there is one', async () => {
    writeTrack('outer', ['inputs:', '  - id: k1', '    track: ghost', '    at: 0']);
    expect(await messages()).toContain('input "k1" references unknown track "ghost"');
  });

  it('does not fall back to the song namespace: track: means a track', async () => {
    // `hit` exists as an asset; `track: hit` must not find it. The kind
    // lives in the field name (§18), and no field is a search path over
    // namespaces (project-core.md §3.4).
    writeTrack('outer', ['inputs:', '  - id: k1', '    track: hit', '    at: 0']);
    expect(await messages()).toContain('input "k1" references unknown track "hit"');
  });

  it('names an entry that plays two kinds at once', async () => {
    writeTrack('outer', ['inputs:', '  - id: k1', '    track: inner', '    audio: hit', '    at: 0']);
    expect(await messages()).toContain('an entry plays exactly one thing');
  });

  it('audio: refuses a name that renders, pointing at the track', async () => {
    writeTrack('pad', ['inputs:', '  - supercollider:', '      source: pad.scd', '      seed: 1', '      duration: 2']);
    writeFileSync(join(root, 'shared/instruments/pad.scd'), 'Out.ar(0, Silent.ar(2));\n');
    writeTrack('outer', ['inputs:', '  - id: k1', '    audio: pad', '    at: 0']);
    expect(await messages()).toContain('audio: names the generator "pad"');
  });

  it('refuses a duplicate id, and accepts entries with no id at all', async () => {
    writeTrack('outer', [
      'inputs:',
      '  - id: k1',
      '    track: inner',
      '    at: 0',
      '  - id: k1',
      '    audio: hit',
      '    at: 0',
      '  - track: inner',
      '    at: 0',
    ]);
    expect(await messages()).toContain('duplicate input id "k1"');
  });

  it('names a track placed inside itself, rather than reporting a cycle', async () => {
    writeTrack('outer', ['inputs:', '  - id: k1', '    track: outer', '    at: 0']);
    const out = await messages();
    expect(out).toContain('input "k1" places this track inside itself');
    expect(out).not.toContain('cycle');
  });

  it('an id-carrying entry closes a containment cycle like any placement', async () => {
    writeTrack('a', ['inputs:', '  - id: k1', '    track: b', '    at: 0']);
    writeTrack('b', ['inputs:', '  - track: a', '    at: 0']);
    expect(await messages()).toContain('track containment cycle: a → b → a');
  });

  it('refuses keys the format does not have — type:, clips:', async () => {
    // Every track is audio and every placement lives in inputs:; the
    // strict schema refuses stray keys rather than ignoring them.
    writeTrack('scratch', ['type: midi', 'inputs: []']);
    expect(await messages()).toContain('Unrecognized key');
    writeTrack('scratch', ['clips:', '  - id: k1', '    source: hit', '    position: 0']);
    expect(await messages()).toContain('Unrecognized key');
  });

  it('a loop on a track still needs every — its length is unknown before it builds', async () => {
    writeTrack('outer', [
      'inputs:',
      '  - id: k1',
      '    track: inner',
      '    anchor: absolute',
      '    at: 0',
      '    duration: 8',
      '    loop:',
      '      fade: 0',
    ]);
    expect(await messages()).toContain('input "k1" loops a track — set loop.every');
  });
});

describe("a song's output (nested-tracks.md §7 chunk 2)", () => {
  const verse = ['inputs:', '  - id: c', '    audio: hit', '    anchor: absolute', '    at: 0', '    duration: 4'];

  beforeEach(async () => {
    createSong(root, 'opener');
    const wavPath = wavFile();
    await importAsset(root, 'opener', wavPath, 'hit');
    rmSync(wavPath);
  });

  it('accepts the output track alone', async () => {
    expect(await messagesOf({ tracks: { verse, master: ['inputs:', '  - track: verse', '    at: 0'] } })).toBe('');
  });

  it('says nothing about an empty output', async () => {
    // An empty output renders as the silence it contains and still
    // carries the song's extent — starting empty is exactly how `field
    // song create` writes it.
    expect(await messagesOf({ tracks: { verse, master: 'name: master\n' } })).toBe('');
  });

  it('says nothing about a non-output track sharing the song with a mix', async () => {
    expect(await messagesOf({ tracks: { verse, bridge: ['inputs:', '  - track: verse', '    at: 0'] } })).toBe('');
  });
});

describe('generative entries (nested-tracks.md §18 step 3)', () => {
  // The deliberate kind inline: the request lives in the entry, the
  // run-recorded state beside the audio under the gen node's name —
  // audio/<name>/variants.yaml with `gen: <name>`.
  const rainPad = ['inputs:', '  - generative:', '      prompt: soft rain over a warm pad', '      bpm: 96', '      duration_seconds: 10'];
  const leaf = (body: string[] = rainPad): CompactTexts => ({ tracks: { 'rain-pad': body } });

  function writeTakes(
    name: string,
    contents: string[],
    opts: { key?: string; keyName?: string; chosen?: number } = {},
  ): void {
    const dir = join(root, `songs/opener.field/audio/${name}`);
    mkdirSync(dir, { recursive: true });
    const rows = contents.map((content, i) => {
      writeFileSync(join(dir, `${i + 1}.wav`), content);
      return (
        `  - file: audio/${name}/${i + 1}.wav\n    model: acestep-v15-turbo\n` +
        `    seed: ${90210 + i}\n    sha256: ${sha256Text(content)}\n` +
        `    generated_at: 2026-08-05T21:00:00.000Z\n`
      );
    });
    writeFileSync(
      join(dir, 'variants.yaml'),
      `${opts.key ?? 'gen'}: ${opts.keyName ?? name}\n` +
        (opts.chosen !== undefined ? `chosen: ${opts.chosen}\n` : '') +
        `variants:\n${rows.join('')}`,
    );
  }

  beforeEach(() => {
    createSong(root, 'opener');
  });

  it('a request with no takes is legal — the shape a project ships in', async () => {
    expect(await messagesOf(leaf())).toBe('');
  });

  it('stitches takes in by gen node name', () => {
    writeTakes('rain-pad', ['take one', 'take two'], { chosen: 1 });
    const { project, song } = compactSong(root, 'opener', leaf());
    expect(project.diagnostics).toEqual([]);
    const takes = song.genTakes.get('rain-pad')!.data;
    expect(takes.variants).toHaveLength(2);
    expect(takes.chosen).toBe(1);
  });

  it('an id keys the takes under <track>-<id>', () => {
    writeTakes('rain-pad-alt', ['take one'], { chosen: 1 });
    const { project, song } = compactSong(
      root,
      'opener',
      leaf(['inputs:', '  - id: alt', '    generative:', '      prompt: soft rain over a warm pad', '      bpm: 96', '      duration_seconds: 10']),
    );
    expect(project.diagnostics).toEqual([]);
    expect(song.genTakes.get('rain-pad-alt')).toBeDefined();
  });

  it('takes with nothing chosen say choose', async () => {
    writeTakes('rain-pad', ['take one']);
    expect(await messagesOf(leaf())).toContain('has takes but no chosen variant yet — field choose opener/rain-pad first');
  });

  it('takes must match their directory', async () => {
    writeTakes('rain-pad', ['take one'], { keyName: 'other-name', chosen: 1 });
    expect(await messagesOf(leaf())).toContain('takes name "other-name" must match the directory audio/rain-pad/');
  });

  it('chosen must name a take that exists', async () => {
    writeTakes('rain-pad', ['take one'], { chosen: 5 });
    expect(await messagesOf(leaf())).toContain('chosen variant 5 does not exist (1 variants)');
  });

  it('a voice entry needs a committed reference recording', async () => {
    const messages = await messagesOf(
      leaf([
        'inputs:',
        '  - generative:',
        '      text: down to the creek',
        '      voice_ref: ghost',
        '      voice_ref_sha256: ' + sha256Text('anything'),
      ]),
    );
    expect(messages).toContain('voice_ref references unknown asset "ghost" — a reference recording is a committed asset');
  });

  it('a chimera recipe is refused at the entry', async () => {
    const messages = await messagesOf(
      leaf([
        'inputs:',
        '  - generative:',
        '      prompt: rain',
        '      text: down to the creek',
        '      bpm: 96',
        '      duration_seconds: 10',
      ]),
    );
    expect(messages).toContain('a recipe carries either `prompt` (music) or `text` (voice), not both');
  });

  it('generative and supercollider entries share the gen namespace', async () => {
    // Both kinds mint gen nodes, so two un-id'd generators in one track
    // collide across kinds — the check reads one namespace, not two.
    const messages = await messagesOf(
      leaf([...rainPad, '  - supercollider:', '      source: kit.scd', '      seed: 1', '      duration: 2']),
    );
    expect(messages).toContain('give each an id so its render has a name of its own');
  });
});

describe('one audio/ directory per name (nested-tracks.md §18 step 3)', () => {
  beforeEach(() => {
    createSong(root, 'opener');
  });

  const genLeaf = ['inputs:', '  - generative:', '      prompt: rain', '      bpm: 96', '      duration_seconds: 10'];

  it('a generative entry may not mint a name an asset holds', async () => {
    const src = sourceFile();
    await importAsset(root, 'opener', src, 'other');
    rmSync(src);
    // Named by hand so the pre-flight cannot refuse it first — this is
    // the check that catches what import could not have seen.
    const messages = await messagesOf({
      tracks: { 'rain-pad': genLeaf },
      assets: [
        'assets:',
        '  - name: rain-pad',
        '    file: audio/other/other.wav',
        `    sha256: ${pinnedSha('opener', 'other')}`,
        `    bytes: ${'not really audio'.length}`,
      ],
    });
    expect(messages).toContain('which the asset "rain-pad" also holds');
  });

  it('import pre-flights against gen node names', async () => {
    writeCompactSong(root, 'opener', { tracks: { 'rain-pad': genLeaf } });
    const src = sourceFile();
    await expect(importAsset(root, 'opener', src, 'rain-pad')).rejects.toThrow("already a generator's name");
    rmSync(src);
  });
});

describe('committedFileResolver: one relation for validate and the graph', () => {
  // Both passes import this one resolver, so the answers below are the
  // answers everywhere — a ref that resolves here tiles in check and
  // plans in build identically, which is the invariant the #58 asset
  // readings lost by existing twice.
  it('resolves ledger names and chosen takes; nothing that renders', async () => {
    createSong(root, 'opener');
    const src = sourceFile();
    await importAsset(root, 'opener', src, 'hit');
    rmSync(src);
    mkdirSync(join(root, 'songs/opener.field/audio/rain-pad'), { recursive: true });
    writeFileSync(join(root, 'songs/opener.field/audio/rain-pad/1.wav'), 'take one');
    writeFileSync(
      join(root, 'songs/opener.field/audio/rain-pad/variants.yaml'),
      `gen: rain-pad\nchosen: 1\nvariants:\n  - file: audio/rain-pad/1.wav\n    model: acestep-v15-turbo\n    seed: 7\n    sha256: ${sha256Text('take one')}\n    generated_at: 2026-08-05T21:00:00.000Z\n`,
    );

    const { project, song } = compactSong(root, 'opener', {
      tracks: {
        vox: 'inputs: []\n',
        'rain-pad': ['inputs:', '  - generative:', '      prompt: rain', '      bpm: 96', '      duration_seconds: 10'],
      },
    });
    const resolve = committedFileResolver(project, song);

    expect(resolve('hit')).toEqual({ base: 'songs/opener.field', file: expect.stringContaining('audio/hit/') });
    expect(resolve('gen:rain-pad')).toEqual({ base: 'songs/opener.field', file: 'audio/rain-pad/1.wav' });
    // A placed track renders; it has no committed bytes to resolve.
    expect(resolve('track:vox')).toBeUndefined();
    expect(resolve('ghost')).toBeUndefined();
  });
});

describe("generative-entry takes carry the same pins a sound's do", () => {
  // The three verification passes sounds get — variant hashes, the
  // voice_ref pin, fmt coverage — reach entry takes too. Each test here
  // fails if its pass reads song.sounds only.
  beforeEach(() => {
    createSong(root, 'opener');
  });

  const leaf: CompactTexts = {
    tracks: { 'rain-pad': ['inputs:', '  - generative:', '      prompt: rain', '      bpm: 96', '      duration_seconds: 10'] },
  };
  const takesPath = () => join(root, 'songs/opener.field/audio/rain-pad/variants.yaml');

  function writeTakes(): void {
    mkdirSync(join(root, 'songs/opener.field/audio/rain-pad'), { recursive: true });
    writeFileSync(join(root, 'songs/opener.field/audio/rain-pad/1.wav'), 'take one');
    writeFileSync(
      takesPath(),
      'gen: rain-pad\nchosen: 1\nvariants:\n' +
        '  - file: audio/rain-pad/1.wav\n    model: acestep-v15-turbo\n    seed: 7\n' +
        `    sha256: ${sha256Text('take one')}\n    generated_at: 2026-08-05T21:00:00.000Z\n`,
    );
  }

  it('flags a tampered take', async () => {
    writeTakes();
    expect(await messagesOf(leaf)).toBe('');
    writeFileSync(join(root, 'songs/opener.field/audio/rain-pad/1.wav'), 'tampered');
    expect(await messagesOf(leaf)).toContain('variant "audio/rain-pad/1.wav" content does not match its recorded sha256');
  });

  it('flags a voice reference that changed under the entry', async () => {
    const src = sourceFile('a voice recording');
    await importAsset(root, 'opener', src, 'ref-voice');
    rmSync(src);
    const messages = await messagesOf({
      tracks: {
        spoken: [
          'inputs:',
          '  - generative:',
          '      text: down to the creek',
          '      voice_ref: ref-voice',
          `      voice_ref_sha256: ${sha256Text('some other recording')}`,
        ],
      },
    });
    expect(messages).toContain('the reference recording changed under the request');
  });

  it('fmt sees a noncanonical takes file', () => {
    writeTakes();
    // chosen: after variants: is valid YAML in the wrong canonical order.
    writeFileSync(takesPath(), readFileSync(takesPath(), 'utf8').replace('gen: rain-pad\nchosen: 1\n', 'chosen: 1\ngen: rain-pad\n'));
    const { project } = compactSong(root, 'opener', leaf);
    expect(project.diagnostics).toEqual([]);
    expect(unformattedFiles(project)).toContain('songs/opener.field/audio/rain-pad/variants.yaml');
  });
});

describe('orphaned takes directories (nested-tracks.md §18 decision 3)', () => {
  // Nothing else opens audio/, so a rename silently strands its takes —
  // model-minutes of them — while check stays green. The scan names the
  // leftover on both sides, which is the parity the decision 3
  // amendment claims.
  beforeEach(() => {
    createSong(root, 'opener');
  });

  function writeOrphanTakes(dir: string, key: string): void {
    const at = join(root, `songs/opener.field/audio/${dir}`);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, '1.wav'), 'stranded take');
    writeFileSync(
      join(at, 'variants.yaml'),
      `${key}: ${dir}\nchosen: 1\nvariants:\n` +
        `  - file: audio/${dir}/1.wav\n    model: acestep-v15-turbo\n    seed: 7\n` +
        `    sha256: ${sha256Text('stranded take')}\n    generated_at: 2026-08-05T21:00:00.000Z\n`,
    );
  }

  it('flags a gen-keyed takes file nothing mints', async () => {
    writeOrphanTakes('ghost', 'gen');
    const messages = (await check(root)).diagnostics.map((d) => d.message).join('\n');
    expect(messages).toContain('no generative request claims audio/ghost/');
  });

  it('says nothing about an asset item directory', async () => {
    const src = sourceFile();
    await importAsset(root, 'opener', src, 'water');
    expect((await check(root)).diagnostics).toEqual([]);
    rmSync(src);
  });
});

describe('import reads the WAV header (multi-rate.md decision 5)', () => {
  beforeEach(() => {
    createSong(root, 'opener');
  });

  function wavSource(rate: number, frames = 4): string {
    const path = join(root, '..', `field-test-hdr-${Date.now()}-${Math.random()}.wav`);
    writeWavFloat32(path, rate, [Float32Array.from({ length: frames }, (_, i) => (i % 2 ? -0.5 : 0.5))]);
    return path;
  }

  const recordOf = (name: string) => join(root, `songs/opener.field/audio/${name}/audio.yaml`);

  it('records the facts in its audio.yaml, verifiable by check', async () => {
    const src = wavSource(48000);
    const result = await importAsset(root, 'opener', src, 'hit');
    rmSync(src);
    expect(result.header?.sampleRate).toBe(48000);
    const record = readFileSync(recordOf('hit'), 'utf8');
    expect(record).toContain('sample_rate: 48000');
    expect(record).toContain('bit_depth: 32');
    expect(record).toContain('channels: 1');
    expect(record).toContain('frames: 4');
    expect((await check(root)).ok).toBe(true);
  });

  it('measures mismatch against the song rate, not the project rate', async () => {
    // A 44.1 kHz song in a 48 kHz project: a 44.1 kHz import matches and
    // sails through, a 48 kHz import is the one that pays conversions at
    // this song's placements and asks first.
    const songPath = join(root, 'songs/opener.field/song.yaml');
    writeFileSync(songPath, readFileSync(songPath, 'utf8').replace('rate: 48000', 'rate: 44100'));
    const matching = wavSource(44100);
    await expect(importAsset(root, 'opener', matching, 'match441')).resolves.toBeDefined();
    rmSync(matching);
    const foreign = wavSource(48000);
    await expect(importAsset(root, 'opener', foreign, 'off48')).rejects.toThrow("48000 Hz against the song's 44100");
    rmSync(foreign);
  });

  it('refuses a rate mismatch until acknowledged, before any write', async () => {
    const src = wavSource(44100);
    await expect(importAsset(root, 'opener', src, 'offrate')).rejects.toThrow("44100 Hz against the song's 48000");
    // Refused before the copy: no folder, no audio.yaml.
    expect(existsSync(join(root, 'songs/opener.field/audio/offrate'))).toBe(false);
    const declined = await importAsset(root, 'opener', src, 'offrate', {
      confirmMismatch: async () => false,
    }).catch((e: Error) => e.message);
    expect(declined).toContain('--allow-mismatch');
    const result = await importAsset(root, 'opener', src, 'offrate', { allowMismatch: true });
    rmSync(src);
    expect(result.header?.sampleRate).toBe(44100);
    expect((await check(root)).ok).toBe(true);
  });

  it('an interactive yes is the other acknowledgement', async () => {
    const src = wavSource(44100);
    const asked: string[] = [];
    const result = await importAsset(root, 'opener', src, 'offrate', {
      confirmMismatch: async (message) => {
        asked.push(message);
        return true;
      },
    });
    rmSync(src);
    expect(result.header?.sampleRate).toBe(44100);
    expect(asked[0]).toContain('placements will pay a conversion');
  });

  it('a .wav that is not a WAV records nothing and says so', async () => {
    const src = sourceFile('not audio at all');
    const result = await importAsset(root, 'opener', src, 'junk');
    rmSync(src);
    expect(result.header).toBeUndefined();
    expect(result.headerProblem).toBeDefined();
    expect(readFileSync(recordOf('junk'), 'utf8')).not.toContain('sample_rate');
    expect((await check(root)).ok).toBe(true);
  });

  it('check flags a hand-edited recorded fact', async () => {
    const src = wavSource(48000);
    await importAsset(root, 'opener', src, 'hit');
    rmSync(src);
    writeFileSync(recordOf('hit'), readFileSync(recordOf('hit'), 'utf8').replace('sample_rate: 48000', 'sample_rate: 44100'));
    const messages = (await check(root)).diagnostics.map((d) => d.message).join('\n');
    expect(messages).toContain('records sample_rate 44100 but the file says 48000');
  });

  it('a header declaring a zero rate records nothing, not a row check rejects', async () => {
    // readWavHeader trusts fmt's sampleRate, so a structurally valid
    // file can declare 0 — and 0 !== the project rate would then ask
    // for a mismatch acknowledgement whose reward is a pin the schema
    // refuses. Semantically impossible facts are a header problem,
    // recorded as nothing.
    const src = wavSource(48000);
    const bytes = readFileSync(src);
    bytes.writeUInt32LE(0, 24); // fmt sampleRate field
    writeFileSync(src, bytes);
    const result = await importAsset(root, 'opener', src, 'zeroed');
    rmSync(src);
    expect(result.header).toBeUndefined();
    expect(result.headerProblem).toContain('sample rate');
    expect(readFileSync(recordOf('zeroed'), 'utf8')).not.toContain('sample_rate: 0');
    expect((await check(root)).ok).toBe(true);
  });

  it('WAV content is sniffed, not the filename', async () => {
    // A real 44.1k WAV named .wave (or nothing) must not bypass the
    // acknowledgement by spelling alone.
    const orig = wavSource(44100);
    const src = orig.replace(/\.wav$/, '.wave');
    renameSync(orig, src);
    await expect(importAsset(root, 'opener', src, 'sneaky')).rejects.toThrow("44100 Hz against the song's 48000");
    const result = await importAsset(root, 'opener', src, 'sneaky', { allowMismatch: true });
    rmSync(src);
    expect(result.header?.sampleRate).toBe(44100);
    expect(readFileSync(recordOf('sneaky'), 'utf8')).toContain('sample_rate: 44100');
  });

  it('WAV facts travel together — a partial row is refused, not skipped', async () => {
    // The verification gate assumes "recorded together or not at all";
    // without the schema enforcing it, a row omitting sample_rate was
    // never checked at all, and the other three could say anything.
    const src = wavSource(48000);
    await importAsset(root, 'opener', src, 'hit');
    rmSync(src);
    const messages = await messagesOf({
      assets: [
        'assets:',
        '  - name: hit',
        '    file: audio/hit/hit.wav',
        `    sha256: ${pinnedSha('opener', 'hit')}`,
        '    bytes: 1',
        '    bit_depth: 32',
        '    channels: 7',
        '    frames: 4',
      ],
    });
    expect(messages).toContain('WAV facts travel together');
  });
});

describe('record entries (recording.md §3–§4)', () => {
  // The generative pattern with a human where the model was: the entry
  // is bare `- record:`, the takes beside the audio under the record
  // node's name — audio/<name>/takes.yaml with `record: <name>` — and
  // the bytes pin in the ledger rather than in the row.
  let texts: CompactTexts;

  function writeVox(lines: string[] = ['  - record:']): void {
    texts.tracks = { ...texts.tracks, vox: ['inputs:', ...lines] };
  }

  function writeTakes(
    node: string,
    assets: string[],
    opts: { key?: string; keyName?: string; chosen?: string | null; ledger?: boolean } = {},
  ): void {
    const dir = join(root, `songs/opener.field/audio/${node}`);
    mkdirSync(dir, { recursive: true });
    const rows = assets.map((asset) => {
      writeWavFloat32(join(dir, `${asset}.wav`), 48000, [new Float32Array(480)]);
      return (
        `  - asset: ${asset}\n    started_at_samples: 24000\n    latency: 0\n` +
        `    device: Apollo Twin X\n    input: 1\n    recorded_at: 2026-09-07T10:00:00.000-04:00\n`
      );
    });
    const chosen = opts.chosen === null ? undefined : (opts.chosen ?? assets[0]);
    writeFileSync(
      join(dir, 'takes.yaml'),
      `${opts.key ?? 'record'}: ${opts.keyName ?? node}\n` +
        (chosen !== undefined ? `chosen: ${chosen}\n` : '') +
        `takes:\n${rows.join('')}`,
    );
    if (opts.ledger !== false) {
      const ledger = assets
        .map((asset) => {
          const file = `audio/${node}/${asset}.wav`;
          const bytes = readFileSync(join(root, 'songs/opener.field', file));
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          return (
            `  - name: ${asset}\n    file: ${file}\n    sha256: ${sha256}\n` +
            `    bytes: ${bytes.length}\n    sample_rate: 48000\n    bit_depth: 32\n` +
            `    channels: 1\n    frames: 480\n`
          );
        })
        .join('');
      texts.assets = `assets:\n${ledger}`;
    }
  }

  const loaded = () => compactSong(root, 'opener', texts);
  const diagnostics = (): string[] => loaded().project.diagnostics.map((d) => `${d.severity ?? 'error'}: ${d.message}`);

  beforeEach(() => {
    createSong(root, 'opener');
    texts = { tracks: { vox: 'inputs: []\n' } };
  });

  it("reports an instrument whose knob file fails its schema, as the take's render would", () => {
    texts.tracks = { vox: ['instrument: pad', 'inputs:', '  - record:'] };
    writeFileSync(join(root, 'shared/instruments/pad.scd'), 'Out.ar(0, Silent.ar(2));\n');
    writeFileSync(join(root, 'shared/instruments/pad.knobs.yaml'), 'knobs:\n  - { name: cutoff, cc: 64 }\n');
    expect(diagnostics().join('\n')).toContain('shared/instruments/pad.knobs.yaml: knobs.0.cc: cutoff: cc 64 is the sustain pedal');
    writeFileSync(join(root, 'shared/instruments/pad.knobs.yaml'), 'knobs:\n  - { name: cutoff, cc: 74 }\n');
    expect(diagnostics().filter((d) => d.includes('knobs'))).toEqual([]);
  });

  it('a bare `- record:` is the spelling, and no takes yet is a warning, not a gate', () => {
    writeVox();
    const { song } = loaded();
    expect(song.tracks.find((t) => t.data.name === 'vox')!.data.inputs[0]!.record).toEqual({});
    expect(diagnostics()).toEqual(['warning: input 1 ("record") has no takes yet — field record opener/track:vox']);
  });

  it('stitches takes in by record node name, chosen included', () => {
    writeVox();
    writeTakes('vox', ['take-20260907-100000', 'take-20260907-100100'], { chosen: 'take-20260907-100100' });
    const { project, song } = loaded();
    expect(project.diagnostics).toEqual([]);
    const takes = song.recordTakes.get('vox')!.data;
    expect(takes.takes.map((t) => t.asset)).toEqual(['take-20260907-100000', 'take-20260907-100100']);
    expect(takes.chosen).toBe('take-20260907-100100');
    // The resolver arm: a record ref answers with the chosen take's ledger file.
    const resolve = committedFileResolver(project, song);
    expect(resolve('record:vox')).toEqual({
      base: 'songs/opener.field',
      file: 'audio/vox/take-20260907-100100.wav',
    });
  });

  it('an entry with an id mints <track>-<id>, like a generator', () => {
    writeVox(['  - id: v2', '    record:']);
    writeTakes('vox-v2', ['take-20260907-100000']);
    const { project, song } = loaded();
    expect(project.diagnostics).toEqual([]);
    expect(song.recordTakes.has('vox-v2')).toBe(true);
  });

  it('takes with none chosen is the hand-edit case and holds the gate', () => {
    writeVox();
    writeTakes('vox', ['take-20260907-100000'], { chosen: null });
    expect(diagnostics()).toEqual([
      'error: input 1 ("record") has takes but none chosen — field choose opener/vox --take <name> first',
    ]);
  });

  it('diagnoses a chosen take that is not a row, and a row whose asset is not in the ledger', () => {
    writeVox();
    writeTakes('vox', ['take-20260907-100000'], { chosen: 'take-20260907-999999' });
    expect(diagnostics()).toContain('error: chosen take "take-20260907-999999" is not one of the takes');
    writeTakes('vox', ['take-20260907-100000'], { ledger: false });
    texts.assets = 'assets: []\n';
    expect(diagnostics()).toContain(
      'error: take "take-20260907-100000" is not in the ledger — recorded audio pins in assets.yaml (recording.md §3)',
    );
  });

  it('a take whose bytes live outside audio/<node>/ is diagnosed against the takes file', () => {
    writeVox();
    writeTakes('vox', ['take-20260907-100000']);
    texts.assets = (texts.assets as string).replace('file: audio/vox/', 'file: audio/elsewhere/');
    mkdirSync(join(root, 'songs/opener.field/audio/elsewhere'), { recursive: true });
    renameSync(
      join(root, 'songs/opener.field/audio/vox/take-20260907-100000.wav'),
      join(root, 'songs/opener.field/audio/elsewhere/take-20260907-100000.wav'),
    );
    expect(diagnostics()).toContain(
      'error: take "take-20260907-100000" must live in audio/vox/: the ledger has it at audio/elsewhere/take-20260907-100000.wav',
    );
  });

  it('a takes file that names another node, or a directory no entry claims, is a rename left behind', () => {
    writeVox();
    writeTakes('vox', ['take-20260907-100000'], { keyName: 'lead' });
    expect(diagnostics()).toContain('error: takes name "lead" must match the directory audio/vox/');
    writeTakes('vox', ['take-20260907-100000']);
    writeVox(['  - audio: take-20260907-100000']); // the entry went away; the takes did not
    expect(diagnostics()).toContain(
      'error: no record entry claims audio/vox/ — a renamed track or id leaves its takes behind; ' +
        'rename the directory (and its record: key) to follow, or add `- record:` back to the track',
    );
  });

  it('a record entry does not loop, plays nothing else, and claims the song namespace', async () => {
    writeVox(['  - record:', '    loop:', '      every: [1]']);
    expect(diagnostics().join('\n')).toContain('a record entry does not loop');
    writeVox(['  - record:', '    audio: tone']);
    expect(diagnostics().join('\n')).toContain('an entry plays exactly one thing');
    // The record node's name may not also be an asset's: both claim audio/vox/.
    writeCompactSong(root, 'opener', { tracks: { vox: ['inputs:', '  - record:'] } });
    const src = join(root, '..', `field-record-ns-${Math.random()}.wav`);
    writeWavFloat32(src, 48000, [new Float32Array(480)]);
    await expect(importAsset(root, 'opener', src, 'vox')).rejects.toThrow('already a generator');
    rmSync(src);
  });

  it('the takes file is formatted canonically, like every other file', () => {
    writeVox();
    writeTakes('vox', ['take-20260907-100000']);
    const takesPath = join(root, 'songs/opener.field/audio/vox/takes.yaml');
    // chosen: after takes: is valid YAML in the wrong canonical order.
    const text = readFileSync(takesPath, 'utf8');
    writeFileSync(takesPath, text.replace(/^chosen: (.*)\n/m, '') + 'chosen: take-20260907-100000\n');
    expect(unformattedFiles(loaded().project)).toContain('songs/opener.field/audio/vox/takes.yaml');
  });
});
