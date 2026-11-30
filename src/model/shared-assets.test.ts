import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildLabels, queryDeps } from '../commands/build.js';
import { check } from '../commands/check.js';
import { createSong } from '../commands/create.js';
import { init } from '../commands/init.js';
import { loadProject } from '../model/project.js';
import type { GeneratorRunner } from '../graph/build.js';
import { compactSong, writeCompactSong } from '../testing/compact-song.js';

// The shared scope end to end (project-layout.md §1.5–1.6):
// shared/assets.yaml pins committed material, //shared/asset:<name> is
// the one cross-scope reference clips may make, and visibility is
// enforced — a bare name can only mean the song's own ledger.
//
// A song package keeps a //shared/asset: placement as a part holding its
// entry (song-packages.md §9.17). The references are read in memory, from
// the song's compact track files, and the one test that builds writes
// the package.

// A frame at 48 kHz, in flicks.
const FLICKS_PER_FRAME = 14700;

let root: string;

// A tiny valid 48 kHz 16-bit mono WAV (100 samples of silence).
function wavBytes(): Buffer {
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
  return Buffer.concat([header, data]);
}

const clipTrack = (sourceRef: string) =>
  [
    'name: drums',
    'inputs:',
    '  - id: c1',
    `    audio: ${sourceRef}`,
    '    anchor: absolute',
    '    at: 0',
    '    duration: 100',
    '',
  ].join('\n');

function sha256OfBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-shared-'));
  init({ dir: root, name: 'test-album' });
  createSong(root, 'creek');
  const wav = wavBytes();
  writeFileSync(join(root, 'shared/samples/rain.wav'), wav);
  writeFileSync(
    join(root, 'shared/assets.yaml'),
    `assets:\n  - name: rain\n    file: samples/rain.wav\n` +
      `    sha256: ${sha256OfBytes(wav)}\n    bytes: ${wav.length}\n`,
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('the shared ledger', () => {
  it('loads, validates, and hash-verifies against the shared scope root', async () => {
    const project = loadProject(root);
    expect(project.diagnostics).toEqual([]);
    expect(project.shared!.data.assets[0]!.name).toBe('rain');
    expect((await check(root)).diagnostics).toEqual([]);
  });

  it('diagnoses dangling files and content drift', async () => {
    writeFileSync(
      join(root, 'shared/assets.yaml'),
      'assets:\n  - name: ghost\n    file: samples/ghost.wav\n' +
        `    sha256: ${'deadbeef'.repeat(8)}\n    bytes: 1\n`,
    );
    expect(loadProject(root).diagnostics.some((d) => d.message.includes('file not found'))).toBe(
      true,
    );

    writeFileSync(join(root, 'shared/samples/rain.wav'), 'tampered longer than before');
    const wav = wavBytes();
    writeFileSync(
      join(root, 'shared/assets.yaml'),
      `assets:\n  - name: rain\n    file: samples/rain.wav\n` +
        `    sha256: ${sha256OfBytes(wav)}\n    bytes: ${wav.length}\n`,
    );
    expect(
      (await check(root)).diagnostics.some((d) => d.message.includes('bytes on disk')),
    ).toBe(true);
  });
});

// The diagnostics of the song with drums as the lines give it, read
// without writing it.
const drums = (yaml: string) => compactSong(root, 'creek', { tracks: { drums: yaml } }).project.diagnostics;

describe('cross-scope clip references', () => {
  it('a clip plays a shared asset through the full label, wired into the graph', async () => {
    expect(drums(clipTrack('//shared/asset:rain'))).toEqual([]);

    // The package holds the placement as a part holding the entry, which
    // reads back as the same entry.
    writeCompactSong(root, 'creek', { tracks: { drums: clipTrack('//shared/asset:rain') } });
    expect(loadProject(root).diagnostics).toEqual([]);
    const part = join(root, 'songs/creek.field/tracks/drums/parts/drums-1.yaml');
    expect(parse(readFileSync(part, 'utf8'))).toEqual({
      at: 0,
      duration: 100 * FLICKS_PER_FRAME,
      entry: { id: 'c1', audio: '//shared/asset:rain', anchor: 'absolute', at: 0, duration: 100 },
    });
    const drumsTrack = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'drums')!;
    expect(drumsTrack.data.inputs).toEqual(compactSong(root, 'creek', { tracks: { drums: clipTrack('//shared/asset:rain') } }).song.tracks.find((t) => t.data.name === 'drums')!.data.inputs);
    expect(queryDeps(root, 'deps(//songs/creek/track:drums)')).toEqual([
      '//shared/asset:rain',
      '//songs/creek/track:drums',
    ]);

    const runs: string[] = [];
    const runner: GeneratorRunner = async (node, inputPaths, outputPath) => {
      runs.push(node.label.name);
      // The stem's input path resolves into shared/.
      expect(inputPaths[0]).toBe(join(root, 'shared/samples/rain.wav'));
      writeFileSync(outputPath, 'out');
    };
    await buildLabels(root, ['//songs/creek/track:drums'], runner);
    expect(runs).toEqual(['drums']);
    // The build carries the shared file into the package under its hash,
    // for the Field app to play, and the part names it.
    const key = sha256OfBytes(wavBytes());
    expect(readFileSync(join(root, `songs/creek.field/renders/${key}.wav`))).toEqual(wavBytes());
    expect(parse(readFileSync(part, 'utf8'))).toMatchObject({ render: key, at: 0, duration: 100 * FLICKS_PER_FRAME });
    expect(loadProject(root).diagnostics).toEqual([]);
  });

  it('unknown shared assets are diagnosed by name', () => {
    expect(
      drums(clipTrack('//shared/asset:ghost')).some((d) =>
        d.message.includes('references unknown shared asset "ghost"'),
      ),
    ).toBe(true);
  });

  it('no spelling reaches another song: only bare names and //shared/asset:', () => {
    createSong(root, 'opener');
    // Rejected at the schema layer — the ref shape admits the song's own
    // names (bare or track:) and the one cross-scope spelling, //shared/asset:.
    expect(
      drums(clipTrack('//songs/opener/asset:borrowed')).some((d) =>
        d.message.includes('must be a name in the song or //shared/asset:<name>'),
      ),
    ).toBe(true);
  });

  it('shared sources loop-tile at their own length', async () => {
    const diagnostics = drums(
      [
        'name: drums',
        'inputs:',
        '  - id: c1',
        '    audio: //shared/asset:rain',
        '    anchor: absolute',
        '    at: 0',
        '    duration: 300',
        '    loop:',
        '      enabled: true',
        '      fade: 0',
        '',
      ].join('\n'),
    );
    // Tiling at source length needs the shared file's frame count; a
    // diagnostic-free load proves the lookup crossed the scope.
    expect(diagnostics).toEqual([]);
  });
});


