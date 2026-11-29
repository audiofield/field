import { z } from 'zod';
import type { KeyOrder } from '../yaml/emit.js';
import { samples } from './common.js';

// songs/<song>/markers.yaml: named positions in absolute samples at the
// song's rate, so a tempo change never moves a marker against the audio.
// Field draws nothing from them yet; the file is read so a song that
// carries one checks, and a malformed one is reported against its path.
export const markerSchema = z.strictObject({
  at: samples,
  name: z.string().min(1).optional(),
});
export type Marker = z.infer<typeof markerSchema>;

export const markersFileSchema = z.strictObject({
  markers: z.array(markerSchema),
});
export type MarkersFile = z.infer<typeof markersFileSchema>;

export const markersFileOrder: KeyOrder = {
  keys: ['markers'],
  children: { markers: { items: { keys: ['at', 'name'] } } },
};

export const MARKERS_FILENAME = 'markers.yaml';
