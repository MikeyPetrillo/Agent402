// The example inputs sellers publish for their POST routes, shared between
// this server's processes for one use: the second unpaid request the router
// sends a seller that refused `{}` (src/router-probe.js). Each crawling
// process holds them in memory (ProbeExampleMemo, src/probe-example.js); this
// record lets a process that did not crawl the seller, or restarted since,
// ask with them too.
//
// Private: a row of its own in the state database, one per seller, read by
// routerProbeExample alone. Never on an index row, a log line or any answer.
// Seller data only: nothing a buyer sent is ever written here.
//
// Bounded: MAX_ROW_BYTES a seller (the routes that fit, in listing order),
// MAX_ROWS sellers and MAX_TOTAL_BYTES in all, read from the table at most once
// a TALLY_MS and counted here between, growth of a kept row included; at a
// bound a new seller is not kept, a kept one that would grow keeps its old
// copy, and nothing else is pushed out. A row not refreshed for EXPIRY_DAYS is never
// read and is deleted. Another process's rows of the last TALLY_MS are the most
// a bound can be passed by.
//
// With no database, or one that fails or is slow, reads answer null inside
// READ_TIMEOUT_MS and writes are dropped: the router then has `{}` alone.
import { createHash } from "node:crypto";
import { stateDbEnabled, stateDbSchema, stateQuery } from "./state-db.js";
import { boundedProbeExample } from "./probe-example.js";

export const COLLECTION = "seller-post-examples";
export const MAX_ROW_BYTES = 8 * 1024;
export const MAX_ROWS = 10_000;
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const EXPIRY_DAYS = 30;
export const READ_TIMEOUT_MS = 500;
// An unchanged record is written again only this often, to keep it from expiring.
const REFRESH_MS = 7 * 86_400_000;
const SWEEP_EVERY_MS = 6 * 3600_000;
// After a failed write, how long later ones are dropped unsent.
const FAILED_HOLD_MS = 60_000;
const TALLY_MS = 60_000;
const QUEUE_MAX = 500;
const SAVED_MAX = 20_000;

const T = () => `${stateDbSchema()}.records`;
const idOf = (origin) => createHash("sha256").update(String(origin)).digest("hex");
const saved = new Map(); // id -> { hash, at }: what this process last wrote
let queue = Promise.resolve(), queued = 0, sweptAt = 0, heldUntil = 0;
let tally = { at: 0, rows: 0, bytes: 0 };
let limits = { rows: MAX_ROWS, bytes: MAX_TOTAL_BYTES };

/** The routes that fit one record, in order: [route, example text] pairs. */
export function boundedRow(origin, pairs) {
  const ex = {};
  let bytes = Buffer.byteLength(JSON.stringify({ o: origin, ex: {} }), "utf8"), n = 0;
  for (const [route, text] of pairs) {
    if (typeof route !== "string" || !route || typeof text !== "string" || Object.hasOwn(ex, route) || route === "__proto__") continue;
    const add = Buffer.byteLength(JSON.stringify(route), "utf8") + Buffer.byteLength(JSON.stringify(text), "utf8") + 2;
    if (bytes + add > MAX_ROW_BYTES) continue;
    ex[route] = text; bytes += add; n++;
  }
  return n ? { o: origin, ex } : null;
}

async function write(id, body, hash, now) {
  if (now - sweptAt > SWEEP_EVERY_MS) {
    sweptAt = now;
    await stateQuery(`DELETE FROM ${T()} WHERE collection = $1 AND updated_at < now() - make_interval(days => $2::int)`, [COLLECTION, EXPIRY_DAYS], { idempotent: true });
  }
  if (now - tally.at > TALLY_MS) {
    const t = (await stateQuery(`SELECT count(*)::bigint AS n, coalesce(sum(octet_length(body::text)), 0)::bigint AS b FROM ${T()} WHERE collection = $1`, [COLLECTION])).rows[0];
    tally = { at: now, rows: Number(t.n), bytes: Number(t.b) };
  }
  // A new seller only inside both bounds; a kept one is replaced in place, and
  // may grow only inside the byte bound. Sizes are the table's own, as tallied.
  const r = await stateQuery(
    `WITH new AS (SELECT $3::jsonb AS body, octet_length($3::jsonb::text) AS size),
          old AS (SELECT octet_length(body::text) AS size FROM ${T()} WHERE collection = $1 AND id = $2)
     INSERT INTO ${T()} (collection, id, body)
     SELECT $1, $2, new.body FROM new LEFT JOIN old ON true
     WHERE (old.size IS NOT NULL OR $4::boolean)
       AND (new.size <= coalesce(old.size, 0) OR new.size - coalesce(old.size, 0) <= $5::bigint)
     ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()
     RETURNING (xmax = 0) AS added, octet_length(body::text) - coalesce((SELECT size FROM old), 0) AS grew`,
    [COLLECTION, id, JSON.stringify(body), tally.rows < limits.rows, limits.bytes - tally.bytes], { idempotent: true });
  if (!r.rowCount) return;
  if (r.rows[0].added) tally.rows++;
  tally.bytes += Number(r.rows[0].grew);
  saved.delete(id); saved.set(id, { hash, at: now });
  while (saved.size > SAVED_MAX) saved.delete(saved.keys().next().value);
}

/** Record what one crawled seller publishes. Returns at once; a failure is
 *  dropped, and the seller's next crawl writes again. None held writes
 *  nothing (the memo may only have evicted them): an older record expires. */
export function shareSellerExamples(origin, pairs, now = Date.now()) {
  if (!stateDbEnabled() || now < heldUntil || queued >= QUEUE_MAX) return;
  const id = idOf(origin), body = boundedRow(origin, pairs), prior = saved.get(id);
  if (!body) return;
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  if (prior?.hash === hash && now - prior.at < REFRESH_MS) return;
  queued++;
  queue = queue.then(() => (Date.now() < heldUntil ? null : write(id, body, hash, now)))
    .catch(() => { heldUntil = Date.now() + FAILED_HOLD_MS; }).finally(() => { queued--; });
}

/** One route's example as recorded, bounded again, or null. Never throws and
 *  never takes longer than READ_TIMEOUT_MS. */
export async function sharedSellerExample(origin, route) {
  if (!stateDbEnabled()) return null;
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r(null), READ_TIMEOUT_MS); });
  const read = (async () => {
    const r = await stateQuery(
      `SELECT body->'ex'->>$3::text AS text FROM ${T()} WHERE collection = $1 AND id = $2 AND body->>'o' = $4 AND updated_at > now() - make_interval(days => $5::int)`,
      [COLLECTION, idOf(origin), String(route), String(origin), EXPIRY_DAYS]);
    const text = r.rows[0]?.text;
    return typeof text === "string" ? boundedProbeExample(JSON.parse(text)) : null;
  })().catch(() => null);
  try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
}

/** A seller removed from the index: its record goes, and those under it. */
export function dropSellerExamples(key) {
  if (!stateDbEnabled()) return;
  const own = String(key).replace(/(?<!\/)\/+$/, "");
  saved.delete(idOf(own));
  queue = queue.then(() => stateQuery(`DELETE FROM ${T()} WHERE collection = $1 AND (body->>'o' = $2 OR starts_with(body->>'o', $3))`, [COLLECTION, own, `${own}/`], { idempotent: true })).catch(() => {});
}

export function __sellerExamplesSettledForTest() { return queue; }
export function __setSellerExampleLimitsForTest(l) { limits = l || { rows: MAX_ROWS, bytes: MAX_TOTAL_BYTES }; saved.clear(); heldUntil = 0; tally.at = 0; }
