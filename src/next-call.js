// The flagship first calls name the call that usually follows them (web.search
// -> web.answer, decide.plan -> decide.execute), so an agent that just
// succeeded sees the next step and its price without a second lookup.
//
// Additive and informational only: a `next` object (slug, route, price) on the
// JSON answer, never an instruction, never on a streamed or binary answer, and
// never replacing a `next` the handler already set. Prices come from the
// catalog def, so a repricing moves this too.
//
// The raw perpetuals reads name perp-signal the same way (namesNextCall, wired
// in src/tools/signal-feed-kit.js), which answers their figures together. There
// `next` also carries the `input` to call it with, when the answer names a
// coin the next tool's own source lists, and the route's 402 JSON body carries
// it too, for a bot choosing before it pays. It is an optional output field in
// /openapi.json: the published example and the 402's listing (in the
// PAYMENT-REQUIRED header) are as they were. Only an answer given straight to
// its caller carries it: not a step of another answer (a skill pack,
// perp-signal's own legs), not a referral copy (it never names a direct
// route) and not an AWS Marketplace call, whose gate runs no route scope.
import { inRouteCall } from "./not-charged.js";
import { inReferralRun } from "./referral-run.js";

/** The `next` object for a catalog def. */
export function nextCallFor(def) {
  return {
    slug: def.slug,
    route: def.route,
    price: def.price,
    ...(typeof def.quote === "function" ? { priced: "quoted per request; the listed price is the floor" } : {}),
  };
}

/** Wrap a tool handler so its JSON answers carry `next`. */
export function withNextCall(handler, next) {
  if (typeof handler !== "function" || handler.__nextCall) return handler;
  const wrapped = async (...args) => {
    const out = await handler(...args);
    if (!out || typeof out !== "object" || Array.isArray(out) || out.__sse || out.__binary || "next" in out) return out;
    // Copy with descriptors: a handler may attach a non-enumerable sentinel
    // (the meter's) that a spread would silently drop.
    const copy = Object.create(Object.getPrototypeOf(out), Object.getOwnPropertyDescriptors(out));
    copy.next = next;
    return copy;
  };
  wrapped.__nextCall = true;
  return wrapped;
}

const NEXT_OUTPUT_FIELD = Object.freeze({
  type: "object",
  description: "The one call that reads this and its companion figures together: slug, route, price and, when the answer names a coin, its input",
});
/** `optional` (a tool's optional output fields) without `next`: the 402's
 *  listing leaves it to /openapi.json?tool=<slug>, like the read-time fields. */
export function withoutNextOutput(optional) {
  if (!optional || typeof optional !== "object" || optional.next !== NEXT_OUTPUT_FIELD) return optional;
  const { next: _left, ...rest } = optional;
  return Object.keys(rest).length ? rest : undefined;
}

/** Make `tool`'s direct answers, and its route's 402, name the catalog def
 *  `nextDef`. `coinOf(answer)` gives the coin for the next call's input. */
export function namesNextCall(tool, nextDef, coinOf = () => null) {
  if (tool.nextCall) return tool;
  tool.nextCall = Object.freeze(nextCallFor(nextDef));
  const out = tool.discovery.output;
  tool.discovery.output = { ...out, optional: { ...(out.optional || {}), next: NEXT_OUTPUT_FIELD } };
  const inner = tool.handler;
  const handler = async function namingNext(...args) {
    const answer = await inner.apply(this, args);
    if (!inRouteCall() || inReferralRun()) return answer;
    const coin = answer && typeof answer === "object" ? coinOf(answer) : null;
    return withNextCall(async () => answer, { ...tool.nextCall, ...(typeof coin === "string" && coin ? { input: { coin } } : {}) })();
  };
  // The marks the handler already carries (__underBudget and its budget, which
  // decide whether a referral copy is served; __cgScoped) stay on it.
  for (const k of Object.keys(inner)) handler[k] = inner[k];
  // The guards that read a handler's source read the tool's own code.
  Object.defineProperty(handler, "toString", { value: () => String(inner) });
  tool.handler = handler;
  return tool;
}

/** Express middleware: the same field on the JSON 402 of a route whose tool
 *  names a next call. Mounted beside the other 402 body advice. */
export function nextCallOfferMiddleware(defOf) {
  return function nextCall402(req, res, next) {
    let named = null;
    try { named = defOf(req)?.nextCall || null; } catch { named = null; }
    if (!named) return next();
    const origSend = res.send;
    res.send = function nextCallSend(chunk) {
      try {
        if (res.statusCode === 402 && !res.headersSent && typeof chunk === "string" && chunk.trimStart().startsWith("{")) {
          const body = JSON.parse(chunk);
          if (body && typeof body === "object" && !("next" in body)) chunk = JSON.stringify({ ...body, next: named });
        }
      } catch { /* advice must never break a 402 */ }
      return origSend.call(this, chunk);
    };
    next();
  };
}
