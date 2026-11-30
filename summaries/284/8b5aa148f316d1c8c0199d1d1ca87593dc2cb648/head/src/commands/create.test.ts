import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { check } from './check.js';
import { createSong, createTrack } from './create.js';
import { init } from './init.js';
import { loadProject } from '../model/project.js';
import { writeCompactSong } from '../testing/compact-song.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-create-'));
  init({ dir: root, name: 'album' });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('field song create', () => {
  it('makes a song package, with an output track and the default time, that a new track joins', async () => {
    expect(createSong(root, 'creek')).toBe(join(root, 'songs/creek.field'));
    expect(existsSync(join(root, 'songs/creek'))).toBe(false);
    expect(readFileSync(join(root, 'songs/creek.field/tracks/master/track.yaml'), 'utf8')).toBeDefined();

    createTrack(root, 'creek', 'keys');
    const song = loadProject(root).songs[0]!;
    expect(song.package).toBeDefined();
    expect(song.time).toEqual({ tempo: [{ at: 0, bpm: 120 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] });
    expect(song.tracks.find((t) => t.data.name === 'master')!.data.inputs.map((e) => e.track)).toEqual(['keys']);
    expect((await check(root)).diagnostics).toEqual([]);
  });

  it('writes the files the package writer writes for an empty song', () => {
    createSong(root, 'creek');
    writeCompactSong(root, 'brook', {});
    // The YAML is the writer's; audio/.gitkeep is the song's own, which
    // keeps the empty audio directory in Git.
    expect(existsSync(join(root, 'songs/creek.field/audio/.gitkeep'))).toBe(true);
    const files = (name: string) => {
      const dir = join(root, 'songs', `${name}.field`);
      return Object.fromEntries(
        (readdirSync(dir, { recursive: true }) as string[])
          .filter((f) => f.endsWith('.yaml') && !statSync(join(dir, f)).isDirectory())
          .sort()
          .map((f) => [f, readFileSync(join(dir, f), 'utf8').replace(/^(id|created_at): .*$/gm, '$1: ~').replace(name, 'song')]),
      );
    };
    expect(files('creek')).toEqual(files('brook'));
  });

  it('refuses a song that exists in either layout', () => {
    createSong(root, 'creek');
    expect(() => createSong(root, 'creek')).toThrow('song "creek" already exists');
    expect(() => createSong(root, 'Creek')).toThrow('must be a lowercase-slug');
  });
});
