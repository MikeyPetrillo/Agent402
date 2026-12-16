#!/usr/bin/env node
// Open critical and high Dependabot alerts left unfixed past a patch target.
// A known-vulnerable dependency waits on a maintainer to merge or make the
// fix; this check pages when an open critical alert has waited longer than
// DEPENDABOT_ALERT_MAX_HOURS (default 48), or an open high one longer than
// DEPENDABOT_HIGH_ALERT_MAX_HOURS (default 168, seven days). Age counts from
// the alert's own created_at: when the warning reached this repository.
//
// Reads GET /repos/{owner}/{repo}/dependabot/alerts?state=open&severity=critical,high
// with the fine-grained token in DEPENDABOT_READ_TOKEN (the heartbeat passes
// the ADVISORY_READ_TOKEN Actions secret, which needs Dependabot alerts: read
// on this repository); the built-in GITHUB_TOKEN cannot read Dependabot
// alerts. Follows Link rel="next" pages (cursor pagination) on the same
// origin only, so the token never leaves it (scripts/lib/github-list-read.js).
// The severity is read again here: a row the answer holds outside critical or
// high, or in another state, never pages.
//
// The issue is public, so it carries the fixed text scripts/check-issue.js
// posts: no alert number, GHSA id, package, severity, age or count. Alert
// numbers, GHSA ids and ages go to the job log only. Never a summary,
// description, package name, manifest path or the token anywhere.
//
// Env:
//   DEPENDABOT_READ_TOKEN             the read token (missing = unreadable, never a pass)
//   GITHUB_REPOSITORY                 owner/repo
//   GITHUB_API_URL                    API base (Actions sets it; default api.github.com)
//   DEPENDABOT_ALERT_ACK              comma list of GHSA ids or alert numbers an operator
//                                     acknowledged; they never page
//   DEPENDABOT_ALERT_MAX_HOURS        age past which an open critical alert pages (default 48)
//   DEPENDABOT_HIGH_ALERT_MAX_HOURS   age past which an open high alert pages (default 168)
//
// Exit: 0 none stale, 1 at least one stale (page), 2 unreadable (page).
import { readList } from "./lib/github-list-read.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const GHSA_RE = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/i;
export const DEFAULT_CRITICAL_MAX_HOURS = 48;
export const DEFAULT_HIGH_MAX_HOURS = 168;

// GHSA ids (any case) and alert numbers ("158" or "#158").
export function parseAck(raw) {
  return new Set(String(raw || "").split(",").map((s) => s.trim().toLowerCase().replace(/^#(?=\d+$)/, "")).filter(Boolean));
}

const hoursFrom = (raw, dflt) => (Number(raw) > 0 ? Number(raw) : dflt);

// Every open critical or high alert, across pages.
export function readAlerts({ token, repo, apiBase = "https://api.github.com", fetchImpl = fetch, timeoutMs = 15000 }) {
  return readList({ token, repo, listPath: "dependabot/alerts?state=open&severity=critical,high&per_page=100", apiBase, fetchImpl, timeoutMs });
}

const severityOf = (a) => String(a?.security_vulnerability?.severity || a?.security_advisory?.severity || "").toLowerCase();

export function classify(alerts, { ack = new Set(), criticalMaxHours = DEFAULT_CRITICAL_MAX_HOURS, highMaxHours = DEFAULT_HIGH_MAX_HOURS, now = Date.now() } = {}) {
  const rows = [];
  for (const a of alerts) {
    if (!a || a.state !== "open") continue; // a fixed, dismissed or auto-dismissed alert is done
    const severity = severityOf(a);
    if (severity !== "critical" && severity !== "high") continue;
    const id = GHSA_RE.test(String(a.security_advisory?.ghsa_id || "")) ? String(a.security_advisory.ghsa_id) : null;
    const number = Number.isSafeInteger(a.number) && a.number > 0 ? a.number : null;
    const created = Date.parse(a.created_at || "");
    const ageHours = Number.isFinite(created) ? Math.max(0, (now - created) / 3.6e6) : Infinity;
    const acked = (id != null && ack.has(id.toLowerCase())) || (number != null && ack.has(String(number)));
    const limit = severity === "critical" ? criticalMaxHours : highMaxHours;
    rows.push({ id, number, severity, ageHours, limit, acked });
  }
  const stale = rows.filter((r) => !r.acked && r.ageHours > r.limit).sort((x, y) => y.ageHours - x.ageHours);
  return {
    open: rows.length,
    critical: rows.filter((r) => r.severity === "critical").length,
    acked: rows.filter((r) => r.acked).length,
    stale,
  };
}

const fmtAge = (h) => (Number.isFinite(h) ? `${Math.floor(h)} h` : "age unknown");
const fmtRow = (r) => `${r.number != null ? `#${r.number}` : "(no alert number)"} ${r.id || "(id not in GHSA form)"} ${fmtAge(r.ageHours)} (limit ${r.limit} h)`;

async function main() {
  const criticalMaxHours = hoursFrom(process.env.DEPENDABOT_ALERT_MAX_HOURS, DEFAULT_CRITICAL_MAX_HOURS);
  const highMaxHours = hoursFrom(process.env.DEPENDABOT_HIGH_ALERT_MAX_HOURS, DEFAULT_HIGH_MAX_HOURS);
  let state, result, reason;
  try {
    const list = await readAlerts({
      token: process.env.DEPENDABOT_READ_TOKEN,
      repo: process.env.GITHUB_REPOSITORY,
      apiBase: process.env.GITHUB_API_URL || "https://api.github.com",
    });
    result = classify(list, { ack: parseAck(process.env.DEPENDABOT_ALERT_ACK), criticalMaxHours, highMaxHours });
    state = result.stale.length ? "stale" : "clear";
  } catch (e) {
    state = "unreadable";
    reason = e?.reason || "read failed";
  }
  if (state === "unreadable") {
    console.log(`dependency alerts: UNREADABLE (${reason})`);
  } else {
    console.log(`dependency alerts: ${state} (${result.open} open critical or high, ${result.critical} critical, ${result.acked} acknowledged, ${result.stale.length} past the limit; limits ${criticalMaxHours} h critical, ${highMaxHours} h high)`);
    for (const r of result.stale) console.log(`  ${fmtRow(r)}`);
  }
  process.exitCode = state === "clear" ? 0 : state === "stale" ? 1 : 2;
}

const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] || "")).href; } catch { return ""; } })();
if (import.meta.url === entry) main();
