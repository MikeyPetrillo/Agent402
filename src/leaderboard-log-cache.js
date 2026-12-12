// The Base leaderboard's log window, read once and kept.
//
// The board is a sliding window (7 days in production) of USDC transfers to
// every known seller wallet. It used to re-read the WHOLE window every hour:
// one eth_getLogs per (block chunk x wallet chunk), every block of which it
// had already read the hour before. Settled logs are immutable, so this keeps
// the decoded transfers it has read, by block segment, and each scan reads
// only:
//   * the blocks after its cursor (the head), for every wallet, and
//   * the whole window for a wallet it has not read before (a new seller).
// Everything else is folded from the kept rows. The fold sees the same
// transfers in the same per-wallet order (chain position) as a full re-read,
// so every published figure is the same.
//
// Rules, each one tested in scripts/test-leaderboard-log-cache.js:
//   * The cursor advances only when every head read of the scan succeeded,
//     and only to `latest - reorg margin`: the newest blocks are read and
//     folded every scan but never kept, so a reorganized head block is
//     never folded twice or kept stale. The margin is wall-clock time
//     (reorgMarginSeconds, ten minutes) counted in blocks at the chain's
//     live block time when the scan runs (src/chain-block-time.js), so it
//     stays ten minutes when the block time changes;
//     LEADERBOARD_LOG_CACHE_REORG_BLOCKS pins a block count instead.
//   * A new wallet is kept (covered) only when every read of its batch
//     succeeded; otherwise it is read again next scan. Its earlier rows (a
//     wallet that left and came back) are dropped before its new rows go in.
//   * Rows older than the window are not folded; a segment wholly older is
//     deleted.
//   * Past maxRows (LEADERBOARD_LOG_CACHE_MAX_ROWS, default 2,000,000) the
//     oldest segments are dropped and `heldFrom` names the first block still
//     kept. The kept rows stay in the heap between scans: about 45 to 50
//     bytes of live heap a row (read after a full GC; a scan's own garbage
//     comes on top until it is collected) and about 70 bytes stored, so the
//     default holds under 100 MB (about 96 MB measured live). Against a
//     2.15M-row window (7 days of 200 ms blocks, a 7,077-call full read) a
//     scan at the default reads about 550 calls (the head plus the unheld
//     oldest blocks), against about 2,200 at 1,500,000 rows (about 75 MB)
//     and 3,800 at 1,000,000: the cap is sized for the upstream read bill. Each scan then also reads [window start, heldFrom) from the chain
//     for the covered wallets and folds it unkept (kept again once there is
//     room). The cache is never reset for size, so a busy window costs the
//     head plus that remainder per scan, not a full read.
//   * State survives a restart in the same store the board's other documents
//     use (json-document: the state database, or files on the volume). The
//     meta document is written last and names each segment's row count and
//     digest; a segment that does not match it (a save that did not land)
//     discards the whole cache, and the next scan is a full read (the old
//     behavior), never a gap or a double count.
//   * A scan folds kept rows by index (TransferView), never one object per
//     kept row, and persist serializes and hashes only the segments that
//     changed: a clean segment is named in the meta by the digest it was
//     loaded or saved with, and any change to its rows forgets that digest
//     (touch()).
//   * LEADERBOARD_LOG_CACHE=off turns the cache off: every scan is a full
//     read, exactly as before.
import { pushAll } from "./spread-safe.js";
import { createHash } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createJsonDocument } from "./json-document.js";
import { documents, stateDbEnabled } from "./state-db.js";
import { posOf } from "./seller-funding.js";
import { blocksForSeconds } from "./chain-block-time.js";
import { registerMemoryStore } from "./memory-stores.js";

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
export const LOG_CACHE_DEFAULTS = Object.freeze({
  segmentBlocks: num(process.env.LEADERBOARD_LOG_CACHE_SEGMENT_BLOCKS, 18_000),
  // A pinned block count; unset, the seconds below are counted at the live
  // block time on every scan.
  reorgMarginBlocks: String(process.env.LEADERBOARD_LOG_CACHE_REORG_BLOCKS ?? "").trim() === "" ? null : num(process.env.LEADERBOARD_LOG_CACHE_REORG_BLOCKS, null),
  reorgMarginSeconds: 600,
  maxRows: num(process.env.LEADERBOARD_LOG_CACHE_MAX_ROWS, 2_000_000),
  saveTimeoutMs: 20_000,
});
const VERSION = 1;
// The meta of a cache that holds only its newest rows (heldFrom set) is
// version 2, so a build that does not know heldFrom discards it (a full read)
// instead of folding a window with its oldest blocks missing. A cache that
// holds the whole window still writes version 1, byte for byte as before.
const META_HELD = 2;

/** Off only when LEADERBOARD_LOG_CACHE=off (read at call time). */
export function logCacheEnabled(env = process.env) {
  return String(env.LEADERBOARD_LOG_CACHE || "").trim().toLowerCase() !== "off";
}

/**
 * Where the cache lives. With a state database: documents named
 * `<prefix>-meta` and `<prefix>-<segment start>`. Without one: files in `dir`
 * (the volume), or memory only when there is no dir (local runs, tests that
 * pass none).
 */
export function createLogCacheStore({ prefix, dir = null } = {}) {
  const usePg = stateDbEnabled();
  const docs = new Map();
  const nameOf = (key) => `${prefix}-${key}`;
  const fileOf = (key) => (!usePg && dir ? join(dir, `${nameOf(key)}.json`) : null);
  const memory = new Map();
  const persistent = usePg || !!dir;
  const docOf = (key) => {
    let d = docs.get(key);
    if (!d) {
      d = createJsonDocument({ name: nameOf(key), file: fileOf(key), log: () => {}, failLog: () => {}, importFromFile: false, writeThroughFiles: false });
      docs.set(key, d);
    }
    return d;
  };
  return {
    persistent,
    /** { ok, body } (body null when there is none); ok:false on a read error. */
    async read(key) {
      if (!persistent) return { ok: true, body: memory.has(key) ? memory.get(key) : null };
      const r = await docOf(key).read({ quiet: true });
      return r.ok ? { ok: true, body: r.exists ? r.body : null } : { ok: false, body: null };
    },
    async save(key, body, timeoutMs = LOG_CACHE_DEFAULTS.saveTimeoutMs) {
      if (!persistent) { memory.set(key, body); return true; }
      let timer;
      const timeout = new Promise((r) => { timer = setTimeout(() => r(false), timeoutMs); timer.unref?.(); });
      try { return await Promise.race([docOf(key).save(body), timeout]); } finally { clearTimeout(timer); }
    },
    async del(key) {
      if (!persistent) { memory.delete(key); return true; }
      docs.delete(key);
      try {
        if (usePg) await documents.del(nameOf(key));
        const f = dir ? join(dir, `${nameOf(key)}.json`) : null;
        if (f && existsSync(f)) unlinkSync(f);
        return true;
      } catch { return false; }
    },
  };
}

// ---- in-memory state ------------------------------------------------------
// A segment holds parallel arrays (wallet, payer, micro, block, logIndex);
// address strings are interned so a wallet's string is held once.
//
// A segment's rows change in exactly two places, addRow (appends) and
// dropWallets (replaces each array with a filtered copy), and both go through
// touch(): it marks the segment dirty, forgets its digest and bumps `rev`.
// No array element is ever written in place, so a scan's transfer view (which
// holds the arrays it read and their length at the time) stays exact after
// later mutations. `digest` is the digest of the segment's body as stored; it
// is set only when the segment is clean (loaded and verified, or saved at an
// unchanged rev), so persist never names a stale digest in the meta.
const intern = new Map();
const I = (s) => { if (s == null) return null; let v = intern.get(s); if (v === undefined) { intern.set(s, s); v = s; } return v; };
const newSeg = (start) => ({ start, w: [], p: [], m: [], b: [], li: [], dirty: true, digest: null, rev: 0 });
const segRows = (s) => s.w.length;
const touch = (s) => { s.dirty = true; s.digest = null; s.rev++; };

function serializeSeg(s) {
  const wallets = [], payers = [], wi = new Map(), pi = new Map(), rows = [];
  for (let i = 0; i < s.w.length; i++) {
    let a = wi.get(s.w[i]); if (a === undefined) { a = wallets.length; wallets.push(s.w[i]); wi.set(s.w[i], a); }
    let b = -1;
    if (s.p[i] != null) { b = pi.get(s.p[i]); if (b === undefined) { b = payers.length; payers.push(s.p[i]); pi.set(s.p[i], b); } }
    rows.push(a, b, s.m[i], s.b[i], s.li[i]);
  }
  return { v: VERSION, start: s.start, wallets, payers, rows };
}
function parseSeg(body) {
  if (!body || body.v !== VERSION || !Array.isArray(body.rows) || body.rows.length % 5) return null;
  const s = newSeg(Number(body.start)); s.dirty = false;
  const wallets = (body.wallets || []).map(I), payers = (body.payers || []).map(I);
  for (let i = 0; i < body.rows.length; i += 5) {
    const w = wallets[body.rows[i]];
    if (typeof w !== "string") return null;
    s.w.push(w); s.p.push(body.rows[i + 1] >= 0 ? payers[body.rows[i + 1]] ?? null : null);
    s.m.push(Number(body.rows[i + 2])); s.b.push(Number(body.rows[i + 3])); s.li.push(Number(body.rows[i + 4]));
  }
  return s;
}
// One segment's share of a scan, in chain order. `sel` indexes the kept rows
// the scan folds (row order); `extra` holds the rows the scan read whose block
// falls in this segment (backfill, then head). Positions run kept rows first,
// then extras, which is the order the old single array held them in, and a
// tie on (block, logIndex) keeps that order, exactly as the old stable sort
// did. Segments cover disjoint block ranges, so sorting each one and walking
// them by start is the same order as sorting every row together.
function orderPart(part) {
  const { sel, extra, base, b, li } = part;
  const L = sel.length + extra.length;
  const order = new Uint32Array(L);
  for (let q = 0; q < sel.length; q++) order[q] = sel[q];
  for (let j = 0; j < extra.length; j++) order[sel.length + j] = base + j;
  if (L > 1) {
    const kb = new Float64Array(L), kl = new Float64Array(L), perm = new Uint32Array(L);
    for (let q = 0; q < L; q++) {
      const k = order[q];
      if (k < base) { kb[q] = b[k]; kl[q] = li[k]; } else { const t = extra[k - base]; kb[q] = t.block; kl[q] = t.logIndex; }
      perm[q] = q;
    }
    perm.sort((x, y) => kb[x] - kb[y] || kl[x] - kl[y] || x - y);
    const sorted = new Uint32Array(L);
    for (let q = 0; q < L; q++) sorted[q] = order[perm[q]];
    return { ...part, order: sorted, sel: null };
  }
  return { ...part, order, sel: null };
}

/**
 * A scan's transfers in chain order: iterable, with a `length`. A kept row is
 * turned into a { wallet, payer, micro, block, logIndex } object only when the
 * iterator reaches it, so a scan over a large cache holds one index per row
 * instead of one object per row. It reads the segment arrays it was built
 * from, which later mutations never write in place (see touch()).
 */
export class TransferView {
  constructor(parts) {
    this.parts = parts;
    let n = 0; for (const part of parts) n += part.order.length;
    this.length = n;
  }
  *[Symbol.iterator]() {
    for (const { order, base, w, p, m, b, li, extra } of this.parts) {
      for (let q = 0; q < order.length; q++) {
        const k = order[q];
        yield k < base ? { wallet: w[k], payer: p[k], micro: m[k], block: b[k], logIndex: li[k] } : extra[k - base];
      }
    }
  }
}

const digestOf = (body) => createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
// A stored segment's digest, over its keys in the order serializeSeg writes
// them. A store may hand a body back with its keys in another order (the state
// database keeps documents as jsonb, which orders keys by length), and the
// digest of that reordered text never matched the meta, so every load from it
// was discarded. Bodies serializeSeg wrote hash the same either way.
const storedDigestOf = (body) => digestOf({ v: body.v, start: body.start, wallets: body.wallets, payers: body.payers, rows: body.rows });

/**
 * One chain's log window cache.
 *   store            createLogCacheStore(...) (or a test double)
 *   token            the token contract; a cache read for another token is discarded
 */
export function createLogWindowCache({ store, token, segmentBlocks = LOG_CACHE_DEFAULTS.segmentBlocks, reorgMarginBlocks = LOG_CACHE_DEFAULTS.reorgMarginBlocks, reorgMarginSeconds = LOG_CACHE_DEFAULTS.reorgMarginSeconds, chain = "base", maxRows = LOG_CACHE_DEFAULTS.maxRows } = {}) {
  // This scan's reorg margin in blocks: a pinned count, else the margin's
  // seconds at the chain's block time now.
  const marginBlocks = () => (Number.isFinite(reorgMarginBlocks) ? reorgMarginBlocks : blocksForSeconds(chain, reorgMarginSeconds));
  let state = null;          // { cursor, covered: Map(wallet -> fromBlock), segs: Map(start -> seg), heldFrom }
  let loaded = false;
  const deleted = new Set(); // segment keys to delete on the next persist
  const stats = { scans: 0, fullScans: 0, incrementalScans: 0, headCalls: 0, backfillCalls: 0, remainderCalls: 0, failedCalls: 0, resets: 0, overCap: 0, trims: 0, lastRows: 0, lastCursor: null, lastReason: null, persistFailures: 0 };
  const segStartOf = (block) => Math.floor(block / segmentBlocks) * segmentBlocks;

  // heldFrom: null when the kept rows cover the window from its start; else
  // the first block (a segment start) the kept rows cover. Blocks between the
  // window's start and heldFrom are read from the chain on each scan and
  // folded, never kept, while the window holds more rows than maxRows.
  const empty = () => ({ cursor: null, covered: new Map(), segs: new Map(), heldFrom: null });
  function reset(reason) {
    if (state) for (const k of state.segs.keys()) deleted.add(k);
    state = empty();
    stats.resets++; stats.lastReason = reason;
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    state = empty();
    let meta;
    try { meta = await store.read("meta"); } catch { meta = { ok: false }; }
    if (!meta.ok || !meta.body) { if (!meta.ok) stats.lastReason = "meta unreadable"; return; }
    const m = meta.body;
    if ((m.v !== VERSION && m.v !== META_HELD) || (m.v === META_HELD && !Number.isFinite(m.heldFrom)) || String(m.token || "").toLowerCase() !== String(token).toLowerCase() || m.segmentBlocks !== segmentBlocks || !Number.isFinite(m.cursor)) { reset("meta from another configuration"); return; }
    const segs = new Map();
    for (const [key, want] of Object.entries(m.segs || {})) {
      let r;
      try { r = await store.read(key); } catch { r = { ok: false }; }
      if (!r.ok || !r.body || storedDigestOf(r.body) !== want.digest) { reset(`segment ${key} does not match the meta`); for (const k of Object.keys(m.segs || {})) deleted.add(k); return; }
      const s = parseSeg(r.body);
      if (!s || segRows(s) !== want.rows || s.b.some((b) => b > m.cursor || segStartOf(b) !== s.start)) { reset(`segment ${key} is malformed`); for (const k of Object.keys(m.segs || {})) deleted.add(k); return; }
      s.digest = want.digest;
      segs.set(s.start, s);
    }
    const heldFrom = m.v === META_HELD ? m.heldFrom : null;
    if (heldFrom != null && [...segs.keys()].some((k) => k < heldFrom)) { reset("a segment below the held range"); for (const k of Object.keys(m.segs || {})) deleted.add(k); return; }
    state = { cursor: m.cursor, covered: new Map(Object.entries(m.covered || {}).map(([w, b]) => [I(w), Number(b)])), segs, heldFrom };
  }

  async function persist() {
    if (!state) return true;
    let okAll = true;
    const metaSegs = {};
    for (const [k, s] of state.segs) {
      // A clean segment is named by the digest it was loaded or saved with:
      // only a dirty one is serialized (and hashed) again.
      if (!s.dirty && s.digest) { metaSegs[k] = { rows: segRows(s), digest: s.digest }; continue; }
      const rev = s.rev, rows = segRows(s);
      const body = serializeSeg(s);
      const digest = digestOf(body);
      if (s.dirty) {
        const saved = await store.save(String(k), body).catch(() => false);
        if (!saved) okAll = false;
        // Clean only if nothing changed the segment while the save was in flight.
        else if (s.rev === rev) { s.dirty = false; s.digest = digest; }
      } else if (s.rev === rev) s.digest = digest;
      metaSegs[k] = { rows, digest };
    }
    for (const k of deleted) { if (!state.segs.has(Number(k))) await store.del(String(k)).catch(() => false); }
    deleted.clear();
    // The meta goes last, and only when every segment it names landed.
    if (!okAll) { stats.persistFailures++; return false; }
    const meta = state.heldFrom == null
      ? { v: VERSION, token: String(token).toLowerCase(), segmentBlocks, cursor: state.cursor, covered: Object.fromEntries(state.covered), segs: metaSegs }
      : { v: META_HELD, token: String(token).toLowerCase(), segmentBlocks, cursor: state.cursor, covered: Object.fromEntries(state.covered), segs: metaSegs, heldFrom: state.heldFrom };
    const ok = await store.save("meta", meta).catch(() => false);
    if (!ok) stats.persistFailures++;
    return ok;
  }

  function addRow(t) {
    const k = segStartOf(t.block);
    let s = state.segs.get(k);
    if (!s) { s = newSeg(k); state.segs.set(k, s); deleted.delete(k); }
    s.w.push(I(t.wallet)); s.p.push(I(t.payer)); s.m.push(t.micro); s.b.push(t.block); s.li.push(t.logIndex); touch(s);
  }
  function dropWallets(set) {
    for (const s of state.segs.values()) {
      if (!s.w.some((w) => set.has(w))) continue;
      const keep = (_, i) => !set.has(s.w[i]);
      s.p = s.p.filter(keep); s.m = s.m.filter(keep); s.b = s.b.filter(keep); s.li = s.li.filter(keep); s.w = s.w.filter((w) => !set.has(w));
      touch(s);
    }
  }
  const dropSeg = (k) => { state.segs.delete(k); deleted.add(k); };
  // Rows older than the window are not kept: a segment wholly older goes (the
  // one the window starts in stays whole until the window passes it, so a
  // scan never rewrites it only to drop a few rows).
  function prune(start) {
    for (const k of [...state.segs.keys()]) if (k + segmentBlocks - 1 < start) dropSeg(k);
    if (state.heldFrom != null && state.heldFrom <= start) state.heldFrom = null;
  }
  // Past maxRows the oldest segments go and heldFrom rises past them: the
  // cache keeps its newest rows, and a scan reads the rest of the window from
  // the chain. Never a reset: the next scan is still incremental.
  function trim() {
    if (state.heldFrom != null) for (const k of [...state.segs.keys()]) if (k < state.heldFrom) dropSeg(k);
    let n = totalRows();
    if (n <= maxRows) return;
    stats.overCap++; stats.trims++;
    for (const k of [...state.segs.keys()].sort((a, b) => a - b)) {
      if (n <= maxRows) break;
      n -= segRows(state.segs.get(k));
      dropSeg(k);
      state.heldFrom = Math.max(state.heldFrom ?? -Infinity, k + segmentBlocks);
    }
    stats.lastReason = `over ${maxRows} rows: kept the newest from block ${state.heldFrom}`;
  }
  const totalRows = () => { let n = 0; for (const s of state.segs.values()) n += segRows(s); return n; };

  /**
   * One scan of [start, latest] for `wallets`.
   *   readLogs(from, to, paddedWallets) -> decoded transfers [{ wallet, payer, micro, block, logIndex }]; throws on failure
   *   chunkBlocks, walletChunk, pad   the scan's own chunking
   * Returns { transfers (chain order, every wallet), calls, failedCalls, failedFromByWallet, mode }.
   * `transfers` is an iterable with a `length` (a TransferView): each kept
   * row becomes an object only as the fold reads it.
   */
  async function scan({ wallets, start, latest, chunkBlocks, walletChunk, pad, readLogs, onError = null }) {
    await load();
    stats.scans++;
    const ws = [...new Set(wallets.map((w) => I(String(w).toLowerCase())))];
    const wsSet = new Set(ws);
    if (state.cursor !== null && (state.cursor < start - 1 || state.cursor > latest)) reset(state.cursor > latest ? "cursor ahead of the head" : "cursor older than the window");
    const cold = state.cursor === null;
    const cursor = cold ? start - 1 : state.cursor;
    const fresh = cold ? ws : ws.filter((w) => !(state.covered.get(w) <= start));
    const freshSet = new Set(fresh);
    const failedFromByWallet = new Map();
    let calls = 0, failedCalls = 0;

    const readRange = async (from, to, list, kind) => {
      const out = []; let failed = false;
      const groups = [];
      for (let i = 0; i < list.length; i += walletChunk) groups.push(list.slice(i, i + walletChunk));
      const failedGroups = new Set();
      for (let a = from; a <= to; a += chunkBlocks) {
        const b = Math.min(a + chunkBlocks - 1, to);
        for (const [gi, g] of groups.entries()) {
          calls++; if (kind === "head") stats.headCalls++; else if (kind === "remainder") stats.remainderCalls++; else stats.backfillCalls++;
          try { pushAll(out, await readLogs(a, b, g.map(pad))); }
          catch (e) {
            failed = true; failedCalls++; stats.failedCalls++; failedGroups.add(gi);
            for (const w of g) failedFromByWallet.set(w, Math.min(failedFromByWallet.get(w) ?? Infinity, a));
            if (typeof onError === "function") onError(a, b, e);
          }
        }
      }
      return { out, failed, failedGroups, groups };
    };

    // 1. Wallets read for the first time: the window up to the cursor.
    const back = fresh.length && cursor >= start ? await readRange(start, cursor, fresh, "backfill") : { out: [], failed: false, failedGroups: new Set(), groups: [] };
    // 1b. The rest of the wallets: the blocks of the window the cache does not
    //     hold (below heldFrom), when it holds only its newest rows.
    const heldFrom = cold ? null : state.heldFrom;
    const remHi = heldFrom == null ? -Infinity : Math.min(heldFrom - 1, cursor);
    const kept = ws.filter((w) => !freshSet.has(w));
    const callsBeforeRem = calls;
    const rem = !cold && remHi >= start && kept.length ? await readRange(start, remHi, kept, "remainder") : { out: [], failed: false };
    const remCalls = calls - callsBeforeRem;
    // 2. Every wallet: the blocks after the cursor.
    const head = cursor < latest ? await readRange(cursor + 1, latest, ws, "head") : { out: [], failed: false };

    // The fold: kept rows (covered wallets, inside the window), the new
    // wallets' rows and the head, in chain order. Kept rows are selected by
    // index, not copied into objects (see TransferView).
    const foldable = new Set();
    for (const w of ws) if (!freshSet.has(w) && state.covered.get(w) <= start) foldable.add(w);
    const parts = new Map();
    for (const s of state.segs.values()) {
      if (s.start + segmentBlocks - 1 < start) continue;
      const n = s.w.length, sel = new Uint32Array(n);
      let c = 0;
      for (let i = 0; i < n; i++) {
        if (s.b[i] < start || s.b[i] > cursor || !foldable.has(s.w[i])) continue;
        sel[c++] = i;
      }
      parts.set(s.start, { start: s.start, w: s.w, p: s.p, m: s.m, b: s.b, li: s.li, base: n, sel: sel.subarray(0, c), extra: [] });
    }
    const extraPart = (t) => {
      const k = segStartOf(t.block);
      let part = parts.get(k);
      if (!part) { part = { start: k, w: null, p: null, m: null, b: null, li: null, base: 0, sel: new Uint32Array(0), extra: [] }; parts.set(k, part); }
      part.extra.push(t);
    };
    for (const t of back.out) if (t.block >= start && t.block <= cursor) extraPart(t);
    for (const t of rem.out) if (t.block >= start && t.block <= remHi && foldable.has(t.wallet)) extraPart(t);
    for (const t of head.out) if (t.block > cursor && t.block <= latest) extraPart(t);
    const rows = new TransferView([...parts.values()].sort((x, y) => x.start - y.start).map(orderPart));

    // Keep what this scan read in full.
    if (cold) {
      if (!head.failed) {
        const settled = Math.max(start - 1, latest - marginBlocks());
        for (const t of head.out) if (t.block <= settled) addRow(t);
        for (const w of ws) state.covered.set(w, start);
        state.cursor = settled;
      }
    } else {
      // New wallets whose every read landed: drop any older rows, keep these.
      const done = new Set();
      for (const [gi, g] of back.groups.entries()) if (!back.failedGroups.has(gi)) for (const w of g) done.add(w);
      if (cursor < start) for (const w of fresh) done.add(w); // nothing to backfill
      if (done.size) {
        dropWallets(done);
        for (const t of back.out) if (done.has(t.wallet) && t.block >= start && t.block <= cursor) addRow(t);
        for (const w of done) state.covered.set(w, start);
      }
      if (!head.failed) {
        const settled = Math.max(cursor, latest - marginBlocks());
        for (const t of head.out) {
          if (t.block <= cursor || t.block > settled) continue;
          // A wallet not covered yet keeps no head rows: its backfill comes
          // again next scan and covers up to the new cursor.
          if (!(state.covered.get(t.wallet) <= start)) continue;
          addRow(t);
        }
        // Wallets still uncovered (their backfill failed) are re-read next scan.
        state.cursor = settled;
      }
    }
    // The remainder read in full is kept too when the cache has room for it.
    if (!cold && rem.out.length + totalRows() <= maxRows && !rem.failed && remHi >= start && remHi === heldFrom - 1) {
      for (const t of rem.out) if (t.block >= start && t.block <= remHi && state.covered.get(t.wallet) <= start) addRow(t);
      state.heldFrom = null;
    }
    // Wallets no longer listed stop being covered (their rows age out).
    for (const w of [...state.covered.keys()]) if (!wsSet.has(w)) state.covered.delete(w);
    prune(start);
    trim();
    const n = totalRows();
    stats.lastRows = n; stats.lastCursor = state.cursor;
    if (cold) stats.fullScans++; else stats.incrementalScans++;
    return {
      transfers: rows, calls, failedCalls, failedFromByWallet,
      mode: cold ? "full" : "incremental", newWallets: cold ? 0 : fresh.length,
      remainderCalls: remCalls, heldFrom: state.heldFrom,
    };
  }

  return {
    scan, load, persist,
    stats: () => ({ ...stats, cursor: state?.cursor ?? null, heldFrom: state?.heldFrom ?? null, rows: state ? totalRows() : 0, segments: state ? state.segs.size : 0, coveredWallets: state ? state.covered.size : 0 }),
    /** Tests: drop the in-memory copy so the next scan loads from the store. */
    _forget() { state = null; loaded = false; deleted.clear(); },
  };
}

/** A transfer decoded from one eth_getLogs entry (topics[2] = recipient). */
export function decodeTransferLog(l) {
  const t1 = l?.topics?.[1];
  return {
    wallet: ("0x" + l.topics[2].slice(-40)).toLowerCase(),
    payer: t1 && t1.length >= 40 ? ("0x" + t1.slice(-40)).toLowerCase() : null,
    micro: Number(BigInt(l.data)),
    block: parseInt(l.blockNumber, 16),
    logIndex: parseInt(l.logIndex, 16),
  };
}
export const transferForFold = (t) => ({ wallet: t.wallet, payer: t.payer, usd: t.micro / 1e6, pos: posOf(t.block, t.logIndex) });

// Operator heap read (/__operator/heap.json `stores`).
registerMemoryStore("leaderboard-log-cache.intern", () => intern, { note: "interned log fields" });
