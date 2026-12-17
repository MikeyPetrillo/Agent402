// Upstream deadlines: one budget per handler call, one cap per read, one
// answer when an upstream does not come back.
//
// WHY ONE MODULE. Every kit that reads a third-party API used to carry its
// own copy of the same shape: a fixed AbortSignal.timeout on each fetch and a
// catch that mapped ANY transport failure to a 504 "upstream timed out". The
// shape had three defects, each alive in every copy. A fixed cap does not
// compose: a handler that reads twice in sequence, or walks a fallback list,
// could run for several caps in a row while the payment it was answering
// expired (this server's own router signs 30 s authorizations and the
// facilitator refuses one within six seconds of its expiry, so the answer must
// be on the wire inside about 20 s). A 504 read as a gateway defect when no
// one knew whose side had stalled, and a connection that was refused outright
// read as a timeout. The Solana intel kit was fixed first; this module is that
// fix made shareable, so the next kit cannot drift from it.
//
// THE CONTRACT.
//   - budgetOf() / underBudget(): a handler runs under one budget
//     (HANDLER_BUDGET_MS). underBudget() carries it on an AsyncLocalStorage
//     store, so a kit wraps each handler once and every read it makes, however
//     deep, finds the budget without a parameter being threaded through.
//   - upstreamFetch(): the read gets its own cap (sized from measured normal
//     answers, with room for a slow day), or what is left of the budget if that
//     is shorter; a budget already spent refuses before any egress. The signal
//     bounds headers AND body, so a stalled body read ends at the same
//     deadline (bodyUnderDeadline maps that abort too).
//   - upstreamDeadline() / budgetSpentError() / upstreamUnreachable(): the
//     503 classes, each with its attribution and kind (ATTRIBUTION, KIND
//     below): our limit passed ("our N s limit"), our budget was spent before
//     any request left, our DNS lookup failed, or the connection failed before
//     any answer. Our own limit passing names no upstream as failing. The
//     message is the contract the strict sweep's runner probe reads
//     (scripts/test-non-metered-examples.js, runnerProbeLabel): the upstream's
//     label first, then the step, then the limit. All say "nothing was
//     charged", which is true by construction: settlement runs after the
//     handler and a status of 400 or more is never settled. Never a 504 for an
//     upstream problem (a 504 here is reserved for the buyer's own payment
//     window running out, a different party).
//   - An optional read (a holder table, a second relay, a refinement) is
//     skipped when the budget cannot hold it (OPTIONAL_READ_FLOOR_MS), and the
//     kit says so in partial-answer fields, never a complete answer of zero
//     rows.
//
// Status mapping of an upstream's ANSWER (429, 5xx, 4xx, non-JSON) stays in
// each kit: those differ per upstream and are not this module's concern.

import { AsyncLocalStorage } from "node:async_hooks";
import { answerDueBy } from "./capped-body.js";
import { withRunCeiling, ceilingLeftMs } from "./run-ceiling.js";
import { DEFAULT_MAX_TIMEOUT_SECONDS, SETTLE_RULE_SECONDS, SETTLE_MARGIN_SECONDS } from "./evm-validity.js";
import { notChargedOn, notChargedHere } from "./not-charged.js";

/** The whole handler, every read included, answers inside this: the budget of
 *  the keyless data kits, whose reads answer in well under a second, sized so
 *  the answer lands while this server's own router's 30 s authorization can
 *  still settle. */
export const HANDLER_BUDGET_MS = 20_000;
/** The budget of a route whose upstream is measured slower (speech, judgment,
 *  answer synthesis): the route's own payment window, as a stock client signs
 *  it (validBefore = now + maxTimeoutSeconds, src/evm-validity.js), less the
 *  facilitator's settle-time rule and the settle margin, so the work still
 *  ends where the payment can settle. Those routes keep their own measured
 *  per-read caps; this only bounds the walk. */
export const PAYMENT_WINDOW_BUDGET_MS = (DEFAULT_MAX_TIMEOUT_SECONDS - SETTLE_RULE_SECONDS - SETTLE_MARGIN_SECONDS) * 1000;
/** An optional read is not started with less than this left in the budget. */
export const OPTIONAL_READ_FLOOR_MS = 1_500;
/** The cap most keyless JSON APIs get: a normal answer is well under a second. */
export const DEFAULT_READ_MS = 8_000;
/** A read is not started with less than this left in the budget: at the
 *  budget's edge the abort timer of the read before can fire a millisecond
 *  ahead of the clock, which leaves a remainder of one or two milliseconds
 *  that no read can use, and such a read would leave only to be aborted
 *  (measured 2026-11-03: a second read left with a 1 ms cap at 601 ms of a
 *  600 ms budget). */
export const MIN_READ_MS = 5;
/** The key under which upstreamFetch records its cap on the signal it sends. */
export const LIMIT_MS = Symbol.for("agent402.upstreamLimitMs");
/** Set on the signal when the read's input is at or past HEAVY_INPUT_SHARE
 *  of its cap: the failure monitor then leaves that deadline out of the rule
 *  that needs no second caller (a long input can outlast the limit). */
export const HEAVY_INPUT_MARK = Symbol.for("agent402.upstreamHeavyInput");

const store = new AsyncLocalStorage();

/** One budget per handler call: remaining() is what the next read may spend. */
export function budgetOf(totalMs = HANDLER_BUDGET_MS) {
  const endsAt = Date.now() + totalMs;
  return { remaining: () => endsAt - Date.now(), totalMs };
}

/** The budget of the handler call this code runs under, or null outside one
 *  (a scheduled warmer, a boot-time read), where a read keeps its own cap. */
export function currentBudget() {
  return store.getStore() ?? null;
}

/** The budget a wrapped handler gets: `totalMs` (HANDLER_BUDGET_MS when
 *  absent). UPSTREAM_HANDLER_BUDGET_MS, when set to a number, overrides every
 *  budget: the shared deadline test runs every kit's stalled example under a
 *  short budget instead of waiting a real cap out. Production leaves it unset. */
export function handlerBudgetMs(totalMs = null) {
  const n = Number(process.env.UPSTREAM_HANDLER_BUDGET_MS);
  if (Number.isFinite(n) && n > 0) return n;
  return Number(totalMs) > 0 ? Number(totalMs) : HANDLER_BUDGET_MS;
}

/** Wrap a tool handler so it runs under one budget. The budget starts when
 *  the handler starts (after the paywall verified the payment) and every
 *  upstreamFetch inside it, through any depth of calls, reads it. The
 *  configured size rides on the wrapper as __budgetMs. */
export function underBudget(handler, totalMs = null) {
  const budgeted = function budgeted(...args) {
    const own = handlerBudgetMs(totalMs);
    // Whole milliseconds: a read's cap becomes an AbortSignal.timeout, which takes an integer.
    const left = ceilingLeftMs();
    return store.run(budgetOf(Math.max(1, Math.floor(Math.min(own, left)))), () => handler.apply(this, args));
  };
  return Object.assign(budgeted, { __underBudget: true, __budgetMs: Number(totalMs) > 0 ? Number(totalMs) : HANDLER_BUDGET_MS });
}

// A caller that must have a handler's upstream work ended by its own deadline
// (the referral gate, which stops waiting then) runs the handler under a
// ceiling: a budgeted handler started inside it gets the smaller of its own
// budget and what the ceiling has left, so every upstreamFetch in it is cut
// off by then. It only ever shortens a budget.
// The ceiling itself lives in src/run-ceiling.js, where reads with a fixed
// timeout of their own (the fetch guard's) see it too.
/** Run `fn` with every budgeted handler started inside it capped at `ms` from now. */
export function withBudgetCeiling(ms, fn) {
  return withRunCeiling(ms, fn);
}

/** Wrap every handler in a kit's tool array, in place, and return the array:
 *  one line at the end of the kit, and no handler can be added without it.
 *  `totalMs` is a number for every tool, or a function of the tool (null for
 *  the default) when one kit's routes have different windows. */
export function underBudgetAll(tools, totalMs = null) {
  for (const t of tools) if (t && typeof t.handler === "function" && !t.handler.__underBudget) {
    t.handler = underBudget(t.handler, typeof totalMs === "function" ? totalMs(t) : totalMs);
  }
  return tools;
}

/** Run `fn` under a fresh budget of exactly `totalMs` (handlerBudgetMs() when
 *  absent), for code that is not a tool handler. */
export function withBudget(fn, totalMs = null) {
  return store.run(budgetOf(totalMs ?? handlerBudgetMs()), fn);
}

/** The cap a read may spend: its own, or the budget's remainder if shorter. */
export function capOf(timeoutMs, budget = currentBudget()) {
  return budget ? Math.min(timeoutMs, budget.remaining()) : timeoutMs;
}

/** True when the budget cannot hold an optional read. */
export function budgetSpent(budget = currentBudget(), floorMs = OPTIONAL_READ_FLOOR_MS) {
  return !!budget && budget.remaining() < floorMs;
}

export const secondsOf = (ms) => String(Math.max(1, Math.round(ms / 1000)));

/** TimeoutError (AbortSignal.timeout) or AbortError (a caller's abort). */
export const isAbortError = (err) => err?.name === "TimeoutError" || err?.name === "AbortError";

function bad(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

// WHOSE FAILURE IS THIS. Every error a caller sees says whose side failed only
// when a definite answer proves it, and gives advice that can work. Two
// fields carry it into the JSON answer (src/tool-error-fields.js), the MCP
// error envelope (src/mcp-http.js) and the logs:
//   attribution  whose side: "upstream" only on a definite answer from the
//                third party (a failing status or body); "upstream-access" when
//                it refused this server's access; "caller" for the caller's
//                input; "ours" for this server's own limit, budget, resolver,
//                key, allowance or defect; "unknown" when no answer came back
//                and nothing proves which side failed.
//   hint         the kind, a short code a caller can branch on (KIND below).
// Our own deadline passing is never evidence about the upstream: it may be
// slow, our egress may be, or the input may be heavier than the limit allows.
export const ATTRIBUTION = Object.freeze({
  UPSTREAM: "upstream",
  UPSTREAM_ACCESS: "upstream-access",
  CALLER: "caller",
  OURS: "ours",
  UNKNOWN: "unknown",
});
export const KIND = Object.freeze({
  /** our N s limit for one read passed before an answer came back */
  OUR_DEADLINE: "our-deadline",
  /** the call's budget was spent before this read left: no request was sent */
  BUDGET_SPENT: "budget-spent",
  /** this server's resolver could not finish the lookup: no request was sent */
  OUR_EGRESS: "our-egress",
  /** the connection failed before any answer (refused, reset, unreachable) */
  CONNECT_FAILED: "connect-failed",
  /** our limit passed on an input long enough to outlast it: send less */
  SMALLER_INPUT: "smaller-input",
  /** a URL the caller supplied did not answer within our limit */
  SOURCE_TIMEOUT: "source-timeout",
  /** a URL the caller supplied could not be connected to */
  SOURCE_UNREACHABLE: "source-unreachable",
  /** the upstream refused this server's own key or account */
  OUR_KEY: "our-key",
  /** this server's own share of an upstream's allowance is used up */
  OUR_ALLOWANCE: "our-allowance",
  /** this server's own request pacing has no room this moment */
  OUR_PACING: "our-pacing",
  /** a defect in this server's own code */
  INTERNAL: "internal",
});

/** Stamp the attribution and kind on an error (returns it). */
export function attributed(err, attribution, kind = null) {
  return Object.assign(err, { attribution, ...(kind ? { hint: kind } : {}) });
}

/** The answer when an upstream refuses this server's own key (401/403):
 *  `service` names what is unavailable ("Image generation"); the answer names
 *  our side, never the buyer's input or an upstream failure. */
export function ourKeyRefusedError(service, status, statusCode = 502) {
  return Object.assign(
    attributed(bad(`${service} is unavailable right now: the provider refused this server's key (HTTP ${status}); this is on our side, not your input - retry shortly`, statusCode), ATTRIBUTION.OURS, KIND.OUR_KEY),
    { upstreamStatus: status },
  );
}

/** The share of an input's cap at which our read limit gets the
 *  smaller-input advice: a long input is the likeliest reason a read that
 *  normally answers in time did not. */
export const HEAVY_INPUT_SHARE = 0.5;
/** True when `ctx.input` ({ size, max }) is at or past HEAVY_INPUT_SHARE.
 *  The speech and direct-link breakers read it too: our limit passing on an
 *  input under that share is counted as the link not answering. */
export function heavyInput(input) {
  const size = Number(input?.size), max = Number(input?.max);
  return Number.isFinite(size) && Number.isFinite(max) && max > 0 && size >= max * HEAVY_INPUT_SHARE;
}

/** The 503 a read answers when our limit for it passes before an answer.
 *  `input` ({ size, max, unit }) names an input long enough to outlast the
 *  limit; the answer then advises a smaller one. */
export function upstreamDeadline(label, step, ms, { input = null } = {}) {
  const limit = `${label} did not answer the ${step} read within our ${secondsOf(ms)} s limit`;
  if (heavyInput(input)) {
    const unit = input.unit || "chars";
    return Object.assign(
      bad(`${limit}; this input (${input.size} of at most ${input.max} ${unit}) is long enough to outlast that limit, so a shorter one is more likely to finish.${notChargedHere()}`, 503),
      { attribution: ATTRIBUTION.OURS, hint: KIND.SMALLER_INPUT, upstreamFailure: "deadline" },
    );
  }
  return Object.assign(
    bad(`${limit}.${notChargedHere()} Retry shortly.`, 503),
    { attribution: ATTRIBUTION.OURS, hint: KIND.OUR_DEADLINE, upstreamFailure: "deadline" },
  );
}

/** The 503 a read answers when the call's budget was spent before it left:
 *  no request was sent, so no upstream is named as slow. `upstreamFailure`
 *  stays "deadline" (a kit's fallback walk and the RugCheck pause read it);
 *  `budgetSpent` says nothing left this server. */
export function budgetSpentError(label, step, ms) {
  return Object.assign(
    bad(`No ${label} ${step} read was sent: our ${secondsOf(ms)} s limit for this call was used up by its earlier steps.${notChargedHere()} Retry shortly.`, 503),
    { attribution: ATTRIBUTION.OURS, hint: KIND.BUDGET_SPENT, upstreamFailure: "deadline", budgetSpent: true },
  );
}

// A lookup the resolver could not finish is this server's resolver path:
// getaddrinfo's EAI_AGAIN and EAI_FAIL, and the c-ares codes for a resolver
// that returned SERVFAIL, timed out, refused the query or was unreachable
// (src/tools/fetch-guard.js keeps the same split for caller URLs).
const OUR_RESOLVER_CODES = new Set(["EAI_AGAIN", "EAI_FAIL", "ESERVFAIL", "EREFUSED", "ETIMEOUT", "ECANCELLED", "EDNSLOOKUPTIMEOUT", "EDNSUNAVAILABLE"]);
// A lookup that was answered "no such name": the host's own name does not
// resolve, which proves nothing about this server.
const NAME_NOT_FOUND_CODES = new Set(["ENOTFOUND", "EAI_NONAME", "EAI_NODATA"]);
/** The transport code on a fetch error's cause chain, or null. */
export function transportCodeOf(err) {
  let e = err;
  for (let i = 0; i < 5 && e; i++) {
    if (typeof e.code === "string" && e.code) return e.code;
    e = e.cause;
  }
  return null;
}
/** True when a fetch error is this server's resolver failing to finish a lookup. */
export const isOurResolverFailure = (err) => OUR_RESOLVER_CODES.has(transportCodeOf(err) || "");
/** True when a fetch error is the host's name not resolving. */
export const isNameNotFound = (err) => NAME_NOT_FOUND_CODES.has(transportCodeOf(err) || "");
/** True when a fetch error is any failed DNS lookup (either kind above). */
export const isDnsFailure = (err) => isOurResolverFailure(err) || isNameNotFound(err);

/** The 503 a read answers when no answer came back at all. A lookup our
 *  resolver could not finish is this server's own path; a name that does not
 *  resolve, and any other transport failure (refused, reset, unreachable),
 *  proves nothing about whose side failed. */
export function upstreamUnreachable(label, step, cause = null) {
  if (cause && isNameNotFound(cause)) {
    return Object.assign(
      bad(`${label} could not be reached: its host name did not resolve (${step} read, no request sent).${notChargedHere()} Retry shortly.`, 503),
      { attribution: ATTRIBUTION.UNKNOWN, hint: KIND.CONNECT_FAILED, upstreamFailure: "unreachable" },
    );
  }
  if (cause && isOurResolverFailure(cause)) {
    return Object.assign(
      bad(`${label} could not be reached: this server's DNS lookup for its host failed (${step} read, no request sent).${notChargedHere()} Retry shortly.`, 503),
      { attribution: ATTRIBUTION.OURS, hint: KIND.OUR_EGRESS, upstreamFailure: "unreachable" },
    );
  }
  return Object.assign(
    bad(`${label} is unreachable from here (${step} read failed before any answer).${notChargedHere()} Retry shortly.`, 503),
    { attribution: ATTRIBUTION.UNKNOWN, hint: KIND.CONNECT_FAILED, upstreamFailure: "unreachable" },
  );
}

/** True for either 503 class above (a kit's fallback walk reads this). */
export const isUpstreamFailure = (err) => err?.upstreamFailure === "deadline" || err?.upstreamFailure === "unreachable";

function hostOf(url) {
  try { return new URL(String(url)).host; } catch { return "?"; }
}

/**
 * One fetch under a deadline. `ctx` names the read for the message and the
 * log, and sizes it:
 *   label      the upstream, as the buyer reads it ("RugCheck", "Chain data")
 *   step       the read, as the buyer reads it ("report", "eth_call")
 *   timeoutMs  this read's own cap (DEFAULT_READ_MS when absent)
 *   budget     the handler budget (the current one when absent; null for none)
 *   tag        the kit's log prefix ("[chain]")
 *   fetchImpl  test seam
 * Returns the Response. Throws upstreamDeadline when the cap (or the budget's
 * remainder) passes first, upstreamUnreachable on any other transport failure.
 * After it returns, `ctx.cap` holds the cap the read ran under, so a body read
 * can be mapped with bodyUnderDeadline(promise, ctx).
 */
export async function upstreamFetch(url, init = {}, ctx = {}) {
  const label = ctx.label || "Upstream";
  const step = ctx.step || "data";
  const timeoutMs = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : DEFAULT_READ_MS;
  const budget = ctx.budget === undefined ? currentBudget() : ctx.budget;
  const cap = capOf(timeoutMs, budget);
  ctx.cap = cap;
  // A budget already spent (or too close to spent for any read to use)
  // refuses before any egress; the deadline named is the handler budget the
  // upstream's earlier reads used up.
  if (cap < MIN_READ_MS) throw budgetSpentError(label, step, budget?.totalMs ?? timeoutMs);
  const fetchImpl = ctx.fetchImpl || fetch;
  try {
    const signal = AbortSignal.timeout(cap);
    // The cap rides on the signal so the failure monitor can name our limit
    // when it fires ("did not answer within our N s limit").
    signal[LIMIT_MS] = cap;
    if (heavyInput(ctx.input)) signal[HEAVY_INPUT_MARK] = true;
    const until = performance.now() + cap;
    return answerDueBy(await fetchImpl(url, { ...init, signal }), until);
  } catch (err) {
    // A daily ceiling refusal (src/upstream-hard-caps.js) is already the
    // answer: it names the limit and the retry time, and nothing was sent.
    if (err?.hardCap) throw err;
    const timedOut = isAbortError(err);
    if (ctx.tag !== null) {
      console.warn(`${ctx.tag || "[upstream]"} ${label} ${timedOut ? `did not answer within ${cap} ms` : "unreachable"}: ${hostOf(url)} (${step}) -> ${err?.name ?? err?.code ?? err?.message}`);
    }
    const out = timedOut ? upstreamDeadline(label, step, cap, { input: ctx.input }) : upstreamUnreachable(label, step, err);
    // The transport error rides along unlisted (never serialized or spread),
    // so a bounded share can tell a request that never left
    // (src/upstream-hard-caps.js neverReachedUpstream) from one that did.
    if (!timedOut && err && typeof err === "object") Object.defineProperty(out, "transportError", { value: err, enumerable: false });
    throw out;
  }
}

/**
 * A body read under the same signal: an abort while the body streams is the
 * deadline it is, not an unreadable response. Any other failure is rethrown
 * unchanged, so the kit keeps its own "returned non-JSON" mapping.
 */
export async function bodyUnderDeadline(promise, ctx = {}) {
  try {
    return await promise;
  } catch (err) {
    if (isAbortError(err)) throw upstreamDeadline(ctx.label || "Upstream", ctx.step || "data", ctx.cap ?? ctx.timeoutMs ?? DEFAULT_READ_MS, { input: ctx.input });
    throw err;
  }
}

/**
 * A model answer's buffered body, read under the attempt's own signal (the
 * gateway wires, embeddings, rerank, speech, images, and the direct OpenAI
 * text and image kits). A provider may commit its 200 headers early, so the
 * attempt's timer often fires during this read: that is our own timeout, a
 * 504 marked upstreamTimeout (counted in a chain's timed-out budget). An
 * upstream that closes the connection mid-body is a 504 as a failure before
 * the headers is, so a chain walks on to its next model. Both say nothing was
 * charged on a route call (`req`). An error that carries its own status (the
 * client-gone 499, a drain abort) is rethrown as it is. `as: "bytes"` reads a
 * Buffer.
 */
export async function readUpstreamBody(res, { req = null, as = "text" } = {}) {
  try {
    return as === "bytes" ? Buffer.from(await res.arrayBuffer()) : await res.text();
  } catch (e) {
    if (Number.isInteger(e?.statusCode)) throw e;
    if (isAbortError(e)) throw Object.assign(bad(`Upstream did not finish the answer within this attempt's time limit.${notChargedOn(req)}`, 504), { upstreamTimeout: true });
    throw bad(`Upstream closed the connection before the answer was complete.${notChargedOn(req)}`, 504);
  }
}

/**
 * Promise-shaped work (an SDK call, a stream consumer) under a cap composed
 * with the budget: resolves with the work's value, or rejects with the
 * deadline class when the cap passes first. `onExpire` (optional) is called
 * at expiry so the caller can abort the underlying work.
 */
export function workUnderDeadline(work, ctx = {}) {
  const label = ctx.label || "Upstream";
  const step = ctx.step || "data";
  const timeoutMs = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : DEFAULT_READ_MS;
  const budget = ctx.budget === undefined ? currentBudget() : ctx.budget;
  const cap = capOf(timeoutMs, budget);
  ctx.cap = cap;
  if (cap < MIN_READ_MS) return Promise.reject(budgetSpentError(label, step, budget?.totalMs ?? timeoutMs));
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { ctx.onExpire?.(); } catch { /* the deadline stands */ }
      reject(upstreamDeadline(label, step, cap, { input: ctx.input }));
    }, cap);
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}
