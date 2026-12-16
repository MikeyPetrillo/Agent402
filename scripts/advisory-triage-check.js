#!/usr/bin/env node
// Repository security advisories left in "triage". A private vulnerability
// report waits on a maintainer to accept or close it; this check pages when one
// has waited longer than ADVISORY_TRIAGE_MAX_HOURS (default 24).
//
// Reads GET /repos/{owner}/{repo}/security-advisories?state=triage with the
// fine-grained ADVISORY_READ_TOKEN (Security advisories: read, this repository
// only); the built-in GITHUB_TOKEN cannot read advisories. Follows Link
// rel="next" pages on the same origin only, so the token never leaves it
// (scripts/lib/github-list-read.js, shared with dependabot-alert-check.js).
//
// The issue body is public (the heartbeat posts it in a public repo), so it is
// fixed text that points to the Security tab: no GHSA id, age, count, time or
// read error. Ids, ages, counts and the read error go to the job log only.
// Never a summary, description, severity, reporter or the token anywhere.
//
// Env:
//   ADVISORY_READ_TOKEN       the read token (missing = unreadable, never a pass)
//   GITHUB_REPOSITORY         owner/repo
//   GITHUB_API_URL            API base (Actions sets it; default api.github.com)
//   ADVISORY_TRIAGE_ACK       comma list of GHSA ids an operator acknowledged; they never page
//   ADVISORY_TRIAGE_MAX_HOURS age past which a triage advisory pages (default 24)
//   ADVISORY_BODY_FILE        where to write the fixed issue body (markdown), optional
//
// Exit: 0 none stale, 1 at least one stale (page), 2 unreadable (page).
import { readList } from "./lib/github-list-read.js";
import { writeFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const GHSA_RE = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/i;

export function parseAck(raw) {
  return new Set(String(raw || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

// Every advisory in triage, across pages (scripts/lib/github-list-read.js:
// same-origin pages only; a failure throws an Error with a short public .reason).
export function readTriage({ token, repo, apiBase = "https://api.github.com", fetchImpl = fetch, timeoutMs = 15000 }) {
  return readList({ token, repo, listPath: "security-advisories?state=triage&per_page=100", apiBase, fetchImpl, timeoutMs });
}

export function classify(advisories, { ack = new Set(), maxHours = 24, now = Date.now() } = {}) {
  const rows = [];
  for (const a of advisories) {
    if (!a || a.state !== "triage") continue; // a published, closed or draft answer is not triage
    const id = GHSA_RE.test(String(a.ghsa_id || "")) ? String(a.ghsa_id) : null;
    const created = Date.parse(a.created_at || "");
    const ageHours = Number.isFinite(created) ? Math.max(0, (now - created) / 3.6e6) : Infinity;
    rows.push({ id, ageHours, acked: id != null && ack.has(id.toLowerCase()) });
  }
  const stale = rows.filter((r) => !r.acked && r.ageHours > maxHours).sort((x, y) => y.ageHours - x.ageHours);
  return { triage: rows.length, acked: rows.filter((r) => r.acked).length, stale };
}

const fmtAge = (h) => (Number.isFinite(h) ? `${Math.floor(h)} h` : "age unknown");
const fmtId = (id) => id || "(id not in GHSA form)";

// Fixed text per state: the issue is public, and a repeat run posts nothing,
// so the body never needs to carry what changed.
export function bodyFor(state) {
  if (state === "unreadable") {
    return "The heartbeat could not read this repository's security advisories, so a report waiting in triage would go unseen. The read uses the ADVISORY_READ_TOKEN Actions secret: a fine-grained token on this repository with Security advisories read. Check that it is set and not expired; the heartbeat job log names the read error. Auto-closes on the next readable check.\n";
  }
  return "A private security report has been waiting in triage past the limit (repository variable ADVISORY_TRIAGE_MAX_HOURS). Accept, close or answer it in the repository's Security tab, under Security advisories. To stop one paging while it waits on the reporter, add its GHSA id to the repository variable ADVISORY_TRIAGE_ACK (comma list). The heartbeat job log lists what is waiting. Auto-closes when none is waiting.\n";
}

async function main() {
  const maxHours = Number(process.env.ADVISORY_TRIAGE_MAX_HOURS) > 0 ? Number(process.env.ADVISORY_TRIAGE_MAX_HOURS) : 24;
  const bodyFile = process.env.ADVISORY_BODY_FILE;
  let state, result, reason;
  try {
    const list = await readTriage({
      token: process.env.ADVISORY_READ_TOKEN,
      repo: process.env.GITHUB_REPOSITORY,
      apiBase: process.env.GITHUB_API_URL || "https://api.github.com",
    });
    result = classify(list, { ack: parseAck(process.env.ADVISORY_TRIAGE_ACK), maxHours });
    state = result.stale.length ? "stale" : "clear";
  } catch (e) {
    state = "unreadable";
    reason = e?.reason || "read failed";
  }
  if (state === "unreadable") {
    console.log(`advisory triage: UNREADABLE (${reason})`);
  } else {
    console.log(`advisory triage: ${state} (${result.triage} in triage, ${result.acked} acknowledged, ${result.stale.length} past ${maxHours} h)`);
    for (const r of result.stale) console.log(`  ${fmtId(r.id)} ${fmtAge(r.ageHours)}`);
  }
  if (bodyFile && state !== "clear") writeFileSync(bodyFile, bodyFor(state));
  process.exitCode = state === "clear" ? 0 : state === "stale" ? 1 : 2;
}

const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] || "")).href; } catch { return ""; } })();
if (import.meta.url === entry) main();
