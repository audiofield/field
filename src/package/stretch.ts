import { roundedQuotient, type Fraction } from './time.js';

// A window of audio that a stretch at another speed plays (song-packages.md
// §9.15). The reader lowers a track's parts in such a stretch as it lowers
// any, in frames of the stretch's source, then moves each window onto the
// song and onto its audio's stretched render, whose frame f is the audio's
// frame f × speed: a window's start, end, and fades in the song, and its
// offset into the file, all divide by the speed.

// A stretch at another speed, in frames at the track's rate: where its
// range starts on its source and in the song, and its exact speed.
export interface SpedStretch {
  sourceStart: number;
  songStart: number;
  speed: Fraction;
}

// A window lowered on the stretch's source: frames [at, at + duration) of
// the source, reading the file from `fileOffset`, in the file's own frames.
export interface SourceWindow {
  at: number;
  duration: number;
  fileOffset: number;
  fadeIn: number;
  fadeOut: number;
}

// The same window in the song, reading the stretched render from `offset`,
// in the render's frames.
export interface SongWindow {
  at: number;
  duration: number;
  offset: number;
  fadeIn: number;
  fadeOut: number;
}

// `frames` divided by the speed, a half rounding up, as the time order
// rounds every quotient.
function divided(frames: number, speed: Fraction): number {
  return Number(roundedQuotient(BigInt(frames) * speed.denominator, speed.numerator)!);
}

// How many frames a sound's stretched render holds: its own divided by the
// speed, rounded, and never none for a sound of any length, as the daemon
// renders it.
export function stretchedFrames(frames: number, speed: Fraction): number {
  return frames <= 0 ? 0 : Math.max(1, divided(frames, speed));
}

// Where in the song the stretch plays a frame of its source.
export function songFrame(frame: number, s: SpedStretch): number {
  return s.songStart + divided(frame - s.sourceStart, s.speed);
}

// The window in the song, or undefined where the speed leaves it no frame.
// Its start and its end each move to where the song plays them, so windows
// that abut on the source abut in the song, with no frame gained or lost
// between them.
export function songWindow(w: SourceWindow, s: SpedStretch): SongWindow | undefined {
  const onSong = (frame: number) => songFrame(frame, s);
  const at = onSong(w.at);
  const duration = onSong(w.at + w.duration) - at;
  if (duration <= 0) return undefined;
  const fadeIn = Math.min(duration, divided(w.fadeIn, s.speed));
  const fadeOut = Math.max(0, Math.min(divided(w.fadeOut, s.speed), duration - fadeIn));
  return { at, duration, offset: divided(w.fileOffset, s.speed), fadeIn, fadeOut };
}
