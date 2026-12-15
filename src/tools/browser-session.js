// Browser sessions: one long-lived headless Chromium page per session, driven
// one step per call (goto, click, type, wait, extract, screenshot). Runs where
// the browser runs: in-process, or on the secretless worker (worker/server.js)
// when one is configured; the kit (browser-session-kit.js) validates the call,
// names the owner and dispatches here.
//
// Every page opens through render.js's openGuardedSessionPage: the validating
// egress proxy, the per-request public-host check, WebSockets, service workers
// and downloads refused, other windows closed. Each step's main-frame hops are
// checked again after it runs; a page that reached a host the browser may not
// load, or left http(s), ends its session with a 400.
//
// Ownership: a session is created for one owner key (a hash of the signed
// payer, made by the kit) and carries an unguessable id. A step names both;
// the owner key is compared in constant time, and a session held by another
// owner reads exactly like one that never existed (404).
//
// Bounds (all per process, so per browser): lifetime, idle timeout, steps per
// session, sessions per owner, sessions in all, bytes per session, the page's
// JavaScript heap, and one step at a time per session. A full service frees
// a slot from the caller's own idle sessions (past a short grace), or from a
// session already past the idle timeout, before it answers busy with a
// Retry-After (uncharged); it never closes another payer's live session. A
// full owner gives up its own least recently used idle session. An owner key
// that is a client address (FREE_MODE: `sharedOwner`, set by the kit) may be
// several people behind one address, so none of its sessions is treated as
// the caller's own: one is replaced or evicted only once past the idle
// timeout, and the session id stays the bearer every step must name.
// A step whose caller hangs up closes the session, and so does a hang-up
// while the page is still opening.
//
// One deadline covers the whole step: the action, the page checks after it,
// the state read and the heap read. Every page read has its own bound too,
// and a session whose step never answers (a page that busy-loops) is ended at
// the deadline; one still marked busy well past it is reclaimed by the
// sweeper and by a full server's eviction.
//
// The page is the site's: its script can rewrite any function in its own
// JavaScript world. So everything this module reads from the page (title,
// text, links, a table) is read in an isolated world (CDP
// Page.createIsolatedWorld), where the page's script cannot reach the
// built-ins, and cut there, so only a bounded value crosses to Node; Node cuts
// every field again. Fields are classified through Playwright's own utility
// world (getAttribute, the label's text), not the page's.
//
// robots.txt: every main-frame navigation the session starts (a goto, a
// click or a typed submit that navigates) is checked against the site's
// robots.txt before the request leaves (robots-gate.js, the same rules and
// token as the kit's goto check); a disallowed path is never requested and the
// step answers 403 with the session left open. A redirect into a disallowed
// path is found after the hop and ends the session (its page is not read).
//
// What is held, in memory only: the page, with the site's own cookies and
// storage, any text typed into it, and its history, for the session's life
// (idle 2 minutes, at most 10 minutes); then the browser context is discarded
// with everything in it. An ended session leaves a record (the owner hash and
// why it ended) for 30 minutes so its owner reads 410. Typed text is never
// logged or echoed (only its length).
import { minOf, pushAll } from "../spread-safe.js";
import { randomBytes } from "node:crypto";
import { secretEqual } from "../secret-equal.js";
import { openGuardedSessionPage, assertBrowserUrl, NAVIGATION_REFUSED } from "./render.js";
import { assertRobotsAllow, isRobotsRefusal } from "./robots-gate.js";
import { partialFields } from "../partial-answer.js";

export const BROWSER_SESSION_LIMITS = Object.freeze({
  lifetimeMs: 10 * 60_000,
  idleMs: 2 * 60_000,
  maxSteps: 60,
  maxPerOwner: 2,
  maxSessions: 4,
  evictGraceMs: 30_000,
  byteBudget: 100 * 1024 * 1024,
  perResourceMax: 25 * 1024 * 1024,
  heapMaxBytes: 256 * 1024 * 1024,
  gotoTimeoutMs: 25_000,
  actionTimeoutMs: 10_000,
  maxWaitMs: 15_000,
  stepDeadlineMs: 45_000,
  readTimeoutMs: 5_000,
  closeTimeoutMs: 5_000,
  stuckGraceMs: 15_000,
  settleMs: 5_000,
  textPreviewChars: 1000,
  maxTextChars: 20_000,
  maxLinks: 200,
  maxTableRows: 200,
  maxTableCols: 30,
  maxCellChars: 300,
  maxFullPageHeight: 5000,
  tombstoneMs: 30 * 60_000,
  maxTombstones: 2000,
});

let L = { ...BROWSER_SESSION_LIMITS };
let openPage = openGuardedSessionPage;
let robotsCheck = assertRobotsAllow;
let now = () => Date.now();

const sessions = new Map(); // id -> session
const tombstones = new Map(); // id -> { ownerKey, reason, endedAt }

function err(message, statusCode, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

const NOT_FOUND = "No open browser session with this sessionId for the paying wallet. Open one by calling without a sessionId (the first step must be goto).";

function sameOwner(a, b) {
  const x = String(a || ""), y = String(b || "");
  return x.length > 0 && secretEqual(x, y);
}

function newSessionId() {
  return `bs_${randomBytes(24).toString("base64url")}`;
}

function remember(id, ownerKey, reason) {
  if (tombstones.size >= L.maxTombstones) tombstones.delete(tombstones.keys().next().value);
  tombstones.set(id, { ownerKey, reason, endedAt: now() });
}

/** Close a session and remember why, for its owner's next step. */
export async function endSession(id, reason) {
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id);
  s.closed = true;
  s.closedReason = reason;
  remember(id, s.ownerKey, reason);
  // The page closes first, so a step in flight answers after it is gone. A
  // close that does not answer is not waited on past its bound: the session
  // has already left the map, so its slot is free either way.
  if (s.handle?.context) await within(s.handle.context.close().catch(() => {}), L.closeTimeoutMs, null);
  try { s.abort?.abort(); } catch { /* */ }
  return true;
}

/** Close `id` only when `ownerKey` holds it (the kit's after-answer cleanup). */
export async function endOwnedSession(id, ownerKey, reason) {
  const s = sessions.get(id);
  if (!s || !sameOwner(s.ownerKey, ownerKey)) return false;
  return endSession(id, reason);
}

// A step that has run past its deadline plus a grace has not answered: the
// session is stuck and is reclaimed like an expired one.
const stuck = (s, t) => s.busy && s.stepStartedAt != null && t - s.stepStartedAt >= L.stepDeadlineMs + L.stuckGraceMs;

function expiryReason(s, t = now()) {
  if (t >= s.expiresAt) return "lifetime";
  if (stuck(s, t)) return "stuck";
  if (!s.busy && t - s.lastUsed >= L.idleMs) return "idle";
  return null;
}

// `p`, or `fallback` once `ms` passes (the timer never holds the process).
function within(p, ms, fallback) {
  let timer = null;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); }),
  ]);
}

// Text from the page, cut again on this side whatever the page sent.
const cut = (v, max) => (typeof v === "string" ? v : "").slice(0, max);
const count = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0);

/** Close every session past its lifetime or idle timeout. */
export async function sweepSessions() {
  const t = now();
  for (const [id, s] of [...sessions]) {
    const why = expiryReason(s, t);
    if (why) await endSession(id, why);
  }
  for (const [id, tb] of [...tombstones]) if (t - tb.endedAt > L.tombstoneMs) tombstones.delete(id);
}

let sweeper = null;
function ensureSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => { sweepSessions().catch(() => {}); }, 15_000);
  sweeper.unref?.();
}

// Room for one more session of `ownerKey`, or a busy error. SYNCHRONOUS:
// the check and the claim happen in one turn of the event loop, so concurrent
// opens cannot all pass the check before any of them is counted. A session
// still opening is in the map (busy), so it counts against both limits.
// endSession removes a session from the map before its first await, so an
// eviction frees its slot at once; the closes are returned to be awaited
// after the claim.
function makeRoom(ownerKey, sharedOwner = false) {
  const t = now();
  const mine = [...sessions.values()].filter((s) => sameOwner(s.ownerKey, ownerKey));
  // A session the caller may give up as its own: never one under a shared
  // (address) owner key, which may be someone else's behind the same address.
  const ownSession = (s) => !sharedOwner && sameOwner(s.ownerKey, ownerKey);
  const evicted = [];
  const closing = [];
  // A stuck session (a step far past its deadline) is reclaimed first.
  for (const s of [...sessions.values()]) if (stuck(s, t)) closing.push(endSession(s.id, "stuck"));
  const mineNow = mine.filter((s) => sessions.has(s.id));
  if (mineNow.length >= L.maxPerOwner) {
    const idle = mineNow.filter((s) => !s.busy && (ownSession(s) || t - s.lastUsed >= L.idleMs)).sort((a, b) => a.lastUsed - b.lastUsed);
    if (!idle.length) {
      if (sharedOwner) {
        const soonest = minOf(mineNow.map((s) => Math.min(s.expiresAt - t, s.busy ? L.stepDeadlineMs : L.idleMs - (t - s.lastUsed))));
        const wait = Math.max(1, Math.min(120, Math.ceil(soonest / 1000)));
        throw Object.assign(err(`This address already has ${mineNow.length} browser sessions open, and none is past the idle timeout; retry in ${wait} s.`, 429, { retryAfter: wait }), { closing });
      }
      throw Object.assign(err(`This wallet already has ${mineNow.length} browser sessions with a step running; retry when one finishes.`, 429, { retryAfter: 5 }), { closing });
    }
    closing.push(endSession(idle[0].id, "replaced"));
    evicted.push(idle[0].id);
  }
  if (sessions.size >= L.maxSessions) {
    // Only the caller's own idle session gives its slot up; another payer's
    // is reclaimed only once it has passed the idle timeout (it has ended by
    // the published limits, the sweep has not reached it yet). Otherwise the
    // caller is answered busy (503, uncharged) and nobody's session closes.
    const reclaimable = (s) => !s.busy && (ownSession(s) ? t - s.lastUsed >= L.evictGraceMs : t - s.lastUsed >= L.idleMs);
    const candidates = [...sessions.values()].filter(reclaimable).sort((a, b) => a.lastUsed - b.lastUsed);
    if (!candidates.length) {
      const freeIn = (s) => (s.busy ? L.stepDeadlineMs : (ownSession(s) ? L.evictGraceMs : L.idleMs) - (t - s.lastUsed));
      const soonest = minOf([...sessions.values()].map((s) => Math.min(s.expiresAt - t, freeIn(s))));
      const wait = Math.max(1, Math.min(60, Math.ceil(soonest / 1000)));
      throw Object.assign(err(`Every browser session on this server is in use; retry in ${wait} s.`, 503, { retryAfter: wait }), { closing });
    }
    closing.push(endSession(candidates[0].id, "evicted"));
  }
  return { evicted, closing };
}

// Run `fn` (a function source over one JSON argument) in an isolated world of
// the main frame: the page's own script cannot reach the built-ins it uses,
// and `fn` cuts its answer there. Bounded by readTimeoutMs; `fallback` when
// the page does not answer (a busy page) or the read fails.
async function readIsolated(s, fn, arg, fallback) {
  const page = s.handle.page;
  const cdp = s.handle.cdp;
  const run = async () => {
    if (!cdp) return page.evaluate(fn, arg); // a stand-in page without CDP (none in production)
    const tree = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: "agent402-session-read" });
    const r = await cdp.send("Runtime.evaluate", { expression: `(${fn.toString()})(${JSON.stringify(arg)})`, contextId: executionContextId, returnByValue: true, awaitPromise: false });
    if (r.exceptionDetails) throw new Error("page read failed");
    return r.result?.value;
  };
  const v = await within(run().catch(() => fallback), L.readTimeoutMs, fallback);
  return v && typeof v === "object" ? v : fallback;
}

// What the page looks like now, read in the page. Bounded.
async function pageState(s) {
  const page = s.handle.page;
  const read = await readIsolated(s, (max) => {
    const raw = (document.body && document.body.innerText) || "";
    const text = String(raw).replace(/\s+/g, " ").trim();
    return { title: String(document.title || "").slice(0, 300), textChars: text.length, textPreview: text.slice(0, max) };
  }, L.textPreviewChars, { title: "", textChars: 0, textPreview: "" });
  return { url: cut(page.url(), 2000), title: cut(read.title, 300), status: s.lastStatus, textPreview: cut(read.textPreview, L.textPreviewChars), textChars: count(read.textChars) };
}

function locatorFor(page, { selector, text }) {
  if (selector) return page.locator(selector).first();
  return page.getByText(text, { exact: false }).first();
}

// Fields a session never types into: marked as a password, a one-time code
// or a payment card (type="password", or an autocomplete token for one), or
// recognized as one by the words of its name, id, label, aria-label or
// placeholder (card number, CVV/CVC/CSC, security code, expiry, password,
// passcode, one-time code, OTP).
const SENSITIVE_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i;
const SENSITIVE_WORDS = /(?:card[\s_-]*(?:number|num|no)|cardnumber|ccnum|cc[\s_-]*(?:number|num|no)|credit[\s_-]*card|debit[\s_-]*card|\bcvv2?\b|\bcvc2?\b|\bcsc\b|security[\s_-]*code|card[\s_-]*(?:code|verification)|\bexp(?:iry|iration)?[\s_-]*(?:date|month|year|mm|yy)\b|\bexpir(?:y|ation|es)\b|\bmm[\s_/-]*yy\b|passw(?:or)?d|passcode|pass[\s_-]*phrase|one[\s_-]*time[\s_-]*(?:code|password|pin|pass)|\botp\b|verification[\s_-]*code)/i;

/** True when a field's attributes or label mark or name it as a password,
 *  one-time code or payment card field. Pure (the test reads it). */
export function sensitiveField({ type = "", autocomplete = "", words = [] } = {}) {
  if (String(type).trim().toLowerCase() === "password") return true;
  if (SENSITIVE_AUTOCOMPLETE.test(String(autocomplete))) return true;
  return words.some((w) => typeof w === "string" && SENSITIVE_WORDS.test(w.slice(0, 300)));
}

// A field's type, autocomplete and naming words, read through Playwright's
// utility world (not the page's), each bounded.
async function fieldKind(loc) {
  const attr = (name) => loc.getAttribute(name, { timeout: L.actionTimeoutMs }).then((v) => cut(v, 300)).catch(() => "");
  const [type, autocomplete, name, id, aria, placeholder] = await Promise.all(["type", "autocomplete", "name", "id", "aria-label", "placeholder"].map(attr));
  const labelOf = async () => {
    const texts = [];
    const own = loc.locator("xpath=ancestor::label[1]");
    if (await own.count().catch(() => 0)) texts.push(await own.first().innerText({ timeout: L.actionTimeoutMs }).catch(() => ""));
    if (id) {
      const page = loc.page();
      const byFor = page.locator(`label[for="${id.replace(/["\\]/g, "\\$&")}"]`);
      if (await byFor.count().catch(() => 0)) texts.push(await byFor.first().innerText({ timeout: L.actionTimeoutMs }).catch(() => ""));
    }
    return texts.map((t) => cut(t, 300));
  };
  return { type, autocomplete, words: [name, id, aria, placeholder, ...(await labelOf())] };
}

// Run `act` and, when it started a main-frame navigation within a short
// grace, wait (bounded) for the new document's DOMContentLoaded.
async function withSettle(page, act) {
  let started = false;
  const onRequest = (r) => { try { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) started = true; } catch { /* closed */ } };
  page.on("request", onRequest);
  const loaded = page.waitForEvent("domcontentloaded", { timeout: L.actionTimeoutMs + L.settleMs }).catch(() => null);
  try {
    await act();
    if (!started) await new Promise((r) => setTimeout(r, 300));
    if (started) await Promise.race([loaded, new Promise((r) => setTimeout(r, L.settleMs))]);
  } finally {
    page.off("request", onRequest);
  }
}

async function runAction(s, step) {
  const page = s.handle.page;
  switch (step.action) {
    case "goto": {
      const url = await assertBrowserUrl(step.url);
      let response = null;
      try {
        response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: L.gotoTimeoutMs });
      } catch (e) {
        robotsHeld(s);
        await s.handle.nav.assertAllowed();
        throw err(`The page could not be loaded: ${String(e?.message || e).split("\n")[0].slice(0, 200)}`, 502, { attribution: "upstream" });
      }
      s.lastStatus = response ? response.status() : null;
      await page.waitForLoadState("networkidle", { timeout: L.settleMs }).catch(() => {});
      return { action: "goto", ok: true, status: s.lastStatus };
    }
    case "click": {
      const before = page.url();
      try {
        await withSettle(page, () => locatorFor(page, step).click({ timeout: L.actionTimeoutMs }));
      } catch (e) {
        throw err(`No clickable element matched ${step.selector ? `selector ${JSON.stringify(step.selector)}` : `text ${JSON.stringify(step.text)}`} within ${L.actionTimeoutMs / 1000} s. The session is still open.`, 422);
      }
      return { action: "click", ok: true, navigated: page.url() !== before };
    }
    case "type": {
      const loc = locatorFor(page, { selector: step.selector });
      try {
        await loc.waitFor({ state: "attached", timeout: L.actionTimeoutMs });
      } catch {
        throw err(`No field matched selector ${JSON.stringify(step.selector)} within ${L.actionTimeoutMs / 1000} s. The session is still open.`, 422);
      }
      if (sensitiveField(await fieldKind(loc))) {
        throw err("This field is marked or recognized as a password, a one-time code or a payment card; browser sessions do not type into such fields. The session is still open.", 422);
      }
      const before = page.url();
      try {
        await loc.fill(step.text, { timeout: L.actionTimeoutMs });
        if (step.submit) await withSettle(page, () => loc.press("Enter", { timeout: L.actionTimeoutMs }));
      } catch {
        throw err(`The field matched by selector ${JSON.stringify(step.selector)} could not be filled within ${L.actionTimeoutMs / 1000} s. The session is still open.`, 422);
      }
      // The typed text is never echoed or logged: only its length.
      return { action: "type", ok: true, typedChars: step.text.length, submitted: step.submit === true, navigated: page.url() !== before };
    }
    case "wait": {
      const started = now();
      try {
        await page.locator(step.selector).first().waitFor({ state: "visible", timeout: step.timeoutMs });
      } catch {
        throw err(`Selector ${JSON.stringify(step.selector)} did not appear within ${step.timeoutMs / 1000} s. The session is still open.`, 422);
      }
      return { action: "wait", ok: true, found: true, waitedMs: now() - started };
    }
    case "extract":
      return extract(s, step);
    case "screenshot": {
      const opts = { type: "png", timeout: L.actionTimeoutMs };
      if (step.fullPage) {
        const dims = await readIsolated(s, () => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight }), null, null);
        const vp = page.viewportSize() || { width: 1280, height: 800 };
        opts.fullPage = true;
        opts.clip = { x: 0, y: 0, width: Math.min(count(dims?.w) || vp.width, vp.width), height: Math.min(count(dims?.h) || vp.height, L.maxFullPageHeight) };
      }
      const png = await page.screenshot(opts);
      return { action: "screenshot", ok: true, fullPage: step.fullPage === true, bytes: png.length, pngBase64: png.toString("base64"), ...(step.fullPage ? { heightCapPx: L.maxFullPageHeight } : {}) };
    }
    default:
      throw err(`Unknown action ${JSON.stringify(step.action)}`, 400);
  }
}

async function extract(s, step) {
  const page = s.handle.page;
  const scope = step.selector || null;
  if (scope) {
    const n = await within(page.locator(scope).count().catch(() => 0), L.readTimeoutMs, 0);
    if (!n) throw err(`No element matched selector ${JSON.stringify(scope)}. The session is still open.`, 422);
  }
  if (step.what === "text") {
    const read = await readIsolated(s, ({ sel, max }) => {
      const el = sel ? document.querySelector(sel) : document.body;
      const text = String((el && el.innerText) || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
      return { text: text.slice(0, max), chars: text.length };
    }, { sel: scope, max: L.maxTextChars }, null);
    if (!read) throw err(`The page did not answer the read within ${L.readTimeoutMs / 1000} s. The session is still open.`, 422);
    const out = cut(read.text, L.maxTextChars);
    const chars = Math.max(count(read.chars), out.length);
    return { action: "extract", ok: true, what: "text", text: out, textChars: chars, textPartial: partialFields(chars, out.length) };
  }
  if (step.what === "links") {
    const all = await readIsolated(s, ({ sel, max }) => {
      const root = sel ? document.querySelector(sel) : document;
      const anchors = root ? root.querySelectorAll("a[href]") : [];
      const links = [];
      let matched = 0;
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        const href = String(a.href || "");
        if (!/^https?:/i.test(href)) continue;
        matched++;
        if (links.length < max) links.push({ text: String(a.innerText || a.getAttribute("aria-label") || "").slice(0, 2000).replace(/\s+/g, " ").trim().slice(0, 200), href: href.slice(0, 2000) });
      }
      return { links, matched };
    }, { sel: scope, max: L.maxLinks }, null);
    if (!all) throw err(`The page did not answer the read within ${L.readTimeoutMs / 1000} s. The session is still open.`, 422);
    const links = (Array.isArray(all.links) ? all.links : []).slice(0, L.maxLinks).map((l) => ({ text: cut(l?.text, 200), href: cut(l?.href, 2000) })).filter((l) => /^https?:/i.test(l.href));
    return { action: "extract", ok: true, what: "links", links, linksPartial: partialFields(Math.max(count(all.matched), links.length), links.length) };
  }
  // table
  const t = await readIsolated(s, ({ sel, maxRows, maxCols, maxCell }) => {
    const table = document.querySelector(sel || "table");
    if (!table || table.tagName !== "TABLE") return { none: true };
    const cell = (c) => String(c.innerText || "").slice(0, maxCell * 4).replace(/\s+/g, " ").trim().slice(0, maxCell);
    const cellsOf = (r) => { const out = []; for (let i = 0; i < r.cells.length && out.length < maxCols; i++) out.push(cell(r.cells[i])); return out; };
    const rows = table.rows;
    let head = table.tHead && table.tHead.rows[0];
    if (!head && rows[0]) { let allTh = rows[0].cells.length > 0; for (let i = 0; i < rows[0].cells.length; i++) if (rows[0].cells[i].tagName !== "TH") allTh = false; if (allTh) head = rows[0]; }
    const headers = head ? cellsOf(head) : [];
    const data = [];
    let matched = 0;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] === head) continue;
      matched++;
      if (data.length < maxRows) data.push(cellsOf(rows[i]));
    }
    return { headers, rows: data, matched };
  }, { sel: scope, maxRows: L.maxTableRows, maxCols: L.maxTableCols, maxCell: L.maxCellChars }, null);
  if (!t) throw err(`The page did not answer the read within ${L.readTimeoutMs / 1000} s. The session is still open.`, 422);
  if (t.none) throw err(`No table matched ${scope ? `selector ${JSON.stringify(scope)}` : "on the page"}. The session is still open.`, 422);
  const cellsCut = (r) => (Array.isArray(r) ? r : []).slice(0, L.maxTableCols).map((c) => cut(c, L.maxCellChars));
  const headers = cellsCut(t.headers);
  const rows = (Array.isArray(t.rows) ? t.rows : []).slice(0, L.maxTableRows).map(cellsCut);
  return { action: "extract", ok: true, what: "table", headers, rows, rowsPartial: partialFields(Math.max(count(t.matched), rows.length), rows.length) };
}

// After a step: the page must still be on a public http(s) page.
async function checkPage(s) {
  await s.handle.nav.assertAllowed();
  const u = s.handle.page.url();
  if (u !== "about:blank" && !/^https?:/i.test(u)) throw err(NAVIGATION_REFUSED, 400);
}

// ---- robots.txt on every main-frame navigation ----
const isMainNav = (page, r) => { try { return r.isNavigationRequest() && r.frame() === page.mainFrame(); } catch { return false; } };

// Before a main-frame navigation leaves: a path the site's robots.txt
// disallows is never requested, and the step answers 403.
async function watchRobots(s) {
  const page = s.handle.page;
  if (typeof page.route !== "function") return;
  s.robotsRefused = null;
  s.redirectHops = [];
  await page.route("**/*", async (route) => {
    const r = route.request();
    if (!isMainNav(page, r) || !/^https?:/i.test(r.url())) return route.fallback().catch(() => {});
    try {
      await within(robotsCheck(r.url()), L.readTimeoutMs + 1000, null);
    } catch (e) {
      // Answered here with a 204 (no content): the request never leaves and
      // the browser stays on the page it was on.
      if (isRobotsRefusal(e)) { s.robotsRefused = s.robotsRefused || e; return route.fulfill({ status: 204, body: "" }).catch(() => {}); }
    }
    return route.fallback().catch(() => {});
  });
  // A redirect hop is not routed: recorded here and read after the step.
  if (typeof page.on === "function") page.on("request", (r) => {
    try { if (r.redirectedFrom() && isMainNav(page, r) && s.redirectHops.length < 20) s.redirectHops.push(r.url()); } catch { /* closed */ }
  });
}

// A navigation the route refused: the 403, the session left open.
function robotsHeld(s) {
  const e = s.robotsRefused;
  if (!e) return;
  s.robotsRefused = null;
  throw Object.assign(err(`${e.message}. The session is still open.`, 403), { robotsDisallowed: true, robotsRule: e.robotsRule, robotsUrl: e.robotsUrl, hint: e.hint, fix: e.fix });
}

// A redirect that landed on a disallowed path: the session ends unread.
async function robotsAfterRedirects(s) {
  const hops = s.redirectHops || [];
  s.redirectHops = [];
  for (const u of hops) {
    try { await within(robotsCheck(u), L.readTimeoutMs + 1000, null); } catch (e) {
      if (!isRobotsRefusal(e)) continue;
      // The step's catch ends the session (`endsSession`), so this answer,
      // not the closed-session one, reaches the caller.
      throw Object.assign(err(`${e.message}. A redirect led there, so the session was closed.`, 403), { robotsDisallowed: true, robotsRule: e.robotsRule, robotsUrl: e.robotsUrl, endsSession: "robots-refused" });
    }
  }
}

async function heapTooLarge(s) {
  if (!s.handle.cdp) return false;
  const h = await within(s.handle.cdp.send("Runtime.getHeapUsage").catch(() => null), L.readTimeoutMs, null);
  return Number(h?.usedSize) > L.heapMaxBytes;
}

function sessionView(s) {
  return {
    id: s.id,
    opened: s.openedNow === true,
    stepsUsed: s.steps,
    stepsLeft: Math.max(0, L.maxSteps - s.steps),
    expiresAt: new Date(s.expiresAt).toISOString(),
    idleTimeoutSeconds: Math.round(L.idleMs / 1000),
    closed: s.closed === true,
    ...(s.closed ? { closedReason: s.closedReason } : {}),
  };
}

/**
 * Run one step. `call` = { ownerKey, sharedOwner?, sessionId?, step, close? } (validated by
 * the kit). Returns { session, step, page }. A hang-up (`signal`) closes the
 * session. Errors carry statusCode (4xx before or without work, 502 for a
 * page that could not load, 503 busy with retryAfter).
 */
export async function runSessionStep(call, { signal } = {}) {
  const { ownerKey, sessionId, step } = call || {};
  const sharedOwner = call?.sharedOwner === true;
  if (typeof ownerKey !== "string" || ownerKey.length < 16) throw err("browser session owner missing", 500);
  if (signal?.aborted) throw err("The connection closed before the step started; nothing ran.", 499);
  ensureSweeper();
  let s;
  const evicted = [];
  if (sessionId) {
    s = sessions.get(sessionId);
    if (!s || !sameOwner(s.ownerKey, ownerKey)) {
      const tb = tombstones.get(sessionId);
      if (tb && sameOwner(tb.ownerKey, ownerKey)) throw err(`This browser session has ended (${tb.reason}). Open a new one by calling without a sessionId.`, 410, { closedReason: tb.reason });
      throw err(NOT_FOUND, 404);
    }
    const why = expiryReason(s);
    if (why) { await endSession(s.id, why); throw err(`This browser session has ended (${why}). Open a new one by calling without a sessionId.`, 410, { closedReason: why }); }
    if (s.busy) throw err("A step is already running in this session; send the next one when it answers.", 409, { retryAfter: 2 });
    if (s.steps >= L.maxSteps) { await endSession(s.id, "steps"); throw err(`This browser session used its ${L.maxSteps} steps and has ended. Open a new one.`, 410, { closedReason: "steps" }); }
    s.openedNow = false;
  } else {
    if (step.action !== "goto") throw err('A new session starts with a "goto" step (give "url").', 400);
    // A URL the guard refuses opens nothing.
    await assertBrowserUrl(step.url);
    if (signal?.aborted) throw err("The connection closed before the step started; nothing ran.", 499);
    // Check and claim in one synchronous step (makeRoom's comment).
    let room;
    try { room = makeRoom(ownerKey, sharedOwner); } catch (e) { await Promise.all(e.closing || []); delete e.closing; throw e; }
    pushAll(evicted, room.evicted);
    const id = newSessionId();
    const t = now();
    s = { id, ownerKey, createdAt: t, lastUsed: t, expiresAt: t + L.lifetimeMs, steps: 0, busy: true, stepStartedAt: t, closed: false, lastStatus: null, openedNow: true, handle: null };
    sessions.set(id, s);
    await Promise.all(room.closing);
    try {
      s.handle = await openPage({ perResourceMax: L.perResourceMax, byteBudget: L.byteBudget, onTrip: () => { endSession(id, "bytes").catch(() => {}); } });
      if (s.closed || !sessions.has(id)) { await within(s.handle.context?.close().catch(() => {}), L.closeTimeoutMs, null); throw err(`The session was closed while it opened (${s.closedReason || "closed"}).`, 410); }
      // A caller that hung up while the page opened is answered by nobody:
      // the page is closed now, never left for the idle sweep.
      if (signal?.aborted) { await endSession(id, "caller-disconnected"); throw err("The connection closed while the session opened; it was closed.", 499); }
      await watchRobots(s);
    } catch (e) {
      if (sessions.get(id) === s) { if (s.handle) await endSession(id, "open-failed"); else sessions.delete(id); }
      throw e;
    }
    s.busy = false;
  }

  // The step's deadline: its own, or sooner when the paid call carries a
  // shorter time left (the kit hands over what the run's ceiling has left:
  // the connector's deadline, a short-lived payment's expiry), so a step is
  // never finished after its answer can be delivered or settled.
  const given = Number(call?.stepDeadlineMs);
  const stepMs = Number.isFinite(given) && given > 0 ? Math.max(1, Math.min(L.stepDeadlineMs, Math.floor(given))) : L.stepDeadlineMs;
  s.busy = true;
  s.stepStartedAt = now();
  s.steps++;
  const ac = new AbortController();
  s.abort = ac;
  const onHangup = () => { endSession(s.id, "caller-disconnected").catch(() => {}); };
  signal?.addEventListener?.("abort", onHangup, { once: true });
  let timer = null;
  const closedError = () => err(
    s.closedReason === "caller-disconnected" ? "The connection closed during the step; the session was closed."
      : s.closedReason === "bytes" ? "The pages loaded in this session passed its byte budget; the session was closed."
      : `The session was closed during the step (${s.closedReason || "closed"}).`,
    s.closedReason === "caller-disconnected" ? 499 : s.closedReason === "bytes" ? 413 : 410,
    { closedReason: s.closedReason || "closed" },
  );
  try {
    // ONE deadline over the whole step: the action, the checks after it, the
    // state read and the heap read.
    const whole = (async () => {
      let result;
      try { result = await runAction(s, step); } catch (e) { robotsHeld(s); throw e; }
      robotsHeld(s);
      if (s.closed) throw closedError();
      await checkPage(s);
      await robotsAfterRedirects(s);
      const page = await pageState(s);
      if (s.closed) throw closedError();
      const heavy = await heapTooLarge(s);
      return { result, page, heavy };
    })();
    whole.catch(() => {}); // settled by the race below; a late rejection is not unhandled
    const { result, page, heavy } = await Promise.race([
      whole,
      new Promise((_, reject) => { timer = setTimeout(() => reject(stepMs < L.stepDeadlineMs ? err("The step could not finish inside the time this paid call has left; the session was closed.", 504) : err(`The step exceeded ${L.stepDeadlineMs / 1000} s; the session was closed.`, 504)), stepMs); timer.unref?.(); }),
      new Promise((_, reject) => { ac.signal.addEventListener("abort", () => reject(closedError()), { once: true }); }),
    ]);
    if (heavy) await endSession(s.id, "memory");
    else if (call.close === true) await endSession(s.id, "closed");
    else if (s.steps >= L.maxSteps) await endSession(s.id, "steps");
    if (s.openedNow && evicted.length) result.replacedSessionIds = evicted;
    return { session: sessionView(s), step: result, page };
  } catch (e) {
    // Closed under the step (a hang-up, the byte budget, an expiry): the
    // browser's own error says only that its target closed.
    if (s.closed && !(e?.statusCode && e.closedReason)) {
      if (e?.statusCode !== 504) throw closedError();
    }
    // A refused navigation, a deadline, an unexpected browser error, or a new
    // session whose first step failed ends the session. A step that missed
    // its element (422), a page that did not load (502) or a refused goto URL
    // on an open session leaves it open.
    const refused = e?.statusCode === 400 && e.message === NAVIGATION_REFUSED;
    const ends = refused || !!e?.endsSession || s.openedNow || !e?.statusCode || e.statusCode === 504 || e.statusCode === 499 || e.statusCode === 413;
    if (!s.closed && ends) await endSession(s.id, refused ? "navigation-refused" : e?.endsSession ? e.endsSession : s.openedNow ? "open-failed" : e?.statusCode === 504 ? "step-deadline" : "step-failed");
    if (e?.endsSession) { e.closedReason = e.endsSession; delete e.endsSession; }
    if (!e?.statusCode) throw err(`The browser step failed: ${String(e?.message || e).split("\n")[0].slice(0, 200)}. The session was closed.`, 502, { attribution: "upstream" });
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onHangup);
    s.busy = false;
    s.stepStartedAt = null;
    s.abort = null;
    s.lastUsed = now();
  }
}

/** The worker's (and the in-process path's) single entry: a step, or a close. */
export async function browserSessionCall(input, { signal } = {}) {
  if (input?.op === "end") return { ended: await endOwnedSession(String(input.sessionId || ""), String(input.ownerKey || ""), String(input.reason || "closed")) };
  return runSessionStep(input, { signal });
}

export const __test = {
  sessions,
  tombstones,
  setLimits: (over) => { L = { ...BROWSER_SESSION_LIMITS, ...(over || {}) }; },
  setOpenPage: (fn) => { openPage = fn || openGuardedSessionPage; },
  setRobots: (fn) => { robotsCheck = fn || assertRobotsAllow; },
  setNow: (fn) => { now = fn || (() => Date.now()); },
  reset: async () => {
    for (const id of [...sessions.keys()]) await endSession(id, "reset");
    tombstones.clear();
  },
  stopSweeper: () => { if (sweeper) clearInterval(sweeper); sweeper = null; },
};
