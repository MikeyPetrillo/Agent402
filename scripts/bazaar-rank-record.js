#!/usr/bin/env node
// Records where our routes come back in public tool searches for a fixed set
// of buyer queries, once a day, and says whether one we led has gone missing.
//
// For each query in RANK_QUERIES, one unauthenticated read of each search, one
// at a time with a pause between, each with a timeout and a User-Agent that
// names us (LISTING_CHECK_UA):
//   first   the CDP discovery search scripts/bazaar-rank-monitor.js reads (GET)
//   second  a search that takes POST {"query"}, at the address in the Actions
//           secret RANK_SECOND_SEARCH_URL. Unset, it is never read. Set it only
//           once that service's terms, or its written permission, allow an
//           automated read: some terms bar monitoring by any automatic means.
//           Asked by the day's scheduled run alone, once, with no retry: at
//           most one request per query a day, whatever else runs.
// The position is the 1-based place of the first result that is ours (our
// exact host AND a path /api/pricing lists), or absent. A reply of another
// shape, a partial one with none of ours, or one with no results at all is
// unread, never absent. A search that fails STOP_AFTER_FAILURES times in a row
// is not asked again that run. Spends nothing, needs no key to read.
//
// PRIVATE. Our own position is all that is kept of a reply: no count of other
// results, no other listing. Positions are never printed, published or put in
// an issue. They are kept only as an AES-256-GCM sealed record (KEEP_DAYS days)
// under the key in BAZAAR_RANK_RECORD_KEY (an Actions secret): the workflow
// keeps the sealed file between runs (cache) and as a 90-day artifact the
// operator opens with
//   BAZAAR_RANK_RECORD_KEY=... node scripts/bazaar-rank-record.js --read <file>
// With no key nothing is kept, nothing is compared and nothing pages.
//
// Three things page, each as its own issue with fixed text (the run link only;
// scripts/lib/monitor-issue-text.js):
//   drop    a query where we stood in the top TOP within LOOKBACK_DAYS before
//           it went absent, absent on two days running. A day a search was not
//           read is neither an absence nor a return, so a failing search is
//           never reported as a drop, and an open one stays until we are back.
//   unread  a search that answered under half its queries on each of its last
//           UNREAD_DAYS days.
//   catalog our own catalog (/api/pricing) could not be read on each of the
//           last UNREAD_DAYS recorded days, so nothing was measured.
// A word that would close an issue ("none") is written only when the record
// proves it: a record that was lost and begun again says "unknown".
//
//   node scripts/bazaar-rank-record.js --prev prev/record.enc --out out/
//     writes out/status.txt ("measured", "unmeasured"), out/drop.txt ("drop",
//     "none", "unknown"), out/unread.txt and out/catalog.txt ("unread",
//     "none", "unknown"), out/record.enc (when the key is set) and
//     out/coverage.md (counts only). Prints nothing else.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SEARCH_URL, SEARCH_LIMIT, OUR_HOST, FETCH_TRIES, FETCH_TIMEOUT_MS, RETRY_WAIT_MS, getJson, isOurs, ourRoutes, reasonOf, coverage } from "./bazaar-rank-monitor.js";

/** The twenty buyer queries: the tasks agents search by name, as they type them. */
export const RANK_QUERIES = Object.freeze([
  "text to video", "image to video", "animate a photo", "generate an image", "image from text", "edit an image",
  "ai chat", "chat completions", "llm inference", "web search", "scrape a web page", "url to markdown",
  "transcribe audio", "text to speech", "wallet balance", "stablecoin peg", "onchain sql", "funding rates",
  "company financials", "weather forecast",
]);
export const TOP = 5;
export const LOOKBACK_DAYS = 7;
export const UNREAD_DAYS = 3;
export const KEEP_DAYS = 90;
export const PAUSE_MS = 2_000;
export const STOP_AFTER_FAILURES = 5;
// Each search's own time: no read of it starts later, so one slow search never
// takes the other's, and the run's worst case fits the job's timeout-minutes.
export const SOURCE_DEADLINE_MS = 5 * 60_000;
const ONE_READ_MS = FETCH_TRIES * FETCH_TIMEOUT_MS + (FETCH_TRIES - 1) * RETRY_WAIT_MS;
export const WORST_CASE_MS = ONE_READ_MS + 2 * (SOURCE_DEADLINE_MS + ONE_READ_MS + PAUSE_MS);
const RECORD_VERSION = 2;
const DAY_MS = 86_400_000;

const LIST_KEYS = ["resources", "results", "capabilities", "services", "items"];
const ADDRESS_KEYS = ["resource", "url", "endpoint", "resourceUrl"];
const addressesOf = (row) => (row && typeof row === "object" ? ADDRESS_KEYS.map((k) => row[k]).filter((v) => typeof v === "string" && /^https?:\/\//i.test(v)) : []);

/** Where our first route comes back in one reply:
 *  { ok, position|null } or { ok:false, reason }. */
export function positionIn(body, routes, host = OUR_HOST) {
  const key = body && typeof body === "object" ? LIST_KEYS.find((k) => Array.isArray(body[k])) : null;
  if (!key) return { ok: false, reason: "reply without resources" };
  const rows = body[key];
  if (!rows.some((r) => addressesOf(r).length)) return { ok: false, reason: "reply without addresses" };
  const i = rows.findIndex((r) => addressesOf(r).some((a) => isOurs(a, routes, host)));
  if (i < 0 && body.partialResults === true) return { ok: false, reason: "partial reply" };
  return { ok: true, position: i < 0 ? null : i + 1 };
}

const dayMs = (day) => Date.parse(`${day}T00:00:00Z`);
const daysOf = (record) => Object.keys(record?.days || {}).sort();

/** The record with one day's readings of each search in it. A second run on a
 *  day replaces what it read and keeps what it did not; old days leave. With
 *  no readings (null), the day is one our own catalog could not be read on. */
export function nextRecord(prev, readings, at) {
  const day = String(at).slice(0, 10);
  const days = { ...(prev?.days || {}) };
  const today = { ...(days[day] || {}) };
  for (const [source, rows] of Object.entries(readings || {})) {
    const q = { ...(today[source]?.q || {}) };
    for (const r of rows) if (r.ok) q[r.query] = r.position;
    today[source] = { asked: rows.length, q };
  }
  if (readings) days[day] = today;
  const blind = new Set(prev?.blind || []);
  if (days[day]) blind.delete(day); else blind.add(day);
  const oldest = dayMs(day) - (KEEP_DAYS - 1) * DAY_MS;
  return { v: RECORD_VERSION, at, days: Object.fromEntries(Object.entries(days).filter(([d]) => dayMs(d) >= oldest)), blind: [...blind].filter((d) => dayMs(d) >= oldest).sort() };
}

/** Did this query, once in the top TOP, go absent two days running and stay so? */
export function dropped(record, source, query) {
  const read = daysOf(record).filter((d) => record.days[d][source]?.q && Object.hasOwn(record.days[d][source].q, query))
    .map((d) => ({ at: dayMs(d), position: record.days[d][source].q[query] }));
  let from = read.length;
  while (from > 0 && read[from - 1].position == null) from--;
  const gone = read.slice(from);
  if (!gone.some((r, i) => i > 0 && r.at - gone[i - 1].at === DAY_MS)) return false;
  return read.slice(0, from).some((r) => r.position != null && r.position <= TOP && gone[0].at - r.at <= LOOKBACK_DAYS * DAY_MS);
}

const answered = (s) => Object.keys(s.q).length * 2 >= s.asked;
/** Did this search answer under half its queries on each of its last days? */
export function unread(record, source) {
  const last = daysOf(record).filter((d) => record.days[d][source]).slice(-UNREAD_DAYS).map((d) => record.days[d][source]);
  return last.length === UNREAD_DAYS && last.every((s) => !answered(s));
}

/** The word for unread searches. A day that answered, among the last
 *  UNREAD_DAYS, proves a search is not unread; a record of failing days too
 *  short to call it (a new one, or one begun again mid-outage) is "unknown". */
export function unreadWord(record, sources) {
  if (sources.some((s) => unread(record, s))) return "unread";
  const proven = (source) => daysOf(record).filter((d) => record.days[d][source]).slice(-UNREAD_DAYS).some((d) => answered(record.days[d][source]));
  return sources.every(proven) ? "none" : "unknown";
}
/** The word for our own catalog: unread on each of the last UNREAD_DAYS
 *  recorded days, "none" once it was read, else "unknown". */
export function catalogWord(record) {
  const blind = new Set(record?.blind || []);
  const last = [...daysOf(record), ...blind].sort().slice(-UNREAD_DAYS);
  if (!blind.has(last.at(-1))) return "none";
  return last.length === UNREAD_DAYS && last.every((d) => blind.has(d)) ? "unread" : "unknown";
}

/** What the record says of the searches this run asked:
 *  { drops: [{ source, query }], unread: [source] }. */
export function findings(record, sources, queries = RANK_QUERIES) {
  return {
    drops: sources.flatMap((source) => queries.filter((query) => dropped(record, source, query)).map((query) => ({ source, query }))),
    unread: sources.filter((source) => unread(record, source)),
  };
}

const upTo = (record, n) => ({ ...record, days: Object.fromEntries(daysOf(record).slice(0, n).map((d) => [d, record.days[d]])) });
/** The word the workflow acts on for drops. "none" closes an open issue, so it
 *  needs proof: as many days as a drop takes (a baseline and two absences),
 *  and either this record raised the drop that has now cleared, or it has seen
 *  a position for every query. A query only ever absent in a record begun again
 *  may be the one the open issue is about: "unknown". */
export function dropWord(record, sources, queries = RANK_QUERIES) {
  if (findings(record, sources, queries).drops.length) return "drop";
  const days = daysOf(record);
  if (days.length < 3) return "unknown";
  const seen = (source, query) => days.some((d) => record.days[d][source]?.q?.[query] != null);
  if (sources.every((s) => queries.every((q) => seen(s, q)))) return "none";
  return days.some((_, i) => findings(upTo(record, i + 1), sources, queries).drops.length) ? "none" : "unknown";
}

const keyOf = (raw) => createHash("sha256").update(String(raw)).digest();
/** Seal a record with the key (AES-256-GCM): iv | tag | ciphertext, base64. */
export function seal(record, rawKey) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(rawKey), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(record), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
/** Open a sealed record, or null when it cannot be opened with this key. A
 *  record of the earlier weekly shape (last position per query) becomes that
 *  day's readings of the first search. */
export function open(text, rawKey) {
  try {
    const b = Buffer.from(String(text).trim(), "base64");
    if (b.length < 29) return null;
    const d = createDecipheriv("aes-256-gcm", keyOf(rawKey), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const rec = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
    if (rec?.v === 1 && rec.positions && typeof rec.positions === "object" && Number.isFinite(Date.parse(rec.at))) {
      return nextRecord(null, { first: Object.entries(rec.positions).map(([query, position]) => ({ query, ok: true, position })) }, rec.at);
    }
    return rec && rec.v === RECORD_VERSION && rec.days && typeof rec.days === "object" ? rec : null;
  } catch { return null; }
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True when this run may ask the second search: the scheduled run's first
 *  attempt, on a day the record holds no reading of it. */
export const secondAllowed = (env, prev, at) => env.GITHUB_EVENT_NAME === "schedule" && String(env.GITHUB_RUN_ATTEMPT || "1") === "1" && !prev?.days?.[String(at).slice(0, 10)]?.second;

/** The searches set up here: name -> the request for one query. */
export function sourcesFor(env = {}) {
  const out = {
    first: (query) => {
      const u = new URL(SEARCH_URL);
      u.searchParams.set("query", query);
      u.searchParams.set("limit", String(SEARCH_LIMIT));
      return { url: u.href };
    },
  };
  const second = String(env.RANK_SECOND_SEARCH_URL || "").trim();
  if (/^https:\/\//i.test(second)) {
    out.second = (query) => ({ url: second, init: { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }) } });
  }
  return out;
}

export async function measureRanks(queries, routes, { request = sourcesFor().first, fetchImpl = fetch, sleep = realSleep, deadline = Infinity, now = Date.now, pauseMs = PAUSE_MS, tries } = {}) {
  const out = [];
  let failures = 0;
  for (const query of queries) {
    if (failures >= STOP_AFTER_FAILURES) { out.push({ query, ok: false, reason: "not asked" }); continue; }
    const row = { query, ok: false };
    try {
      const { url, init } = request(query);
      const p = positionIn(await getJson(url, { fetchImpl, sleep, deadline, now, init, tries }), routes);
      if (p.ok) Object.assign(row, { ok: true, position: p.position });
      else row.reason = p.reason;
    } catch (e) { row.reason = reasonOf(e); }
    failures = row.ok ? 0 : failures + 1;
    out.push(row);
    await sleep(pauseMs);
  }
  return out;
}

/** Counts and reason classes for the job summary, never a query or a position. */
export const coverageLine = (source, rows) => `${source === "first" ? "First" : "Second"} search. ${coverage(rows)}`;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** One run: read, record, decide. Returns what main() writes. */
export async function run({ env = process.env, prevText = null, fetchImpl = fetch, sleep = realSleep, now = Date.now } = {}) {
  const key = env.BAZAAR_RANK_RECORD_KEY || "";
  const prev = key && prevText ? open(prevText, key) : null;
  const out = { status: "unmeasured", drop: "unknown", unread: "unknown", catalog: "unknown", record: null, coverage: "Rank queries measured: none (our own catalog could not be read).\n", compared: !!prev, keyed: !!key };
  const at = new Date(now()).toISOString();
  // Kept even when nothing was measured: a catalog that stays unreadable pages.
  const blind = () => {
    if (!key) return out;
    const record = nextRecord(prev, null, at);
    return Object.assign(out, { catalog: catalogWord(record), record: seal(record, key) });
  };
  let routes;
  try { routes = ourRoutes((await getJson(`${env.BASE_URL || `https://${OUR_HOST}`}/api/pricing`, { fetchImpl, sleep, now })).endpoints); } catch { return blind(); }
  if (!routes.size) return blind();
  const readings = {};
  const searches = sourcesFor(env), sources = Object.keys(searches);
  for (const [source, request] of Object.entries(searches)) {
    if (source === "second" && !secondAllowed(env, prev, at)) continue;
    readings[source] = await measureRanks(RANK_QUERIES, routes, { request, fetchImpl, sleep, now, deadline: now() + SOURCE_DEADLINE_MS, ...(source === "second" ? { tries: 1 } : {}) });
  }
  const asked = Object.keys(readings);
  out.coverage = asked.map((s) => coverageLine(s, readings[s])).join("");
  if (asked.some((s) => readings[s].some((r) => r.ok))) out.status = "measured";
  if (!key) return out;
  const record = nextRecord(prev, readings, at);
  out.drop = dropWord(record, sources);
  out.unread = unreadWord(record, sources);
  out.catalog = catalogWord(record);
  out.record = seal(record, key);
  return out;
}

async function main() {
  const readPath = arg("--read");
  if (readPath) {
    const key = process.env.BAZAAR_RANK_RECORD_KEY || "";
    const rec = key && existsSync(readPath) ? open(readFileSync(readPath, "utf8"), key) : null;
    if (!rec) { console.error("the record could not be opened with this key"); process.exit(1); }
    const last = rec.days[daysOf(rec).at(-1)] || {};
    console.log(JSON.stringify({ ...rec, findings: findings(rec, Object.keys(last)) }, null, 2));
    return;
  }
  const outDir = arg("--out") || "bazaar-rank-record-out";
  const prevPath = arg("--prev");
  mkdirSync(outDir, { recursive: true });
  const r = await run({ prevText: prevPath && existsSync(prevPath) ? readFileSync(prevPath, "utf8") : null });
  writeFileSync(join(outDir, "status.txt"), `${r.status}\n`);
  writeFileSync(join(outDir, "drop.txt"), `${r.drop}\n`);
  writeFileSync(join(outDir, "unread.txt"), `${r.unread}\n`);
  writeFileSync(join(outDir, "catalog.txt"), `${r.catalog}\n`);
  writeFileSync(join(outDir, "coverage.md"), r.coverage);
  if (r.record) writeFileSync(join(outDir, "record.enc"), `${r.record}\n`);
  console.log(`listing rank record: ${r.status}, ${r.keyed ? (r.compared ? "compared with the kept record" : "no kept record to compare") : "no key: nothing kept"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("listing rank record failed"); process.exit(1); });
}
