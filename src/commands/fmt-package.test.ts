import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Text } from '../hash.js';
import { writeCompactSong } from '../testing/compact-song.js';
import { check } from './check.js';
import { createSong } from './create.js';
import { fmt } from './fmt.js';
import { init } from './init.js';

// `field fmt` and `field check` in a song package (song-packages.md
// §9.16): the files field-cli keeps there, its parts in notes/ and its
// takes files, have field-cli's canonical form, and the app's own files
// are the app's to write.

let root: string;
let pkg: string;

// Keys out of their canonical order, which fmt puts back.
const riff = 'notes:\n  - {at: 0, length: 960, note: 60, velocity: 100}\nlength: 1920\ncontrols: []\nbends: []\n';
const take = 'take-20261010-100000';
const notes = 'length: 1920\nnotes: []\ncontrols: []\nbends: []\n';
const takes = [
  'takes:',
  `  - asset: ${take}`,
  '    started_at_samples: 0',
  '    started_at_ticks: 0',
  '    latency: 0',
  '    sources: [Field Keys]',
  '    recorded_at: 2026-10-10T10:00:00.000-04:00',
  `chosen: ${take}`,
  'record: keys',
  '',
].join('\n');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-fmt-package-'));
  init({ dir: root, name: 'album' });
  createSong(root, 'creek');
  pkg = join(root, 'songs/creek.field');
  writeFileSync(join(root, 'shared/instruments/pad.scd'), '// a voice\n');
  // The take's notes are on disk before the song that pins them loads.
  mkdirSync(join(pkg, 'audio/keys'), { recursive: true });
  writeFileSync(join(pkg, `audio/keys/${take}.notes.yaml`), notes);
  writeCompactSong(root, 'creek', {
    tracks: { lead: ['instrument: pad', 'inputs:', '  - notes: riff'], keys: ['instrument: pad', 'inputs:', '  - record:'] },
    assets: ['assets:', `  - name: ${take}`, `    file: audio/keys/${take}.notes.yaml`, `    sha256: ${sha256Text(notes)}`, `    bytes: ${Buffer.byteLength(notes)}`],
    files: { 'notes/riff.yaml': riff, 'audio/keys/takes.yaml': takes },
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('fmt and check in a song package', () => {
  it("find and rewrite field-cli's notes and takes files, and leave the app's files alone", async () => {
    // An app file written in a shape of its own.
    const trackFile = join(pkg, 'tracks/lead/track.yaml');
    writeFileSync(trackFile, `instrument: pad\nname: lead\n`);

    const before = await check(root);
    expect(before.diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
    expect(before.unformatted.sort()).toEqual(['songs/creek.field/audio/keys/takes.yaml', 'songs/creek.field/notes/riff.yaml']);
    expect(before.ok).toBe(false);

    expect(fmt(root)).toEqual({
      formatted: expect.arrayContaining(['songs/creek.field/audio/keys/takes.yaml', 'songs/creek.field/notes/riff.yaml']),
      errors: [],
    });
    expect(readFileSync(join(pkg, 'notes/riff.yaml'), 'utf8')).toBe(
      'length: 1920\nnotes:\n  - {at: 0, length: 960, note: 60, velocity: 100}\ncontrols: []\nbends: []\n',
    );
    expect(readFileSync(join(pkg, 'audio/keys/takes.yaml'), 'utf8')).toMatch(/^record: keys\nchosen: take-20261010-100000\ntakes:\n/);
    expect(readFileSync(trackFile, 'utf8')).toBe('instrument: pad\nname: lead\n');

    const after = await check(root);
    expect(after.unformatted).toEqual([]);
    expect(after.ok).toBe(true);
  });
});
