#include "stretch.h"

#include <signalsmith-stretch/signalsmith-stretch.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <numbers>
#include <numeric>
#include <random>
#include <stdexcept>

namespace field::dsp
{
namespace
{
using Buffer = std::vector<std::vector<float>>;

// The stretcher's seed. Its randomness only runs at a stretch slower than
// half speed, where it spreads each band's phase, but a fixed seed makes
// every speed give one answer. It fits 32 bits, which is all `std::mt19937`
// keeps of a seed and all a `long` holds on Windows, so every platform
// seeds the same.
constexpr long stretchSeed = 0x69656C64; // "ield"

// The stretcher reads its input in blocks of this many frames, so one
// input always arrives partitioned the same way.
constexpr long inputBlock = 4096;

// The tape filter: a Kaiser-windowed sinc 128 taps wide at the lower of
// the two rates, with 100 dB of stopband and its stopband edge at that
// rate's Nyquist, as the rate converter designs its filter (resample.cpp).
// It is read from a table of 1024 points a tap and interpolated between
// them, because a speed's reading position falls anywhere between two
// input frames rather than on one of a few phases.
constexpr int halfTaps = 64;
constexpr int tableSteps = 1024;
constexpr double stopbandDb = 100.0;

// A speed's terms, as a song package stores them, are each below 2³¹, and
// so is a sound's length in frames, so every product below fits 64 bits.
void requireSpeed (long numerator, long denominator)
{
    if (numerator <= 0 || denominator <= 0)
        throw std::runtime_error ("stretch: the speed must be above zero");
    if ((std::int64_t) numerator > INT32_MAX || (std::int64_t) denominator > INT32_MAX)
        throw std::runtime_error ("stretch: a speed's terms must each be below 2^31");
}

// The modified Bessel function of the first kind, order zero, by its
// series, as resample.cpp computes it.
double besselI0 (double x)
{
    double sum = 1.0;
    double term = 1.0;
    const double half = x / 2.0;
    for (int k = 1; k < 200; ++k)
    {
        term *= (half / (double) k) * (half / (double) k);
        sum += term;
        if (term < sum * 1e-17)
            break;
    }
    return sum;
}

// The filter's right half, from 0 to halfTaps taps of the lower rate,
// with a zero past its end so interpolation can read one point beyond.
std::vector<double> tapeTable()
{
    const double beta = 0.1102 * (stopbandDb - 8.7);
    const double transition = (stopbandDb - 8.0) / (2.285 * 2.0 * std::numbers::pi * (double) (2 * halfTaps));
    const double cutoff = 0.5 - transition / 2.0; // cycles a tap
    const double i0beta = besselI0 (beta);
    std::vector<double> table ((size_t) (halfTaps * tableSteps + 2), 0.0);
    for (long k = 0; k <= (long) halfTaps * tableSteps; ++k)
    {
        const double u = (double) k / (double) tableSteps;
        const double ratio = u / (double) halfTaps;
        const double window = besselI0 (beta * std::sqrt (std::max (0.0, 1.0 - ratio * ratio))) / i0beta;
        const double x = 2.0 * cutoff * u;
        const double sinc = x == 0.0 ? 1.0 : std::sin (std::numbers::pi * x) / (std::numbers::pi * x);
        table[(size_t) k] = 2.0 * cutoff * sinc * window;
    }
    return table;
}

// A view of a buffer from an offset, reading silence past its ends, in the
// `buffer[channel][index]` shape the stretcher reads.
struct Reader
{
    const Buffer& buffer;
    long offset = 0;
    struct Channel
    {
        const std::vector<float>& samples;
        long offset;
        float operator[] (long i) const
        {
            const long at = offset + i;
            return at >= 0 && at < (long) samples.size() ? samples[(size_t) at] : 0.0f;
        }
    };
    Channel operator[] (long c) const { return { buffer[(size_t) c], offset }; }
};

// The same from an offset into a buffer the stretcher writes.
struct Writer
{
    Buffer& buffer;
    long offset = 0;
    struct Channel
    {
        std::vector<float>& samples;
        long offset;
        float& operator[] (long i) { return samples[(size_t) (offset + i)]; }
    };
    Channel operator[] (long c) { return { buffer[(size_t) c], offset }; }
};
} // namespace

long stretchedLength (long frames, long numerator, long denominator)
{
    requireSpeed (numerator, denominator);
    if (frames <= 0)
        return 0;
    // frames × denominator / numerator, a half rounding up, in integers:
    // below 2⁶³ + 2³¹, so unsigned 64 bits hold it.
    const std::uint64_t top = (std::uint64_t) frames * (std::uint64_t) denominator * 2u + (std::uint64_t) numerator;
    const long rounded = (long) (top / ((std::uint64_t) numerator * 2u));
    return std::max (1L, rounded);
}

Buffer stretchKeepingPitch (const Buffer& channels, double sampleRate, long numerator, long denominator)
{
    requireSpeed (numerator, denominator);
    const long frames = channels.empty() ? 0 : (long) channels[0].size();
    const long length = stretchedLength (frames, numerator, denominator);
    Buffer out (channels.size(), std::vector<float> ((size_t) length, 0.0f));
    if (frames == 0)
        return out;

    const int count = (int) channels.size();
    const double rate = (double) numerator / (double) denominator;
    signalsmith::stretch::SignalsmithStretch<float, std::mt19937> stretch (stretchSeed);
    // The default preset, spelled out so that a release changing it can't
    // change what a cached stretch holds.
    stretch.configure (count, (int) (sampleRate * 0.12), (int) (sampleRate * 0.03));

    // Before its first output the stretcher takes a seek's worth of input,
    // its input latency and enough more to fill its output latency, and
    // pre-rolls, so that output frame 0 is input frame 0. A sound shorter
    // than twice that is stretched with silence after it, then cut back.
    const long seek = stretch.outputSeekLength ((float) rate);
    const long padded = std::max (frames, 2 * seek);
    const long paddedLength = stretchedLength (padded, numerator, denominator);
    Buffer whole (channels.size(), std::vector<float> ((size_t) paddedLength, 0.0f));

    stretch.outputSeek (Reader { channels, 0 }, (int) seek);

    // The input after the seek goes in fixed blocks, each producing the
    // share of the output its frames earn, so the totals come out exact.
    // The output the input can't reach, the seek's length at the speed, is
    // the stretcher's tail, which flush reads over silence.
    const long input = padded - seek;
    const long output = std::max (0L, paddedLength - (long) std::ceil ((double) seek / rate));
    long written = 0;
    for (long at = 0; at < input; at += inputBlock)
    {
        const long end = std::min (input, at + inputBlock);
        const long until = (long) (((std::int64_t) end * output) / input);
        stretch.process (Reader { channels, seek + at }, (int) (end - at), Writer { whole, written }, (int) (until - written));
        written = until;
    }
    stretch.flush (Writer { whole, written }, (int) (paddedLength - written), (float) rate);

    for (size_t c = 0; c < channels.size(); ++c)
        std::copy (whole[c].begin(), whole[c].begin() + length, out[c].begin());
    return out;
}

Buffer stretchLikeTape (const Buffer& channels, long numerator, long denominator)
{
    requireSpeed (numerator, denominator);
    const long frames = channels.empty() ? 0 : (long) channels[0].size();
    const long length = stretchedLength (frames, numerator, denominator);
    const long divisor = std::gcd (numerator, denominator);
    const long n = numerator / divisor;
    const long d = denominator / divisor;
    if (n == d)
        return channels;

    // Taps are counted at the lower rate: the input's when slowing down,
    // and the output's, `d / n` of an input frame, when speeding up, which
    // is what puts the cutoff at the output's Nyquist there.
    static const std::vector<double> table = tapeTable();
    const double scale = std::min (1.0, (double) d / (double) n);
    const long reach = (long) std::ceil ((double) halfTaps / scale);

    Buffer out (channels.size(), std::vector<float> ((size_t) length, 0.0f));
    std::vector<double> acc (channels.size());
    for (long f = 0; f < length; ++f)
    {
        // Output frame f reads input frame f × n / d, exactly.
        const std::int64_t position = (std::int64_t) f * n;
        const long base = (long) (position / d);
        const double fraction = (double) (long) (position % d) / (double) d;
        std::fill (acc.begin(), acc.end(), 0.0);
        const long first = std::max (0L, base - reach + 1);
        const long last = std::min (frames - 1, base + reach);
        for (long i = first; i <= last; ++i)
        {
            const double u = std::abs ((double) (i - base) - fraction) * scale * (double) tableSteps;
            const long k = (long) u;
            if (k >= (long) halfTaps * tableSteps)
                continue;
            const double w = u - (double) k;
            const double h = table[(size_t) k] + w * (table[(size_t) k + 1] - table[(size_t) k]);
            for (size_t c = 0; c < channels.size(); ++c)
                acc[c] += h * (double) channels[c][(size_t) i];
        }
        // The filter sums to one over a tap of the lower rate, which is
        // `1 / scale` input frames.
        for (size_t c = 0; c < channels.size(); ++c)
            out[c][(size_t) f] = (float) (acc[c] * scale);
    }
    return out;
}

} // namespace field::dsp
