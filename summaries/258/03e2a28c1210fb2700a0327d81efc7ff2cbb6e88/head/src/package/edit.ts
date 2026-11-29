import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { SONG_OUTPUT_NAME } from '../labels.js';
import type { WavHeader } from '../audio/wav.js';
import type { Insert } from '../schema/index.js';
import { importRecordText, insertRecordText, yamlText } from './write.js';

// The edits Field makes to a song package in place (song-packages.md
// §9.4 step 3), each writing the few files it changes and nothing else,
// so what the app wrote around them stays as it was.

const readMap = (path: string): Record<string, unknown> => {
  if (!existsSync(path)) return {};
  const value: unknown = parseDocument(readFileSync(path, 'utf8')).toJS();
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
};

const positions = (dir: string): number[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.yaml') && !f.startsWith('.'))
        .map((f) => readMap(join(dir, f))['position'])
        .filter((p): p is number => typeof p === 'number' && Number.isFinite(p))
    : [];

// A new track: its folder, and a lane at the end of the output's, as the
// app adds a track.
export function addPackageTrack(songDir: string, name: string): string {
  const folder = join(songDir, 'tracks', name);
  if (existsSync(folder)) throw new Error(`track "${name}" already exists`);
  const lanes = join(songDir, 'tracks', SONG_OUTPUT_NAME, 'inputs');
  const position = Math.max(0, ...positions(lanes)) + 1;
  const count = existsSync(lanes) ? readdirSync(lanes).filter((f) => f.endsWith('.yaml')).length : 0;
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'track.yaml'), `name: ${name}\n`);
  mkdirSync(lanes, { recursive: true });
  writeFileSync(join(lanes, `${name}.yaml`), `position: ${position}\nnumber: ${count + 1}\n`);
  return join(folder, 'track.yaml');
}

// An imported file, as audio of its own beside its file, pinned in its
// audio.yaml rather than a ledger.
export function addPackageImport(
  songDir: string,
  name: string,
  fileName: string,
  pin: { sha256: string; bytes: number; header?: WavHeader | undefined },
): void {
  writeFileSync(
    join(songDir, 'audio', name, 'audio.yaml'),
    importRecordText({
      name,
      file: `audio/${name}/${fileName}`,
      sha256: pin.sha256,
      bytes: pin.bytes,
      ...(pin.header !== undefined
        ? {
            sample_rate: pin.header.sampleRate,
            bit_depth: pin.header.bitsPerSample,
            channels: pin.header.channels,
            frames: pin.header.frames,
          }
        : {}),
    }),
  );
}

// An insert at `index` in a track's chain, in the order the package
// sorts it: its position goes between its neighbours', so no other file
// changes. A lane's own fader and pan aren't places in Field's chain.
export function addPackageInsert(songDir: string, track: string, insert: Insert, index: number, id: string): string {
  const dir = join(songDir, 'tracks', track, 'inserts');
  const chain = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('.'))
    .map((f) => readMap(join(dir, f)))
    .filter((r) => r['control'] !== 'lane' && (typeof r['effect'] === 'string' || typeof r['plugin'] === 'string'))
    .map((r) => (typeof r['position'] === 'number' ? r['position'] : Infinity))
    .sort((a, b) => a - b);
  const before = index > 0 ? chain[index - 1] : undefined;
  const after = chain[index];
  const position =
    before === undefined && after === undefined
      ? 1
      : before === undefined
        ? after! - 1
        : after === undefined || !Number.isFinite(after)
          ? before + 1
          : (before + after) / 2;
  const path = join(dir, `${id}.yaml`);
  if (existsSync(path)) throw new Error(`${track} already has an insert ${id}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, insertRecordText(insert, position));
  return path;
}

// A recorded take: its record in audio/<take>/audio.yaml, beside the file
// the caller put there, then its comp, then its part, each before the
// file that names it, as the app writes them. The part is raised above
// every part on the track, a millisecond past the highest if the clock
// trails it, so it plays on top where it sounds.
export function writePackageTake(
  songDir: string,
  track: string,
  take: { id: string; record: Record<string, unknown>; comp: Record<string, unknown>; part: Record<string, unknown> },
  now: Date = new Date(),
): void {
  writeFileSync(join(songDir, 'audio', take.id, 'audio.yaml'), yamlText(take.record));
  mkdirSync(join(songDir, 'comps'), { recursive: true });
  writeFileSync(join(songDir, 'comps', `${take.id}.yaml`), yamlText(take.comp));
  const parts = join(songDir, 'tracks', track, 'parts');
  const highest = Math.max(
    -Infinity,
    ...(existsSync(parts) ? readdirSync(parts) : [])
      .filter((f) => f.endsWith('.yaml') && !f.startsWith('.'))
      .map((f) => Date.parse(String((readMap(join(parts, f))['raised'] as Record<string, unknown> | undefined)?.['at'])))
      .filter((ms) => Number.isFinite(ms)),
  );
  const raised = new Date(Math.max(now.getTime(), highest + 1)).toISOString();
  mkdirSync(parts, { recursive: true });
  writeFileSync(join(parts, `${take.id}.yaml`), yamlText({ ...take.part, raised: { at: raised, device: 'field' } }));
}
