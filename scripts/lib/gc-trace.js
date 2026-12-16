// Reading V8's --trace-gc-nvp lines, and writing phase markers beside them.
//
// `allocated=` on a collection's line is V8's own size_t difference, the
// object size at this collection's start less the object size at the last
// one's end. When the heap shrank between the two (two full collections back
// to back, with the sweeper or a finalizer freeing a few KB between them),
// the difference wraps: 2,632 bytes less reads 18446744073709548984. Read as a
// Number, one such line adds 2^64 bytes to whatever phase it falls in. So the
// field is read as a signed 64-bit integer, and a negative interval counts 0
// (the bytes allocated in it are unknown and not negative), and is counted.
//
// The trace lines are written by V8 straight to fd 1, in program order.
// console.log writes to a pipe through libuv, which on macOS queues the write
// when the pipe is full: a marker then reaches the reader after collections
// that ran after it, or split across one of their lines, and a collection is
// counted in the wrong phase. markerLine writes synchronously to the same fd,
// so a marker sits exactly where the program wrote it.
import { writeSync } from "node:fs";

const SIGNED_WRAP = 1n << 63n;

/** The bytes one trace line says were allocated since the last collection:
 *  `{ bytes, shrank }`, `bytes` never negative; `shrank` is true when V8's
 *  unsigned difference wrapped (the heap shrank between the two readings). */
export function gcLineAllocated(line) {
  const m = /\ballocated=(\d+)\b/.exec(String(line));
  if (!m) return { bytes: 0, shrank: false };
  const raw = BigInt(m[1]);
  const signed = raw >= SIGNED_WRAP ? BigInt.asIntN(64, raw) : raw;
  if (signed < 0n) return { bytes: 0, shrank: true };
  return { bytes: Number(signed), shrank: false };
}

/** Write one line to fd 1 synchronously, whole, retrying a full pipe. */
export function markerLine(text, fd = 1) {
  const buf = Buffer.from(`${text}\n`);
  let off = 0;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (off < buf.length) {
    try { off += writeSync(fd, buf, off, buf.length - off); } catch (e) {
      if (e?.code !== "EAGAIN") throw e;
      Atomics.wait(pause, 0, 0, 2);
    }
  }
}
