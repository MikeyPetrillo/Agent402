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
import { stateDbEnabled, stateDbSchema, stateQuery, withSchemaLock, withStateTx } from "./state-db.js";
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
export const BACKFILL_GIVE_UP_AFTER = 5;
/** Origins an older build's serve rules wrote, rewritten per flush once the backfill has landed. */
export const REVERSION_BATCH = 100;
export function createListingsStore({ rowsForOrigin, keyForOrigin = null, projectRow, collate, terms, hayOf, log = console.warn, sliceMs = 8, serveVersion = LISTING_SERVE_VERSION } = {}) {
  const S = () => stateDbSchema();
  let ready = null;
  let trigram = false;
  const dirty = new Set();
  // Origins the first full flush (the backfill) must write before the
  // directory reads as whole: marked with { backfill: true }, cleared by
  // their first write that lands (a skip on an equal hash counts).
  const backfillLeft = new Set();
  // Consecutive failed writes per origin. An origin whose write fails
  // BACKFILL_GIVE_UP_AFTER times in a row no longer holds the directory at
  // warm-start (it stays marked and is retried with every flush): counted in
  // status().backfillGivenUp and logged once. Its first failure is logged,
  // then nothing until it is written or given up.
  const writeFailures = new Map();
  let flushing = null;
  let sellerKeys = null; // sorted [{ key, ord }] loaded once, kept in step with the table
  const counts = new Map(); // filter key -> { at, matched, described }
  let totalsMemo = null; // { at, total, ours }
  let oursRef = null, oursHash = null;
  let seeding = null;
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
  const stats = { versionDeferred: 0, writes: 0, skipped: 0, deletes: 0, rankUpdates: 0, queries: 0, renumbers: 0, reconciled: 0, stalePages: 0, categoryQueries: 0, failedWrites: 0, backfillGivenUp: 0 };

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
      await loadSellers({ query: (q, p) => stateQuery(q, p) });
      if (!trigram) log("[listings] pg_trgm is not available: directory search scans the table");
    })().catch((e) => { ready = null; throw e; });
    return ready;
  }

  // ------------------------------------------------------------ seller order
  // The table is the order: every container reads a seller's ord from it, and
  // placing a new seller (or renumbering) happens under one advisory lock with
  // the order re-read first, so a container whose copy is empty or stale never
  // renumbers over a peer's placement and two sellers never share an ord.
  async function loadSellers(client) {
    const r = await client.query(`SELECT seller_key, ord FROM ${S()}.index_listing_sellers`);
    sellerKeys = r.rows.map((x) => ({ key: x.seller_key, ord: Number(x.ord) })).sort((a, b) => collate(a.key, b.key));
  }
  async function lockSellerOrder(client) {
    await client.query("SELECT pg_advisory_xact_lock($1)", [SELLER_ORDER_LOCK]);
    await loadSellers(client);
  }
  /** The ord for a seller key, inserting it between its collated neighbors.
   *  Ords are spaced doubles, so a new seller never renumbers the others
   *  until a gap closes (then every seller is renumbered once). */
  async function ordFor(key, client, { locked = false } = {}) {
    if (!locked) {
      // Held to the end of the write's transaction, so a peer's renumber
      // cannot land between reading this ord and writing rows with it.
      await client.query("SELECT pg_advisory_xact_lock($1)", [SELLER_ORDER_LOCK]);
      const have = await client.query(`SELECT ord FROM ${S()}.index_listing_sellers WHERE seller_key = $1`, [key]);
      if (have.rows.length) return Number(have.rows[0].ord);
      await loadSellers(client);
    }
    let lo = 0, hi = sellerKeys.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; const c = collate(sellerKeys[mid].key, key); if (c < 0) lo = mid + 1; else hi = mid; }
    if (lo < sellerKeys.length && sellerKeys[lo].key === key) return sellerKeys[lo].ord;
    const prev = lo > 0 ? sellerKeys[lo - 1].ord : 0;
    const next = lo < sellerKeys.length ? sellerKeys[lo].ord : prev + 2 ** 20;
    let ord = (prev + next) / 2;
    sellerKeys.splice(lo, 0, { key, ord });
    if (!(ord > prev && ord < next)) {
      // The gap closed: renumber every seller, rows included, a few hundred
      // sellers per statement so no one statement walks the whole table.
      sellerKeys.forEach((k, i) => { k.ord = (i + 1) * 2 ** 20; });
      ord = sellerKeys[lo].ord;
      await writeSellerOrds(sellerKeys, client, { rows: true });
      stats.renumbers++;
      return ord;
    }
    await client.query(`INSERT INTO ${S()}.index_listing_sellers (seller_key, ord) VALUES ($1, $2) ON CONFLICT (seller_key) DO UPDATE SET ord = EXCLUDED.ord`, [key, ord]);
    return ord;
  }

  /** `fresh` (collated, none placed) with an ord each, evenly between the
   *  placed keys on either side: null when a gap has no room for its run. */
  function spreadInto(placed, fresh) {
    const out = [];
    let at = 0;
    for (let i = 0; i < fresh.length;) {
      while (at < placed.length && collate(placed[at].key, fresh[i]) < 0) at++;
      let n = 1;
      while (i + n < fresh.length && (at >= placed.length || collate(fresh[i + n], placed[at].key) < 0)) n++;
      const prev = at > 0 ? placed[at - 1].ord : 0;
      const next = at < placed.length ? placed[at].ord : prev + (n + 1) * 2 ** 20;
      let last = prev;
      for (let j = 1; j <= n; j++) {
        const ord = prev + (next - prev) * (j / (n + 1));
        if (!(ord > last && ord < next)) return null;
        out.push({ key: fresh[i + j - 1], ord });
        last = ord;
      }
      i += n;
    }
    return out;
  }
  /** Two orders, each ascending by ord, as one. */
  const mergeOrder = (a, b) => [...a, ...b].sort((x, y) => x.ord - y.ord);

  // Rows are rewritten a few sellers a statement, so none nears the
  // database's statement limit; the orders alone go 500 at a time.
  async function writeSellerOrds(list, client, { rows = false } = {}) {
    const s = S(), step = rows ? 25 : 500;
    for (let i = 0; i < list.length; i += step) {
      const chunk = list.slice(i, i + step);
      const keys = chunk.map((k) => k.key), ords = chunk.map((k) => k.ord);
      await client.query(`INSERT INTO ${s}.index_listing_sellers (seller_key, ord) SELECT * FROM unnest($1::text[], $2::float8[])
        ON CONFLICT (seller_key) DO UPDATE SET ord = EXCLUDED.ord`, [keys, ords]);
      if (rows) await client.query(`UPDATE ${s}.index_listings l SET seller_ord = u.ord FROM unnest($1::text[], $2::float8[]) AS u(seller_key, ord)
        WHERE l.seller_key = u.seller_key AND l.seller_ord IS DISTINCT FROM u.ord`, [keys, ords]);
    }
  }
  /** Place every seller key known now in one pass, spaced, before any row is
   *  written: keys then arrive in cache order, not collated order, and placing
   *  them one by one between neighbors would close the gaps and renumber the
   *  whole table again and again. A key already placed keeps its ord. */
  async function seedSellers(keys) {
    await ensure();
    const local = new Set(sellerKeys.map((k) => k.key));
    const wanted = [...new Set(keys.filter(Boolean))];
    if (!wanted.some((k) => !local.has(k))) return 0;
    return withStateTx(async (c) => {
      // Under the lock, against the table's order (a peer may have placed some).
      await lockSellerOrder(c);
      const known = new Set(sellerKeys.map((k) => k.key));
      const fresh = wanted.filter((k) => !known.has(k));
      if (!fresh.length) return 0;
      // Each run of new keys is spread over the gap between its two placed
      // neighbors, so no placed seller moves and none of their rows is rewritten: a
      // renumber of a full table outlasts the database's statement limit, and
      // rolled back it would be tried again on every flush.
      const placed = spreadInto(sellerKeys, fresh.sort(collate));
      if (placed) {
        await writeSellerOrds(placed, c, { rows: true });
        sellerKeys = mergeOrder(sellerKeys, placed);
        return fresh.length;
      }
      // A gap has no room left: every seller is placed anew, rows included.
      sellerKeys = [...sellerKeys.map((k) => k.key), ...fresh].sort(collate).map((key, i) => ({ key, ord: (i + 1) * 2 ** 20 }));
      await writeSellerOrds(sellerKeys, c, { rows: true });
      stats.renumbers++;
      return fresh.length;
    });
  }

  /** Rank every row of one seller group, per described pass, in the in-memory
   *  directory's order: collated route, ties in insertion order (ours first,
   *  then origins in cache order, then each origin's tool order). */
  async function rerank(key, client) {
    const s = S();
    const r = await client.query(`SELECT l.origin, l.route, l.pos, l.ours, l.described, COALESCE(o.seq, 0) AS seq
      FROM ${s}.index_listings l LEFT JOIN ${s}.index_listing_origins o ON o.origin = l.origin WHERE l.seller_key = $1`, [key]);
    const rows = r.rows.map((x) => ({ ...x, seq: Number(x.seq) }));
    const ins = (a, b) => (a.ours !== b.ours ? (a.ours ? -1 : 1) : a.seq - b.seq || a.pos - b.pos);
    const origins = [], positions = [], ranks = [];
    for (const d of [true, false]) {
      const pass = rows.filter((x) => x.described === d).sort(ins).sort((a, b) => collate(String(a.route), String(b.route)));
      pass.forEach((x, i) => { origins.push(x.origin); positions.push(x.pos); ranks.push(i); });
    }
    if (!origins.length) return;
    await client.query(`UPDATE ${s}.index_listings l SET rank = u.rank FROM unnest($1::text[], $2::int[], $3::int[]) AS u(origin, pos, rank)
      WHERE l.origin = u.origin AND l.pos = u.pos AND l.rank IS DISTINCT FROM u.rank`, [origins, positions, ranks]);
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
  /** sha(JSON.stringify([sellerKey, sellerName, rows.map(...)])), the text
   *  hashed a row at a time with a yield when a slice is spent: the same
   *  digest, never one call over a 5,000-row seller. */
  async function listedHash(listed, rows, tick) {
    const h = createHash("sha256");
    h.update(`[${JSON.stringify(listed.sellerKey) ?? "null"},${JSON.stringify(listed.sellerName) ?? "null"},[`);
    for (let i = 0; i < rows.length; i++) {
      const x = rows[i];
      h.update((i ? "," : "") + JSON.stringify([x.method, x.route, x.t, x.ours ? x.flat : null]));
      await tick();
    }
    h.update("]]");
    return h.digest("hex").slice(0, 32);
  }
  async function writeOrigin(origin, listedOrPromise, { reversion: rewrite = false } = {}) {
    const s = S();
    const listed = await listedOrPromise;
    const rows = listed?.rows || [];
    const tick = sliceClock();
    const hash = listed ? await listedHash(listed, rows, tick) : null;
    let outcome = "written";
    await withStateTx(async (c) => {
      const prev = await c.query(`SELECT hash, seller_key, serve_version FROM ${s}.index_listing_origins WHERE origin = $1 FOR UPDATE`, [origin]);
      const was = prev.rows[0] || null;
      if (!listed) {
        if (!was) { stats.skipped++; outcome = "skipped"; return; }
        await c.query(`DELETE FROM ${s}.index_listings WHERE origin = $1`, [origin]);
        await c.query(`DELETE FROM ${s}.index_listing_bodies WHERE origin = $1`, [origin]);
        await c.query(`DELETE FROM ${s}.index_listing_origins WHERE origin = $1`, [origin]);
        stats.deletes++;
        if (was.seller_key) await rerank(was.seller_key, c);
        return;
      }
      if (was && was.hash === hash) {
        if (Number(was.serve_version) >= serveVersion) { stats.skipped++; outcome = "skipped"; return; }
        if (!rewrite) { stats.versionDeferred++; outcome = "deferred"; return; }
      }
      const ord = rows.length ? await ordFor(listed.sellerKey, c) : 0;
      const nDescribed = rows.filter((x) => x.flat.described).length, nOurs = rows.filter((x) => x.ours).length;
      await c.query(`INSERT INTO ${s}.index_listing_origins (origin, hash, seller_key, n_rows, n_described, n_ours, serve_version) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (origin) DO UPDATE SET hash = EXCLUDED.hash, seller_key = EXCLUDED.seller_key, n_rows = EXCLUDED.n_rows, n_described = EXCLUDED.n_described, n_ours = EXCLUDED.n_ours, serve_version = EXCLUDED.serve_version, written_at = now()`,
        [origin, hash, rows.length ? listed.sellerKey : null, rows.length, nDescribed, nOurs, serveVersion]);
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
        const wf = (v) => { const t = String(v ?? ""); return (t.indexOf("\u0000") === -1 ? t : t.replaceAll("\u0000", "")).toWellFormed(); };
        const meta = [], bodies = [];
        for (let i = 0; i < rows.length; i++) {
          const x = rows[i];
          meta.push(JSON.stringify({
            m: wf(x.method), r: wf(x.route), o: !!x.ours, d: !!x.flat.described,
            c: wf(String(x.flat.category || "").toLowerCase()), cs: wf(String(x.flat.category || "other")),
            n: wf((x.flat.networks || []).map((n) => String(n).toLowerCase()).join("\n")), h: wf(hayOf(x.flat)),
            // The price as the page labels it (src/tool-directory-price.js): 0 free, null not published.
            p: directoryPriceOf(x.flat),
          }));
          bodies.push(JSON.stringify(JSON.stringify(x.ours ? { row: x.flat } : { t: x.t, sellerName: listed.sellerName })));
          await tick();
        }
        const metaText = `[${meta.join(",")}]`;
        await tick();
        const bodiesText = `[${bodies.join(",")}]`;
        await tick();
        await c.query(`INSERT INTO ${s}.index_listings (origin, method, route, pos, ours, seller_key, described, category, category_served, networks, hay, seller_ord, price_usd)
          SELECT $1, u.m, u.r, (k - 1)::int, u.o, $2, u.d, u.c, u.cs, u.n, u.h, $3, u.p
          FROM json_array_elements($4::text::json) WITH ORDINALITY AS e(v, k), json_to_record(e.v) AS u(m text, r text, o boolean, d boolean, c text, cs text, n text, h text, p float8)`,
          [origin, listed.sellerKey, ord, metaText]);
        await c.query(`INSERT INTO ${s}.index_listing_bodies (origin, pos, body) SELECT $1, (k - 1)::int, b FROM json_array_elements_text($2::text::json) WITH ORDINALITY AS e(b, k)`,
          [origin, bodiesText]);
      }
      stats.writes++;
      if (rows.length) await rerank(listed.sellerKey, c);
      if (was?.seller_key && was.seller_key !== listed.sellerKey) await rerank(was.seller_key, c);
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
    let rewritten = 0, failures = 0;
    let until = performance.now() + sliceMs;
    for (const { origin } of r.rows) {
      const listed = await rowsForOrigin(origin);
      if (listed) {
        try { if ((await writeOrigin(origin, listed, { reversion: true })) === "written") rewritten++; failures = 0; }
        catch (e) {
          log(`[listings] serve rules rewrite for ${origin} failed: ${String(e?.message || e).slice(0, 120)}`);
          if (++failures >= 3) break; // the database away: the cursor stays, the next flush resumes
          continue;
        }
      }
      reversion.cursor = origin;
      if (performance.now() >= until) { await new Promise((res) => setImmediate(res)); until = performance.now() + sliceMs; }
    }
    reversion.rewritten += rewritten;
    if (r.rows.length < REVERSION_BATCH && failures === 0) reversion.done = true;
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
    return removed;
  }

  /** Mark an origin changed (the cache set or delete hook). `backfill`: the
   *  directory is partial until this origin's write lands. */
  function markDirty(origin, { backfill = false } = {}) {
    dirty.add(origin);
    if (backfill) backfillLeft.add(origin);
  }

  /** Write every marked origin, one at a time, yielding between them.
   *  Resolves { written, failed } (failed: writes that did not land). */
  async function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      await ensure();
      if (seeding) await seeding.catch(() => {});
      let until = performance.now() + sliceMs;
      // One pass over what is marked now: an origin whose write fails is
      // marked again for the next flush, and three failures in a row (the
      // database away) end this one instead of walking every origin.
      const batch = [...dirty];
      dirty.clear();
      // The batch's seller keys are placed first, in one pass (see seedSellers).
      if (keyForOrigin) {
        try { await seedSellers(batch.map(keyForOrigin).filter(Boolean)); }
        catch (e) { for (const o of batch) dirty.add(o); throw Object.assign(new Error(`seller order failed: ${String(e?.message || e).slice(0, 120)}`), { cause: e }); }
      }
      let failures = 0, written = 0, failed = 0, brokeOff = false;
      for (let i = 0; i < batch.length; i++) {
        const origin = batch[i];
        try { await writeOrigin(origin, rowsForOrigin(origin)); failures = 0; written++; backfillLeft.delete(origin); writeFailures.delete(origin); }
        catch (e) {
          dirty.add(origin);
          failed++; stats.failedWrites++;
          const n = (writeFailures.get(origin) || 0) + 1;
          writeFailures.set(origin, n);
          if (n === 1) log(`[listings] write for ${origin} failed: ${String(e?.message || e).slice(0, 120)}`);
          if (n === BACKFILL_GIVE_UP_AFTER && backfillLeft.delete(origin)) {
            stats.backfillGivenUp++;
            log(`[listings] write for ${origin} failed ${n} times in a row; the directory no longer waits for it (still retried)`);
          }
          if (++failures >= 3) { for (const o of batch.slice(i + 1)) dirty.add(o); brokeOff = true; break; }
        }
        if (performance.now() >= until) { await new Promise((r) => setImmediate(r)); until = performance.now() + sliceMs; }
      }
      // The backfill has landed (the directory reads whole) and the database
      // answers: one bounded batch of the serve rules rewrite.
      let rewritten = 0;
      if (!backfillLeft.size && !brokeOff) {
        try { rewritten = await reversionBatch(); }
        catch (e) { failed++; log(`[listings] serve rules rewrite failed: ${String(e?.message || e).slice(0, 120)}`); }
      }
      return { written, failed, rewritten };
    })().finally(() => { flushing = null; });
    return flushing;
  }

  /** Our own catalog rows, written when they change. */
  function setOurs(ourTools) {
    if (ourTools === oursRef) return false;
    oursRef = ourTools;
    const h = sha(JSON.stringify(ourTools));
    if (h === oursHash) return false;
    oursHash = h;
    dirty.add(OURS_ORIGIN);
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
      try { await writeOrigin(OURS_ORIGIN, oursListing()); } catch (e) { dirty.add(OURS_ORIGIN); throw e; }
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
    /** Place these seller keys before the next flush writes rows. */
    seed: (keys) => { seeding = seedSellers(keys).catch((e) => { log(`[listings] seller order seed failed: ${String(e?.message || e).slice(0, 120)}`); }); return seeding; },
    oursOrigin: OURS_ORIGIN, oursListing,
    /** Origins marked and not written yet, plus one while the serve rules
     *  rewrite has origins left (so the flush timer keeps running it). */
    pending: () => dirty.size + (reversion.done ? 0 : 1),
    /** The serve rules rewrite: done, and origins rewritten so far. */
    reversionStatus: () => ({ done: reversion.done, rewritten: reversion.rewritten }),
    /** Backfill origins whose first write has not landed yet. */
    backfillPending: () => backfillLeft.size,
    /** Test hook: forget the cached counts (the next page counts afresh). */
    _resetCountsForTest: () => { counts.clear(); totalsMemo = null; categoriesMemo.clear(); },
    /** Test hook: the store's counters. */
    _statsForTest: () => ({ ...stats }),
    status: () => ({ trigram, pending: dirty.size, reversionDone: reversion.done, reversionRewritten: reversion.rewritten, backfillPending: backfillLeft.size, failingOrigins: writeFailures.size, sellers: sellerKeys ? sellerKeys.length : null, ...stats }),
  };
}
