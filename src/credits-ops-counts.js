// How credits are used, in counts per UTC day, for the operator view only:
// checkouts started and completed (src/credits.js createCheckout and the
// key's first load), connector sign-ins granted and revoked (src/mcp-oauth.js)
// and calls refused at a connection's daily cap (the credits gate), which
// of the "What do you want to get done?" buttons was pressed (src/credits-start.js),
// and keys used again after a long idle period, with the part of those that
// came from a network not on file for the key (src/credits-key-watch.js).
//
// Counts only: never a key, a key id, an email, a client, an amount or an
// address. Stored as one state document (src/json-document.js): the state
// database when one is configured (shared across replicas, kept across
// deploys), a file otherwise (`CREDITS_OPS_COUNTS_FILE`). Each process counts
// in memory synchronously and folds its counts into the document on a timer
// and at the drain, so no request waits on the store; a failed write keeps
// the counts for the next flush. Read on /__operator/credits.json.
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument } from "./json-document.js";

export const CREDITS_OPS_DOC = "credits-ops-counts";
/** UTC days kept, today included. */
export const CREDITS_OPS_KEEP_DAYS = 400;
const FLUSH_MS = 60_000;
/** The events counted, by the name each is served under. */
export const CREDITS_OPS_EVENTS = Object.freeze(["checkoutsStarted", "checkoutsCompleted", "signInsGranted", "signInsRevoked", "dailyCapRefusals", "starterGranted", "starterCalls", "pressedSpeech", "pressedPdfs", "pressedWeather", "pressedPages", "pressedImages", "pressedResearch", "idleKeyReturns", "idleKeyNewNetwork"]);
const KNOWN = new Set(CREDITS_OPS_EVENTS);
/** The event a start choice is counted under. */
export const pressedEvent = (id) => `pressed${String(id).charAt(0).toUpperCase()}${String(id).slice(1)}`;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const int = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };

let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: CREDITS_OPS_DOC, file: process.env.CREDITS_OPS_COUNTS_FILE || join(dataRoot(), "credits-ops-counts.json"), log: () => {} }));
const bodyOf = (b) => (b && typeof b === "object" && b.days && typeof b.days === "object" ? b : { days: {} });

let pending = {}; // day -> { event: n }
let timer = null;
let flushing = null;
let failures = 0;

/** Count one event. Synchronous; never throws; an unknown event counts nothing. */
export function noteCreditsOps(event, now = Date.now()) {
  try {
    if (!KNOWN.has(event)) return false;
    const row = (pending[utcDay(now)] ||= {});
    row[event] = int(row[event]) + 1;
    if (!timer) { timer = setInterval(() => { flushCreditsOps().catch(() => {}); }, FLUSH_MS); timer.unref?.(); }
    return true;
  } catch { failures++; return false; }
}

function mergeDays(days, add) {
  for (const [d, row] of Object.entries(add || {})) {
    if (!DAY_RE.test(d) || !row || typeof row !== "object") continue;
    const into = days[d] && typeof days[d] === "object" ? days[d] : (days[d] = {});
    for (const e of CREDITS_OPS_EVENTS) if (int(row[e])) into[e] = int(into[e]) + int(row[e]);
  }
  return days;
}
function prune(days, now = Date.now()) {
  const cutoff = utcDay(now - (CREDITS_OPS_KEEP_DAYS - 1) * 86_400_000);
  for (const d of Object.keys(days)) if (!DAY_RE.test(d) || d < cutoff) delete days[d];
  return days;
}

/** Fold the pending counts into the document. Never throws; a failed write keeps them. */
export async function flushCreditsOps({ now = Date.now() } = {}) {
  if (flushing) await flushing.catch(() => {});
  const batch = pending;
  if (!Object.keys(batch).length) return { ok: true, flushed: false };
  pending = {};
  const keep = () => { pending = prune(mergeDays(mergeDays({}, batch), pending), now); failures++; return { ok: false }; };
  flushing = (async () => {
    try {
      const r = await docOf().update((b) => ({ ...bodyOf(b), days: prune(mergeDays(mergeDays({}, bodyOf(b).days), batch), now) }), { fallback: null });
      return r?.ok ? { ok: true, flushed: true } : keep();
    } catch { return keep(); } finally { flushing = null; }
  })();
  return flushing;
}

/**
 * The counts for today, the last 7 and 30 days (today included) and every
 * day kept, from the stored document plus what this process has not written
 * yet. `stored: false` when the document could not be read.
 */
export async function creditsOpsSummary({ now = Date.now() } = {}) {
  let storedDays = null;
  try {
    const r = await docOf().read({ quiet: true });
    if (r?.ok) storedDays = bodyOf(r.exists ? r.body : null).days;
  } catch { /* this process's counts alone */ }
  const all = mergeDays(mergeDays({}, storedDays || {}), pending);
  const sum = (span) => {
    const out = Object.fromEntries(CREDITS_OPS_EVENTS.map((e) => [e, 0]));
    const from = span == null ? "" : utcDay(now - (span - 1) * 86_400_000);
    for (const [d, row] of Object.entries(all)) if (d >= from && d <= utcDay(now)) for (const e of CREDITS_OPS_EVENTS) out[e] += int(row[e]);
    return out;
  };
  return { stored: storedDays !== null, keepDays: CREDITS_OPS_KEEP_DAYS, failures, today: sum(1), last7Days: sum(7), last30Days: sum(30), kept: sum(null) };
}

/** Test seam. */
export function __resetCreditsOpsForTest() {
  pending = {}; doc = null; failures = 0; flushing = null;
  if (timer) { clearInterval(timer); timer = null; }
}
