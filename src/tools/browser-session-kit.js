// browser-session: a multi-step headless browser session, one paid step per
// call. The first call (no sessionId) opens a session with a goto; later calls
// name the sessionId and send the next step. Each step answers the step's
// result and the page's state.
//
// Identity-bound (src/payments.js isIdentityBoundRoute): a session belongs to
// the wallet whose signed EVM authorization paid the call that opened it, and
// only that wallet's calls can drive it. In FREE_MODE nothing is verified, so
// a session belongs to the client address instead.
//
// The browser runs where render's does: on the secretless worker when one is
// configured, in-process otherwise (src/tools/browser-session.js holds the
// sessions). Deterministic code: no model. Wallet-only (it egresses).
import { createHash } from "node:crypto";
import { identityPayerOf, freeModeOn } from "../payer.js";
import { workerEnabled, runOnWorker } from "../worker-client.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { browserSessionCall, BROWSER_SESSION_LIMITS as L } from "./browser-session.js";
import { responseOn, responseOnce } from "../response-events.js";
import { ceilingLeftMs } from "../run-ceiling.js";

export const BROWSER_SESSION_PRICE = "$0.005";
export const BROWSER_SESSION_ACTIONS = Object.freeze(["goto", "click", "type", "wait", "extract", "screenshot"]);
const SESSION_ID_RE = /^bs_[A-Za-z0-9_-]{32}$/;

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const flag = (v, name) => {
  if (v === undefined || v === null || v === "") return false;
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  throw bad(`"${name}" must be true or false`);
};

function shortString(v, name, max, { required = false } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) throw bad(`Missing "${name}"`);
    return null;
  }
  if (typeof v !== "string") throw bad(`"${name}" must be a string`);
  if (v.length > max) throw bad(`"${name}" is ${v.length} characters; the cap is ${max}`);
  return v;
}

/** Validate one call. Returns { sessionId, step, close }. Pure. */
export function browserSessionInput(input = {}) {
  const sessionId = input?.sessionId === undefined || input?.sessionId === null || input?.sessionId === "" ? null : input.sessionId;
  if (sessionId !== null && (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId))) {
    throw bad('"sessionId" must be the id an earlier call returned (session.id)');
  }
  const action = typeof input?.action === "string" ? input.action.trim().toLowerCase() : "";
  if (!BROWSER_SESSION_ACTIONS.includes(action)) throw bad(`"action" must be one of ${BROWSER_SESSION_ACTIONS.join(", ")}`);
  const close = flag(input?.close, "close");
  const step = { action };
  if (action === "goto") {
    const url = shortString(input?.url, "url", 2048, { required: true }).trim();
    if (!/^https?:\/\//i.test(url)) throw bad('"url" must be a public http(s) URL');
    step.url = url;
  } else if (action === "click") {
    const selector = shortString(input?.selector, "selector", 500);
    const text = shortString(input?.text, "text", 200);
    if (!selector === !text) throw bad('"click" takes exactly one of "selector" (a CSS selector) or "text" (visible text to click)');
    if (selector) step.selector = selector; else step.text = text;
  } else if (action === "type") {
    step.selector = shortString(input?.selector, "selector", 500, { required: true });
    if (typeof input?.text !== "string") throw bad('"type" needs "text": the text to put in the field');
    if (input.text.length > 2000) throw bad(`"text" is ${input.text.length} characters; the cap is 2000`);
    step.text = input.text;
    step.submit = flag(input?.submit, "submit");
  } else if (action === "wait") {
    step.selector = shortString(input?.selector, "selector", 500, { required: true });
    const t = input?.timeoutMs === undefined || input?.timeoutMs === null || input?.timeoutMs === "" ? 5000 : Number(input.timeoutMs);
    if (!Number.isInteger(t) || t < 100 || t > L.maxWaitMs) throw bad(`"timeoutMs" must be a whole number from 100 to ${L.maxWaitMs}`);
    step.timeoutMs = t;
  } else if (action === "extract") {
    const what = input?.what === undefined || input?.what === null || input?.what === "" ? "text" : String(input.what).trim().toLowerCase();
    if (!["text", "links", "table"].includes(what)) throw bad('"what" must be "text", "links" or "table"');
    step.what = what;
    const selector = shortString(input?.selector, "selector", 500);
    if (selector) step.selector = selector;
  } else if (action === "screenshot") {
    step.fullPage = flag(input?.fullPage, "fullPage");
  }
  if (!sessionId && action !== "goto") throw bad('A new session starts with "action":"goto" and a "url"; later steps send the "sessionId" it returns');
  return { sessionId, step, close };
}

/** The owner a session is bound to: the signed payer, or in FREE_MODE the
 *  client address. Null when the call carries neither. */
export function browserSessionOwner(req, env = process.env) {
  const payer = identityPayerOf(req, env);
  if (payer) return `wallet:${/^0x/i.test(payer) ? payer.toLowerCase() : payer}`;
  if (freeModeOn(env)) return `free-mode:${String(req?.ip || "local")}`;
  return null;
}

/** True for an owner that is a client address, not a signed payer. */
export const isSharedOwner = (owner) => typeof owner === "string" && owner.startsWith("free-mode:");

export const ownerKeyOf = (owner) => createHash("sha256").update(`browser-session\0${owner}`).digest("hex");

function hangupSignal(req) {
  const ac = new AbortController();
  const res = req?.res;
  if (res && typeof res.on === "function") responseOn(res, "close", () => { if (!res.writableEnded) ac.abort(); });
  if (req?.signal && typeof req.signal.addEventListener === "function") {
    if (req.signal.aborted) ac.abort(); else req.signal.addEventListener("abort", () => ac.abort(), { once: true });
  }
  return ac.signal;
}

/** The handler, with its placement and robots read injectable for tests. */
export function makeBrowserSessionHandler(deps = {}) {
  const ownerOf = deps.ownerOf || browserSessionOwner;
  const robots = deps.assertRobotsAllow || assertRobotsAllow;
  const call = deps.call || ((c, o) => (workerEnabled() ? runOnWorker("browser-session", c, o) : browserSessionCall(c, o)));
  return async (input, req) => {
    const { sessionId, step, close } = browserSessionInput(input);
    const owner = ownerOf(req);
    if (!owner) throw bad("A browser session belongs to the wallet that pays for it, so this call must be paid with a signed EVM x402 authorization.", 403);
    const ownerKey = ownerKeyOf(owner);
    // A client address (FREE_MODE) may be several people: the session module
    // then closes none of the key's sessions as the caller's own.
    const sharedOwner = isSharedOwner(owner);
    if (step.action === "goto") await robots(step.url);
    const signal = hangupSignal(req);
    // What the run's ceiling has left (src/run-window-ceiling.js: the
    // connector's deadline, a short-lived payment's expiry) bounds the step,
    // on this process or the worker alike; with no ceiling the step keeps its own.
    const left = ceilingLeftMs();
    const stepDeadlineMs = Number.isFinite(left) ? Math.max(1, Math.floor(left)) : null;
    const result = await call({ ownerKey, ...(sharedOwner ? { sharedOwner } : {}), sessionId, step, close, ...(stepDeadlineMs != null ? { stepDeadlineMs } : {}) }, { signal });
    // A session opened by a call whose answer was not a delivered 200 (a
    // settlement that failed, a hang-up) is closed: its id never reached
    // anyone who paid for it.
    const res = req?.res;
    const openedId = result?.session?.opened ? result.session.id : null;
    if (openedId && res && typeof res.once === "function") {
      let done = false;
      const cleanup = (delivered) => {
        if (done) return;
        done = true;
        if (!delivered) Promise.resolve(call({ op: "end", ownerKey, sessionId: openedId, reason: "not-delivered" }, {})).catch(() => {});
      };
      responseOnce(res, "finish", () => cleanup(res.statusCode === 200));
      responseOnce(res, "close", () => cleanup(res.writableEnded && res.statusCode === 200));
      // The connection closed before the listeners were attached (a hang-up
      // while the page opened): no event will come, so it is closed now.
      if (signal.aborted || res.destroyed === true || req?.socket?.destroyed === true) cleanup(false);
    }
    return { ...result, untrustedContent: true };
  };
}

const EXAMPLE_INPUT = { action: "goto", url: "https://agent402.tools/", close: true };

export const BROWSER_SESSION_TOOLS = [
  {
    route: "POST /api/browser-session", name: "Browser session (multi-step)", slug: "browser-session", category: "web", price: BROWSER_SESSION_PRICE,
    aliases: ["browser-steps", "browser-automation", "headless-session", "web-session", "click-and-type"],
    description:
      `A multi-step headless Chromium session: open it with a goto, then send one step per call (goto, click by CSS selector or text, type (optional Enter), wait for a selector, extract text, links or a table, screenshot). Each call is one paid step and answers its result and the page's url, title, status and text preview. The first call (no sessionId) returns session.id. Identity-bound: a session belongs to the wallet whose signed EVM x402 authorization opened it; another payer's step reads as unknown. Limits: ${L.lifetimeMs / 60_000} minutes per session, ${L.idleMs / 60_000} minutes idle, ${L.maxSteps} steps, ${L.maxPerOwner} open sessions per wallet (another closes its least recently used idle one), one step at a time. "close": true ends the session after its step. Every navigation, redirect, frame and subresource passes render's public-address checks (http(s) only); downloads and pop-ups are refused. It never types into fields marked or recognized as a password, a one-time code or a payment card (by type, autocomplete, name, id, label, aria-label or placeholder), and never echoes or logs typed text. Each main-frame navigation checks the site's robots.txt first. It does not solve CAPTCHAs or evade bot detection: a site that blocks automated browsers stays blocked. A missing element answers 422 and keeps the session open; a full server answers 503 with Retry-After; neither is charged. Page content is untrusted (untrustedContent: true). Deterministic code, no model. Body: {"action":"goto","url":"https://…"}, then {"sessionId":"bs_…","action":"click","selector":"a"}.`,
    tags: ["browser", "automation", "session", "click", "type", "form", "scraping", "screenshot", "headless", "chromium", "agent"],
    discovery: {
      bodyType: "json",
      input: EXAMPLE_INPUT,
      inputSchema: {
        properties: {
          sessionId: { type: "string", description: "session.id from the call that opened the session; omit to open a new one (the first step must be goto)" },
          action: { type: "string", enum: [...BROWSER_SESSION_ACTIONS], description: "The step: goto, click, type, wait, extract or screenshot" },
          url: { type: "string", maxLength: 2048, description: "goto: a public http(s) URL" },
          selector: { type: "string", description: "click, type, wait: a CSS selector (first match). extract: optional scope (or the table to read)" },
          text: { type: "string", description: "click: visible text to click (instead of selector). type: the text to put in the field (up to 2000 characters, never echoed)" },
          submit: { type: "boolean", description: "type: press Enter after typing (default false)" },
          timeoutMs: { type: "integer", description: `wait: how long to wait for the selector, 100 to ${L.maxWaitMs} (default 5000)` },
          what: { type: "string", enum: ["text", "links", "table"], description: "extract: what to read (default text)" },
          fullPage: { type: "boolean", description: `screenshot: the whole page up to ${L.maxFullPageHeight} px tall (default: the viewport)` },
          close: { type: "boolean", description: "End the session after this step (default false)" },
        },
        required: ["action"],
      },
      output: {
        example: {
          session: { id: "bs_5mYb0p1Qm6X1R9tq3kq8m3vX0a8b3Kq2", opened: true, stepsUsed: 1, stepsLeft: L.maxSteps - 1, expiresAt: "2026-11-29T12:10:00.000Z", idleTimeoutSeconds: L.idleMs / 1000, closed: true, closedReason: "closed" },
          step: { action: "goto", ok: true, status: 200 },
          page: { url: "https://agent402.tools/", title: "Page title", status: 200, textPreview: "…", textChars: 4000 },
          untrustedContent: true,
        },
      },
    },
    handler: makeBrowserSessionHandler(),
  },
];
