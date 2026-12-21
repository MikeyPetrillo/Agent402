#!/usr/bin/env node
// Protocol drift, once a day (read only).
//
// A buyer once met a required x402 extension our router did not send; nothing
// of ours watched the protocols for new extensions, schemes or releases. This
// reads, with public unauthenticated reads (or the job's GITHUB_TOKEN):
//
//   - the x402 specification folder: the newest "x402-specification-vN" file
//     against the version we state (STATED_X402_VERSION), and the names under
//     its extensions and schemes folders;
//   - the latest release of the MPP client library's repository;
//   - the npm "latest" dist-tag of every x402 SDK package and the MPP library
//     our package.json pins;
//   - the published security advisories that name the installed version of one
//     of those packages (package-lock.json).
//
// An advisory that names a pin pages at once, once per advisory: it never
// waits. It pages when an item is NEW since the last run: a spec version above ours
// not seen before, or an extension or scheme name the last run did not list
// (on a first run with no state, names are a baseline). A release above our
// pin only lags: it pages once our pin has been behind for 7 days
// (scripts/lib/lag-wait.js; newer releases meanwhile do not restart the
// wait, a raised pin does), once per release, and is named in the run summary
// until then. The run is daily so the cache that holds the wait is never idle
// long enough for GitHub to drop it. A source that cannot be read is "not
// measured"; three such runs in a row page. "close" when every source was
// read, every pin equals its latest release and the spec version is ours.
// Names and versions go to this job's log only; the issue carries the fixed
// text and run link.
//
//   node scripts/protocol-drift.js --state .protocol-drift/state.json --out out
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createBudget, boundedGet, readState, writeState, UNREAD_PAGE_AFTER } from "./lib/weekly-read.js";
import { maxOf } from "./lib/spread-safe.js";
import { lagWait, waitingSummary } from "./lib/lag-wait.js";

// The x402 protocol version our 402s, docs and accept-output-schema state.
export const STATED_X402_VERSION = 2;
export const X402_REPO = "coinbase/x402";
export const MPP_LIBRARY_REPO = "wevm/mppx";
export const GITHUB_API = "https://api.github.com";
export const NPM_REGISTRY = "https://registry.npmjs.org";
export const PER_HOST_READS = 12;
export const TOTAL_READS = 24;
const ROOT = new URL("..", import.meta.url);

/** The pins: { name: version } for @x402/* and mppx in package.json. */
export function pinsOf(pkg) {
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.optionalDependencies || {}) };
  const out = {};
  for (const [name, spec] of Object.entries(deps)) {
    if (!/^@x402\/[a-z0-9-]+$/.test(name) && name !== "mppx") continue;
    const v = String(spec).replace(/^[\^~=v]+/, "");
    if (/^\d+\.\d+\.\d+/.test(v)) out[name] = v;
  }
  return out;
}

/** The version of each pin that is installed, from package-lock.json: a range
 *  in package.json names only the lowest. The pin itself where the lock has none. */
export function installedOf(pins, lock) {
  const out = {};
  for (const [name, pin] of Object.entries(pins)) {
    const v = lock?.packages?.[`node_modules/${name}`]?.version;
    out[name] = typeof v === "string" && /^\d+\.\d+\.\d+[\w.+-]*$/.test(v) ? v : pin;
  }
  return out;
}

/** -1, 0 or 1 comparing two x.y.z versions (a prerelease sorts below its release). */
export function compareVersions(a, b) {
  const pa = String(a).split(/[-+]/)[0].split(".").map(Number), pb = String(b).split(/[-+]/)[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  const ra = /-/.test(String(a).split("+")[0]), rb = /-/.test(String(b).split("+")[0]);
  return ra === rb ? 0 : ra ? -1 : 1;
}

// The abbreviated document npm's own client reads (scoped names with an encoded
// slash); its dist-tags.latest is the release `npm install` takes.
const npmUrl = (name) => `${NPM_REGISTRY}/${name.replace("/", "%2f")}`;
const NPM_ACCEPT = "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8";
const contentsUrl = (repo, path) => `${GITHUB_API}/repos/${repo}/contents/${path}`;

/** The reads this run makes: [{ key, url, kind }]. */
export function plan(pins, installed = pins) {
  const reads = [
    { key: "x402-spec", url: contentsUrl(X402_REPO, "specs"), kind: "dir" },
    { key: "x402-extensions", url: contentsUrl(X402_REPO, "specs/extensions"), kind: "dir" },
    { key: "x402-schemes", url: contentsUrl(X402_REPO, "specs/schemes"), kind: "dir" },
    { key: "mpp-library-release", url: `${GITHUB_API}/repos/${MPP_LIBRARY_REPO}/releases/latest`, kind: "release" },
  ];
  const pinned = Object.entries(installed).sort().map(([n, v]) => `${n}@${v}`);
  if (pinned.length) reads.push({ key: "advisories", url: `${GITHUB_API}/advisories?ecosystem=npm&per_page=100&affects=${encodeURIComponent(pinned.join(","))}`, kind: "advisories" });
  for (const name of Object.keys(pins).sort()) reads.push({ key: `npm:${name}`, url: npmUrl(name), kind: "npm" });
  return reads;
}

/** One answer reduced to a value: a sorted name list, a release tag or a version; null when it does not read. */
export function valueOf(kind, text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  if (kind === "dir") return Array.isArray(doc) ? doc.map((e) => String(e?.name || "")).filter((n) => /^[\w.@-]{1,120}$/.test(n)).sort() : null;
  if (kind === "advisories") return Array.isArray(doc) ? doc.filter((a) => !a?.withdrawn_at).map((a) => String(a?.ghsa_id || "")).filter((id) => /^GHSA(-[a-z0-9]{4}){3}$/.test(id)).sort() : null;
  if (kind === "release") return typeof doc?.tag_name === "string" && doc.tag_name.length <= 120 ? doc.tag_name : null;
  if (kind === "npm") { const v = doc?.["dist-tags"]?.latest; return typeof v === "string" && /^\d+\.\d+\.\d+[\w.+-]*$/.test(v) ? v : null; }
  return null;
}

export const specVersionOf = (names) => Math.max(0, maxOf((names || []).map((n) => Number(/^x402-specification-v(\d+)\.md$/.exec(n)?.[1] || 0))));

/**
 * reads: { key: value | null }. Returns { state, findings, waiting, decision, lines }.
 */
export function compare({ pins, values, previous, now = Date.now() }) {
  const prev = previous?.sources && typeof previous.sources === "object" ? previous.sources : null;
  const state = { version: 1, at: now, sources: {}, lagSince: {}, paged: {} };
  const behind = []; // [{ key, release, text }]: our pin behind a release
  const prevLag = previous?.lagSince && typeof previous.lagSince === "object" ? previous.lagSince : {};
  const prevPaged = previous?.paged && typeof previous.paged === "object" ? previous.paged : {};
  const findings = [];
  const lines = [];
  let pageUnread = false, allRead = true, lagging = false;
  for (const [key, value] of Object.entries(values)) {
    const p = prev?.[key];
    if (value == null) {
      allRead = false;
      const unread = (p?.unread || 0) + 1;
      state.sources[key] = { value: p?.value ?? null, unread };
      lines.push(`${key}: not measured, ${unread} run(s) in a row`);
      // An unreadable source neither ends nor restarts its wait.
      for (const [k, v] of Object.entries(prevLag)) if (k.startsWith(`${key} `)) state.lagSince[k] = v;
      for (const [k, v] of Object.entries(prevPaged)) if (k.startsWith(`${key} `)) state.paged[k] = v;
      if (unread >= UNREAD_PAGE_AFTER) pageUnread = true;
      continue;
    }
    state.sources[key] = { value, unread: 0 };
    const seen = p?.value;
    if (key.startsWith("npm:")) {
      const name = key.slice(4), pin = pins[name];
      const ahead = pin && compareVersions(value, pin) > 0;
      if (ahead) { lagging = true; behind.push({ key: `${key} ${pin}`, release: value, text: `${name}: release ${value} above our pin ${pin}` }); }
      lines.push(`${name}: pinned ${pin}, latest ${value}`);
    } else if (key === "advisories") {
      // Counted here, never named: `npm audit` names them to whoever works on it.
      const before = new Set(Array.isArray(seen) ? seen : []), fresh = value.filter((id) => !before.has(id));
      if (value.length) lagging = true;
      if (fresh.length) findings.push(`${fresh.length} published security advisory(ies) name a pinned version: run npm audit`);
      lines.push(`security advisories naming a pin: ${value.length}`);
    } else if (key === "x402-spec") {
      const v = specVersionOf(value);
      if (v > STATED_X402_VERSION) {
        lagging = true;
        if (specVersionOf(seen) !== v) findings.push(`x402 specification v${v} published; we state v${STATED_X402_VERSION}`);
      }
      lines.push(`x402 specification: newest v${v}, we state v${STATED_X402_VERSION}`);
    } else if (Array.isArray(value)) {
      const before = Array.isArray(seen) ? new Set(seen) : null;
      const added = before ? value.filter((n) => !before.has(n)) : [];
      const removed = before ? [...before].filter((n) => !value.includes(n)) : [];
      if (added.length) findings.push(`${key}: new ${added.join(", ")}`);
      lines.push(`${key}: ${value.length} name(s)${before ? `, ${added.length} new, ${removed.length} removed${removed.length ? ` (${removed.join(", ")})` : ""}` : ", baseline"}`);
    } else {
      // The library's release tag: our pin of the same package says whether we lag it.
      const released = /^mppx@(\d+\.\d+\.\d+[\w.+-]*)$/.exec(String(value))?.[1];
      if (released && pins.mppx) {
        if (compareVersions(released, pins.mppx) > 0) { lagging = true; behind.push({ key: `${key} ${pins.mppx}`, release: value, text: `${key}: ${value} above our pin ${pins.mppx}` }); }
      } else if (p && seen !== value) findings.push(`${key}: ${value} (last run ${seen ?? "none"})`);
      lines.push(`${key}: ${value}${p ? "" : " (baseline)"}`);
    }
  }
  const lag = lagWait(prevLag, behind.map((b) => b.key), { now });
  Object.assign(state.lagSince, lag.since);
  for (const b of behind) {
    if (!lag.due.includes(b.key)) continue;
    state.paged[b.key] = b.release;
    if (prevPaged[b.key] !== b.release) findings.push(b.text);
  }
  const waiting = lag.waiting.map((w) => ({ ...w, text: behind.find((b) => b.key === w.key).text }));
  for (const w of waiting) lines.push(`  waiting since ${w.since}: ${w.text}`);
  for (const f of findings) lines.push(`  finding: ${f}`);
  const decision = findings.length || pageUnread ? "page" : allRead && !lagging ? "close" : "none";
  return { state, findings, waiting, decision, lines };
}

export async function run({ pins, installed = pins, previous, fetchImpl = fetch, now = Date.now(), token = "", log = console.log } = {}) {
  const budget = createBudget({ perHost: PER_HOST_READS, total: TOTAL_READS });
  const values = {};
  for (const r of plan(pins, installed)) {
    const gh = r.url.startsWith(GITHUB_API);
    const headers = gh ? { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(token ? { authorization: `Bearer ${token}` } : {}) } : { accept: NPM_ACCEPT };
    const res = await boundedGet(r.url, { budget, fetchImpl, headers, maxBytes: r.kind === "npm" ? 8_000_000 : 1_000_000 });
    values[r.key] = res.ok ? valueOf(r.kind, res.text) : null;
    if (!res.ok) log(`${r.key}: ${res.reason}`);
  }
  const out = compare({ pins, values, previous, now });
  for (const l of out.lines) log(l);
  log(`protocol-drift: ${out.findings.length} finding(s), ${budget.total} read(s); decision ${out.decision}`);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] || d : d; };
  const stateFile = arg("--state", ".protocol-drift/state.json");
  const outDir = arg("--out", "out");
  const pins = pinsOf(JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")));
  const installed = installedOf(pins, JSON.parse(readFileSync(new URL("package-lock.json", ROOT), "utf8")));
  const res = await run({ pins, installed, previous: readState(stateFile), token: process.env.GITHUB_TOKEN || "" });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "decision.txt"), `${res.decision}\n`);
  const waits = waitingSummary(res.waiting);
  if (waits) writeFileSync(join(outDir, "waiting.md"), waits);
  writeState(stateFile, res.state);
}
