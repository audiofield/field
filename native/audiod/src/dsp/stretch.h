#pragma once

#include <vector>

// Playing a sound at another speed, offline, as a song package's time asks
// for a stretch at a speed other than 1 (song-packages.md §9.15). The speed
// is the exact fraction numerator/denominator, how much faster than
// recorded the sound plays, so frame f of the result is frame
// f × numerator / denominator of the input, and the result holds the
// input's frames divided by the speed, rounded: the length rule both
// stretches share with the resampler, never rounding a non-empty sound to
// nothing.
//
// Two ways to do it. Keeping the pitch runs Signalsmith Stretch at its
// default block and interval; not keeping it plays the sound like tape,
// through a band-limited windowed sinc, so the pitch follows the speed.
// Each gives the same bits for the same input on one build: the
// stretcher's randomness is seeded, its input arrives in fixed-size
// blocks, and nothing here reads a clock.

namespace field::dsp
{

// round(frames / speed), at least 1 for a non-empty sound.
long stretchedLength (long frames, long numerator, long denominator);

// The sound at the speed with its pitch kept. Output frame 0 lines up with
// input frame 0: the stretcher's input and output latency are taken out,
// and its tail is flushed, so the result has exactly stretchedLength
// frames.
std::vector<std::vector<float>> stretchKeepingPitch (const std::vector<std::vector<float>>& channels,
                                                     double sampleRate,
                                                     long numerator,
                                                     long denominator);

// The sound at the speed like tape. The filter's cutoff sits at the lower
// of the input's and the output's Nyquist frequency, measured against the
// input's own rate, so a sound sped up drops what would otherwise alias.
std::vector<std::vector<float>> stretchLikeTape (const std::vector<std::vector<float>>& channels,
                                                 long numerator,
                                                 long denominator);

} // namespace field::dsp
