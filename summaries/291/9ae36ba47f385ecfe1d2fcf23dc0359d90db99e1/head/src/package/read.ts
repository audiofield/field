import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { readWavHeader } from '../audio/wav.js';
import { isSuperColliderInstrument } from '../generators/supercollider.js';
import { sha256FileSync } from '../hash.js';
import { isSlug } from '../ids.js';
import { sharedAssetName, SONG_OUTPUT_NAME } from '../labels.js';
import { labelName } from '../schema/common.js';
import { trackSchema } from '../schema/index.js';
import {
  playedWindows,
  windowLength,
  type Audio,
  type Comp,
  type Loop,
  type Pick,
  type Placement,
  type SongSpan,
  type Window,
} from './arrangement.js';
import { songFrame, songWindow } from './stretch.js';
import { cableName, SEND_GAIN } from './cable.js';
import { parseTimeRecord, songOrder, songPieces, timeHash, type SongOrder, type TimeRecord } from './time.js';
import { PPQ, RELEASE_TAIL_SECONDS } from '../constants.js';
import { CHANNEL_BANDS, eqInsert, MASTER_BANDS } from './eq.js';
import { MeterMap, TempoMap, type MeterEvent } from '../time/tempo.js';
import { convertFrames, FLICKS_PER_SECOND, flicksOf, framesOf } from './flicks.js';

// A song package, the layout the Field app saves a song in (docs/
// project-model.md "Song packages"): a folder for each track, a file for
// each lane, insert, part, comp, piece of audio, marker, and segment of
// time. This reads one into field-cli's track model, so the rest of
// field-cli loads it as any song. It reads as the app does,
// leniently: a key it doesn't know is ignored, and a value it can't use
// reads as absent.

// The first version in the package layout, and the newest this reader
// knows.
export const FIRST_PACKAGE_VERSION = 5;
export const NEWEST_PACKAGE_VERSION = 17;
// The version that moved the output's folder from tracks/main/ to
// tracks/master/.
const MASTER_VERSION = 16;

export interface PackageDiagnostic {
  file: string; // project-relative
  message: string;
  severity?: 'warning';
}

// Where a track's lanes, clips, and inserts come from in the package, by
// their places in its inputs and inserts, so an edit to one writes the
// file the Field app reads it from. An entry with none, such as a lane the
// output plays a stray track in or an insert the master section derives,
// has no one file to write.
export interface InsertOrigin {
  file: string;
  kind: 'field' | 'gain' | 'eq';
  effect: string; // the app's own effect kind, for its range
}
// A clip's origin. A lane holds field-cli's window on its child, and a
// generated part holds its entry, so either is the entry. An audio part is
// a clip only where it plays as exactly that one clip, whole, which it
// gives in frames at its track's rate as the reader placed it: `at` on the
// song before its slip, its window's length where it has one, and where
// it reads its comp from. Any other part is `none`, saying why.
export type InputOrigin =
  | { kind: 'lane'; file: string }
  | { kind: 'generated'; file: string }
  | {
      kind: 'part';
      file: string;
      bar: boolean; // placed by its `bar`, which an edit sets again
      at: number;
      duration?: number | undefined;
      sourceOffset: number;
      slip: number;
    }
  | { kind: 'none'; file: string; why: string };
export interface PackageOrigins {
  inputs: (InputOrigin | undefined)[];
  inserts: (InsertOrigin | undefined)[];
}

// The song as Field's own files would hold it, before their schemas
// parse it.

export interface PackageSong {
  version: number;
  song: Record<string, unknown>;
  tracks: { path: string; data: Record<string, unknown>; origins?: PackageOrigins }[];
  assets: Record<string, unknown>[];
  markers: Record<string, unknown>[];
  // The render each entry plays in place of its notes, by the gen node
  // the entry mints, on a track whose instrument field-cli can't run.
  carried: Map<string, CarriedRender>;
  diagnostics: PackageDiagnostic[];
}

// A render a part carries, which plays as committed content: its file in
// the package, renders/<key>.wav, and that file's SHA-256.
export interface CarriedRender {
  file: string;
  sha256: string;
}

type Yaml = Record<string, unknown>;

// The files readPackage can't use while it reads one package, each by its
// absolute path, with why. Such a file reads as absent, as everywhere in
// this reader, and the song reports it, so a broken track.yaml is an
// error that names the file rather than a track that is quietly gone.
let unusable: Map<string, string> | undefined;

function readYaml(abs: string): Yaml | undefined {
  let text: string;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (err) {
    // A name that's there but can't be read, such as a link to nowhere.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || isThere(abs)) unusable?.set(abs, `unreadable: ${(err as Error).message}`);
    return undefined;
  }
  try {
    const doc = parseDocument(text);
    if (doc.errors.length > 0) {
      unusable?.set(abs, `invalid YAML: ${doc.errors[0]!.message}`);
      return undefined;
    }
    const value: unknown = doc.toJS();
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Yaml;
    if (value !== null && value !== undefined) unusable?.set(abs, 'holds a list or a single value, where a map of keys belongs');
    return undefined;
  } catch (err) {
    unusable?.set(abs, `invalid YAML: ${(err as Error).message}`);
    return undefined;
  }
}

function isThere(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

// The package files readPackage is the reader of, which it reports when
// it can't use one. A takes, variants, or notes file is field-cli's own,
// which the loader parses and reports itself.
const PACKAGE_FILE = /^(song\.yaml|app\.yaml|(time|comps|markers|part-deletions)\/[^/]+\.yaml|tracks\/.+\.yaml|audio\/[^/]+\/audio\.yaml)$/;

// The version a song package's files give: the larger of song.yaml's
// and app.yaml's, as the app reads it, or undefined for a directory that
// isn't a package. A directory named <name>.field is a package whatever
// its files say, and one whose files give no version it can use, such as
// one whose song.yaml isn't YAML, reads as the newest version, and the
// reader reports what's wrong with the file. Another app can write the
// same layout under an extension of its own, so a directory under any
// other extension is a package when its files give version 5 or more. A
// directory with no extension is never one.
export function packageVersion(songDirAbs: string): number | undefined {
  const name = basename(songDirAbs);
  const field = name.endsWith(PACKAGE_EXTENSION);
  if (!field && posix.extname(name).length < 2) return undefined;
  const own = readYaml(join(songDirAbs, 'song.yaml'))?.['version'];
  const app = readYaml(join(songDirAbs, 'app.yaml'))?.['version'];
  const version = Math.max(typeof own === 'number' ? own : 0, typeof app === 'number' ? app : 0);
  if (version >= FIRST_PACKAGE_VERSION) return version;
  return field ? NEWEST_PACKAGE_VERSION : undefined;
}

// The extension the Field app names its song packages with, as the
// model's SESSION_EXTENSION says.
const PACKAGE_EXTENSION = '.field';

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const int = (v: unknown): number | undefined => (Number.isSafeInteger(v) ? (v as number) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const map = (v: unknown): Yaml => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Yaml) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

// A tempo or speed is an exact fraction, written as a decimal or as p/q.
function fraction(v: unknown): number | undefined {
  if (typeof v === 'number') return v > 0 && Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const m = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(v);
  if (m === null) return undefined;
  const value = Number(m[1]) / Number(m[2]);
  return value > 0 && Number.isFinite(value) ? value : undefined;
}

export function yamlNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('.'))
    .map((f) => f.slice(0, -'.yaml'.length))
    .sort();
}

function folders(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => !f.startsWith('.') && statSync(join(dir, f)).isDirectory())
    .sort();
}

const RATES = new Set([44100, 48000, 88200, 96000, 176400, 192000]);

// The order Field app ids are made in: by stamp and device as text, then a
// trailing -n as a number, with none counting as 1.
function idOrder(a: string, b: string): number {
  const split = (id: string): [string, string] => {
    const m = /^(.*[0-9]{8}-[0-9]{6}-[^-]+)-0*([0-9]+)$/.exec(id);
    return m !== null ? [m[1]!, m[2]!] : [id, '1'];
  };
  const [ab, an] = split(a);
  const [bb, bn] = split(b);
  if (ab !== bb) return ab < bb ? -1 : 1;
  if (an.length !== bn.length) return an.length - bn.length;
  if (an !== bn) return an < bn ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// Where a plain addition starts on its source: song time 0 is that
// source position.
function origin(addition: Yaml): { source: string; start: number } {
  return { source: str(addition['source']) ?? 's1', start: int(list(addition['range'])[0]) ?? 0 };
}

// The source a song's one addition plays and where it starts on it, as
// the reader places parts: what a new part's source position counts from.
// Whether a package's time is the one plain addition every session the
// app wrote before its first double, cut, or tempo change holds, where a
// song position is its source position less the addition's start. An
// addition at another speed isn't, since it divides each position by its
// speed.
export function plainTime(songDirAbs: string): boolean {
  const records = yamlNames(join(songDirAbs, 'time')).map((id) => readYaml(join(songDirAbs, 'time', `${id}.yaml`)) ?? {});
  return (
    records.length <= 1 &&
    records.every((r) => (r['type'] === undefined || r['type'] === 'addition') && r['replaces'] === undefined && (fraction(r['speed']) ?? 1) === 1)
  );
}

// What a package track's files hold, as one text: each YAML file under its
// folder, its lanes, inserts, and parts, by path and content. It stands
// for the track's own file where field ui checks that a view isn't stale,
// since a package track has no one file to hash.
export function trackFingerprint(folderAbs: string): string {
  const files: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;
      const abs = join(dir, name);
      // A name that's there but can't be read, such as a link to nowhere,
      // counts as unreadable, which the reader reports against its file.
      let text: string | undefined;
      try {
        if (statSync(abs).isDirectory()) {
          walk(abs, `${rel}${name}/`);
          continue;
        }
        if (name.endsWith('.yaml')) text = readFileSync(abs, 'utf8');
      } catch {
        if (name.endsWith('.yaml')) text = '\0unreadable';
      }
      if (text !== undefined) files.push(`${rel}${name}\n${text}`);
    }
  };
  if (existsSync(folderAbs)) walk(folderAbs, '');
  return `# package track\n${files.join('\0')}`;
}

export function songOrigin(songDirAbs: string): { source: string; start: number } {
  const first = firstPlay(timeRecords(songDirAbs));
  return first !== undefined ? origin(first.data) : { source: 's1', start: 0 };
}

// The grid a song of one plain addition places a part anchored to its bar
// by: the song's own tempo and meter, which hold a kept tempo ramp, in
// flicks from where the addition starts its source, and that start, which a
// part's `at` counts from. The reader places such a part by the same maps.
export function partGrid(
  songDirAbs: string,
  time: { tempo: ConstructorParameters<typeof TempoMap>[0]; meter: MeterEvent[] },
): { sourceStart: number; tempo: TempoMap; meter: MeterMap } {
  const first = firstPlay(timeRecords(songDirAbs));
  return {
    sourceStart: first !== undefined ? origin(first.data).start : 0,
    tempo: new TempoMap(time.tempo, FLICKS_PER_SECOND),
    meter: new MeterMap(time.meter),
  };
}

function timeRecords(songDirAbs: string): { id: string; data: Yaml }[] {
  return yamlNames(join(songDirAbs, 'time')).map((id) => ({ id, data: readYaml(join(songDirAbs, 'time', `${id}.yaml`)) ?? {} }));
}

// The addition that plays first, which the song's bars and a part's `at`
// count from.
function firstPlay(additions: { id: string; data: Yaml }[]): { id: string; data: Yaml } | undefined {
  return additions.filter((a) => a.data['type'] === undefined || a.data['type'] === 'addition').sort((a, b) => idOrder(a.id, b.id))[0];
}

export function readPackage(songDirAbs: string, songDir: string, version: number): PackageSong {
  const outer = unusable;
  const found = new Map<string, string>();
  unusable = found;
  let read: PackageSong;
  try {
    read = readPackageFiles(songDirAbs, songDir, version);
  } finally {
    unusable = outer;
  }
  for (const [abs, message] of found) {
    const rel = relative(songDirAbs, abs).split(sep).join('/');
    if (PACKAGE_FILE.test(rel)) read.diagnostics.push({ file: `${songDir}/${rel}`, message });
  }
  return read;
}

function readPackageFiles(songDirAbs: string, songDir: string, version: number): PackageSong {
  const diagnostics: PackageDiagnostic[] = [];
  const warn = (file: string, message: string) => diagnostics.push({ file: `${songDir}/${file}`, message, severity: 'warning' });
  const error = (file: string, message: string) => diagnostics.push({ file: `${songDir}/${file}`, message });
  const at = (rel: string) => join(songDirAbs, rel);

  if (version > NEWEST_PACKAGE_VERSION) {
    warn(
      'song.yaml',
      `is version ${version}, newer than the ${NEWEST_PACKAGE_VERSION} this Field reads — it plays what it can`,
    );
  }

  const songFile = readYaml(at('song.yaml')) ?? {};
  const songRate = RATES.has(num(songFile['rate']) ?? 0) ? (songFile['rate'] as number) : 48000;

  // Time: the first layer reads a song of one plain addition, which every
  // session the app writes today is (song-packages.md §2.3).
  const additions = yamlNames(at('time')).map((id) => ({ id, data: readYaml(at(`time/${id}.yaml`)) ?? {} }));
  let tempo = 120;
  let meter = { numerator: 4, denominator: 4 };
  let source = 's1';
  let sourceStart = 0;
  let sourceEnd = Infinity;
  if (additions.length > 0) {
    const first = firstPlay(additions);
    if (first !== undefined) {
      const data = first.data;
      tempo = fraction(data['tempo']) ?? 120;
      meter = recordMeter(data)[0] ?? meter;
      ({ source, start: sourceStart } = origin(data));
      const range = list(data['range']);
      sourceEnd = int(range[1]) ?? Infinity;
      if (int(data['downbeat']) !== undefined && int(data['downbeat']) !== sourceStart) {
        warn(`time/${first.id}.yaml`, 'starts its bars off the segment start, which this Field does not show yet');
      }
    }
  }
  // A song of more than one record, a double, a cut, or a change of tempo
  // or meter, plays its sources through the full time order, as stretches
  // of song time, and so does one whose addition plays at another speed. A
  // song of one plain addition plays its one stretch as it always has.
  // field-cli's exact time, a tempo ramp the app plays as steady stretches,
  // holds while the time records are the ones it was written beside; once
  // the app edits the time, the records say what plays.
  const exact = map(songFile['time']);
  const records = yamlNames(at('time')).map((id) => {
    try {
      return readFileSync(at(`time/${id}.yaml`), 'utf8');
    } catch {
      return '';
    }
  });
  const current = songFile['time_sha256'] === timeHash(records);
  const kept = current ? validTime(exact) : undefined;
  if (!current && songFile['time_sha256'] !== undefined) {
    warn('song.yaml', "keeps a tempo ramp for time records the app has since changed, so the song plays the records' steady tempos");
  } else if (current && kept === undefined) {
    warn('song.yaml', "keeps a tempo ramp that isn't a tempo and meter field-cli can play, so the song plays the records' steady tempos");
  }
  // A shared asset's part with no window of its own plays its file to the
  // end, as long as the file the shared ledger pins now, never by a length
  // written beside it, which is the Field app's to read and a build keeps
  // in step.
  const sharedSpan = sharedSpanOf(songDirAbs);
  const order = additions.length > 1 ||
    additions.some((a) => a.data['type'] === 'removal' || a.data['replaces'] !== undefined || (fraction(a.data['speed']) ?? 1) !== 1)
    ? timeOrder(at, additions, songRate, { tempo, meter }, kept, songFile['length'], sharedSpan, warn)
    : undefined;
  const songTime =
    kept ??
    (order !== undefined ? songTimeOf(order, { tempo, meter }, warn) : { tempo: [{ at: 0, bpm: tempo }], meter: [{ at: 0, ...meter }] });

  // A position on the source, in flicks, as the song positions it plays
  // at: outside the addition's range it plays nowhere, and in doubled bars
  // it plays twice.
  const songFlicks = (onSource: string, position: number): number[] =>
    order !== undefined
      ? order.songPositions(onSource, BigInt(position)).map(Number)
      : onSource === source && position >= sourceStart && position < sourceEnd
        ? [position - sourceStart]
        : [];
  const songBars = { tempo: new TempoMap(songTime.tempo, FLICKS_PER_SECOND), meter: new MeterMap(songTime.meter) };
  // A bar as flicks from the song's start, through the song's own maps,
  // which hold a kept tempo ramp as the build plays it. In a song of one
  // plain addition, the song's bars are its source's.
  const barFlicks = (position: number[]): number | undefined => {
    try {
      return Math.round(songBars.tempo.ticksToSamples(songBars.meter.positionTicks(position[0]!, position[1] ?? 1, position[2] ?? 1)));
    } catch {
      return undefined;
    }
  };
  // A part's bar as a position on its source, counted on that source, as
  // the Field app counts it, so a double or a cut, which renumbers the
  // song's bars, leaves the bar on the music it named. field-cli's kept
  // time holds only beside the records it wrote, which never double or
  // cut, so there the song's bars are the source's, and the kept maps
  // time them, a tempo ramp included, where the records only step.
  const barOnSource = (position: number[], onSource: string): number | undefined => {
    if (kept !== undefined) {
      const onSong = barFlicks(position);
      const there = onSong !== undefined ? order?.sourcePositionAt(BigInt(onSong)) : undefined;
      return there !== undefined && there.source === onSource ? Number(there.position) : undefined;
    }
    const at = order?.sourceBarPosition(onSource, position);
    return at === undefined ? undefined : Number(at);
  };
  // A notes part's length as song time from where it starts in the song,
  // through its track's tempo and meter from there, a bar at a time in the
  // meter that holds at it, as the build plays it: the track's own time
  // where it has one, and the song's otherwise.
  const notesClockAt = (songStart: number, own?: TrackTime): NotesClock => {
    const tempoMap = own?.tempo !== undefined ? new TempoMap(own.tempo, FLICKS_PER_SECOND) : songBars.tempo;
    const bars = own?.meter !== undefined ? new MeterMap(own.meter) : songBars.meter;
    const from = tempoMap.samplesToTicks(songStart);
    return { bars, from, flicksOf: (ticks) => tempoMap.ticksToSamples(from + ticks) - songStart };
  };
  // Where each source plays, as spans of song frames at a rate.
  const spanCache = new Map<string, SongSpan[]>();
  const spansOn = (onSource: string, rate: number): SongSpan[] => {
    const key = `${onSource}\0${rate}`;
    let spans = spanCache.get(key);
    if (spans === undefined) {
      spans = songPieces(order!, onSource, 0n, 1n << 60n, { rate })
        .filter((piece) => isOne(order!.stretches[piece.stretch]!.speed))
        .map((piece) => ({
          shift: Number(piece.songStart - piece.sourceStart),
          lo: Number(piece.songStart),
          hi: Number(piece.songEnd),
        }));
      spanCache.set(key, spans);
    }
    return spans;
  };
  // The stretches at another speed that play each source, in frames at a
  // rate, each lowered on its source and moved onto the song after.
  const spedOn = (onSource: string, rate: number) =>
    songPieces(order!, onSource, 0n, 1n << 60n, { rate })
      .filter((piece) => !isOne(order!.stretches[piece.stretch]!.speed))
      .map((piece) => ({ piece, stretch: order!.stretches[piece.stretch]! }));

  const song: Yaml = {
    name: songFile['name'],
    ...(str(songFile['title']) !== undefined ? { title: songFile['title'] } : {}),
    rate: songRate,
    // Field's own keys, which the app reads past.
    ...(songFile['length'] !== undefined ? { length: songFile['length'] } : {}),
    ...(songFile['loop'] !== undefined ? { loop: songFile['loop'] } : {}),
    time: songTime,
  };

  // The output's folder, which moved at version 16.
  const outputId = version >= MASTER_VERSION ? 'master' : 'main';
  const strayOutput = version >= MASTER_VERSION ? 'main' : 'master';
  const trackIds = folders(at('tracks'));
  if (trackIds.includes(strayOutput)) {
    error(
      `tracks/${strayOutput}`,
      version >= MASTER_VERSION
        ? `is the output's folder before version ${MASTER_VERSION}, which a version ${version} song holds as tracks/master/`
        : `would be a track of its own called "master", which a song before version ${MASTER_VERSION} can't hold`,
    );
  }

  // A track exists when it holds any file of its own; a retired eq.yaml
  // doesn't count.
  const holds = (id: string) =>
    ['track.yaml', 'input.yaml'].some((f) => existsSync(at(`tracks/${id}/${f}`))) ||
    ['inserts', 'inputs', 'parts'].some((d) => yamlNames(at(`tracks/${id}/${d}`)).length > 0);
  const tracks = trackIds.filter((id) => id !== outputId && id !== strayOutput && holds(id));

  // Ownership: where two copies of one part, or a part and its erasure,
  // compete, the higher stamp wins, then an erasure, then the greater path.
  const winners = partOwners(at, tracks, diagnostics, songDir);

  // Audio: each folder holding audio.yaml, its file resolved beside it.
  const audioRecords = new Map<string, { file: string; rate: number; channels?: number; frames?: number; isImport: boolean; isWav: boolean }>();
  const assets: Yaml[] = [];
  for (const id of folders(at('audio'))) {
    const rec = readYaml(at(`audio/${id}/audio.yaml`));
    if (rec === undefined) continue;
    const type = rec['type'];
    if (type !== 'take' && type !== 'import') {
      warn(`audio/${id}/audio.yaml`, `is audio of type "${String(type)}", which this Field does not play`);
      continue;
    }
    const file = resolveFile(str(rec['file']), id);
    if (file === undefined) {
      warn(`audio/${id}/audio.yaml`, 'names no file inside audio/');
      continue;
    }
    if (!isSlug(id)) {
      warn(`audio/${id}/audio.yaml`, `"${id}" is not a name Field can place`);
      continue;
    }
    // A MIDI take is a take of kind midi, its file the notes a record
    // entry plays through the track's instrument: in the ledger, where its
    // entry's takes find it, and never placed as audio.
    if (type === 'take' && rec['kind'] === 'midi') {
      if (str(rec['sha256']) !== undefined && int(rec['bytes']) !== undefined) {
        assets.push({ name: id, file, sha256: rec['sha256'], bytes: rec['bytes'] });
      }
      continue;
    }
    // A file's facts are trusted only when each is one a file can have, so
    // a damaged record warns and plays nothing rather than stopping the
    // whole song from loading.
    const positive = (v: unknown) => (int(v) !== undefined && int(v)! > 0 ? int(v) : undefined);
    const rate = positive(rec['sample_rate']);
    if (rec['sample_rate'] !== undefined && (rate === undefined || rate > 768000)) {
      warn(`audio/${id}/audio.yaml`, `has sample_rate ${String(rec['sample_rate'])}, which no file plays at — it plays nothing`);
      continue;
    }
    const frames = int(rec['frames']) !== undefined && int(rec['frames'])! >= 0 ? int(rec['frames']) : undefined;
    const facts = [rate, positive(rec['bit_depth']), positive(rec['channels']), frames].every((v) => v !== undefined);
    const isWav = /\.wav$/i.test(file);
    // A record that leaves a fact out, as an import written by hand may,
    // plays by the WAV's own header, as the song's ledger once did, so
    // its placements still know its rate and length. Its pin keeps only
    // what the record says.
    let header: { rate: number; channels: number; frames: number } | undefined;
    if (!facts && isWav) {
      try {
        const h = readWavHeader(at(file));
        header = { rate: h.sampleRate, channels: h.channels, frames: h.frames };
      } catch {
        header = undefined;
      }
    }
    const channels = positive(rec['channels']) ?? header?.channels;
    const length = frames ?? header?.frames;
    audioRecords.set(id, {
      file,
      rate: rate ?? header?.rate ?? songRate,
      ...(channels !== undefined ? { channels } : {}),
      ...(length !== undefined ? { frames: length } : {}),
      isImport: type === 'import',
      isWav,
    });
    if (str(rec['sha256']) === undefined || int(rec['bytes']) === undefined) continue;
    assets.push({
      name: id,
      file,
      sha256: rec['sha256'],
      bytes: rec['bytes'],
      ...(facts && isWav
        ? { sample_rate: rate, bit_depth: rec['bit_depth'], channels: rec['channels'], frames }
        : {}),
    });
  }
  const pinned = new Set(assets.map((a) => a.name as string));

  const comps = new Map<string, Yaml>();
  for (const id of yamlNames(at('comps'))) {
    const data = readYaml(at(`comps/${id}.yaml`));
    if (data !== undefined) comps.set(id, data);
  }

  // A reference a hand edit left dangling: a part playing a comp that
  // isn't in comps/, or a comp, reached from a part that plays, placing
  // audio with no record in audio/. The app waits for such a file, which
  // may still be syncing; field-cli reports it, as it reports a name its
  // ledger lacks, so nothing builds a song with a hole in it.
  const knownAudio = new Set(folders(at('audio')).filter((id) => existsSync(at(`audio/${id}/audio.yaml`))));
  const dangling = new Set<string>();
  const reached = new Set<string>();
  const reach = (compId: string, from: string) => {
    if (!comps.has(compId)) {
      dangling.add(compId);
      error(from, `references unknown comp "${compId}", which has no comps/${compId}.yaml`);
      return;
    }
    if (reached.has(compId)) return;
    reached.add(compId);
    const data = comps.get(compId)!;
    for (const input of list(data['inputs']).map(map)) {
      const audioId = str(input['audio']);
      if (audioId !== undefined && !knownAudio.has(audioId)) {
        dangling.add(audioId);
        error(`comps/${compId}.yaml`, `references unknown audio "${audioId}", which has no audio/${audioId}/audio.yaml`);
      }
    }
    for (const part of list(data['parts']).map(map)) {
      const inner = str(part['comp']);
      if (inner !== undefined) reach(inner, `comps/${compId}.yaml`);
    }
  };
  for (const trackId of tracks) {
    for (const id of yamlNames(at(`tracks/${trackId}/parts`))) {
      const file = `tracks/${trackId}/parts/${id}.yaml`;
      if (winners.get(id) !== file) continue;
      const comp = str(readYaml(at(file))?.['comp']);
      if (comp !== undefined) reach(comp, file);
    }
  }

  const out: PackageSong['tracks'] = [];
  const placedBy = new Map<string, string[]>();
  const lane = (parent: string, child: string, file: Yaml): Yaml => {
    placedBy.set(child, [...(placedBy.get(child) ?? []), parent]);
    const gain = num(file['gain_db']) ?? 0;
    const pan = Math.min(1, Math.max(-1, num(file['pan']) ?? 0));
    return {
      track: child,
      ...(gain !== 0 ? { gain_db: Math.min(12, Math.max(-96, gain)) } : {}),
      ...(pan !== 0 ? { pan } : {}),
      ...(file['pan_law'] === 'equal_power' ? { pan_law: 'equal_power' } : {}),
      ...(file['mute'] === true ? { mute: true } : {}),
      // Field's own window on the child, which the app reads past and
      // plays the child whole.
      ...Object.fromEntries(LANE_WINDOW.filter((k) => file[k] !== undefined).map((k) => [k, file[k]])),
    };
  };
  const inputOrigins = new Map<Yaml, InputOrigin>();
  const insertOrigins = new Map<Yaml, InsertOrigin>();
  // A parent's lanes, in the order the app sorts them: position, then
  // number, then the child's id.
  const lanesOf = (parent: string, folder: string): Yaml[] =>
    yamlNames(at(`tracks/${folder}/inputs`))
      .map((name) => {
        const file = readYaml(at(`tracks/${folder}/inputs/${name}.yaml`)) ?? {};
        // A second placement of one child names it, since its file's name
        // can't; the app takes such a file for a lane that waits.
        return { child: tracks.includes(name) ? name : (str(file['track']) ?? name), file, name };
      })
      .filter(({ child }) => tracks.includes(child) && child !== parent)
      .sort(
        (a, b) =>
          (num(a.file['position']) ?? Infinity) - (num(b.file['position']) ?? Infinity) ||
          (int(a.file['number']) ?? 0) - (int(b.file['number']) ?? 0) ||
          (a.child < b.child ? -1 : a.child > b.child ? 1 : 0),
      )
      .map(({ child, file, name }) => {
        const entry = lane(parent, child, file);
        inputOrigins.set(entry, { kind: 'lane', file: `tracks/${folder}/inputs/${name}.yaml` });
        return entry;
      });

  // A clip a part places in a song of several time records, where the
  // part's `at` is a position on its source, which the song may play
  // anywhere, or more than once, or nowhere.
  const onSource = (file: string, entry: Yaml): Yaml => {
    inputOrigins.set(entry, { kind: 'none', file, why: SEVERAL_RECORDS });
    return entry;
  };

  // field-cli's own entries, a render, notes, or a generated take, as
  // parts that hold the entry as the track file wrote it and no comp, so
  // the Field app skips them until it plays their renders. The entry
  // places itself, so a tempo change moves it as field-cli moves it.
  //
  // In a song of several segments the part sits on its source like any
  // other, at its `at`, and plays where a stretch plays that: nowhere in a
  // cut, and in doubled bars only the first time, since a generator
  // placed twice would need a second name, and its takes go by its name.
  //
  // On a track whose instrument field-cli can't run, a part that plays
  // notes plays the render it carries, and one that carries none plays
  // nothing, muted, as no edit can make it play. Its entry needs no id of
  // its own, as the app that wrote it doesn't name its renders, so one
  // with none takes its part's name, which no other part on the track has.
  const carried = new Map<string, CarriedRender>();
  const trackGenerated = (trackId: string, rate: number, own: TrackTime | undefined, instrument: string | undefined): Yaml[] =>
    yamlNames(at(`tracks/${trackId}/parts`))
      .filter((id) => winners.get(id) === `tracks/${trackId}/parts/${id}.yaml`)
      .map((id) => ({ id, file: `tracks/${trackId}/parts/${id}.yaml`, data: readYaml(at(`tracks/${trackId}/parts/${id}.yaml`)) ?? {} }))
      .filter(({ data }) => data['comp'] === undefined && Object.keys(map(data['entry'])).length > 0)
      .flatMap(({ id, file, data }) => {
        let entry = map(data['entry']);
        let silent = false;
        const playsRender = playsCarried(instrument, data);
        if (playsRender) {
          if (entry['id'] === undefined && isSlug(id)) entry = { id, ...entry };
          const render = carriedRender(at, data);
          if (render !== undefined) {
            carried.set(entryGenName(trackId, entry), render);
          } else {
            warn(file, `plays notes through ${instrument}, which field-cli can't run, and carries no render of them in renders/, so it plays nothing`);
            entry = { ...entry, mute: true };
            silent = true;
          }
        }
        if (order === undefined) {
          // The app that wrote a carried render places its part, so an
          // entry that gives no place of its own plays where the part
          // is: by its bar, when it's anchored to one the song's meter
          // has, or else by its `at`, for its `duration`, on its source.
          // The song plays only the addition's range of that source, so
          // the window is cropped to it, as an audio part's is. field-cli's
          // own entries leave out a place at the track's start.
          let why = NO_CARRIED_RENDER;
          if (playsRender && entry['at'] === undefined) {
            const bar = data['anchor'] === 'bar' ? barPosition(data['bar']) : undefined;
            const atBar = bar !== undefined ? barFlicks(bar) : undefined;
            const from = atBar !== undefined ? atBar + sourceStart : (int(data['at']) ?? 0);
            const facts = renderFacts(at, trackId, data, rate, notesClockAt(0, own), instrument);
            const length = int(data['duration']) ?? facts.flicks;
            const lo = Math.max(from, sourceStart);
            const hi = Math.min(length !== undefined ? from + length : Infinity, sourceEnd);
            if ((str(data['source']) ?? 's1') !== source || hi <= lo) {
              warn(file, "sits outside the part of its source the song plays, so it plays nowhere");
              entry = { ...entry, anchor: 'absolute', at: 0, mute: true };
              silent = true;
              why = OUTSIDE_THE_SONG;
            } else {
              // The span cropped from its start counts the render's own
              // frames, on from where the entry already reads into it.
              const offset = (int(entry['source_offset']) ?? 0) + Math.round(((lo - from) * (facts.rate ?? rate)) / FLICKS_PER_SECOND);
              entry = {
                ...entry,
                anchor: 'absolute',
                at: framesOf(lo - sourceStart, rate),
                ...(Number.isFinite(hi) ? { duration: framesOf(hi - sourceStart, rate) - framesOf(lo - sourceStart, rate) } : {}),
                ...(offset !== 0 ? { source_offset: offset } : {}),
              };
            }
          }
          inputOrigins.set(entry, silent ? { kind: 'none', file, why } : { kind: 'generated', file });
          return [entry];
        }
        // The window on its source, in frames, as the time order plays it:
        // its first piece, read from where that piece starts in it. A
        // carried part anchored to its bar starts where that bar plays on
        // its source, which its `at` may not say after the time changed.
        const bar = playsRender && data['anchor'] === 'bar' ? barPosition(data['bar']) : undefined;
        const from = (bar !== undefined ? barOnSource(bar, str(data['source']) ?? 's1') : undefined) ?? int(data['at']) ?? 0;
        const length = sharedSpan(data, rate) ?? int(data['duration']);
        const start = framesOf(from, rate);
        // With no window of its own, it reaches as far as its render does by
        // its current recipe, where the package says how far that is,
        // measured from the track frame it plays at, where the build places
        // it: its source frame's place in the song.
        const lead = songPieces(order, str(data['source']) ?? 's1', BigInt(start), 1n << 60n, { rate }).find((piece) =>
          isOne(order.stretches[piece.stretch]!.speed),
        );
        const clock = notesClockAt(
          lead !== undefined ? (Number(lead.songStart) * FLICKS_PER_SECOND) / rate : (songFlicks(str(data['source']) ?? 's1', from)[0] ?? 0),
          own,
        );
        const inferred = length === undefined ? renderFacts(at, trackId, data, rate, clock, instrument).flicks : undefined;
        const end =
          length !== undefined ? framesOf(from + length, rate) : inferred !== undefined ? framesOf(from + inferred, rate) : Number.MAX_SAFE_INTEGER;
        // Stretches that follow on from each other, on the source and in the
        // song, play as one run: a tempo change alone neither cuts nor
        // repeats the part, so it plays on across it. A render isn't
        // stretched, so in a stretch at another speed it plays at its own
        // speed from where the stretch places its start, as its notes follow
        // that stretch's tempo already.
        const pieces = joinRuns(songPieces(order, str(data['source']) ?? 's1', BigInt(start), BigInt(end), { rate }));
        const first = pieces[0];
        const { anchor: _anchor, at: _at, duration: _duration, source_offset: offset, ...rest } = entry;
        // Cut, it plays nothing, and its entry stays, muted, so its takes
        // are still its own.
        if (first === undefined) {
          warn(file, "sits where the song's time cuts, so it plays nowhere");
          return [onSource(file, { ...rest, anchor: 'absolute', at: 0, ...(offset !== undefined ? { source_offset: offset } : {}), mute: true })];
        }
        const whole = first.sourceStart === BigInt(start) && (end === Number.MAX_SAFE_INTEGER || first.sourceEnd === BigInt(end));
        if (pieces.length > 1 || !whole) {
          warn(file, "crosses where the song's time cuts or repeats it, which this Field plays only up to the first edit");
        }
        // The span its first piece skips counts the render's own frames,
        // as its offset into it does.
        const fileRate = renderFacts(at, trackId, data, rate, clock, instrument).rate ?? rate;
        const skipped = Math.round(((Number(first.sourceStart) - start) * fileRate) / rate) + (int(offset) ?? 0);
        // With no window of its own and nothing after it in the song, it
        // plays its whole render, whatever this build makes of it, so no
        // length read from an older build can crop it.
        const last = framesOf(Number(order.length), rate);
        const open = length === undefined && pieces.length === 1 && Number(first.songEnd) >= last;
        return [
          onSource(file, {
            ...rest,
            anchor: 'absolute',
            at: Number(first.songStart),
            ...(open ? {} : { duration: Number(first.songEnd - first.songStart) }),
            ...(skipped !== 0 ? { source_offset: skipped } : {}),
          }),
        ];
      });

  const sendsOf = new Map<string, SendInsert[]>();
  for (const id of tracks) {
    const path = `${songDir}/tracks/${id}/track.yaml`;
    if (!isSlug(id) || id === SONG_OUTPUT_NAME) {
      error(`tracks/${id}`, `"${id}" can't be a track's name in Field`);
      continue;
    }
    const record = readYaml(at(`tracks/${id}/track.yaml`)) ?? {};
    const type = record['type'];
    if (type !== undefined && type !== 'track' && type !== 'group') {
      error(`tracks/${id}/track.yaml`, `is a track of type "${String(type)}", which this Field does not read`);
    }
    const ownRate = version >= 6 && RATES.has(num(record['rate']) ?? 0) ? (record['rate'] as number) : undefined;
    const rate = ownRate ?? songRate;
    const sends: SendInsert[] = [];
    sendsOf.set(id, sends);
    const inserts = channelInserts(at, `tracks/${id}`, false, warn, error, sends, insertOrigins);
    const lanes = lanesOf(id, id);
    const audioInputs = trackAudio(id, rate);
    const generated = trackGenerated(id, rate, ownTime(record['time']), str(record['instrument']));
    out.push({
      path,
      data: {
        name: id,
        ...(ownRate !== undefined && ownRate !== songRate ? { rate: ownRate } : {}),
        ...(record['instrument'] !== undefined ? { instrument: record['instrument'] } : {}),
        // field-cli's own time on the track, which the app reads past.
        ...(record['time'] !== undefined ? { time: record['time'] } : {}),
        inserts,
        inputs: [...lanes, ...audioInputs, ...generated],
      },
    });
  }

  // The output: its own lanes, then every track that holds something and
  // that no lane places, at the end, lowest id first, as the app plays a
  // stray.
  const masterLanes = lanesOf(SONG_OUTPUT_NAME, outputId);
  for (const id of tracks) {
    if (!placedBy.has(id) && out.some((t) => t.data['name'] === id)) masterLanes.push(lane(SONG_OUTPUT_NAME, id, {}));
  }
  const masterRecord = readYaml(at(`tracks/${outputId}/track.yaml`)) ?? {};
  out.unshift({
    path: `${songDir}/tracks/${outputId}/track.yaml`,
    data: {
      name: SONG_OUTPUT_NAME,
      inserts: masterInserts(at, `tracks/${outputId}`, version, masterRecord, warn, error, insertOrigins),
      inputs: masterLanes,
    },
  });

  if (version >= RECEIVES_VERSION) wireCables(out, sendsOf, at, outputId, warn);
  for (const t of out) {
    t.origins = {
      inputs: (t.data['inputs'] as Yaml[]).map((e) => inputOrigins.get(e)),
      inserts: (t.data['inserts'] as Yaml[]).map((i) => insertOrigins.get(i)),
    };
  }

  // Markers sit on a source; a loop or a skip is the app's and plays no
  // part.
  const markers: Yaml[] = [];
  for (const id of yamlNames(at('markers'))) {
    const data = readYaml(at(`markers/${id}.yaml`));
    if (data === undefined || (data['type'] !== undefined && data['type'] !== 'marker')) continue;
    const start = map(data['start']);
    const position = int(start['position']);
    if (position === undefined) continue;
    const name = data['name'] === undefined ? undefined : String(data['name']).trim().slice(0, 60);
    for (const onSong of songFlicks(str(start['source']) ?? 's1', position)) {
      markers.push({ at: framesOf(onSong, songRate), ...(name ? { name } : {}) });
    }
  }
  markers.sort((a, b) => (a['at'] as number) - (b['at'] as number));

  return { version, song, tracks: out, assets, markers, carried, diagnostics };

  // The `audio:` inputs a track's parts make.
  function trackAudio(trackId: string, rate: number): Yaml[] {
    const toFrames = (flicks: unknown) => framesOf(int(flicks) ?? 0, rate);
    // A span in flicks, as frames by its end, so two abutting windows
    // never gain or lose a frame between them.
    const spanFrames = (startFlicks: number, length: unknown) =>
      int(length) === undefined ? undefined : framesOf(startFlicks + int(length)!, rate) - framesOf(startFlicks, rate);
    const audio = new Map<string, Audio>();
    for (const [id, rec] of audioRecords) {
      if (rec.frames !== undefined) audio.set(id, { frames: convertFrames(rec.frames, rec.rate, rate), isImport: rec.isImport });
    }
    const fileFrames = (id: string, frames: number) => {
      const rec = audioRecords.get(id);
      return rec === undefined ? frames : convertFrames(frames, rec.rate, rate);
    };
    const loopOf = (raw: unknown, inFileFrames: string | undefined, file: string): Loop | undefined => {
      if (raw === undefined) return undefined;
      const loop = map(raw);
      const unit = (v: unknown) =>
        int(v) === undefined ? undefined : inFileFrames !== undefined ? fileFrames(inFileFrames, int(v)!) : toFrames(v);
      const every = unit(loop['every']);
      if (every === undefined || every <= 0) return undefined;
      const duration = unit(loop['duration']);
      const phase = unit(loop['phase']) ?? 0;
      if ((duration !== undefined && (duration <= 0 || duration > every)) || phase < 0 || phase >= every) return undefined;
      if (loop['mode'] !== undefined && loop['mode'] !== 'truncate') {
        warn(file, `loops in mode "${String(loop['mode'])}", which this Field does not play`);
        return undefined;
      }
      return { every, duration, phase, fade: unit(loop['fade']) ?? 0 };
    };
    const unplayable = (entry: Yaml, file: string): boolean => {
      if ((fraction(entry['speed']) ?? 1) !== 1) {
        warn(file, 'plays a part at another speed, which this Field does not play yet — it plays nothing there');
        return true;
      }
      if (int(entry['reversal']) !== undefined) {
        warn(file, 'plays a part backwards, which this Field does not play yet — it plays nothing there');
        return true;
      }
      return false;
    };

    const compPlacements = new Map<string, Comp>();
    for (const [compId, data] of comps) {
      const file = `comps/${compId}.yaml`;
      const children: { layer?: number | undefined; p: Placement }[] = [];
      for (const raw of list(data['inputs'])) {
        const input = map(raw);
        const audioId = str(input['audio']);
        if (audioId === undefined || unplayable(input, file)) continue;
        const startFlicks = int(input['at']) ?? 0;
        const rec = audioRecords.get(audioId);
        if (rec !== undefined && !rec.isWav) {
          warn(`audio/${audioId}/audio.yaml`, `names ${posix.basename(rec.file)}, which Field can't read yet — only WAV files play`);
          continue;
        }
        children.push({
          p: {
            id: audioId,
            at: toFrames(startFlicks),
            duration: spanFrames(startFlicks, input['duration']),
            slip: toFrames(input['slip']),
            gainDb: num(input['gain_db']) ?? 0,
            muted: input['muted'] === true,
            loop: loopOf(input['loop'], audioId, file),
            sourceOffset: fileFrames(audioId, int(input['source_offset']) ?? 0),
            child: { audio: audioId },
          },
        });
      }
      for (const raw of list(data['parts'])) {
        const part = map(raw);
        const id = str(part['id']);
        const comp = str(part['comp']);
        if (id === undefined || comp === undefined || unplayable(part, file)) continue;
        const startFlicks = int(part['at']) ?? 0;
        children.splice(Math.min(int(part['layer']) ?? children.length, children.length), 0, {
          p: {
            id,
            at: toFrames(startFlicks),
            duration: spanFrames(startFlicks, part['duration']),
            slip: toFrames(part['slip']),
            gainDb: num(part['gain_db']) ?? 0,
            muted: part['muted'] === true,
            loop: loopOf(part['loop'], undefined, file),
            sourceOffset: toFrames(part['source_offset']),
            child: { comp },
          },
        });
      }
      const picks: Pick[] = list(data['picks'])
        .map(map)
        .filter((p) => int(p['from']) !== undefined && int(p['to']) !== undefined && int(p['from'])! < int(p['to'])!)
        .map((p) => ({ from: toFrames(p['from']), to: toFrames(p['to']), id: str(p['audio']) ?? str(p['part']) }));
      compPlacements.set(compId, { children: children.map((c) => c.p), picks });
    }

    const songEndFrames = order === undefined && Number.isFinite(sourceEnd) ? framesOf(sourceEnd - sourceStart, rate) : Infinity;
    // Each part's source, which says where it plays in a song of several
    // segments.
    const sourceOf = new Map<string, string>();
    // The parts anchored to their bars, whose audio never stretches
    // (§9.8): in a stretch at another speed, one plays at speed 1 from
    // where the stretch puts its start, as far as the stretch goes.
    const onBar = new Set<string>();
    const spansOf = (p: Placement): SongSpan[] => {
      if (order === undefined) return [{ shift: 0, lo: 0, hi: songEndFrames }];
      const onSource = sourceOf.get(p.id) ?? 's1';
      const spans = spansOn(onSource, rate);
      if (!onBar.has(p.id)) return spans;
      // Every pass of such a stretch that holds its start, as doubled bars
      // play a part twice.
      const sped = spedOn(onSource, rate)
        .filter(({ piece }) => piece.sourceStart <= BigInt(p.at) && BigInt(p.at) < piece.sourceEnd)
        .map(({ piece, stretch }) => {
          const start = songFrame(p.at, { sourceStart: Number(piece.sourceStart), songStart: Number(piece.songStart), speed: stretch.speed });
          return { shift: start - p.at, lo: Number(piece.songStart), hi: Number(piece.songEnd) };
        });
      return [...spans, ...sped];
    };
    const panOf = new Map<string, { pan: number; law: 'equal_power' | undefined }>();
    const parts: {
      raised: [number, string, string];
      p: Placement;
      over: { from: number; to: number }[]; // on the part's source, in flicks
      fades: [number, number];
      file: string;
      bar: boolean;
      loops: boolean;
    }[] = [];
    for (const id of yamlNames(at(`tracks/${trackId}/parts`))) {
      if (winners.get(id) !== `tracks/${trackId}/parts/${id}.yaml`) continue;
      const file = `tracks/${trackId}/parts/${id}.yaml`;
      const data = readYaml(at(file));
      if (data === undefined) continue;
      if (data['mix'] !== undefined) {
        warn(file, "windows its group's mix, which this Field does not play yet");
        continue;
      }
      const comp = str(data['comp']);
      if (comp === undefined || unplayable(data, file)) continue;
      if (num(data['head']) || num(data['tail'])) warn(file, 'plays a head or a tail past its window, which this Field does not play yet');
      // The part's window on the song: the addition plays its source from
      // `sourceStart`, so a part that starts before it still plays from
      // where the song begins, and nothing past `sourceEnd` plays. A part
      // anchored to its bar is placed by its bar, which counts from where
      // the addition starts its bars, and its `at` is only kept in step.
      const partSource = str(data['source']) ?? 's1';
      if (order === undefined && partSource !== source) continue;
      sourceOf.set(id, partSource);
      const bar = data['anchor'] === 'bar' ? barPosition(data['bar']) : undefined;
      if (data['anchor'] === 'bar') onBar.add(id);
      // In a song of several segments a bar counts on the part's source,
      // and the part sits there, wherever the song plays it.
      const atBar = bar === undefined ? undefined : order === undefined ? barFlicks(bar) : barOnSource(bar, partSource);
      // A bar the song's meter doesn't have, say beat 4 after the meter
      // became 3/4, places nothing, and the part's `at` still does.
      if (bar !== undefined && atBar === undefined) {
        warn(file, `is anchored to bar ${bar.join('.')}, which the song's meter doesn't have, so it plays at its \`at\``);
      }
      const onSong = atBar ?? (int(data['at']) ?? 0) - (order === undefined ? sourceStart : 0);
      // field-cli's own pan inside the track, which the app plays without.
      if (num(data['pan']) !== undefined && num(data['pan']) !== 0) {
        panOf.set(id, { pan: num(data['pan'])!, law: data['pan_law'] === 'equal_power' ? 'equal_power' : undefined });
      }
      const raised = map(data['raised']);
      const stamp = Date.parse(String(raised['at']));
      parts.push({
        file,
        bar: atBar !== undefined,
        loops: data['loop'] !== undefined,
        raised: [Number.isFinite(stamp) ? stamp : -Infinity, str(raised['device']) ?? '', id],
        p: {
          id,
          at: framesOf(onSong, rate),
          duration: spanFrames(onSong, data['duration']),
          slip: toFrames(data['slip']),
          gainDb: num(data['gain_db']) ?? 0,
          muted: data['muted'] === true,
          loop: loopOf(data['loop'], undefined, file),
          sourceOffset: toFrames(data['source_offset']),
          child: { comp },
        },
        // Field's own fades at the part's edges, in samples, which the app
        // reads past.
        fades: [Math.max(0, int(data['fade_in']) ?? 0), Math.max(0, int(data['fade_out']) ?? 0)],
        over: list(data['over'])
          .map(map)
          .filter((o) => int(o['from']) !== undefined && int(o['to']) !== undefined && int(o['from'])! < int(o['to'])!)
          .map((o) => ({ from: int(o['from'])!, to: int(o['to'])! })),
      });
    }
    parts.sort((a, b) => {
      for (let i = 0; i < 3; i++) {
        const x = a.raised[i]!;
        const y = b.raised[i]!;
        if (x !== y) return x < y ? -1 : 1;
      }
      return 0;
    });

    // A part's over ranges on the song: on its source, like its position,
    // so song frames are the source less where the song's stretch of it
    // starts, and nothing past the stretch plays.
    const overOf = (part: (typeof parts)[number], spans: SongSpan[]): Pick[] =>
      part.over
        .flatMap((o) =>
          order === undefined
            ? [{ from: Math.max(0, toFrames(o.from - sourceStart)), to: Math.min(songEndFrames, toFrames(o.to - sourceStart)), id: part.p.id }]
            : spans.map((span) => ({
                from: Math.max(span.lo, toFrames(o.from) + span.shift),
                to: Math.min(span.hi, toFrames(o.to) + span.shift),
                id: part.p.id,
              })),
        )
        .filter((o) => o.from < o.to);

    const missing = new Set<string>();
    const capped = new Set<string>();
    // The windows the track's parts play where `spansOf` places them, with
    // field-cli's own fades at their edges.
    // `silent` gathers where a part was chosen and plays nothing.
    const lower = (spansOf: (p: Placement) => SongSpan[], silent?: { part: string; lo: number; hi: number }[]): Window[] => {
      const windows = playedWindows(
        parts.map((p) => p.p),
        parts.flatMap((p) => overOf(p, spansOf(p.p))),
        { comps: compPlacements, audio, missing, capped, loopSeams: new Map(), loopJoins: new Map(), ...(silent !== undefined ? { silent } : {}) },
        Math.round(0.005 * rate),
        spansOf,
      );
      for (const { p, fades } of parts) {
        if (fades[0] === 0 && fades[1] === 0) continue;
        const start = p.at + p.slip;
        const end = p.duration !== undefined ? start + p.duration : undefined;
        // Where the part starts and ends in the song: once in a song of one
        // segment, and each time a stretch plays its edge in several.
        const spans = spansOf(p);
        const starts = new Set(spans.filter((s) => start + s.shift >= s.lo && start + s.shift < s.hi).map((s) => start + s.shift));
        const ends = new Set(
          end === undefined ? [] : spans.filter((s) => end + s.shift > s.lo && end + s.shift <= s.hi).map((s) => end + s.shift),
        );
        // Only the windows this part plays: another part raised over it may
        // play where it starts or ends, and its fades aren't that part's.
        for (const w of windows) {
          if (w.part !== p.id) continue;
          if (starts.has(w.at)) w.fadeIn = Math.max(w.fadeIn, fades[0]);
          if (ends.has(w.at + w.duration)) w.fadeOut = Math.max(w.fadeOut, fades[1]);
          if (w.fadeIn + w.fadeOut > w.duration) w.fadeOut = Math.max(0, w.duration - w.fadeIn);
        }
      }
      return windows.filter((w) => pinned.has(w.audio));
    };
    const panned = (w: Window) =>
      panOf.has(w.part) ? { pan: panOf.get(w.part)!.pan, ...(panOf.get(w.part)!.law ? { pan_law: 'equal_power' } : {}) } : {};
    const silentAtOne: { part: string; lo: number; hi: number }[] = [];
    const played = lower(spansOf, silentAtOne);
    // A part is a clip where it plays as exactly one, whole: from its own
    // start for its own length, with no other part over any of it and no
    // pick in its comp switching takes under it.
    const low = { comps: compPlacements, audio, missing: new Set<string>(), capped: new Set<string>() };
    const windowsOf = new Map<string, number>();
    for (const w of played) windowsOf.set(w.part, (windowsOf.get(w.part) ?? 0) + 1);
    const partOf = new Map(parts.map((part) => [part.p.id, part]));
    const originOf = (w: Window): InputOrigin => {
      const { p, file, bar, loops } = partOf.get(w.part)!;
      if (order !== undefined) return { kind: 'none', file, why: SEVERAL_RECORDS };
      if (loops) return { kind: 'none', file, why: LOOPED_PART };
      const whole = windowsOf.get(w.part) === 1 && w.at === p.at + p.slip && w.duration === windowLength(p, low);
      if (!whole) return { kind: 'none', file, why: COVERED_PART };
      return { kind: 'part', file, bar, at: p.at, ...(p.duration !== undefined ? { duration: p.duration } : {}), sourceOffset: p.sourceOffset, slip: p.slip };
    };
    // Each window as it sounds in the song, in frames at the track's rate,
    // with its offset in the frames of what it reads: its file, or its
    // file's stretched render. `pass` says which lowering resolved it and
    // `rank` how high its part is raised.
    interface Heard {
      w: Window;
      pass: number;
      rank: number;
      at: number;
      duration: number;
      offset: number;
      fadeIn: number;
      fadeOut: number;
      stretch?: { speed: string; keeps_pitch?: false };
    }
    const rankOf = new Map(parts.map((part, i) => [part.p.id, i]));
    // Where each lowering chose a part that plays nothing there, in song
    // frames: a muted part or a loop's gap, which hides what lies under it.
    const hiding: { pass: number; rank: number; at: number; end: number }[] = silentAtOne.map((s) => ({
      pass: 0,
      rank: rankOf.get(s.part)!,
      at: s.lo,
      end: s.hi,
    }));
    let passes = 0;
    const heard: Heard[] = played.map((w) => ({
      w,
      pass: 0,
      rank: rankOf.get(w.part)!,
      at: w.at,
      duration: w.duration,
      offset: convertFrames(w.fileOffset, rate, audioRecords.get(w.audio)!.rate),
      fadeIn: w.fadeIn,
      fadeOut: w.fadeOut,
    }));
    // A stretch at another speed plays its parts' audio stretched
    // (song-packages.md §9.15). Its parts are lowered on its source alone,
    // as if it played at speed 1 there, and each window moves onto the
    // song, reading its audio's stretched render, with every span divided
    // by the speed. A part anchored to its bar plays unstretched, as
    // spansOf places it. A part's own speed would multiply the stretch's,
    // which field-cli doesn't read yet.
    if (order !== undefined) {
      for (const onSource of new Set(sourceOf.values())) {
        for (const { piece, stretch } of spedOn(onSource, rate)) {
          const span = { shift: 0, lo: Number(piece.sourceStart), hi: Number(piece.sourceEnd) };
          const sped = { sourceStart: span.lo, songStart: Number(piece.songStart), speed: stretch.speed };
          const speed = `${stretch.speed.numerator}/${stretch.speed.denominator}`;
          const pass = ++passes;
          const silent: { part: string; lo: number; hi: number }[] = [];
          const windows = lower((p) => ((sourceOf.get(p.id) ?? 's1') === onSource && !onBar.has(p.id) ? [span] : []), silent);
          for (const s of silent) hiding.push({ pass, rank: rankOf.get(s.part)!, at: songFrame(s.lo, sped), end: songFrame(s.hi, sped) });
          for (const w of windows) {
            const rec = audioRecords.get(w.audio)!;
            const onSong = songWindow({ ...w, fileOffset: convertFrames(w.fileOffset, rate, rec.rate) }, sped);
            if (onSong === undefined) continue;
            heard.push({
              w,
              pass,
              rank: rankOf.get(w.part)!,
              ...onSong,
              stretch: { speed, ...(stretch.keepsPitch ? {} : { keeps_pitch: false as const }) },
            });
          }
        }
      }
    }
    // Each lowering chooses the part raised last among its own windows, but
    // a window of another one can sound over the same song frames: a part
    // anchored to its bar inside a stretch at another speed, or audio a
    // slip carries across a stretch's edge. There the part raised last
    // plays, so a window gives way wherever another lowering chose a part
    // raised over it, whether that part sounds or is muted or in its loop's
    // gap, and plays on past it from where it reads by then, with the seam
    // fade at each edge it gains.
    const seam = Math.round(0.005 * rate);
    const heardAlone = heard.flatMap((h): Heard[] => {
      const end = h.at + h.duration;
      const over = [...heard.map((o) => ({ pass: o.pass, rank: o.rank, at: o.at, end: o.at + o.duration })), ...hiding]
        .filter((o) => o.pass !== h.pass && o.rank > h.rank && o.at < end && h.at < o.end)
        .map((o) => [o.at, o.end] as const)
        .sort((a, b) => a[0] - b[0]);
      if (over.length === 0) return [h];
      const pieces: [number, number][] = [];
      let from = h.at;
      for (const [lo, hi] of over) {
        if (lo > from) pieces.push([from, lo]);
        from = Math.max(from, hi);
      }
      if (from < end) pieces.push([from, end]);
      const fileRate = audioRecords.get(h.w.audio)!.rate;
      return pieces.map(([lo, hi]) => {
        const length = hi - lo;
        const edge = Math.ceil(Math.min(seam, length / 2));
        const fadeIn = Math.min(length, lo === h.at ? h.fadeIn : edge);
        const fadeOut = Math.max(0, Math.min(hi === end ? h.fadeOut : edge, length - fadeIn));
        return { ...h, at: lo, duration: length, offset: h.offset + convertFrames(lo - h.at, rate, fileRate), fadeIn, fadeOut };
      });
    });
    const placements: Yaml[] = heardAlone.map((h) => {
      const entry = {
        audio: h.w.audio,
        ...(h.stretch !== undefined ? { stretch: h.stretch } : {}),
        anchor: 'absolute',
        ...(h.at !== 0 ? { at: h.at } : {}),
        duration: h.duration,
        ...(h.offset > 0 ? { source_offset: h.offset } : h.offset < 0 ? { slip: -h.offset } : {}),
        ...(h.w.gainDb !== 0 ? { gain_db: h.w.gainDb } : {}),
        ...(h.fadeIn > 0 ? { fade_in: h.fadeIn } : {}),
        ...(h.fadeOut > 0 ? { fade_out: h.fadeOut } : {}),
        ...panned(h.w),
      };
      inputOrigins.set(entry, originOf(h.w));
      return entry;
    });
    for (const id of capped) {
      warn(`tracks/${trackId}`, `loops "${id}" more than 4096 times, past what the Field app plays — it plays the first 4096`);
    }
    for (const id of missing) {
      if ((audioRecords.has(id) && !pinned.has(id)) || dangling.has(id)) continue;
      warn(`tracks/${trackId}`, `places "${id}", which isn't in the song yet — it plays nothing there`);
    }
    return placements;
  }
}

// Why a part's clip has no one file an edit could write, each said after
// the part's file.
const SEVERAL_RECORDS = "sits on its source in a song whose time has several records, where a clip isn't one place on the source";
const NO_CARRIED_RENDER = "plays notes through an instrument field-cli can't run, and carries no render of them";
const OUTSIDE_THE_SONG = 'sits outside the part of its source the song plays';
const LOOPED_PART = 'loops, so it plays as a clip for each repetition';

// Whether a part plays notes through an instrument that isn't a
// SuperCollider program, such as another app's sample kit, and so plays
// the render it carries, as the app that wrote it rendered it, since
// field-cli can't render it again.
export function playsCarried(instrument: string | undefined, part: Yaml): boolean {
  return instrument !== undefined && !isSuperColliderInstrument(instrument) && map(part['entry'])['notes'] !== undefined;
}

// The render a part carries under `render:`, when its file is in the
// package's renders/.
function carriedRender(at: (rel: string) => string, part: Yaml): CarriedRender | undefined {
  const key = renderKey(part);
  if (key === undefined) return undefined;
  const file = `renders/${key}.wav`;
  if (!existsSync(at(file))) return undefined;
  return { file, sha256: sha256FileSync(at(file)) };
}

// A part's render key, which names a file in renders/ and nothing
// outside it.
function renderKey(part: Yaml): string | undefined {
  const key = str(part['render']);
  return key !== undefined && /^[A-Za-z0-9_-]+$/.test(key) ? key : undefined;
}

// The gen node a part's entry mints on its track, as generatorName names
// it.
function entryGenName(track: string, entry: Yaml): string {
  const id = str(entry['id']);
  return id !== undefined ? `${track}-${id}` : track;
}
const COVERED_PART = 'plays as more than one clip or as only part of one, where another part covers it or its comp switches takes';

const isOne = (f: { numerator: bigint; denominator: bigint }) => f.numerator === f.denominator;

// Pieces of a source, in song order, with each that starts where the one
// before it ends, on the source and in the song both, joined to it.
function joinRuns<T extends { sourceStart: bigint; sourceEnd: bigint; songStart: bigint; songEnd: bigint }>(pieces: T[]): T[] {
  const runs: T[] = [];
  for (const piece of pieces) {
    const last = runs.at(-1);
    if (last !== undefined && last.sourceEnd === piece.sourceStart && last.songEnd === piece.songStart) {
      runs[runs.length - 1] = { ...last, sourceEnd: piece.sourceEnd, songEnd: piece.songEnd };
    } else {
      runs.push(piece);
    }
  }
  return runs;
}

// A time record's meter, where it holds one a meter can be.
function recordMeter(data: Yaml): { numerator: number; denominator: number }[] {
  const m = map(data['meter']);
  const n = int(m['numerator']);
  const d = int(m['denominator']);
  return n !== undefined && n > 0 && d !== undefined && [1, 2, 4, 8, 16, 32].includes(d) ? [{ numerator: n, denominator: d }] : [];
}

// A song's tempo and meter maps, in ticks.
type SongTime = { tempo: { at: number; bpm: number }[]; meter: MeterEvent[] };

// A song's exact `time:`, where it is a tempo map and a meter map the
// build can play.
function validTime(value: Yaml): SongTime | undefined {
  const time = ownTime(value);
  return time?.tempo !== undefined && time.meter !== undefined ? (value as SongTime) : undefined;
}

// A track's own tempo and meter, from its record's `time:`, each where the
// schema reads it and it makes a map, so the track keeps the song's where
// it gives none.
type TrackTime = { tempo?: { at: number; bpm: number }[]; meter?: MeterEvent[] };
function ownTime(value: unknown): TrackTime | undefined {
  const parsed = trackSchema.shape.time.safeParse(value);
  if (!parsed.success || parsed.data === undefined) return undefined;
  const makes = (build: () => unknown): boolean => {
    try {
      build();
      return true;
    } catch {
      return false;
    }
  };
  const { tempo, meter } = parsed.data;
  return {
    ...(tempo !== undefined && makes(() => new TempoMap(tempo, FLICKS_PER_SECOND)) ? { tempo } : {}),
    ...(meter !== undefined && makes(() => new MeterMap(meter)) ? { meter } : {}),
  };
}

// What a generated entry's render is, where the package says, by its
// current recipe before any render a build bounced, which names the
// recipe it was built from and may be older: a chosen variant's file, a
// SuperCollider render's declared length, or a notes part's own length,
// through the song's first tempo and meter, since the order isn't built
// yet. Only where none of those says is the bounced render's length used,
// and a part that plays its carried render goes by that render alone.
// For a part with no window of its own, it gives how long the part plays:
// what's left of the render after the entry's read, in flicks.
function renderFacts(
  at: (rel: string) => string,
  track: string,
  part: Yaml,
  trackRate: number,
  clock: NotesClock,
  instrument: string | undefined,
): { rate?: number; flicks?: number } {
  const entry = map(part['entry']);
  const name = entryGenName(track, entry);
  const recipe = !playsCarried(instrument, part);
  const header = (rel: string): { frames: number; rate: number } | undefined => {
    try {
      const h = readWavHeader(at(rel));
      return { frames: h.frames, rate: h.sampleRate };
    } catch {
      return undefined;
    }
  };
  let render: { frames: number; rate: number } | undefined;
  if (entry['generative'] !== undefined) {
    const record = readYaml(at(`audio/${name}/variants.yaml`)) ?? {};
    const chosen = int(record['chosen']);
    const file = str(chosen !== undefined ? map(list(record['variants'])[chosen - 1])['file'] : undefined);
    if (file !== undefined) render = header(file);
  }
  const seconds = num(map(entry['supercollider'])['duration']);
  if (render === undefined && seconds !== undefined) render = { frames: Math.round(seconds * trackRate), rate: trackRate };
  const notes = str(entry['notes']);
  if (recipe && render === undefined && notes !== undefined) {
    // A notes file with its own rate counts samples; one without counts
    // ticks, through the tempo where the part plays. Its render runs on
    // past the last note for the voices to release.
    const file = readYaml(at(`notes/${notes}.yaml`)) ?? {};
    const own = num(file['sample_rate']);
    const length = notesTicks(file, clock.bars, clock.from);
    if (length !== undefined) {
      const flicks = (own !== undefined && own > 0 ? (length * FLICKS_PER_SECOND) / own : clock.flicksOf(length)) + RELEASE_TAIL_SECONDS * FLICKS_PER_SECOND;
      render = { frames: Math.round((flicks * trackRate) / FLICKS_PER_SECOND), rate: trackRate };
    }
  }
  if (recipe && render === undefined && entry['record'] !== undefined) {
    // A MIDI take's render starts where the take does, after the part's
    // start: by its ticks through the tempo where the part plays, or, for
    // a take in samples, by its start less its latency. So the part
    // reaches that far past its start, and the render's own length on.
    const takes = readYaml(at(`audio/${name}/takes.yaml`)) ?? {};
    const chosen = str(takes['chosen']);
    const row = map(list(takes['takes']).find((t) => chosen !== undefined && str(map(t)['asset']) === chosen));
    const file = chosen !== undefined ? resolveFile(str(readYaml(at(`audio/${chosen}/audio.yaml`))?.['file']), chosen) : undefined;
    const notes = file !== undefined ? readYaml(at(file)) : undefined;
    if (notes !== undefined) {
      const own = num(notes['sample_rate']);
      const ticks = int(row['started_at_ticks']);
      const inTicks = own === undefined && ticks !== undefined;
      // A take in ticks resolves from where it starts, `started_at_ticks`
      // after the whole tick its part starts on, as the build anchors it:
      // its bars count from there, and its end is that far through the
      // track's tempo.
      const anchor = inTicks ? Math.round(clock.from) + ticks : clock.from;
      const length = notesTicks(notes, clock.bars, anchor);
      const lead = inTicks ? 0 : (((int(row['started_at_samples']) ?? 0) - (int(row['latency']) ?? 0)) * FLICKS_PER_SECOND) / trackRate;
      if (length !== undefined) {
        const played =
          own !== undefined && own > 0 ? (length * FLICKS_PER_SECOND) / own : clock.flicksOf(anchor - clock.from + length);
        const flicks = lead + played + RELEASE_TAIL_SECONDS * FLICKS_PER_SECOND;
        render = { frames: Math.max(0, Math.round((flicks * trackRate) / FLICKS_PER_SECOND)), rate: trackRate };
      }
    }
  }
  const key = renderKey(part);
  if (render === undefined && key !== undefined) render = header(`renders/${key}.wav`);
  if (render === undefined) return {};
  const read = (int(entry['source_offset']) ?? 0) - (int(entry['slip']) ?? 0);
  return { rate: render.rate, flicks: Math.round((Math.max(0, render.frames - read) * FLICKS_PER_SECOND) / render.rate) };
}

// How a notes part's musical length becomes song time: its bars and beats,
// each counted in the meter that holds where it falls, as a meter map
// spans them; the tick on its track where the part starts; and its ticks
// as flicks from there.
interface NotesClock {
  bars: { spanTicks: (from: number, span: number[]) => number };
  from: number;
  flicksOf: (ticks: number) => number;
}

// A notes file's length in ticks from `from`, where it is placed: its
// `length`, or, left out, where its last note ends, as a notes file
// documents and the build resolves it.
function notesTicks(file: Yaml, bars: NotesClock['bars'], from: number): number | undefined {
  if (file['length'] !== undefined) return spanTicks(file['length'], bars, from);
  const ends = list(file['notes']).map((raw) => {
    const note = map(raw);
    const start = positionTicks(note['at'], bars, from);
    const length = start !== undefined ? spanTicks(note['length'], bars, from + start) : undefined;
    return start !== undefined && length !== undefined ? start + length : undefined;
  });
  return ends.length > 0 && ends.every((e) => e !== undefined) ? Math.max(...(ends as number[])) : undefined;
}

// A position in ticks after `from`, or as bar, beat, and tick, each
// counted from 1: whole bars from `from`, then beats and ticks in the bar
// that reaches.
function positionTicks(at: unknown, bars: NotesClock['bars'], from: number): number | undefined {
  if (int(at) !== undefined) return int(at);
  if (!Array.isArray(at) || at.length === 0 || !at.every((v) => Number.isSafeInteger(v) && (v as number) >= 1)) return undefined;
  const [bar, beat = 1, tick = 1] = at as number[];
  const barStart = bars.spanTicks(from, [bar! - 1]);
  return barStart + bars.spanTicks(from + barStart, [0, beat - 1, tick - 1]);
}

// A length in ticks, or as bars, beats, and ticks from `from`.
function spanTicks(length: unknown, bars: NotesClock['bars'], from: number): number | undefined {
  if (int(length) !== undefined) return int(length);
  if (!Array.isArray(length) || length.length === 0 || !length.every((v) => Number.isSafeInteger(v) && (v as number) >= 0)) return undefined;
  return bars.spanTicks(from, length as number[]);
}

// Bars and beats no shorter than any of these meters' wherever they fall,
// for a reach that has to hold before it is known where a part starts.
function longestBars(meters: { numerator: number; denominator: number }[]): NotesClock['bars'] {
  const bar = Math.max(...meters.map((m) => (m.numerator * PPQ * 4) / m.denominator));
  const beat = Math.max(...meters.map((m) => (PPQ * 4) / m.denominator));
  return { spanTicks: (_from, [bars = 0, beats = 0, ticks = 0]) => bars * bar + beats * beat + ticks };
}

// The song's time order from its records, with the extent each source
// plays to when an addition's range names no end: the furthest end of a
// part or a marker on it, as the app finds it.
function timeOrder(
  at: (rel: string) => string,
  additions: { id: string; data: Yaml }[],
  songRate: number,
  first: { tempo: number; meter: { numerator: number; denominator: number } },
  kept: SongTime | undefined,
  length: unknown,
  sharedSpan: SharedSpan,
  warn: Report,
): SongOrder {
  // Before the order exists, a notes part's length counts at the slowest
  // tempo its track plays at and in the longest bars it counts, so its
  // reach is never short of where it plays: the track's own time where it
  // has one, and otherwise any the song's records or its kept ramp hold.
  const songTempos = [first.tempo, ...additions.map((a) => fraction(a.data['tempo']) ?? first.tempo), ...(kept?.tempo.map((e) => e.bpm) ?? [])];
  const songMeters = [first.meter, ...additions.flatMap((a) => recordMeter(a.data)), ...(kept?.meter ?? [])];
  const boundFor = (own: TrackTime | undefined): NotesClock => {
    const slowest = Math.min(...(own?.tempo?.map((e) => e.bpm) ?? songTempos));
    return { bars: longestBars(own?.meter ?? songMeters), from: 0, flicksOf: (ticks) => (ticks * 60 * FLICKS_PER_SECOND) / (slowest * PPQ) };
  };
  const records: TimeRecord[] = [];
  for (const { id, data } of additions) {
    const record = parseTimeRecord(id, data);
    if (record === undefined) continue;
    if ('error' in record) {
      warn(`time/${id}.yaml`, `${record.error}, so the Field app opens the song read-only`);
      continue;
    }
    records.push(record);
  }
  const extent = new Map<string, bigint>();
  const reach = (onSource: string, end: number | undefined) => {
    if (end === undefined) return;
    const now = extent.get(onSource);
    if (now === undefined || BigInt(end) > now) extent.set(onSource, BigInt(end));
  };
  for (const track of folders(at('tracks'))) {
    const record = readYaml(at(`tracks/${track}/track.yaml`)) ?? {};
    const own = num(record['rate']);
    const trackRate = own !== undefined && RATES.has(own) ? own : songRate;
    const bound = boundFor(ownTime(record['time']));
    for (const id of yamlNames(at(`tracks/${track}/parts`))) {
      const part = readYaml(at(`tracks/${track}/parts/${id}.yaml`)) ?? {};
      const start = int(part['at']) ?? 0;
      // A generated part with no window of its own plays its whole render.
      const length =
        sharedSpan(part, trackRate) ??
        int(part['duration']) ??
        (part['comp'] === undefined ? renderFacts(at, track, part, trackRate, bound, str(record['instrument'])).flicks : undefined);
      reach(str(part['source']) ?? 's1', start + (length ?? 0));
    }
  }
  for (const id of yamlNames(at('markers'))) {
    const start = map(readYaml(at(`markers/${id}.yaml`))?.['start']);
    reach(str(start['source']) ?? 's1', int(start['position']));
  }
  // field-cli's own `length` reaches as far as the song does, so a tempo
  // or meter change past the end of what's placed still plays, and the
  // song keeps the time it was written with. The song's end is counted
  // through its time as if each range with no end played on, then found
  // on the source that plays there.
  if (length !== undefined) {
    const open = 1n << 50n;
    const probe = songOrder(records, (onSource) => {
      const end = extent.get(onSource);
      return end !== undefined && end > open ? end : open;
    });
    const time = kept ?? songTimeOf(probe, first, () => {});
    try {
      const ticks = int(length) ?? (Array.isArray(length) ? new MeterMap(time.meter).spanTicks(0, length as number[]) : undefined);
      const end = ticks !== undefined && ticks > 0 ? Math.round(new TempoMap(time.tempo, FLICKS_PER_SECOND).ticksToSamples(ticks)) : undefined;
      const there = end !== undefined ? probe.sourcePositionAt(BigInt(end) - 1n) : undefined;
      if (there !== undefined) reach(there.source, Number(there.position) + 1);
    } catch {
      // A length the song's time can't count says nothing of its end.
    }
  }
  const order = songOrder(records, (onSource) => extent.get(onSource));
  return order;
}

// The song's tempo and meter as events at each stretch's start, in ticks
// through the tempo before it. A meter change off a bar line of the meter
// before it moves to the next bar line, since a meter changes on a bar.
function songTimeOf(
  order: SongOrder,
  first: { tempo: number; meter: { numerator: number; denominator: number } },
  warn: Report,
): { tempo: { at: number; bpm: number }[]; meter: MeterEvent[] } {
  const tempo: { at: number; bpm: number }[] = [];
  const meter: MeterEvent[] = [];
  let ticks = 0;
  let rounded = false;
  const toTicks = (s: { tempo: { numerator: bigint; denominator: bigint } }, length: bigint): { ticks: number; exact: boolean } => {
    const n = length * s.tempo.numerator * BigInt(PPQ);
    const d = 60n * 705_600_000n * s.tempo.denominator;
    const whole = (n * 2n + d) / (2n * d);
    // A tick is hundreds of thousands of flicks, so a join written from
    // ticks rounds by a flick at most; anything further is off the grid.
    const back = (whole * d * 2n + s.tempo.numerator * BigInt(PPQ)) / (2n * s.tempo.numerator * BigInt(PPQ));
    return { ticks: Number(whole), exact: back - length <= 1n && length - back <= 1n };
  };
  for (const s of order.stretches) {
    // Stretches shorter than a tick can start on one, so the last change
    // at a tick is the one that holds there.
    const bpm = Number(s.tempo.numerator) / Number(s.tempo.denominator);
    const last = tempo[tempo.length - 1];
    if (last !== undefined && last.at === ticks) last.bpm = bpm;
    else if (last === undefined || last.bpm !== bpm) tempo.push({ at: ticks, bpm });
    const m = meter[meter.length - 1];
    if (m === undefined) meter.push({ at: 0, ...s.meter });
    else if (m.numerator !== s.meter.numerator || m.denominator !== s.meter.denominator) {
      // Measured from the meter that holds before this one, since a
      // change already waiting at the next bar line gives way to it.
      const held = m.at > ticks && meter.length > 1 ? meter[meter.length - 2]! : m;
      const bar = (held.numerator * PPQ * 4) / held.denominator;
      const onBar = Math.ceil((ticks - held.at) / bar) * bar + held.at;
      if (onBar !== ticks) warn(`time/${s.segment}.yaml`, "changes the meter off a bar line, which this Field changes at the next bar");
      if (m.at >= onBar && meter.length > 1) meter[meter.length - 1] = { at: onBar, ...s.meter };
      else meter.push({ at: onBar, ...s.meter });
    }
    // Bars begin at the stretch's downbeat; one that isn't on field-cli's
    // bar line can't be shown.
    const current = meter[meter.length - 1]!;
    const barTicks = (current.numerator * PPQ * 4) / current.denominator;
    if (s.downbeat !== s.sourceStart && s.entry === 0) {
      const offset = toTicks(s, s.downbeat - s.sourceStart);
      if (!offset.exact || (ticks + offset.ticks - current.at) % barTicks !== 0) {
        warn(`time/${s.segment}.yaml`, 'starts its bars off the segment start, which this Field does not show yet');
      }
    }
    // The stretch's length in ticks: its flicks at its tempo, as heard.
    const length = toTicks(s, s.songLength);
    if (!length.exact) rounded = true;
    ticks += length.ticks;
  }
  if (rounded) warn('time', 'joins segments off a tick, which this Field rounds to the nearest');
  // A song every stretch of which a removal cut plays nothing, at the
  // tempo and meter it was made with.
  if (tempo.length === 0) tempo.push({ at: 0, bpm: first.tempo });
  if (meter.length === 0) meter.push({ at: 0, ...first.meter } as MeterEvent);
  // Two changes waiting at one bar line leave the later.
  const meters = meter.filter((e, i) => i + 1 === meter.length || meter[i + 1]!.at !== e.at);
  return { tempo, meter: meters };
}

// How long a part placing a shared asset plays, in flicks, where its
// entry has no window of its own: its file from the entry's read to the
// end, at a track's rate, by the file the shared ledger pins now.
// Undefined for any other part, for an entry with a window or a loop, and
// where the ledger or the file can't say.
type SharedSpan = (part: Yaml, rate: number) => number | undefined;

function sharedSpanOf(songDirAbs: string): SharedSpan {
  // The project's shared ledger, beside songs/, read once and only when a
  // part places a shared asset.
  let ledger: Map<string, SharedFile> | undefined;
  const assets = () => {
    if (ledger === undefined) {
      const root = dirname(dirname(songDirAbs));
      ledger = new Map(
        list(readSharedYaml(join(root, 'shared', 'assets.yaml'))?.['assets'])
          .map(map)
          .flatMap((a) =>
            str(a['name']) !== undefined && str(a['file']) !== undefined
              ? [[a['name'] as string, { root, file: a['file'] as string, frames: int(a['frames']), sample_rate: int(a['sample_rate']) }] as const]
              : [],
          ),
      );
    }
    return ledger;
  };
  return (part, rate) => {
    if (str(part['comp']) !== undefined) return undefined;
    const entry = map(part['entry']);
    const name = typeof entry['audio'] === 'string' ? sharedAssetName(entry['audio']) : undefined;
    if (name === undefined || entry['duration'] !== undefined || map(entry['loop'])['enabled'] === true) return undefined;
    const asset = assets().get(name);
    const read = (int(entry['source_offset']) ?? 0) - (int(entry['slip']) ?? 0);
    const samples = asset !== undefined ? sharedFileSamples(asset, read, rate) : undefined;
    return samples !== undefined ? flicksOf(samples, rate) : undefined;
  };
}

// The shared ledger, read as the project's loader reads it but with
// nothing reported: field check reports that file itself.
function readSharedYaml(abs: string): Yaml | undefined {
  const outer = unusable;
  unusable = undefined;
  try {
    return readYaml(abs);
  } finally {
    unusable = outer;
  }
}

// A shared asset's file as its ledger row gives it, under the project
// root's shared/.
export interface SharedFile {
  root: string;
  file: string;
  frames?: number | undefined;
  sample_rate?: number | undefined;
}

// How many samples of a track at `rate` a shared asset's file plays from
// `read`, a sample of its own: by the ledger's facts, or the WAV's header
// where the ledger leaves them out. Undefined where neither can say.
export function sharedFileSamples(asset: SharedFile, read: number, rate: number): number | undefined {
  let facts = asset.frames !== undefined && asset.sample_rate !== undefined ? { frames: asset.frames, rate: asset.sample_rate } : undefined;
  if (facts === undefined) {
    try {
      const header = readWavHeader(join(asset.root, 'shared', asset.file));
      facts = { frames: header.frames, rate: header.sampleRate };
    } catch {
      return undefined;
    }
  }
  return Math.round((Math.max(0, facts.frames - read) * rate) / facts.rate);
}

// A part's `bar`: one to three positive whole numbers, bar, beat, and tick,
// as musical time spells a position, or undefined for any other value.
function barPosition(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) return undefined;
  return value.every((v) => Number.isSafeInteger(v) && (v as number) >= 1) ? (value as number[]) : undefined;
}

// The path audio.yaml's `file` names, relative to its own folder, as a
// path in the song: it must stay inside audio/ and end in a file name.
function resolveFile(file: string | undefined, id: string): string | undefined {
  if (file === undefined) return undefined;
  const parts = ['audio', id];
  for (const segment of file.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(segment);
  }
  const name = parts[parts.length - 1];
  if (parts[0] !== 'audio' || parts.length < 3 || name === undefined || name.includes('\\')) return undefined;
  return parts.join('/');
}

type Report = (file: string, message: string) => void;

// The inserts a channel's files hold, in chain order: by position, then
// id. A lane's own fader and pan are the input's level and pan.
function chain(at: (rel: string) => string, folder: string): { id: string; data: Yaml }[] {
  return yamlNames(at(`${folder}/inserts`))
    .map((id) => ({ id, data: readYaml(at(`${folder}/inserts/${id}.yaml`)) ?? {} }))
    .filter((i) => typeof i.data['effect'] === 'string' || typeof i.data['plugin'] === 'string')
    .sort(
      (a, b) =>
        (num(a.data['position']) ?? Infinity) - (num(b.data['position']) ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

const NOT_YET = 'which this Field does not play yet — the song plays without it';

// The keys of Field's own window on a placed child, which a lane file
// holds beside the app's level, pan, and mute.
export const LANE_WINDOW = ['anchor', 'at', 'duration', 'source_offset', 'slip', 'fade_in', 'fade_out', 'loop'];

// Field's own effects, which a package holds under their own kinds,
// beside their place in the chain. The app's `reverb` is another
// algorithm, which Field doesn't play yet.
const FIELD_EFFECTS: Record<string, string> = { freeverb: 'freeverb', limit: 'limit', plate: 'plate', hall: 'hall' };

function fieldInsert(data: Yaml): Yaml {
  const { position: _position, effect, ...rest } = data;
  return typeof data['plugin'] === 'string' ? rest : { effect: FIELD_EFFECTS[effect as string], ...rest };
}

function channelInserts(
  at: (rel: string) => string,
  folder: string,
  onMaster: boolean,
  warn: Report,
  error: Report,
  sends: SendInsert[] = [],
  origins?: Map<Yaml, InsertOrigin>,
): Yaml[] {
  const inserts: Yaml[] = [];
  const keep = (insert: Yaml, file: string, kind: InsertOrigin['kind'], effect: string) => {
    inserts.push(insert);
    origins?.set(insert, { file, kind, effect });
  };
  let ownEqs = 0;
  let afterFader = false;
  let afterPan = false;
  for (const { id, data } of chain(at, folder)) {
    const file = `${folder}/inserts/${id}.yaml`;
    const effect = data['effect'] as string;
    if (typeof data['plugin'] === 'string' || effect in FIELD_EFFECTS) {
      keep(fieldInsert(data), file, 'field', effect);
      continue;
    }
    if (effect === 'eq') {
      if (!onMaster && data['control'] !== 'own' && ++ownEqs === 2) {
        error(file, "is a second EQ of the channel's own — a channel holds one, and any other says control: own");
      }
      // An extra EQ, the master's included, has a channel's eight bands;
      // the master section's own five live in its mastering record.
      const eq = eqInsert(data, CHANNEL_BANDS);
      if (eq !== undefined) keep(eq, file, 'eq', effect);
      continue;
    }
    // A send taps the chain where it sits and passes it on unchanged. One
    // that's off still closes a loop, so it's kept for that, silent.
    if (effect === 'send' && !onMaster) {
      sends.push({
        id,
        file,
        destination: str(data['destination']),
        gainDb: Math.min(SEND_GAIN.max, Math.max(SEND_GAIN.min, num(data['gain_db']) ?? SEND_GAIN.initial)),
        on: data['power'] !== false,
        insertsBefore: inserts.length,
        insertsAfter: 0,
        afterFader,
        afterPan,
      });
      continue;
    }
    if ((effect === 'fader' || effect === 'pan') && data['control'] === 'lane') {
      if (effect === 'fader') afterFader = true;
      else afterPan = true;
      continue;
    }
    if (data['power'] === false) continue;
    // The app's gain and a fader that isn't the lane's both set a level in
    // the chain, which Field's gain plays.
    if (effect === 'gain' || effect === 'fader') {
      const gain = Math.min(effect === 'gain' ? 12 : 6, Math.max(-96, num(data['gain_db']) ?? 0));
      if (gain !== 0) keep({ effect: 'gain', gain_db: gain }, file, 'gain', effect);
      continue;
    }
    if (effect === 'mastering') continue; // the master's, read there
    const neutral =
      effect === 'pan' && (num(data['pan']) ?? 0) === 0 && (num(data['width']) ?? 1) === 1 && (num(data['stereoize']) ?? 0) === 0;
    if (!neutral) warn(file, `is a ${effect}, ${NOT_YET}`);
  }
  for (const send of sends) send.insertsAfter = inserts.length - send.insertsBefore;
  return inserts;
}

// The package version from which the app reads a track's receives.
const RECEIVES_VERSION = 9;

// A send insert as its chain places it: what it feeds, at what level, and
// which of the chain's played inserts and lane controls come before it.
interface SendInsert {
  id: string;
  file: string;
  destination: string | undefined;
  gainDb: number;
  on: boolean;
  insertsBefore: number;
  insertsAfter: number;
  afterFader: boolean;
  afterPan: boolean;
}

interface Cable {
  source: string;
  send: SendInsert;
  destination: string;
  parent: string;
}

// The app's sends, wired by their cables, as field-cli's sends and
// receives. A send plays from each lane its track plays in that a cable
// names, a file in the receiving track's receives/ named for that lane and
// that send, whose keys name both again. A loop of placements and cables
// turns off its last send, as the app finds and breaks loops, until none
// is left.
function wireCables(out: { path: string; data: Yaml }[], sendsOf: Map<string, SendInsert[]>, at: (rel: string) => string, outputId: string, warn: Report): void {
  const byName = new Map(out.map((t) => [t.data['name'] as string, t.data]));
  const parentsOf = new Map<string, string[]>();
  for (const t of out) {
    for (const entry of t.data['inputs'] as Yaml[]) {
      const child = entry['track'];
      if (typeof child !== 'string') continue;
      const parents = parentsOf.get(child) ?? [];
      if (!parents.includes(t.data['name'] as string)) parents.push(t.data['name'] as string);
      parentsOf.set(child, parents);
    }
  }

  const cables: Cable[] = [];
  for (const source of [...sendsOf.keys()].sort(textOrder)) {
    for (const send of sendsOf.get(source)!) {
      const destination = send.destination;
      if (destination === undefined || destination === SONG_OUTPUT_NAME || !byName.has(destination)) continue;
      for (const parent of parentsOf.get(source) ?? []) {
        // The output's folder, master or before version 16 main, is the id
        // a cable names it by.
        const named = parent === SONG_OUTPUT_NAME ? outputId : parent;
        const name = cableName(source, named, send.id);
        const record = readYaml(at(`tracks/${destination}/receives/${name}.yaml`));
        if (record?.['source'] === source && record['parent'] === named && record['insert'] === send.id) {
          cables.push({ source, send, destination, parent });
        }
      }
    }
  }

  const sendKey = (c: Cable) => [c.send.id, c.source] as const;
  const after = (a: readonly [string, string], b: readonly [string, string]) => textOrder(a[0], b[0]) || textOrder(a[1], b[1]);
  const off = new Set<SendInsert>();
  for (;;) {
    const cycle = routingLoop(parentsOf, cables.filter((c) => !off.has(c.send)));
    // A loop of placements alone is the validator's to report, and the app
    // stops looking once the loop it finds holds no send.
    if (cycle === undefined || cycle.length === 0) break;
    const last = cycle.reduce((a, b) => (after(sendKey(b), sendKey(a)) > 0 ? b : a));
    off.add(last.send);
    warn(last.send.file, 'closes a loop through its cables and lanes, so it plays nothing, as the Field app turns off the last send in a loop');
  }

  const labels = new Map<SendInsert, string>();
  const ids = [...sendsOf.values()].flat().map((x) => x.id);
  for (const [source, sends] of sendsOf) {
    for (const send of sends) {
      const unique = ids.filter((x) => x === send.id).length === 1;
      labels.set(
        send,
        unique && labelName.safeParse(send.id).success ? send.id : cableName(source, '', send.id).replace(/^cable-/, 'send-').slice(0, 17),
      );
    }
  }

  for (const [source, sends] of sendsOf) {
    for (const send of sends) {
      const wired = cables.filter((c) => c.send === send);
      if (wired.length === 0 || off.has(send) || !send.on) continue;
      const label = labels.get(send)!;
      const parents = parentsOf.get(source) ?? [];
      if (wired.length < parents.length) {
        warn(send.file, "sends from only some of the lanes that play its track, which this Field does not play yet — it sends from all of them");
      }
      // Field taps a track before its inserts or after them, ahead of the
      // lane's level and pan, which is where the app puts a new send.
      const between = send.insertsBefore > 0 && send.insertsAfter > 0;
      if (between) warn(send.file, "taps between its track's inserts, which this Field does not play yet — it taps after them");
      const tap = send.insertsBefore === 0 && send.insertsAfter > 0 ? 'pre' : 'post';
      // Past the lane's fader, the app sends at that lane's level too.
      let gainDb = send.gainDb;
      if (send.afterFader) {
        const levels = wired.map((c) => laneOf(byName.get(c.parent)!, source)?.['gain_db'] ?? 0) as number[];
        if (levels.some((l) => l !== levels[0])) {
          warn(send.file, "taps after its fader, which sets another level in each lane that plays its track — this Field sends at the first lane's level");
        }
        gainDb += levels[0]!;
      }
      if (send.afterPan && wired.some((c) => (laneOf(byName.get(c.parent)!, source)?.['pan'] ?? 0) !== 0)) {
        warn(send.file, `taps after its pan, which this Field does not pan a send by yet`);
      }
      const track = byName.get(source)!;
      track['sends'] = { ...map(track['sends']), [label]: { ...(gainDb !== 0 ? { gain_db: gainDb } : {}), ...(tap === 'pre' ? { tap } : {}) } };
      (byName.get(wired[0]!.destination)!['inputs'] as Yaml[]).push({ receive: label });
    }
  }
}

// Ids as the app compares them for routing: as plain text.
const textOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function laneOf(parent: Yaml, child: string): Yaml | undefined {
  return (parent['inputs'] as Yaml[]).find((e) => e['track'] === child);
}

// The first loop the app finds: from each track in id order, along its
// edges in the order of what they reach, a placement before a cable, and
// cables by their send. Each edge leads from a child to the track that
// places it, or from a sending track to the one it feeds.
function routingLoop(parentsOf: Map<string, string[]>, cables: Cable[]): Cable[] | undefined {
  type Edge = { to: string; cable?: Cable };
  const edges = new Map<string, Edge[]>();
  const add = (from: string, edge: Edge) => edges.set(from, [...(edges.get(from) ?? []), edge]);
  for (const [child, parents] of parentsOf) for (const parent of parents) add(child, { to: parent });
  for (const cable of cables) add(cable.source, { to: cable.destination, cable });
  const order = (e: Edge): string[] => [e.to, e.cable === undefined ? '0' : '1', e.cable?.send.id ?? '', e.cable?.source ?? ''];
  const compare = (a: Edge, b: Edge) => {
    const [x, y] = [order(a), order(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return textOrder(x[i]!, y[i]!);
    return 0;
  };

  const finished = new Set<string>();
  const path: string[] = [];
  const walked: Edge[] = [];
  const visit = (node: string): Edge[] | undefined => {
    if (finished.has(node)) return undefined;
    path.push(node);
    try {
      for (const edge of [...(edges.get(node) ?? [])].sort(compare)) {
        const back = path.indexOf(edge.to);
        if (back >= 0) return [...walked.slice(back), edge];
        walked.push(edge);
        const found = visit(edge.to);
        walked.pop();
        if (found !== undefined) return found;
      }
      return undefined;
    } finally {
      path.pop();
      finished.add(node);
    }
  };
  for (const node of [...edges.keys()].sort(textOrder)) {
    const found = visit(node);
    if (found !== undefined) return found.flatMap((e) => (e.cable !== undefined ? [e.cable] : []));
  }
  return undefined;
}

// The master section: its EQ, then its dynamics and bus compressor, then
// the output fader, then the limiter. Before version 13 the master kept
// these as eq, dynamics, and limit records.
function masterInserts(
  at: (rel: string) => string,
  folder: string,
  version: number,
  record: Yaml,
  warn: Report,
  error: Report,
  origins?: Map<Yaml, InsertOrigin>,
): Yaml[] {
  const records = chain(at, folder);
  const inserts = channelInserts(at, folder, true, warn, error, [], origins).filter(() => version >= 13);
  const mastering = records.find((r) => r.data['effect'] === (version >= 13 ? 'mastering' : 'eq'));
  const firstOf = (effect: string) => records.find((r) => r.data['effect'] === effect)?.data;
  const section = version >= 13 ? (mastering?.data ?? undefined) : undefined;
  const legacy = version < 13 && records.some((r) => ['eq', 'dynamics', 'limit'].includes(r.data['effect'] as string));
  const outputGain = num(record['output_gain_db']) ?? 0;
  if (section === undefined && !legacy && record['output_gain_db'] === undefined) return inserts;

  const power = (section ?? firstOf('eq') ?? {})['power'] !== false;
  const eqSettings = section ?? firstOf('eq') ?? {};
  const eq = power ? eqInsert(eqSettings, MASTER_BANDS, 'a') : undefined;
  const dynamics = section ?? firstOf('dynamics') ?? {};
  const file = `${folder}/inserts/${mastering?.id ?? 'mastering'}.yaml`;
  if (power && dynamics['bands_on'] !== false && !neutralBands(dynamics['bands'])) {
    warn(file, `has band dynamics, ${NOT_YET} — they play through the Fyra Mastering Audio Unit once Field hosts it`);
  }
  if (power && map(dynamics['compressor'])['comp'] === true) {
    warn(file, `has the bus compressor in, ${NOT_YET} — it plays through the Fyra Mastering Audio Unit once Field hosts it`);
  }
  // The output fader plays after the dynamics and before the limiter.
  const fader = Math.min(3, Math.max(-6, outputGain));
  const limiter = section ?? firstOf('limit');
  const ceiling = Math.min(0, Math.max(-6, num(limiter?.['ceiling_db']) ?? (limiter === undefined ? 0 : -1)));
  // The master's other inserts play before its section, which is last.
  return [
    ...inserts,
    ...(eq !== undefined ? [eq] : []),
    ...(fader !== 0 ? [{ effect: 'gain', gain_db: fader }] : []),
    { effect: 'limit', ceiling_db: ceiling },
  ];
}

function neutralBands(bands: unknown): boolean {
  return Object.values(map(bands)).every((raw) => {
    const band = map(raw);
    return ((num(band['comp_ratio']) ?? 1) === 1 && (num(band['exp_ratio']) ?? 1) === 1) || num(band['mix']) === 0;
  });
}

// Which file of each part plays: every part file and every erasure is a
// candidate for its part's id, and the higher stamp wins, then an
// erasure, then the greater path. A part whose id an erasure wins plays
// nowhere.
function partOwners(
  at: (rel: string) => string,
  tracks: string[],
  diagnostics: PackageDiagnostic[],
  songDir: string,
): Map<string, string | undefined> {
  type Stamp = [number, string];
  const stampOf = (raw: unknown): Stamp | undefined => {
    if (raw === undefined) return [0, ''];
    const r = map(raw);
    const generation = int(r['generation']);
    const device = str(r['device']);
    return generation !== undefined && generation >= 0 && device !== undefined ? [generation, device] : undefined;
  };
  const candidates = new Map<string, { path?: string | undefined; stamp: Stamp; deletion: boolean }[]>();
  const add = (id: string, c: { path?: string | undefined; stamp: Stamp; deletion: boolean }) =>
    candidates.set(id, [...(candidates.get(id) ?? []), c]);
  let malformed = false;
  for (const track of tracks) {
    for (const id of yamlNames(at(`tracks/${track}/parts`))) {
      const path = `tracks/${track}/parts/${id}.yaml`;
      const stamp = stampOf(readYaml(at(path))?.['relocated']);
      if (stamp === undefined) malformed = true;
      else add(id, { path, stamp, deletion: false });
    }
  }
  for (const id of yamlNames(at('part-deletions'))) {
    const data = readYaml(at(`part-deletions/${id}.yaml`)) ?? {};
    const stamp = stampOf(data['relocated']);
    const part = str(data['part']);
    if (data['type'] !== 'deletion' || part === undefined || stamp === undefined || stamp[0] === 0) malformed = true;
    else add(part, { stamp, deletion: true });
  }
  const winners = new Map<string, string | undefined>();
  if (malformed) {
    diagnostics.push({
      file: `${songDir}/part-deletions`,
      message: 'holds a malformed erasure or move stamp — every part file plays',
      severity: 'warning',
    });
    for (const [id, cs] of candidates) {
      const live = cs.filter((c) => !c.deletion).map((c) => c.path!).sort();
      winners.set(id, live[live.length - 1]);
    }
    return winners;
  }
  const beats = (
    a: { path?: string | undefined; stamp: Stamp; deletion: boolean },
    b: { path?: string | undefined; stamp: Stamp; deletion: boolean },
  ) => {
    if (a.stamp[0] !== b.stamp[0]) return a.stamp[0] > b.stamp[0];
    if (a.stamp[1] !== b.stamp[1]) return a.stamp[1] > b.stamp[1];
    if (a.deletion !== b.deletion) return a.deletion;
    return (a.path ?? '') > (b.path ?? '');
  };
  for (const [id, cs] of candidates) {
    const best = cs.reduce((w, c) => (beats(c, w) ? c : w));
    winners.set(id, best.deletion ? undefined : best.path);
  }
  return winners;
}
