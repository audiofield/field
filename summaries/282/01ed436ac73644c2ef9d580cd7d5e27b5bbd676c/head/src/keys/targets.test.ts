import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSong } from '../commands/create.js';
import { init } from '../commands/init.js';
import { writeCompactSong } from '../testing/compact-song.js';
import { resolveKeysTargets } from './targets.js';

// What `field keys` arms from its targets (arming.md §2.1): a program by
// name, a track with an instrument, or the one such track under a bus,
// refusing a bus with several so you name the ones you mean.

let root: string;

const VOICE = '(\nif ("FIELD_MODE".getenv == "voice") { SynthDef(\\v, {}) } { 0.exit }\n)\n';

// The song's tracks, which each test writes as its package.
const TRACKS: Record<string, string[]> = {
  keys: ['instrument: juno', 'inputs:', '  - record:'],
  bass: ['instrument: bass', 'inputs:', '  - record:'],
  'keys-bus': ['inserts:', '  - effect: eq', '    bands:', '      - type: lowpass', '        frequency: 700', 'inputs:', '  - track: keys'],
  band: ['inputs:', '  - track: keys-bus', '  - track: bass'],
  'keys-loop': ['inputs:', '  - track: keys', '    at: [1]', '  - track: keys', '    at: [5]', '  - track: keys-bus'],
  'pad-sc': ['inputs: []'],
};

// The output places every track, as `field track create` does.
const MASTER = ['inputs:', ...Object.keys(TRACKS).map((name) => `  - track: ${name}`)];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'field-keys-targets-'));
  init({ dir: root, name: 'targets' });
  createSong(root, 'creek');
  writeFileSync(join(root, 'shared/instruments/juno.scd'), VOICE);
  writeFileSync(join(root, 'shared/instruments/bass.scd'), VOICE);
  writeCompactSong(root, 'creek', { tracks: { ...TRACKS, master: MASTER } });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const program = (name: string): string => join(root, 'shared/instruments', `${name}.scd`);

describe('field keys targets', () => {
  it('arms a track by its instrument, with no takes yet', () => {
    // The output places every track, so keys-bus, which places keys, is
    // on keys' way to the speakers.
    expect(resolveKeysTargets(['creek/track:keys'], root)).toEqual([
      { program: program('juno'), track: 'creek/keys', unheardEffects: ['keys-bus'] },
    ]);
  });

  it('arms the one track with an instrument under a bus, and names the effects it does not hear yet', () => {
    expect(resolveKeysTargets(['creek/track:keys-bus'], root)).toEqual([
      { program: program('juno'), track: 'creek/keys', unheardEffects: ['keys-bus'] },
    ]);
  });

  it('names the effects above the track too, top-down from main', () => {
    writeCompactSong(root, 'creek', {
      tracks: { ...TRACKS, master: ['inserts:', '  - effect: limit', '    ceiling_db: -1', 'inputs:', '  - track: band'] },
    });
    expect(resolveKeysTargets(['creek/track:keys'], root)).toEqual([
      { program: program('juno'), track: 'creek/keys', unheardEffects: ['master', 'keys-bus'] },
    ]);
  });

  it('refuses a bus with several tracks with instruments under it, listing them', () => {
    expect(() => resolveKeysTargets(['creek/track:band'], root)).toThrow(
      'field keys creek/track:band: 2 tracks with instruments are under band, and field keys plays the ones you name: ' +
        'creek/track:keys, creek/track:bass',
    );
  });

  it('counts a track reached by several paths once, with the effects of every path', () => {
    // keys-loop places keys twice, and once more through keys-bus.
    expect(resolveKeysTargets(['creek/track:keys-loop'], root)).toEqual([
      { program: program('juno'), track: 'creek/keys', unheardEffects: ['keys-bus'] },
    ]);
    // Named directly and through its bus, in either order, it keeps the bus.
    for (const targets of [
      ['creek/track:keys', 'creek/track:keys-bus'],
      ['creek/track:keys-bus', 'creek/track:keys'],
    ]) {
      expect(resolveKeysTargets(targets, root)).toEqual([
        { program: program('juno'), track: 'creek/keys', unheardEffects: ['keys-bus'] },
      ]);
    }
  });

  it('refuses a track with no instrument on it or under it', () => {
    expect(() => resolveKeysTargets(['creek/track:pad-sc'], root)).toThrow('no instrument there');
  });

  it('arms every target at once, instruments and tracks mixed, each once', () => {
    expect(resolveKeysTargets(['creek/track:keys', 'creek/track:bass', 'creek/track:keys', 'juno'], root)).toEqual([
      { program: program('juno'), track: 'creek/keys', unheardEffects: ['keys-bus'] },
      { program: program('bass'), track: 'creek/bass', unheardEffects: [] },
      { program: program('juno'), unheardEffects: [] },
    ]);
  });
});
