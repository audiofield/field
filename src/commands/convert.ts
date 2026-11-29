import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadProject, songNamed, SESSION_EXTENSION } from '../model/project.js';
import { packageFiles } from '../package/write.js';

// `field song convert <song>`: rewrite one of Field's songs as a song
// package, songs/<song>.field/, the layout the Field app opens
// (song-packages.md §9). The package is written beside the project's
// cache first and moved into place whole, carrying the song's audio and
// image with it, so an interrupted conversion leaves the song as it was.
export function convertSong(root: string, name: string): { dir: string; version: number } {
  const project = loadProject(root);
  const song = songNamed(project, name);
  if (song === undefined) throw new Error(`no such song "${name}"`);
  if (song.package !== undefined) throw new Error(`${song.dir} is already a song package`);
  const target = join(root, 'songs', `${name}${SESSION_EXTENSION}`);
  if (existsSync(target)) throw new Error(`songs/${name}${SESSION_EXTENSION} already exists`);

  const { version, files } = packageFiles(project, song);
  const staging = join(root, '.field', 'convert', name);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const [path, text] of files) {
    mkdirSync(dirname(join(staging, path)), { recursive: true });
    writeFileSync(join(staging, path), text);
  }
  // Audio keeps its place: each import's audio.yaml names its file from
  // the folder it already sits in.
  const source = join(root, song.dir);
  for (const carried of ['audio', 'artwork.jpg']) {
    const from = join(source, carried);
    if (!existsSync(from)) continue;
    if (carried === 'audio') {
      mkdirSync(join(staging, 'audio'), { recursive: true });
      renameSync(from, join(staging, 'audio.files'));
    } else {
      renameSync(from, join(staging, carried));
    }
  }
  mergeAudio(join(staging, 'audio.files'), join(staging, 'audio'));
  rmSync(source, { recursive: true, force: true });
  renameSync(staging, target);
  return { dir: `songs/${name}${SESSION_EXTENSION}`, version };
}

// The song's audio folders, moved under the package's, where each
// import's audio.yaml already waits for its file.
function mergeAudio(from: string, into: string): void {
  if (!existsSync(from)) return;
  renameMerge(from, into);
  rmSync(from, { recursive: true, force: true });
}

function renameMerge(from: string, into: string): void {
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(into, name);
    if (statSync(src).isDirectory() && existsSync(dst)) renameMerge(src, dst);
    else if (!existsSync(dst)) renameSync(src, dst);
  }
}
