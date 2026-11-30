import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadProject, songDirOf } from '../model/project.js';
import { check } from './check.js';
import { createSong } from './create.js';
import { init } from './init.js';

// A directory under songs/ that isn't a song package, such as a song left
// in field-cli's old one-file-per-track layout, is a song field-cli no
// longer reads (song-packages.md §9.12).

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-old-layout-'));
  init({ dir: root, name: 'album' });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// songs/<name>/ in the old layout: its song.yaml and its output's file.
function oldSong(name: string): void {
  const dir = join(root, 'songs', name);
  mkdirSync(join(dir, 'tracks'), { recursive: true });
  writeFileSync(
    join(dir, 'song.yaml'),
    `name: ${name}\ntime:\n  tempo:\n    - at: 0\n      bpm: 120\n  meter:\n    - at: 0\n      numerator: 4\n      denominator: 4\n`,
  );
  writeFileSync(join(dir, 'tracks/master.yaml'), 'name: master\ninputs: []\n');
}

const message = (dir: string) =>
  `isn't a song package, so field-cli doesn't read it — keep the song as a package, ${dir}.field/, or remove the directory`;

describe('an old-layout song', () => {
  it('is an error field check names by its directory, and nothing in it is read', async () => {
    oldSong('tall-grass');
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([{ file: 'songs/tall-grass', message: message('songs/tall-grass') }]);
    expect(loadProject(root).songs).toEqual([]);
  });

  it('beside its package leaves the package the song', () => {
    createSong(root, 'creek');
    oldSong('creek');
    const project = loadProject(root);
    expect(project.songs.map((s) => s.dir)).toEqual(['songs/creek.field']);
    expect(project.diagnostics).toEqual([{ file: 'songs/creek', message: message('songs/creek') }]);
    expect(songDirOf(root, 'creek')).toBe(join(root, 'songs/creek.field'));
  });

  it('is the same error for any other directory under songs/', () => {
    mkdirSync(join(root, 'songs', 'scratch'), { recursive: true });
    expect(loadProject(root).diagnostics).toEqual([{ file: 'songs/scratch', message: message('songs/scratch') }]);
  });
});
