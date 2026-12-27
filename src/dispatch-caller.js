// The caller a request-less handler call runs for. The in-process executors
// (decide's steps, route-execute's local tier) invoke a tool as
// `def.handler(params)` with no request, on purpose: a step must never see the
// paying request's credential or payer. A per-caller admission rule (the
// large-image slot in src/tools/ocr-kit.js, the audio decode pool in
// src/tools/media-kit.js) still needs to know whose call it
// is, so the executor runs the step inside runAsCallerOf(req, fn): an opaque
// key (the verified signed payer, a credits key, a Tempo sender, else the client
// address, an IPv6 one folded to its /64 as every per-address bound folds it)
// is held in async context (every key the request carries, callerKeysOf),
// never the request itself. The generic
// dispatches (the HTTP tool route, the hosted MCP connector) and the skill
// packs run every handler that way, so a tool that calls other tools'
// handlers in-process passes its caller on.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { identityPayerOf, paymentHeaderOf, freeModeOn } from "./payer.js";
import { limiterKey } from "./rate-limit.js";
import { chargeCancelledForClientGone, clientGoneBeforeFirstByte, clientGoneError } from "./hangup-settlement.js";
import { responseOnce } from "./response-events.js";
import { notChargedHere } from "./not-charged.js";
import { allowanceOf } from "./allowance-state.js";

const scope = new AsyncLocalStorage();
/** The key every request-less call with no caller of its own shares, so its
 *  places are still counted (and one caller's run of them stays visible). */
export const IN_PROCESS_CALLER = "in-process";
/** The key of a request that names no caller: no signed key, and an address
 *  that is the CDN edge's, not its client's. Its places and runs are counted
 *  under this key, but it identifies no one: a per-caller admission rule
 *  treats each such request as a newcomer (src/caller-places.js), so one of
 *  them holding places never locks the others out. */
export const ANONYMOUS_CALLER = "anonymous";
const isRequest = (req) => !!req && typeof req === "object";

/** Every caller key a request carries, strongest first: the identity payer
 *  (identityPayerOf: null in FREE_MODE, where no payment header is verified,
 *  so a header a caller typed never chooses a key there), a credits key, a
 *  Tempo sender, then the client address (left out when a CDN request
 *  carries no proof of it). A per-caller admission rule counts a place under
 *  each and decides by the first (src/caller-places.js): buyers behind one
 *  address stay separate callers, one wallet from several addresses is one
 *  caller, and an unsigned caller is told apart by its address. */
export function callerKeysOf(req) {
  return keysOf(req, false);
}

function keysOf(req, withUnprovenAddress) {
  if (!req || typeof req !== "object") return [];
  const keys = [];
  const payer = identityPayerOf(req);
  if (payer) keys.push(`payer:${payer}`);
  if (req.creditsKeyId) keys.push(`credits:${req.creditsKeyId}`);
  if (req.mppTempoSender) keys.push(`tempo:${String(req.mppTempoSender).toLowerCase()}`);
  // A CDN request without proof of its client's address (src/cdn-client-ip.js
  // cdnUnproven) has the edge's address, shared by every client behind it.
  if (req.ip && (withUnprovenAddress || req.cdnUnproven !== true)) keys.push(`ip:${limiterKey(String(req.ip))}`);
  return keys;
}

/** The caller keys a request proves on a route no paywall stands before (a
 *  free read of a job's result, src/job-read-budget.js): a credits key only
 *  when the request verified it (`creditsKeyId`, from a credits sign-in it
 *  carried), then the client address (left out when a CDN request carries no
 *  proof of it); never a payer or a sender read from a payment header, which
 *  nothing verified there. The anonymous key when it proves neither. */
export function provenCallerKeysOf(req, { creditsKeyId = null } = {}) {
  const keys = [];
  if (typeof creditsKeyId === "string" && creditsKeyId) keys.push(`credits:${creditsKeyId}`);
  if (isRequest(req) && req.ip && req.cdnUnproven !== true) keys.push(`ip:${limiterKey(String(req.ip))}`);
  return keys.length ? keys : [ANONYMOUS_CALLER];
}

/** The wider networks a client address key (`ip:` and its limiterKey form:
 *  an IPv6 address as its /64, an IPv4 address whole) belongs to, as keys of
 *  their own: an IPv6 /64's /56 and /48, an IPv4 address's /24. One home or
 *  site delegation spread over many addresses is then one party wherever a
 *  share or a queue counts these keys beside the caller's own (the RDAP caller
 *  share, src/tools/rdap-registry-limits.js; the video-join read places,
 *  src/caller-places.js withNetworkKeys). [] for any other key. */
export function networkGroupKeys(key) {
  const k = typeof key === "string" ? key : "";
  const v6 = /^ip:([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4})::\/64$/i.exec(k);
  if (v6) {
    const [a, b, c] = [v6[1], v6[2], v6[3]].map((h) => parseInt(h, 16).toString(16));
    return [`net:${a}:${b}:${c}:${(parseInt(v6[4], 16) & 0xff00).toString(16)}::/56`, `net:${a}:${b}:${c}::/48`];
  }
  const v4 = /^ip:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(k);
  if (v4) return [`net:${v4[1]}.${v4[2]}.${v4[3]}.0/24`];
  return [];
}

/** The key a per-caller concurrency cap counts one call under,
 *  or null when the request carries nothing to key on. Never one bucket for
 *  unrelated callers: the request's signed key (identity payer, credits key,
 *  Tempo sender); else, for a call that carries a payment (one that signs no
 *  EVM authorization, so names no identity payer), that payment itself, so a
 *  paid call is never refused because of other callers; else the client
 *  address the server derived (the edge's for an unproven CDN request), so
 *  two addresses never share a count. */
export function callerKeyOf(req) {
  const [first] = keysOf(req, true);
  if (first && !first.startsWith("ip:")) return first;
  return paidCallKeyOf(req) || first || null;
}
// A payment credential reaches a handler only past the paywall's verify; in
// FREE_MODE nothing is verified, so a header there keys nothing.
function paidCallKeyOf(req) {
  if (!isRequest(req) || freeModeOn()) return null;
  const header = paymentHeaderOf(req);
  return header ? `paid:${createHash("sha256").update(String(header)).digest("hex").slice(0, 32)}` : null;
}

/** The cap key the current request-less call runs for (callerKeyOf of the
 *  dispatching request), or null. */
export function currentDispatchCaller() {
  return scope.getStore()?.capKey || null;
}

/** For a request-less call inside a dispatch whose payment settles after its
 *  handler: a function that adds a hook the dispatcher runs once with whether
 *  that request's final response was a settled 200 (the hook list on the
 *  request, `__onSettled`; the request itself is never handed out). Null
 *  when the call runs for no such request. A step whose effect is kept only
 *  when the call is paid for (src/tools/price-webhook-kit.js) registers its
 *  outcome here. */
export function currentSettleHook() {
  return scope.getStore()?.onSettled || null;
}

/** A signal for work that waits on the dispatching request's behalf (a
 *  place in a line): aborted when that request's connection closed before
 *  the first response byte AND its call is no longer charged (the charge was
 *  canceled, src/hangup-settlement.js; in FREE_MODE nothing is charged). A
 *  caller that is still charged keeps its place. Null with no such request. */
export function currentCallerLeftSignal() {
  return scope.getStore()?.left?.() || null;
}

/** True when the current call runs for a request that pays nothing on a
 *  server that charges for calls: a proof-of-work or trial call, a free call
 *  over the hosted connector, a first-call allowance (isUnpaidRequest). False
 *  in FREE_MODE (nothing is paid there and nothing is held back) and for a
 *  call with no request behind it. A tool keeps work whose cost the input
 *  sets far past what a free call is for (the HEIC decode, src/inline-image.js)
 *  to paid calls by reading this; nobody is refused a paid call by it. */
export function currentCallUnpaid() {
  return scope.getStore()?.unpaid === true;
}

/** True when `req` carries no payment its gate accepted, on a server that
 *  charges for calls. The gates leave a payment on the request only when they
 *  took it: the x402 paywall verifies a PAYMENT-SIGNATURE (or X-PAYMENT)
 *  before any handler runs, and the proof-of-work and trial gates drop every
 *  payment header before theirs does; the Tempo, Stripe and credits gates set
 *  their own flag on the request (own property, strictly true). A first-call
 *  allowance grant is read from its own state on the request. */
export function isUnpaidRequest(req) {
  if (!isRequest(req) || freeModeOn()) return false;
  // A first-call allowance grant (src/first-call-allowance.js) keeps its
  // verified payment header and is never settled: the call pays nothing. A
  // sponsored first call is paid from its campaign's budget, so it is not one.
  const grant = allowanceOf(req);
  if (grant && grant.kind !== "sponsored" && (grant.state === "claimed" || grant.state === "served")) return true;
  const own = (k) => Object.hasOwn(req, k) && req[k] === true;
  if (own("tempoSettling") || own("stripeSettling") || own("creditsSettling") || own("creditsSettled")) return false;
  const h = req.headers && typeof req.headers === "object" ? req.headers : {};
  return !(h["payment-signature"] || h["x-payment"]);
}

/** Every caller key the current request-less call runs for, or null. */
export function currentDispatchCallerKeys() {
  return scope.getStore()?.keys || null;
}

/** The keys a per-caller admission rule holds a place under: the request's
 *  (callerKeysOf); for a request that names no caller, the anonymous key;
 *  with no request, those an in-process executor runs this call for, else
 *  the one shared key, so a place is never held uncounted. */
export function admissionCallerOf(req) {
  const keys = callerKeysOf(req);
  if (keys.length) return keys;
  if (isRequest(req)) return [ANONYMOUS_CALLER];
  return currentDispatchCallerKeys() || [IN_PROCESS_CALLER];
}

/** The keys a queue holds a request's place under (the large-image line, the
 *  audio decode pool): admissionCallerOf, and for a request whose keys sign
 *  nothing (its address, or none) but whose payment a gate took, that payment
 *  first. A Solana, Algorand or Stellar payment and a card name no signed
 *  payer, so two such buyers behind one address would be one caller and the
 *  second refused as the first one's excess; each is its own caller instead.
 *  The shared address key still follows, so an address holding the most
 *  places gives one up at a hard bound as before. */
export function placeCallerOf(req) {
  const keys = admissionCallerOf(req);
  if (!isRequest(req) || keys.some((k) => !/^ip:/.test(k) && k !== ANONYMOUS_CALLER)) return keys;
  const paid = paidCallKeyOf(req) || gatePaidKeyOf(req);
  return paid ? [paid, ...keys.filter((k) => k !== ANONYMOUS_CALLER)] : keys;
}
// The key of a payment an MPP gate took (its own flag on the request, own
// property, strictly true) from the credential it was sent as.
function gatePaidKeyOf(req) {
  if (freeModeOn()) return null;
  const own = (k) => Object.hasOwn(req, k) && req[k] === true;
  if (!(own("tempoSettling") || own("stripeSettling"))) return null;
  const auth = req.headers && typeof req.headers === "object" ? req.headers.authorization : null;
  return typeof auth === "string" && auth ? `paid:${createHash("sha256").update(auth).digest("hex").slice(0, 32)}` : null;
}

const ANONYMOUS_KEYS = Object.freeze([ANONYMOUS_CALLER]);
const IN_PROCESS_SCOPE = Object.freeze({ keys: Object.freeze([IN_PROCESS_CALLER]), capKey: IN_PROCESS_CALLER });
let anonymousRequests = 0;
/** Run `fn` with the caller of `req` held for the request-less handler calls
 *  inside it. The admission keys (currentDispatchCallerKeys) are the
 *  request's keys, or the anonymous key for a request that names no caller;
 *  the cap key (currentDispatchCaller) is callerKeyOf(req), and a request
 *  with nothing to key on gets a key of its own, never one shared with
 *  another request. With no request, the enclosing dispatch's scope, else the
 *  shared in-process one. A scope is always open, so a per-caller cap a
 *  request-less step reads always has a key. */
export function runAsCallerOf(req, fn) {
  if (!isRequest(req)) return scope.run(scope.getStore() || IN_PROCESS_SCOPE, fn);
  const own = callerKeysOf(req);
  const keys = own.length ? Object.freeze(own) : ANONYMOUS_KEYS;
  const capKey = callerKeyOf(req) || `${ANONYMOUS_CALLER}:${++anonymousRequests}`;
  // Only a request whose response the dispatcher waits on reports its
  // settlement to the hooks on it.
  const onSettled = req.res && typeof req.res.once === "function" ? (hook) => { if (typeof hook === "function") (req.__onSettled ||= []).push(hook); } : null;
  // Made only when a waiting helper asks for it; the request never leaves here.
  let leftCtl = null;
  const left = () => {
    if (leftCtl) return leftCtl.signal;
    const res = req.res;
    if (!res || typeof res.once !== "function") return null;
    leftCtl = new AbortController();
    const check = () => {
      if (leftCtl.signal.aborted) return;
      let gone = false;
      try { gone = chargeCancelledForClientGone(req) || (freeModeOn() && clientGoneBeforeFirstByte(req)); } catch { gone = false; }
      if (gone) leftCtl.abort(clientGoneError());
    };
    responseOnce(res, "close", check);
    check();
    return leftCtl.signal;
  };
  // A step an in-process executor runs inside this scope is the request's own
  // call: it pays exactly when the request did, and a request made for a step
  // inside a paid call's scope is part of that paid call.
  const outer = scope.getStore();
  const unpaid = outer && outer !== IN_PROCESS_SCOPE && outer.unpaid === false ? false : isUnpaidRequest(req);
  // The large-body gate's hook for bytes read on the request's behalf (a
  // picture fetched from a URL the body names); a request that carries none
  // keeps the enclosing dispatch's.
  const ownReserve = typeof req.__largeBodyReserve === "function" ? req.__largeBodyReserve : null;
  const reserve = ownReserve || (outer && outer !== IN_PROCESS_SCOPE ? outer.reserve || null : null);
  return scope.run(Object.freeze({ keys, capKey, onSettled, left, unpaid, reserve }), fn);
}

/** Reserve `bytes` a handler is about to read on its caller's behalf (a
 *  picture fetched from a URL) against the large-body gate's in-flight budget,
 *  held until the request's response ends. Throws a 503 busy (retryable; a
 *  caller reads it before its settle point) when they do not fit; a call
 *  with no gate reservation (an in-process step, a body the gate does not
 *  bound) reserves nothing. */
export function reserveFetchedBytes(bytes) {
  const reserve = scope.getStore()?.reserve;
  if (typeof reserve !== "function" || reserve(bytes)) return;
  throw Object.assign(new Error(`This host is reading other large pictures right now; retry in a few seconds.${notChargedHere()}`), { statusCode: 503, retryAfter: 5, buyerSafe: true });
}
