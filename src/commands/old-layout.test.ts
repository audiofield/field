import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadProject, oldLayoutSongs, songDirOf } from '../model/project.js';
import { check } from './check.js';
import { createSong } from './create.js';
import { init } from './init.js';

// A song left in field-cli's old one-file-per-track layout is a song
// field-cli no longer reads (song-packages.md §9.16). The tests still
// write the old layout until they move to packages, so a switch makes it
// the error it's becoming.

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-old-layout-'));
  init({ dir: root, name: 'album' });
  oldLayoutSongs.refused = true;
});

afterEach(() => {
  oldLayoutSongs.refused = false;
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
  `is a song in field-cli's old one-file-per-track layout, which field-cli no longer reads — keep the song as a package, ${dir}.field/, or remove the directory`;

describe('an old-layout song', () => {
  it('is an error field check names by its directory, and nothing in it is read', async () => {
    oldSong('tall-grass');
    const result = await check(root);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([{ file: 'songs/tall-grass', message: message('songs/tall-grass') }]);
    expect(loadProject(root).songs).toEqual([]);
  });

  it('beside its package leaves the package the song, with no check that it is in both layouts', async () => {
    createSong(root, 'creek');
    oldSong('creek');
    const project = loadProject(root);
    expect(project.songs.map((s) => s.dir)).toEqual(['songs/creek.field']);
    expect(project.diagnostics).toEqual([{ file: 'songs/creek', message: message('songs/creek') }]);
    expect(songDirOf(root, 'creek')).toBe(join(root, 'songs/creek.field'));
  });

  it('still loads while the switch is off, for the tests that write the old layout', () => {
    oldLayoutSongs.refused = false;
    oldSong('tall-grass');
    const project = loadProject(root);
    expect(project.songs.map((s) => s.dir)).toEqual(['songs/tall-grass']);
    expect(project.diagnostics).toEqual([]);
  });
});
