// The MCP connector's loopback marker. The connector replays a paid tool call
// to our own route over 127.0.0.1 (src/mcp-mpp.js) and marks it, and a marked
// replay is exempt from the unpaid-quote budget, the discovery limit, load
// shedding and the sync windows, and is booked on the "mcp" sale path.
//
// A loopback socket alone does not prove the replay: a self-host behind a
// same-host proxy (nginx, a tunnel) sees every client on a loopback socket,
// and the header itself is caller text. So the marker carries a per-process
// random secret, made here at import and never logged or published:
//
//   X-Agent402-Via: mcp;k=<48 hex>
//
// isMcpLoopback answers true only for that exact value on a loopback socket.
// Its first read of a request removes the header (a genuine one included, so
// no handler can echo the secret) and remembers the verdict for that request;
// stripMcpMarker is the same read as a middleware, mounted before the routes.
import { randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { viaPlaceHeaders } from "./provider-regions.js";
import { responseOnce } from "./response-events.js";
import { presentRunWindow } from "./evm-validity.js";

export const MCP_VIA_HEADER = "x-agent402-via";
const SECRET_RE = /^[0-9a-f]{48}$/;

// A test that boots a server in a child process cannot read this process's
// secret, so it may hand one in. Honored only outside production.
function secretOf(env = process.env) {
  const given = String(env.MCP_LOOPBACK_TEST_SECRET || "").trim().toLowerCase();
  const production = env.NODE_ENV === "production" || !!env.RAILWAY_ENVIRONMENT_NAME;
  if (given && !production && SECRET_RE.test(given)) return given;
  return randomBytes(24).toString("hex");
}
const SECRET = secretOf();
const MARKER = `mcp;k=${SECRET}`;

/** The marker header the connector's loopback replay sends (src/mcp-mpp.js),
 *  with the paid replay's call id when it has one (openLoopbackCall), and a
 *  task run's key when the replay runs one (src/mcp-tasks.js newRunKey): the
 *  route books that key on the sale it makes for the replay. The caller's
 *  place rides along only where it decides which models are served. */
export function mcpLoopbackHeaders({ callId = null, runKey = null, grantHandle = null, deadlineAtMs = null } = {}) {
  return {
    ...(typeof grantHandle === "string" && GRANT_RE.test(grantHandle) ? { "X-Agent402-Via-Grant": grantHandle } : {}),
    "X-Agent402-Via": MARKER,
    ...viaPlaceHeaders(),
    ...(typeof callId === "string" && CALL_RE.test(callId) ? { "X-Agent402-Via-Call": callId } : {}),
    ...(typeof runKey === "string" && RUN_RE.test(runKey) ? { "X-Agent402-Via-Run": runKey } : {}),
    ...(Number.isSafeInteger(deadlineAtMs) && deadlineAtMs > 0 ? { "X-Agent402-Via-Deadline": String(deadlineAtMs) } : {}),
  };
}

// ---- The connector's deadline -------------------------------------------------
// The connector stops waiting for its replay at a moment of its own (a blocking
// call's PAID_LOOPBACK_TIMEOUT_MS, a task's or a credits job's run bound). A
// route that is still working then would settle a payment whose answer reaches
// nobody: on a route whose effect outlives the answer (no hang-up ticket) the
// buyer is charged for an answer the connector dropped. So the replay names
// that moment (X-Agent402-Via-Deadline, epoch ms, read only beside a genuine
// marker), and it is presented as the end of the run's settleable window
// (presentRunWindow), less CONNECTOR_SETTLE_ALLOWANCE_MS for the settlement and
// the answer's way back: every handler that reads the window (the chat tiers'
// attempts, the outside-seller routes' paid legs, a run's ceiling in the
// dispatcher) ends its work by it, and the call ends uncharged instead.
export const MCP_DEADLINE_HEADER = "x-agent402-via-deadline";
export const CONNECTOR_SETTLE_ALLOWANCE_MS = 2_500;
const DEADLINE_RE = /^\d{13}$/;
const deadlineOf = new WeakMap();
/** The connector's deadline (epoch ms) on a genuine replay that names one, or null. */
export function loopbackDeadlineOf(req) {
  if (!isMcpLoopback(req)) return null;
  return deadlineOf.get(req) ?? null;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const verdicts = new WeakMap();

function sameMarker(value) {
  return secretEqual(String(value ?? ""), MARKER);
}

/** True when `req` is the connector's own loopback replay: the exact marker,
 *  secret included, on a loopback socket. Removes the marker header on its
 *  first read and answers the same verdict for that request afterwards. */
export function isMcpLoopback(req) {
  if (!req || typeof req !== "object") return false;
  if (verdicts.has(req)) return verdicts.get(req);
  const headers = req.headers && typeof req.headers === "object" ? req.headers : null;
  const raw = headers ? headers[MCP_VIA_HEADER] : undefined;
  let genuine = false;
  if (raw !== undefined) {
    genuine = typeof raw === "string" && sameMarker(raw.trim()) && LOOPBACK.has(String(req.socket?.remoteAddress || ""));
    delete headers[MCP_VIA_HEADER];
  }
  // The call id is read only beside a genuine marker, and removed either way.
  const call = headers ? headers[MCP_CALL_HEADER] : undefined;
  if (call !== undefined) {
    if (genuine && typeof call === "string" && CALL_RE.test(call.trim())) {
      callIdOf.set(req, call.trim());
      // Read now: the entry may be gone by the time the sale is booked.
      callViaOf.set(req, loopCalls.get(call.trim())?.via || null);
    }
    delete headers[MCP_CALL_HEADER];
  }
  // So is a task run's key: caller text anywhere else.
  const run = headers ? headers[MCP_RUN_HEADER] : undefined;
  if (run !== undefined) {
    if (genuine && typeof run === "string" && RUN_RE.test(run.trim())) runKeyOf.set(req, run.trim());
    delete headers[MCP_RUN_HEADER];
  }
  // So is the connector's deadline: the run's window ends by it (above).
  const dl = headers ? headers[MCP_DEADLINE_HEADER] : undefined;
  if (dl !== undefined) {
    if (genuine && typeof dl === "string" && DEADLINE_RE.test(dl.trim())) {
      const at = Number(dl.trim());
      deadlineOf.set(req, at);
      presentRunWindow(req, at - CONNECTOR_SETTLE_ALLOWANCE_MS, { caller: true });
    }
    delete headers[MCP_DEADLINE_HEADER];
  }
  // So is a connector grant's handle (src/mcp-oauth.js): read only beside a
  // genuine marker, and spent here, so a handle pays for one replay.
  const grantH = headers ? headers[MCP_GRANT_HEADER] : undefined;
  if (grantH !== undefined) {
    if (genuine && typeof grantH === "string" && GRANT_RE.test(grantH.trim())) {
      const e = takeGrantHandle(grantH.trim());
      if (e) { grantOfReq.set(req, e.grant); grantCallOf.set(req, e); }
    }
    delete headers[MCP_GRANT_HEADER];
  }
  verdicts.set(req, genuine);
  return genuine;
}

// ---- A connector grant's call -------------------------------------------------
// The connector resolves a bearer to a grant, opens a handle for one paid
// replay (openGrantHandle: random, in this process only, short-lived), and
// sends it beside the marker. The credits gate reads the grant with
// loopbackGrantOf; nothing a caller sends can name one.
export const MCP_GRANT_HEADER = "x-agent402-via-grant";
const GRANT_RE = /^[0-9a-f]{48}$/;
const GRANT_HANDLE_TTL_MS = 60_000;
const GRANT_HANDLES_MAX = 5_000;
const grantHandles = new Map(); // handle -> { at, grant, onHold, onCharge, voided }
const grantOfReq = new WeakMap();
const grantCallOf = new WeakMap(); // request -> its handle's entry (a genuine replay's only)
function takeGrantHandle(h) {
  const e = grantHandles.get(h);
  grantHandles.delete(h);
  return e && Date.now() - e.at < GRANT_HANDLE_TTL_MS ? e : null;
}
/** A handle for one paid replay under `grant` ({ id, keyId, capUsd }).
 *  The connector hears the credits gate in this process and never over a
 *  header, so no caller can state a charge and no answer carries one:
 *  `onHold({ heldMicro })` once the price is held, `onCharge({ chargedMicro })`
 *  once the hold is decided. `voided()` answering true gives the hold back
 *  whatever the run answers (a job past its own time, src/credits-jobs.js).
 *  `via`: the sale path a run that is not the connector's is booked on
 *  (src/credits-start.js). */
export function openGrantHandle(grant, { onHold = null, onCharge = null, voided = null, via = null } = {}) {
  const h = randomBytes(24).toString("hex");
  grantHandles.set(h, { at: Date.now(), grant: Object.freeze({ id: String(grant.id), keyId: String(grant.keyId), capUsd: Number(grant.capUsd) }), onHold, onCharge, voided, via });
  const now = Date.now();
  for (const [k, e] of grantHandles) {
    if (grantHandles.size <= GRANT_HANDLES_MAX && now - e.at < GRANT_HANDLE_TTL_MS) break;
    grantHandles.delete(k);
  }
  return h;
}
/** The grant a genuine replay is paid under, or null. */
export function loopbackGrantOf(req) {
  if (!isMcpLoopback(req)) return null;
  return grantOfReq.get(req) || null;
}

/** The sale path the replay's handle or its call names, or null (the connector's own). */
export function grantCallVia(req) {
  return isMcpLoopback(req) ? grantCallOf.get(req)?.via || callViaOf.get(req) || null : null;
}
/** The credits gate took `charge` ({ chargedMicro }) for this replay (0: the
 *  hold went back). Told to the connector that opened the handle, once. */
export function noteGrantCharge(req, charge) {
  const e = grantCallOf.get(req);
  if (!e?.onCharge || e.told) return;
  e.told = true;
  try { e.onCharge(charge); } catch { /* a notice never breaks a charge */ }
}
/** The credits gate held `hold` ({ heldMicro }) for this replay. */
export function noteGrantHold(req, hold) {
  try { grantCallOf.get(req)?.onHold?.(hold); } catch { /* a notice never breaks a hold */ }
}
/** True when the connector gave this replay up before it ended. */
export function grantCallVoided(req) {
  try { return grantCallOf.get(req)?.voided?.() === true; } catch { return false; }
}

/** The task run's key on a genuine replay that names one, or null. */
export function loopbackRunKeyOf(req) {
  if (!isMcpLoopback(req)) return null;
  return runKeyOf.get(req) || null;
}

/** Middleware: read (and remove) the marker before any route runs. */
export function stripMcpMarker(req, _res, next) {
  isMcpLoopback(req);
  next();
}

// ---- A paid replay the connector stopped waiting for -------------------------
// The connector names each paid replay (a random call id, sent beside the
// marker and read only with it) and says how it ended for the connector: the
// answer arrived (closeLoopbackCall) or the connector stopped waiting
// (cutLoopbackCall: its deadline, a loopback error). The route says how it
// ended for the route (watchLoopbackOutcome). Whichever side ends second acts:
//   - CHARGED, NOT RECEIVED. A route that wrote a settled 200 in full and a
//     connector that stopped waiting for it, in either order (a stall of the
//     event loop can let the connector's deadline fire after the answer was
//     written to the socket, and the route then saw an ordinary delivery):
//     the route's `onSettledCut` runs once (the server books the charge as
//     owed). A close before the first byte is the hang-up recorder's
//     (src/hangup-settlement.js), as on any other request.
//   - ONE OUTCOME PER CALL. A route ending after the cut leaves the outcome
//     to the connector's own count (loopbackCallCut); a cut after the route
//     counted its outcome is not counted again (cutLoopbackCall answers
//     routeCounted).
// Bounded: an entry ends when both sides have spoken, or after
// LOOPBACK_CALL_TTL_MS; past LOOPBACK_CALLS_MAX the oldest goes first.
export const MCP_CALL_HEADER = "x-agent402-via-call";
const CALL_RE = /^[0-9a-f]{32}$/;
export const MCP_RUN_HEADER = "x-agent402-via-run";
const RUN_RE = /^[0-9a-f]{32}$/;
const runKeyOf = new WeakMap(); // request -> task run key (a genuine replay's only)
export const LOOPBACK_CALL_TTL_MS = 15 * 60_000;
export const LOOPBACK_CALLS_MAX = 5_000;
const loopCalls = new Map(); // call id -> { at, cut, routeEnded, counted, onSettledCut }
const callIdOf = new WeakMap(); // request -> call id (a genuine replay's only)
const callViaOf = new WeakMap(); // request -> the sale path its call was opened with

function pruneCalls(now = Date.now()) {
  for (const [id, e] of loopCalls) {
    if (loopCalls.size <= LOOPBACK_CALLS_MAX && now - e.at < LOOPBACK_CALL_TTL_MS) break;
    loopCalls.delete(id);
  }
}
/** A new paid replay's call id (the connector, before the loopback).
 *  `onAccepted` is called once, when the route's gates take the replay's
 *  payment (noteLoopbackAccepted). `via`: the sale path its sale is booked on
 *  when it is not the MCP connector's own (src/a2a-http.js). */
export function openLoopbackCall(onAccepted = null, { via = null } = {}) {
  const id = randomBytes(16).toString("hex");
  loopCalls.set(id, { at: Date.now(), cut: false, routeEnded: false, counted: false, accepted: false, onAccepted: typeof onAccepted === "function" ? onAccepted : null, onSettledCut: null, via });
  pruneCalls();
  return id;
}
/** The connector received the route's answer: nothing is owed for it. */
export function closeLoopbackCall(id) { loopCalls.delete(String(id)); }
/** The connector stopped waiting. Runs the route's booking when the route
 *  already wrote a settled answer; answers whether the route counted the
 *  call's outcome (the connector then does not count it again). `onBooked`
 *  gets what the route's booking answered, now or when the route ends. */
export function cutLoopbackCall(id, { onBooked = null } = {}) {
  const e = loopCalls.get(String(id));
  if (!e) return { routeCounted: false };
  e.cut = true;
  e.onBooked = onBooked;
  const counted = e.counted;
  if (e.routeEnded) {
    loopCalls.delete(String(id));
    const fn = e.onSettledCut;
    if (fn) { try { const booked = fn(); onBooked?.(booked); } catch { /* booking never breaks the connector */ } }
  }
  return { routeCounted: counted };
}
// The answers the connector finished writing to its own caller (a request's
// abort signal, noted as its response closes).
const deliveredSignals = new WeakSet();
/** The caller's response began to arrive: call before aborting `signal`. */
export function noteDelivered(signal) { deliveredSignals.add(signal); }
/** Runs `fn(delivered)` once the caller's request is over: false when it left,
 *  or was cut off, before its answer began to arrive. With no signal there
 *  is no caller to lose. */
export function onceCallerDone(signal, fn) {
  if (!signal) return fn(true);
  if (signal.aborted) return fn(deliveredSignals.has(signal));
  signal.addEventListener("abort", () => fn(deliveredSignals.has(signal)), { once: true });
}
/** The route's gates took this replay's payment: the server says so at the
 *  point a priced call is handed to its handler, past every gate (a verified
 *  x402 payment, an MPP credential, a credits hold). The connector reads it
 *  (loopbackCallAccepted) to tell a call that pays from one that only carries
 *  something shaped like a payment. No-op off a genuine replay. */
export function noteLoopbackAccepted(req) {
  acceptLoopbackCall(loopbackCallIdOf(req));
}
/** The same, by call id (the route side of a test's stubbed paywall). */
export function acceptLoopbackCall(id) {
  const e = id ? loopCalls.get(String(id)) : null;
  if (!e || e.accepted) return;
  e.accepted = true;
  try { e.onAccepted?.(); } catch { /* a notice never breaks a paid call */ }
}
/** True when the route's gates took the payment of this open call. Read
 *  before the call is closed or cut. */
export function loopbackCallAccepted(id) {
  return Boolean(id) && loopCalls.get(String(id))?.accepted === true;
}
/** The connector's call id on a genuine replay, or null. */
export function loopbackCallIdOf(req) {
  if (!isMcpLoopback(req)) return null;
  return callIdOf.get(req) || null;
}
/** True when the connector already stopped waiting for this replay. */
export function loopbackCallCut(req) {
  const id = loopbackCallIdOf(req);
  return Boolean(id && loopCalls.get(id)?.cut);
}
/** The route counted this replay's outcome. */
export function noteLoopbackCounted(req) {
  const id = loopbackCallIdOf(req);
  const e = id ? loopCalls.get(id) : null;
  if (e) e.counted = true;
}
/**
 * The route side, registered before the gates: when the answer was written
 * in full (`finish`), or cut off after its headers left, `settled(res)` says
 * whether it carries a settled charge; if so and the connector stopped (or
 * stops) waiting, `onSettledCut()` runs once. A response that closes before
 * any header ends the route's side with nothing to book (the hang-up
 * recorder's). No-op off a genuine replay.
 */
export function watchLoopbackOutcome(req, res, { settled, onSettledCut }) {
  const id = loopbackCallIdOf(req);
  if (!id || !res || typeof res.once !== "function") return false;
  let done = false;
  const end = (book) => {
    if (done) return;
    done = true;
    const e = loopCalls.get(id);
    if (!e) return; // the connector received the answer
    if (e.cut) {
      loopCalls.delete(id);
      if (book) { try { const booked = onSettledCut(); e.onBooked?.(booked); } catch { /* booking never breaks serving */ } }
      return;
    }
    e.routeEnded = true;
    e.onSettledCut = book ? onSettledCut : null;
  };
  const settledNow = () => { try { return Boolean(settled(res)); } catch { return false; } };
  responseOnce(res, "finish", () => end(settledNow()));
  // A close before the answer finished: before any header it is the hang-up
  // recorder's (src/hangup-settlement.js). After the headers left, the bytes
  // went only to the connector, whose fetch was cut mid-body (its caller
  // left): the charge was taken and nobody received the answer, and the
  // hang-up recorder reads a partly sent answer as delivered, so it is booked
  // here as for a settled answer the connector stopped waiting for.
  responseOnce(res, "close", () => end(Boolean(res.headersSent) && settledNow()));
  return true;
}
/** Test seam: the open entries. */
export function _loopbackCallsForTest() { return loopCalls; }
