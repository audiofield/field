import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMap, isScalar, isSeq, parseDocument, type Document } from 'yaml';
import { SONG_OUTPUT_NAME } from '../labels.js';
import type { WavHeader } from '../audio/wav.js';
import type { Insert } from '../schema/index.js';
import { packageVersion } from './read.js';
import { documentText, importRecordText, insertRecordText, yamlText } from './write.js';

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

// The folder a track's files are in: the output's moved from
// tracks/main/ to tracks/master/ at version 16, and an older package that
// held tracks/master/ would hold a track of that name.
export function trackFolder(songDir: string, track: string): string {
  if (track !== SONG_OUTPUT_NAME) return join(songDir, 'tracks', track);
  return join(songDir, 'tracks', (packageVersion(songDir) ?? 0) >= 16 ? 'master' : 'main');
}

// A new track: its folder, and a lane at the end of the output's, as the
// app adds a track.
export function addPackageTrack(songDir: string, name: string): string {
  // The output is the track `master` in every version, whichever folder
  // holds it, so no new track takes that name.
  const folder = join(songDir, 'tracks', name);
  if (name === SONG_OUTPUT_NAME || existsSync(folder)) throw new Error(`track "${name}" already exists`);
  const lanes = join(trackFolder(songDir, SONG_OUTPUT_NAME), 'inputs');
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

// A track's chain as its files hold it, in the order the package sorts
// it, disabled inserts included: the places a new insert can go. A lane's
// own fader and pan aren't places in Field's chain.
export interface ChainRecord {
  id: string;
  position: number;
  record: Record<string, unknown>;
}

// The positions of a chain's lane controls, its fader and pan.
function laneControls(dir: string): number[] {
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('.'))
    .map((f) => readMap(join(dir, f)))
    .filter((r) => r['control'] === 'lane' && typeof r['position'] === 'number' && Number.isFinite(r['position']))
    .map((r) => r['position'] as number);
}

export function packageChain(songDir: string, track: string): ChainRecord[] {
  const dir = join(trackFolder(songDir, track), 'inserts');
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('.'))
    .map((f) => {
      const record = readMap(join(dir, f));
      const position =
        typeof record['position'] === 'number' && Number.isFinite(record['position']) ? record['position'] : Infinity;
      return { id: f.slice(0, -'.yaml'.length), position, record };
    })
    .filter(
      ({ record }) =>
        record['control'] !== 'lane' && (typeof record['effect'] === 'string' || typeof record['plugin'] === 'string'),
    )
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// An insert at `index` in packageChain's list: its position goes between
// its neighbours', so no other file changes. That needs a finite number
// that sorts strictly between them; an insert with no position, which
// sorts last, or two that share one, leave none, so the slot is refused
// rather than filled by whatever the file names happen to sort as.
export function addPackageInsert(songDir: string, track: string, insert: Insert, index: number, id: string): string {
  const dir = join(trackFolder(songDir, track), 'inserts');
  const chain = packageChain(songDir, track);
  const before = index > 0 ? chain[index - 1] : undefined;
  const after = chain[index];
  const lo = before?.position;
  // At the chain's end, the next thing in the app's chain is the lane's
  // fader or pan, which field-cli plays as the lane's level after the
  // track: an insert added there goes ahead of them, so the app plays it
  // before the fader too.
  const lane = laneControls(dir).filter((p) => lo === undefined || p > lo);
  const hi = after?.position ?? (lane.length > 0 ? Math.min(...lane) : undefined);
  const position =
    lo === undefined
      ? hi === undefined || !Number.isFinite(hi)
        ? 1
        : hi - 1
      : hi === undefined || !Number.isFinite(hi)
        ? lo + 1
        : (lo + hi) / 2;
  const between = (lo === undefined || position > lo) && (hi === undefined || position < hi);
  if (!Number.isFinite(position) || !between) {
    const named = [before, after].filter((r) => r !== undefined).map((r) => `${r!.id}.yaml`);
    throw new Error(
      `there's no position between ${named.join(' and ')} in ${track}'s inserts — give them distinct positions, then add the insert`,
    );
  }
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
  const raised = new Date(Math.max(now.getTime(), highestRaised(parts) + 1)).toISOString();
  mkdirSync(parts, { recursive: true });
  writeFileSync(join(parts, `${take.id}.yaml`), yamlText({ ...take.part, raised: { at: raised, device: 'field' } }));
}

const yamlEntries = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.yaml') && !f.startsWith('.')).sort() : [];

const raisedAt = (part: Record<string, unknown>): number =>
  Date.parse(String((part['raised'] as Record<string, unknown> | undefined)?.['at']));

// The latest time a part in `parts` was raised, in milliseconds.
function highestRaised(parts: string): number {
  return Math.max(-Infinity, ...yamlEntries(parts).map((f) => raisedAt(readMap(join(parts, f)))).filter((ms) => Number.isFinite(ms)));
}

// `field choose` among an audio track's takes in a song package
// (song-packages.md §9.16). The app keeps a lane's takes in a comp whose
// picks say which take plays where, so choosing a take moves each pick of
// a comp that holds it onto it, and the comp keeps its takes and its
// ranges. A take that `field record` landed is a comp of its own, with no
// pick to move. Either way, the parts that place the take are raised
// above the track's other parts where any is above them, as the app plays
// the part on top where parts meet. Returns the take that played on top
// before, and the song-relative files it changed.
export function choosePackageTake(
  songDir: string,
  track: string,
  take: string,
  now: Date = new Date(),
): { previous?: string | undefined; files: string[] } {
  const takes = (existsSync(join(songDir, 'audio')) ? readdirSync(join(songDir, 'audio')) : []).filter((id) => {
    const record = readMap(join(songDir, 'audio', id, 'audio.yaml'));
    return record['type'] === 'take' && record['kind'] !== 'midi' && record['track'] === track;
  });
  if (!takes.includes(take)) {
    throw new Error(
      takes.length === 0
        ? `${track} has no takes yet`
        : `no take "${take}" on ${track} — the takes are: ${takes.sort().join(', ')}`,
    );
  }
  const folder = trackFolder(songDir, track);
  const parts = join(folder, 'parts');
  const rel = (abs: string) => abs.slice(songDir.length + 1).split('\\').join('/');
  const compOf = (part: Record<string, unknown>) =>
    typeof part['comp'] === 'string' ? join(songDir, 'comps', `${part['comp']}.yaml`) : undefined;
  const holds = (comp: Record<string, unknown>) =>
    Array.isArray(comp['inputs']) && comp['inputs'].some((i) => (i as Record<string, unknown> | null)?.['audio'] === take);

  // The parts that place a comp, in the order the app stacks them: by
  // when each was raised, then its device, then its id, the last on top.
  const placed = yamlEntries(parts)
    .map((file) => {
      const part = readMap(join(parts, file));
      const raised = (part['raised'] as Record<string, unknown> | undefined) ?? {};
      const at = raisedAt(part);
      const device = typeof raised['device'] === 'string' ? raised['device'] : '';
      return { file, comp: compOf(part), key: [Number.isFinite(at) ? at : -Infinity, device, file.slice(0, -'.yaml'.length)] as const };
    })
    .filter((p) => p.comp !== undefined && existsSync(p.comp))
    .sort((a, b) => {
      for (let i = 0; i < 3; i++) if (a.key[i] !== b.key[i]) return a.key[i]! < b.key[i]! ? -1 : 1;
      return 0;
    });
  const chosen = placed.filter((p) => holds(readMap(p.comp!)));
  if (chosen.length === 0) throw new Error(`no part on ${track} plays a comp holding "${take}"`);

  // The take on top before: the pick of the comp the highest part places,
  // or that comp's first take where it picks none.
  const top = placed[placed.length - 1];
  const topComp = top !== undefined ? readMap(top.comp!) : {};
  const playing = (list: unknown, key: string) =>
    Array.isArray(list) ? (list[0] as Record<string, unknown> | null)?.[key] : undefined;
  const before = playing(topComp['picks'], 'audio') ?? playing(topComp['picks'], 'part') ?? playing(topComp['inputs'], 'audio');

  const files: string[] = [];
  for (const { comp } of chosen) {
    const doc = parseDocument(readFileSync(comp!, 'utf8'));
    const picks = doc.get('picks');
    if (!isSeq(picks) || picks.items.length === 0 || files.includes(rel(comp!))) continue;
    for (const pick of picks.items) {
      if (!isMap(pick)) continue;
      pick.set('audio', take);
      pick.delete('part');
    }
    writeFileSync(comp!, documentText(doc));
    files.push(rel(comp!));
  }
  // A part raised above the chosen take's plays over it where they meet,
  // whether the take is picked in a comp or is a comp of its own, so the
  // parts that place it go on top unless every other part is already
  // below them, keeping the order they had among themselves.
  const lowest = placed.indexOf(chosen[0]!);
  if (placed.slice(lowest).some((p) => !chosen.includes(p))) {
    let stamp = Math.max(now.getTime(), highestRaised(parts) + 1);
    for (const { file } of chosen) {
      const path = join(parts, file);
      const doc = parseDocument(readFileSync(path, 'utf8'));
      doc.set('raised', doc.createNode({ at: new Date(stamp++).toISOString(), device: 'field' }));
      writeFileSync(path, documentText(doc));
      files.push(rel(path));
    }
  }
  return { previous: typeof before === 'string' ? before : undefined, files };
}

// A lane's level, pan, and mute, set in its file as the app keeps them,
// each left out at its default, and the file's other keys and comments as
// they were.
export function editPackageLane(
  songDir: string,
  file: string,
  set: { gain_db?: number | undefined; pan?: number | undefined; mute?: boolean | undefined },
): void {
  const path = join(songDir, file);
  const doc = parseDocument(readFileSync(path, 'utf8'));
  const defaults: Record<string, unknown> = { gain_db: 0, pan: 0, mute: false };
  for (const [key, value] of Object.entries(set)) {
    if (value === undefined) continue;
    if (value === defaults[key]) doc.delete(key);
    else setKeeping(doc, key, value);
  }
  writeFileSync(path, doc.toString({ lineWidth: 0 }));
}

// An insert's settings, set in its file, each left out where it's the
// effect's default, and the file's other keys and comments as they were.
export function editPackageInsert(songDir: string, file: string, set: Record<string, unknown>, defaults: Record<string, unknown>): void {
  const path = join(songDir, file);
  const doc = parseDocument(readFileSync(path, 'utf8'));
  for (const [key, value] of Object.entries(set)) {
    if (value === undefined || JSON.stringify(value) === JSON.stringify(defaults[key])) doc.delete(key);
    else setKeeping(doc, key, value);
  }
  writeFileSync(path, doc.toString({ lineWidth: 0 }));
}

// A key's value set on the node that holds it where that node is a
// scalar and so is the value, so a comment on its line stays, as a track
// file's edit keeps one.
function setKeeping(doc: Document, key: string, value: unknown): void {
  const node = doc.get(key, true);
  if (isScalar(node) && (value === null || typeof value !== 'object')) node.value = value;
  else doc.set(key, doc.createNode(value));
}

// An insert taken out of its chain: its file goes, as the app removes one.
export function removePackageInsert(songDir: string, file: string): void {
  rmSync(join(songDir, file));
}
