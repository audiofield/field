import { createHash } from 'node:crypto';

// The name of the file that wires one instance of a send: the receiving
// track's `receives/<name>.yaml` for the sending track `source` as it plays
// under `parent`, fed by its send insert `insert`. The app plays a cable
// only from a file of exactly this name, so both programs derive it the
// same way.
export function cableName(source: string, parent: string, insert: string): string {
  return `cable-${createHash('sha256').update(`${source}\0${parent}\0${insert}`).digest('hex')}`;
}

// The app's send level: -96 dB, where a new send starts, up to +6 dB.
export const SEND_GAIN = { min: -96, max: 6, initial: -96 } as const;
