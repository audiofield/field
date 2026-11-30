import type { EqBand } from '../schema/index.js';

// The Field app's EQ settings, as its insert files hold them: a power
// switch, the selected bank, and the banks that differ from the defaults,
// each band starting from the default band at its place.

type BandType = EqBand['type'];

interface DefaultBand {
  type: BandType;
  frequency: number;
  enabled: boolean;
  bandwidth: number;
}

// A channel's eight bands, and the master section's five.
export const CHANNEL_BANDS: DefaultBand[] = [
  { type: 'highpass', frequency: 30, enabled: false, bandwidth: 1.9 },
  { type: 'lowshelf', frequency: 90, enabled: true, bandwidth: 2 },
  { type: 'bell', frequency: 220, enabled: true, bandwidth: 2 },
  { type: 'bell', frequency: 500, enabled: true, bandwidth: 2 },
  { type: 'bell', frequency: 1200, enabled: true, bandwidth: 2 },
  { type: 'bell', frequency: 3200, enabled: true, bandwidth: 2 },
  { type: 'highshelf', frequency: 8000, enabled: true, bandwidth: 2 },
  { type: 'lowpass', frequency: 18000, enabled: false, bandwidth: 1.9 },
];

export const MASTER_BANDS: DefaultBand[] = [
  { type: 'highpass', frequency: 20, enabled: false, bandwidth: 1.9 },
  { type: 'lowshelf', frequency: 100, enabled: true, bandwidth: 2 },
  { type: 'bell', frequency: 1000, enabled: true, bandwidth: 3 },
  { type: 'highshelf', frequency: 10000, enabled: true, bandwidth: 2 },
  { type: 'lowpass', frequency: 20000, enabled: false, bandwidth: 1.9 },
];

const TYPE_NAMES: Record<string, BandType> = {
  highpass: 'highpass',
  lowshelf: 'lowshelf',
  bell: 'bell',
  highshelf: 'highshelf',
  lowpass: 'lowpass',
  'High Pass': 'highpass',
  'Low Shelf': 'lowshelf',
  Bell: 'bell',
  'High Shelf': 'highshelf',
  'Low Pass': 'lowpass',
};

const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// The bands one bank plays. A bank of any count but the defaults' resets
// to the defaults, as the app normalizes it, and an absent key means the
// default band's value, except `enabled` and `gain_db`, which mean on and
// 0 dB.
interface PlayedBand extends DefaultBand {
  gain_db: number;
}

export function bankBands(bank: unknown, defaults: DefaultBand[]): PlayedBand[] {
  const entries = Array.isArray(bank) ? bank.slice(0, 32) : [];
  if (entries.length !== defaults.length) return defaults.map((d) => ({ ...d, gain_db: 0 }));
  return entries.map((raw, place) => {
    const entry = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const base = defaults[place]!;
    return {
      type: TYPE_NAMES[String(entry['type'])] ?? base.type,
      frequency: finite(entry['frequency']) ?? base.frequency,
      enabled: typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true,
      bandwidth: finite(entry['bandwidth']) ?? 2,
      gain_db: finite(entry['gain_db']) ?? 0,
    };
  });
}

// Field's `eq` insert for one of the app's EQ records, or nothing when it
// plays nothing: its power is off, or no band is on. Loudness
// compensation is on, because each of the app's EQs compensates its own
// curve.
export function eqInsert(
  settings: Record<string, unknown>,
  defaults: DefaultBand[],
  bankKey?: string,
): { effect: 'eq'; bands: EqBand[]; normalize: boolean } | undefined {
  if (settings['power'] === false) return undefined;
  const banks = (settings['banks'] !== null && typeof settings['banks'] === 'object' ? settings['banks'] : {}) as Record<
    string,
    unknown
  >;
  const selected = bankKey ?? (settings['bank'] === 'b' ? 'b' : 'a');
  const bands = bankBands(banks[selected], defaults)
    .filter((b) => b.enabled)
    .map(
      (b): EqBand => ({
        type: b.type,
        frequency: clamp(b.frequency, 10, 24000),
        gain_db: clamp(b.gain_db, -24, 24),
        bandwidth: clamp(b.bandwidth, 0.1, 16),
      }),
    );
  // A bell or a shelf at 0 dB passes the signal as it is, so an EQ of
  // only those plays nothing, and its compensation is 0 dB too.
  const flat = bands.every((b) => b.gain_db === 0 && b.type !== 'highpass' && b.type !== 'lowpass');
  if (bands.length === 0 || flat) return undefined;
  // `normalize: false` is Field's own key, which the app reads past and
  // plays compensated.
  return { effect: 'eq', bands, normalize: settings['normalize'] !== false };
}
