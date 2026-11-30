import { createHash } from 'node:crypto';
import { closeSync, createReadStream, openSync, readSync } from 'node:fs';

// SHA-256 everywhere (project-core.md §3.5): asset hashes equal Git LFS
// OIDs, so the store, the pointer, and the build cache share one identifier.
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(path);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// Synchronously, for callers already doing sync file work (the click
// render, a landing's checks), where going async would ripple through a
// call chain. It reads a chunk at a time, so a file past the 2 GiB a
// single read can hold still hashes.
export function sha256FileSync(path: string): string {
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(1 << 20);
  const fd = openSync(path, 'r');
  try {
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0; ) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}
