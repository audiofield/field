import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeWavFloat32 } from '../audio/wav.js';
import { createSong } from '../commands/create.js';
import { importAsset } from '../commands/import.js';
import { init } from '../commands/init.js';
import { compileSession } from '../graph/live.js';
import { yamlText } from '../package/write.js';
import { writeCompactSong, type CompactTexts } from '../testing/compact-song.js';
import { loadProject } from './project.js';

// The `seq:` claim (sequencer.md §3.6): compiled with `seq:creek/keys`
// open, the session plays keys' notes live through the input, so it
// leaves out the renders of its part and its MIDI take and keeps its
// audio. A `keys:` input plays beside the renders.

// A stand-in for sclang in the voice-render contract: a short silent WAV
// at FIELD_OUTPUT, and a line in STUB_RUNS for each render.
const STUB = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require('node:fs');
appendFileSync(process.env.STUB_RUNS, process.env.FIELD_OUTPUT + '\\n');
const rate = Number(process.env.FIELD_SAMPLE_RATE);
const channels = Number(process.env.FIELD_CHANNELS);
const data = Buffer.alloc(Math.round(Number(process.env.FIELD_DURATION) * rate) * channels * 2);
const header = Buffer.alloc(44);
header.write('RIFF', 0);
header.writeUInt32LE(36 + data.length, 4);
header.write('WAVEfmt ', 8);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20);
header.writeUInt16LE(channels, 22);
header.writeUInt32LE(rate, 24);
header.writeUInt32LE(rate * channels * 2, 28);
header.writeUInt16LE(channels * 2, 32);
header.writeUInt16LE(16, 34);
header.write('data', 36);
header.writeUInt32LE(data.length, 40);
writeFileSync(process.env.FIELD_OUTPUT, Buffer.concat([header, data]));
`;

// keys plays the hit, the part riff at bar 2, and its record entry, whose
// one MIDI take starts at bar 2, a quarter note at 120 bpm, as `field
// record` lands one.
const KEYS = ['instrument: pad', 'inputs:', '  - audio: hit', '    at: [1]', '  - id: verse', '    notes: riff', '    at: [2]', '  - record:'];
const TAKE = 'take-20261016-101500';
const TAKE_FILE = `audio/keys/${TAKE}.notes.yaml`;
const TAKE_NOTES = 'length: 1920\nnotes:\n  - {at: 0, length: 960, note: 60, velocity: 100}\ncontrols: []\nbends: []\n';
const FILES = {
  'notes/riff.yaml': 'notes:\n  - {at: [1], length: [0, 1], note: C3}\ncontrols: []\nbends: []\n',
  'audio/keys/takes.yaml': [
    'record: keys',
    `chosen: ${TAKE}`,
    'takes:',
    `  - asset: ${TAKE}`,
    '    started_at_samples: 96000',
    '    started_at_ticks: 3840',
    '    latency: 0',
    '    sources: [Field Keys]',
    '    recorded_at: 2026-10-16T10:15:00.000-06:00',
  ],
};

let root: string;
let runs: string;
let ledger: string;

// The song as keys alone, or with the tracks given, written as its package.
function writeSong(texts: CompactTexts = {}): void {
  writeCompactSong(root, 'creek', { assets: ledger, files: FILES, ...texts, tracks: { keys: KEYS, ...texts.tracks } });
}
const saved = { sclang: process.env['FIELD_SCLANG'], runs: process.env['STUB_RUNS'] };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'field-live-notes-'));
  runs = join(root, 'runs.log');
  const stub = join(root, 'sclang');
  writeFileSync(stub, STUB);
  chmodSync(stub, 0o755);
  process.env['FIELD_SCLANG'] = stub;
  process.env['STUB_RUNS'] = runs;

  init({ dir: root, name: 'live-notes' });
  createSong(root, 'creek');
  writeFileSync(join(root, 'shared/instruments/pad.scd'), '// a voice\n');
  const hit = join(root, 'hit.wav');
  const tone = Float32Array.from({ length: 4800 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / 48000));
  writeWavFloat32(hit, 48000, [tone, tone]);
  await importAsset(root, 'creek', hit, 'hit');
  // The ledger: the import, and the MIDI take on keys' record entry,
  // whose notes file is in the package as the import's audio is.
  mkdirSync(join(root, 'songs/creek.field/audio/keys'), { recursive: true });
  writeFileSync(join(root, 'songs/creek.field', TAKE_FILE), TAKE_NOTES);
  ledger = yamlText({
    assets: [
      ...loadProject(root).songs[0]!.assets!.data.assets,
      { name: TAKE, file: TAKE_FILE, sha256: createHash('sha256').update(TAKE_NOTES).digest('hex'), bytes: Buffer.byteLength(TAKE_NOTES) },
    ],
  });
  writeSong();
});

afterEach(() => {
  for (const [name, value] of [['FIELD_SCLANG', saved.sclang], ['STUB_RUNS', saved.runs]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const renders = (): number => (existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n').length : 0);

async function keysInputs(input: string) {
  const { session } = await compileSession(root, 'creek', { inputs: [{ track: 'keys', input }] });
  return session.tracks.find((t) => t.name === 'keys')!.inputs;
}

// The stand-in is an extensionless script with a #! line, which Windows
// cannot start, so sclangCommand refuses it there.
describe.skipIf(process.platform === 'win32')('a seq: input at session compile', () => {
  it('keeps the length the renders give the song, so the transport plays the part out', async () => {
    const { session: live } = await compileSession(root, 'creek', { inputs: [{ track: 'keys', input: 'seq:creek/keys' }] });
    expect(renders()).toBe(0);
    const { session: rendered } = await compileSession(root, 'creek');
    expect(renders()).toBe(2);
    // The take starts at bar 2 and the part at bar 2, a quarter note or a
    // half note long, each with a 4-second tail.
    expect(rendered.length_samples).toBeGreaterThan(96000 + 4 * 48000);
    expect(live.length_samples).toBe(rendered.length_samples);
  });

  it('keeps a track above it as long too', async () => {
    writeSong({ tracks: { band: ['inputs:', '  - track: keys', '    at: [3]'], master: ['inputs:', '  - track: band'] } });
    const { session: live } = await compileSession(root, 'creek', { inputs: [{ track: 'keys', input: 'seq:creek/keys' }] });
    const { session: rendered } = await compileSession(root, 'creek');
    expect(live.length_samples).toBe(rendered.length_samples);
  });

  it('leaves a declared length alone', async () => {
    writeSong({ song: ['length: [40]'] });
    const { session: live } = await compileSession(root, 'creek', { inputs: [{ track: 'keys', input: 'seq:creek/keys' }] });
    expect(live.length_samples).toBe(39 * 96000 + 96000);
  });

  it("leaves out the track's notes renders and keeps its audio, where a keys: input keeps them all", async () => {
    const live = await keysInputs('seq:creek/keys');
    expect(renders()).toBe(0);
    expect(live).toEqual([
      expect.objectContaining({ file: expect.stringMatching(/^songs\/creek\.field\/audio\/hit/) }),
      { input: 'seq:creek/keys', gain_db: 0 },
    ]);

    const played = await keysInputs('keys:creek/keys');
    // The part and the take, each rendered through pad.
    expect(renders()).toBe(2);
    expect(played).toHaveLength(4);
    expect(played[0]).toEqual(live[0]);
    expect(played.filter((i) => 'file' in i && !i.file.startsWith('songs/creek.field/audio/'))).toHaveLength(2);
    expect(played.at(-1)).toEqual({ input: 'keys:creek/keys', gain_db: 0 });
  });

  it('claims only the track its input names', async () => {
    writeSong({ tracks: { bass: ['instrument: pad', 'inputs:', '  - notes: riff', '    at: [1]'] } });
    const { session } = await compileSession(root, 'creek', { inputs: [{ track: 'keys', input: 'seq:creek/keys' }] });
    expect(session.tracks.find((t) => t.name === 'bass')!.inputs).toEqual([expect.objectContaining({ file: expect.any(String) })]);
    expect(renders()).toBe(1);
  });
});
