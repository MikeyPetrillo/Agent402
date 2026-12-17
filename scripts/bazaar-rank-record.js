#!/usr/bin/env node
// Records where our routes come back in the discovery search for a fixed set
// of buyer queries, once a week, and says whether any of them dropped.
//
// For each query in RANK_QUERIES, one unauthenticated GET to the CDP discovery
// search (the same endpoint scripts/bazaar-rank-monitor.js reads; at most 20
// resources). The position is the 1-based place of the first resource that is
// ours (our exact host AND a path /api/pricing lists), or absent. Spends
// nothing, needs no key to read.
//
// PRIVATE. The positions are never printed, published or put in an issue.
// They are kept only as an AES-256-GCM sealed record under the key in
// BAZAAR_RANK_RECORD_KEY (an Actions secret): the workflow keeps the sealed
// file between runs (cache) and as a 90-day artifact the operator opens with
//   BAZAAR_RANK_RECORD_KEY=... node scripts/bazaar-rank-record.js --read <file>
// With no key nothing is kept, nothing is compared and nothing pages.
//
// A DROP is a query read both this run and in the kept record that was
// present before and is absent now, fell out of the top 5, or fell 3 places
// or more. A drop opens one issue under a fixed title with fixed text (the
// run link only; scripts/lib/monitor-issue-text.js); a measured run with no
// drop closes it. A query this run could not read is never a drop and never
// clears one.
//
//   node scripts/bazaar-rank-record.js --prev prev/record.enc --out out/
//     writes out/status.txt ("measured", "unmeasured"), out/drop.txt ("drop",
//     "none", "unknown"), out/record.enc (when the key is set and the run
//     measured) and out/coverage.md (counts only). Prints nothing else.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SEARCH_URL, SEARCH_LIMIT, OUR_HOST, PAUSE_MS, RUN_DEADLINE_MS, getJson, isOurs, ourRoutes, reasonOf } from "./bazaar-rank-monitor.js";

/** The eighteen buyer queries: the ones a 2026-12 read found us missing or
 *  low on, then the hero tools' plain nouns (src/hero-descriptions.js). */
export const RANK_QUERIES = Object.freeze([
  "web search", "scrape url to markdown", "pdf to markdown", "weather", "crypto price", "llm chat completion", "x tweet search", "wallet portfolio",
  "news search", "weather forecast", "token price", "whois", "dns lookup", "perp funding rate", "onchain sql", "image generation", "text to speech", "sec filings",
]);
export const TOP = 5;
export const FALL = 3;
const RECORD_VERSION = 1;

/** Where our first route comes back in one reply: { ok, position|null } or { ok:false, reason }. */
export function positionIn(body, routes, host = OUR_HOST) {
  if (!body || typeof body !== "object" || !Array.isArray(body.resources)) return { ok: false, reason: "reply without resources" };
  const i = body.resources.findIndex((r) => isOurs(r && r.resource, routes, host));
  if (i < 0 && body.partialResults === true) return { ok: false, reason: "partial reply" };
  return { ok: true, position: i < 0 ? null : i + 1 };
}

/** Did a query drop between two readings (positions or null for absent)? */
export function dropped(before, now) {
  if (before == null) return false;
  if (now == null) return true;
  return (before <= TOP && now > TOP) || now - before >= FALL;
}

/** The run's verdict against the kept record. "unknown" when there is no
 *  record to compare or no query was read both times. */
export function verdict(prevPositions, rows) {
  if (!prevPositions || typeof prevPositions !== "object") return "unknown";
  let compared = 0;
  for (const r of rows) {
    if (!r.ok || !Object.hasOwn(prevPositions, r.query)) continue;
    compared++;
    if (dropped(prevPositions[r.query], r.position)) return "drop";
  }
  return compared ? "none" : "unknown";
}

/** The next record: this run's readings, and a query not read this run keeps its last reading. */
export function nextRecord(prev, rows, at) {
  const positions = { ...(prev?.positions || {}) };
  for (const r of rows) if (r.ok) positions[r.query] = r.position;
  return { v: RECORD_VERSION, at, positions };
}

const keyOf = (raw) => createHash("sha256").update(String(raw)).digest();
/** Seal a record with the key (AES-256-GCM): iv | tag | ciphertext, base64. */
export function seal(record, rawKey) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(rawKey), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(record), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
/** Open a sealed record, or null when it cannot be opened with this key. */
export function open(text, rawKey) {
  try {
    const b = Buffer.from(String(text).trim(), "base64");
    if (b.length < 29) return null;
    const d = createDecipheriv("aes-256-gcm", keyOf(rawKey), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const rec = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
    return rec && rec.v === RECORD_VERSION && rec.positions && typeof rec.positions === "object" ? rec : null;
  } catch { return null; }
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const searchUrl = (query) => {
  const u = new URL(SEARCH_URL);
  u.searchParams.set("query", query);
  u.searchParams.set("limit", String(SEARCH_LIMIT));
  return u.href;
};

export async function measureRanks(queries, routes, { fetchImpl = fetch, sleep = realSleep, deadline = Infinity, now = Date.now, pauseMs = PAUSE_MS } = {}) {
  const out = [];
  for (const query of queries) {
    const row = { query, ok: false };
    try {
      const p = positionIn(await getJson(searchUrl(query), { fetchImpl, sleep, deadline, now }), routes);
      if (p.ok) Object.assign(row, { ok: true, position: p.position });
      else row.reason = p.reason;
    } catch (e) { row.reason = reasonOf(e); }
    out.push(row);
    await sleep(pauseMs);
  }
  return out;
}

export function coverageLine(rows) {
  const read = rows.filter((r) => r.ok).length;
  return `Rank queries measured: ${read} of ${rows.length}.\n`;
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const key = process.env.BAZAAR_RANK_RECORD_KEY || "";
  const readPath = arg("--read");
  if (readPath) {
    const rec = key && existsSync(readPath) ? open(readFileSync(readPath, "utf8"), key) : null;
    if (!rec) { console.error("the record could not be opened with this key"); process.exit(1); }
    console.log(JSON.stringify(rec, null, 2));
    return;
  }
  const deadline = Date.now() + RUN_DEADLINE_MS;
  const outDir = arg("--out") || "bazaar-rank-record-out";
  const prevPath = arg("--prev");
  mkdirSync(outDir, { recursive: true });
  const prev = key && prevPath && existsSync(prevPath) ? open(readFileSync(prevPath, "utf8"), key) : null;
  let status = "unmeasured", drop = "unknown", covered = "Rank queries measured: none (our own catalog could not be read).\n";
  try {
    const base = process.env.BASE_URL || `https://${OUR_HOST}`;
    const pricing = await getJson(`${base}/api/pricing`, { deadline });
    const routes = ourRoutes(pricing.endpoints);
    if (routes.size) {
      const rows = await measureRanks(RANK_QUERIES, routes, { deadline });
      covered = coverageLine(rows);
      if (rows.some((r) => r.ok)) {
        status = "measured";
        drop = key ? verdict(prev?.positions, rows) : "unknown";
        if (key) writeFileSync(join(outDir, "record.enc"), `${seal(nextRecord(prev, rows, new Date().toISOString()), key)}\n`);
      }
    }
  } catch { /* our own catalog could not be read: unmeasured */ }
  writeFileSync(join(outDir, "status.txt"), `${status}\n`);
  writeFileSync(join(outDir, "drop.txt"), `${drop}\n`);
  writeFileSync(join(outDir, "coverage.md"), covered);
  console.log(`listing rank record: ${status}, ${key ? (prev ? "compared with the kept record" : "no kept record to compare") : "no key: nothing kept"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("listing rank record failed"); process.exit(1); });
}
