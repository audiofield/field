import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AudiodClient } from '../audiod/client.js';
import { writeWavFloat32 } from '../audio/wav.js';
import { placedWindow } from '../generators/stem.js';
import { loadProject } from '../model/project.js';
import { check } from './check.js';
import { scaffoldSong } from './create.js';
import { init } from './init.js';
import { TempoMap } from '../time/tempo.js';
import { timeHash } from '../package/time.js';
import { runUi, staticFile } from './ui.js';
import { editPackageClip, type ClipGesture } from './ui-package.js';
import { ownerClock } from './ui-timeline.js';

// `field ui` serves the client's build output over loopback HTTP. A request
// path resolves inside that directory or not at all.

describe('static files', () => {
  const dist = join('/pkg', 'ui', 'dist');

  it('serves index.html for the root and files beneath the build output', () => {
    expect(staticFile(dist, '/')).toBe(join(dist, 'index.html'));
    expect(staticFile(dist, '/assets/app.js')).toBe(join(dist, 'assets', 'app.js'));
  });

  it('refuses a path that climbs out, including into a sibling named like dist', () => {
    expect(staticFile(dist, '/../dist-evil/secret')).toBeUndefined();
    expect(staticFile(dist, '/../../etc/passwd')).toBeUndefined();
    expect(staticFile(dist, '/..')).toBeUndefined();
  });
});

describe('starting field ui', () => {
  it('refuses a taken --port before it touches the daemon', async () => {
    // Loading the session replaces whatever the daemon is playing, so a
    // port that cannot be bound has to be found before that, not after.
    const root = mkdtempSync(join(tmpdir(), 'field-ui-port-'));
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const address = taken.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      init({ dir: root, name: 'album' });
      scaffoldSong(root, 'creek');
      await expect(runUi(root, 'creek', { port, open: false })).rejects.toThrow(
        `port ${port} is already in use`,
      );
      // No daemon was spawned for this project.
      await expect(AudiodClient.connect(root, { spawnIfNeeded: false })).rejects.toThrow('not running');
    } finally {
      taken.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// `field ui`'s clip edits on a song package: a lane's window, an audio
// part placed at a time or by its bar, and a generated part, each written
// back into the file the clip comes from (song-packages.md §9.14).

describe('editing a clip in a song package', () => {
  const RATE = 48000;
  const FLICKS = 14700; // a frame at 48 kHz
  const f = (frames: number) => frames * FLICKS;
  const BEAT = 24000; // at 120 bpm
  const BAR = 4 * BEAT;
  let root: string;
  let pkg: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'field-ui-clips-'));
    init({ dir: root, name: 'album' });
    pkg = join(root, 'songs', 'creek.field');
    write('song.yaml', 'name: creek\nversion: 16\nrate: 48000\n');
    write('app.yaml', 'version: 16\n');
    write('time/a.yaml', 'source: s1\nrange: [0]\nat: start\ntempo: 120\n');
    write('tracks/master/track.yaml', 'name: master\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(rel: string, text: string): void {
    mkdirSync(dirname(join(pkg, rel)), { recursive: true });
    writeFileSync(join(pkg, rel), text);
  }
  const read = (rel: string) => readFileSync(join(pkg, rel), 'utf8');

  // Eight seconds of audio, its comp placing all of it, and a part on
  // `track` placing that comp.
  function audioPart(track: string, id: string, part: string): void {
    const file = join(pkg, 'audio', id, `${id}.wav`);
    mkdirSync(dirname(file), { recursive: true });
    writeWavFloat32(file, RATE, [Float32Array.from({ length: 8 * RATE }, (_, i) => (i % 100) / 100)]);
    const bytes = readFileSync(file);
    write(
      `audio/${id}/audio.yaml`,
      `type: take\nfile: ${id}.wav\nsha256: ${createHash('sha256').update(bytes).digest('hex')}\nbytes: ${bytes.length}\n` +
        `sample_rate: 48000\nbit_depth: 32\nchannels: 1\nframes: ${8 * RATE}\n`,
    );
    write(`comps/${id}.yaml`, `inputs:\n  - audio: ${id}\n    duration: ${f(8 * RATE)}\n`);
    write(`tracks/${track}/parts/${id}.yaml`, part);
    write(`tracks/${track}/track.yaml`, `name: ${track}\n`);
    write(`tracks/master/inputs/${track}.yaml`, 'position: 1\nnumber: 1\n');
  }

  const song = () => loadProject(root).songs.find((s) => s.name === 'creek')!;
  // The gesture as field ui hands it over, its files written as field ui
  // writes them.
  function edit(track: string, index: number, gesture: ClipGesture) {
    const loaded = song();
    const owner = loaded.tracks.find((t) => t.data.name === track)!;
    const result = editPackageClip(
      {
        songDir: pkg,
        song: loaded,
        owner,
        index,
        origin: loaded.package!.origins!.get(track)!.inputs[index],
        clock: ownerClock(owner, loaded, RATE),
        rate: RATE,
      },
      gesture,
    );
    if (result.ok) {
      for (const [file, text] of result.files) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    }
    return result;
  }
  // Each clip of a kind on a track as the song reads back: where it
  // starts, how long it plays, and where it reads its source from, in
  // samples.
  function clips(track: string, kind: 'track' | 'audio' | 'notes') {
    const loaded = song();
    const owner = loaded.tracks.find((t) => t.data.name === track)!;
    const { tempo } = ownerClock(owner, loaded, RATE);
    return owner.data.inputs
      .filter((e) => e[kind] !== undefined)
      .map((e) => {
        const w = placedWindow(e, tempo);
        return [w.start, w.duration, e.source_offset];
      });
  }
  const clean = async () => {
    const result = await check(root);
    expect(result.diagnostics.filter((d) => d.severity !== 'warning')).toEqual([]);
  };

  describe('a lane', () => {
    beforeEach(() => {
      write('tracks/bass/track.yaml', 'name: bass\n');
      write('tracks/master/inputs/bass.yaml', 'position: 1\nnumber: 1\ngain_db: -3\nat: [2] # the verse\nduration: [2]\n');
    });

    it("moves its window, keeping the lane's spelling and comment", async () => {
      expect(edit('master', 0, { op: 'move', delta: BAR }).ok).toBe(true);
      expect(read('tracks/master/inputs/bass.yaml')).toBe('position: 1\nnumber: 1\ngain_db: -3\nat: [3] # the verse\nduration: [2]\n');
      expect(clips('master', 'track')).toEqual([[2 * BAR, 2 * BAR, 0]]);
      await clean();
    });

    it('splits into a second lane file naming its child, which reads on where the first stops', async () => {
      expect(edit('master', 0, { op: 'split', offset: BAR }).ok).toBe(true);
      expect(read('tracks/master/inputs/bass.yaml')).toBe('position: 1\nnumber: 1\ngain_db: -3\nat: [2] # the verse\nduration: [1]\n');
      expect(read('tracks/master/inputs/bass.2.yaml')).toBe(
        'track: bass\nposition: 1\nnumber: 1\ngain_db: -3\nat: [3] # the verse\nduration: [1]\nsource_offset: 96000\n',
      );
      expect(clips('master', 'track')).toEqual([
        [BAR, BAR, 0],
        [2 * BAR, BAR, BAR],
      ]);
      expect(song().tracks.find((t) => t.data.name === 'master')!.data.inputs.map((e) => e.gain_db)).toEqual([-3, -3]);
      await clean();
    });

    it('trims its front and its end', async () => {
      expect(edit('master', 0, { op: 'stretch', edge: 'start', offset: BEAT }).ok).toBe(true);
      expect(clips('master', 'track')).toEqual([[BAR + BEAT, 2 * BAR - BEAT, BEAT]]);
      expect(edit('master', 0, { op: 'stretch', edge: 'end', offset: BAR }).ok).toBe(true);
      expect(clips('master', 'track')).toEqual([[BAR + BEAT, BAR, BEAT]]);
      await clean();
    });

    it('refuses to split or front-trim a looped lane, or one placing a track at another rate', () => {
      write('tracks/master/inputs/bass.yaml', 'position: 1\nat: [2]\nduration: [2]\nloop: { every: [1] }\n');
      expect(edit('master', 0, { op: 'split', offset: BAR })).toEqual({ ok: false, message: 'a looped clip cannot be split — remove the loop first' });
      expect(edit('master', 0, { op: 'stretch', edge: 'start', offset: BEAT })).toEqual({
        ok: false,
        message: 'a looped clip cannot be trimmed at the front — remove the loop first',
      });
      write('tracks/master/inputs/bass.yaml', 'position: 1\nat: [2]\nduration: [2]\n');
      write('tracks/bass/track.yaml', 'name: bass\nrate: 44100\n');
      expect(edit('master', 0, { op: 'split', offset: BAR })).toEqual({ ok: false, message: 'a cross-rate track cannot be split yet' });
    });

    it('refuses a lane the output plays a stray track in, which has no file', () => {
      write('tracks/keys/track.yaml', 'name: keys\n');
      expect(edit('master', 1, { op: 'move', delta: BAR })).toEqual({
        ok: false,
        message: "not written: keys plays on the output with no lane file of its own, which the UI doesn't write yet",
      });
    });
  });

  describe('an audio part at a time', () => {
    beforeEach(() => {
      audioPart(
        'vox',
        'take-1',
        `comp: take-1\nat: ${f(BAR)}\nduration: ${f(2 * BAR)}\nsource_offset: ${f(BEAT)}\nfade_in: 480\nfade_out: 960\nraised: { at: 2026-11-04T14:30:00.000Z }\n`,
      );
    });

    it('moves it in flicks', async () => {
      expect(clips('vox', 'audio')).toEqual([[BAR, 2 * BAR, BEAT]]);
      expect(edit('vox', 0, { op: 'move', delta: BEAT + 7 }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toContain(`at: ${f(BAR + BEAT + 7)}\nduration: ${f(2 * BAR)}\n`);
      expect(clips('vox', 'audio')).toEqual([[BAR + BEAT + 7, 2 * BAR, BEAT]]);
      await clean();
    });

    it('splits into a second part placing the same comp, raised where the first is', async () => {
      expect(edit('vox', 0, { op: 'split', offset: BAR }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toBe(
        `comp: take-1\nat: ${f(BAR)}\nduration: ${f(BAR)}\nsource_offset: ${f(BEAT)}\nfade_in: 480\nraised: { at: 2026-11-04T14:30:00.000Z }\n`,
      );
      expect(read('tracks/vox/parts/take-1-2.yaml')).toBe(
        `comp: take-1\nat: ${f(2 * BAR)}\nduration: ${f(BAR)}\nsource_offset: ${f(BAR + BEAT)}\nfade_out: 960\nraised: { at: 2026-11-04T14:30:00.000Z }\n`,
      );
      expect(clips('vox', 'audio')).toEqual([
        [BAR, BAR, BEAT],
        [2 * BAR, BAR, BAR + BEAT],
      ]);
      await clean();
    });

    it('trims its front and its end', async () => {
      expect(edit('vox', 0, { op: 'stretch', edge: 'start', offset: BEAT }).ok).toBe(true);
      expect(clips('vox', 'audio')).toEqual([[BAR + BEAT, 2 * BAR - BEAT, 2 * BEAT]]);
      expect(edit('vox', 0, { op: 'stretch', edge: 'end', offset: BAR }).ok).toBe(true);
      expect(clips('vox', 'audio')).toEqual([[BAR + BEAT, BAR, 2 * BEAT]]);
      // A trim under its fades is refused, as in a track file.
      expect(edit('vox', 0, { op: 'stretch', edge: 'end', offset: 1000 })).toMatchObject({
        ok: false,
        message: expect.stringContaining('would outgrow'),
      });
      await clean();
    });

    it('refuses a part that loops, that another part covers, or that sits in a song of several time records', () => {
      write('tracks/vox/parts/take-1.yaml', `comp: take-1\nduration: ${f(2 * BAR)}\nloop: { every: ${f(BAR)} }\n`);
      expect(edit('vox', 0, { op: 'move', delta: BEAT })).toEqual({
        ok: false,
        message:
          'not written: tracks/vox/parts/take-1.yaml loops, so it plays as a clip for each repetition, and the UI edits a part only where it plays as one clip',
      });
      write('tracks/vox/parts/take-1.yaml', `comp: take-1\nduration: ${f(2 * BAR)}\nraised: { at: 2026-11-04T14:30:00.000Z }\n`);
      write('tracks/vox/parts/over.yaml', `comp: take-1\nat: ${f(BAR / 2)}\nduration: ${f(BAR / 2)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      expect(edit('vox', 0, { op: 'move', delta: BEAT })).toMatchObject({
        ok: false,
        message: expect.stringContaining(
          'tracks/vox/parts/take-1.yaml plays as more than one clip or as only part of one, where another part covers it',
        ),
      });
      // The part over it plays whole, so it edits.
      expect(edit('vox', 1, { op: 'move', delta: BEAT }).ok).toBe(true);
      rmSync(join(pkg, 'tracks/vox/parts/over.yaml'));
      write('time/b.yaml', `source: s1\nrange: [${f(BAR)}]\nat: end\ntempo: 120\n`);
      expect(edit('vox', 0, { op: 'move', delta: BEAT })).toMatchObject({
        ok: false,
        message: expect.stringContaining('sits on its source in a song whose time has several records'),
      });
    });

    it('splits a part chosen over a newer one, each half chosen over it where it plays', async () => {
      audioPart('vox', 'take-2', `comp: take-2\nat: ${f(BAR)}\nduration: ${f(2 * BAR)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      write(
        'tracks/vox/parts/take-1.yaml',
        `comp: take-1\nat: ${f(BAR)}\nduration: ${f(2 * BAR)}\nraised: { at: 2026-11-04T14:30:00.000Z }\nover:\n  - from: ${f(BAR)}\n    to: ${f(3 * BAR)}\n`,
      );
      const played = () => {
        const loaded = song();
        const owner = loaded.tracks.find((t) => t.data.name === 'vox')!;
        const { tempo } = ownerClock(owner, loaded, RATE);
        return owner.data.inputs.filter((e) => e.audio !== undefined).map((e) => [e.audio, placedWindow(e, tempo).start, placedWindow(e, tempo).duration]);
      };
      expect(played()).toEqual([['take-1', BAR, 2 * BAR]]);
      expect(edit('vox', 0, { op: 'split', offset: BAR }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toContain(`over:\n  - from: ${f(BAR)}\n    to: ${f(2 * BAR)}\n`);
      expect(read('tracks/vox/parts/take-1-2.yaml')).toContain(`over:\n  - from: ${f(2 * BAR)}\n    to: ${f(3 * BAR)}\n`);
      expect(played()).toEqual([
        ['take-1', BAR, BAR],
        ['take-1', 2 * BAR, BAR],
      ]);
      // Moved, it is still chosen where it plays now.
      expect(edit('vox', 1, { op: 'move', delta: -BEAT }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1-2.yaml')).toContain(`over:\n  - from: ${f(2 * BAR - BEAT)}\n    to: ${f(3 * BAR - BEAT)}\n`);
      await clean();
    });

    it('keeps a slipped part chosen where it plays, its slip and all, through a split, a move, and a trim', async () => {
      // Slipped a beat, the part plays from a bar and a beat for two bars,
      // and its range says so.
      audioPart('vox', 'take-2', `comp: take-2\nat: ${f(BAR)}\nduration: ${f(3 * BAR)}\nraised: { at: 2026-11-04T14:31:00.000Z }\n`);
      write(
        'tracks/vox/parts/take-1.yaml',
        `comp: take-1\nat: ${f(BAR)}\nduration: ${f(2 * BAR)}\nslip: ${f(BEAT)}\nraised: { at: 2026-11-04T14:30:00.000Z }\n` +
          `over:\n  - from: ${f(BAR + BEAT)}\n    to: ${f(3 * BAR + BEAT)}\n`,
      );
      // The take heard in the middle of each of the twelve beats from bar
      // 2, clear of the seams' crossfades.
      const heard = () => {
        const loaded = song();
        const owner = loaded.tracks.find((t) => t.data.name === 'vox')!;
        const { tempo } = ownerClock(owner, loaded, RATE);
        const windows = owner.data.inputs.filter((e) => e.audio !== undefined).map((e) => ({ audio: e.audio, ...placedWindow(e, tempo) }));
        return Array.from({ length: 12 }, (_, k) => {
          const at = BAR + k * BEAT + BEAT / 2;
          return windows.filter((w) => w.start <= at && at < w.start + w.duration!).map((w) => w.audio).join('+');
        });
      };
      // The input that is take-1's clip starting at `start`.
      const clip = (start: number) => {
        const loaded = song();
        const owner = loaded.tracks.find((t) => t.data.name === 'vox')!;
        const { tempo } = ownerClock(owner, loaded, RATE);
        return owner.data.inputs.findIndex((e) => e.audio === 'take-1' && placedWindow(e, tempo).start === start);
      };
      const take = (one: number[]) => Array.from({ length: 12 }, (_, k) => (one.includes(k) ? 'take-1' : 'take-2'));
      const beats = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
      expect(heard()).toEqual(take(beats(1, 9)));
      expect(edit('vox', clip(BAR + BEAT), { op: 'split', offset: BAR }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toContain(`over:\n  - from: ${f(BAR + BEAT)}\n    to: ${f(2 * BAR + BEAT)}\n`);
      expect(read('tracks/vox/parts/take-1-2.yaml')).toContain(`over:\n  - from: ${f(2 * BAR + BEAT)}\n    to: ${f(3 * BAR + BEAT)}\n`);
      expect(heard()).toEqual(take(beats(1, 9)));
      // The second half moved a beat later is still chosen where it plays
      // now, and the newer part plays in the beat it left.
      expect(edit('vox', clip(2 * BAR + BEAT), { op: 'move', delta: BEAT }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1-2.yaml')).toContain(`over:\n  - from: ${f(2 * BAR + 2 * BEAT)}\n    to: ${f(3 * BAR + 2 * BEAT)}\n`);
      expect(heard()).toEqual(take([...beats(1, 5), ...beats(6, 10)]));
      // The first half trimmed a beat at its front keeps its range where
      // it still plays.
      expect(edit('vox', clip(BAR + BEAT), { op: 'stretch', edge: 'start', offset: BEAT }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toContain(`over:\n  - from: ${f(BAR + 2 * BEAT)}\n    to: ${f(2 * BAR + BEAT)}\n`);
      expect(heard()).toEqual(take([...beats(2, 5), ...beats(6, 10)]));
      await clean();
    });

    it("refuses a part on a track at another rate than the session's", () => {
      write('tracks/vox/track.yaml', 'name: vox\nrate: 44100\n');
      expect(edit('vox', 0, { op: 'move', delta: BEAT })).toEqual({
        ok: false,
        message: "a cross-rate track's clips cannot be moved, split, or trimmed yet",
      });
    });
  });

  describe('an audio part anchored to its bar', () => {
    beforeEach(() => {
      audioPart(
        'vox',
        'take-1',
        `comp: take-1\nanchor: bar\nbar: [2]\nat: ${f(BAR)}\nduration: ${f(2 * BAR)}\nraised: { at: 2026-11-04T14:30:00.000Z }\n`,
      );
    });

    it('moves it to the tick it lands nearest, setting its bar and keeping its at in step', async () => {
      expect(edit('vox', 0, { op: 'move', delta: BEAT + 7 }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toBe(
        `comp: take-1\nanchor: bar\nbar: [2, 2]\nat: ${f(BAR + BEAT)}\nduration: ${f(2 * BAR)}\nraised: { at: 2026-11-04T14:30:00.000Z }\n`,
      );
      expect(clips('vox', 'audio')).toEqual([[BAR + BEAT, 2 * BAR, 0]]);
      await clean();
    });

    it('moves it by the bars a kept tempo ramp plays, as the reader places it', async () => {
      // A ramp from 120 to 60 over two bars, kept beside the one record it
      // was written with.
      const ramp = { tempo: [{ at: 0, bpm: 120, ramp: 'linear' }, { at: 7680, bpm: 60 }], meter: [{ at: 0, numerator: 4, denominator: 4 }] };
      write('song.yaml', `name: creek\nversion: 16\nrate: 48000\ntime: ${JSON.stringify(ramp)}\ntime_sha256: ${timeHash([read('time/a.yaml')])}\n`);
      const map = new TempoMap(ramp.tempo as ConstructorParameters<typeof TempoMap>[0], RATE);
      const bar2 = Math.round(map.ticksToSamples(3840));
      const beat2 = Math.round(map.ticksToSamples(4800));
      expect(clips('vox', 'audio')[0]![0]).toBe(bar2);
      expect(edit('vox', 0, { op: 'move', delta: beat2 - bar2 }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toContain('bar: [2, 2]\n');
      expect(clips('vox', 'audio')[0]![0]).toBe(beat2);
      await clean();
    });

    it('splits on the grid, the second half placed by its own bar', async () => {
      expect(edit('vox', 0, { op: 'split', offset: BAR + 5 }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1-2.yaml')).toBe(
        `comp: take-1\nanchor: bar\nbar: [3]\nat: ${f(2 * BAR)}\nduration: ${f(BAR)}\nraised: { at: 2026-11-04T14:30:00.000Z }\nsource_offset: ${f(BAR)}\n`,
      );
      expect(clips('vox', 'audio')).toEqual([
        [BAR, BAR, 0],
        [2 * BAR, BAR, BAR],
      ]);
      await clean();
    });

    it('trims its front to the grid and its end anywhere', async () => {
      expect(edit('vox', 0, { op: 'stretch', edge: 'start', offset: 2 * BEAT }).ok).toBe(true);
      expect(read('tracks/vox/parts/take-1.yaml')).toContain('bar: [2, 3]\n');
      expect(clips('vox', 'audio')).toEqual([[BAR + 2 * BEAT, 2 * BAR - 2 * BEAT, 2 * BEAT]]);
      expect(edit('vox', 0, { op: 'stretch', edge: 'end', offset: BAR + 3 }).ok).toBe(true);
      expect(clips('vox', 'audio')).toEqual([[BAR + 2 * BEAT, BAR + 3, 2 * BEAT]]);
      await clean();
    });
  });

  describe('a generated part', () => {
    beforeEach(() => {
      write('tracks/keys/track.yaml', 'name: keys\ninstrument: pad\n');
      mkdirSync(join(root, 'shared/instruments'), { recursive: true });
      writeFileSync(join(root, 'shared/instruments/pad.scd'), '// a voice\n');
      write('tracks/master/inputs/keys.yaml', 'position: 1\n');
      write('notes/riff.yaml', 'notes:\n  - {at: [1], length: [4], note: C3}\ncontrols: []\nbends: []\n');
      write(
        'tracks/keys/parts/keys.yaml',
        `anchor: bar\nbar: [2]\nat: ${f(BAR)}\nduration: ${f(2 * BAR)}\nentry:\n  notes: riff\n  at: [2]\n  duration: [2]\n`,
      );
    });

    it('moves its entry, and the place the app plays its render with it', async () => {
      expect(edit('keys', 0, { op: 'move', delta: BAR }).ok).toBe(true);
      expect(read('tracks/keys/parts/keys.yaml')).toBe(
        `anchor: bar\nbar: [3]\nat: ${f(2 * BAR)}\nduration: ${f(2 * BAR)}\nentry:\n  notes: riff\n  at: [3]\n  duration: [2]\n`,
      );
      expect(clips('keys', 'notes')).toEqual([[2 * BAR, 2 * BAR, 0]]);
      await clean();
    });

    it("keeps it anchored to its time on a track with its own time, whose bars the app would count in the song's", async () => {
      // Bar 2 of 7/8 at 120 is 1.75 s in, and a 7/8 bar is that long.
      const seven = 1.75 * RATE;
      write('tracks/keys/track.yaml', 'name: keys\ninstrument: pad\ntime:\n  meter:\n    - at: 0\n      numerator: 7\n      denominator: 8\n');
      write('tracks/keys/parts/keys.yaml', `at: ${f(seven)}\nduration: ${f(2 * seven)}\nentry:\n  notes: riff\n  at: [2]\n  duration: [2]\n`);
      expect(edit('keys', 0, { op: 'move', delta: seven }).ok).toBe(true);
      expect(read('tracks/keys/parts/keys.yaml')).toBe(`at: ${f(2 * seven)}\nduration: ${f(2 * seven)}\nentry:\n  notes: riff\n  at: [3]\n  duration: [2]\n`);
      await clean();
    });

    it('splits into a second part whose entry has an id of its own', async () => {
      expect(edit('keys', 0, { op: 'split', offset: BAR }).ok).toBe(true);
      expect(read('tracks/keys/parts/keys-part-2.yaml')).toBe(
        `anchor: bar\nbar: [3]\nat: ${f(2 * BAR)}\nduration: ${f(BAR)}\nentry:\n  id: part-2\n  notes: riff\n  at: [3]\n  duration: [1]\n  source_offset: ${BAR}\n`,
      );
      expect(clips('keys', 'notes')).toEqual([
        [BAR, BAR, 0],
        [2 * BAR, BAR, BAR],
      ]);
      await clean();
    });

    it('trims its front and its end', async () => {
      expect(edit('keys', 0, { op: 'stretch', edge: 'start', offset: BEAT }).ok).toBe(true);
      expect(clips('keys', 'notes')).toEqual([[BAR + BEAT, 2 * BAR - BEAT, BEAT]]);
      expect(edit('keys', 0, { op: 'stretch', edge: 'end', offset: BAR }).ok).toBe(true);
      expect(clips('keys', 'notes')).toEqual([[BAR + BEAT, BAR, BEAT]]);
      expect(read('tracks/keys/parts/keys.yaml')).toContain(`bar: [2, 2]\nat: ${f(BAR + BEAT)}\nduration: ${f(BAR)}\n`);
      await clean();
    });

    it("refuses a generated part on a track at another rate than the session's", () => {
      write('tracks/keys/track.yaml', 'name: keys\ninstrument: pad\nrate: 44100\n');
      for (const gesture of [
        { op: 'split', offset: BAR },
        { op: 'move', delta: BAR },
        { op: 'stretch', edge: 'start', offset: BEAT },
      ] as const) {
        expect(edit('keys', 0, gesture)).toEqual({ ok: false, message: "a cross-rate track's clips cannot be moved, split, or trimmed yet" });
      }
      expect(read('tracks/keys/parts/keys.yaml')).toBe(
        `anchor: bar\nbar: [2]\nat: ${f(BAR)}\nduration: ${f(2 * BAR)}\nentry:\n  notes: riff\n  at: [2]\n  duration: [2]\n`,
      );
    });

    it('refuses to split a generation, whose second half would have no takes', () => {
      write(
        'tracks/keys/parts/keys.yaml',
        `entry:\n  generative: { prompt: pad, duration_seconds: 4 }\n  anchor: absolute\n  duration: ${2 * BAR}\n`,
      );
      expect(edit('keys', 0, { op: 'split', offset: BAR })).toEqual({
        ok: false,
        message:
          'not written: tracks/keys/parts/keys.yaml holds a generative: entry, whose takes go by its name, so its second half would have none',
      });
    });
  });
});
