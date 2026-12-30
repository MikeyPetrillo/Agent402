#!/usr/bin/env node
// Has every caller moved off the shared operator token? Read-only: two GETs,
// with the operator-read actor's token (docs/operator-actors.md), never the
// shared one (a read with the shared token would itself be a use of it).
//
//   OPERATOR_TOKEN_OPERATOR_READ=... node scripts/operator-legacy-check.js [--days 7]
//
// Reads, against TARGET_URL (default https://agent402.tools):
//   /__operator/access-record.json?actor=legacy   every read, write and
//       sign-in kept under the shared token or a browser session it opened
//   /api/gateway-status (operator view)           operatorLegacyToken: the
//       word, and when a serving process last took the shared token in a header
// Prints how many uses fall in the window (today and the days before it, UTC;
// --days, default 7, at most the record's 90), by route, and when the last
// one was. The record keeps a write's route and no route for a read, so reads
// are one line. Exit 0: none in the window. 1: the shared token was used.
// 2: the check could not be made (no token, a token whose rules do not open
// both reads, a record that could not be read whole). No token is printed.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { operatorTokenEnvName } from "./lib/operator-token.js";

export const LEGACY_CHECK_ACTOR = "operator-read";
/** The kinds that are a use of the shared token (or of a session it opened). */
export const LEGACY_USE_KINDS = Object.freeze(["read", "write", "sign-in"]);
const DAY_MS = 86_400_000;
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * What the two answers say. `record` is the access record's body for
 * actor=legacy, `word` the operator view's operatorLegacyToken. Returns
 * { uses, byRoute: [{ route, uses, last }], last, status, headerLast, lines, exit }.
 */
export function summarizeLegacyUse({ record, word, days = 7, now = Date.now() } = {}) {
  const since = utcDay(now - (days - 1) * DAY_MS);
  const lines = [];
  const status = typeof word?.status === "string" ? word.status : null;
  if (!record || !Array.isArray(record.rows) || !status) {
    return { uses: null, byRoute: [], last: null, status, headerLast: null, exit: 2, lines: ["operator-legacy-check: an answer was not the operator's view (is this the operator-read actor's token, with both reads in its rules?)"] };
  }
  const by = new Map();
  let uses = 0, last = 0;
  for (const r of record.rows) {
    if (r?.actor !== "legacy" || !LEGACY_USE_KINDS.includes(r.kind) || !(String(r.day) >= since)) continue;
    const n = Number(r.n) > 0 ? Math.floor(Number(r.n)) : 0;
    const at = Date.parse(r.last) || 0;
    const route = r.kind === "write" ? String(r.route || "a write (route not kept)") : r.kind === "read" ? "GET (reads: the record keeps no route for a read)" : "the sign-in form";
    const cur = by.get(route) || { route, uses: 0, last: 0 };
    cur.uses += n; cur.last = Math.max(cur.last, at);
    by.set(route, cur);
    uses += n; last = Math.max(last, at);
  }
  // The word's reading is one serving process's memory (it starts empty at a
  // restart) and counts header use only; a time inside the window is a use
  // even when no row has been written yet.
  const headerAt = Date.parse(word.legacyLastUsedAt || "") || 0;
  const headerInWindow = headerAt > 0 && utcDay(headerAt) >= since;
  const iso = (ms) => (ms ? new Date(ms).toISOString() : "never");
  const byRoute = [...by.values()].sort((a, b) => b.uses - a.uses || a.route.localeCompare(b.route)).map((r) => ({ route: r.route, uses: r.uses, last: iso(r.last) }));
  lines.push(`shared operator token: ${status}${Number.isFinite(word.actors) ? ` (${word.actors} actor token(s) configured)` : ""}`);
  lines.push(`window: ${since} to ${utcDay(now)} UTC (${days} day(s))`);
  lines.push(`uses of the shared token recorded: ${uses}`);
  for (const r of byRoute) lines.push(`  ${r.uses}  ${r.route}  last ${r.last}`);
  lines.push(`last recorded use: ${iso(last)}`);
  lines.push(`last header use this process has seen: ${iso(headerAt)}`);
  const whole = record.stored !== false && record.partial !== true;
  if (!whole) lines.push("the record could not be read whole (not stored, or more rows than one read returns): the count is a floor");
  const used = uses > 0 || headerInWindow;
  if (!used && whole) lines.push(status === "off" ? "none in the window; the shared token is already refused" : "none in the window; check that every scheduled workflow ran in it");
  return { uses, byRoute, last: last ? iso(last) : null, status, headerLast: headerAt ? iso(headerAt) : null, lines, exit: used ? 1 : whole ? 0 : 2 };
}

async function main() {
  const fail = (m) => { console.error(`operator-legacy-check: ${m}`); process.exit(2); };
  const i = process.argv.indexOf("--days");
  const days = i > 0 ? Number(process.argv[i + 1]) : 7;
  if (!Number.isInteger(days) || days < 1 || days > 90) fail("--days is a whole number from 1 to 90");
  const name = operatorTokenEnvName(LEGACY_CHECK_ACTOR);
  const token = String(process.env[name] || "").trim();
  if (!token) fail(`${name} is not set (the operator-read actor's token; the shared token is never read here)`);
  let base;
  try { base = new URL(process.env.TARGET_URL || "https://agent402.tools"); } catch { fail("TARGET_URL is not a URL"); }
  if (base.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(base.hostname)) fail("the token is sent over https only");
  const now = Date.now();
  const since = utcDay(now - (days - 1) * DAY_MS);
  // A redirect is refused: the token goes to the named server only.
  const read = async (path) => {
    let r;
    try { r = await fetch(new URL(path, base), { redirect: "error", headers: { "X-Operator-Token": token }, signal: AbortSignal.timeout(30_000) }); } catch (e) { fail(`could not reach ${base.host} (${e?.cause?.code || e?.name})`); }
    if (!r.ok) fail(`${path.split("?")[0]} answered ${r.status}${r.status === 404 ? " (is the token the operator-read actor's?)" : ""}`);
    return r.json().catch(() => null);
  };
  const record = await read(`/__operator/access-record.json?actor=legacy&since=${since}&limit=5000`);
  const status = await read("/api/gateway-status");
  const out = summarizeLegacyUse({ record, word: status?.operatorLegacyToken, days, now });
  for (const l of out.lines) (out.exit === 2 && out.uses === null ? console.error : console.log)(l);
  process.exit(out.exit);
}
// Run only as a script; the suite imports summarizeLegacyUse.
const isMain = (() => { try { return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main().catch(() => { console.error("operator-legacy-check: failed"); process.exit(2); });
