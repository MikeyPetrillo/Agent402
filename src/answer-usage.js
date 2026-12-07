// What each web answer call used, per UTC day: the figures the upstream's own
// usage tag reports (requests, searches, input and output tokens, the call's
// total), so the route's price floor can be set from measured calls.
//
// Numbers only: never the question, the answer, a citation, a payer or an
// address. One record per answer whose usage tag parsed; a field the tag does
// not carry is not counted for that call.
//
// Each field keeps, per day, the count of calls that reported it, their sum
// and their largest value; the total and the input tokens also keep a
// histogram over fixed bucket edges, so a percentile reads as "at most the
// bucket's upper edge".
//
// Stored as one state document (src/json-document.js): the state database
// when one is configured (shared across replicas, kept across deploys), a
// file otherwise (`ANSWER_USAGE_FILE`). Each process counts in memory
// synchronously and folds its counts into the document on a timer and at the
// drain, so no call waits on the store. A failed write keeps the counts for
// the next flush. Read by the operator view only.
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument } from "./json-document.js";

export const ANSWER_USAGE_DOC = "answer-usage";
/** UTC days kept, today included. */
export const ANSWER_USAGE_KEEP_DAYS = 120;
const FLUSH_MS = 60_000;

/** The usage tag's keys, by the name this record keeps them under. */
export const USAGE_FIELDS = Object.freeze({
  requests: "X-Request-Requests",
  queries: "X-Request-Queries",
  tokensIn: "X-Request-Tokens-In",
  tokensOut: "X-Request-Tokens-Out",
  costUsd: "X-Request-Total-Cost",
});
/** Histogram upper edges (the last bucket is open). Cost in dollars. */
export const COST_EDGES_USD = Object.freeze([0.001, 0.002, 0.003, 0.005, 0.0075, 0.01, 0.015, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.1, 0.15, 0.2, 0.3, 0.5, 1]);
export const TOKENS_IN_EDGES = Object.freeze([500, 1000, 2000, 3000, 4000, 6000, 8000, 12000, 16000, 24000, 32000, 48000, 64000, 96000, 128000]);
const HIST = { costUsd: COST_EDGES_USD.map((x) => Math.round(x * 1e6)), tokensIn: TOKENS_IN_EDGES };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const int = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
// Cost is kept in integer micro-dollars so sums stay exact.
const stored = (field, v) => (field === "costUsd" ? Math.round(v * 1e6) : Math.round(v));

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: ANSWER_USAGE_DOC, file: process.env.ANSWER_USAGE_FILE || join(dataRoot(), "answer-usage.json"), log: () => {} }));
const bodyOf = (b) => (b && typeof b === "object" && b.days && typeof b.days === "object" ? b : { days: {} });

let pending = {}; // day -> row
let timer = null;
let flushing = null;
let failures = 0;
let cached = null; // { at, days }

const emptyRow = () => ({ calls: 0, f: {} });
function bump(row, field, value) {
  const s = (row.f[field] ||= { n: 0, sum: 0, max: 0 });
  s.n++; s.sum += value; if (value > s.max) s.max = value;
  const edges = HIST[field];
  if (edges) {
    const h = (s.hist ||= new Array(edges.length + 1).fill(0));
    let i = edges.findIndex((e) => value <= e);
    if (i < 0) i = edges.length;
    h[i]++;
  }
}

/**
 * Note one answer call's usage tag (the parsed object). Synchronous; never
 * throws. Returns true when at least one figure was kept.
 */
export function noteAnswerUsage(tag, now = Date.now()) {
  try {
    if (!tag || typeof tag !== "object") return false;
    const vals = [];
    for (const [field, key] of Object.entries(USAGE_FIELDS)) {
      const v = Number(tag[key]);
      if (tag[key] !== null && tag[key] !== "" && Number.isFinite(v) && v >= 0) vals.push([field, stored(field, v)]);
    }
    if (!vals.length) return false;
    const row = (pending[utcDay(now)] ||= emptyRow());
    row.calls++;
    for (const [field, v] of vals) bump(row, field, v);
    if (!timer) { timer = setInterval(() => { flushAnswerUsage().catch(() => {}); }, FLUSH_MS); timer.unref?.(); }
    return true;
  } catch { failures++; return false; }
}

function mergeRow(into, add) {
  into.calls = int(into.calls) + int(add?.calls);
  into.f = into.f && typeof into.f === "object" ? into.f : {};
  for (const field of Object.keys(USAGE_FIELDS)) {
    const a = add?.f?.[field];
    if (!a || typeof a !== "object") continue;
    const s = (into.f[field] && typeof into.f[field] === "object") ? into.f[field] : (into.f[field] = { n: 0, sum: 0, max: 0 });
    s.n = int(s.n) + int(a.n);
    s.sum = int(s.sum) + int(a.sum);
    s.max = Math.max(int(s.max), int(a.max));
    const edges = HIST[field];
    if (edges && Array.isArray(a.hist)) {
      const h = Array.isArray(s.hist) && s.hist.length === edges.length + 1 ? s.hist.map(int) : new Array(edges.length + 1).fill(0);
      for (let i = 0; i <= edges.length; i++) h[i] += int(a.hist[i]);
      s.hist = h;
    }
  }
  return into;
}
function mergeDays(days, add) {
  for (const [d, row] of Object.entries(add || {})) {
    if (!DAY_RE.test(d) || !row || typeof row !== "object") continue;
    days[d] = mergeRow(days[d] && typeof days[d] === "object" ? days[d] : emptyRow(), row);
  }
  return days;
}
function prune(days, now = Date.now()) {
  const cutoff = utcDay(now - (ANSWER_USAGE_KEEP_DAYS - 1) * 86_400_000);
  for (const d of Object.keys(days)) if (!DAY_RE.test(d) || d < cutoff) delete days[d];
  return days;
}

/**
 * Fold the pending counts into the document. Never throws. A flush already
 * in progress is awaited first, and then whatever was counted since it took
 * its batch is flushed too, so a flush at the drain holds every call counted
 * before it was asked for.
 */
export async function flushAnswerUsage({ now = Date.now() } = {}) {
  if (flushing) {
    const first = await flushing;
    if (!Object.keys(pending).length) return first;
    if (flushing) await flushing; // another caller started the follow-up flush
    return flushOnce(now);
  }
  return flushOnce(now);
}
function flushOnce(now) {
  if (flushing) return flushing;
  const batch = pending;
  if (!Object.keys(batch).length) return { ok: true, flushed: false };
  pending = {};
  const keepBatch = () => { pending = prune(mergeDays(pending, batch), now); failures++; return { ok: false }; };
  flushing = (async () => {
    try {
      const r = await docOf().update((b) => ({ ...bodyOf(b), days: prune(mergeDays(mergeDays({}, bodyOf(b).days), batch), now) }), { fallback: null });
      if (r?.ok) { cached = null; return { ok: true, flushed: true }; }
      return keepBatch();
    } catch { return keepBatch(); } finally { flushing = null; }
  })();
  return flushing;
}

// "At most" the upper edge of the bucket holding the q-th call; the open
// bucket reads as the largest value seen.
function quantile(s, edges, q) {
  if (!s?.hist || !s.n) return null;
  const want = Math.ceil(q * s.n);
  let seen = 0;
  for (let i = 0; i < s.hist.length; i++) {
    seen += s.hist[i];
    if (seen >= want) return i < edges.length ? Math.min(edges[i], s.max) : s.max;
  }
  return s.max;
}
const usd = (micro) => (micro == null ? null : +(micro / 1e6).toFixed(6));
function fieldView(field, s) {
  if (!s || !s.n) return { calls: 0, average: null, max: null };
  const conv = field === "costUsd" ? usd : (x) => x;
  const out = { calls: s.n, average: field === "costUsd" ? usd(s.sum / s.n) : +(s.sum / s.n).toFixed(1), max: conv(s.max) };
  if (HIST[field]) { out.p50AtMost = conv(quantile(s, HIST[field], 0.5)); out.p95AtMost = conv(quantile(s, HIST[field], 0.95)); }
  return out;
}

/**
 * The last `days` UTC days and today: per-day rows (newest first) and the
 * window's totals, from the stored document plus what this process has not
 * written yet. `stored: false` when the document could not be read.
 */
export async function answerUsageSummary({ days = 30, now = Date.now() } = {}) {
  let storedDays = null;
  if (cached && now - cached.at < 30_000 && now >= cached.at) storedDays = cached.days;
  else {
    try {
      const r = await docOf().read({ quiet: true });
      if (r?.ok) { storedDays = bodyOf(r.exists ? r.body : null).days; cached = { at: now, days: storedDays }; }
    } catch { /* this process's counts alone */ }
  }
  const all = mergeDays(mergeDays({}, storedDays || {}), pending);
  const span = Math.max(0, Math.min(ANSWER_USAGE_KEEP_DAYS - 1, Math.floor(Number(days) || 0)));
  const window = emptyRow();
  const daily = [];
  for (let i = 0; i <= span; i++) {
    const d = utcDay(now - i * 86_400_000);
    const row = all[d];
    if (!row) continue;
    mergeRow(window, row);
    daily.push({ day: d, calls: int(row.calls), costUsd: fieldView("costUsd", row.f?.costUsd), tokensIn: fieldView("tokensIn", row.f?.tokensIn) });
  }
  const totals = { calls: int(window.calls) };
  for (const field of Object.keys(USAGE_FIELDS)) totals[field] = fieldView(field, window.f[field]);
  return { stored: storedDays !== null, keepDays: ANSWER_USAGE_KEEP_DAYS, windowDays: span + 1, failures, totals, daily };
}

/** Test seam. */
export function __resetAnswerUsageForTest() {
  pending = {}; cached = null; doc = null; failures = 0; flushing = null;
  if (timer) { clearInterval(timer); timer = null; }
}
