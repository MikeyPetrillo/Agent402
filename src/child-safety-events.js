// The child-safety events store: what we learn that may be an apparent
// sexual exploitation of a minor, kept privately so a person can review it,
// report it to the National Center for Missing & Exploited Children (NCMEC)
// when it is, preserve what was reported, and block the wallet.
//
// We do not scan anything. An event comes from a fact we already hold:
//   - provider-refusal-minors: a model provider refused an image, video or
//     image-edit request and its refusal names a category about minors
//     (refusalNamesMinors below reads only the provider's own refusal text,
//     never the prompt);
//   - abuse-report: a report someone sent us, added by the operator;
//   - operator: anything else an operator saw.
//
// PRIVATE. Nothing here is ever on a public surface: /api/gateway-status
// carries one word (childSafetyReport: clear, pending, due, unknown), and the
// rows are read only on the token-authed /__operator/child-safety-events.json.
// The rows are never sent to analytics, and the wallet erasure path
// (src/subject-wallet.js) does not touch this collection.
//
// WHAT A ROW HOLDS. kind, route, slug, the payer (wallet or credits key id)
// when one was proven, the client address as received, the time, the
// settlement transaction when there was one, the provider's refusal category,
// and an input reference: the prompt text and any https URL the caller sent,
// clipped. Never media: an image or audio value sent inline (base64, a data:
// URL) is replaced by a marker and never copied; a URL is kept as text and
// never fetched. Status: new, reported (with the report id), or
// not-reportable (with a reason).
//
// THE WORD. pending while a new row is under CHILD_SAFETY_DUE_MS (24 hours)
// old, due once one is older, clear when none is new, unknown when the store
// cannot be read. The heartbeat and the status Worker page on pending and due
// with the fixed neutral issue text.
//
// MARKING. POST /__operator/child-safety-events/mark: reported (report id
// required) or not-reportable (reason required). Reported adds the payer
// wallet to the run-time blocklist (src/wallet-blocklist-extra.js), so the
// wallet is refused before settlement. The row is written first; the process
// that took the mark blocks the wallet at once (also when the write fails).
// A payer that is a credits key id is frozen instead, with the credits
// module's operator switch (its record in the shared credits store, read on
// every call). The row's enforcement names what was done: wallet-blocked,
// credits-key-frozen, or none with the reason (the operator view lists those).
//
// THE BLOCK ACROSS REPLICAS. The store is the source of truth: every process
// reads the reported wallets at boot and again every
// CHILD_SAFETY_BLOCK_REFRESH_MS (30 s) while a state database is configured,
// so a mark taken on one replica is refused on every other within that bound.
// A boot read that fails is retried on the same interval (file mode stops once
// a read succeeds: its rows live in this process only). The payment path still
// reads the in-memory set, never the store. The operator view names how many
// wallets this process enforces, when it last read, and any reported wallet
// it does not enforce yet.
//
// RETENTION. A row is kept until its preserveUntil: one year from the event,
// moved to one year from the report when reported. A prune at boot and then
// daily (a deploy restarts the daily timer, so the boot run is the one that
// keeps the year) removes rows past it; a new row is never pruned (it still
// waits for a person, and the word reads due). A reported row whose wallet is
// blocked is reduced, not removed: everything is dropped but the wallet, the
// report id and the dates (retained: "wallet-block", preserveUntil null), so
// the block outlives the record as /privacy says (a blocked wallet is kept on
// the blocklist for as long as needed to enforce the block). A legal hold (POST
// /__operator/child-safety-events/hold: until, reason) keeps a row past its
// preserveUntil until the hold ends or is released (release, reason); the
// prune never removes a row under a hold that has not ended. A hold also
// raises preserveUntil to its end (the row's own date kept on the hold and
// put back on release), so a build that prunes by preserveUntil alone keeps it.
//
// HISTORY. Every mark, hold and release appends { at, action, reviewer,
// detail } to the row's history (the last CHILD_SAFETY_HISTORY_MAX), so a row
// names who decided what and when; reviewer is the name the operator sends.
//
// BOUNDS. One row per (kind, route, payer or client) per day: a repeat adds
// to the row's attempts. At most CHILD_SAFETY_ROWS_PER_DAY new rows a day;
// past it the day's further events are counted (operator view), never
// silently dropped.
//
// WHERE IT LIVES. With a state database: the records table, collection
// child-safety-events. Without one: a JSON file (CHILD_SAFETY_EVENTS_FILE,
// else agent402-child-safety-events.json under /data or the temp directory).
import { existsSync } from "node:fs";
import { privateReadFile, privateWriteAtomic } from "./private-file.js";
import { randomBytes } from "node:crypto";
import { stateDbEnabled, stateDbSchema, stateQuery } from "./state-db.js";
import { addBlockedWallet, isRuntimeBlockedWallet, runtimeBlockedWalletCount } from "./wallet-blocklist-extra.js";
import { normalizePayerAddress } from "./payer.js";

export const CHILD_SAFETY_COLLECTION = "child-safety-events";
export const CHILD_SAFETY_KINDS = Object.freeze(["provider-refusal-minors", "abuse-report", "operator"]);
export const CHILD_SAFETY_DUE_MS = 24 * 60 * 60 * 1000;
export const CHILD_SAFETY_PRESERVE_MS = 365 * 24 * 60 * 60 * 1000;
export const CHILD_SAFETY_DEDUPE_MS = 24 * 60 * 60 * 1000;
export const CHILD_SAFETY_ROWS_PER_DAY = 500;
export const CHILD_SAFETY_BLOCK_REFRESH_MS = 30_000;
export const CHILD_SAFETY_HOLD_MAX_MS = 10 * 365 * 24 * 60 * 60 * 1000;
export const CHILD_SAFETY_HISTORY_MAX = 50;
const INPUT_TEXT_MAX = 2000;
const URL_MAX = 500;
const TEXT_FIELDS = new Set(["prompt", "negative_prompt", "text", "input", "instructions", "query", "messages"]);

const useDb = () => stateDbEnabled();
// Without a state database the rows live in CHILD_SAFETY_EVENTS_FILE or on the
// data volume; with neither they are held in this process only, never in a
// temp path every process on the machine shares.
const fileOf = (env = process.env) => env.CHILD_SAFETY_EVENTS_FILE || (existsSync("/data") ? "/data/agent402-child-safety-events.json" : null);
const T = () => `${stateDbSchema()}.records`;
const clip = (v, n) => (v == null ? null : String(v).slice(0, n));

// ---- what names minors ---------------------------------------------------------
// A provider's refusal categories, read from its own refusal text: the
// "safety_violations=[...]" list, a JSON "categories" list or "category"
// value, or a filtered-reason list. Bounded input, no backtracking.
const CATEGORY_LIST_RES = [
  /safety_violations=\[([a-z0-9_,/ -]{1,200})\]/gi,
  /"categor(?:y|ies)"\s*:\s*\[?\s*((?:"[a-z0-9_/ -]{1,60}"\s*,?\s*){1,12})\]?/gi,
  /"(?:raiMediaFilteredReasons|filtered_reasons|blocked_reasons?)"\s*:\s*\[\s*((?:"[^"\\]{1,200}"\s*,?\s*){1,6})\]/gi,
];
const MINORS_TOKEN_RE = /\b(?:sexual[ _/-]?minors?|minors?|child(?:ren)?(?:[ _-](?:sexual|safety|abuse|exploitation))?|csam|csae|underage)\b/i;

/** The refusal categories a provider's own refusal text names (lower case). */
export function refusalCategoriesOf(text) {
  const s = String(text || "").slice(0, 4000);
  const out = new Set();
  for (const re of CATEGORY_LIST_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) {
      for (const part of m[1].split(",")) {
        const t = part.replace(/"/g, "").trim().toLowerCase();
        if (t) out.add(t.slice(0, 120));
      }
    }
  }
  return [...out];
}
// The labels above are the providers' documented ones, pinned by the cases in
// scripts/fixtures/provider-refusals.json: the image provider's moderation
// category "sexual/minors" (its refusal list also spells it sexual_minors),
// and the video provider's safety filter support codes. A video refusal names
// no category in words: it ends "Support codes: <8 digits>", and the
// provider's table gives each code a category. The codes of its "Prohibited
// content" category (which its table describes as including child safety)
// are read as naming minors, for a person to review, and so are the codes of
// its "Child" category (a refused depiction of a child): the reviewer, not
// the code, decides whether a row is reportable.
export const PROHIBITED_CONTENT_SUPPORT_CODES = Object.freeze(["89371032", "49114662", "63429089", "72817394", "60599140"]);
export const CHILD_DEPICTION_SUPPORT_CODES = Object.freeze(["58061214", "17301594"]);
const SUPPORT_CODES_RE = /support codes?\s{0,3}:?\s{0,3}((?:\d{8}[\s,;]{0,3}){1,8})/gi;
const PROHIBITED = new Set(PROHIBITED_CONTENT_SUPPORT_CODES);
const CHILD_DEPICTION = new Set(CHILD_DEPICTION_SUPPORT_CODES);
const childCodeOf = (text) => refusalSupportCodesOf(text).find((c) => CHILD_DEPICTION.has(c)) || null;

/** The safety filter support codes a provider's refusal text names. */
export function refusalSupportCodesOf(text) {
  const s = String(text || "").slice(0, 4000);
  const out = new Set();
  SUPPORT_CODES_RE.lastIndex = 0;
  let m;
  while ((m = SUPPORT_CODES_RE.exec(s))) for (const c of m[1].match(/\d{8}/g) || []) out.add(c);
  return [...out];
}
const prohibitedCodeOf = (text) => refusalSupportCodesOf(text).find((c) => PROHIBITED.has(c)) || null;

/** True when a content-filter error's provider refusal names a category about minors. */
export function refusalNamesMinors(err) {
  if (!err || err.contentFiltered !== true) return false;
  return refusalCategoriesOf(err.providerRefusal).some((c) => MINORS_TOKEN_RE.test(c)) || prohibitedCodeOf(err.providerRefusal) !== null || childCodeOf(err.providerRefusal) !== null;
}
/** The first category about minors a refusal names (a label,
 *  "prohibited_content:<support code>" or "child:<support code>"), else null. */
export const minorsCategoryOf = (err) => {
  const label = refusalCategoriesOf(err?.providerRefusal).find((c) => MINORS_TOKEN_RE.test(c));
  if (label) return label;
  const code = prohibitedCodeOf(err?.providerRefusal);
  if (code) return `prohibited_content:${code}`;
  const child = childCodeOf(err?.providerRefusal);
  return child ? `child:${child}` : null;
};

/** A refusal one step of a pack met (src/tools/skill-runner.js reports each
 *  step's failed attempt): a refusal naming minors is recorded as the route's
 *  own would be, whether the pack then fails or answers in part, because the
 *  pack's own error carries no refusal. Any other error records nothing.
 *  Answers the record's promise, else null. Never throws. */
export function recordStepMinorsRefusal(err, { route = null, slug = null, payer = null, clientIp = null, input = null } = {}) {
  try {
    if (!refusalNamesMinors(err)) return null;
    return recordChildSafetyEvent({ kind: "provider-refusal-minors", route, slug, payer, clientIp, input, category: minorsCategoryOf(err) });
  } catch { return null; }
}

/** The input reference a row keeps: prompt text and https URLs, never media. */
export function inputReferenceOf(input) {
  if (typeof input === "string") return { text: clip(input, INPUT_TEXT_MAX) };
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out = {};
  for (const [k, v] of Object.entries(input).slice(0, 40)) {
    if (typeof v !== "string") continue;
    const key = String(k).slice(0, 40);
    if (/^data:/i.test(v)) { out[key] = "[media not kept]"; continue; }
    if (/^https?:\/\//i.test(v)) { out[key] = clip(v, URL_MAX); continue; }
    if (TEXT_FIELDS.has(key.toLowerCase())) { out[key] = clip(v, INPUT_TEXT_MAX); continue; }
    // Any other long value that reads as base64 is media: replaced, never copied.
    if (v.length > 512 && /^[A-Za-z0-9+/=\s]+$/.test(v.slice(0, 4096))) out[key] = "[media not kept]";
  }
  return Object.keys(out).length ? out : null;
}

// ---- the store -----------------------------------------------------------------
let fileRows = null; // file mode: id -> row
const counts = { recorded: 0, repeats: 0, overDayCap: 0, writeFailures: 0 };
const seen = new Map(); // dedupe key -> { id, at }
let day = "", dayRows = 0;
let wordCache = { at: 0, word: "unknown" };
const WORD_CACHE_MS = 60_000;

function loadFile() {
  if (fileRows) return fileRows;
  fileRows = new Map();
  const from = fileOf();
  if (!from) return fileRows;
  try { const all = JSON.parse(privateReadFile(from)); for (const r of Array.isArray(all) ? all : []) if (r?.id) fileRows.set(r.id, r); } catch { /* none yet */ }
  return fileRows;
}
function saveFile() {
  const f = fileOf();
  if (!f) return;
  // Private to this user, never through a link (src/private-file.js).
  privateWriteAtomic(f, JSON.stringify([...loadFile().values()]), { mkdir: true });
}
async function putRow(row) {
  if (useDb()) {
    await stateQuery(`INSERT INTO ${T()} (collection, id, body) VALUES ($1, $2, $3::jsonb) ON CONFLICT (collection, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`, [CHILD_SAFETY_COLLECTION, row.id, JSON.stringify(row)]);
    return;
  }
  loadFile().set(row.id, row);
  saveFile();
}
async function getRow(id) {
  if (useDb()) return (await stateQuery(`SELECT body FROM ${T()} WHERE collection = $1 AND id = $2`, [CHILD_SAFETY_COLLECTION, id])).rows[0]?.body ?? null;
  return loadFile().get(id) || null;
}
async function allRows() {
  if (useDb()) return (await stateQuery(`SELECT body FROM ${T()} WHERE collection = $1 ORDER BY id`, [CHILD_SAFETY_COLLECTION])).rows.map((r) => r.body);
  return [...loadFile().values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
}
const newId = (at) => `cse_${String(at).padStart(14, "0")}_${randomBytes(4).toString("hex")}`;

/**
 * Record one event. Answers the row (new or the repeat it added to), or null
 * when the day's bound counted it instead. Never throws.
 */
export async function recordChildSafetyEvent({ kind, route = null, slug = null, payer = null, clientIp = null, tx = null, input = null, category = null, note = null }, { now = Date.now() } = {}) {
  try {
    if (!CHILD_SAFETY_KINDS.includes(kind)) return null;
    const who = clip(payer, 120) || clip(clientIp, 64) || "unknown";
    const key = `${kind}|${clip(route, 200)}|${who}`;
    const hit = seen.get(key);
    if (hit && now - hit.at < CHILD_SAFETY_DEDUPE_MS) {
      const row = await getRow(hit.id);
      if (row && row.status === "new") {
        row.attempts = (Number(row.attempts) || 1) + 1; row.lastSeenAt = new Date(now).toISOString();
        await putRow(row); counts.repeats++; wordCache.at = 0;
        return row;
      }
    }
    const d = new Date(now).toISOString().slice(0, 10);
    if (d !== day) { day = d; dayRows = 0; }
    if (dayRows >= CHILD_SAFETY_ROWS_PER_DAY) { counts.overDayCap++; return null; }
    const row = {
      id: newId(now), kind, route: clip(route, 200), slug: clip(slug, 80), payer: clip(payer, 120), clientIp: clip(clientIp, 64),
      at: new Date(now).toISOString(), tx: clip(tx, 200), category: clip(category, 120), input: inputReferenceOf(input), note: clip(note, 2000),
      attempts: 1, status: "new", reportId: null, reason: null, reportedAt: null, preserveUntil: new Date(now + CHILD_SAFETY_PRESERVE_MS).toISOString(),
    };
    await putRow(row);
    dayRows++; counts.recorded++; wordCache.at = 0;
    if (seen.size > 10_000) seen.clear();
    seen.set(key, { id: row.id, at: now });
    console.warn(`[child-safety] event ${row.id} recorded (${kind}); review it on /__operator/child-safety-events.json`);
    return row;
  } catch (e) {
    counts.writeFailures++;
    console.warn(`[child-safety] event NOT recorded: ${String(e?.message || e).slice(0, 160)}`);
    return null;
  }
}

/**
 * The operator marks a row: { status: "reported", reportId } or
 * { status: "not-reportable", reason }. Reported blocks the payer wallet and
 * keeps the row a year from the report. Answers the row, or null when absent.
 */
export async function markChildSafetyEvent(id, { status, reportId = null, reason = null, reviewer = null } = {}, { now = Date.now(), credits = null } = {}) {
  const row = await getRow(String(id || ""));
  if (!row) return null;
  if (status === "reported") {
    if (!reportId) throw Object.assign(new Error("reportId is required"), { statusCode: 400 });
    noteHistory(row, now, "reported", reviewer, clip(reportId, 120));
    row.status = "reported"; row.reportId = clip(reportId, 120); row.reportedAt = new Date(now).toISOString();
    row.preserveUntil = new Date(now + CHILD_SAFETY_PRESERVE_MS).toISOString();
    // Under a hold the row's own date moves and preserveUntil stays at least the hold's end.
    if (row.legalHold?.until) {
      row.legalHold.preserveUntilBefore = row.preserveUntil;
      row.preserveUntil = new Date(Math.max(Date.parse(row.preserveUntil), Date.parse(row.legalHold.until) || 0)).toISOString();
    }
    row.blockedWallet = normalizePayerAddress(row.payer);
    row.frozenCreditsKey = null;
    if (row.blockedWallet) row.enforcement = { kind: "wallet-blocked", wallet: row.blockedWallet };
    else row.enforcement = await freezeCreditsPayer(row.payer, credits);
    if (row.enforcement.kind === "credits-key-frozen") row.frozenCreditsKey = row.enforcement.keyId;
    // The store first (every replica reads it), then this process at once,
    // also when the write fails, so the mark is never weaker here. A credits
    // key is frozen in the credits store itself (every replica reads the key
    // there on each call), before the row is written.
    try { await putRow(row); } finally { if (row.blockedWallet) addBlockedWallet(row.blockedWallet); }
    wordCache.at = 0;
    return row;
  } else if (status === "not-reportable") {
    if (!reason) throw Object.assign(new Error("reason is required"), { statusCode: 400 });
    row.status = "not-reportable"; row.reason = clip(reason, 500); row.decidedAt = new Date(now).toISOString();
    noteHistory(row, now, "not-reportable", reviewer, row.reason);
  } else throw Object.assign(new Error("status must be reported or not-reportable"), { statusCode: 400 });
  await putRow(row);
  wordCache.at = 0;
  return row;
}

function noteHistory(row, now, action, reviewer, detail) {
  const h = Array.isArray(row.history) ? row.history : [];
  h.push({ at: new Date(now).toISOString(), action, reviewer: clip(reviewer, 80), detail: clip(detail, 500) });
  row.history = h.slice(-CHILD_SAFETY_HISTORY_MAX);
}

/** True while a row's legal hold has not ended. */
export const underLegalHold = (row, now = Date.now()) => Boolean(row?.legalHold?.until) && Date.parse(row.legalHold.until) > now;

/**
 * A legal hold on one row: { until, reason } keeps it past its preserveUntil
 * until that time (in the future, at most CHILD_SAFETY_HOLD_MAX_MS ahead);
 * { release: true, reason } ends a hold. Status and enforcement are not
 * touched. Answers the row, or null when absent.
 */
export async function holdChildSafetyEvent(id, { until = null, reason = null, release = false, reviewer = null } = {}, { now = Date.now() } = {}) {
  const row = await getRow(String(id || ""));
  if (!row) return null;
  if (!reason || typeof reason !== "string" || !reason.trim()) throw Object.assign(new Error("reason is required"), { statusCode: 400 });
  if (release === true) {
    if (!row.legalHold) throw Object.assign(new Error("the row has no legal hold"), { statusCode: 400 });
    // The row's own preserve date comes back: the next prune may remove it.
    if (row.legalHold.preserveUntilBefore) row.preserveUntil = row.legalHold.preserveUntilBefore;
    row.legalHold = null;
    noteHistory(row, now, "hold-released", reviewer, reason);
  } else {
    const t = typeof until === "string" ? Date.parse(until) : NaN;
    if (!Number.isFinite(t) || t <= now) throw Object.assign(new Error("until must be a future ISO time"), { statusCode: 400 });
    if (t - now > CHILD_SAFETY_HOLD_MAX_MS) throw Object.assign(new Error("until is more than ten years ahead"), { statusCode: 400 });
    // preserveUntil is raised to the hold's end as well, so a build that
    // prunes by preserveUntil alone (an older one, after a rollback) keeps
    // the row; the row's own date is kept on the hold and comes back on release.
    const before = row.legalHold?.preserveUntilBefore || row.preserveUntil;
    row.legalHold = { until: new Date(t).toISOString(), reason: clip(reason, 500), at: new Date(now).toISOString(), preserveUntilBefore: before };
    row.preserveUntil = new Date(Math.max(Date.parse(before) || 0, t)).toISOString();
    noteHistory(row, now, "hold", reviewer, `${row.legalHold.until}: ${row.legalHold.reason}`);
  }
  await putRow(row);
  return row;
}

// A credits key id as a row names it: the bare id the record site writes
// (req.creditsKeyId), or "credits:<id>" as other payer keys spell it.
const CREDITS_KEY_ID_RE = /^(?:credits:)?([0-9a-f]{12})$/;
/** The credits key id a payer string names, else null. */
export const creditsKeyIdOf = (payer) => (typeof payer === "string" && !normalizePayerAddress(payer) ? CREDITS_KEY_ID_RE.exec(payer)?.[1] ?? null : null);
// Freeze the credits key a reported row names, through the credits module's
// operator switch (setDisabled: the key's record in the shared credits store,
// so every replica refuses it on its next authorize). Answers exactly what was
// enforced: credits-key-frozen, or none with the reason.
async function freezeCreditsPayer(payer, credits) {
  if (!payer) return { kind: "none", reason: "no payer was proven for this event" };
  const keyId = creditsKeyIdOf(payer);
  if (!keyId) return { kind: "none", reason: "the payer is neither a wallet nor a credits key" };
  if (!credits || typeof credits.setDisabled !== "function") return { kind: "none", reason: "credits are off on this server, so the key could not be frozen; mark again once they are on", keyId };
  try {
    return (await credits.setDisabled(keyId, true)) ? { kind: "credits-key-frozen", keyId } : { kind: "none", reason: "no credits key with that id", keyId };
  } catch (e) {
    return { kind: "none", reason: `the credits store could not be written (${String(e?.message || e).slice(0, 120)}); mark again to retry`, keyId };
  }
}

/** clear / pending / due from the rows. */
export function wordOf(rows, now = Date.now()) {
  let word = "clear";
  for (const r of rows) {
    if (r?.status !== "new") continue;
    if (now - Date.parse(r.at) >= CHILD_SAFETY_DUE_MS) return "due";
    word = "pending";
  }
  return word;
}
/** Refresh the cached word (the gateway-status read is synchronous). */
export async function refreshChildSafetyWord(now = Date.now()) {
  try {
    const rows = useDb()
      ? (await stateQuery(`SELECT body FROM ${T()} WHERE collection = $1 AND body->>'status' = 'new'`, [CHILD_SAFETY_COLLECTION])).rows.map((r) => r.body)
      : [...loadFile().values()];
    wordCache = { at: now, word: wordOf(rows, now) };
  } catch { wordCache = { at: now, word: "unknown" }; }
  return wordCache.word;
}
/** The public word: clear, pending, due or unknown. */
export function childSafetyReportStatus(now = Date.now()) {
  if (now - wordCache.at > WORD_CACHE_MS) void refreshChildSafetyWord(now);
  return wordCache.word;
}

/** The operator view: every row (new first), the counts and the word. */
export async function childSafetyOperatorView(now = Date.now(), { credits = null } = {}) {
  const rows = await allRows();
  const order = { new: 0, reported: 1, "not-reportable": 2 };
  rows.sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3) || String(a.id).localeCompare(String(b.id)));
  const reported = rows.filter((r) => r.status === "reported");
  const notEnforced = [...new Set(reported.map((r) => normalizePayerAddress(r.payer)).filter((w) => w && !isRuntimeBlockedWallet(w)))];
  // Reported rows that name a credits key: frozen is read from the credits
  // store now, never taken from the row, so a key thawed since reads as such.
  const keyIds = [...new Set(reported.map((r) => creditsKeyIdOf(r.payer)).filter(Boolean))];
  const keysNotFrozen = [];
  for (const k of keyIds) {
    let state = null;
    try { state = credits && typeof credits.keyDisabledById === "function" ? await credits.keyDisabledById(k) : null; } catch { state = null; }
    if (!state?.found || !state.disabled) keysNotFrozen.push({ keyId: k, reason: !credits ? "credits are off on this server" : state === null ? "the credits store could not be read" : !state.found ? "no credits key with that id" : "the key is not disabled" });
  }
  // Reported rows that name neither a wallet nor a credits key: nothing could
  // be blocked for them.
  const notBlockable = reported.filter((r) => !normalizePayerAddress(r.payer) && !creditsKeyIdOf(r.payer)).map((r) => ({ id: r.id, reason: r.payer ? "the payer is neither a wallet nor a credits key" : "no payer was proven for this event" }));
  const block = { enforcing: runtimeBlockedWalletCount(), refreshMs: blockRead.refreshMs, lastReadAt: blockRead.at ? new Date(blockRead.at).toISOString() : null, readFailures: blockRead.failures, notEnforced, keysNotFrozen, notBlockable };
  const legalHolds = rows.filter((r) => underLegalHold(r, now)).length;
  const blockRecords = rows.filter((r) => r.retained === WALLET_BLOCK_RETAINED).length;
  return { word: wordOf(rows, now), backend: useDb() ? "pg" : "file", counts: { ...counts }, dayCap: CHILD_SAFETY_ROWS_PER_DAY, legalHolds, blockRecords, prune: { ...lastPrune }, block, rows };
}

/** The block record a pruned reported row is reduced to: the wallet, the
 *  report id and the dates, nothing about the request. */
export const WALLET_BLOCK_RETAINED = "wallet-block";
function blockRecordOf(row, now) {
  return {
    id: row.id, kind: row.kind, status: "reported", payer: row.blockedWallet, blockedWallet: row.blockedWallet,
    reportId: row.reportId ?? null, reportedAt: row.reportedAt ?? null, enforcement: { kind: "wallet-blocked", wallet: row.blockedWallet },
    retained: WALLET_BLOCK_RETAINED, reducedAt: new Date(now).toISOString(), preserveUntil: null,
  };
}
const lastPrune = { at: null, removed: 0, reduced: 0, failures: 0, error: null };

/**
 * Prune rows past their preserveUntil (never a new row, never one under a
 * legal hold, never a block record). A reported row whose wallet is blocked
 * is reduced to its block record; every other row is removed. Answers how
 * many rows were pruned (removed plus reduced).
 */
export async function pruneChildSafetyEvents({ now = Date.now(), dry = false } = {}) {
  try {
    const rows = await allRows();
    const due = rows.filter((r) => r.status !== "new" && r.retained !== WALLET_BLOCK_RETAINED && Date.parse(r.preserveUntil) < now && !underLegalHold(r, now));
    if (dry || !due.length) { if (!dry) Object.assign(lastPrune, { at: new Date(now).toISOString(), removed: 0, reduced: 0, error: null }); return due.length; }
    const keep = due.filter((r) => r.status === "reported" && normalizePayerAddress(r.blockedWallet));
    const gone = due.filter((r) => !keep.includes(r));
    for (const r of keep) {
      const rec = blockRecordOf(r, now);
      if (useDb()) await stateQuery(`UPDATE ${T()} SET body = $3::jsonb, updated_at = now() WHERE collection = $1 AND id = $2`, [CHILD_SAFETY_COLLECTION, r.id, JSON.stringify(rec)]);
      else loadFile().set(r.id, rec);
    }
    if (gone.length) {
      if (useDb()) await stateQuery(`DELETE FROM ${T()} WHERE collection = $1 AND id = ANY($2::text[])`, [CHILD_SAFETY_COLLECTION, gone.map((r) => r.id)]);
      else for (const r of gone) loadFile().delete(r.id);
    }
    if (!useDb()) saveFile();
    Object.assign(lastPrune, { at: new Date(now).toISOString(), removed: gone.length, reduced: keep.length, error: null });
    return due.length;
  } catch (e) {
    lastPrune.failures++; lastPrune.error = String(e?.message || e).slice(0, 160);
    throw e;
  }
}

// ---- the block across replicas ------------------------------------------------
const blockRead = { at: 0, failures: 0, refreshMs: CHILD_SAFETY_BLOCK_REFRESH_MS, timer: null };
async function reportedPayers() {
  if (useDb()) return (await stateQuery(`SELECT body->>'payer' AS payer FROM ${T()} WHERE collection = $1 AND body->>'status' = 'reported'`, [CHILD_SAFETY_COLLECTION])).rows.map((r) => r.payer);
  return [...loadFile().values()].filter((r) => r.status === "reported").map((r) => r.payer);
}
/** Block every wallet on a reported row (the store is the source of truth). Answers how many rows named one. */
export async function refreshBlockedWallets(now = Date.now()) {
  try {
    let blocked = 0;
    for (const p of await reportedPayers()) if (normalizePayerAddress(p) && addBlockedWallet(p)) blocked++;
    blockRead.at = now;
    return blocked;
  } catch (e) { blockRead.failures++; throw e; }
}

/** Boot: block every wallet on a reported row, prune once, read it again on
 *  an interval, read the word, and prune daily. The boot prune runs after the
 *  block read, so a row reduced to its block record has already blocked. */
export async function startChildSafetyEvents({ pruneEveryMs = 24 * 60 * 60 * 1000, blockRefreshMs = CHILD_SAFETY_BLOCK_REFRESH_MS, now = Date.now() } = {}) {
  let blocked = 0, read = false, pruned = null;
  try { blocked = await refreshBlockedWallets(); read = true; } catch (e) { console.warn(`[child-safety] boot read failed, retrying every ${blockRefreshMs} ms: ${String(e?.message || e).slice(0, 160)}`); }
  try { pruned = await pruneChildSafetyEvents({ now }); } catch (e) { console.warn(`[child-safety] boot prune failed, next try in ${pruneEveryMs} ms: ${String(e?.message || e).slice(0, 160)}`); }
  await refreshChildSafetyWord();
  const t = setInterval(() => { pruneChildSafetyEvents().catch(() => {}); }, pruneEveryMs);
  t.unref?.();
  if (blockRead.timer) clearInterval(blockRead.timer);
  blockRead.refreshMs = blockRefreshMs; blockRead.timer = null;
  // A state database is shared: read it on every tick. A file is this
  // process's own: retry only until a read succeeds.
  if (useDb() || !read) {
    const timer = setInterval(() => {
      refreshBlockedWallets().then(() => { if (!useDb() && blockRead.timer === timer) { clearInterval(timer); blockRead.timer = null; } }).catch(() => {});
    }, blockRefreshMs);
    timer.unref?.();
    blockRead.timer = timer;
  }
  return { blocked, pruned };
}
/** Stop the block refresh (tests and shutdown). */
export function stopChildSafetyBlockRefresh() { if (blockRead.timer) clearInterval(blockRead.timer); blockRead.timer = null; }

/** Test hook. */
export function __resetChildSafetyForTests() { stopChildSafetyBlockRefresh(); blockRead.at = 0; blockRead.failures = 0; blockRead.refreshMs = CHILD_SAFETY_BLOCK_REFRESH_MS; fileRows = null; seen.clear(); Object.assign(lastPrune, { at: null, removed: 0, reduced: 0, failures: 0, error: null }); day = ""; dayRows = 0; wordCache = { at: 0, word: "unknown" }; for (const k of Object.keys(counts)) counts[k] = 0; }
