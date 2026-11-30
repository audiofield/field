import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import { check } from '../commands/check.js';
import { createTrack } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { loadProject } from '../model/project.js';
import { addInsert } from '../commands/insert.js';
import { addPackageInsert, editPackageInsert, editPackageLane, packageChain, removePackageInsert } from './edit.js';

// The edits Field makes to a song package write only the files they
// change, in the app's own shapes.

let root: string;
let pkg: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-package-edit-'));
  init({ dir: root, name: 'album' });
  pkg = join(root, 'songs', 'creek.field');
  write('song.yaml', 'name: creek\nversion: 16\nrate: 48000\n');
  write('app.yaml', 'version: 16\nhistory_step: 11656FE8\n');
  write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\n');
  write('tracks/master/track.yaml', 'name: master\n');
  write('tracks/bass/track.yaml', 'name: bass\n');
  write('tracks/master/inputs/bass.yaml', 'position: 3.5\nnumber: 1\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  mkdirSync(dirname(join(pkg, rel)), { recursive: true });
  writeFileSync(join(pkg, rel), text);
}

const read = (rel: string) => readFileSync(join(pkg, rel), 'utf8');

describe('editing a song package', () => {
  it('adds a track as a folder and a lane after the last, leaving the rest alone', async () => {
    const before = read('tracks/master/inputs/bass.yaml');
    createTrack(root, 'creek', 'keys');
    expect(read('tracks/keys/track.yaml')).toBe('name: keys\n');
    expect(read('tracks/master/inputs/keys.yaml')).toBe('position: 4.5\nnumber: 2\n');
    expect(read('tracks/master/inputs/bass.yaml')).toBe(before);
    expect(read('app.yaml')).toBe('version: 16\nhistory_step: 11656FE8\n');
    const master = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'master')!.data;
    expect(master.inputs.map((e) => e.track)).toEqual(['bass', 'keys']);
    expect((await check(root)).ok).toBe(true);
    expect(() => createTrack(root, 'creek', 'keys')).toThrow('track "keys" already exists');
    expect(() => createTrack(root, 'creek', 'main')).toThrow('"main" is reserved');
  });

  it('imports a file as audio pinned in its own audio.yaml, which check verifies', async () => {
    const source = join(root, '..', `field-edit-src-${Date.now()}.wav`);
    writeWavFloat32(source, 48000, [new Float32Array(480).fill(0.25)]);
    try {
      const result = await importAsset(root, 'creek', source, 'riff');
      expect(result.file).toBe('audio/riff/riff.wav');
      await expect(importAsset(root, 'creek', source, 'riff')).rejects.toThrow('audio "riff" already exists');
    } finally {
      rmSync(source, { force: true });
    }
    expect(existsSync(join(pkg, 'assets.yaml'))).toBe(false);
    expect(read('audio/riff/audio.yaml')).toMatch(/^type: import\nfile: riff\.wav\n/);
    const asset = loadProject(root).songs[0]!.assets!.data.assets[0]!;
    expect(asset).toMatchObject({ name: 'riff', file: 'audio/riff/riff.wav', sample_rate: 48000, channels: 1, frames: 480 });
    expect((await check(root)).ok).toBe(true);
    writeFileSync(join(pkg, 'audio/riff/riff.wav'), 'changed');
    expect((await check(root)).ok).toBe(false);
  });

  it('places an insert between its neighbours by position, so no other file moves', () => {
    write('tracks/bass/inserts/eq.yaml', 'effect: eq\nposition: 1\n');
    write('tracks/bass/inserts/fader.yaml', 'effect: fader\nposition: 2\ncontrol: lane\n');
    write('tracks/bass/inserts/insert-a.yaml', 'effect: limit\nposition: 3\n');
    addPackageInsert(pkg, 'bass', { plugin: 'Crush', au: 'aufx/crsh/Demo', version: '1.0' }, 1, 'insert-b');
    expect(read('tracks/bass/inserts/insert-b.yaml')).toBe('plugin: Crush\nau: aufx/crsh/Demo\nversion: "1.0"\nposition: 2\n');
    expect(read('tracks/bass/inserts/insert-a.yaml')).toBe('effect: limit\nposition: 3\n');
    const chain = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'bass')!.data.inserts;
    // The EQ at its defaults plays nothing, so the chain Field plays is
    // the other two, in position order.
    expect(chain.map((i) => ('plugin' in i ? i.plugin : i.effect))).toEqual(['Crush', 'limit']);
  });

  it('appends after a disabled insert, so the new one plays last', () => {
    write('tracks/bass/inserts/eq.yaml', 'effect: eq\nposition: 1\npower: false\n');
    write('tracks/bass/inserts/alpha.yaml', 'plugin: Alpha\nau: aufx/alph/Demo\nversion: "1.0"\nposition: 3\n');
    const chain = packageChain(pkg, 'bass');
    expect(chain.map((r) => r.id)).toEqual(['eq', 'alpha']);
    addPackageInsert(pkg, 'bass', { plugin: 'Beta', au: 'aufx/beta/Demo', version: '1.0' }, chain.length, 'beta');
    const played = loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'bass')!.data.inserts;
    expect(played.map((i) => ('plugin' in i ? i.plugin : i.effect))).toEqual(['Alpha', 'Beta']);
  });

  it("adds an insert at the chain's end ahead of the lane's fader and pan, where field-cli plays it", () => {
    write('tracks/bass/inserts/eq.yaml', 'effect: eq\nposition: 1\n');
    write('tracks/bass/inserts/fader.yaml', 'effect: fader\nposition: 2\ncontrol: lane\n');
    write('tracks/bass/inserts/pan.yaml', 'effect: pan\nposition: 3\ncontrol: lane\n');
    addPackageInsert(pkg, 'bass', { plugin: 'Crush', au: 'aufx/crsh/Demo', version: '1.0' }, packageChain(pkg, 'bass').length, 'insert-z');
    // Between the EQ at 1 and the fader at 2, so the app plays it before
    // the fader too.
    expect(read('tracks/bass/inserts/insert-z.yaml')).toContain('position: 1.5\n');
  });

  it("knows the file each lane and insert comes from, and edits those files, keeping what else they hold", () => {
    write('tracks/bass/inserts/insert-a.yaml', '# saved: 1234\neffect: freeverb\nposition: 1\nmix: 0.3\n');
    const song = loadProject(root).songs[0]!;
    const origins = song.package!.origins!;
    expect(origins.get('master')!.inputs).toEqual([{ kind: 'lane', file: 'tracks/master/inputs/bass.yaml' }]);
    expect(origins.get('bass')!.inserts).toEqual([{ file: 'tracks/bass/inserts/insert-a.yaml', kind: 'field', effect: 'freeverb' }]);

    editPackageLane(pkg, 'tracks/master/inputs/bass.yaml', { gain_db: -6, pan: 0.25, mute: true });
    expect(read('tracks/master/inputs/bass.yaml')).toBe('position: 3.5\nnumber: 1\ngain_db: -6\npan: 0.25\nmute: true\n');
    // Back to their defaults, the keys go.
    editPackageLane(pkg, 'tracks/master/inputs/bass.yaml', { gain_db: 0, pan: 0, mute: false });
    expect(read('tracks/master/inputs/bass.yaml')).toBe('position: 3.5\nnumber: 1\n');

    editPackageInsert(pkg, 'tracks/bass/inserts/insert-a.yaml', { mix: 0.5, decay: 2 }, { mix: 0.3, decay: 1.5 });
    expect(read('tracks/bass/inserts/insert-a.yaml')).toBe('# saved: 1234\neffect: freeverb\nposition: 1\nmix: 0.5\ndecay: 2\n');
    editPackageInsert(pkg, 'tracks/bass/inserts/insert-a.yaml', { mix: 0.3 }, { mix: 0.3 });
    expect(read('tracks/bass/inserts/insert-a.yaml')).toBe('# saved: 1234\neffect: freeverb\nposition: 1\ndecay: 2\n');
    const bass = () => loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'bass')!.data;
    expect(bass().inserts).toMatchObject([{ effect: 'freeverb', decay: 2 }]);

    removePackageInsert(pkg, 'tracks/bass/inserts/insert-a.yaml');
    expect(existsSync(join(pkg, 'tracks/bass/inserts/insert-a.yaml'))).toBe(false);
    expect(bass().inserts).toEqual([]);
  });

  it("keeps a comment on the line an edit sets, in a lane's file and an insert's", () => {
    write('tracks/master/inputs/bass.yaml', 'position: 3.5\nnumber: 1\ngain_db: -3 # under the vocal\n');
    editPackageLane(pkg, 'tracks/master/inputs/bass.yaml', { gain_db: -6 });
    expect(read('tracks/master/inputs/bass.yaml')).toBe('position: 3.5\nnumber: 1\ngain_db: -6 # under the vocal\n');
    write('tracks/bass/inserts/insert-a.yaml', 'effect: freeverb\nposition: 1\nmix: 0.3 # keep the vocal dry\n');
    editPackageInsert(pkg, 'tracks/bass/inserts/insert-a.yaml', { mix: 0.5 }, { mix: 0.3 });
    expect(read('tracks/bass/inserts/insert-a.yaml')).toBe('effect: freeverb\nposition: 1\nmix: 0.5 # keep the vocal dry\n');
  });

  it("gives a package track a text that changes when any of its files does, for a view's stale guard", () => {
    const text = () => loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'bass')!.raw;
    write('tracks/bass/inserts/insert-a.yaml', 'effect: freeverb\nposition: 1\n');
    const before = text();
    expect(before).not.toBe('');
    expect(text()).toBe(before);
    write('tracks/bass/inserts/insert-a.yaml', 'effect: freeverb\nposition: 1\nmix: 0.5\n');
    expect(text()).not.toBe(before);
  });

  it("changes the output's text when another track's going moves its lanes, though its own files don't change", () => {
    write('tracks/keys/track.yaml', 'name: keys\n');
    write('tracks/master/inputs/keys.yaml', 'position: 4\nnumber: 2\n');
    const master = () => loadProject(root).songs[0]!.tracks.find((t) => t.data.name === 'master')!.raw;
    const before = master();
    // bass's lane file stays, but bass is gone, so keys is now lane 0.
    rmSync(join(pkg, 'tracks/bass'), { recursive: true });
    expect(master()).not.toBe(before);
  });

  it("writes an older package's output in tracks/main/, where its version keeps it", async () => {
    write('song.yaml', 'name: creek\nversion: 15\nrate: 48000\n');
    write('app.yaml', 'version: 15\n');
    rmSync(join(pkg, 'tracks/master'), { recursive: true });
    write('tracks/main/track.yaml', 'name: main\n');
    write('tracks/main/inputs/bass.yaml', 'position: 1\n');
    createTrack(root, 'creek', 'keys');
    expect(existsSync(join(pkg, 'tracks/main/inputs/keys.yaml'))).toBe(true);
    expect(() => createTrack(root, 'creek', 'master')).toThrow('track "master" already exists');
    addPackageInsert(pkg, 'master', { plugin: 'Alpha', au: 'aufx/alph/Demo', version: '1.0' }, 0, 'alpha');
    expect(existsSync(join(pkg, 'tracks/main/inserts/alpha.yaml'))).toBe(true);
    expect(existsSync(join(pkg, 'tracks/master'))).toBe(false);
    expect((await check(root)).ok).toBe(true);
  });

  it('refuses a second instance of a plugin without ids, as a chain in Field\'s own layout does', async () => {
    mkdirSync(join(root, '.field'), { recursive: true });
    const alpha = { format: 'au', name: 'Alpha', identifier: 'aufx/alph/Demo', version: '1.0', manufacturer: 'Demo', path: 'x', latency: 0, params: [] };
    writeFileSync(join(root, '.field/plugins.json'), JSON.stringify({ plugins: [alpha], failed: [] }));
    await addInsert(root, 'creek/bass', { plugin: 'Alpha' });
    await expect(addInsert(root, 'creek/bass', { plugin: 'Alpha' })).rejects.toThrow('is already in this chain, so every instance needs an id');
    await expect(addInsert(root, 'creek/bass', { plugin: 'Alpha', id: 'two' })).rejects.toThrow('give each existing one an `id:` in its file');
    expect(packageChain(pkg, 'bass')).toHaveLength(1);
  });

  it('retries an import whose copy failed, under the same name', async () => {
    mkdirSync(join(pkg, 'audio/riff'), { recursive: true }); // a failed attempt's folder, without audio.yaml
    const source = join(root, '..', `field-edit-retry-${Date.now()}.wav`);
    writeWavFloat32(source, 48000, [new Float32Array(48).fill(0.25)]);
    try {
      expect((await importAsset(root, 'creek', source, 'riff')).file).toBe('audio/riff/riff.wav');
    } finally {
      rmSync(source, { force: true });
    }
    expect(existsSync(join(pkg, 'audio/riff/audio.yaml'))).toBe(true);
    await expect(importAsset(root, 'creek', join(root, 'missing.wav'), 'gone')).rejects.toThrow();
    expect(existsSync(join(pkg, 'audio/gone'))).toBe(false);
  });

  it("refuses a slot no position fits, after an unpositioned insert or between two that share one", () => {
    write('tracks/bass/inserts/zeta.yaml', 'plugin: Alpha\nau: aufx/alph/Demo\nversion: "1.0"\n');
    const beta = { plugin: 'Beta', au: 'aufx/beta/Demo', version: '1.0' } as const;
    expect(() => addPackageInsert(pkg, 'bass', beta, 1, 'beta')).toThrow("there's no position between zeta.yaml in bass's inserts");
    // Before it, any position plays first.
    addPackageInsert(pkg, 'bass', beta, 0, 'beta');
    rmSync(join(pkg, 'tracks/bass/inserts'), { recursive: true });
    write('tracks/bass/inserts/a.yaml', 'effect: limit\nposition: 1\n');
    write('tracks/bass/inserts/b.yaml', 'effect: limit\nposition: 1\n');
    expect(() => addPackageInsert(pkg, 'bass', beta, 1, 'beta')).toThrow("there's no position between a.yaml and b.yaml");
    expect(packageChain(pkg, 'bass').map((r) => r.id)).toEqual(['a', 'b']);
  });
});
