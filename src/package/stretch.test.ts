import { describe, expect, it } from 'vitest';
import { songWindow, stretchedFrames, type SpedStretch } from './stretch.js';

// A window a stretch at another speed plays moves onto the song and onto
// its audio's stretched render, every span divided by the speed
// (song-packages.md §9.15).

const speed = (numerator: number, denominator: number) => ({ numerator: BigInt(numerator), denominator: BigInt(denominator) });
const window = (at: number, duration: number, fileOffset = 0, fadeIn = 0, fadeOut = 0) => ({ at, duration, fileOffset, fadeIn, fadeOut });

describe("a stretched render's length", () => {
  it('is the sound divided by the speed, a half rounding up', () => {
    expect(stretchedFrames(96000, speed(3, 2))).toBe(64000);
    expect(stretchedFrames(96000, speed(2, 3))).toBe(144000);
    // 5 / (3/2) is 3⅓, and 7 / (3/2) is 4⅔.
    expect(stretchedFrames(5, speed(3, 2))).toBe(3);
    expect(stretchedFrames(7, speed(3, 2))).toBe(5);
    // 3 / 2 is 1½, which rounds up.
    expect(stretchedFrames(3, speed(2, 1))).toBe(2);
  });

  it('never rounds a sound to nothing', () => {
    expect(stretchedFrames(1, speed(3, 1))).toBe(1);
    expect(stretchedFrames(0, speed(3, 1))).toBe(0);
  });
});

describe('a window in a stretch at another speed', () => {
  // Source frames from 96000 play from song frame 96000 at 3/2.
  const sped: SpedStretch = { sourceStart: 96000, songStart: 96000, speed: speed(3, 2) };

  it('starts where the song plays its start, reading the render from its offset divided by the speed', () => {
    expect(songWindow(window(96000, 96000, 96000), sped)).toEqual({ at: 96000, duration: 64000, offset: 64000, fadeIn: 0, fadeOut: 0 });
    // Half a bar into the stretch, on the source, is a third of one in.
    expect(songWindow(window(144000, 48000, 0), sped)).toEqual({ at: 128000, duration: 32000, offset: 0, fadeIn: 0, fadeOut: 0 });
  });

  it('moves a stretch placed elsewhere in the song by its own start', () => {
    const later = { ...sped, songStart: 200000 };
    expect(songWindow(window(96000, 96000, 1500), later)).toEqual({ at: 200000, duration: 64000, offset: 1000, fadeIn: 0, fadeOut: 0 });
  });

  it('divides its fades by the speed, and keeps them inside the window', () => {
    expect(songWindow(window(96000, 96000, 0, 240, 480), sped)).toMatchObject({ fadeIn: 160, fadeOut: 320 });
    // Slowed to 2/3, a fade grows by half.
    expect(songWindow(window(96000, 96000, 0, 240, 240), { ...sped, speed: speed(2, 3) })).toMatchObject({ fadeIn: 360, fadeOut: 360 });
    expect(songWindow(window(96000, 4, 0, 3, 3), sped)).toMatchObject({ duration: 3, fadeIn: 2, fadeOut: 1 });
  });

  it('places windows that abut on the source so they abut in the song, gaining or losing no frame', () => {
    // Three windows of 5, 7, and 4 frames, which don't divide evenly.
    const pieces = [window(96000, 5), window(96005, 7), window(96012, 4)].map((w) => songWindow(w, sped)!);
    for (let i = 1; i < pieces.length; i++) expect(pieces[i]!.at).toBe(pieces[i - 1]!.at + pieces[i - 1]!.duration);
    const end = pieces.at(-1)!;
    expect(end.at + end.duration - 96000).toBe(stretchedFrames(16, sped.speed));
  });

  it('reads silence before its file as a negative offset, divided too', () => {
    expect(songWindow(window(96000, 96000, -300), sped)).toMatchObject({ offset: -200 });
  });

  it('plays nothing where the speed leaves the window no frame', () => {
    expect(songWindow(window(96000, 1), { ...sped, speed: speed(4, 1) })).toBeUndefined();
  });
});
