#!/usr/bin/env node
// Checks that our own listing answers our own queries, twice a week.
//
// For each of our queries, one GET to the CDP discovery search
// (GET /v2/x402/discovery/search, unauthenticated, at most 20 resources)
// asks one question: does any route of ours come back? A second GET with
// urlSubstring=<our host> tells whether our listing matches the query at all,
// which separates "our metadata does not match" from "our routes match but do
// not come back", two different fixes on our side.
//
// The query list: QUERY_TOTAL (18) fixed queries. First the eight discovery
// queries our placement study read, in its order (web search, scrape url to
// markdown, pdf to markdown, weather, crypto price, llm chat completion,
// x tweet search, wallet portfolio), then ten more (DEMAND_FIXED: the three weather
// queries, then tools of the public `topTools` call ranking on /api/stats and
// the most-polled perp tools the repeat-use list records,
// src/repeat-use-tools.js, each phrased as its catalog name). A query whose tool the catalog no longer lists
// is skipped.
//
// Nothing about the search itself is kept, printed or published: no position,
// no count, no other resource. Each row is reduced to "ours or not" (our exact
// host AND a path our /api/pricing lists), each query to present / absent /
// unreadable, and only the names of OUR absent queries reach the one issue.
// A query the search cannot answer is recorded in this run's own status as
// not measured; it never pages. An absence usually ends by itself, so a query
// opens the issue only once it has been absent for 7 days (scripts/lib/lag-wait.js);
// the one thing kept between runs is when each query of ours that is absent now
// was first read absent.
//
// The pure parts (query list, ours check, reply reading, issue lines and the
// issue action) are exported and tested by scripts/test-bazaar-rank-monitor.js;
// main() is the thin fetcher the workflow runs. Spends nothing, needs
// no key.
//
//   node scripts/bazaar-rank-monitor.js --issue-body open-issue.md --state .bazaar-rank/state.json --out out/
//     writes out/waiting.md (queries absent for less than 7 days), out/status.txt ("measured" or "unmeasured"), out/action.txt
//     ("none", "open", "update" or "close"), out/body.md (the issue body) and
//     out/coverage.md (for the job summary: how many queries were measured
//     and the reason class that left each other one unmeasured).
//     Prints nothing about the results.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { lagWait, waitingSummary } from "./lib/lag-wait.js";
import { readState, writeState } from "./lib/weekly-read.js";

export const SEARCH_URL = "https://api.cdp.coinbase.com/platform/v2/x402/discovery/search";
export const SEARCH_LIMIT = 20; // the endpoint's maximum
export const OUR_HOST = "agent402.tools";
// What the listing checks send as their User-Agent: our name and the page that
// says who we are and how to reach us.
export const LISTING_CHECK_UA = "Agent402-Listing-Check/1.0 (+https://agent402.tools/crawler)";
// The fixed flagship queries. `slug` is the tool's catalog slug, read only so
// the demand list does not repeat a flagship.
// The study's eight queries, in its order, each with the route that should answer it.
export const STUDY_QUERIES = Object.freeze([
  Object.freeze({ query: "web search", slug: "search" }),
  Object.freeze({ query: "scrape url to markdown", slug: "extract" }),
  Object.freeze({ query: "pdf to markdown", slug: "pdf-to-markdown" }),
  Object.freeze({ query: "weather", slug: "weather-current" }),
  Object.freeze({ query: "crypto price", slug: "crypto-price" }),
  Object.freeze({ query: "llm chat completion", slug: "v1-chat-metered" }),
  // Asked by the product's current name (2026-12-15; it was "twitter").
  Object.freeze({ query: "x tweet search", slug: "x-search-recent" }),
  Object.freeze({ query: "wallet portfolio", slug: "wallet-positions" }),
]);
// The other ten, in order: the three weather queries (weather is the headline
// feature), then five from our own demand evidence (read 2026-12-12): the
// /api/stats topTools ranking (raw call volume) minus the study's tools
// (v1-chat-metered), a tool the catalog does not list (stock-history) and the
// encoding utilities (hash, uuid, base64); then the two perp routes buyers
// poll most that the ranking does not show, from the repeat-use list. Each
// demand query is the tool's catalog name as queryFromName phrases it.
export const DEMAND_FIXED = Object.freeze([
  Object.freeze({ query: "weather forecast", slug: "weather-daily" }),
  Object.freeze({ query: "historical weather", slug: "weather-history" }),
  Object.freeze({ query: "weather probability", slug: "weather-probability" }),
  Object.freeze({ query: "unit convert", slug: "unit-convert" }),
  Object.freeze({ query: "perp premium and predicted funding", slug: "perp-basis" }),
  Object.freeze({ query: "perp funding rate and history", slug: "perp-funding" }),
  Object.freeze({ query: "onchain sql", slug: "onchain-sql" }),
  Object.freeze({ query: "typed judgment", slug: "judge" }),
  Object.freeze({ query: "perp open interest", slug: "perp-open-interest" }),
  Object.freeze({ query: "perp order book", slug: "perp-orderbook" }),
]);
export const FLAGSHIPS = Object.freeze([...STUDY_QUERIES, ...DEMAND_FIXED]);
// Queries this list asked before and no longer asks. A line for one in the
// open issue is dropped (keepUnmeasured): it is never measured again, so it
// could never clear and would hold the issue open.
export const RETIRED_QUERIES = Object.freeze(["twitter"]);
export const QUERY_TOTAL = 18;

// Fetch budget. Only a 5xx, a timeout or a network error is retried; a 4xx is
// final. The run stops starting fetches at RUN_DEADLINE_MS, so its worst case
// (WORST_CASE_MS) fits the workflow's timeout-minutes with room for setup.
export const FETCH_TRIES = 2;
export const FETCH_TIMEOUT_MS = 10_000;
export const RETRY_WAIT_MS = 2_000;
export const PAUSE_MS = 1_000;
export const RUN_DEADLINE_MS = 8 * 60_000;
// The deadline is checked before each fetch, so the last fetch that starts
// can still run its full retry ladder past it.
export const WORST_CASE_MS = RUN_DEADLINE_MS + FETCH_TRIES * FETCH_TIMEOUT_MS + (FETCH_TRIES - 1) * RETRY_WAIT_MS + PAUSE_MS;

// A catalog name as a buyer would type it: lower case, without a trailing
// parenthetical or a " - qualifier", punctuation folded to spaces.
export function queryFromName(name) {
  let s = String(name || "").toLowerCase();
  s = s.replace(/\s+-\s+.*$/, "").replace(/\s*\([^)]*\)\s*$/, "");
  s = s.replace(/[^a-z0-9]+/g, " ").trim();
  return s.slice(0, 120);
}

// The fixed queries, in order, each whose tool the catalog lists (a retired
// or hidden tool's query is skipped, so its line in an open issue stays until
// it is measured again or the issue closes on the rest).
export function buildQueries(endpoints) {
  const listed = new Set((endpoints || []).filter((e) => e && e.slug).map((e) => e.slug));
  return FLAGSHIPS.filter((f) => listed.has(f.slug)).map((f) => ({ query: f.query, slug: f.slug, flagship: true }));
}

// The set of paths our catalog serves, from /api/pricing endpoints[].path.
export function ourRoutes(endpoints) {
  return new Set((endpoints || []).map((e) => e && e.path).filter((p) => typeof p === "string" && p.startsWith("/")));
}

// A resource is ours only when its host is exactly ours AND its path is one
// our catalog lists. Another seller can put our host in a path or a
// look-alike host in a URL; neither counts.
export function isOurs(resource, routes, host = OUR_HOST) {
  try {
    const u = new URL(String(resource));
    return u.protocol === "https:" && u.hostname === host && !u.username && !u.password && routes.has(u.pathname);
  } catch { return false; }
}

// One search reply read as "is any route of ours in it". A reply without a
// resources array is unreadable. A reply flagged partialResults proves a
// presence (a route of ours in it is there) but never an absence, so one
// with none of ours is unreadable (not absent).
// An unreadable reply names its class (reason), never anything it held.
export function readReply(body, routes, host = OUR_HOST) {
  if (!body || typeof body !== "object" || !Array.isArray(body.resources)) return { ok: false, reason: "reply without resources" };
  const ours = body.resources.some((r) => isOurs(r && r.resource, routes, host));
  if (body.partialResults === true && !ours) return { ok: false, reason: "partial reply" };
  return { ok: true, ours };
}

// Why a fetch failed, as one of a few fixed classes (getJson's own error
// words): the run's summary names how many queries each class left
// unmeasured, so a partly measured week is visible and a failing read says
// why. Nothing of a reply is in a class.
const FETCH_REASONS = /^(HTTP [1-5]\d\d|timeout|unreachable|deadline)$/;
export function reasonOf(err) {
  const m = String(err?.message || "");
  return FETCH_REASONS.test(m) ? m : "unreadable";
}

// The run's coverage: how many of its queries were measured and, for the
// rest, how many each reason class left unmeasured. Written to the job
// summary only (out/coverage.md); never to the issue.
export function coverage(rows) {
  const read = rows.filter((r) => r.ok).length;
  const by = new Map();
  for (const r of rows) if (!r.ok) by.set(r.reason || "unreadable", (by.get(r.reason || "unreadable") || 0) + 1);
  const parts = [...by.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k} (${n})`);
  return `Queries measured: ${read} of ${rows.length}.${parts.length ? ` Not measured: ${parts.join(", ")}.` : ""}\n`;
}

// The acknowledge list: a comma list of query texts that do not page.
export function parseAck(raw) {
  return new Set(String(raw || "").split(",").map((s) => s.trim().toLowerCase().replace(/\s+/g, " ")).filter(Boolean));
}

const LINE_PREFIX = "- Absent: ";
const KIND = { unmatched: "our listing does not match this query", outranked: "our listing matches this query but none of our routes comes back" };

// The issue's reason lines: one per absent query of ours that is not
// acknowledged, sorted, in fixed words, plus the set of queries this run
// measured. A query that could not be read is left out of both, so an open
// issue keeps its line (keepUnmeasured) and one unreadable query never blinds
// the others. Status "unmeasured" when no query could be read (the run then
// changes nothing).
export function decide(rows, ack = new Set()) {
  const read = rows.filter((r) => r.ok);
  if (!read.length) return { status: "unmeasured", lines: [], measured: new Set() };
  const lines = read
    .filter((r) => !r.present && !ack.has(r.query))
    .map((r) => `${LINE_PREFIX}${r.query} (${r.matches ? KIND.outranked : KIND.unmatched})`)
    .sort();
  return { status: "measured", lines, measured: new Set(read.map((r) => r.query)) };
}

// The query text of one reason line, or "" when the line is not one of ours.
export function queryOfLine(line) {
  const s = String(line || "");
  if (!s.startsWith(LINE_PREFIX)) return "";
  const rest = s.slice(LINE_PREFIX.length);
  for (const k of Object.values(KIND)) {
    const tail = ` (${k})`;
    if (rest.endsWith(tail)) return rest.slice(0, -tail.length);
  }
  return "";
}

// Only a query measured this run can clear its line. A line in the open
// issue whose query this run did not measure (its tool left the catalog, or
// its read failed) is kept as it is, unless its query is acknowledged or
// retired (RETIRED_QUERIES).
export function keepUnmeasured(result, openBody, ack = new Set()) {
  if (result.status !== "measured" || openBody == null) return result;
  const measured = result.measured || new Set();
  const kept = linesFromBody(openBody).filter((l) => {
    const q = queryOfLine(l);
    return q && !measured.has(q) && !ack.has(q) && !RETIRED_QUERIES.includes(q);
  });
  return { ...result, lines: [...new Set([...result.lines, ...kept])].sort() };
}

// A query the open issue does not list yet waits 7 days from its first absent
// reading. One this run did not measure keeps its time. Returns the result
// with the waiting lines taken out, the new state and what waits.
export function holdNew(result, openBody, state, now = Date.now()) {
  const prev = state?.absentSince && typeof state.absentSince === "object" ? state.absentSince : {};
  if (result.status !== "measured") return { result, state: { absentSince: prev }, waiting: [] };
  const open = new Set(linesFromBody(openBody).map(queryOfLine));
  const lag = lagWait(prev, result.lines.map(queryOfLine), { now });
  const held = new Set(lag.waiting.map((w) => w.key).filter((q) => !open.has(q)));
  const absentSince = { ...lag.since };
  for (const [q, at] of Object.entries(prev)) if (!result.measured.has(q) && !Object.hasOwn(absentSince, q)) absentSince[q] = at;
  return { result: { ...result, lines: result.lines.filter((l) => !held.has(queryOfLine(l))) }, state: { absentSince }, waiting: lag.waiting.filter((w) => held.has(w.key)) };
}

export function issueBody(lines, runUrl) {
  return [
    "A scheduled check of our own listing (scripts/bazaar-rank-monitor.js) found these queries of ours that have returned none of our routes in the discovery search for a week. To stop a known one from opening this issue, add its query text to the repository variable BAZAAR_RANK_ACK (comma list). Closes when none is left.",
    "",
    ...lines,
    "",
    `Run: ${runUrl}`,
  ].join("\n") + "\n";
}

// The reason lines an open issue's body carries.
export function linesFromBody(body) {
  return String(body || "").split(/\r?\n/).filter((l) => l.startsWith(LINE_PREFIX)).sort();
}

// What the workflow does with the one issue. Nothing on an unmeasured run;
// open when a reason appears, update (edit body + comment) only when the set
// of reasons changes, close when none is left.
export function issueAction({ status, lines }, openBody) {
  if (status !== "measured") return "none";
  const open = openBody != null;
  if (!lines.length) return open ? "close" : "none";
  if (!open) return "open";
  const before = linesFromBody(openBody);
  return before.length === lines.length && before.every((l, i) => l === lines[i]) ? "none" : "update";
}

// ---------------------------------------------------------------- fetcher
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function getJson(url, { fetchImpl = fetch, sleep = realSleep, deadline = Infinity, now = Date.now, init = {}, tries = FETCH_TRIES } = {}) {
  let last = "unreachable";
  for (let i = 0; i < tries; i++) {
    if (now() >= deadline) throw new Error("deadline");
    let retry = true;
    try {
      const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "application/json", "user-agent": LISTING_CHECK_UA, ...(init.headers || {}) } });
      if (r.ok) return await r.json();
      last = `HTTP ${r.status}`;
      retry = r.status >= 500;
    } catch (e) { last = e?.name === "TimeoutError" ? "timeout" : "unreachable"; }
    if (!retry) break;
    if (i < tries - 1) await sleep(RETRY_WAIT_MS);
  }
  throw new Error(last);
}

const searchUrl = (query, extra = {}) => {
  const u = new URL(SEARCH_URL);
  u.searchParams.set("query", query);
  u.searchParams.set("limit", String(SEARCH_LIMIT));
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  return u.href;
};

export async function measure(queries, routes, { fetchImpl = fetch, sleep = realSleep, deadline = Infinity, now = Date.now, pauseMs = PAUSE_MS } = {}) {
  const opts = { fetchImpl, sleep, deadline, now };
  const out = [];
  for (const q of queries) {
    const row = { query: q.query, flagship: q.flagship, ok: false };
    try {
      const open = readReply(await getJson(searchUrl(q.query), opts), routes);
      if (open.ok && open.ours) Object.assign(row, { ok: true, present: true });
      else if (open.ok) {
        await sleep(pauseMs);
        const mine = readReply(await getJson(searchUrl(q.query, { urlSubstring: OUR_HOST }), opts), routes);
        if (mine.ok) Object.assign(row, { ok: true, present: false, matches: mine.ours });
        else row.reason = mine.reason;
      } else row.reason = open.reason;
    } catch (e) { row.reason = reasonOf(e); }
    out.push(row);
    await sleep(pauseMs);
  }
  return out;
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const started = Date.now();
  const deadline = started + RUN_DEADLINE_MS;
  const base = process.env.BASE_URL || `https://${OUR_HOST}`;
  const outDir = arg("--out") || "bazaar-rank-out";
  const bodyPath = arg("--issue-body");
  const openBody = bodyPath && existsSync(bodyPath) ? readFileSync(bodyPath, "utf8") : null;
  const runUrl = process.env.RUN_URL || "";
  mkdirSync(outDir, { recursive: true });
  let result = { status: "unmeasured", lines: [], measured: new Set() };
  let covered = "Queries measured: none (our own catalog could not be read).\n";
  try {
    const pricing = await getJson(`${base}/api/pricing`, { deadline });
    const routes = ourRoutes(pricing.endpoints);
    if (routes.size) {
      const ack = parseAck(process.env.BAZAAR_RANK_ACK);
      const rows = await measure(buildQueries(pricing.endpoints), routes, { deadline });
      covered = coverage(rows);
      result = keepUnmeasured(decide(rows, ack), openBody, ack);
    }
  } catch { /* our own catalog could not be read: unmeasured */ }
  const stateFile = arg("--state");
  const held = holdNew(result, openBody, stateFile ? readState(stateFile) : null);
  result = held.result;
  if (stateFile) writeState(stateFile, held.state);
  writeFileSync(join(outDir, "waiting.md"), waitingSummary(held.waiting));
  const action = issueAction(result, openBody);
  writeFileSync(join(outDir, "status.txt"), result.status + "\n");
  writeFileSync(join(outDir, "action.txt"), action + "\n");
  writeFileSync(join(outDir, "body.md"), issueBody(result.lines, runUrl));
  writeFileSync(join(outDir, "coverage.md"), covered);
  console.log(`bazaar listing check: ${result.status}, issue action ${action}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("bazaar listing check failed"); process.exit(1); });
}
