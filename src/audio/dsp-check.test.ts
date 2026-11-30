import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// Block-size invariance for the streaming DSP classes (realtime.md
// decision 3): field-dsp-check runs every processor whole and partitioned
// at several block sizes and bit-compares the outputs. The harness lives
// in C++ (native/audiod/src/dsp-check.cpp) because the property is about
// the C++ classes; this test is only the CI caller. Skipped like every
// native-gated test when the build is absent.

const execFileAsync = promisify(execFile);

const binary = (() => {
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const built = join(packageRoot, 'native/audiod/build/field-dsp-check');
  return existsSync(built) ? built : undefined;
})();

describe.skipIf(!binary)('streaming DSP block-size invariance', () => {
  it('emits the same bits at every block partition', async () => {
    const { stdout } = await execFileAsync(binary!, []);
    expect(stdout).toContain('dsp-check: all block partitions bit-identical');
  });

  // A stretch at another speed (song-packages.md §9.15), both ways: the
  // length the control plane expects, one output for one input, output
  // frame 0 at input frame 0, the pitch kept or following the speed, and
  // nothing folded down from past the output's Nyquist.
  it('stretches a sound to its length divided by the speed, aligned, at the pitch it should have', async () => {
    const { stdout } = await execFileAsync(binary!, ['stretch']);
    expect(stdout).toContain('stretch-check: ok');
    // Eight speeds both ways take about a second and a half here, and a
    // loaded or slower runner several times that.
  }, 30_000);
});
