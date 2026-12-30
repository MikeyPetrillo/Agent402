// The tool directory's rows in the state database, in place of an in-memory
// copy on every container.
//
// Without it, each container flattens every crawled seller's tool rows into a
// directory array (one object per row, about 200,000 of them) and keeps a
// lowercased search text beside each one, so /marketplace/tools and
// /api/index/tools can filter and page in memory. That copy is rebuilt every
// few minutes while the crawl replaces entries, and every container holds its
// own. INDEX_LISTINGS_STORE=pg keeps the rows in one table instead: each
// container writes only the origins that changed (compared by a content hash,
// so the second container's identical write is a no-op), and a directory page
// is a filtered, ordered, paged query.
//
// The answer is the in-memory directory's, row for row:
//   - a row is the same projection (x402-index.js flatRowOf), computed at read
//     time from the stored crawled tool, so per-request fields stay current;
//   - the order is the same interleave: described rows first, then a round
//     robin over sellers in collated name order, each seller's rows in
//     collated route order. Stored as (described, rank within the seller's
//     pass, the seller's place in the collated order), so a page is an ordered
//     scan instead of a sort of the whole directory;
//   - the filters (source, category, network, search terms) are the same
//     tests, as SQL: substring search over the same lowercased text, served by
//     a trigram index where the database has pg_trgm.
// Off (the default), nothing here runs and the directory is built in memory
// exactly as before.

import { createHash } from "node:crypto";
import { isConnectionError, stateDbEnabled, stateDbSchema, stateQuery, withSchemaLock, withStateTx } from "./state-db.js";
import { LISTING_SERVE_VERSION } from "./listing-serve-version.js";
import { directoryPriceOf, directoryPriceFilter, directorySort } from "./tool-directory-price.js";

/** On only when asked for and a state database is configured. */
export function listingsStoreEnabled(env = process.env) {
  return String(env.INDEX_LISTINGS_STORE || "").trim().toLowerCase() === "pg" && stateDbEnabled(env);
}

const OURS_ORIGIN = "agent402:ours";
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);
const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
// Directory counts per filter, kept briefly: every page of one search reads
// the same counts, and the in-memory directory is itself up to minutes stale.
const COUNTS_TTL_MS = 30_000;
const COUNTS_MAX = 200;
// The category rollup, kept like the counts (cleared by every write).
const CATEGORIES_TTL_MS = 30_000;
// Last good pages, served when the database cannot answer a read.
const PAGES_KEPT = 64;
const PAGE_STALE_MAX_MS = 15 * 60_000;
// One advisory lock key for the seller order (any 64-bit constant).
const SELLER_ORDER_LOCK = 4_022_310_847_115;
// The room a placed seller is given, and the least room each seller is left
// when the ones around a full gap are spaced again.
const SELLER_SPACING = 2 ** 20;
const SELLER_SPACING_MIN = 2 ** 8;
/** Directory rows one statement moves at most when sellers are spaced again. */
export const MOVE_ROWS = 2000;
// One comparison of marked origins with their stored hashes: this many origins,
// or this many of their rows, whichever comes first.
const COMPARE_ORIGINS = 200;
const COMPARE_ROWS = 2000;
// A refused seller waits before its next try, longer after each refusal: 1, 2,
// 4, 8, then 10 minutes. A try holds the order lock every container's writes
// need, so after a slow one no refused seller is tried for LOCK_SHARE times as
// long, and a seller's first try may hold the lock for FIRST_TRY_MS a
// statement: one that needs longer gets the database's whole limit later.
const REFUSED_WAIT_MIN_MS = 60_000;
const REFUSED_WAIT_MAX_MS = 10 * 60_000;
const SLOW_TRY_MS = 1_000;
const LOCK_SHARE = 5;
const FIRST_TRY_MS = 3_000;
// Waits for a peer's lock that ran out, in a row, after which a flush ends.
const LOCK_WAITS_MAX = 3;
// Failed writes in a row after which a flush asks the database for a write of
// its own, and what one flush spends on failed writes when it answers.
const ASK_AFTER_FAILURES = 3;
export const FLUSH_FAILURES_MAX = 50;
const FLUSH_FAILURES_MS = 60_000;
// When saving is stuck (savingStatus). A restart's first pass took 22 to 24
// minutes while it wrote every seller again: each hash was of the rows' text in
// the key order its process held, and a restart loads the index reordered
// (listedHash). Compared alike, an unchanged index is a pass of seconds.
export const SAVING_FIRST_PASS_MAX_MS = 45 * 60_000;
export const SAVING_IDLE_MAX_MS = 30 * 60_000;
export const SAVING_FAILING_ORIGINS_MAX = 25;
// A warm load takes up to 45 minutes and a first pass took 22: a deploy cut
// short by the next one is over two hours of starting, never three.
export const SAVING_WARM_LOAD_MAX_MS = 90 * 60_000;
export const SAVING_STARTING_MAX_MS = 180 * 60_000;
/** A text as the parameter cleaning stores it (src/state-db.js): NUL dropped, a lone surrogate read as U+FFFD. */
const wf = (v) => { const t = String(v ?? ""); return (t.indexOf("\u0000") === -1 ? t : t.replaceAll("\u0000", "")).toWellFormed(); };
/** JSON.stringify with every object's keys in one order, whatever order the
 *  object holds them in. Arrays keep theirs. */
const sortedKeys = (_k, v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const keys = Object.keys(v);
  let inOrder = true;
  for (let i = 1; i < keys.length && inOrder; i++) inOrder = keys[i - 1] <= keys[i];
  if (inOrder) return v;
  // No prototype: a key named __proto__ stays a key.
  const out = Object.create(null);
  for (const k of keys.sort()) out[k] = v[k];
  return out;
};
export const canonicalJson = (v) => JSON.stringify(v, sortedKeys);
/** What a hash of the key-ordered text starts with. */
const HASH_MARK = "k1:";
/** A read the database could not answer: the route's error handler answers 503. */
/** The serve version (src/listing-serve-version.js) whose rows first carried price_usd. */
const PRICE_COLUMN_VERSION = 41;
const unavailable = (e) => Object.assign(new Error(`tool directory temporarily unavailable (${String(e?.message || e).slice(0, 80)})`), { statusCode: 503 });

/**
 * @param {object} o
 * @param {(origin: string) => null | { sellerKey: string, sellerName: string, rows: Array<{ method: string, route: string, t: object, flat: object }> }} o.rowsForOrigin
 *   the origin's directory rows now (null when it is not listed or not cached)
 * @param {(origin: string, t: object, sellerName: string) => object} o.projectRow  flatRowOf
 * @param {(a: string, b: string) => number} o.collate  the in-memory directory's collator
 * @param {(q: string) => string[]} o.terms  the in-memory directory's query terms
 * @param {(row: object) => string} o.hayOf  the in-memory directory's search text
 */
/** Consecutive failed writes after which an origin no longer holds the directory at warm-start. */
export const BACKFILL_GIVE_UP_AFTER = 3;
/** Origins an older build's serve rules wrote, rewritten per flush once the backfill has landed. */
export const REVERSION_BATCH = 100;
/** Did a flush go well enough that the next one need not wait? One that reached
 *  its end did, whatever sellers it was refused: those wait on their own. */
export const flushWentWell = (r) => !r?.brokeOff;
/** Is a failed write the database's or a peer's doing, not the seller's? A wait
 *  for a lock that ran out, a connection lost, a deadlock, a full or closing
 *  server. A statement that ran out of time is the seller's (57014). */
const notItsDoing = (e) => e?.lockWait === true || /^(08|40|53|55P03|57P)/.test(String(e?.code || "")) || (isConnectionError(e) && e?.code !== "57014");
export function createListingsStore({ rowsForOrigin, projectRow, collate, terms, hayOf, log = console.warn, sliceMs = 8, clock = Date.now, serveVersion = LISTING_SERVE_VERSION } = {}) {
  const S = () => stateDbSchema();
  let ready = null;
  let trigram = false;
  const dirty = new Set();
  // Every origin whose write has not landed, with when it was marked: those in
  // `dirty` and those the running flush has taken.
  const waiting = new Map();
  // Origins the first full flush (the backfill) must write before the
  // directory reads as whole: marked with { backfill: true }, cleared by
  // their first write that lands (a skip on an equal hash counts).
  const backfillLeft = new Set();
  // Consecutive failed writes per origin. An origin whose write fails
  // BACKFILL_GIVE_UP_AFTER times in a row no longer holds the directory at
  // warm-start (it stays marked and is retried with every flush): counted in
  // status().backfillGivenUp and logged once. Its first failure is logged,
  // then nothing until it is written or given up. A flush takes these origins
  // last, each once its wait is over: origin -> { n, at, due }.
  const writeFailures = new Map();
  let refusedAfter = 0; // no refused origin is tried before this
  const mayTry = (origin) => { const f = writeFailures.get(origin); return !f || clock() >= Math.max(f.due, refusedAfter); };
  let lastLandedAt = null, flushFailingSince = null, lastFailure = null;
  let flushing = null;
  let sellerKeys = null; // the seller keys the table held when last read (a hint: the table decides)
  const counts = new Map(); // filter key -> { at, matched, described }
  let totalsMemo = null; // { at, total, ours }
  let oursRef = null, oursHash = null;
  const categoriesMemo = new Map(); // self -> { at, value }
  const lastPages = new Map(); // page key -> { at, value }
  // The rewrite of origins an older build's serve rules wrote: after the
  // backfill has landed, each flush rewrites at most REVERSION_BATCH of them,
  // in origin order from a cursor, until one pass finds none left. Until then
  // such an origin is served from its stored body, projected by this build's
  // rules at read time (projectRow), and only its filter columns (category,
  // networks, the search text) are the older build's.
  const reversion = { cursor: "", done: false, rewritten: 0 };
  // The price column is empty on every row a build older than
  // PRICE_COLUMN_VERSION wrote, and an empty price reads as "not published".
  // Until those rows are rewritten a price filter or price sort would answer
  // wrong, so it is left out and the answer says so (pricePending). Settled
  // once: by the rewrite's one pass, or at the first read when the table
  // already holds no such row (every boot after the first).
  let priceSettled = false;
  async function priceReady() {
    if (priceSettled || reversion.done) return (priceSettled = true);
    const r = await stateQuery(`SELECT 1 FROM ${S()}.index_listing_origins WHERE serve_version < $1 AND n_rows > 0 LIMIT 1`, [Math.min(serveVersion, PRICE_COLUMN_VERSION)]);
    return (priceSettled = r.rows.length === 0);
  }
  const stats = { sellersMoved: 0, sellersDropped: 0, versionDeferred: 0, writes: 0, skipped: 0, deletes: 0, rankUpdates: 0, adopted: 0, queries: 0, renumbers: 0, reconciled: 0, stalePages: 0, categoryQueries: 0, failedWrites: 0, deferredWrites: 0, backfillGivenUp: 0 };

  async function ensure() {
    if (ready) return ready;
    ready = (async () => {
      const s = S();
      // The extension is tried on its own statement: a failure inside the
      // schema transaction would abort every statement after it.
      try { await stateQuery("CREATE EXTENSION IF NOT EXISTS pg_trgm"); trigram = true; }
      catch { trigram = (await stateQuery("SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'").catch(() => ({ rows: [] }))).rows.length > 0; }
      await withSchemaLock(async (c) => {
        // Rows are narrow (what a filter, a count and the order read); each
        // row's body is in its own table, read only for the page's rows, so a
        // count over a broad search never reads the bodies.
        await c.query(`
          CREATE TABLE IF NOT EXISTS ${s}.index_listing_origins (origin TEXT PRIMARY KEY, seq BIGSERIAL, hash TEXT NOT NULL, seller_key TEXT,
            n_rows INTEGER NOT NULL DEFAULT 0, n_described INTEGER NOT NULL DEFAULT 0, n_ours INTEGER NOT NULL DEFAULT 0);
          ALTER TABLE ${s}.index_listing_origins ADD COLUMN IF NOT EXISTS written_at TIMESTAMPTZ NOT NULL DEFAULT now();
          ALTER TABLE ${s}.index_listing_origins ADD COLUMN IF NOT EXISTS serve_version INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE IF NOT EXISTS ${s}.index_listing_bodies (origin TEXT NOT NULL, pos INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (origin, pos));
          CREATE TABLE IF NOT EXISTS ${s}.index_listing_sellers (seller_key TEXT PRIMARY KEY, ord DOUBLE PRECISION NOT NULL);
          CREATE TABLE IF NOT EXISTS ${s}.index_listings (
            origin TEXT NOT NULL, method TEXT NOT NULL, route TEXT NOT NULL, pos INTEGER NOT NULL,
            ours BOOLEAN NOT NULL, seller_key TEXT NOT NULL, described BOOLEAN NOT NULL,
            category TEXT NOT NULL, category_served TEXT NOT NULL, networks TEXT NOT NULL, hay TEXT NOT NULL,
            rank INTEGER NOT NULL DEFAULT 0, seller_ord DOUBLE PRECISION NOT NULL DEFAULT 0,
            PRIMARY KEY (origin, pos));
          ALTER TABLE ${s}.index_listings ADD COLUMN IF NOT EXISTS price_usd DOUBLE PRECISION;
          DROP INDEX IF EXISTS ${s}.index_listings_order_idx;
          CREATE INDEX IF NOT EXISTS index_listings_page_idx ON ${s}.index_listings (described DESC, rank, seller_ord, origin, pos);
          CREATE INDEX IF NOT EXISTS index_listings_seller_idx ON ${s}.index_listings (seller_key);
          CREATE INDEX IF NOT EXISTS index_listings_category_idx ON ${s}.index_listings (category);`);
        if (trigram) {
          // Inside the schema lock like every other DDL; the extension lives in
          // the database, its operator class is schema-qualified by search path.
          try { await c.query(`CREATE INDEX IF NOT EXISTS index_listings_hay_trgm ON ${s}.index_listings USING gin (hay gin_trgm_ops)`); }
          catch (e) { trigram = false; log(`[listings] trigram index not created (${String(e?.message || e).slice(0, 80)}); search reads the table`); }
        }
      });
      sellerKeys = new Set((await loadSellers({ query: (q, p) => stateQuery(q, p) })).map((k) => k.key));
      if (!trigram) log("[listings] pg_trgm is not available: directory search scans the table");
    })().catch((e) => { ready = null; throw e; });
    return ready;
  }

  // ------------------------------------------------------------ seller order
  // The table is the order: every container reads a seller's ord from it, and
  // placing a new seller, moving one or dropping one happens under one
  // advisory lock with the order re-read first, so a container whose copy is
  // empty or stale never moves a seller over a peer's placement and two
  // sellers never share an ord. A write takes that lock before it changes any
  // row and holds it to its commit, so a peer that moves a seller waits for the
  // rows of a write in progress, and a move that dies part way leaves nothing.
  async function loadSellers(client) {
    // Read in ord order, which is already the collated one: the sort is one pass.
    const r = await client.query(`SELECT seller_key, ord FROM ${S()}.index_listing_sellers ORDER BY ord`);
    return r.rows.map((x) => ({ key: x.seller_key, ord: Number(x.ord) })).sort((a, b) => collate(a.key, b.key));
  }
  // A wait that runs out says a peer holds the lock, nothing about the caller's rows.
  const waited = (query) => query.catch((e) => { throw Object.assign(e, { lockWait: e?.code === "57014" || e?.lockWait === true }); });
  /** `holdMs`: the longest a later statement of this transaction may run, so may hold the lock. */
  const lockSellerOrder = (client, holdMs = 0) => waited(holdMs > 0
    ? client.query("SELECT pg_advisory_xact_lock($1), set_config('statement_timeout', $2::text, true)", [SELLER_ORDER_LOCK, String(holdMs)])
    : client.query("SELECT pg_advisory_xact_lock($1)", [SELLER_ORDER_LOCK]));

  /** `fresh` keys (none placed) placed into `order` (collated): { placed, moved },
   *  each [{ key, ord }]. A run of new keys is spread evenly over the gap
   *  between its two placed neighbors. When the gap has no room, the sellers
   *  around it are spaced again with the run, as few as leave each of them
   *  SELLER_SPACING_MIN: twice as many on each side until there is room, at the
   *  widest every seller. Nobody outside that window moves. */
  function placeSellers(order, fresh) {
    const add = [...fresh].sort(collate);
    const all = []; // { key, ord (null: new), was }
    for (let i = 0, j = 0; i < order.length || j < add.length;) {
      if (j >= add.length || (i < order.length && collate(order[i].key, add[j]) < 0)) { all.push({ key: order[i].key, ord: order[i].ord, was: order[i].ord }); i++; }
      else all.push({ key: add[j++], ord: null, was: null });
    }
    // Space everything between lo and hi (both exclusive) evenly, or answer
    // false: past the last seller there is always room.
    const space = (lo, hi, least) => {
      const n = hi - lo - 1, from = lo < 0 ? 0 : all[lo].ord;
      const to = hi < all.length ? all[hi].ord : from + (n + 1) * SELLER_SPACING;
      const at = (k) => from + (to - from) * (k / (n + 1));
      if (!((to - from) / (n + 1) >= least)) return false;
      for (let k = 1, last = from; k <= n; k++) { if (!(at(k) > last && at(k) < to)) return false; last = at(k); }
      for (let k = 1; k <= n; k++) all[lo + k].ord = at(k);
      return true;
    };
    for (let i = 0; i < all.length;) {
      if (all[i].ord !== null) { i++; continue; }
      let lo = i - 1, hi = i;
      while (hi < all.length && all[hi].ord === null) hi++;
      for (let wide = 1; !space(lo, hi, wide === 1 ? 0 : SELLER_SPACING_MIN); wide *= 2) {
        lo = Math.max(-1, lo - wide);
        hi = Math.min(all.length, hi + wide);
        while (hi < all.length && all[hi].ord === null) hi++;
      }
      i = hi;
    }
    const placed = [], moved = [];
    for (const x of all) if (x.was === null) placed.push({ key: x.key, ord: x.ord }); else if (x.ord !== x.was) moved.push({ key: x.key, ord: x.ord });
    return { placed, moved };
  }

  /** Write these sellers' ords and the ones their rows carry. A statement
   *  updates at most MOVE_ROWS rows, one seller's 5,000 in several, so none
   *  nears the database's statement limit. */
  async function writeSellerOrds(list, client) {
    const s = S();
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500), ordOf = new Map(chunk.map((k) => [k.key, k.ord]));
      const both = (keys) => [keys, keys.map((k) => ordOf.get(k))];
      await client.query(`INSERT INTO ${s}.index_listing_sellers (seller_key, ord) SELECT * FROM unnest($1::text[], $2::float8[])
        ON CONFLICT (seller_key) DO UPDATE SET ord = EXCLUDED.ord`, both([...ordOf.keys()]));
      const held = await client.query(`SELECT l.seller_key, count(*)::int AS n FROM ${s}.index_listings l JOIN unnest($1::text[], $2::float8[]) AS u(seller_key, ord)
        ON l.seller_key = u.seller_key WHERE l.seller_ord IS DISTINCT FROM u.ord GROUP BY 1`, both([...ordOf.keys()]));
      let keys = [], n = 0;
      const move = async () => {
        if (keys.length) await client.query(`UPDATE ${s}.index_listings l SET seller_ord = u.ord FROM unnest($1::text[], $2::float8[]) AS u(seller_key, ord)
          WHERE l.seller_key = u.seller_key AND l.seller_ord IS DISTINCT FROM u.ord`, both(keys));
        keys = []; n = 0;
      };
      for (const { seller_key: key, n: rows } of held.rows) {
        if (rows > MOVE_ROWS) {
          for (let left = rows; left > 0; left -= MOVE_ROWS) await client.query(`UPDATE ${s}.index_listings l SET seller_ord = $2
            FROM (SELECT origin, pos FROM ${s}.index_listings WHERE seller_key = $1 AND seller_ord IS DISTINCT FROM $2::float8 LIMIT ${MOVE_ROWS}) p
            WHERE l.origin = p.origin AND l.pos = p.pos`, [key, ordOf.get(key)]);
          continue;
        }
        if (n + rows > MOVE_ROWS) await move();
        keys.push(key); n += rows;
      }
      await move();
    }
  }
  /** Place the keys the table does not hold (the caller holds the lock): key -> ord. */
  async function placeNew(keys, client) {
    const order = await loadSellers(client);
    const known = new Set(order.map((k) => k.key));
    const fresh = keys.filter((k) => !known.has(k));
    if (!fresh.length) return new Map();
    const { placed, moved } = placeSellers(order, fresh);
    await writeSellerOrds(moved, client);
    await writeSellerOrds(placed, client);
    if (moved.length) { stats.renumbers++; stats.sellersMoved += moved.length; }
    for (const k of fresh) known.add(k);
    sellerKeys = known;
    return new Map(placed.map((k) => [k.key, k.ord]));
  }
  /** The ord for a seller key, placed when it has none. The caller holds the lock. */
  async function ordFor(key, client) {
    const have = await client.query(`SELECT ord FROM ${S()}.index_listing_sellers WHERE seller_key = $1`, [key]);
    return have.rows.length ? Number(have.rows[0].ord) : (await placeNew([key], client)).get(key);
  }
  /** Place the sellers of a batch in one pass, before any of its rows is
   *  written. A key already placed keeps its ord. */
  async function seedSellers(keys) {
    await ensure();
    const wanted = [...new Set(keys.filter(Boolean).map(wf))];
    if (!wanted.some((k) => !sellerKeys.has(k))) return 0;
    return withStateTx(async (c) => { await lockSellerOrder(c); return (await placeNew(wanted, c)).size; });
  }
  /** A seller with no rows left keeps no place in the order (the caller holds the lock). */
  async function dropIfEmpty(key, client) {
    const s = S();
    const r = await client.query(`DELETE FROM ${s}.index_listing_sellers k WHERE k.seller_key = $1 AND NOT EXISTS (SELECT 1 FROM ${s}.index_listings l WHERE l.seller_key = k.seller_key)`, [key]);
    if (r.rowCount) { stats.sellersDropped += r.rowCount; sellerKeys?.delete(key); }
  }
  /** Every seller in the order with no rows: the ones an earlier build left. */
  async function dropEmptySellers() {
    const s = S();
    const gone = await withStateTx(async (c) => {
      await lockSellerOrder(c);
      return (await c.query(`DELETE FROM ${s}.index_listing_sellers k WHERE NOT EXISTS (SELECT 1 FROM ${s}.index_listings l WHERE l.seller_key = k.seller_key) RETURNING k.seller_key`)).rows;
    });
    for (const { seller_key: key } of gone) sellerKeys?.delete(key);
    stats.sellersDropped += gone.length;
    return gone.length;
  }

  /** The rank of every row of one seller group ({ ours, seq, pos, described,
   *  route }), per described pass, in the in-memory directory's order: collated
   *  route, ties in insertion order (ours first, then origins in cache order,
   *  then each origin's tool order). [[row, rank]]. */
  function ranksOf(rows) {
    const ins = (a, b) => (a.ours !== b.ours ? (a.ours ? -1 : 1) : a.seq - b.seq || a.pos - b.pos);
    const out = [];
    for (const d of [true, false]) {
      const pass = rows.filter((x) => x.described === d).sort(ins).sort((a, b) => collate(String(a.route), String(b.route)));
      for (let i = 0; i < pass.length; i++) out.push([pass[i], i]);
    }
    return out;
  }
  /** Rank every row of one seller group (ranksOf). A statement compares at
   *  most MOVE_ROWS rows and writes the ones whose rank moved. */
  async function rerank(key, client) {
    const s = S();
    const r = await client.query(`SELECT l.origin, l.route, l.pos, l.ours, l.described, COALESCE(o.seq, 0) AS seq
      FROM ${s}.index_listings l LEFT JOIN ${s}.index_listing_origins o ON o.origin = l.origin WHERE l.seller_key = $1`, [key]);
    const ranked = ranksOf(r.rows.map((x) => ({ ...x, seq: Number(x.seq) })));
    if (!ranked.length) return;
    for (let at = 0; at < ranked.length; at += MOVE_ROWS) {
      const part = ranked.slice(at, at + MOVE_ROWS);
      await client.query(`UPDATE ${s}.index_listings l SET rank = u.rank FROM unnest($1::text[], $2::int[], $3::int[]) AS u(origin, pos, rank)
        WHERE l.origin = u.origin AND l.pos = u.pos AND l.rank IS DISTINCT FROM u.rank`, [part.map(([x]) => x.origin), part.map(([x]) => x.pos), part.map(([, rank]) => rank)]);
    }
    stats.rankUpdates++;
  }

  // ------------------------------------------------------------------ writes
  /** Write one origin's rows (or remove them) as one transaction; a write
   *  whose content hash matches the stored one is skipped. The columns beside
   *  each body (category, the search text) are the projection's, so each
   *  origin's row records the serve rules' version that wrote it
   *  (src/listing-serve-version.js): an unchanged origin an older version
   *  wrote is left for the rewrite after the backfill (`reversion`), unless
   *  this write is that rewrite. Resolves "written", "skipped" or "deferred". */
  // A clock that yields a turn once `sliceMs` of work has run since the last.
  const sliceClock = () => {
    let until = performance.now() + sliceMs;
    return async () => { if (performance.now() < until) return; await new Promise((r) => setImmediate(r)); until = performance.now() + sliceMs; };
  };
  /** A digest of [sellerKey, sellerName, rows.map(...)], the text hashed a row
   *  at a time with a yield when a slice is spent, never one call over a
   *  5,000-row seller. Each row is read with its objects' keys in one order
   *  (canonicalJson), so a seller's rows hash the same on the process that
   *  crawled them and on one that loaded them from the state database, whose
   *  JSONB columns hand every object back with its keys reordered. Marked
   *  HASH_MARK: a hash without it is an earlier build's, of the text in
   *  whatever key order that process held (see adoptEarlierHashes). */
  async function listedHash(listed, rows, tick = sliceClock()) {
    const h = createHash("sha256");
    h.update(`[${JSON.stringify(listed.sellerKey) ?? "null"},${JSON.stringify(listed.sellerName) ?? "null"},[`);
    for (let i = 0; i < rows.length; i++) {
      const x = rows[i];
      h.update((i ? "," : "") + canonicalJson([x.method, x.route, x.t, x.ours ? x.flat : null]));
      await tick();
    }
    h.update("]]");
    return HASH_MARK + h.digest("hex").slice(0, 32);
  }
  async function writeOrigin(origin, listedOrPromise, { reversion: rewrite = false, hash: read = null, holdMs = 0 } = {}) {
    const s = S();
    const listed = await listedOrPromise;
    const rows = listed?.rows || [];
    const tick = sliceClock();
    const hash = listed ? read || await listedHash(listed, rows, tick) : null;
    const sellerKey = wf(listed?.sellerKey);
    let outcome = "written";
    await withStateTx(async (c) => {
      const prev = await waited(c.query(`SELECT hash, seller_key, serve_version FROM ${s}.index_listing_origins WHERE origin = $1 FOR UPDATE`, [origin]));
      const was = prev.rows[0] || null;
      if (!listed) {
        if (!was) { stats.skipped++; outcome = "skipped"; return; }
        if (was.seller_key) await lockSellerOrder(c, holdMs);
        await c.query(`DELETE FROM ${s}.index_listings WHERE origin = $1`, [origin]);
        await c.query(`DELETE FROM ${s}.index_listing_bodies WHERE origin = $1`, [origin]);
        await c.query(`DELETE FROM ${s}.index_listing_origins WHERE origin = $1`, [origin]);
        stats.deletes++;
        if (was.seller_key) { await rerank(was.seller_key, c); await dropIfEmpty(was.seller_key, c); }
        return;
      }
      if (was && was.hash === hash) {
        if (Number(was.serve_version) >= serveVersion) { stats.skipped++; outcome = "skipped"; return; }
        if (!rewrite) { stats.versionDeferred++; outcome = "deferred"; return; }
      }
      if (rows.length || was?.seller_key) await lockSellerOrder(c, holdMs);
      const ord = rows.length ? await ordFor(sellerKey, c) : 0;
      const nDescribed = rows.filter((x) => x.flat.described).length, nOurs = rows.filter((x) => x.ours).length;
      let ranked = false;
      await c.query(`INSERT INTO ${s}.index_listing_origins (origin, hash, seller_key, n_rows, n_described, n_ours, serve_version) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (origin) DO UPDATE SET hash = EXCLUDED.hash, seller_key = EXCLUDED.seller_key, n_rows = EXCLUDED.n_rows, n_described = EXCLUDED.n_described, n_ours = EXCLUDED.n_ours, serve_version = EXCLUDED.serve_version, written_at = now()`,
        [origin, hash, rows.length ? sellerKey : null, rows.length, nDescribed, nOurs, serveVersion]);
      await c.query(`DELETE FROM ${s}.index_listings WHERE origin = $1`, [origin]);
      await c.query(`DELETE FROM ${s}.index_listing_bodies WHERE origin = $1`, [origin]);
      if (rows.length) {
        // The rows travel as two JSON texts, each built a row at a time with
        // a yield once a slice is spent: as text[] parameters the driver
        // escaped every element into array literals in one synchronous pass
        // (tens of milliseconds for a 5,000-row seller's bodies).
        // Each text is cleaned as the parameter cleaning cleaned a text[]
        // element (src/state-db.js: NUL dropped, a lone surrogate read as
        // U+FFFD), so the JSON carries no \u escape a json-to-text read
        // refuses. A body is JSON already: its escapes are text here. Both
        // parameters are sent as text and cast in SQL, so the parameter
        // cleaning reads them as text (its JSON escape pass would walk the
        // whole 16 MB of a large seller's bodies in one turn).
        // A seller whose only rows are these is ranked here and its rows are
        // written with their rank: ranked after the insert, every row was
        // written a second time, search text index and all.
        const alone = (await c.query(`SELECT 1 FROM ${s}.index_listings WHERE seller_key = $1 LIMIT 1`, [sellerKey])).rows.length === 0;
        const rankAt = alone ? new Map(ranksOf(rows.map((x, pos) => ({ ours: !!x.ours, seq: 0, pos, described: !!x.flat.described, route: wf(x.route) }))).map(([x, rank]) => [x.pos, rank])) : null;
        ranked = alone;
        await tick();
        const meta = [], bodies = [];
        for (let i = 0; i < rows.length; i++) {
          const x = rows[i];
          meta.push(JSON.stringify({
            m: wf(x.method), r: wf(x.route), o: !!x.ours, d: !!x.flat.described,
            c: wf(String(x.flat.category || "").toLowerCase()), cs: wf(String(x.flat.category || "other")),
            n: wf((x.flat.networks || []).map((n) => String(n).toLowerCase()).join("\n")), h: wf(hayOf(x.flat)),
            // The price as the page labels it (src/tool-directory-price.js): 0 free, null not published.
            p: directoryPriceOf(x.flat),
            rk: rankAt ? rankAt.get(i) : 0,
          }));
          bodies.push(JSON.stringify(JSON.stringify(x.ours ? { row: x.flat } : { t: x.t, sellerName: listed.sellerName })));
          await tick();
        }
        // MOVE_ROWS rows a statement, so a seller of 5,000 is several short
        // statements and none of them nears the statement limit.
        for (let at = 0; at < rows.length; at += MOVE_ROWS) {
          const metaText = `[${meta.slice(at, at + MOVE_ROWS).join(",")}]`;
          await tick();
          const bodiesText = `[${bodies.slice(at, at + MOVE_ROWS).join(",")}]`;
          await tick();
          await c.query(`INSERT INTO ${s}.index_listings (origin, method, route, pos, ours, seller_key, described, category, category_served, networks, hay, seller_ord, price_usd, rank)
            SELECT $1, u.m, u.r, (e.k - 1 + $5::int)::int, u.o, $2, u.d, u.c, u.cs, u.n, u.h, $3, u.p, u.rk
            FROM json_array_elements($4::text::json) WITH ORDINALITY AS e(v, k), json_to_record(e.v) AS u(m text, r text, o boolean, d boolean, c text, cs text, n text, h text, p float8, rk int)`,
            [origin, sellerKey, ord, metaText, at]);
          await c.query(`INSERT INTO ${s}.index_listing_bodies (origin, pos, body) SELECT $1, (e.k - 1 + $3::int)::int, e.b FROM json_array_elements_text($2::text::json) WITH ORDINALITY AS e(b, k)`,
            [origin, bodiesText, at]);
        }
      }
      stats.writes++;
      if (rows.length && !ranked) await rerank(sellerKey, c);
      // The seller this origin's rows were under before, when they are no longer.
      if (was?.seller_key && (!rows.length || was.seller_key !== sellerKey)) { await rerank(was.seller_key, c); await dropIfEmpty(was.seller_key, c); }
    });
    if (outcome === "written") { counts.clear(); totalsMemo = null; categoriesMemo.clear(); }
    return outcome;
  }

  /** One bounded batch of the rewrite of origins an older build's serve
   *  rules wrote (see `reversion`). An origin this process does not hold
   *  (rowsForOrigin answers null) is left as it is, never removed here. */
  async function reversionBatch() {
    if (reversion.done) return 0;
    const r = await stateQuery(`SELECT origin FROM ${S()}.index_listing_origins WHERE serve_version < $1 AND origin > $2 ORDER BY origin LIMIT $3`,
      [serveVersion, reversion.cursor, REVERSION_BATCH]);
    let rewritten = 0, brokeOff = false;
    const failing = failureWatch();
    let until = performance.now() + sliceMs;
    for (const { origin } of r.rows) {
      const listed = await rowsForOrigin(origin);
      if (listed) {
        try { if ((await writeOrigin(origin, listed, { reversion: true })) === "written") rewritten++; failing.landed(); }
        catch (e) {
          log(`[listings] serve rules rewrite for ${origin} failed: ${String(e?.message || e).slice(0, 120)}`);
          // The database away, or a peer holding the lock: the cursor stays,
          // the next flush resumes. An origin it refuses is passed over, still
          // served from its body.
          if (notItsDoing(e) || await failing.ends(e)) { brokeOff = true; break; }
        }
      }
      reversion.cursor = origin;
      if (performance.now() >= until) { await new Promise((res) => setImmediate(res)); until = performance.now() + sliceMs; }
    }
    reversion.rewritten += rewritten;
    if (r.rows.length < REVERSION_BATCH && !brokeOff) reversion.done = true;
    return rewritten;
  }

  /** Delete the stored rows of every origin the cache no longer holds (an
   *  origin removed while the store was off, or dropped by a path that never
   *  marked it). `present(origin)` answers whether the cache holds it now; our
   *  own rows are never removed here. Another container may hold an origin
   *  this one has not loaded yet, so an origin is removed only when its rows
   *  were written more than `graceMs` ago and `persisted(origins)` (the
   *  persisted index's ids among them, a Set) does not name it. Sliced: one
   *  origin per write. */
  async function reconcile(present, { persisted = null, graceMs = 0 } = {}) {
    await ensure();
    const r = await stateQuery(`SELECT origin, written_at < now() - make_interval(secs => $1) AS old FROM ${S()}.index_listing_origins`, [Math.max(0, Number(graceMs) || 0) / 1000]);
    const absent = r.rows.filter(({ origin, old }) => old && origin !== OURS_ORIGIN && !present(origin)).map(({ origin }) => origin);
    const held = absent.length && persisted ? await persisted(absent) : new Set();
    let removed = 0;
    let until = performance.now() + sliceMs;
    for (const origin of absent) {
      if (held.has(origin) || present(origin)) continue;
      await writeOrigin(origin, null);
      removed++;
      if (performance.now() >= until) { await new Promise((res) => setImmediate(res)); until = performance.now() + sliceMs; }
    }
    stats.reconciled += removed;
    // The order rows of sellers with no rows left. Not while this process still
    // has its first pass to write; a seller placed by a peer and not written yet
    // is placed again by its write.
    if (!backfillLeft.size) {
      try { await dropEmptySellers(); } catch (e) { log(`[listings] empty sellers not dropped: ${String(e?.message || e).slice(0, 120)}`); }
    }
    return removed;
  }

  /** Mark an origin changed (the cache set or delete hook). `backfill`: the
   *  directory is partial until this origin's write lands. */
  function markDirty(origin, { backfill = false } = {}) {
    dirty.add(origin);
    if (!waiting.has(origin)) waiting.set(origin, Date.now());
    if (backfill) backfillLeft.add(origin);
  }
  /** An origin's stored rows are its rows now (written, or found equal). */
  function noteLanded(origin) {
    lastLandedAt = Date.now();
    flushFailingSince = null;
    backfillLeft.delete(origin);
    writeFailures.delete(origin);
    if (dirty.has(origin)) waiting.set(origin, Date.now()); else waiting.delete(origin); // marked again meanwhile
  }
  const noteFailure = (e) => { lastFailure = { at: Date.now(), message: String(e?.message || e).slice(0, 200) }; };
  /** `ms`: how long the try took. */
  function noteWriteFailed(origin, e, ms = 0) {
    dirty.add(origin);
    noteFailure(e);
    if (notItsDoing(e)) { stats.deferredWrites++; return; }
    stats.failedWrites++;
    if (ms >= SLOW_TRY_MS) refusedAfter = clock() + LOCK_SHARE * ms;
    const n = (writeFailures.get(origin)?.n || 0) + 1;
    writeFailures.set(origin, { n, at: clock(), due: clock() + Math.min(REFUSED_WAIT_MAX_MS, REFUSED_WAIT_MIN_MS * 2 ** (n - 1)) });
    if (n === 1) log(`[listings] write for ${origin} failed: ${String(e?.message || e).slice(0, 120)}`);
    if (n === BACKFILL_GIVE_UP_AFTER && backfillLeft.delete(origin)) {
      stats.backfillGivenUp++;
      log(`[listings] write for ${origin} failed ${n} times in a row; the directory no longer waits for it (still retried)`);
    }
  }

  /** Does the database take a write now? A row and its removal, in one
   *  transaction that leaves nothing. Not the order lock: a peer that holds it
   *  is no sign of a database that is away. */
  async function takesWrites() {
    try {
      await withStateTx(async (c) => {
        await c.query(`INSERT INTO ${S()}.index_listing_sellers (seller_key, ord) VALUES ($1, 0) ON CONFLICT (seller_key) DO NOTHING`, ["\u0001 write check"]);
        await c.query(`DELETE FROM ${S()}.index_listing_sellers WHERE seller_key = $1`, ["\u0001 write check"]);
      });
      return true;
    } catch { return false; }
  }
  /** Tells an origin the database refuses from a database that is away. ends()
   *  answers true when the pass must stop: after ASK_AFTER_FAILURES failures in a
   *  row, or one that says the connection is gone, the database is asked for a
   *  write; when it takes one the pass goes on, up to FLUSH_FAILURES_MAX failed
   *  writes or FLUSH_FAILURES_MS spent on them. LOCK_WAITS_MAX waits for a peer's
   *  lock in a row end it too. */
  function failureWatch() {
    let inARow = 0, failed = 0, spent = 0, lockWaits = 0, since = performance.now();
    return {
      landed() { inARow = 0; lockWaits = 0; since = performance.now(); },
      async ends(e) {
        if (e?.lockWait) { since = performance.now(); return ++lockWaits >= LOCK_WAITS_MAX; }
        lockWaits = 0;
        spent += performance.now() - since;
        if (++failed >= FLUSH_FAILURES_MAX || spent >= FLUSH_FAILURES_MS) return true;
        if (++inARow >= ASK_AFTER_FAILURES || isConnectionError(e)) {
          if (!(await takesWrites())) return true;
          inARow = 0;
        }
        since = performance.now();
        return false;
      },
    };
  }

  /** Of `differ` (origins whose hash is not the stored one), those whose stored
   *  hash is an earlier build's (no HASH_MARK) over the rows they have now: the
   *  stored rows are read back, COMPARE_ROWS of them a statement (one larger
   *  seller alone), hashed as listedHash hashes them, and an equal one has its
   *  stored hash replaced in place, only while it is still the one compared.
   *  Without this the first pass of the first build that hashes key-ordered
   *  text would write every seller again. Resolves the origins whose hash was
   *  replaced; any other is the write's to compare and write. */
  async function adoptEarlierHashes(differ, stored, tick) {
    const s = S();
    const earlier = differ.filter(({ origin, listed, hash }) => {
      const was = stored.get(origin);
      return listed && hash && was && typeof was.hash === "string" && !was.hash.startsWith(HASH_MARK) && Number(was.n_rows) === listed.rows.length;
    });
    const same = [];
    for (let i = 0; i < earlier.length;) {
      const group = [];
      for (let n = 0; i < earlier.length && (!group.length || n + earlier[i].listed.rows.length <= COMPARE_ROWS); i++) { n += earlier[i].listed.rows.length; group.push(earlier[i]); }
      // No rows then and none now: nothing is stored that could differ.
      for (const a of group) if (!a.listed.rows.length) same.push(a);
      const withRows = group.filter((a) => a.listed.rows.length);
      if (!withRows.length) continue;
      const r = await stateQuery(`SELECT l.origin, l.method, l.route, l.ours, l.seller_key, b.body FROM ${s}.index_listings l
        JOIN ${s}.index_listing_bodies b ON b.origin = l.origin AND b.pos = l.pos WHERE l.origin = ANY($1::text[]) ORDER BY l.origin, l.pos`, [withRows.map((a) => a.origin)]);
      const held = new Map();
      for (const x of r.rows) { const list = held.get(x.origin); if (list) list.push(x); else held.set(x.origin, [x]); }
      for (const a of withRows) {
        const rows = held.get(a.origin);
        if (!rows || rows.length !== a.listed.rows.length) continue;
        try {
          const kept = { sellerKey: rows[0].seller_key, sellerName: undefined, rows: [] };
          for (const x of rows) {
            const b = JSON.parse(x.body);
            if (!kept.rows.length) kept.sellerName = x.ours ? x.seller_key : b.sellerName;
            kept.rows.push({ method: x.method, route: x.route, t: x.ours ? null : b.t, ours: x.ours, flat: x.ours ? b.row : null });
            await tick();
          }
          if ((await listedHash(kept, kept.rows, tick)) === a.hash) same.push(a);
        } catch { /* a body that cannot be read is written again */ }
      }
    }
    if (!same.length) return new Set();
    const r = await stateQuery(`UPDATE ${s}.index_listing_origins o SET hash = u.h FROM unnest($1::text[], $2::text[], $3::text[]) AS u(origin, h, was)
      WHERE o.origin = u.origin AND o.hash = u.was RETURNING o.origin`, [same.map((a) => a.origin), same.map((a) => a.hash), same.map((a) => stored.get(a.origin).hash)]);
    stats.adopted += r.rows.length;
    return new Set(r.rows.map((x) => x.origin));
  }

  /** Write every marked origin, one at a time, yielding between them: first the
   *  ones that have not failed, then the refused ones whose wait is over, the
   *  longest untried first. The marked origins are compared with their stored hashes many at a
   *  time, and only one that differs opens a transaction, which compares it
   *  again under its row's lock (a peer may have written it). Each origin's
   *  rows are built before the hashes are read, as when each was read alone: a
   *  crawl that changes it later marks it again.
   *  Resolves { written, failed, brokeOff } (failed: writes that did not land;
   *  brokeOff: the pass ended early, the rest waits for the next one). */
  async function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      await ensure();
      const batch = [...dirty].filter((o) => !writeFailures.has(o))
        .concat([...dirty].filter((o) => writeFailures.has(o) && mayTry(o)).sort((a, b) => writeFailures.get(a).at - writeFailures.get(b).at));
      for (const o of batch) dirty.delete(o);
      for (const o of batch) if (!waiting.has(o)) waiting.set(o, Date.now());
      const tick = sliceClock();
      const failing = failureWatch();
      let written = 0, failed = 0, brokeOff = false, next = 0;
      const landed = (origin) => { written++; failing.landed(); noteLanded(origin); };
      const missed = async (origin, e, ms) => { failed++; noteWriteFailed(origin, e, ms); if (await failing.ends(e)) brokeOff = true; };
      try {
        while (next < batch.length && !brokeOff) {
          // One comparison: the rows and hash of each origin, then the stored
          // hashes in one read.
          const asked = [];
          for (let rows = 0; next < batch.length && asked.length < COMPARE_ORIGINS && rows < COMPARE_ROWS && !brokeOff;) {
            const origin = batch[next++];
            try {
              const listed = await rowsForOrigin(origin);
              asked.push({ origin, listed, hash: listed ? await listedHash(listed, listed.rows, tick) : null });
              rows += listed?.rows.length || 0;
            } catch (e) { await missed(origin, e); }
            await tick();
          }
          if (brokeOff) for (const { origin } of asked) dirty.add(origin);
          if (brokeOff || !asked.length) continue;
          let differ = asked, stored = null;
          try {
            const r = await stateQuery(`SELECT origin, hash, serve_version, n_rows FROM ${S()}.index_listing_origins WHERE origin = ANY($1::text[])`, [asked.map((a) => a.origin)]);
            stored = new Map(r.rows.map((x) => [x.origin, x]));
            differ = asked.filter(({ origin, hash }) => {
              const was = stored.get(origin);
              if ((was?.hash ?? null) !== hash) return true;
              // The same rows, or none on either side. An older build's serve rules are the rewrite's to update.
              if (was && Number(was.serve_version) < serveVersion) stats.versionDeferred++; else stats.skipped++;
              landed(origin);
              return false;
            });
            // An earlier build's hash over the same rows is replaced, not the rows.
            try {
              const same = await adoptEarlierHashes(differ, stored, tick);
              differ = differ.filter(({ origin }) => {
                if (!same.has(origin)) return true;
                if (Number(stored.get(origin).serve_version) < serveVersion) stats.versionDeferred++; else stats.skipped++;
                landed(origin);
                return false;
              });
            } catch (e) { log(`[listings] earlier hashes not compared, their sellers are written: ${String(e?.message || e).slice(0, 120)}`); }
            // The sellers of the ones to write are placed first, in one pass.
            await seedSellers(differ.map(({ listed }) => (listed?.rows.length ? listed.sellerKey : null)));
          } catch (e) {
            // Neither step is needed: each write below compares its own hash
            // and places its own seller, when the database takes writes at all.
            noteFailure(e);
            log(`[listings] ${stored === null ? "stored hashes not read" : "seller order failed"}: ${String(e?.message || e).slice(0, 120)}`);
            if (!(await takesWrites())) { failed++; brokeOff = true; }
          }
          for (const [i, { origin, listed, hash }] of differ.entries()) {
            if (!brokeOff) {
              // A slow try earlier in this flush puts the other refused ones off.
              if (!mayTry(origin)) { dirty.add(origin); continue; }
              const t0 = performance.now();
              try { await writeOrigin(origin, listed, { hash, holdMs: writeFailures.has(origin) ? 0 : FIRST_TRY_MS }); landed(origin); }
              catch (e) { await missed(origin, e, performance.now() - t0); }
              await tick();
              if (!brokeOff) continue;
              for (const a of differ.slice(i + 1)) dirty.add(a.origin);
              break;
            }
            dirty.add(origin);
          }
        }
      } finally { for (const o of batch.slice(next)) dirty.add(o); }
      if (brokeOff && !written) flushFailingSince ??= Date.now(); else flushFailingSince = null;
      // The backfill has landed (the directory reads whole) and the database
      // answers: one bounded batch of the serve rules rewrite.
      let rewritten = 0;
      if (!backfillLeft.size && !brokeOff) {
        try { rewritten = await reversionBatch(); }
        catch (e) { failed++; brokeOff = true; noteFailure(e); log(`[listings] serve rules rewrite failed: ${String(e?.message || e).slice(0, 120)}`); }
      }
      return { written, failed, rewritten, brokeOff };
    })().catch((e) => { noteFailure(e); flushFailingSince ??= Date.now(); throw e; }).finally(() => { flushing = null; });
    return flushing;
  }

  /** Is saving stuck? `warmAt`: when the warm load landed (null: not yet).
   *  Stuck: the first pass has not landed SAVING_FIRST_PASS_MAX_MS after it; an
   *  origin that is not failing has waited SAVING_IDLE_MAX_MS and nothing at all
   *  landed for as long; no flush landed anything for as long; or
   *  SAVING_FAILING_ORIGINS_MAX origins are refused again and again. Starting:
   *  the first pass is still running; that too is stuck once this process has
   *  waited SAVING_WARM_LOAD_MAX_MS for its warm load (from `bootAt`), or
   *  starting has gone on for SAVING_STARTING_MAX_MS over restarts with no pass
   *  completed (from `startingSince`, src/directory-pass-clock.js). */
  function savingStatus({ warmAt = null, now = Date.now(), bootAt = null, startingSince = null } = {}) {
    const refused = [...writeFailures.values()].filter((f) => f.n >= BACKFILL_GIVE_UP_AFTER).length;
    let oldest = null;
    for (const [origin, at] of waiting) if (!((writeFailures.get(origin)?.n || 0) >= BACKFILL_GIVE_UP_AFTER) && (oldest === null || at < oldest)) oldest = at;
    const reasons = [], starting = warmAt === null || backfillLeft.size > 0;
    if (warmAt === null && bootAt !== null && now - bootAt >= SAVING_WARM_LOAD_MAX_MS) reasons.push("warm-load-not-landed");
    if (starting && startingSince !== null && now - startingSince >= SAVING_STARTING_MAX_MS) reasons.push("starting-over-restarts");
    if (warmAt !== null && backfillLeft.size && now - warmAt >= SAVING_FIRST_PASS_MAX_MS) reasons.push("first-pass-not-landed");
    if (oldest !== null && now - Math.max(oldest, lastLandedAt ?? 0) >= SAVING_IDLE_MAX_MS) reasons.push("nothing-lands");
    if (flushFailingSince !== null && now - flushFailingSince >= SAVING_IDLE_MAX_MS) reasons.push("flushes-fail");
    if (refused >= SAVING_FAILING_ORIGINS_MAX) reasons.push("origins-refused");
    const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
    return {
      status: reasons.length ? "stuck" : starting ? "starting" : "ok",
      reasons, pending: waiting.size, backfillLeft: backfillLeft.size, warmLoadedAt: iso(warmAt), startingSince: starting ? iso(startingSince) : null, lastLandedAt: iso(lastLandedAt), oldestPendingAt: iso(oldest),
      failingOrigins: writeFailures.size, refusedOrigins: refused, flushesFailingSince: iso(flushFailingSince),
      lastError: lastFailure?.message ?? null, lastErrorAt: iso(lastFailure?.at ?? null),
    };
  }

  /** Our own catalog rows, written when they change. */
  function setOurs(ourTools) {
    if (ourTools === oursRef) return false;
    oursRef = ourTools;
    const h = sha(JSON.stringify(ourTools));
    if (h === oursHash) return false;
    oursHash = h;
    markDirty(OURS_ORIGIN);
    return true;
  }
  function oursListing() {
    const rows = (oursRef || []).map((r) => ({ method: r.method || "POST", route: r.route || "/", t: null, flat: r, ours: true }));
    const key = rows.length ? (rows[0].flat.sellerName || rows[0].flat.seller) : "";
    // Ours share one seller group when they share one seller name, as the
    // in-memory interleave groups them; a mixed set keeps its own keys below.
    return { sellerKey: key, sellerName: key, rows };
  }

  // ------------------------------------------------------------------- reads
  function whereFor({ search = "", category = "", network = "", source = "", excludeOrigin = "", price = "" }) {
    const params = [], parts = [];
    const add = (sql, v) => { params.push(v); parts.push(sql.replace("?", `$${params.length}`)); };
    const self = String(excludeOrigin || "").replace(/\/+$/, "").toLowerCase();
    if (self) add("lower(origin) <> ?", self);
    const src = String(source || "").trim().toLowerCase();
    if (src === "ours") parts.push("ours");
    if (src === "third-party") parts.push("NOT ours");
    // The price filter, on the column each write computes with the page's own reading.
    const priceIs = directoryPriceFilter(price);
    if (priceIs) parts.push(priceIs === "free" ? "price_usd = 0" : priceIs === "paid" ? "price_usd > 0" : "price_usd IS NULL");
    const cat = String(category || "").trim().toLowerCase();
    if (cat) add("category = ?", cat);
    const net = String(network || "").trim().toLowerCase();
    // One CAIP-2 id matched whole against the row's newline-joined list, as
    // the in-memory filter does: eip155:10 never takes eip155:100's rows.
    if (net) add("? = ANY(string_to_array(networks, E'\\n'))", net);
    const q = String(search || "").trim().toLowerCase();
    for (const term of q ? terms(q) : []) add("hay LIKE ? ESCAPE '\\'", `%${likeEscape(term)}%`);
    return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params };
  }

  /** A directory page: the in-memory directory's answer shape. */
  async function directory(args = {}) {
    const pageKey = JSON.stringify([args.search || "", args.category || "", args.network || "", args.source || "", args.excludeOrigin || "", args.offset || 0, args.limit || 0, directoryPriceFilter(args.price), directorySort(args.sort)]);
    try {
      const value = await directoryFresh(args);
      lastPages.delete(pageKey);
      lastPages.set(pageKey, { at: Date.now(), value });
      if (lastPages.size > PAGES_KEPT) lastPages.delete(lastPages.keys().next().value);
      return value;
    } catch (e) {
      // The database could not answer: the last good copy of this same page,
      // when recent, rather than an error; otherwise the route answers 503.
      const hit = lastPages.get(pageKey);
      if (hit && Date.now() - hit.at <= PAGE_STALE_MAX_MS) {
        stats.stalePages++;
        log(`[listings] page read failed, serving the last good copy: ${String(e?.message || e).slice(0, 120)}`);
        return { ...hit.value, stale: true };
      }
      throw unavailable(e);
    }
  }
  async function directoryFresh(asked) {
    await ensure();
    const pricePending = Boolean(directoryPriceFilter(asked.price) || directorySort(asked.sort)) && !(await priceReady());
    const args = pricePending ? { ...asked, price: "", sort: "" } : asked;
    // Our own rows are written in line when they change (a few hundred rows,
    // and a page without them would be wrong); crawled origins are written by
    // the flush timer, so a read never waits on a crawl's backlog.
    if (Array.isArray(args.ourTools) && setOurs(args.ourTools)) {
      dirty.delete(OURS_ORIGIN);
      try { await writeOrigin(OURS_ORIGIN, oursListing()); noteLanded(OURS_ORIGIN); } catch (e) { dirty.add(OURS_ORIGIN); throw e; }
    }
    const s = S();
    const { sql, params } = whereFor(args);
    const off = Math.max(0, parseInt(args.offset, 10) || 0);
    const lim = Math.min(Math.max(parseInt(args.limit, 10) || 100, 1), 500);
    const now = Date.now();
    stats.queries++;
    const self = String(args.excludeOrigin || "").replace(/\/+$/, "").toLowerCase();
    // Held for this read: a write that lands meanwhile clears the shared copy.
    let totals = totalsMemo;
    if (!totals || totals.self !== self || now - totals.at > COUNTS_TTL_MS) {
      // Per-origin counts kept by each write: a sum over a few thousand rows
      // instead of a count over every listing.
      const t = await stateQuery(`SELECT COALESCE(sum(n_rows), 0)::int AS total, COALESCE(sum(n_ours), 0)::int AS ours, COALESCE(sum(n_described), 0)::int AS described
        FROM ${s}.index_listing_origins ${self ? "WHERE lower(origin) <> $1" : ""}`, self ? [self] : []);
      totals = totalsMemo = { at: now, self, total: t.rows[0].total, ours: t.rows[0].ours, described: t.rows[0].described };
    }
    const ck = JSON.stringify([sql, params]);
    let c = counts.get(ck);
    // Unfiltered (only this server excluded): the totals already are the counts.
    const unfiltered = params.length === (self ? 1 : 0) && !/\bours\b/.test(sql) && !/\bprice_usd\b/.test(sql);
    if (unfiltered) c = { at: now, matched: totals.total, described: totals.described };
    else if (!c || now - c.at > COUNTS_TTL_MS) {
      const r = await stateQuery(`SELECT count(*)::int AS matched, count(*) FILTER (WHERE described)::int AS described FROM ${s}.index_listings ${sql}`, params);
      c = { at: now, matched: r.rows[0].matched, described: r.rows[0].described };
      counts.set(ck, c);
      if (counts.size > COUNTS_MAX) counts.delete(counts.keys().next().value);
    }
    // A price sort leads the order (a row with no price last either way); ties keep the directory's own order.
    const order = directorySort(args.sort);
    const byPrice = (col) => (order === "price-asc" ? `${col} ASC NULLS LAST, ` : order === "price-desc" ? `${col} DESC NULLS LAST, ` : "");
    const page = await stateQuery(`SELECT p.origin, p.ours, b.body FROM (SELECT origin, pos, ours, described, rank, seller_ord, price_usd FROM ${s}.index_listings ${sql}
      ORDER BY ${byPrice("price_usd")}described DESC, rank, seller_ord, origin, pos LIMIT ${lim} OFFSET ${off}) p JOIN ${s}.index_listing_bodies b ON b.origin = p.origin AND b.pos = p.pos
      ORDER BY ${byPrice("p.price_usd")}p.described DESC, p.rank, p.seller_ord, p.origin, p.pos`, params);
    // Text, not jsonb: jsonb reorders object keys, and a served row keeps the
    // key order the in-memory directory serves.
    const results = page.rows.map((x) => { const b = JSON.parse(x.body); return x.ours ? b.row : projectRow(x.origin, b.t, b.sellerName); });
    return {
      total: totals.total,
      ours: totals.ours,
      thirdParty: totals.total - totals.ours,
      matched: c.matched,
      offset: off,
      limit: lim,
      described: c.described,
      ...(pricePending ? { pricePending: true } : {}),
      results,
    };
  }

  /** Category rollup over third-party rows, most first. */
  async function categories(excludeOrigin = "") {
    const self = String(excludeOrigin || "").replace(/\/+$/, "").toLowerCase();
    const hit = categoriesMemo.get(self);
    if (hit && Date.now() - hit.at <= CATEGORIES_TTL_MS) return hit.value;
    try {
      await ensure();
      // The row's category is the crawled one or "other" (flatRowOf); ties in
      // count are ordered by name here, where the in-memory rollup keeps first
      // appearance.
      stats.categoryQueries++;
      const r = await stateQuery(`SELECT category_served AS c, count(*)::int AS n FROM ${S()}.index_listings
        WHERE NOT ours ${self ? "AND lower(origin) <> $1" : ""} GROUP BY 1 ORDER BY n DESC, 1`, self ? [self] : []);
      const value = r.rows.map((x) => ({ category: x.c, count: x.n }));
      categoriesMemo.set(self, { at: Date.now(), value });
      return value;
    } catch (e) {
      if (hit && Date.now() - hit.at <= PAGE_STALE_MAX_MS) return hit.value;
      throw unavailable(e);
    }
  }

  return {
    ensure, markDirty, flush, setOurs, directory, categories, writeOrigin, seedSellers, reconcile,
    oursOrigin: OURS_ORIGIN, oursListing,
    /** Origins marked and not written yet, plus one while the serve rules
     *  rewrite has origins left (so the flush timer keeps running it). */
    pending: () => dirty.size + (reversion.done ? 0 : 1),
    /** Ms until a flush has something to try: 0 now, else until the first
     *  refused origin's wait is over (null: nothing is marked). */
    dueInMs: () => {
      if (!reversion.done) return 0;
      let due = null;
      for (const o of dirty) { const f = writeFailures.get(o); if (!f) return 0; if (due === null || f.due < due) due = f.due; }
      return due === null ? null : Math.max(0, Math.max(due, refusedAfter) - clock());
    },
    /** The serve rules rewrite: done, and origins rewritten so far. */
    reversionStatus: () => ({ done: reversion.done, rewritten: reversion.rewritten }),
    /** Backfill origins whose first write has not landed yet. */
    backfillPending: () => backfillLeft.size,
    savingStatus,
    /** Test hook: forget the cached counts (the next page counts afresh). */
    _resetCountsForTest: () => { counts.clear(); totalsMemo = null; categoriesMemo.clear(); },
    /** Test hook: the store's counters. */
    _statsForTest: () => ({ ...stats }),
    status: () => ({ trigram, pending: dirty.size, reversionDone: reversion.done, reversionRewritten: reversion.rewritten, backfillPending: backfillLeft.size, failingOrigins: writeFailures.size, sellers: sellerKeys ? sellerKeys.size : null, ...stats }),
  };
}
