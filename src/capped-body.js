// Read a response body that someone else wrote, and stop at a byte cap.
//
// Every body the router, the payability check and the crawler read from a
// seller (or from a URL a caller chose) is third-party bytes of unknown size.
// The rule here: pull the stream one chunk at a time, keep at most `maxBytes`,
// and cancel the stream the moment the cap is passed. Memory held is the cap
// plus one transport chunk, whatever the far side sends, and a size rule runs
// while the body arrives rather than after it has all arrived. The connection
// pinning (the SSRF dispatcher the caller fetched with) is untouched: this
// only changes how the body is read.
//
// An object with no `body` stream at all is not a fetch Response (an injected
// test stub); its own text() is the only thing there is to read, and it is
// capped the same way after the fact.

import { currentDispatchCaller } from "./dispatch-caller.js";

/** Content-Length as a number, or null when absent or unreadable. */
export function declaredLength(res) {
  try {
    const raw = res?.headers?.get?.("content-length");
    if (raw == null || String(raw).trim() === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}

/** Stop reading and release the connection without waiting on the far side. */
export function discardBody(res) {
  try {
    const b = res?.body;
    if (b && typeof b.cancel === "function") b.cancel().catch(() => {});
    else if (b && typeof b.destroy === "function") b.destroy();
  } catch { /* already consumed or locked: nothing to release */ }
}

/**
 * Read at most `maxBytes` of a response body.
 * Returns `{ bytes: Buffer, truncated: boolean }`. `truncated` means the body
 * had more than `maxBytes`; the rest was never read. A stream error (a timeout
 * or reset mid-body) rejects, as `text()` would.
 */
export async function readBytesCapped(res, maxBytes) {
  const { chunks, length, truncated } = await readChunksCapped(res, maxBytes);
  return { bytes: Buffer.concat(chunks, length), truncated };
}

/** The same read, its pieces as they came: `{ chunks: Buffer[], length,
 *  truncated }`. For a long body another thread puts together: joining tens of
 *  megabytes here is one copy in one turn of the event loop. */
export async function readChunksCapped(res, maxBytes, longTurn = null) {
  const cap = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const body = res?.body;
  const chunks = [];
  let got = 0;
  let truncated = false;
  const take = (value) => {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    const room = cap - got;
    if (buf.length > room) {
      if (room > 0) { chunks.push(buf.subarray(0, room)); got += room; }
      truncated = true;
      return false;
    }
    chunks.push(buf);
    got += buf.length;
    return true;
  };
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      for (;;) {
        const next = reader.read();
        // A long answer waits for its turn before more of it is taken; the read
        // already asked for ends the wait when the caller's deadline does.
        if (longTurn && got > LONG_ANSWER_BYTES) await longTurn(next, got);
        const { done, value } = await next;
        if (done) break;
        if (value && !take(value)) break;
      }
    } finally {
      if (truncated) reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch { /* a pending read after cancel: the lock goes with the stream */ }
    }
    return { chunks, length: got, truncated };
  }
  if (body && typeof body[Symbol.asyncIterator] === "function") {
    for await (const value of body) {
      if (value && !take(typeof value === "string" ? Buffer.from(value, "utf8") : value)) break;
    }
    if (truncated) { try { body.destroy?.(); } catch { /* gone */ } }
    return { chunks, length: got, truncated };
  }
  if (body === null) return { chunks: [], length: 0, truncated: false };
  if (res && typeof res.text === "function") {
    const all = Buffer.from(String(await res.text()), "utf8");
    return all.length > cap ? { chunks: [all.subarray(0, cap)], length: cap, truncated: true } : { chunks: [all], length: all.length, truncated: false };
  }
  return { chunks: [], length: 0, truncated: false };
}

// Bytes become text the way Response.text() makes them: UTF-8, a leading
// byte-order mark dropped, a malformed or split sequence read as U+FFFD. A
// seller whose JSON opens with a BOM parses here exactly as it does through
// text() or json().
const UTF8 = new TextDecoder("utf-8");
export function decodeUtf8(bytes) {
  return UTF8.decode(bytes);
}

/** The first `maxBytes` of a body as text, decoded as Response.text() decodes. */
export async function readTextCapped(res, maxBytes) {
  return decodeUtf8((await readBytesCapped(res, maxBytes)).bytes);
}

/** The most one chain node's answer is read to when its size does not grow with
 *  a range, a block or a wallet: a balance, a call, one receipt. */
export const RPC_BODY_MAX_BYTES = 16_000_000;
/** The same for a list: a busy token's logs (about 800 bytes each, and not every
 *  node stops at 10,000), a full block, a wallet's accounts, a history page. */
export const RPC_SCAN_MAX_BYTES = 64_000_000;
const LIST_METHODS = new Set(["eth_getLogs", "eth_getBlockByNumber", "eth_getBlockByHash", "alchemy_getTokenBalances", "getTokenAccountsByOwner"]);
/** The cap one JSON-RPC method's answer is read to. */
export const rpcAnswerCap = (method) => (LIST_METHODS.has(method) ? RPC_SCAN_MAX_BYTES : RPC_BODY_MAX_BYTES);
/** The error of an answer past its cap (`tooLarge`: a caller with a range halves it). */
export const answerTooLarge = (maxBytes) => Object.assign(new Error(`the answer is too large (over ${maxBytes / 1_000_000} MB)`), { tooLarge: true });

// Long answers at once, process-wide. Twelve of 60 MB held 1.3 GB and the event
// loop for a second, so one past LONG_ANSWER_BYTES takes a turn from there until
// it is parsed, and the parses run one per turn of the loop. Parsing in a worker
// would not help: the parsed value is copied back on this thread, at the same
// cost. A shorter answer never waits. The scans (`background`) have a turn of
// their own, so a board refresh never keeps a buyer waiting.
//
// Turns go to the waiting caller that holds the fewest, in rotation, and a caller
// holding none may take one past the limit while fewer than limit + extra callers
// hold any, so one caller's run of long reads never keeps another's waiting. A read whose deadline is near goes ahead without
// a turn: the line delays a read, it never fails one.
export const LONG_ANSWER_BYTES = 8_000_000;
const LONG_WAIT_MS = 8_000;   // the deadline of a read that names none (answerDueBy)
const FINISH_MARGIN_MS = 500; // kept for the rest of a read beside its own pace
const newLine = (limit, extra) => ({ limit, extra, held: 0, callers: new Map() });
const buyerReads = newLine(2, 4), scanReads = newLine(1, 0), parses = newLine(1, 0);
const dueBy = new WeakMap();
/** Say when the read of `res` is cut off (performance.now() clock). */
export function answerDueBy(res, at) { if (res && typeof res === "object") dueBy.set(res, at); return res; }

function serveLine(line) {
  for (;;) {
    let key = null, next = null;
    for (const [k, c] of line.callers) if (c.waiting.length && (!next || c.held < next.held)) { key = k; next = c; }
    const holding = [...line.callers.values()].filter((c) => c.held).length;
    if (!next || (line.held >= line.limit && (next.held || holding >= line.limit + line.extra))) return;
    line.callers.delete(key); line.callers.set(key, next); // last in the rotation now
    next.waiting.shift()();
  }
}
/** Wait for a turn in `line`; resolves to the function that gives it back. The
 *  wait ends early when `pending` (the read in flight) fails, which rejects, or
 *  after `waitMs`, which goes ahead. */
function takeTurn(line, key, pending = null, waitMs = Infinity) {
  return new Promise((resolve, reject) => {
    let c = line.callers.get(key);
    if (!c) line.callers.set(key, c = { held: 0, waiting: [] });
    let timer = null;
    const leave = () => { const i = c.waiting.indexOf(go); if (i >= 0) c.waiting.splice(i, 1); return i >= 0; };
    const tidy = () => { if (!c.held && !c.waiting.length && line.callers.get(key) === c) line.callers.delete(key); };
    function go() {
      clearTimeout(timer);
      line.held++; c.held++;
      resolve(() => { line.held--; c.held--; tidy(); serveLine(line); });
    }
    c.waiting.push(go);
    serveLine(line);
    if (!c.waiting.includes(go)) return;
    if (waitMs < Infinity) timer = setTimeout(() => { if (leave()) go(); }, Math.max(0, waitMs));
    pending?.catch((e) => { if (leave()) { clearTimeout(timer); tidy(); reject(e); } });
  });
}
const loopTurn = () => new Promise((r) => setImmediate(r));
/** One long parse per turn of the loop, the text made in a turn of its own. */
async function parseLong(held, key) {
  const done = await takeTurn(parses, key);
  try {
    await loopTurn();
    let text = decodeUtf8(Buffer.concat(held.chunks, held.length));
    held.chunks = null;
    await loopTurn();
    const out = JSON.parse(text);
    text = null;
    return out;
  } finally { loopTurn().then(done); }
}

/** A body as JSON, as Response.json() reads it, never past `maxBytes`: a longer
 *  one is an error (answerTooLarge), the rest of it never read; one that is not
 *  JSON is a SyntaxError. An injected answer that holds only json() (a test
 *  stub) is asked for it. */
export async function readJsonCapped(res, maxBytes = RPC_BODY_MAX_BYTES, { background = false } = {}) {
  if (res && res.body === undefined && typeof res.text !== "function") return res.json();
  const key = background ? "background" : currentDispatchCaller() || "in-process";
  const started = performance.now(), due = dueBy.get(res) ?? started + LONG_WAIT_MS;
  let giveBack = null;
  const longTurn = async (pending, got) => {
    if (giveBack) return;
    // What is left of this read at its pace so far, and half as much again.
    const now = performance.now(), size = Math.min(declaredLength(res) ?? maxBytes, maxBytes);
    const rest = Math.max(0, size - got) * ((now - started) / got) * 1.5 + FINISH_MARGIN_MS;
    giveBack = await takeTurn(background ? scanReads : buyerReads, key, pending, due - now - rest);
  };
  try {
    const held = await readChunksCapped(res, maxBytes, longTurn);
    if (held.truncated) throw answerTooLarge(maxBytes);
    if (held.length <= LONG_ANSWER_BYTES) return JSON.parse(decodeUtf8(Buffer.concat(held.chunks, held.length)));
    await longTurn(null, held.length);
    return await parseLong(held, key);
  } finally { giveBack?.(); }
}
