// An unpaid request whose input cannot be served is answered its 400 before
// the 402, so a buyer never signs a payment (or solves a proof of work) for a
// call the handler can only refuse.
//
// Everything read here is local and synchronous: no upstream read, no
// handler work. It refuses nothing the handler would serve:
//
//   - a request shape every route refuses (a URL past the cap, several URLs
//     to a tool that reads one; shapeRefusal, src/input-aliases.js) and an
//     input nested too deep (handlerInputOf);
//   - the tool's own pure `validateInput(input)` when it declares one: the
//     code its handler starts with, so its verdict IS the handler's. Such a
//     tool's required list is not read on its own, because a handler may take
//     a required value under another name (whois reads `url` for `domain`);
//   - for a tool with no validateInput, a field its published inputSchema
//     marks required that is absent after the accepted aliases are filled,
//     and only when every name the request carries is one the schema
//     declares: a name the schema does not know may be one the handler reads
//     in the field's place, so that request is left to the handler. A skill
//     pack is never refused for a missing argument here: a pack runs the
//     steps it can and says which it could not.
//
// Three requests are left to the gates exactly as before:
//   - an EMPTY request (no query parameter, and no body or `{}`): agents and
//     directory validators send one to read the route's 402 and its price,
//     so it is always answered the 402;
//   - a request that presents any payment, proof or key: its own gate checks
//     the input before its round trip, and a payment that is final before the
//     call (a Tempo push transfer, a Lightning proof) is answered there with
//     what happened to its money;
//   - a body this server chose not to read or cannot read as parameters (a
//     raw upload, an array): only its handler can judge it.
//
// Mounted after the unpaid limiters (the large-body gate, the metered quote
// limiter) and the region gate, and before every payment gate.
// scripts/test-unpaid-input-check.js reads every route of a booted catalog.
import { handlerInputOf, inputRefusalBody } from "./handler-input.js";
import { shapeRefusal } from "./input-aliases.js";
import { errorCodeField } from "./stable-error-code.js";

/** The sentence every refusal here carries: true because no payment was presented. */
export const UNPAID_INPUT_HINT = "Nothing was charged: this input was refused before any payment was asked for. Fix the input and send the call again.";

/** True when the request names no parameter at all: no query key, and no body
 *  or an empty object. This is the discovery probe, and it reads the 402. */
export function isEmptyProbe(req) {
  const q = req?.query;
  if (q && typeof q === "object") { for (const k in q) if (Object.hasOwn(q, k)) return false; }
  const b = req?.body;
  if (b === undefined || b === null) return true;
  if (typeof b !== "object" || Buffer.isBuffer(b)) return false;
  if (Array.isArray(b)) return b.length === 0;
  for (const k in b) if (Object.hasOwn(b, k)) return false;
  return true;
}

/** True when the body is one a parameter check can read: absent, or a plain object. */
function bodyIsReadable(req) {
  if (req.__bodyUnread) return false;
  const b = req.body;
  return b === undefined || b === null || (typeof b === "object" && !Array.isArray(b) && !Buffer.isBuffer(b));
}

// Envelope names the input builder unwraps (src/handler-input.js): a request
// that carries one is judged on the fields inside it.
const ENVELOPES = new Set(["params", "input", "args"]);
// A 4xx a tool's own check may throw that is an input verdict. A payment,
// permission or rate answer is never written here.
const INPUT_STATUS = (s) => s >= 400 && s < 500 && ![401, 402, 403, 407, 429].includes(s);

/**
 * The refusal for an unpaid request's input, or null. `{ status, body }`.
 * Pure and synchronous. May throw on an input it cannot read; the caller
 * treats that as no refusal.
 */
export function unpaidInputRefusal(def, req) {
  if (!def || !req) return null;
  let input;
  try { input = handlerInputOf(req, def); }
  catch (e) {
    if (Number(e?.statusCode) !== 400) return null;
    return { status: 400, body: inputRefusalBody(def, String(e.message)) };
  }
  const shape = shapeRefusal(input, def);
  if (shape) return { status: 400, body: inputRefusalBody(def, shape) };
  if (typeof def.validateInput === "function") {
    try { def.validateInput(input); return null; }
    catch (e) {
      const s = Number(e?.statusCode);
      if (!INPUT_STATUS(s)) return null;
      return { status: s, body: { ...inputRefusalBody(def, String(e?.message || "Invalid input")), ...errorCodeField(s, e) } };
    }
  }
  if (def.category === "skill-pack") return null;
  const schema = def.discovery?.inputSchema || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const missing = required.filter((k) => input[k] === undefined || input[k] === null);
  if (!missing.length) return null;
  const declared = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  for (const k in input) {
    if (!Object.hasOwn(input, k)) continue;
    if (!Object.hasOwn(declared, k) && !ENVELOPES.has(k)) return null;
  }
  return { status: 400, body: inputRefusalBody(def, `Missing required parameter${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`) };
}

/**
 * @param {object} o
 * @param {(req) => object|null} o.defOf        the catalog entry this request would run, or null
 * @param {(req) => boolean} o.presentsPayment  any payment, proof, key or own replay on the request
 * @param {(req, slug, status, message, startedAt) => void} [o.record]  the pre-payment refusal recorder
 * @param {() => boolean} [o.enabled]           false leaves every request to the gates
 */
export function unpaidInputCheck({ defOf, presentsPayment, record = () => {}, enabled = () => true, now = Date.now } = {}) {
  return function unpaidInputCheckMiddleware(req, res, next) {
    if (req.method !== "GET" && req.method !== "POST") return next();
    let def = null;
    try { def = defOf(req); } catch { def = null; }
    if (!def || !enabled()) return next();
    let refusal = null;
    const startedAt = now();
    try {
      if (isEmptyProbe(req) || !bodyIsReadable(req) || presentsPayment(req)) return next();
      refusal = unpaidInputRefusal(def, req);
    } catch { return next(); }
    if (!refusal) return next();
    try { record(req, def.slug, refusal.status, refusal.body?.error, startedAt); } catch { /* telemetry never breaks a response */ }
    res.set("Cache-Control", "no-store");
    return res.status(refusal.status).json({ ...refusal.body, hint: UNPAID_INPUT_HINT, charged: false });
  };
}
