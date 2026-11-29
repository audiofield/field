import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256File, sha256FileSync } from './hash.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'field-hash-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('sha256FileSync', () => {
  // A file is hashed a chunk at a time, so one past the 2 GiB a single read
  // holds still hashes; these sizes land on, across, and short of a chunk.
  it.each([0, 1, (1 << 20) - 1, 1 << 20, (1 << 20) + 1, 3 * (1 << 20) + 17])('hashes %i bytes as the streaming hash does', async (size) => {
    const path = join(dir, 'file.bin');
    writeFileSync(path, Buffer.from(Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff)));
    expect(sha256FileSync(path)).toBe(await sha256File(path));
  });
});
