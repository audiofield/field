import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GeneratorRunner } from '../graph/build.js';
import { scaffoldSong } from './create.js';
import {
  exportBaseName,
  exportLabels,
  homeRelative,
  nextVersion,
  writeVersion,
} from './export.js';
import { importAsset } from './import.js';
import { readWavHeader, writeWavFloat32 } from '../audio/wav.js';
import { init } from './init.js';

// Export is a copy with a readable name and a version number, so the
// tests are about the name, which files land, and — most of all — that
// nothing already on the destination is ever lost.

let root: string;
let dest: string;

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

const writeTrack = (name: string, yaml: string) => {
  mkdirSync(join(root, 'songs/creek/tracks'), { recursive: true });
  writeFileSync(join(root, `songs/creek/tracks/${name}.yaml`), yaml);
};

const eqYaml = (name: string, frequency = 700) =>
  [
    `name: ${name}`,
    'inserts:',
    '  - effect: eq',
    '    bands:',
    '      - type: lowpass',
    `        frequency: ${frequency}`,
    'inputs:',
    '  - audio: pad',
    '',
  ].join('\n');

// Output tracks the input *and* the spec, so a parameter edit moves the
// output hash the way a real render would. (Copying the input straight
// through would make a sample-rate change produce identical bytes, which
// the export's own unchanged-detection would then correctly ignore —
// hiding the versioning being tested.)
const runner: GeneratorRunner = async (node, inputPaths, outputPath) => {
  const input = inputPaths.length > 0 ? readFileSync(inputPaths[0]!) : Buffer.alloc(0);
  writeFileSync(outputPath, Buffer.concat([input, Buffer.from(JSON.stringify(node.spec))]));
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'field-export-'));
  // Never the real Desktop: every test passes an explicit --to.
  dest = mkdtempSync(join(tmpdir(), 'field-export-dest-'));
  init({ dir: root, name: 'test-album' });
  scaffoldSong(root, 'creek');
  const src = join(root, '..', `field-export-src-${Math.random()}.wav`);
  writeWav(src);
  await importAsset(root, 'creek', src, 'pad');
  rmSync(src);
  writeTrack('pad-eq', eqYaml('pad-eq'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(dest, { recursive: true, force: true });
});

describe('exportBaseName', () => {
  it('flattens the whole label, minus the songs/ prefix', () => {
    expect(exportBaseName('//songs/creek/mix:main')).toBe('creek-mix-main');
    expect(exportBaseName('//songs/creek/track:drums')).toBe('creek-track-drums');
    expect(exportBaseName('//songs/creek/gen:still-water-keys')).toBe(
      'creek-gen-still-water-keys',
    );
  });

  it('keeps shared material on its shelf', () => {
    expect(exportBaseName('//shared/asset:water')).toBe('shared-asset-water');
  });

  it('distinguishes a track from a gen node of the same name', () => {
    // The reason the name is long: a leaf track and the gen node it
    // carries legally share a name, and they are different renders.
    expect(exportBaseName('//songs/creek/track:pad')).not.toBe(
      exportBaseName('//songs/creek/gen:pad'),
    );
  });
});

describe('nextVersion', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'field-version-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('starts at 1 in an empty directory', () => {
    expect(nextVersion(dir, 'creek-mix-main', '.wav')).toBe(1);
  });

  it('counts past the highest, and past gaps', () => {
    writeFileSync(join(dir, 'creek-mix-main-v1.wav'), 'a');
    writeFileSync(join(dir, 'creek-mix-main-v3.wav'), 'b'); // v2 was thrown away
    expect(nextVersion(dir, 'creek-mix-main', '.wav')).toBe(4);
  });

  it('ignores other exports, other extensions, and near-misses', () => {
    writeFileSync(join(dir, 'creek-mix-bed-v9.wav'), 'a');
    writeFileSync(join(dir, 'creek-mix-main-v9.aiff'), 'b');
    writeFileSync(join(dir, 'creek-mix-main-v9.wav.bak'), 'c');
    writeFileSync(join(dir, 'creek-mix-main-vX.wav'), 'd');
    writeFileSync(join(dir, 'my-creek-mix-main-v9.wav'), 'e');
    expect(nextVersion(dir, 'creek-mix-main', '.wav')).toBe(1);
  });
});

describe('writeVersion', () => {
  let dir: string;
  let source: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'field-write-'));
    source = join(dir, 'source.bin');
    writeFileSync(source, 'ours');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('takes the next free number rather than overwriting an occupied one', () => {
    writeFileSync(join(dir, 'creek-mix-main-v3.wav'), 'theirs');
    const written = writeVersion(source, dir, 'creek-mix-main', 3, '.wav');
    expect(written.version).toBe(4);
    expect(readFileSync(join(dir, 'creek-mix-main-v3.wav'), 'utf8')).toBe('theirs');
    expect(readFileSync(written.path, 'utf8')).toBe('ours');
  });

  it('leaves no temp file behind', () => {
    writeVersion(source, dir, 'creek-mix-main', 1, '.wav');
    expect(readdirSync(dir).filter((f) => f.includes('.part-'))).toEqual([]);
  });

  it('links into place, so a version is complete or absent', () => {
    // The copy lands on a temp name first; nothing under the versioned
    // name is ever half-written, which matters because a truncated
    // version could never be replaced (nothing overwrites) and would
    // stay "newest and different" forever.
    const written = writeVersion(source, dir, 'creek-mix-main', 1, '.wav');
    expect(statSync(written.path).size).toBe(statSync(source).size);
  });
});

describe('homeRelative', () => {
  it('abbreviates $HOME and only $HOME', () => {
    // The separator is explicit, so each case means the same on every host.
    expect(homeRelative('/Users/justin/Desktop/creek-mix-main-v1.wav', '/Users/justin', '/')).toBe(
      '~/Desktop/creek-mix-main-v1.wav',
    );
    expect(homeRelative('/Users/justin', '/Users/justin', '/')).toBe('~');
    // A sibling whose name merely starts with the home path is not home.
    expect(homeRelative('/Users/justinx/Desktop', '/Users/justin', '/')).toBe('/Users/justinx/Desktop');
    expect(homeRelative('/tmp/elsewhere.wav', '/Users/justin', '/')).toBe('/tmp/elsewhere.wav');
    // POSIX paths keep their case.
    expect(homeRelative('/users/justin/Desktop', '/Users/justin', '/')).toBe('/users/justin/Desktop');
    // With Windows' separator (windows-portability.md §7.2).
    expect(homeRelative('C:\\Users\\justin\\Desktop\\creek-mix-main-v1.wav', 'C:\\Users\\justin', '\\')).toBe(
      '~\\Desktop\\creek-mix-main-v1.wav',
    );
    expect(homeRelative('C:\\Users\\justinx\\Desktop', 'C:\\Users\\justin', '\\')).toBe('C:\\Users\\justinx\\Desktop');
    // Windows paths compare without regard to case, and print as given.
    expect(homeRelative('c:\\users\\justin\\Music', 'C:\\Users\\justin', '\\')).toBe('~\\Music');
  });
});

describe('exportLabels', () => {
  it('copies the built artifact as v1', async () => {
    const results = await exportLabels(root, ['//songs/creek/track:pad-eq'], {
      to: dest,
      runner,
    });
    expect(results).toHaveLength(1);
    expect(results[0]!.to).toBe(join(dest, 'creek-track-pad-eq-v1.wav'));
    expect(results[0]!.version).toBe(1);
    expect(results[0]!.unchanged).toBe(false);
    expect(readFileSync(results[0]!.to)).toEqual(readFileSync(results[0]!.from));
  });

  it('exports what was asked for, not what the build had to make', async () => {
    // The rule depends on the asset, so `field build` prints two labels.
    // Exporting must still put exactly one file on the Desktop.
    await exportLabels(root, ['//songs/creek/track:pad-eq'], { to: dest, runner });
    expect(readdirSync(dest)).toEqual(['creek-track-pad-eq-v1.wav']);
  });

  it('exports committed sources too, straight from the song', async () => {
    const [asset] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    expect(asset!.to).toBe(join(dest, 'creek-asset-pad-v1.wav'));
    expect(asset!.from).toBe(join(root, 'songs/creek/audio/pad/pad.wav'));
  });

  it('a changed mix becomes the next version, and the old one survives', async () => {
    const [v1] = await exportLabels(root, ['//songs/creek/track:pad-eq'], {
      to: dest,
      runner,
    });
    const before = readFileSync(v1!.to);

    writeTrack('pad-eq', eqYaml('pad-eq', 400)); // a real change
    const [v2] = await exportLabels(root, ['//songs/creek/track:pad-eq'], {
      to: dest,
      runner,
    });

    expect(v2!.version).toBe(2);
    expect(v2!.to).toBe(join(dest, 'creek-track-pad-eq-v2.wav'));
    expect(readdirSync(dest).sort()).toEqual([
      'creek-track-pad-eq-v1.wav',
      'creek-track-pad-eq-v2.wav',
    ]);
    // The point of the whole design: v1 is byte-for-byte what it was.
    expect(readFileSync(v1!.to)).toEqual(before);
  });

  it('re-exporting an unchanged mix mints nothing and names the version that stands', async () => {
    await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    const [again] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });

    expect(again!.unchanged).toBe(true);
    expect(again!.version).toBe(1);
    expect(again!.to).toBe(join(dest, 'creek-asset-pad-v1.wav'));
    expect(readdirSync(dest)).toHaveLength(1);
  });

  it('recognizes a change undone as the older version it matches', async () => {
    // v1, a change exported as v2, then the change undone: these bytes
    // are v1 again. Filing them as v3 would bury that, and the newest
    // version on the disk would no longer be what you just built — the
    // one case where a silent no-op would mislead, so the caller can see
    // both numbers.
    await exportLabels(root, ['//songs/creek/track:pad-eq'], { to: dest, runner });
    writeTrack('pad-eq', eqYaml('pad-eq', 400));
    await exportLabels(root, ['//songs/creek/track:pad-eq'], { to: dest, runner });
    writeTrack('pad-eq', eqYaml('pad-eq', 700)); // back to v1

    const [third] = await exportLabels(root, ['//songs/creek/track:pad-eq'], {
      to: dest,
      runner,
    });

    expect(third!.unchanged).toBe(true);
    expect(third!.version).toBe(1); // the version these bytes already are
    expect(third!.newest).toBe(2); // and the one that is still newest
    expect(third!.to).toBe(join(dest, 'creek-track-pad-eq-v1.wav'));
    expect(readdirSync(dest)).toHaveLength(2); // nothing minted
  });

  it('matching the newest version is not a revert', async () => {
    await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    const [again] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    expect(again!.unchanged).toBe(true);
    expect(again!.version).toBe(again!.newest); // same number: nothing to warn about
  });

  it('finds an identical older version even when a same-size one is newer', async () => {
    // The size pre-filter must not be able to end the search early: v2
    // has v1's exact length and different content, and v1 is still the
    // match.
    const [v1] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    const sameSize = Buffer.from(readFileSync(v1!.to));
    sameSize[sameSize.length - 1] = sameSize[sameSize.length - 1]! ^ 0xff;
    writeFileSync(join(dest, 'creek-asset-pad-v2.wav'), sameSize);

    const [third] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    expect(third!.unchanged).toBe(true);
    expect(third!.version).toBe(1);
    expect(third!.newest).toBe(2);
  });

  it('never touches a file it did not write', async () => {
    // Someone's own work, sitting on the Desktop under a name in the
    // family. Export must leave it exactly as it found it.
    const theirs = join(dest, 'creek-track-pad-eq-v1.wav');
    writeFileSync(theirs, 'a mix I bounced by hand');
    await exportLabels(root, ['//songs/creek/track:pad-eq'], { to: dest, runner });
    expect(readFileSync(theirs, 'utf8')).toBe('a mix I bounced by hand');
    expect(readdirSync(dest).sort()).toEqual([
      'creek-track-pad-eq-v1.wav',
      'creek-track-pad-eq-v2.wav',
    ]);
  });

  it('never writes through a name that differs only in case (#39 P1)', async () => {
    // On APFS `Creek-Asset-Pad-v1.wav` and `creek-asset-pad-v1.wav`
    // are one file, so copying to the lowercase name replaces their
    // bytes *under their filename* — a directory listing does not even
    // change. Their file must survive untouched.
    const theirs = join(dest, 'Creek-Asset-Pad-v1.wav');
    writeFileSync(theirs, 'a mix I bounced by hand');

    const [result] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });

    expect(readFileSync(theirs, 'utf8')).toBe('a mix I bounced by hand');
    expect(result!.version).toBe(2); // their v1 counts, whatever its case
    expect(result!.to).toBe(join(dest, 'creek-asset-pad-v2.wav'));
  });

  it('counts case-differing versions when numbering, so a new export is newest', async () => {
    // Their v5, spelled differently. The link guard alone would still
    // protect the file — v1 is free, so nothing collides — but we would
    // write a "v1" that is newer in time than their v5, and every later
    // comparison would read the family backwards.
    writeFileSync(join(dest, 'Creek-Asset-Pad-v5.wav'), 'their fifth bounce');
    const [result] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    expect(result!.version).toBe(6);
    expect(readFileSync(join(dest, 'Creek-Asset-Pad-v5.wav'), 'utf8')).toBe('their fifth bounce');
  });

  it('refuses to export a committed source whose bytes drifted (#39 P2)', async () => {
    await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    // A bounce written over the asset without re-importing: the declared
    // hash still describes the old bytes, and the build only verifies a
    // committed file when it consumes it as an input. Exporting it as
    // `current` would put different audio on the Desktop under a name
    // that says it matches the project.
    writeFileSync(join(root, 'songs/creek/audio/pad/pad.wav'), 'different audio entirely');

    await expect(
      exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner }),
    ).rejects.toThrow('refusing to export');
    expect(readdirSync(dest)).toHaveLength(1); // v1 stands, nothing minted
  });

  it('a refusal anywhere in the run writes nothing at all (#39 P3)', async () => {
    // The first label is fine and the second has drifted. If the check
    // ran per item inside the write loop, the first file would land and
    // then the run would throw — a file on the Desktop with only an
    // error on screen, so what you can see disagrees with what you were
    // told. Both labels are committed sources, and `aaa` sorts first so
    // the good one is genuinely reached first.
    const src = join(root, '..', `field-export-two-${Math.random()}.wav`);
    writeWav(src);
    await importAsset(root, 'creek', src, 'aaa-first');
    rmSync(src);
    writeFileSync(join(root, 'songs/creek/audio/pad/pad.wav'), 'drifted after import');

    await expect(
      exportLabels(root, ['//songs/creek/asset:aaa-first', '//songs/creek/asset:pad'], {
        to: dest,
        runner,
      }),
    ).rejects.toThrow('refusing to export');
    expect(readdirSync(dest)).toEqual([]);
  });

  it('refuses a destination that does not exist rather than creating one', async () => {
    await expect(
      exportLabels(root, ['//songs/creek/asset:pad'], { to: join(dest, 'Desktps'), runner }),
    ).rejects.toThrow('no such directory');
  });

  it('errors on a pattern that matches nothing', async () => {
    await expect(exportLabels(root, ['//nowhere/...'], { to: dest, runner })).rejects.toThrow(
      'matched no labels',
    );
  });
});

describe('delivery formatting (multi-rate.md decision 1)', () => {
  // Conversion happens on the way out, through the daemon's normalize op
  // — the same op a `normalize` sound drove, which is what lets loop-cd
  // retire into an export invocation. Real daemon, no stub runner: the
  // bytes are the claim.

  it('converts on the way out, naming the delivered format', async () => {
    const [result] = await exportLabels(root, ['//songs/creek/asset:pad'], {
      to: dest,
      rate: 44100,
    });
    expect(result!.to.endsWith('creek-asset-pad.44100-16-v1.wav')).toBe(true);
    const header = readWavHeader(result!.to);
    expect(header.sampleRate).toBe(44100);
    expect(header.bitsPerSample).toBe(16); // defaulted from the 16-bit source
    expect(header.format).toBe(1); // integer PCM, as normalize always wrote
  });

  it('is bit-identical to the normalize op it drives', async () => {
    // The def-of-done claim: the export produces the file loop-cd used
    // to describe. Same source, same rate and depth, one through the
    // daemon op directly, one through the flags — same bytes. (This
    // compared against a `type: normalize` *sound* until that type
    // retired with step 3; the op is the reference now, which is the
    // same DSP the sound always named.)
    const { renderInsertChain } = await import('../audio/render-daemon.js');
    const reference = join(dest, 'reference.wav');
    await renderInsertChain({
      op: 'normalize',
      input: join(root, 'songs/creek/audio/pad/pad.wav'),
      output: reference,
      sample_rate: 44100,
      bit_depth: 16,
    });
    const [result] = await exportLabels(root, ['//songs/creek/asset:pad'], {
      to: dest,
      rate: 44100,
      bitDepth: 16,
    });
    expect(readFileSync(result!.to).equals(readFileSync(reference))).toBe(true);
  });

  it('converted exports version apart from plain ones, and deterministically', async () => {
    const [plain] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    expect(plain!.to.endsWith('creek-asset-pad-v1.wav')).toBe(true);
    const [converted] = await exportLabels(root, ['//songs/creek/asset:pad'], {
      to: dest,
      rate: 44100,
    });
    expect(converted!.to.endsWith('creek-asset-pad.44100-16-v1.wav')).toBe(true);
    expect(converted!.unchanged).toBe(false);
    // The resampler is deterministic (normalize-properties), so exporting
    // again is `current`, not a v2 — and the plain family is untouched.
    const [again] = await exportLabels(root, ['//songs/creek/asset:pad'], {
      to: dest,
      rate: 44100,
    });
    expect(again!.unchanged).toBe(true);
    expect(again!.version).toBe(1);
    // `from` outlives the call even when the delivered bytes came from
    // the conversion scratch (#108 review): it names the source
    // artifact, and the converted bytes are at `to`.
    expect(statSync(again!.from).isFile()).toBe(true);
    const [plainAgain] = await exportLabels(root, ['//songs/creek/asset:pad'], { to: dest, runner });
    expect(plainAgain!.unchanged).toBe(true);
    expect(plainAgain!.version).toBe(1);
  });

  it('refuses --rate alone on a float source, which has no depth of its own', async () => {
    // Everything Field renders is float32; int32 is the same width in a
    // different encoding, not "the source's own value" (#108 review).
    const src = join(root, '..', `field-export-f32-${Math.random()}.wav`);
    writeWavFloat32(src, 48000, [Float32Array.from([0.5, -0.5])]);
    await importAsset(root, 'creek', src, 'floaty');
    rmSync(src);
    await expect(
      exportLabels(root, ['//songs/creek/asset:floaty'], { to: dest, rate: 44100 }),
    ).rejects.toThrow('float — conversion writes integer PCM');
    const [ok] = await exportLabels(root, ['//songs/creek/asset:floaty'], {
      to: dest,
      rate: 44100,
      bitDepth: 16,
    });
    expect(ok!.to.endsWith('creek-asset-floaty.44100-16-v1.wav')).toBe(true);
  });

  it('converts a WAV the ledger holds under another extension', async () => {
    // Import sniffs content, so a .wave asset is fully supported — the
    // convert guard must not re-introduce the filename gate (#108 review).
    const src = join(root, '..', `field-export-wave-${Math.random()}.wave`);
    writeWav(src);
    await importAsset(root, 'creek', src, 'wavey');
    rmSync(src);
    const [result] = await exportLabels(root, ['//songs/creek/asset:wavey'], {
      to: dest,
      rate: 44100,
    });
    expect(readWavHeader(result!.to).sampleRate).toBe(44100);
    expect(result!.to.endsWith('creek-asset-wavey.44100-16-v1.wav')).toBe(true);
  });
});
