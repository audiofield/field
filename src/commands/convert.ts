import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadProject, projectPath, songNamed, SESSION_EXTENSION } from '../model/project.js';
import { packageFiles } from '../package/write.js';

// `field song convert <song>`: rewrite one of Field's songs as a song
// package, songs/<song>.field/, the layout the Field app opens
// (song-packages.md §9). The package is written beside the project's
// cache first, from copies of the song's audio and image, and moved into
// place whole, so an interrupted conversion never leaves the audio in
// only one place it might lose.
export function convertSong(root: string, name: string): { dir: string; version: number } {
  // An earlier conversion that stopped after moving the song aside leaves
  // it there, with nothing under songs/, so this comes before the lookup
  // that would only say the song is gone.
  const work = join(root, '.field', 'convert');
  const original = join(work, `${name}.original`);
  if (existsSync(original)) {
    throw new Error(
      `an earlier conversion left the song in ${projectPath(root, original)} — move it back to songs/${name} or delete it`,
    );
  }
  const project = loadProject(root);
  const song = songNamed(project, name);
  if (song === undefined) throw new Error(`no such song "${name}"`);
  if (song.package !== undefined) throw new Error(`${song.dir} is already a song package`);
  // A track that didn't load is missing from the song, and converting
  // what's left would drop it, so the song has to check first.
  const errors = project.diagnostics.filter((d) => d.severity !== 'warning' && (d.file === song.dir || d.file.startsWith(`${song.dir}/`)));
  if (errors.length > 0) {
    throw new Error(`${song.dir} has errors, so converting it would drop what didn't load — fix them first (field check)`);
  }
  const target = join(root, 'songs', `${name}${SESSION_EXTENSION}`);
  if (existsSync(target)) throw new Error(`songs/${name}${SESSION_EXTENSION} already exists`);

  const { version, files, drop } = packageFiles(project, song);
  // The package is built from copies, so until it's in place the song's
  // own files are untouched and a failed or interrupted build leaves
  // nothing but a staging folder the next try replaces.
  const staging = join(work, name);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  // Audio keeps its place: each import's audio.yaml names its file from
  // the folder it already sits in. Notes and each generation's variants
  // keep theirs too, where the package's generated parts find them. What
  // the package holds another way goes, and the package's own files go
  // in last, so one it writes over a copy replaces it.
  const source = join(root, song.dir);
  for (const carried of ['audio', 'notes', 'artwork.jpg']) {
    const from = join(source, carried);
    if (existsSync(from)) cpSync(from, join(staging, carried), { recursive: true });
  }
  for (const path of drop) rmSync(join(staging, path), { force: true });
  for (const [path, text] of files) {
    mkdirSync(dirname(join(staging, path)), { recursive: true });
    writeFileSync(join(staging, path), text);
  }
  // The song moves aside before the package moves in, and goes only
  // once the package is in place, so at every point one of them holds
  // the audio.
  renameSync(source, original);
  renameSync(staging, target);
  rmSync(original, { recursive: true, force: true });
  return { dir: `songs/${name}${SESSION_EXTENSION}`, version };
}
