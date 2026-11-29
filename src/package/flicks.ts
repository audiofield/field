// Flicks, the package's unit of time: 705,600,000 to a second, so a
// sample at every rate the Field app allows is a whole number of them.
export const FLICKS_PER_SECOND = 705_600_000;

const F = BigInt(FLICKS_PER_SECOND);

// n / d to the nearest integer, a half rounding up, as floor((2n + d) / 2d)
// with floor division. It is the package's one rounding rule, for negative
// values too.
function roundedQuotient(n: bigint, d: bigint): number {
  const num = 2n * n + d;
  const den = 2n * d;
  const q = num / den;
  return Number(num % den !== 0n && num < 0n !== den < 0n ? q - 1n : q);
}

export function framesOf(flicks: number, rate: number): number {
  return roundedQuotient(BigInt(flicks) * BigInt(rate), F);
}

export function flicksOf(frames: number, rate: number): number {
  return roundedQuotient(BigInt(frames) * F, BigInt(rate));
}

// A file frame at one rate, as the nearest frame at another, through
// flicks, as the app converts a comp's file frames.
export function convertFrames(frames: number, from: number, to: number): number {
  return from === to ? frames : framesOf(flicksOf(frames, from), to);
}
