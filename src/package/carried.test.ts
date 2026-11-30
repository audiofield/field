import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonBinary } from '../audiod/client.js';
import { readWav, writeWavFloat32 } from '../audio/wav.js';
import { buildLabels } from '../commands/build.js';
import { check } from '../commands/check.js';
import { init } from '../commands/init.js';
import { loadProject } from '../model/project.js';

// A song package another app wrote, whose drum track plays notes through
// that app's own sample kit, which isn't a SuperCollider program. Each of
// the track's parts carries the app's render of its notes, and places it
// by its bar, with nothing but the notes in its entry.

const binary = (() => {
  try {
    return daemonBinary();
  } catch {
    return undefined;
  }
})();

const FLICKS = 14700; // a frame at 48 kHz
const f = (frames: number) => frames * FLICKS;
// A bar at 120 in 4/4: 2 s, 96000 frames.
const BAR = 96000;
const TRACK = 'songs/creek.field/tracks/drums/track.yaml';

let root: string;
let pkg: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-carried-'));
  init({ dir: root, name: 'album' });
  pkg = join(root, 'songs', 'creek.field');
  write('song.yaml', 'name: creek\ntitle: Creek\nid: 46DB578F-684C-4DDC-8427-BA5E1D9F08F8\nversion: 16\nrate: 48000\n');
  write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n');
  write('tracks/master/track.yaml', 'name: master\n');
  write('tracks/master/inputs/drums.yaml', 'position: 1\n');
  write('tracks/drums/track.yaml', 'name: drums\ninstrument: drums.sfz\n');
  // Bars 2 to 4 play the verse, the chorus, whose entry has an id, and the
  // outro.
  section('verse', 2, (i) => (i % 100) / 100);
  section('chorus', 3, (i) => -(i % 50) / 100, 'id: hook\n  ');
  section('outro', 4, () => 0.25);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  const path = join(pkg, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `# saved: 0000\n${text}`);
}

// A bar-long section of notes, the part that places it at `bar`, and the
// app's render of it, a bar whose sample i is `value(i)`. `entry` goes
// before the notes in the part's entry.
function section(name: string, bar: number, value: (i: number) => number, entry = ''): void {
  write(`notes/${name}.yaml`, 'notes:\n  - {at: [1], length: [0, 1], note: 36}\ncontrols: []\nbends: []\n');
  mkdirSync(join(pkg, 'renders'), { recursive: true });
  writeWavFloat32(join(pkg, `renders/${name}-key.wav`), 48000, [Float32Array.from({ length: BAR }, (_, i) => value(i))]);
  write(
    `tracks/drums/parts/${name}.yaml`,
    `source: s1\nanchor: bar\nbar: [${bar}]\nat: ${f((bar - 1) * BAR)}\nduration: ${f(BAR)}\nrender: ${name}-key\nentry:\n  ${entry}notes: ${name}\n`,
  );
}

const messages = async () => (await check(root)).diagnostics.map((d) => `${d.file}: ${d.severity ?? 'error'}: ${d.message}`);
const placed = () =>
  loadProject(root)
    .songs[0]!.tracks.find((t) => t.data.name === 'drums')!
    .data.inputs.map((e) => [e.notes, e.at, e.duration, e.mute]);

describe('a track whose instrument field-cli can\'t run', () => {
  it('passes check, with one warning for the track however many parts it has', async () => {
    expect(await messages()).toEqual([
      `${TRACK}: warning: drums.sfz isn't a SuperCollider program, so field-cli plays this track's notes from the renders its parts carry, and can't render them again`,
    ]);
    expect((await check(root)).ok).toBe(true);
  });

  it("places a part whose entry gives no place by the part's bar, which moves with the tempo", () => {
    expect(placed()).toEqual([
      ['chorus', 2 * BAR, BAR, false],
      ['outro', 3 * BAR, BAR, false],
      ['verse', BAR, BAR, false],
    ]);
    // At 60, a bar is 4 s, and bar 2 starts 4 s in.
    write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 60\nmeter: { numerator: 4, denominator: 4 }\n');
    expect(placed()).toEqual([
      ['chorus', 4 * BAR, BAR, false],
      ['outro', 6 * BAR, BAR, false],
      ['verse', 2 * BAR, BAR, false],
    ]);
  });

  it('plays a part with no window of its own for as long as its render, not as its notes would ring', () => {
    // Bar 1 plays twice, so the verse's bar 2 plays third, and a marker
    // past the end gives every part something after it.
    write('time/b.yaml', `source: s1\nrange: [0, ${f(BAR)}]\nat: { segment: a, position: ${f(BAR)} }\ntempo: 120\nmeter: { numerator: 4, denominator: 4 }\n`);
    write('markers/after.yaml', `start: { source: s1, position: ${f(12 * BAR)} }\n`);
    write('tracks/drums/parts/verse.yaml', `source: s1\nat: ${f(BAR)}\nrender: verse-key\nentry:\n  notes: verse\n`);
    expect(placed().find(([notes]) => notes === 'verse')).toEqual(['verse', 2 * BAR, BAR, false]);
  });

  it("mutes a part whose render isn't in the package, and check says it plays nothing", async () => {
    rmSync(join(pkg, 'renders/verse-key.wav'));
    expect(placed()).toEqual([
      ['chorus', 2 * BAR, BAR, false],
      ['outro', 3 * BAR, BAR, false],
      ['verse', BAR, BAR, true],
    ]);
    expect(await messages()).toContain(
      "songs/creek.field/tracks/drums/parts/verse.yaml: warning: plays notes through drums.sfz, which field-cli can't run, and carries no render of them in renders/, so it plays nothing",
    );
    expect((await check(root)).ok).toBe(true);
  });

  describe.skipIf(binary === undefined)('built', () => {
    it("plays each part's carried render at its bar, sample for sample", async () => {
      await buildLabels(root, ['//songs/creek/track:drums']);
      const rendered = readWav(join(root, '.field/out/songs/creek/track/drums.wav')).channels[0]!;
      expect(rendered.length).toBe(4 * BAR);
      for (const i of [0, 1, BAR - 1]) expect(rendered[i]).toBe(0);
      for (const i of [0, 1, 99, 1234, BAR - 1]) expect(rendered[BAR + i]).toBeCloseTo((i % 100) / 100, 6);
      for (const i of [0, 1, 49, 1234, BAR - 1]) expect(rendered[2 * BAR + i]).toBeCloseTo(-(i % 50) / 100, 6);
      for (const i of [0, BAR - 1]) expect(rendered[3 * BAR + i]).toBe(0.25);
    });

    it('leaves each part and the render it names as the app wrote them', async () => {
      const parts = ['chorus', 'outro', 'verse'].map((name) => join(pkg, `tracks/drums/parts/${name}.yaml`));
      const before = parts.map((part) => readFileSync(part, 'utf8'));
      await buildLabels(root, ['//songs/creek/...']);
      expect(parts.map((part) => readFileSync(part, 'utf8'))).toEqual(before);
      expect(readdirSync(join(pkg, 'renders')).sort()).toEqual(['chorus-key.wav', 'outro-key.wav', 'verse-key.wav']);
    });
  });
});
