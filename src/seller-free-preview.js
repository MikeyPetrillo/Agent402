// A listed outside seller's free preview link: ONE address on the seller's
// own host that answers free, named by the seller when it lists or updates
// (POST /api/index/register, the `freePreview` field).
//
// OFF unless SELLER_FREE_PREVIEW=on. Off, the field is not read, nothing is
// checked or stored, and no surface shows or mentions a preview.
//
// A LINK ONLY. This server reads the address to check it and for nothing
// else: it never fetches it for a buyer, never proxies it, never keeps or
// serves what it answered, never sells it. The check reads at most
// FREE_PREVIEW_MAX_BYTES and keeps none of them.
//
// DISPLAY ONLY. Nothing here is read by a ranking, the router, a reputation
// or any seller level: the modules that decide those never import this one
// (scripts/test-seller-free-preview.js holds them to it), and the field is
// added to rows that are already ranked.
//
// THE CHECK, before a link is shown and again on the listing's own re-read
// cycle: an https address made of the listing's host and one word from a
// fixed list (an allowlist: freePreviewUrlFor), read once through the guarded fetcher
// (src/tools/fetch-guard.js probePublicUrl: public addresses only, the
// connection pinned to the address checked, no redirect followed), that
// answers 200 with no payment request (no 402, no payment header, no x402
// body) inside FREE_PREVIEW_TIMEOUT_MS and FREE_PREVIEW_MAX_BYTES, as plain
// content (src/seller-free-preview-scan.js). NO SCAN IS COMPLETE: the words
// shown with a link say only that the seller says it is a free preview, that
// we saw no payment request we recognize when we looked, and that we cannot
// tell whether it is free or safe (FREE_PREVIEW_TRUTH in the copy module). A link that
// stops passing is no longer shown; the seller stays listed. One that passes
// again is shown again, and one failing for FAILING_KEEP_MS is forgotten.
//
// WHO MAY NAME IT: a caller that proves it runs the origin
// (src/seller-owner-proof.js), because the link is shown as the seller's own.
//
// STORED as one document (the state database, else SELLER_FREE_PREVIEW_FILE):
// per seller the link, when it was named, when it was last checked and whether
// it passed. Never a caller, an address or anything the link answered.
import { join } from "node:path";
import { probePublicUrl } from "./tools/fetch-guard.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { dataRoot } from "./data-root.js";
import { CRAWL_INTERVAL_MS } from "./crawl-cadence.js";
import { CRAWLER_UA } from "./user-agents.js";
import { setFreePreviewHeld, freePreviewTextServed } from "./seller-free-preview-copy.js";
import { scanPreviewBody, bodyAsksPayment, pageMovesReader, pageActivePart, previewTypeAllowed, authAsksPayment, FREE_PREVIEW_SCAN_BUDGET_MS } from "./seller-free-preview-scan.js";
export { scanPreviewBody, bodyAsksPayment, pageMovesReader, pageActivePart, previewTypeAllowed, FREE_PREVIEW_SCAN_BUDGET_MS };
import { FREE_PREVIEW_PATH_WORDS, FREE_PREVIEW_PATH_ENDINGS } from "./seller-free-preview-copy.js";
import { freePreviewOn, FREE_PREVIEW_FIELD, FREE_PREVIEW_URL_MAX, FREE_PREVIEW_TIMEOUT_MS, FREE_PREVIEW_MAX_BYTES, FREE_PREVIEW_LABEL, FREE_PREVIEW_NOTE, FREE_PREVIEW_ERRORS } from "./seller-free-preview-copy.js";
export { freePreviewOn, FREE_PREVIEW_FIELD, FREE_PREVIEW_URL_MAX, FREE_PREVIEW_TIMEOUT_MS, FREE_PREVIEW_MAX_BYTES, FREE_PREVIEW_LABEL, FREE_PREVIEW_NOTE, FREE_PREVIEW_ERRORS };

export const FREE_PREVIEW_DOC = "seller-free-previews";
export const FREE_PREVIEW_MAX_ENTRIES = 5_000;
/** A link that has failed its check this long is forgotten. */
export const FAILING_KEEP_MS = 7 * 86_400_000;
/** A link is checked again when its listing was read again, and no sooner than this after its last check. */
export const RECHECK_MIN_GAP_MS = CRAWL_INTERVAL_MS;
/** A link whose listing was not read again is still checked once in this time. */
export const RECHECK_MAX_AGE_MS = 86_400_000;
/** A link whose last passing check is older than this is not shown until it passes again. */
export const SHOWN_MAX_AGE_MS = 3 * 86_400_000;
export const RECHECK_TICK_MS = 5 * 60_000;
export const RECHECKS_PER_TICK = 5;
/** Naming a link needs the owner proof, the first time too. */
export const FIRST_SET_NEEDS_PROOF = true;
// The read is the index crawler's, sent under its string, and /crawler lists it (FREE_PREVIEW_CRAWLER_LINE).


const refusal = (errorCode) => ({ ok: false, errorCode, error: FREE_PREVIEW_ERRORS[errorCode] });

// ---- the link's shape (no network) --------------------------------------------

/**
 * `{ ok: true, url }` for a link a seller listed at `sellerKey` may name, else
 * `{ ok: false, errorCode, error }`.
 *
 * AN ALLOWLIST, not a screen. The address is https, on exactly the listing's
 * host, on the default port, with no user name, password, query or fragment,
 * and its path is exactly ONE part: a word from FREE_PREVIEW_PATH_WORDS, bare
 * or with a trailing slash, ".html" or ".json". So nothing a seller writes
 * freely reaches a reader through the address (two earlier rules that screened
 * free paths for bad words each let an instruction through). The kept address
 * is rebuilt from the listing's host and the matched word, never copied from
 * what was sent. A seller listed under a path shares its host with others, so
 * a one-part address there is not its own: it names no link.
 */
export function freePreviewUrlFor(raw, sellerKey) {
  if (typeof raw !== "string" || !raw.trim()) return refusal("free_preview_not_text");
  const text = raw.trim();
  if (text.length > FREE_PREVIEW_URL_MAX) return refusal("free_preview_too_long");
  if (!text.slice(0, 8).toLowerCase().startsWith("https://")) return refusal("free_preview_not_https");
  let url, origin;
  try { url = new URL(text); origin = new URL(String(sellerKey)); } catch { return refusal("free_preview_not_plain"); }
  if (url.protocol !== "https:" || origin.protocol !== "https:") return refusal("free_preview_not_https");
  if (url.hostname !== origin.hostname || url.port !== "" || origin.port !== "") return refusal("free_preview_other_host");
  if (origin.pathname !== "/" && origin.pathname !== "") return refusal("free_preview_shared_host");
  if (url.username || url.password || text.includes("@") || text.includes("?") || text.includes("#") || url.search || url.hash) return refusal("free_preview_not_plain");
  // The path as it was sent (what follows the host), compared whole with each allowed form.
  const slash = text.indexOf("/", 8);
  const path = slash < 0 ? "" : text.slice(slash);
  for (const word of FREE_PREVIEW_PATH_WORDS) {
    for (const ending of FREE_PREVIEW_PATH_ENDINGS) {
      if (path === `/${word}${ending}` && url.pathname === path) return { ok: true, url: `https://${origin.hostname}/${word}${ending}` };
    }
  }
  return refusal("free_preview_not_plain");
}

// ---- the check (one guarded read, nothing kept) ---------------------------------

const PAYMENT_HEADERS = ["payment-required", "x-payment-required", "x-payment", "payment-signature", "accept-payment"];

/** True when a response's headers ask for payment. */
export function headersAskPayment(headers) {
  const get = (n) => { try { return headers?.get?.(n) ?? null; } catch { return null; } };
  if (PAYMENT_HEADERS.some((n) => get(n) !== null)) return true;
  const auth = get("www-authenticate");
  return typeof auth === "string" && authAsksPayment(auth);
}

/** The body up to `maxBytes`, or null when it is larger. The bytes are returned to the caller and kept nowhere. */
async function readCapped(res, maxBytes) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) { try { await res.body?.cancel?.(); } catch { /* nothing to end */ } return null; }
  if (!res.body?.getReader) { const b = Buffer.from(await res.arrayBuffer()); return b.length > maxBytes ? null : b; }
  const reader = res.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* already ended */ } return null; }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

/**
 * Check one link. `{ ok: true }` when it answers 200 with no payment request
 * inside the time and size bounds, else `{ ok: false, errorCode, error }`.
 * Never throws. `fetchImpl` is for tests only and is never the network path.
 */
let checkFetchForTest = null;
/** Tests only: a stand-in for the check's fetch (null restores the guarded probe). */
export function __setFreePreviewFetchForTest(fn) { checkFetchForTest = typeof fn === "function" ? fn : null; }
export async function checkFreePreview(url, { fetchImpl = null, timeoutMs = FREE_PREVIEW_TIMEOUT_MS, maxBytes = FREE_PREVIEW_MAX_BYTES } = {}) {
  fetchImpl ||= checkFetchForTest;
  const ctl = new AbortController();
  let timedOut = false, timer;
  const cut = new Promise((resolve) => { timer = setTimeout(() => { timedOut = true; ctl.abort(); resolve(refusal("free_preview_timeout")); }, timeoutMs); timer.unref?.(); });
  const run = (async () => {
    try {
      const opts = { method: "GET", headers: { accept: "*/*" }, timeoutMs, userAgent: CRAWLER_UA };
      // SSRF: the address is seller-supplied, so the network path is the guarded
      // probe (public addresses only, pinned connection, redirect: manual).
      const res = fetchImpl ? await fetchImpl(url, { ...opts, signal: ctl.signal }) : await probePublicUrl(url, opts);
      const end = async () => { try { await res.body?.cancel?.(); } catch { /* already ended */ } };
      if (res.status >= 300 && res.status < 400) { await end(); return refusal("free_preview_redirect"); }
      if (res.status === 402 || headersAskPayment(res.headers)) { await end(); return refusal("free_preview_asks_payment"); }
      if (res.status !== 200) { await end(); return refusal("free_preview_not_200"); }
      // A page that sends its reader elsewhere, or is a download, is not the page that was named.
      const header = (n) => { try { return res.headers?.get?.(n) ?? null; } catch { return null; } };
      // Any Refresh header at all: the page that was named must be the page a reader stays on.
      if (header("refresh") !== null) { await end(); return refusal("free_preview_redirect"); }
      if (String(header("content-disposition") || "").slice(0, 200).trimStart().toLowerCase().startsWith("attachment") || !previewTypeAllowed(header("content-type"))) { await end(); return refusal("free_preview_not_a_page"); }
      const body = await readCapped(res, maxBytes);
      if (body === null) return refusal("free_preview_too_large");
      // The scan (src/seller-free-preview-scan.js) reads the whole body (a longer
      // one was refused just above, never cut short) with no regular expression,
      // under its own time budget, and keeps nothing.
      const read = scanPreviewBody(body, { contentType: header("content-type") || "" });
      return read.ok ? { ok: true } : refusal(read.errorCode);
    } catch (e) {
      if (timedOut || e?.name === "TimeoutError" || e?.name === "AbortError") return refusal("free_preview_timeout");
      const said = String(e?.message || "").slice(0, 300).toLowerCase();
      const refused = e?.statusCode === 400 || e?.statusCode === 422 || ["private", "could not be resolved", "not allowed", "public"].some((w) => said.includes(w));
      return refusal(refused ? "free_preview_private_address" : "free_preview_unreachable");
    }
  })();
  try { return await Promise.race([run, cut]); } finally { clearTimeout(timer); }
}

// ---- the store ------------------------------------------------------------------

const isoOf = (ms) => new Date(ms).toISOString();
const msOf = (v) => { const n = typeof v === "number" ? v : Date.parse(String(v ?? "")); return Number.isFinite(n) ? n : 0; };
const entriesOf = (b) => (b && typeof b === "object" && b.entries && typeof b.entries === "object" && !Array.isArray(b.entries) ? b.entries : {});
const validRecord = (r) => Boolean(r && typeof r === "object" && typeof r.url === "string" && r.url && typeof r.checkedAt === "string");

/**
 * The previews, over one JSON document. `get` and `shownFor` read memory (a
 * serving path never waits); writes go through the document's update.
 * `check(url)` is checkFreePreview unless a test hands in its own.
 */
export function createFreePreviewStore({ doc, now = () => Date.now(), check = (url) => checkFreePreview(url), maxEntries = FREE_PREVIEW_MAX_ENTRIES } = {}) {
  if (!doc || typeof doc.update !== "function" || typeof doc.read !== "function") throw new Error("the free preview store needs a document");
  let entries = new Map();
  let loaded = false;
  let watcher = null; // told how many links are held, each time the document is read or written
  const adopt = (body) => { entries = new Map(Object.entries(entriesOf(body)).filter(([, r]) => validRecord(r))); loaded = true; try { watcher?.(entries.size); } catch { /* a watcher never breaks the store */ } };
  const watch = (fn) => { watcher = typeof fn === "function" ? fn : null; if (loaded) { try { watcher?.(entries.size); } catch { /* same */ } } };
  /** Read the document into memory. Never throws. */
  async function refresh() {
    try { const r = await doc.read({ quiet: true }); if (r?.ok) adopt(r.exists ? r.body : null); return Boolean(r?.ok); } catch { return false; }
  }
  async function write(mutate) {
    try {
      const r = await doc.update((b) => {
        const next = { ...entriesOf(b) };
        if (mutate(next) === false) return SKIP_UPDATE;
        return { v: 1, entries: next };
      }, { fallback: null });
      if (!r?.ok) return false;
      if (r.body) adopt(r.body); else await refresh();
      return true;
    } catch { return false; }
  }
  const get = (key) => (typeof key === "string" && entries.get(key)) || null;
  /** `{ url, checkedAt }` for a link that passed its last check, else null. */
  const shownFor = (key) => { const r = get(key); return r && r.passing === true && now() - msOf(r.checkedAt) < SHOWN_MAX_AGE_MS ? { url: r.url, checkedAt: r.checkedAt } : null; };
  /** Check `url` and keep the result for `key`. A first check that fails keeps nothing. */
  // `recheck`: the result of a scheduled re-check, written only if the stored
  // link is still the one that was read (compare-and-set inside the document's
  // own update, which re-reads the stored body: the file and the state
  // database alike), so a check in progress never brings back a link its
  // owner removed, nor reverts one the owner changed, here or in another process.
  async function set(key, url, { listingReadAt = 0, recheck = false } = {}) {
    const had = get(key);
    // Full: a new seller is refused (its listing is unchanged) and no one's link is dropped for it. A place frees
    // when a seller removes its link, and when the scheduled pass forgets a link that has not passed for
    // FAILING_KEEP_MS (a link of a seller no longer listed is among those). A seller already held can still change its link.
    if (!had && entries.size >= maxEntries) return refusal("free_preview_full");
    const verdict = await check(url);
    const at = isoOf(now());
    if (!verdict.ok && (!had || had.url !== url)) return { ...verdict, shown: false };
    let stale = false;
    const saved = await write((next) => {
      const cur = validRecord(next[key]) ? next[key] : null;
      if (recheck ? !cur || cur.url !== url : !verdict.ok && (!cur || cur.url !== url)) { stale = true; return false; }
      next[key] = verdict.ok
        ? { url, namedAt: cur && cur.url === url ? cur.namedAt : at, checkedAt: at, passing: true, listingReadAt: msOf(listingReadAt) }
        : { ...cur, checkedAt: at, passing: false, failingSince: cur?.failingSince || at, reason: verdict.errorCode, listingReadAt: msOf(listingReadAt) };
    });
    if (stale) { await refresh(); return { ok: false, stale: true, shown: false }; }
    if (!saved) return { ...refusal("free_preview_store_busy"), shown: false };
    return verdict.ok ? { ok: true, shown: true, url, checkedAt: at } : { ...verdict, shown: false };
  }
  // `onlyIfFailing`: the scheduled pass forgetting a link that failed for a week.
  // It names the link it judged, and the stored record is deleted only if it
  // still holds that link and is still failing (compare-and-set inside the
  // document's update: the file and the state database alike), so a link the
  // owner named meanwhile is never deleted in its place.
  async function remove(key, { onlyIfFailing = null } = {}) {
    if (!get(key) && !onlyIfFailing) return { ok: true, removed: false };
    let gone = false;
    const saved = await write((next) => {
      if (!(key in next)) return false;
      if (onlyIfFailing !== null && (next[key]?.url !== onlyIfFailing || next[key]?.passing === true)) return false;
      delete next[key]; gone = true; return true;
    });
    if (!gone && onlyIfFailing !== null) { await refresh(); return { ok: true, removed: false }; }
    return saved ? { ok: true, removed: gone } : refusal("free_preview_store_busy");
  }
  /** Stop showing `key`'s link without a read. */
  async function hide(key, reason) {
    const at = isoOf(now());
    return write((next) => {
      const cur = validRecord(next[key]) ? next[key] : null;
      if (!cur || cur.passing !== true) return false;
      next[key] = { ...cur, passing: false, failingSince: at, reason };
      return true;
    });
  }
  /** Is `key`'s link due a check: its listing was read again, or it has not been checked for a day. */
  function due(key, listingReadAt) {
    const r = get(key);
    if (!r) return false;
    const age = now() - msOf(r.checkedAt);
    if (age < RECHECK_MIN_GAP_MS) return false;
    return msOf(listingReadAt) > msOf(r.listingReadAt) || age >= RECHECK_MAX_AGE_MS;
  }
  /**
   * One pass of the re-check: up to `max` due links, one at a time.
   * `listing(key)` answers `{ listed: true, readAt }`, `{ listed: false }` (the
   * index is loaded and holds no such seller: the link is forgotten) or null
   * (not known now: nothing is done).
   *
   * `on: false` is the pass while the feature is switched off. It reads no
   * address. A link still counted as passing is marked not shown from now
   * (free_preview_off), and one not passing for FAILING_KEEP_MS is deleted, so
   * a link held when the switch went off is gone about 7 days later, and one
   * rechecked after the switch comes back is shown again.
   */
  async function recheckDue({ listing, max = RECHECKS_PER_TICK, on = true } = {}) {
    await refresh();
    const out = { checked: 0, hidden: 0, forgotten: 0 };
    // Least recently checked first, so no link waits behind the same few.
    for (const [key, r] of [...entries].sort((a, b) => msOf(a[1].checkedAt) - msOf(b[1].checkedAt))) {
      if (out.checked >= max) break;
      if (r.passing !== true && now() - msOf(r.failingSince || r.checkedAt) >= FAILING_KEEP_MS) {
        if ((await remove(key, { onlyIfFailing: r.url })).removed) out.forgotten++;
        continue;
      }
      if (!on) { if (r.passing === true && await hide(key, "free_preview_off")) out.hidden++; continue; }
      const l = listing(key);
      if (!l) continue;
      // A seller the index no longer holds: the link is hidden with no read, and forgotten later like any failing one.
      if (l.listed === false) {
        if (r.passing === true && await hide(key, "free_preview_not_listed")) out.hidden++;
        continue;
      }
      if (!due(key, l.readAt)) continue;
      out.checked++;
      const v = await set(key, r.url, { listingReadAt: l.readAt, recheck: true });
      if (!v.ok && !v.stale) out.hidden++;
    }
    return out;
  }
  return { refresh, get, shownFor, set, remove, hide, due, recheckDue, watch, size: () => entries.size, loaded: () => loaded };
}

// ---- this server's store and what a surface reads -----------------------------------

let own = null;
// This server's store tells the copy module whether a link is still held
// (the /privacy item prints while one is), and `onServed` hears each change.
let servedListener = null, servedLast = null;
function watchOwn(store) {
  store.watch((n) => {
    setFreePreviewHeld(n > 0);
    const served = freePreviewTextServed();
    if (served !== servedLast) { servedLast = served; try { servedListener?.(served); } catch { /* a listener never breaks the store */ } }
  });
  return store;
}
/** This server's store (made on first use). */
export function freePreviewStore() {
  return (own ||= watchOwn(createFreePreviewStore({ doc: createJsonDocument({ name: FREE_PREVIEW_DOC, file: process.env.SELLER_FREE_PREVIEW_FILE || join(dataRoot(), "seller-free-previews.json"), log: () => {} }) })));
}
export function __setFreePreviewStoreForTest(store) { own = store ? watchOwn(store) : null; if (!store) { setFreePreviewHeld(false); servedLast = null; } }

/**
 * The field a machine-readable row carries for `sellerKey`, or null: the link,
 * when it was last checked, the label, and the mark this repo puts on a third
 * party's text and links (`untrusted: true`). Null while the feature is off.
 */
export function freePreviewFieldFor(sellerKey, { env = process.env, store = null } = {}) {
  if (!freePreviewOn(env)) return null;
  const shown = (store || freePreviewStore()).shownFor(sellerKey);
  return shown ? { url: shown.url, checkedAt: shown.checkedAt, label: FREE_PREVIEW_LABEL, source: "seller", untrusted: true } : null;
}

/** The seller key of an outside row; null for one of our own. */
export const outsideSellerOf = (r) => (r && r.ours !== true && typeof r.seller === "string" && /^https?:\/\//.test(r.seller) ? r.seller : null);

/**
 * `rows` with `freePreview` added to each row whose seller has a shown link.
 * Order, length and every other field are unchanged, and a row is copied, not
 * edited, so a cached ranking is never touched. `sellerOf(row)` names the
 * row's seller key (null for our own rows). Off: the same array, untouched.
 */
export function withFreePreviews(rows, { sellerOf = outsideSellerOf, env = process.env, store = null } = {}) {
  if (!freePreviewOn(env) || !Array.isArray(rows)) return rows;
  const memo = new Map();
  return rows.map((row) => {
    const key = sellerOf(row);
    if (typeof key !== "string" || !key) return row;
    if (!memo.has(key)) memo.set(key, freePreviewFieldFor(key, { env, store }));
    const field = memo.get(key);
    return field ? { ...row, [FREE_PREVIEW_FIELD]: field } : row;
  });
}

/** An answer object with its `results` rows decorated and the note stated once when any row holds the field. */
export function answerWithFreePreviews(answer, opts = {}) {
  if (!freePreviewOn(opts.env || process.env) || !answer || typeof answer !== "object" || !Array.isArray(answer[opts.rowsKey || "results"])) return answer;
  const k = opts.rowsKey || "results";
  const rows = withFreePreviews(answer[k], opts);
  if (!rows.some((r, i) => r !== answer[k][i])) return answer;
  const out = { ...answer, [k]: rows, freePreviewNote: FREE_PREVIEW_NOTE };
  // A mark an answer carries off its enumerable fields (never cached) rides along.
  for (const name of Object.getOwnPropertyNames(answer)) if (!(name in out)) Object.defineProperty(out, name, Object.getOwnPropertyDescriptor(answer, name));
  return out;
}

// ---- the register call's part ---------------------------------------------------

/**
 * What a register call asked for: `{ asked: false }` (no field, or the feature
 * is off), `{ asked: true, remove: true }`, `{ asked: true, url }` or
 * `{ asked: true, refused }` for a link refused on its shape. No network.
 */
export function freePreviewAsk(body, sellerKey, { env = process.env } = {}) {
  if (!body || typeof body !== "object" || !Object.hasOwn(body, FREE_PREVIEW_FIELD)) return { asked: false };
  const raw = body[FREE_PREVIEW_FIELD];
  // Removing a link works whatever the switch says: only naming and showing are switched.
  if (raw === null || raw === "") return { asked: true, remove: true };
  if (!freePreviewOn(env)) return { asked: false };
  const v = freePreviewUrlFor(raw, sellerKey);
  return v.ok ? { asked: true, url: v.url } : { asked: true, refused: { errorCode: v.errorCode, error: v.error } };
}

/**
 * Apply an ask to a listed seller. `proven()` answers the owner proof's
 * verdict (`{ ok }` or `{ ok: false, reason }`) and is asked at most once.
 * Answers the `freePreview` part of the register answer. Never throws.
 */
export async function applyFreePreviewAsk(ask, sellerKey, { proven, listingReadAt = 0, store = null, env = process.env } = {}) {
  const s = store || freePreviewStore();
  if (!s.loaded()) await s.refresh();
  const had = s.get(sellerKey);
  // What the answer may say of the link as it stands: asked of the switch as it
  // is read (off, nothing is shown from that instant, whatever the store still
  // holds), and told only to a caller that proved it runs the origin.
  const shownNow = () => { if (!freePreviewOn(env)) return { shown: false }; const x = s.shownFor(sellerKey); return x ? { shown: true, ...x } : { shown: false }; };
  const needsProof = ask.remove ? Boolean(had) : FIRST_SET_NEEDS_PROOF || Boolean(had && had.url !== ask.url);
  if (ask.remove && !had) return { shown: false, removed: false };
  if (needsProof) {
    let v;
    try { v = await proven(); } catch { v = { ok: false, reason: "busy" }; }
    if (!v?.ok) {
      const code = v?.reason === "busy" || v?.reason === "caller-busy" ? "free_preview_proof_busy" : "free_preview_owner_proof_needed";
      // A refused request does not repeat the link: the caller has not shown it is the owner.
      return { changed: false, errorCode: code, error: FREE_PREVIEW_ERRORS[code] };
    }
  }
  if (ask.remove) {
    const r = await s.remove(sellerKey);
    return r.ok ? { shown: false, removed: true } : { ...shownNow(), changed: false, errorCode: r.errorCode, error: r.error };
  }
  const r = await s.set(sellerKey, ask.url, { listingReadAt });
  if (r.ok) return { shown: true, url: r.url, checkedAt: r.checkedAt, label: FREE_PREVIEW_LABEL };
  return { ...shownNow(), changed: false, errorCode: r.errorCode, error: r.error };
}

// ---- the scheduled re-check -------------------------------------------------------

let recheckTimer = null;
/**
 * Start the scheduled pass (idempotent; the timer does not hold the process
 * open). It runs WHATEVER the switch says: while the feature is off it reads
 * no address and only hides and forgets what is still held (recheckDue with
 * `on: false`), so switching off never leaves links kept for good.
 * `onServed(bool)` hears whether the /privacy item prints (the switch on, or a
 * link still held), once the store is read and on each change.
 */
export function startFreePreviewRechecks({ listing, everyMs = RECHECK_TICK_MS, env = process.env, onServed = null } = {}) {
  if (recheckTimer || typeof listing !== "function") return false;
  servedListener = typeof onServed === "function" ? onServed : null;
  servedLast = null;
  const store = freePreviewStore();
  store.refresh().catch(() => {});
  let running = false;
  recheckTimer = setInterval(() => {
    if (running) return;
    running = true;
    store.recheckDue({ listing, on: freePreviewOn(env) }).catch(() => {}).finally(() => { running = false; });
  }, everyMs);
  recheckTimer.unref?.();
  return true;
}
/** Stop the scheduled pass (tests). */
export function stopFreePreviewRechecks() { if (recheckTimer) clearInterval(recheckTimer); recheckTimer = null; servedListener = null; }
