// The receipt log's tree: the exact hashing of a day of receipts (version 1).
// Pure code, node:crypto only. The offline verifiers (receipt-verify/index.js,
// client/receipt.js) carry the checking half of these rules in their own
// files, and the test vectors (scripts/receipt-log-vectors.json, made by an
// independent implementation) hold all of them to one answer.
//
//   H            SHA-256.            HMAC   HMAC-SHA-256.
//   receipt hash r = H(the compact JWS exactly as issued, as ASCII bytes).
//                The signature is part of it, so nobody who does not hold
//                the receipt can make r from a guess at its fields.
//   leaf         H(0x00 || "agent402-receipt-log/v1/leaf" || 0x00 || day || r)
//                day is the tree's UTC day, ten ASCII bytes "YYYY-MM-DD".
//   node         H(0x01 || left || right)
//   day root     H(0x03 || "agent402-receipt-log/v1/day" || 0x00 || day || tree root)
//                The one value published: it fixes the day and the tree.
//   the tree     always TREE_DEPTH (22) levels deep, so 2^22 places for
//                leaves, whatever the day held. A proof is a leaf's place and
//                its 22 siblings, bottom up; the checker hashes up 22 times
//                and then makes the day root. Nothing else is needed.
//
// What only the server can do (it needs the day's key, 32 random bytes kept
// in the day's row and shown to nobody):
//   place        a receipt's first choice of place is the top 22 bits of
//                HMAC(key, 0x05 || "agent402-receipt-log/v1/slot" || 0x00 || day || r).
//                Receipts are placed in ascending order of r, each once; one
//                whose place is taken gets the next free place after it
//                (past the last place, from place 0).
//   fill         a part of the tree with no receipt under it, at level l
//                (0 is the leaf level) and index i, has the value
//                HMAC(key, 0x04 || "agent402-receipt-log/v1/fill" || 0x00 || day || l as one byte || i as 4 bytes big endian).
//                A day with no receipt has the tree root fill(22, 0).
//
// WHY THE FILL AND THE KEYED PLACE. The number of receipts in a day is not
// published (src/receipt-log.js PUBLISH_DAY_COUNT). A tree as deep as its
// count needs would give the count away in the length of every proof, and a
// leaf's rank among sorted hashes would give it away more exactly still. So
// the depth is fixed, a place is drawn with a key the holder does not have,
// and an empty part of the tree is filled with a value that looks like any
// other hash. A holder sees a place and 22 hashes and learns nothing about
// how many other receipts the day held.
//
// A leaf's bytes start with 0x00 and a node's with 0x01, and a proof always
// has exactly 22 siblings, so a node can never be passed off as a leaf. The
// day is inside every leaf and inside the day root, so a proof made for one
// day fails for any other.
import { createHash, createHmac, hash as hashOnce } from "node:crypto";

export const RECEIPT_LOG_VERSION = 1;
export const TREE_DEPTH = 22;
export const LEAF_TAG = "agent402-receipt-log/v1/leaf";
export const FILL_TAG = "agent402-receipt-log/v1/fill";
export const SLOT_TAG = "agent402-receipt-log/v1/slot";
export const DAY_TAG = "agent402-receipt-log/v1/day";
/** The text a published root is carried in: `agent402-receipt-log:v1:<day>:<root>`. */
export const COMMITMENT_PREFIX = "agent402-receipt-log:v1";
/** A day's tree takes at most half its places, so a place is always found quickly. */
export const TREE_MAX_LEAVES = 2 ** (TREE_DEPTH - 1);
/** Nodes of one level are stored in groups of this many places (levelChunks). */
export const CHUNK_PLACES = 256;
const SLOTS = 2 ** TREE_DEPTH;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SEG_RE = /^[A-Za-z0-9_-]+$/;
const JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const JWS_MAX = 8192;

let calls = 0;
/** How many hashes this module has made (tests read the difference across one request). */
export function hashCalls() { return calls; }
const sha = (...parts) => { calls++; const h = createHash("sha256"); for (const p of parts) h.update(p); return h.digest(); };
const mac = (key, ...parts) => { calls++; const h = createHmac("sha256", key); for (const p of parts) h.update(p); return h.digest(); };
const ZERO = Buffer.from([0]), ONE = Buffer.from([1]), THREE = Buffer.from([3]), FOUR = Buffer.from([4]), FIVE = Buffer.from([5]);

/** True for a real UTC calendar day written "YYYY-MM-DD". */
export function isLogDay(day) {
  if (typeof day !== "string" || !DAY_RE.test(day)) return false;
  const t = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day;
}
/** The UTC day of a time in milliseconds. */
export function utcDayOf(ms) { return new Date(ms).toISOString().slice(0, 10); }
/** The first millisecond of a UTC day, and of the day after it. */
export function dayStartMs(day) { return Date.parse(`${day}T00:00:00.000Z`); }
export function nextDay(day) { return utcDayOf(dayStartMs(day) + 86_400_000); }

/**
 * The one way a compact JWS is written: three base64url parts, each exactly
 * what encoding its bytes gives (no padding, no unused bits set), no white
 * space. Answers that text for any spelling of the same bytes, or null for
 * a value that is no compact JWS.
 */
export function canonicalJws(text) {
  if (typeof text !== "string" || text.length > JWS_MAX * 2) return null;
  const parts = text.trim().split(".");
  if (parts.length !== 3) return null;
  const out = [];
  for (const p of parts) {
    // Closing "=" padding is counted off the end, not matched: one pass whatever the text.
    let cut = p.length;
    while (cut > 0 && p.charCodeAt(cut - 1) === 61) cut--;
    const seg = p.slice(0, cut);
    if (!SEG_RE.test(seg) || seg.length % 4 === 1) return null;
    out.push(Buffer.from(seg, "base64url").toString("base64url"));
  }
  return out.join(".");
}
/** The receipt hash: SHA-256 of the compact JWS as issued. Null for anything else. */
export function receiptHash(jws) {
  if (typeof jws !== "string" || jws.length > JWS_MAX || !JWS_RE.test(jws)) return null;
  return sha(Buffer.from(jws, "ascii"));
}
const need32 = (b, what) => { if (!Buffer.isBuffer(b) || b.length !== 32) throw new Error(`${what} must be 32 bytes`); return b; };
const needDay = (day) => { if (!isLogDay(day)) throw new Error("day must be a UTC day written YYYY-MM-DD"); return Buffer.from(day, "ascii"); };

export function leafHash(day, r) { return sha(ZERO, LEAF_TAG, ZERO, needDay(day), need32(r, "a receipt hash")); }
export function nodeHash(left, right) { return sha(ONE, need32(left, "a node"), need32(right, "a node")); }
export function dayRoot(day, treeRoot) { return sha(THREE, DAY_TAG, ZERO, needDay(day), need32(treeRoot, "a tree root")); }
/** The value of a part of the tree with no receipt under it. */
export function fillNode(key, day, level, index) {
  const at = Buffer.alloc(5);
  at[0] = level;
  at.writeUInt32BE(index, 1);
  return mac(need32(key, "a day key"), FOUR, FILL_TAG, ZERO, needDay(day), at);
}
/** A receipt's first choice of place. */
export function homeSlot(key, day, r) {
  return mac(need32(key, "a day key"), FIVE, SLOT_TAG, ZERO, needDay(day), need32(r, "a receipt hash")).readUInt32BE(0) >>> (32 - TREE_DEPTH);
}

// The same hashes for one day and key, made over reused buffers (a build
// makes a few million): leaf, node, fill and first place, byte for byte what
// leafHash, nodeHash, fillNode and homeSlot give.
//
// A digest is taken as a 32-character one-byte string and written straight to
// where it goes; no Buffer is made per hash. A Buffer per hash was about four
// million small ArrayBuffers in a build of 250,000 receipts, and the collector
// follows each one. Where its helper threads get no core (a busy two-core CI
// runner; node --single-threaded-gc shows the same on a laptop) that work runs
// on this thread, in marking steps inside whichever turn is allocating, and no
// gc entry names a step: 108 to 263 ms of this thread a build, against 11 to
// 49 ms with strings, and the build itself takes 1.2 s where it took 2.1 s.
// The runner read 60 to 86 ms for one turn of a build cut into 6 ms slices.
function dayHasher(day, key) {
  const d = needDay(day);
  need32(key, "a day key");
  const one = (buf) => { calls++; return hashOnce("sha256", buf, "latin1"); };
  const leafBuf = Buffer.concat([ZERO, Buffer.from(LEAF_TAG), ZERO, d, Buffer.alloc(32)]);
  const nodeBuf = Buffer.alloc(65); nodeBuf[0] = 1;
  const pad = (x) => { const b = Buffer.alloc(64, x); for (let i = 0; i < 32; i++) b[i] ^= key[i]; return b; };
  const fillIn = Buffer.concat([pad(0x36), FOUR, Buffer.from(FILL_TAG), ZERO, d, Buffer.alloc(5)]);
  const slotIn = Buffer.concat([pad(0x36), FIVE, Buffer.from(SLOT_TAG), ZERO, d, Buffer.alloc(32)]);
  const outer = Buffer.concat([pad(0x5c), Buffer.alloc(32)]);
  const hmac = (inner) => { calls++; outer.write(hashOnce("sha256", inner, "latin1"), 64, 32, "latin1"); return hashOnce("sha256", outer, "latin1"); };
  const fillAt = (level, index) => { fillIn[fillIn.length - 5] = level; fillIn.writeUInt32BE(index, fillIn.length - 4); return hmac(fillIn); };
  return {
    /** The leaf of receipt hash `r`, written to `out` at `at`. */
    leafTo(r, out, at) { r.copy(leafBuf, leafBuf.length - 32); out.write(one(leafBuf), at, 32, "latin1"); },
    /** The node over the two hashes held side by side in `src` from `l`, written to `out` at `at`. */
    pairTo(src, l, out, at) { src.copy(nodeBuf, 1, l, l + 64); out.write(one(nodeBuf), at, 32, "latin1"); },
    /** The node over the fill at (level, index) on the left and the hash in `src` at `r`. */
    fillLeftTo(level, index, src, r, out, at) { nodeBuf.write(fillAt(level, index), 1, 32, "latin1"); src.copy(nodeBuf, 33, r, r + 32); out.write(one(nodeBuf), at, 32, "latin1"); },
    /** The node over the hash in `src` at `l` on the left and the fill at (level, index). */
    fillRightTo(src, l, level, index, out, at) { src.copy(nodeBuf, 1, l, l + 32); nodeBuf.write(fillAt(level, index), 33, 32, "latin1"); out.write(one(nodeBuf), at, 32, "latin1"); },
    fill(level, index) { return Buffer.from(fillAt(level, index), "latin1"); },
    home(r) { r.copy(slotIn, slotIn.length - 32); const s = hmac(slotIn); return (((s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3)) >>> 0) >>> (32 - TREE_DEPTH); },
  };
}

// Where `r` (a 32-byte buffer) is in `rs`, sorted ascending with no repeat: its index, or -1.
function indexOfSorted(rs, r) {
  let lo = 0, hi = rs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, c = Buffer.compare(rs[mid], r);
    if (c === 0) return mid;
    if (c < 0) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

// The build, as steps: it gives control back (`yield`) every few hundred
// hashes so the caller decides whether to go on at once (buildTree) or let
// the event loop run first (buildTreeSliced).
function* buildSteps(day, key, receiptHashes) {
  const hz = dayHasher(day, key);
  let rs = receiptHashes;
  let sorted = true;
  for (let i = 1; i < rs.length; i++) { if (Buffer.compare(rs[i - 1], rs[i]) >= 0) { sorted = false; break; } if ((i & 1023) === 0) yield; }
  if (!sorted) { rs = [...rs].sort(Buffer.compare); rs = rs.filter((r, i) => i === 0 || !r.equals(rs[i - 1])); }
  const n = rs.length;
  if (n > TREE_MAX_LEAVES) throw new Error("more receipts than a day's tree takes");
  // Places.
  const taken = new Uint8Array(SLOTS);
  const slots = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let s = hz.home(need32(rs[i], "a receipt hash"));
    while (taken[s]) s = (s + 1) % SLOTS;
    taken[s] = 1;
    slots[i] = s;
    if ((i & 255) === 0) yield;
  }
  // The leaf level, in order of place.
  const order = new Uint32Array(n);
  if (n <= 8192) {
    const o = Array.from({ length: n }, (_, i) => i).sort((a, b) => slots[a] - slots[b]);
    for (let i = 0; i < n; i++) order[i] = o[i];
  } else {
    // Who holds each place, as index + 1 (0 is nobody): the array comes
    // zeroed, so nothing fills its 16 MB in one step.
    const who = new Uint32Array(SLOTS);
    for (let i = 0; i < n; i++) { who[slots[i]] = i + 1; if ((i & 16383) === 0) yield; }
    for (let s = 0, k = 0; s < SLOTS; s++) { if (who[s]) order[k++] = who[s] - 1; if ((s & 65535) === 0) yield; }
  }
  let cur = { idx: new Uint32Array(n), h: Buffer.alloc(n * 32) };
  for (let k = 0; k < n; k++) {
    cur.idx[k] = slots[order[k]];
    hz.leafTo(rs[order[k]], cur.h, k * 32);
    if ((k & 255) === 0) yield;
  }
  const levels = [];
  for (let l = 0; l < TREE_DEPTH; l++) {
    levels.push(cur);
    const m = cur.idx.length;
    const upIdx = new Uint32Array(m), upH = Buffer.alloc(m * 32);
    let u = 0;
    for (let k = 0; k < m; k++) {
      const i = cur.idx[k];
      if (!(i & 1) && k + 1 < m && cur.idx[k + 1] === i + 1) { hz.pairTo(cur.h, k * 32, upH, u * 32); k++; }
      else if (i & 1) hz.fillLeftTo(l, i - 1, cur.h, k * 32, upH, u * 32);
      else hz.fillRightTo(cur.h, k * 32, l, i + 1, upH, u * 32);
      upIdx[u] = i >>> 1;
      u++;
      if ((u & 127) === 0) yield;
    }
    cur = { idx: upIdx.subarray(0, u), h: upH.subarray(0, u * 32) };
  }
  const treeRoot = n ? Buffer.from(cur.h.subarray(0, 32)) : hz.fill(TREE_DEPTH, 0);
  // A receipt's place is found by its hash's position in the sorted list: no
  // table of a quarter million hex strings is built (its one growth step could
  // not be sliced, and the collector marked every string of it).
  const slotOf = (r) => {
    const b = Buffer.isBuffer(r) ? r : HEX64_RE.test(String(r)) ? Buffer.from(String(r), "hex") : null;
    const at = b && b.length === 32 ? indexOfSorted(rs, b) : -1;
    return at < 0 ? -1 : slots[at];
  };
  return { day, count: n, treeRoot, root: dayRoot(day, treeRoot), levels, receipts: rs, slots, slotOf };
}
/**
 * Build a day's tree in one go from its receipt hashes (32-byte buffers; any
 * order, repeats dropped). Answers { day, count, treeRoot, root, levels,
 * receipts, slots, slotOf(r) }: `levels[l]` is { idx, h }, the places taken at
 * level l in ascending order and their hashes, 32 bytes each.
 */
export function buildTree(day, key, receiptHashes) {
  const it = buildSteps(day, key, receiptHashes);
  for (;;) { const s = it.next(); if (s.done) return s.value; }
}
/** The same build, giving the event loop a turn whenever `budgetMs` of work has passed. */
export async function buildTreeSliced(day, key, receiptHashes, { budgetMs = 6 } = {}) {
  const it = buildSteps(day, key, receiptHashes);
  let since = performance.now();
  for (;;) {
    const s = it.next();
    if (s.done) return s.value;
    if (performance.now() - since >= budgetMs) { await new Promise((r) => setImmediate(r)); since = performance.now(); }
  }
}

/** The inclusion proof of the leaf at `slot`: { v, day, index, siblings } (hex), or null. */
export function proofAt(tree, key, slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) return null;
  const siblings = [];
  for (let l = 0; l < TREE_DEPTH; l++) {
    const want = (slot >>> l) ^ 1;
    const { idx, h } = tree.levels[l];
    let lo = 0, hi = idx.length - 1, at = -1;
    while (lo <= hi) { const mid = (lo + hi) >>> 1; if (idx[mid] === want) { at = mid; break; } if (idx[mid] < want) lo = mid + 1; else hi = mid - 1; }
    siblings.push((at >= 0 ? h.subarray(at * 32, at * 32 + 32) : fillNode(key, tree.day, l, want)).toString("hex"));
  }
  return { v: RECEIPT_LOG_VERSION, day: tree.day, index: slot, siblings };
}
/**
 * A built tree's levels as rows to store: { level, chunk, data }. A row holds
 * the taken places of one level whose index is in [chunk * 256, chunk * 256 + 255],
 * each as one byte (the index's low 8 bits) followed by its 32-byte hash.
 * Generator, so a large tree is written a few rows at a time.
 */
export function* levelChunks(tree) {
  for (let l = 0; l < tree.levels.length; l++) {
    const { idx, h } = tree.levels[l];
    let start = 0;
    while (start < idx.length) {
      const chunk = idx[start] >>> 8;
      let end = start;
      while (end < idx.length && (idx[end] >>> 8) === chunk) end++;
      const data = Buffer.alloc((end - start) * 33);
      for (let k = start; k < end; k++) { data[(k - start) * 33] = idx[k] & 255; h.copy(data, (k - start) * 33 + 1, k * 32, k * 32 + 32); }
      yield { level: l, chunk, data };
      start = end;
    }
  }
}
/** The hash a stored row holds for the place whose low 8 bits are `low`, or null. */
export function chunkEntry(data, low) {
  if (data) for (let o = 0; o + 33 <= data.length; o += 33) { if (data[o] === low) return data.subarray(o + 1, o + 33); }
  return null;
}
/** Which stored rows the proof of `slot` reads: one { level, chunk } per level. */
export function proofChunkKeys(slot) {
  return Array.from({ length: TREE_DEPTH }, (_, l) => ({ level: l, chunk: ((slot >>> l) ^ 1) >>> 8 }));
}
/**
 * The proof of `slot` from stored rows: `chunkOf(level, chunk)` answers a
 * row's data or null. A place no row holds is a fill. Makes at most one hash
 * a level and reads no leaf.
 */
export function proofFromChunks({ day, key, slot, chunkOf }) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOTS) return null;
  const siblings = [];
  for (let l = 0; l < TREE_DEPTH; l++) {
    const want = (slot >>> l) ^ 1;
    const found = chunkEntry(chunkOf(l, want >>> 8), want & 255);
    siblings.push((found || fillNode(key, day, l, want)).toString("hex"));
  }
  return { v: RECEIPT_LOG_VERSION, day, index: slot, siblings };
}

/** Is `proof` shaped like a version 1 proof? The reason it is not, or null. */
export function proofShapeProblem(proof) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return "proof_unreadable";
  if (proof.v !== RECEIPT_LOG_VERSION) return "proof_version";
  if (!isLogDay(proof.day)) return "proof_unreadable";
  if (!Number.isSafeInteger(proof.index) || proof.index < 0 || proof.index >= SLOTS) return "proof_unreadable";
  if (!Array.isArray(proof.siblings) || proof.siblings.length !== TREE_DEPTH || proof.siblings.some((s) => typeof s !== "string" || !HEX64_RE.test(s))) return "proof_unreadable";
  return null;
}
/** The day root a proof leads to for a receipt hash, or null when the proof is not a version 1 proof. */
export function rootFromProof(r, proof) {
  if (proofShapeProblem(proof)) return null;
  let hash = leafHash(proof.day, r);
  for (let l = 0; l < TREE_DEPTH; l++) {
    const sib = Buffer.from(proof.siblings[l], "hex");
    hash = (proof.index >>> l) & 1 ? nodeHash(sib, hash) : nodeHash(hash, sib);
  }
  return dayRoot(proof.day, hash);
}

/** The text that carries a day's root wherever it is published. */
export function commitmentText(day, rootHex) { return `${COMMITMENT_PREFIX}:${day}:${rootHex}`; }
/** Read that text back: { day, root } or null. */
export function parseCommitment(text) {
  const m = /^agent402-receipt-log:v1:(\d{4}-\d{2}-\d{2}):([0-9a-f]{64})$/.exec(String(text ?? "").trim());
  if (!m || !isLogDay(m[1])) return null;
  return { day: m[1], root: m[2] };
}
