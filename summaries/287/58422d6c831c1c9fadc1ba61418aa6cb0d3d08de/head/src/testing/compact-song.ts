import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { parse, parseDocument } from 'yaml';
import { SONG_OUTPUT_NAME } from '../labels.js';
import {
  diagnosticErrors,
  diskSource,
  emptySong,
  formatDiagnostic,
  loadSongFile,
  projectContext,
  readSong,
  SESSION_EXTENSION,
  validateProject,
  type LoadedFile,
  type LoadedProject,
  type LoadedSong,
  type SongFill,
  type SongSource,
} from '../model/project.js';
import { packageVersion, readPackage } from '../package/read.js';
import { packageFiles, yamlText } from '../package/write.js';
import {
  assetsFileOrder,
  assetsFileSchema,
  MARKERS_FILENAME,
  markersFileOrder,
  markersFileSchema,
  songOrder,
  songSchema,
  trackOrder,
  trackSchema,
  type Song,
  type Track,
} from '../schema/index.js';

// A test's song, written in the compact one-file-per-track YAML and kept
// as a song package, songs/<name>.field/, through the writer field-cli
// keeps for that (packageFiles).
//
// Each text is a string or a list of lines. The texts describe the whole
// song:
//
// - `song` is song.yaml. A missing `name:` is the song's, and a missing
//   `time:` is 120 BPM in 4/4.
// - `tracks` maps each track's name to its file, whose `name:` defaults to
//   that name. Without a `master`, the output places at 0 each track that
//   no other track places, as `field track create` does.
// - `assets` is assets.yaml. Without it, the song's ledger is the one the
//   package already holds, such as the audio `field import` put there.
// - `markers` is markers.yaml.
// - `files` holds any other file by its path in the song, such as
//   notes/<part>.yaml or audio/<gen>/variants.yaml. The loader reads these
//   from the texts first and the package on disk second, and
//   writeCompactSong writes them into the package as they are. Bytes,
//   such as a WAV the ledger pins, are in the package before
//   writeCompactSong checks the ledger against them.
export interface CompactTexts {
  song?: Text;
  tracks?: Record<string, Text>;
  assets?: Text;
  markers?: Text;
  files?: Record<string, Text | Buffer>;
}

type Text = string | string[];

// The song the texts describe, loaded and validated as field-cli loads a
// song, at the package's paths, so a test can assert its diagnostics
// without writing anything. The project holds this song alone.
export function compactSong(root: string, name: string, texts: CompactTexts): { project: LoadedProject; song: LoadedSong } {
  const { project, song } = load(root, name, texts);
  return { project, song };
}

// Writes the song the texts describe as songs/<name>.field/, replacing
// the package's YAML and keeping its audio, renders, and artwork. It
// throws when a text doesn't parse, when the song has errors (unless
// `allowErrors`), and when the writer can't hold something the song has
// (Unwritable). To test an input the schema refuses, write a valid song
// and then edit the package file. Returns the package's directory.
export function writeCompactSong(root: string, name: string, texts: CompactTexts, opts: { allowErrors?: boolean } = {}): string {
  // The bytes the texts give, such as a WAV a ledger row pins, go into the
  // package first, so the ledger is checked against them. A song refused,
  // whether it doesn't load or the writer can't hold it, puts back what
  // was there.
  const pkg = join(projectContext(root).root, 'songs', `${name}${SESSION_EXTENSION}`);
  const before = new Map<string, Buffer | undefined>();
  const putBack = () => {
    for (const [abs, was] of before) {
      if (was === undefined) rmSync(abs, { force: true });
      else writeFileSync(abs, was);
    }
  };
  let loaded: { project: LoadedProject; song: LoadedSong; files: Map<string, string>; drop: string[] };
  try {
    for (const [path, content] of Object.entries(texts.files ?? {})) {
      if (!Buffer.isBuffer(content)) continue;
      const abs = join(pkg, path);
      if (!before.has(abs)) before.set(abs, existsSync(abs) ? readFileSync(abs) : undefined);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    const { project, song, parseErrors } = load(root, name, texts);
    const errors = opts.allowErrors ? parseErrors : diagnosticErrors(project.diagnostics);
    if (errors.length > 0) throw new Error(`${song.dir} doesn't load:\n${errors.map(formatDiagnostic).join('\n')}`);
    loaded = { project, song, ...packageFiles(project, song) };
  } catch (err) {
    putBack();
    throw err;
  }
  const { project, song, files, drop } = loaded;

  const dir = join(project.root, song.dir);
  for (const path of ['song.yaml', 'app.yaml', 'time', 'tracks', 'comps', 'markers']) {
    rmSync(join(dir, path), { recursive: true, force: true });
  }
  if (existsSync(join(dir, 'audio'))) {
    for (const item of readdirSync(join(dir, 'audio'), { withFileTypes: true })) {
      if (item.isDirectory()) rmSync(join(dir, 'audio', item.name, 'audio.yaml'), { force: true });
    }
  }
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  for (const [path, text] of files) write(path, text);
  // A file the writer holds another way, such as an audio record entry's
  // takes.yaml, which becomes the app's takes, isn't the package's.
  const dropped = new Set(drop.map((path) => posix.normalize(path)));
  for (const [path, content] of Object.entries(texts.files ?? {})) {
    if (!dropped.has(posix.normalize(path))) write(path, Buffer.isBuffer(content) ? content : lines(content));
  }
  return dir;
}

function load(root: string, name: string, texts: CompactTexts) {
  const project = projectContext(root);
  const dirAbs = join(project.root, 'songs', `${name}${SESSION_EXTENSION}`);
  const song = emptySong(project, dirAbs);
  const source = layered(compactFiles(dirAbs, song.dir, name, texts), diskSource(dirAbs));
  readSong(project, song, compactFill(source), source);
  const parseErrors = diagnosticErrors(project.diagnostics);
  validateProject(project);
  return { project, song, parseErrors };
}

// The compact files the texts make, by their path in the song.
function compactFiles(dirAbs: string, songDir: string, name: string, texts: CompactTexts): Map<string, string> {
  const files = new Map<string, string>();
  for (const [path, content] of Object.entries(texts.files ?? {})) {
    if (!Buffer.isBuffer(content)) files.set(posix.normalize(path), lines(content));
  }

  const songDoc = parseDocument(texts.song !== undefined ? lines(texts.song) : '{}');
  if (songDoc.errors.length === 0) {
    if (!songDoc.has('name')) songDoc.set('name', name);
    if (!songDoc.has('time')) {
      songDoc.set('time', { tempo: [{ at: 0, bpm: 120 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] });
    }
  }
  files.set('song.yaml', songDoc.errors.length === 0 ? songDoc.toString() : lines(texts.song!));

  if (texts.assets !== undefined) {
    files.set('assets.yaml', lines(texts.assets));
  } else {
    const version = packageVersion(dirAbs);
    const assets = version !== undefined ? readPackage(dirAbs, songDir, version).assets : [];
    if (assets.length > 0) files.set('assets.yaml', yamlText({ assets }));
  }

  const tracks = new Map(Object.entries(texts.tracks ?? {}).map(([track, text]) => [track, lines(text)]));
  if (!tracks.has(SONG_OUTPUT_NAME)) {
    const placed = new Set([...tracks.values()].flatMap(placedTracks));
    const top = [...tracks.keys()].filter((t) => !placed.has(t));
    tracks.set(SONG_OUTPUT_NAME, yamlText({ inputs: top.map((track) => ({ track })) }));
  }
  for (const [track, text] of tracks) {
    const doc = parseDocument(text);
    const named = doc.errors.length === 0 && doc.contents !== null && !doc.has('name') ? `name: ${track}\n${text}` : text;
    files.set(`tracks/${track}.yaml`, named);
  }

  if (texts.markers !== undefined) files.set('markers.yaml', lines(texts.markers));
  return files;
}

// The compact layout's fill, the loader's other fill beside a package's:
// one file per track, song.yaml, assets.yaml, tracks/<name>.yaml, and
// markers.yaml, as `source` holds them. Only the helper reads it, from
// a test's texts in memory.
function compactFill(source: SongSource): SongFill {
  return (project, song) => {
    // The casts on time-carrying files (song, tracks) are
    // the load boundary of musical-time.md §1.6: their schemas parse the
    // file types, whose time fields may be [bar, beat?, tick?] arrays;
    // validate() resolves every array to a tick scalar (or diagnoses)
    // before loadProject returns, which is what makes the resolved types
    // true for every caller.
    const missing = () => project.diagnostics.push({ file: song.dir, message: 'missing song.yaml' });
    song.song = loadSongFile(project, song, source, 'song.yaml', { schema: songSchema, order: songOrder }, missing) as
      | LoadedFile<Song>
      | undefined;
    song.assets = loadSongFile(project, song, source, 'assets.yaml', {
      schema: assetsFileSchema,
      order: assetsFileOrder,
    });
    for (const file of source.yamlFiles('tracks')) {
      const track = loadSongFile(project, song, source, file, { schema: trackSchema, order: trackOrder }) as
        | LoadedFile<Track>
        | undefined;
      if (track) song.tracks.push(track);
    }
    song.markers = loadSongFile(project, song, source, MARKERS_FILENAME, {
      schema: markersFileSchema,
      order: markersFileOrder,
    });
  };
}

// The tracks a track file's lanes place.
function placedTracks(text: string): string[] {
  try {
    const inputs = (parse(text) as { inputs?: { track?: unknown }[] } | null)?.inputs;
    return Array.isArray(inputs) ? inputs.flatMap((e) => (typeof e?.track === 'string' ? [e.track] : [])) : [];
  } catch {
    return [];
  }
}

// The compact files, over the package on disk for anything else, such as
// a generation's takes. The compact files are the song's whole
// song.yaml, ledger, tracks, and markers, so the package's never show.
function layered(files: Map<string, string>, disk: SongSource): SongSource {
  const owned = (rel: string) => ['song.yaml', 'assets.yaml', 'markers.yaml'].includes(rel) || rel.startsWith('tracks/');
  return {
    text: (rel) => files.get(posix.normalize(rel)) ?? (owned(posix.normalize(rel)) ? undefined : disk.text(rel)),
    yamlFiles(rel) {
      const dir = posix.normalize(rel);
      const own = [...files.keys()].filter((k) => posix.dirname(k) === dir && k.endsWith('.yaml') && !posix.basename(k).startsWith('.'));
      return [...new Set([...own, ...(dir === 'tracks' ? [] : disk.yamlFiles(rel))])].sort();
    },
  };
}

function lines(text: Text): string {
  return typeof text === 'string' ? text : `${text.join('\n')}\n`;
}
