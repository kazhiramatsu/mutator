import { closeSync, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TAIL_BYTES = 128;

/**
 * Reads the most recent monotonic nanosecond timestamp appended to a heartbeat file.
 * Reads only the tail so cost stays O(1) regardless of run length, and takes the max
 * across complete lines in case multiple workers append concurrently.
 */
export function readLastBeatNs(path: string): bigint | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    if (size === 0) return undefined;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.allocUnsafe(len);
    const bytes = readSync(fd, buf, 0, len, size - len);
    const text = buf.subarray(0, bytes).toString('utf8');
    const lastNewline = text.lastIndexOf('\n');
    if (lastNewline <= 0) return undefined;
    // When reading from mid-file, skip the possibly truncated first line.
    const start = size > len ? text.indexOf('\n') + 1 : 0;
    if (size > len && (start <= 0 || start > lastNewline)) return undefined;
    let max: bigint | undefined;
    for (const line of text.slice(start, lastNewline).split('\n')) {
      if (!/^\d+$/.test(line)) continue;
      const value = BigInt(line);
      if (max === undefined || value > max) max = value;
    }
    return max;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/** Manages per-run sideband heartbeat files for one Vitest session. */
export class HeartbeatStore {
  private dir: string | undefined;
  private seq = 0;

  /** Allocate a fresh path for a mutant run; the worker creates it lazily on its first beat. */
  allocate(): string {
    // Native realpath: tmpdir() is a symlink on macOS (/tmp) and an 8.3 short path on Windows runners.
    this.dir ??= realpathSync.native(mkdtempSync(join(tmpdir(), 'mutator-hb-')));
    return join(this.dir, String(++this.seq));
  }

  /** Milliseconds since the latest beat written to `path`, or undefined if none. */
  ageMs(path: string): number | undefined {
    const beatNs = readLastBeatNs(path);
    if (beatNs === undefined) return undefined;
    const deltaNs = process.hrtime.bigint() - beatNs;
    return deltaNs <= 0n ? 0 : Number(deltaNs) / 1e6;
  }

  remove(path: string): void {
    try { rmSync(path, { force: true }); } catch {}
  }

  close(): void {
    if (!this.dir) return;
    const dir = this.dir;
    this.dir = undefined;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}
