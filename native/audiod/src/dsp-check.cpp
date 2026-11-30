// Block-size invariance for the streaming DSP classes (realtime.md
// decision 3): a stem op processing offline-sized chunks and a callback
// processing 128 frames must emit the same samples, so each processor is
// run over one deterministic signal whole and then partitioned at several
// block sizes, and every float is compared for bit equality. Equivalence
// to the *previous* whole-buffer implementations is not this program's
// job — the render goldens in src/audio/render-daemon.test.ts and the
// measurements in src/generators/effect-properties.test.ts carry that.
//
// Exit 0 and per-case "ok" lines on success; the first mismatch prints
// where and exits 1.

#include "dsp/biquad.h"
#include "dsp/hall.h"
#include "dsp/limiter.h"
#include "dsp/plate.h"
#include "dsp/resample.h"
#include "dsp/reverb.h"
#include "dsp/stretch.h"

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <string>
#include <vector>

namespace
{
using Buffer = std::vector<std::vector<float>>;

// splitmix64, the same construction the dither uses, seeded differently.
uint64_t nextState (uint64_t& state)
{
    state += 0x9E3779B97F4A7C15ull;
    uint64_t z = state;
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
    return z ^ (z >> 31);
}

double nextUnit (uint64_t& state)
{
    return (double) (nextState (state) >> 11) * (1.0 / 9007199254740992.0);
}

// Two channels, ~one second: noise, a hot spike (real limiter depth), and
// a silence stretch (reverb and limiter recovery cross block boundaries).
Buffer testSignal (size_t frames)
{
    uint64_t state = 0x6669656C64647370ull; // "fielddsp"
    Buffer signal (2, std::vector<float> (frames, 0.0f));
    for (size_t c = 0; c < signal.size(); ++c)
        for (size_t i = 0; i < frames; ++i)
            signal[c][i] = (float) ((nextUnit (state) * 2.0 - 1.0) * 0.9);
    for (auto& channel : signal)
    {
        channel[frames / 3] = 8.0f; // ~18 dB over a −1 dB ceiling
        for (size_t i = frames / 2; i < frames / 2 + frames / 8 && i < frames; ++i)
            channel[i] = 0.0f;
        // Subnormal inputs are data (realtime.md decision 6): they must
        // stream through every processor the same way at every block size.
        channel[frames / 2 + 2] = 1e-40f;
        channel[frames / 2 + 3] = -3e-39f;
    }
    return signal;
}

bool equalBuffers (const Buffer& a, const Buffer& b, const char* what, long blockSize)
{
    if (a.size() != b.size())
    {
        std::printf ("FAIL %s block=%ld: channel count %zu vs %zu\n", what, blockSize, a.size(),
                     b.size());
        return false;
    }
    for (size_t c = 0; c < a.size(); ++c)
    {
        if (a[c].size() != b[c].size())
        {
            std::printf ("FAIL %s block=%ld: channel %zu length %zu vs %zu\n", what, blockSize, c,
                         a[c].size(), b[c].size());
            return false;
        }
        if (std::memcmp (a[c].data(), b[c].data(), a[c].size() * sizeof (float)) != 0)
        {
            for (size_t i = 0; i < a[c].size(); ++i)
                if (std::memcmp (&a[c][i], &b[c][i], sizeof (float)) != 0)
                {
                    std::printf ("FAIL %s block=%ld: channel %zu sample %zu: %.9g vs %.9g\n", what,
                                 blockSize, c, i, (double) a[c][i], (double) b[c][i]);
                    return false;
                }
        }
    }
    return true;
}

Buffer slice (const Buffer& signal, size_t from, size_t count)
{
    Buffer block (signal.size());
    for (size_t c = 0; c < signal.size(); ++c)
        block[c].assign (signal[c].begin() + (long) from, signal[c].begin() + (long) (from + count));
    return block;
}

const long blockSizes[] = { 1, 7, 128, 480, 4096 };

// Runs `partitioned` for every block size and compares against `whole`.
bool check (const char* what, const Buffer& whole, const std::function<Buffer (long)>& partitioned)
{
    for (const long blockSize : blockSizes)
    {
        if (! equalBuffers (whole, partitioned (blockSize), what, blockSize))
            return false;
        std::printf ("ok  %s block=%ld\n", what, blockSize);
    }
    return true;
}

bool checkEq (const Buffer& signal)
{
    const std::vector<field::dsp::Band> bands = {
        { "bell", 1000.0, 6.0, 1.0 },
        { "lowshelf", 120.0, -3.0, 2.0 },
        { "highpass", 40.0, 0.0, 2.0 },
    };
    const double rate = 48000.0;

    Buffer whole = signal;
    field::dsp::Eq (bands, true, rate, whole.size()).process (whole);

    return check ("eq", whole, [&] (long blockSize) {
        Buffer out (signal.size());
        field::dsp::Eq processor (bands, true, rate, signal.size());
        for (size_t at = 0; at < signal[0].size(); at += (size_t) blockSize)
        {
            const size_t count = std::min ((size_t) blockSize, signal[0].size() - at);
            Buffer block = slice (signal, at, count);
            processor.process (block);
            for (size_t c = 0; c < out.size(); ++c)
                out[c].insert (out[c].end(), block[c].begin(), block[c].end());
        }
        return out;
    });
}

bool checkReverb (const Buffer& signal)
{
    field::dsp::ReverbSettings settings;
    settings.mix = 0.4;
    settings.decaySeconds = 0.8;
    settings.predelayMs = 10.0;
    settings.damping = 0.5;
    settings.sampleRate = 48000.0;

    // The streaming contract: the tail is silence fed through, so both
    // sides process the same extended signal.
    Buffer extended = signal;
    {
        field::dsp::Reverb probe (settings, signal.size());
        for (auto& channel : extended)
            channel.resize (channel.size() + (size_t) probe.tailSamples(), 0.0f);
    }

    Buffer whole = extended;
    field::dsp::Reverb (settings, whole.size()).process (whole);

    return check ("freeverb", whole, [&] (long blockSize) {
        Buffer out (extended.size());
        field::dsp::Reverb processor (settings, extended.size());
        for (size_t at = 0; at < extended[0].size(); at += (size_t) blockSize)
        {
            const size_t count = std::min ((size_t) blockSize, extended[0].size() - at);
            Buffer block = slice (extended, at, count);
            processor.process (block);
            for (size_t c = 0; c < out.size(); ++c)
                out[c].insert (out[c].end(), block[c].begin(), block[c].end());
        }
        return out;
    });
}

// Both modulation cases, deliberately (reverbs.md decision 4):
// modulation 0 is the bit-frozen fixture default, and a non-zero depth
// proves the LFO phase is a pure function of the sample counter rather
// than of the block boundaries it happens to be computed inside.
bool checkPlate (const Buffer& signal, double modulation)
{
    field::dsp::PlateSettings settings;
    settings.mix = 0.4;
    settings.decaySeconds = 1.2;
    settings.predelayMs = 10.0;
    settings.damping = 0.5;
    settings.diffusion = 0.75;
    settings.modulation = modulation;
    settings.sampleRate = 48000.0;

    Buffer extended = signal;
    {
        field::dsp::Plate probe (settings, signal.size());
        for (auto& channel : extended)
            channel.resize (channel.size() + (size_t) probe.tailSamples(), 0.0f);
    }

    Buffer whole = extended;
    field::dsp::Plate (settings, whole.size()).process (whole);

    const std::string what = "plate mod=" + std::to_string (modulation);
    return check (what.c_str(), whole, [&] (long blockSize) {
        Buffer out (extended.size());
        field::dsp::Plate processor (settings, extended.size());
        for (size_t at = 0; at < extended[0].size(); at += (size_t) blockSize)
        {
            const size_t count = std::min ((size_t) blockSize, extended[0].size() - at);
            Buffer block = slice (extended, at, count);
            processor.process (block);
            for (size_t c = 0; c < out.size(); ++c)
                out[c].insert (out[c].end(), block[c].begin(), block[c].end());
        }
        return out;
    });
}

// Same pair of modulation cases as the plate, for the same reason.
bool checkHall (const Buffer& signal, double modulation)
{
    field::dsp::HallSettings settings;
    settings.mix = 0.4;
    settings.decaySeconds = 1.2;
    settings.decayLow = 1.3;
    settings.decayHigh = 0.4;
    settings.size = 0.8;
    settings.predelayMs = 10.0;
    settings.diffusion = 0.8;
    settings.modulation = modulation;
    settings.width = 1.0;
    settings.sampleRate = 48000.0;

    Buffer extended = signal;
    {
        field::dsp::Hall probe (settings, signal.size());
        for (auto& channel : extended)
            channel.resize (channel.size() + (size_t) probe.tailSamples(), 0.0f);
    }

    Buffer whole = extended;
    field::dsp::Hall (settings, whole.size()).process (whole);

    const std::string what = "hall mod=" + std::to_string (modulation);
    return check (what.c_str(), whole, [&] (long blockSize) {
        Buffer out (extended.size());
        field::dsp::Hall processor (settings, extended.size());
        for (size_t at = 0; at < extended[0].size(); at += (size_t) blockSize)
        {
            const size_t count = std::min ((size_t) blockSize, extended[0].size() - at);
            Buffer block = slice (extended, at, count);
            processor.process (block);
            for (size_t c = 0; c < out.size(); ++c)
                out[c].insert (out[c].end(), block[c].begin(), block[c].end());
        }
        return out;
    });
}

bool checkLimiter (const Buffer& input)
{
    field::dsp::LimiterSettings settings;
    settings.ceilingDb = -1.0;
    settings.lookaheadMs = 5.0;
    settings.releaseMs = 80.0;
    settings.sampleRate = 48000.0;

    // Plus a peak near the top of float's range, so the window's
    // full-depth sizing is exercised rather than assumed.
    Buffer signal = input;
    for (auto& channel : signal)
        channel[channel.size() / 4] = 1e20f;

    Buffer whole = signal;
    field::dsp::limit (whole, settings);

    return check ("limit", whole, [&] (long blockSize) {
        Buffer out (signal.size());
        field::dsp::Limiter processor (settings, signal.size());
        for (size_t at = 0; at < signal[0].size(); at += (size_t) blockSize)
        {
            const size_t count = std::min ((size_t) blockSize, signal[0].size() - at);
            processor.process (slice (signal, at, count), out);
        }
        processor.flush (out);
        return out;
    });
}

bool checkResampler (const Buffer& signal, double inRate, double outRate)
{
    const Buffer whole = field::dsp::resample (signal, inRate, outRate);
    const std::string what = "resample " + std::to_string ((long) inRate) + "->"
                             + std::to_string ((long) outRate);

    return check (what.c_str(), whole, [&] (long blockSize) {
        Buffer out (signal.size());
        field::dsp::Resampler processor (inRate, outRate, signal.size());
        for (size_t at = 0; at < signal[0].size(); at += (size_t) blockSize)
        {
            const size_t count = std::min ((size_t) blockSize, signal[0].size() - at);
            processor.process (slice (signal, at, count), out);
        }
        processor.flush (out);
        return out;
    });
}
} // namespace

// eq-response mode: print the composite response and auto-gain for
// bands given on the command line, so the TypeScript port that draws
// the UI's curve (src/audio/eq-response.ts) can be held equal to this
// binary by a test. Band spec: type:frequency:gain_db:bandwidth.
static int eqResponseMode (int argc, char** argv)
{
    const double rate = std::atof (argv[2]);
    std::vector<field::dsp::Band> bands;
    for (int i = 3; i < argc; ++i)
    {
        std::string spec (argv[i]);
        field::dsp::Band band;
        size_t a = spec.find (':');
        size_t b = spec.find (':', a + 1);
        size_t c = spec.find (':', b + 1);
        if (a == std::string::npos || b == std::string::npos || c == std::string::npos)
        {
            std::fprintf (stderr, "bad band spec: %s\n", spec.c_str());
            return 1;
        }
        band.type = spec.substr (0, a);
        band.frequency = std::atof (spec.substr (a + 1, b - a - 1).c_str());
        band.gainDb = std::atof (spec.substr (b + 1, c - b - 1).c_str());
        band.bandwidth = std::atof (spec.substr (c + 1).c_str());
        bands.push_back (band);
    }

    std::vector<field::dsp::Biquad> biquads;
    for (const auto& band : bands)
        biquads.push_back (field::dsp::design (band, rate));

    constexpr int points = 64;
    for (int i = 0; i < points; ++i)
    {
        const double frequency = 20.0 * std::pow (20000.0 / 20.0, (double) i / (points - 1));
        double db = 0.0;
        for (const auto& biquad : biquads)
            db += field::dsp::magnitudeDb (biquad, frequency, rate);
        std::printf ("point %.9f %.9f\n", frequency, db);
    }
    std::printf ("autogain %.9f\n", field::dsp::autoGainDb (bands, rate));
    return 0;
}

// stretch mode: what a stretch at another speed must hold
// (song-packages.md §9.15), measured on both of its ways. Each prints an
// "ok" line or the first failure, and the mode exits 1 on any failure.
namespace
{
struct Speed
{
    long numerator;
    long denominator;
};

// A sine at `hz` for `frames` frames at 48 kHz.
Buffer sine (double hz, size_t frames)
{
    Buffer signal (1, std::vector<float> (frames, 0.0f));
    for (size_t i = 0; i < frames; ++i)
        signal[0][i] = (float) (0.5 * std::sin (2.0 * 3.14159265358979323846 * hz * (double) i / 48000.0));
    return signal;
}

// The frequency of a signal's middle half, from its upward zero crossings.
double frequencyOf (const std::vector<float>& samples)
{
    const size_t from = samples.size() / 4;
    const size_t to = samples.size() * 3 / 4;
    long crossings = 0;
    size_t first = 0, last = 0;
    for (size_t i = from + 1; i < to; ++i)
        if (samples[i - 1] < 0.0f && samples[i] >= 0.0f)
        {
            if (crossings == 0)
                first = i;
            last = i;
            ++crossings;
        }
    return crossings < 2 ? 0.0 : 48000.0 * (double) (crossings - 1) / (double) (last - first);
}

// Where a signal's energy is centred, in frames.
double centreOf (const std::vector<float>& samples)
{
    double weighted = 0.0, total = 0.0;
    for (size_t i = 0; i < samples.size(); ++i)
    {
        const double e = (double) samples[i] * (double) samples[i];
        weighted += e * (double) i;
        total += e;
    }
    return total > 0.0 ? weighted / total : -1.0;
}

Buffer stretched (const Buffer& signal, Speed speed, bool keepsPitch)
{
    return keepsPitch ? field::dsp::stretchKeepingPitch (signal, 48000.0, speed.numerator, speed.denominator)
                      : field::dsp::stretchLikeTape (signal, speed.numerator, speed.denominator);
}
} // namespace

static int stretchMode()
{
    bool ok = true;
    auto fail = [&] (const std::string& what) {
        std::printf ("FAIL %s\n", what.c_str());
        ok = false;
    };
    const Speed speeds[] = { { 3, 2 }, { 2, 3 }, { 5, 4 }, { 4, 5 }, { 121, 120 }, { 12137, 12000 }, { 1, 3 }, { 3, 1 } };
    const long lengths[] = { 0, 1, 7, 1000, 48001 };
    const Buffer noise = testSignal (48001);

    for (const bool keepsPitch : { true, false })
    {
        const char* way = keepsPitch ? "keeping pitch" : "like tape";
        for (const auto speed : speeds)
        {
            const std::string at = std::to_string (speed.numerator) + "/" + std::to_string (speed.denominator);
            // Its length is the input's divided by the speed, a half
            // rounding up, and never none for a sound of any length.
            for (const long frames : lengths)
            {
                const Buffer input = slice (noise, 0, (size_t) frames);
                const long expected =
                    frames == 0 ? 0 : std::max (1L, (frames * speed.denominator * 2 + speed.numerator) / (speed.numerator * 2));
                const Buffer out = stretched (input, speed, keepsPitch);
                if (out.size() != 2 || (long) out[0].size() != expected || (long) out[1].size() != expected)
                    fail (std::string (way) + " at " + at + ": " + std::to_string (frames) + " frames gave "
                          + std::to_string (out.empty() ? -1 : (long) out[0].size()) + ", not " + std::to_string (expected));
            }
            // One input gives one output.
            if (! equalBuffers (stretched (noise, speed, keepsPitch), stretched (noise, speed, keepsPitch), way, 0))
                fail (std::string (way) + " at " + at + ": two runs differ");
            else
                std::printf ("ok  %s at %s: lengths, and the same bits twice\n", way, at.c_str());
        }

        // A burst of tone a second in lands a second divided by the speed
        // in: output frame 0 is input frame 0, and the rest follows it.
        for (const auto speed : { Speed { 3, 2 }, Speed { 2, 3 } })
        {
            Buffer burst (1, std::vector<float> (96000, 0.0f));
            const Buffer tone = sine (1000.0, 960);
            for (size_t i = 0; i < 960; ++i)
                burst[0][48000 + i] = tone[0][i];
            const double expected = (48000.0 + 480.0) * (double) speed.denominator / (double) speed.numerator;
            const double centre = centreOf (stretched (burst, speed, keepsPitch)[0]);
            const std::string at = std::to_string (speed.numerator) + "/" + std::to_string (speed.denominator);
            if (std::abs (centre - expected) > 240.0)
                fail (std::string (way) + " at " + at + ": a burst centred at " + std::to_string (expected) + " lands at "
                      + std::to_string (centre));
            else
                std::printf ("ok  %s at %s: a burst lands %.1f frames from where it should\n", way, at.c_str(),
                             centre - expected);
        }

        // Kept, the pitch stays; like tape, it follows the speed.
        for (const auto speed : { Speed { 3, 2 }, Speed { 2, 3 } })
        {
            const double hz = frequencyOf (stretched (sine (440.0, 96000), speed, keepsPitch)[0]);
            const double expected = keepsPitch ? 440.0 : 440.0 * (double) speed.numerator / (double) speed.denominator;
            const std::string at = std::to_string (speed.numerator) + "/" + std::to_string (speed.denominator);
            if (std::abs (hz - expected) > 2.0)
                fail (std::string (way) + " at " + at + ": a 440 Hz sine plays at " + std::to_string (hz) + " Hz, not "
                      + std::to_string (expected));
            else
                std::printf ("ok  %s at %s: a 440 Hz sine plays at %.2f Hz\n", way, at.c_str(), hz);
        }
    }

    // Like tape, sped up, what lies past the output's Nyquist is gone
    // rather than folded down: a 20 kHz tone at 3/2 would alias to 12 kHz.
    {
        const Buffer out = field::dsp::stretchLikeTape (sine (20000.0, 48000), 3, 2);
        double peak = 0.0;
        for (size_t i = out[0].size() / 4; i < out[0].size() * 3 / 4; ++i)
            peak = std::max (peak, (double) std::abs (out[0][i]));
        if (peak > 1e-3)
            fail ("like tape at 3/2: a 20 kHz tone leaves " + std::to_string (peak));
        else
            std::printf ("ok  like tape at 3/2: a 20 kHz tone leaves %.2g\n", peak);
    }

    if (! ok)
        return 1;
    std::printf ("stretch-check: ok\n");
    return 0;
}

int main (int argc, char** argv)
{
    if (argc >= 3 && std::string (argv[1]) == "eq-response")
        return eqResponseMode (argc, argv);
    if (argc >= 2 && std::string (argv[1]) == "stretch")
        return stretchMode();

    // Default floating-point environment, matching both render paths
    // (realtime.md decision 6, resolved: no flush-to-zero anywhere).
    const Buffer signal = testSignal (48000);

    bool ok = checkEq (signal);
    ok = ok && checkReverb (signal);
    ok = ok && checkPlate (signal, 0.0);
    ok = ok && checkPlate (signal, 0.3);
    ok = ok && checkHall (signal, 0.0);
    ok = ok && checkHall (signal, 0.3);
    ok = ok && checkLimiter (signal);
    ok = ok && checkResampler (signal, 44100.0, 48000.0);
    ok = ok && checkResampler (signal, 48000.0, 44100.0);
    ok = ok && checkResampler (signal, 96000.0, 44100.0);

    if (! ok)
        return 1;
    std::printf ("dsp-check: all block partitions bit-identical\n");
    return 0;
}
