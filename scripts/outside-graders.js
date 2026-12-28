#!/usr/bin/env node
// What outside graders say about our listing, once a week (read only).
//
// Directories, registries and trust checkers publish verdicts on our origin
// (a check marked PASS, WARN or FAIL, a CAUTION, a score or a letter grade).
// Several reached us only when someone else read them. This reads each one's
// public page or JSON, reduces it to verdict items (a path or label and its
// level or score), and compares them with the last run's items:
//
//   - a NEW warn or fail (an item absent last run, or one whose level rose)
//     pages, and so does a score or letter grade that dropped;
//   - a grader that cannot be read, or yields no items, is "not measured";
//     three such runs in a row page;
//   - a grader seen for the first time (or whose address changed) is a
//     baseline and never pages.
//
// Which graders: the Actions secret OUTSIDE_GRADERS_JSON, a JSON array of
// { "label": "<short id>", "url": "https://...", "select": "<dot path>" }
// (select optional: the part of a JSON answer that holds the verdicts). The
// hosts are kept out of tracked files. Unset: nothing is read, nothing
// pages, and the run reports itself as not checked. Unparseable: the run pages, so a broken list is never silent.
//
// Budget: at most PER_HOST_READS reads of one host and TOTAL_READS in a run,
// one at a time, each bounded in time and bytes; redirects are not followed.
// No key, no payment, no write to any grader.
//
// The decision goes to out/decision.txt: "page", "close" (every grader
// measured and no item at warn or fail), "unchecked" (no grader is named, so
// nothing was read: the workflow ends that run as failed) or "none". Labels, items and levels
// go to this job's log only; the issue carries the fixed text and run link.
//
//   OUTSIDE_GRADERS_JSON=... node scripts/outside-graders.js --state .outside-graders/state.json --out out
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createBudget, boundedGet, readState, writeState, UNREAD_PAGE_AFTER } from "./lib/weekly-read.js";

export const PER_HOST_READS = 2;
export const TOTAL_READS = 20;
export const MAX_GRADERS = 15;
export const MAX_ITEMS = 500;
const LEVELS = Object.freeze({
  pass: 0, passed: 0, ok: 0, success: 0, succeeded: 0, valid: 0, safe: 0, green: 0, verified: 0,
  warn: 1, warning: 1, caution: 1, partial: 1, yellow: 1, degraded: 1,
  fail: 2, failed: 2, failure: 2, error: 2, invalid: 2, unsafe: 2, danger: 2, critical: 2, red: 2,
});
const LEVEL_NAMES = ["pass", "warn", "fail"];
const NAME_KEYS = ["id", "name", "check", "rule", "key", "code", "title", "test"];
const SCORE_KEY = /(score|grade|rating|rank|percent|points)$/i;
const LETTER = /^([A-F])([+-]?)$/;

/** A letter grade as a number (A+ highest), or null. */
export function letterScore(s) {
  const m = LETTER.exec(String(s).trim());
  if (!m) return null;
  return (5 - "ABCDEF".indexOf(m[1])) * 3 + (m[2] === "+" ? 1 : m[2] === "-" ? -1 : 0);
}

/** The grader list from the secret's text: { graders } or { error }. */
export function parseGraders(raw) {
  if (raw == null || String(raw).trim() === "") return { graders: [] };
  let list;
  try { list = JSON.parse(raw); } catch { return { error: "the grader list is not JSON" }; }
  if (!Array.isArray(list)) return { error: "the grader list is not an array" };
  if (list.length > MAX_GRADERS) return { error: `more than ${MAX_GRADERS} graders` };
  const seen = new Set();
  const graders = [];
  for (const g of list) {
    const label = String(g?.label || "");
    if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(label) || seen.has(label)) return { error: "a grader label is missing, malformed or repeated" };
    let url;
    try { url = new URL(String(g?.url || "")); } catch { return { error: `grader ${label}: the address does not parse` }; }
    if (url.protocol !== "https:") return { error: `grader ${label}: the address is not https` };
    const select = g?.select == null ? "" : String(g.select);
    if (select && !/^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/.test(select)) return { error: `grader ${label}: select is not a dot path` };
    seen.add(label);
    graders.push({ label, url: url.href, select });
  }
  return { graders };
}

const clip = (s, n = 160) => String(s).replace(/\s+/g, " ").trim().slice(0, n);

/** Verdict items from a parsed JSON answer: { "<path>": { v: level } | { s: score } }. */
export function itemsFromJson(doc, select = "") {
  let node = doc;
  if (select) for (const k of select.split(".")) node = node == null ? undefined : node[k];
  const items = {};
  let count = 0;
  const put = (path, val) => { if (count < MAX_ITEMS && !(path in items)) { items[path] = val; count++; } };
  const walk = (n, path, key, depth) => {
    if (count >= MAX_ITEMS || depth > 12) return;
    if (Array.isArray(n)) {
      n.slice(0, 1000).forEach((el, i) => {
        const name = el && typeof el === "object" ? NAME_KEYS.map((k) => el[k]).find((v) => typeof v === "string" && v.trim()) : undefined;
        walk(el, clip(`${path}[${name ? clip(name, 60) : i}]`), key, depth + 1);
      });
    } else if (n && typeof n === "object") {
      for (const [k, v] of Object.entries(n).slice(0, 1000)) walk(v, clip(`${path}.${k}`), k, depth + 1);
    } else if (typeof n === "string") {
      const word = n.trim().toLowerCase();
      if (Object.hasOwn(LEVELS, word)) put(path || ".", { v: LEVELS[word] });
      else if (SCORE_KEY.test(key || "") && letterScore(n) != null) put(path || ".", { s: letterScore(n) });
    } else if (typeof n === "number" && Number.isFinite(n) && SCORE_KEY.test(key || "")) put(path || ".", { s: n });
    else if (typeof n === "boolean" && /^(pass|passed|ok|valid|success)$/i.test(key || "")) put(path || ".", { v: n ? 0 : 2 });
  };
  walk(node, "", "", 0);
  return items;
}

/** Verdict items from a page: an upper-case PASS, WARN, FAIL or CAUTION and its line's label, and labeled scores. */
export function itemsFromText(html) {
  const text = String(html)
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|section|article|dt|dd)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  const items = {};
  let count = 0;
  const put = (k, v) => { if (count < MAX_ITEMS && !(k in items)) { items[k] = v; count++; } };
  for (const raw of text.split("\n").slice(0, 20_000)) {
    const line = raw.replace(/\s+/g, " ").trim().slice(0, 400);
    if (!line) continue;
    for (const m of line.matchAll(/\b(PASS(?:ED)?|WARN(?:ING)?|FAIL(?:ED)?|CAUTION)\b/g)) {
      const label = clip(line.slice(0, m.index).replace(/[\s:|\-–]+$/, ""), 80) || clip(line.slice(m.index + m[0].length), 80) || "(page)";
      put(`text:${label}`, { v: LEVELS[m[1].toLowerCase()] });
    }
    for (const m of line.matchAll(/\b(score|grade|rating)\b\s*[:=]?\s*(\d{1,3}(?:\.\d+)?|[A-F][+-]?)(?![\w.])/gi)) {
      const v = /\d/.test(m[2]) ? Number(m[2]) : letterScore(m[2]);
      if (v != null) put(`text:${m[1].toLowerCase()}#${clip(line.slice(0, m.index), 40) || "page"}`, { s: v });
    }
  }
  return items;
}

/** Items from one answer: JSON when it is JSON, else the page's text. */
export function itemsOf({ text, contentType = "" }, select = "") {
  const t = String(text || "").trim();
  if (/json/i.test(contentType) || /^[[{]/.test(t)) {
    try { return itemsFromJson(JSON.parse(t), select); } catch { /* not JSON after all: read it as text */ }
  }
  return itemsFromText(t);
}

const urlMark = (url) => createHash("sha256").update(url).digest("hex").slice(0, 12);

/**
 * Compares this run's reads with the previous state.
 * reads: { [label]: { ok: true, items } | { ok: false, reason } }
 * Returns { state, findings, unread, baseline, decision, lines }.
 */
export function compare({ graders, reads, previous, now = Date.now() }) {
  const prev = previous?.graders && typeof previous.graders === "object" ? previous.graders : {};
  const state = { version: 1, at: now, graders: {} };
  const findings = [];
  const lines = [];
  let measured = 0, pageUnread = false, anyBad = false;
  const baseline = [];
  for (const g of graders) {
    const p = prev[g.label] && prev[g.label].u === urlMark(g.url) ? prev[g.label] : null;
    const r = reads[g.label] || { ok: false, reason: "unread" };
    const items = r.ok ? r.items || {} : {};
    const n = Object.keys(items).length;
    if (!r.ok || n === 0) {
      const unread = (p?.unread || 0) + 1;
      state.graders[g.label] = { u: urlMark(g.url), items: p?.items || {}, unread, measuredAt: p?.measuredAt || null };
      lines.push(`${g.label}: not measured (${r.ok ? "no verdict items" : r.reason}), ${unread} run(s) in a row`);
      if (unread >= UNREAD_PAGE_AFTER) pageUnread = true;
      continue;
    }
    measured++;
    state.graders[g.label] = { u: urlMark(g.url), items, unread: 0, measuredAt: now };
    for (const v of Object.values(items)) if (v.v >= 1) anyBad = true;
    if (!p || !p.measuredAt) { baseline.push(g.label); lines.push(`${g.label}: baseline, ${n} item(s)`); continue; }
    const before = p.items || {};
    let found = 0;
    for (const [k, v] of Object.entries(items)) {
      const b = before[k];
      if (v.v != null && v.v >= 1 && (b?.v == null || b.v < v.v)) {
        findings.push({ label: g.label, item: k, kind: b?.v == null ? `new ${LEVEL_NAMES[v.v]}` : `${LEVEL_NAMES[b.v]} to ${LEVEL_NAMES[v.v]}` });
        found++;
      } else if (v.s != null && b?.s != null && v.s < b.s) {
        findings.push({ label: g.label, item: k, kind: `score ${b.s} to ${v.s}` });
        found++;
      }
    }
    lines.push(`${g.label}: measured, ${n} item(s), ${found} new finding(s)`);
  }
  for (const f of findings) lines.push(`  ${f.label}: ${f.kind}: ${f.item}`);
  const unread = graders.length - measured;
  const decision = findings.length || pageUnread ? "page" : graders.length && unread === 0 && !anyBad ? "close" : "none";
  return { state, findings, unread, baseline, decision, lines };
}

export async function run({ raw, previous, fetchImpl = fetch, now = Date.now(), log = console.log } = {}) {
  const parsed = parseGraders(raw);
  if (parsed.error) {
    log(`::error::outside-graders: ${parsed.error}`);
    return { decision: "page", state: previous, lines: [parsed.error] };
  }
  if (!parsed.graders.length) {
    log("::warning title=Not checked::outside-graders: NOT CHECKED. No grader list is set (OUTSIDE_GRADERS_JSON), so nothing was read");
    return { decision: "unchecked", state: previous, lines: [] };
  }
  const budget = createBudget({ perHost: PER_HOST_READS, total: TOTAL_READS });
  const reads = {};
  for (const g of parsed.graders) {
    const r = await boundedGet(g.url, { budget, fetchImpl });
    reads[g.label] = r.ok ? { ok: true, items: itemsOf(r, g.select) } : r;
  }
  const out = compare({ graders: parsed.graders, reads, previous, now });
  for (const l of out.lines) log(l);
  log(`outside-graders: ${parsed.graders.length - out.unread} measured, ${out.unread} not measured, ${out.findings.length} finding(s), ${budget.total} read(s); decision ${out.decision}`);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] || d : d; };
  const stateFile = arg("--state", ".outside-graders/state.json");
  const outDir = arg("--out", "out");
  const previous = readState(stateFile);
  const res = await run({ raw: process.env.OUTSIDE_GRADERS_JSON, previous });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "decision.txt"), `${res.decision}\n`);
  if (res.state) writeState(stateFile, res.state);
}
