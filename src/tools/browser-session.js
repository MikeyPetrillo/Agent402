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
// JavaScript heap, and one step at a time per session. A full service evicts
// the session idle longest (past a short grace) before it answers busy with a
// Retry-After; a full owner gives up its own least recently used idle session.
// A step whose caller hangs up closes the session.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { openGuardedSessionPage, assertBrowserUrl, NAVIGATION_REFUSED } from "./render.js";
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
let now = () => Date.now();

const sessions = new Map(); // id -> session
const tombstones = new Map(); // id -> { ownerKey, reason, endedAt }

function err(message, statusCode, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

const NOT_FOUND = "No open browser session with this sessionId for the paying wallet. Open one by calling without a sessionId (the first step must be goto).";

function sameOwner(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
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
  // The page closes first, so a step in flight answers after it is gone.
  await s.handle?.context?.close().catch(() => {});
  try { s.abort?.abort(); } catch { /* */ }
  return true;
}

/** Close `id` only when `ownerKey` holds it (the kit's after-answer cleanup). */
export async function endOwnedSession(id, ownerKey, reason) {
  const s = sessions.get(id);
  if (!s || !sameOwner(s.ownerKey, ownerKey)) return false;
  return endSession(id, reason);
}

function expiryReason(s, t = now()) {
  if (t >= s.expiresAt) return "lifetime";
  if (!s.busy && t - s.lastUsed >= L.idleMs) return "idle";
  return null;
}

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

// Room for one more session of `ownerKey`, or a busy error.
async function makeRoom(ownerKey) {
  const t = now();
  const mine = [...sessions.values()].filter((s) => sameOwner(s.ownerKey, ownerKey));
  const evicted = [];
  if (mine.length >= L.maxPerOwner) {
    const idle = mine.filter((s) => !s.busy).sort((a, b) => a.lastUsed - b.lastUsed);
    if (!idle.length) throw err(`This wallet already has ${mine.length} browser sessions with a step running; retry when one finishes.`, 429, { retryAfter: 5 });
    await endSession(idle[0].id, "replaced");
    evicted.push(idle[0].id);
  }
  if (sessions.size >= L.maxSessions) {
    const candidates = [...sessions.values()].filter((s) => !s.busy && t - s.lastUsed >= L.evictGraceMs).sort((a, b) => a.lastUsed - b.lastUsed);
    if (!candidates.length) {
      const soonest = Math.min(...[...sessions.values()].map((s) => Math.min(s.expiresAt - t, s.busy ? L.stepDeadlineMs : L.evictGraceMs - (t - s.lastUsed))));
      const wait = Math.max(1, Math.min(60, Math.ceil(soonest / 1000)));
      throw err(`Every browser session on this server is in use; retry in ${wait} s. Nothing was charged.`, 503, { retryAfter: wait });
    }
    await endSession(candidates[0].id, "evicted");
  }
  return evicted;
}

// What the page looks like now, read in the page. Bounded.
async function pageState(s) {
  const page = s.handle.page;
  const read = await page.evaluate((max) => {
    const raw = (document.body && document.body.innerText) || "";
    const text = raw.replace(/\s+/g, " ").trim();
    return { title: document.title || "", textChars: text.length, textPreview: text.slice(0, max) };
  }, L.textPreviewChars).catch(() => ({ title: "", textChars: 0, textPreview: "" }));
  return { url: page.url(), title: String(read.title).slice(0, 300), status: s.lastStatus, textPreview: read.textPreview, textChars: read.textChars };
}

function locatorFor(page, { selector, text }) {
  if (selector) return page.locator(selector).first();
  return page.getByText(text, { exact: false }).first();
}

const CREDENTIAL_AUTOCOMPLETE = /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/i;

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
      let kind;
      try {
        kind = await loc.evaluate((el) => ({ type: String(el.getAttribute("type") || "").toLowerCase(), autocomplete: String(el.getAttribute("autocomplete") || "") }), null, { timeout: L.actionTimeoutMs });
      } catch {
        throw err(`No field matched selector ${JSON.stringify(step.selector)} within ${L.actionTimeoutMs / 1000} s. The session is still open.`, 422);
      }
      if (kind.type === "password" || CREDENTIAL_AUTOCOMPLETE.test(kind.autocomplete)) {
        throw err("This field takes a password, a one-time code or a payment card; browser sessions do not type into such fields. The session is still open.", 422);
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
        const dims = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })).catch(() => null);
        const vp = page.viewportSize() || { width: 1280, height: 800 };
        opts.fullPage = true;
        opts.clip = { x: 0, y: 0, width: Math.min(dims?.w || vp.width, vp.width), height: Math.min(dims?.h || vp.height, L.maxFullPageHeight) };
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
    const n = await page.locator(scope).count().catch(() => 0);
    if (!n) throw err(`No element matched selector ${JSON.stringify(scope)}. The session is still open.`, 422);
  }
  if (step.what === "text") {
    const text = await page.evaluate((sel) => {
      const el = sel ? document.querySelector(sel) : document.body;
      return ((el && el.innerText) || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    }, scope);
    const out = text.slice(0, L.maxTextChars);
    return { action: "extract", ok: true, what: "text", text: out, textChars: text.length, textPartial: partialFields(text.length, out.length) };
  }
  if (step.what === "links") {
    const all = await page.evaluate(({ sel, max }) => {
      const root = sel ? document.querySelector(sel) : document;
      const anchors = root ? Array.from(root.querySelectorAll("a[href]")) : [];
      const links = [];
      for (const a of anchors) {
        const href = a.href;
        if (!/^https?:/i.test(href)) continue;
        if (links.length < max) links.push({ text: (a.innerText || a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 200), href: href.slice(0, 2000) });
      }
      return { links, matched: anchors.filter((a) => /^https?:/i.test(a.href)).length };
    }, { sel: scope, max: L.maxLinks });
    return { action: "extract", ok: true, what: "links", links: all.links, linksPartial: partialFields(all.matched, all.links.length) };
  }
  // table
  const t = await page.evaluate(({ sel, maxRows, maxCols, maxCell }) => {
    const table = document.querySelector(sel || "table");
    if (!table || table.tagName !== "TABLE") return null;
    const cell = (c) => (c.innerText || "").replace(/\s+/g, " ").trim().slice(0, maxCell);
    const rows = Array.from(table.rows);
    let headers = [];
    let body = rows;
    const head = table.tHead?.rows?.[0] || (rows[0] && Array.from(rows[0].cells).every((c) => c.tagName === "TH") ? rows[0] : null);
    if (head) { headers = Array.from(head.cells).slice(0, maxCols).map(cell); body = rows.filter((r) => r !== head); }
    const data = body.slice(0, maxRows).map((r) => Array.from(r.cells).slice(0, maxCols).map(cell));
    return { headers, rows: data, matched: body.length };
  }, { sel: scope, maxRows: L.maxTableRows, maxCols: L.maxTableCols, maxCell: L.maxCellChars });
  if (!t) throw err(`No table matched ${scope ? `selector ${JSON.stringify(scope)}` : "on the page"}. The session is still open.`, 422);
  return { action: "extract", ok: true, what: "table", headers: t.headers, rows: t.rows, rowsPartial: partialFields(t.matched, t.rows.length) };
}

// After a step: the page must still be on a public http(s) page.
async function checkPage(s) {
  await s.handle.nav.assertAllowed();
  const u = s.handle.page.url();
  if (u !== "about:blank" && !/^https?:/i.test(u)) throw err(NAVIGATION_REFUSED, 400);
}

async function heapTooLarge(s) {
  if (!s.handle.cdp) return false;
  try {
    const h = await s.handle.cdp.send("Runtime.getHeapUsage");
    return Number(h?.usedSize) > L.heapMaxBytes;
  } catch { return false; }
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
 * Run one step. `call` = { ownerKey, sessionId?, step, close? } (validated by
 * the kit). Returns { session, step, page }. A hang-up (`signal`) closes the
 * session. Errors carry statusCode (4xx before or without work, 502 for a
 * page that could not load, 503 busy with retryAfter).
 */
export async function runSessionStep(call, { signal } = {}) {
  const { ownerKey, sessionId, step } = call || {};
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
    evicted.push(...(await makeRoom(ownerKey)));
    const id = newSessionId();
    const t = now();
    s = { id, ownerKey, createdAt: t, lastUsed: t, expiresAt: t + L.lifetimeMs, steps: 0, busy: true, closed: false, lastStatus: null, openedNow: true, handle: null };
    sessions.set(id, s);
    try {
      s.handle = await openPage({ perResourceMax: L.perResourceMax, byteBudget: L.byteBudget, onTrip: () => { endSession(id, "bytes").catch(() => {}); } });
    } catch (e) {
      sessions.delete(id);
      throw e;
    }
    s.busy = false;
  }

  s.busy = true;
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
    const result = await Promise.race([
      runAction(s, step),
      new Promise((_, reject) => { timer = setTimeout(() => reject(err(`The step exceeded ${L.stepDeadlineMs / 1000} s; the session was closed.`, 504)), L.stepDeadlineMs); }),
      new Promise((_, reject) => { ac.signal.addEventListener("abort", () => reject(closedError()), { once: true }); }),
    ]);
    if (s.closed) throw closedError();
    await checkPage(s);
    const page = await pageState(s);
    if (s.closed) throw closedError();
    if (await heapTooLarge(s)) await endSession(s.id, "memory");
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
    const ends = refused || s.openedNow || !e?.statusCode || e.statusCode === 504 || e.statusCode === 499 || e.statusCode === 413;
    if (!s.closed && ends) await endSession(s.id, refused ? "navigation-refused" : s.openedNow ? "open-failed" : e?.statusCode === 504 ? "step-deadline" : "step-failed");
    if (!e?.statusCode) throw err(`The browser step failed: ${String(e?.message || e).split("\n")[0].slice(0, 200)}. The session was closed.`, 502, { attribution: "upstream" });
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onHangup);
    s.busy = false;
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
  setNow: (fn) => { now = fn || (() => Date.now()); },
  reset: async () => {
    for (const id of [...sessions.keys()]) await endSession(id, "reset");
    tombstones.clear();
  },
  stopSweeper: () => { if (sweeper) clearInterval(sweeper); sweeper = null; },
};
