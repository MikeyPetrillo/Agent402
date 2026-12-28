// wholeAnswer(response) reads an answer to its last byte before anyone is told
// it arrived. A status line and its headers can come through and the body still
// be cut off (a dropped connection, a timeout while it is read). For a call
// that was paid for, that is an answer that never arrived: the read error is
// thrown here, while the payment that bought it is still at hand to be sent
// again, and not later, when the call already counts as answered.
//
// Resolves to a Response with the same status, headers and bytes. An answer
// declared larger than `cap` is returned unread, and one that passes `cap` on
// the way is returned with what was read so far in front, so the caller's own
// size limit refuses it with its own words. A response with no readable stream
// (none, or a stub) is returned as it is.
//
// OwedAnswers holds, per call, what was sent for each answer that was paid for
// and never arrived, the oldest first: three identical calls at once that all
// lose their answers are owed three.
//
// This file has no imports and is shipped as an identical copy by each package
// that pays without agent402-client (scripts/test-client-errors.js holds the
// copies equal).
const NO_BODY = new Set([204, 205, 304]);

export async function wholeAnswer(r, { cap = 96 * 1024 * 1024 } = {}) {
  if (typeof Response !== "function" || !r?.body || typeof r.body.getReader !== "function" || r.bodyUsed || r.status < 200 || NO_BODY.has(r.status)) return r;
  const limit = cap == null ? Infinity : Number(cap);
  const declared = Number(r.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > limit) return r;
  const reader = r.body.getReader();
  const chunks = [];
  let received = 0, over = false;
  while (!over) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    over = received > limit;
  }
  const body = !over ? new Blob(chunks) : new ReadableStream({
    async pull(c) {
      if (chunks.length) return c.enqueue(chunks.shift());
      const { done, value } = await reader.read();
      if (done) c.close(); else c.enqueue(value);
    },
    cancel: (why) => reader.cancel(why),
  }, { highWaterMark: 0 });
  const headers = new Headers(r.headers);
  const out = new Response(body, { status: r.status, statusText: r.statusText, headers });
  // A Blob gives its Response no content type of its own; the headers rule.
  if (!r.headers.get("content-type")) out.headers.delete("content-type");
  try { Object.defineProperty(out, "url", { value: r.url, configurable: true }); } catch { /* the address is only a label */ }
  return out;
}

export class OwedAnswers {
  constructor(max = 200) { this.max = max; this.rows = []; }
  /** The oldest unexpired row of the call `key` that no other repeat is using, or null. */
  peek(key, now = Date.now()) {
    this.rows = this.rows.filter((r) => r.until > now);
    return this.rows.find((r) => r.key === key && !r.using) || null;
  }
  /** The same, for one repeat: until it is released, kept again or ended, a second repeat gets another row. */
  take(key, now) {
    const row = this.peek(key, now);
    if (row) row.using = true;
    return row;
  }
  release(row) { if (row) row.using = false; }
  /** Remembers what paid for a lost answer, by its `idem`. One kept before keeps
   *  its place and its time, which began as it was first sent. */
  keep(key, row) {
    const was = this.rows.find((r) => r.key === key && r.idem === row.idem);
    if (was) return Object.assign(was, row, { key, until: was.until, using: false });
    const kept = { ...row, key, using: false };
    this.rows.push(kept);
    while (this.rows.length > this.max) this.rows.shift();
    return kept;
  }
  has(key, idem) { return this.rows.some((r) => r.key === key && r.idem === idem); }
  /** Its answer was read, or its outcome is known. */
  end(key, idem) { this.rows = this.rows.filter((r) => r.key !== key || r.idem !== idem); }
}
