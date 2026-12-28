// A ready-to-run call for a catalog tool, built from the tool's own published
// example: the method, the full URL and the JSON body (or the query string),
// carried by every input-validation 400 so a caller that sent nothing, or the
// wrong shape, can retry with a request that works as written.
//
// WHICH METHODS ARE REAL. Each tool is registered on one verb. The method
// alias in src/server.js serves the other verb at the same path when the
// catalog has no route of that verb there: a POST to a GET-only tool runs it
// with the JSON body as input, and a GET to a POST-only tool runs it with the
// query string as input (src/handler-input.js merges query and body). Express
// parses a query string into strings only, so a GET form is offered only when
// every example value survives as a query parameter: a string for a POST-only
// tool (its handler validates types it was written to receive as JSON), and a
// string, number or boolean for a GET tool (its handler reads the query).
// Anything nested or an array is a POST body only.
//
// The origin is the server's BASE_URL, set once at boot (configureHowToCall).
import { binaryTypesOf } from "./tool-media-type.js";
let origin = "";
let catalogRef = null;

/** server.js calls this once its catalog and public origin are known. */
export function configureHowToCall({ baseUrl, catalog } = {}) {
  origin = String(baseUrl || "").replace(/\/+$/, "");
  // Held by reference and read per call, so routes added after boot count.
  catalogRef = catalog && typeof catalog === "object" ? catalog : null;
}

// Long example text makes an unwieldy URL; past this the GET form is left out.
export const MAX_GET_URL_CHARS = 2000;

function exampleOf(def) {
  const d = def?.discovery || {};
  const ex = d.input ?? d.example;
  return ex && typeof ex === "object" && !Array.isArray(ex) ? ex : null;
}

function queryStringOf(example, method) {
  const scalarOk = method === "GET"
    ? (v) => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))
    : (v) => typeof v === "string";
  const entries = Object.entries(example);
  if (!entries.every(([, v]) => scalarOk(v))) return null;
  return new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString();
}

/** The call to show for `def`, or null when it has no route. Shape:
 *  { method, url, headers?, body? | form?, alternate? } where `alternate` is the same
 *  call under the other method when the server really accepts it. */
export function howToCallFor(def) {
  const route = typeof def?.route === "string" ? def.route : "";
  const sp = route.indexOf(" ");
  if (sp < 0) return null;
  const method = route.slice(0, sp).toUpperCase();
  const path = route.slice(sp + 1);
  if ((method !== "GET" && method !== "POST") || !path.startsWith("/")) return null;
  const url = `${origin}${path}`;
  const other = method === "GET" ? "POST" : "GET";
  // The alias serves the other verb only where the catalog has no route of it.
  const otherServed = catalogRef ? !Object.prototype.hasOwnProperty.call(catalogRef, `${other} ${path}`) : false;
  const example = exampleOf(def);
  // A multipart upload (the transcription wires) is a file part, never a
  // JSON body or a query string.
  if (method === "POST" && def?.discovery?.bodyType === "form-data") {
    return { method: "POST", url, headers: { "Content-Type": "multipart/form-data" }, form: example || {} };
  }

  const postForm = () => ({
    method: "POST",
    url,
    headers: { "Content-Type": "application/json" },
    body: example || {},
  });
  const getForm = () => {
    if (!example || !Object.keys(example).length) return { method: "GET", url };
    // Typed by the tool's own method: a GET tool reads strings from its query.
    const qs = queryStringOf(example, method);
    if (qs === null) return null;
    const full = qs ? `${url}?${qs}` : url;
    return full.length <= MAX_GET_URL_CHARS ? { method: "GET", url: full } : null;
  };

  if (method === "POST") {
    const primary = postForm();
    const alt = otherServed ? getForm() : null;
    return alt ? { ...primary, alternate: alt } : primary;
  }
  // A GET tool: its own query form when the example fits one, else the POST
  // body form the alias serves.
  const own = getForm();
  const alt = otherServed ? postForm() : null;
  if (own) return alt ? { ...own, alternate: alt } : own;
  return alt;
}

// A howToCall shares one small budget wherever it rides: the 400 envelope
// already carries the tool's example as `example`, and the 402's Bazaar
// extension carries it as the request body (scripts/test-bazaar-contracts.js),
// so a call whose example is large (an image as base64, a long schema) goes
// out as its method and URL only, and the example is not sent twice.
export const MAX_CALL_BYTES = 1024;
// The other verb's form repeats the example (a GET URL holds it again, URL
// encoded), so it rides only while it is short: past this many bytes the call
// keeps its primary form, and the example is not sent a second time. The room
// it frees is what the 402 body's terms fields use (src/payment-required-body.js).
export const MAX_ALTERNATE_BYTES = 256;
export const MAX_402_CALL_BYTES = MAX_CALL_BYTES;

/** The call for `def` within MAX_CALL_BYTES: the full call when it fits, else
 *  `{ method, url }`; null when it has no route. */
export function boundedHowToCall(def, { bodyFields = null, note = null } = {}) {
  const call = boundedCall(def, bodyFields);
  // A refusal whose fix is in the input the example cannot show (an image to
  // downscale) says so beside the call; the note survives the byte budget.
  return call && typeof note === "string" && NOTE_RE.test(note) ? { ...call, note } : call;
}
const NOTE_RE = /^[\x20-\x7e]{1,200}$/;

function boundedCall(def, bodyFields) {
  let call = howToCallFor(def);
  if (!call) return null;
  // A refusal that names a fix (the closest model id) carries the example
  // with that fix applied, on the JSON body form only.
  if (bodyFields && typeof bodyFields === "object" && call.body && typeof call.body === "object") {
    call = { ...call, body: { ...call.body, ...bodyFields } };
    delete call.alternate;
  }
  if (call.alternate) {
    let alt = Infinity;
    try { alt = Buffer.byteLength(JSON.stringify(call.alternate), "utf8"); } catch { /* sized as too large */ }
    if (alt > MAX_ALTERNATE_BYTES) { call = { ...call }; delete call.alternate; }
  }
  let bytes = Infinity;
  try { bytes = Buffer.byteLength(JSON.stringify(call), "utf8"); } catch { /* sized as too large */ }
  return bytes <= MAX_CALL_BYTES ? call : { method: call.method, url: call.url };
}

/** `{ howToCall }` for spreading into a 400 envelope (bounded as above), or
 *  `{}` when none. */
export function howToCallField(def, opts = {}) {
  const call = boundedHowToCall(def, opts);
  return call ? { howToCall: call } : {};
}

/** What a quoted route's 402 says in place of the example when the caller
 *  sent a body of its own: the price beside it is for that body, and the
 *  published example is quoted separately. */
export const SAME_REQUEST_NOTE = "Resend the request you sent, unchanged, with the payment: payment.price is the quote for that request, not for the published example.";

/** What the 402 of a tool that answers with a file says: its bytes are kept
 *  for a repeat only under a key (src/idempotency.js). */
export const FILE_KEY_NOTE = "The answer is a file. Send an Idempotency-Key header with the paid request: a file is kept for a repeat only for a call that carried one.";

/** `{ howToCall }` for a 402 body (bounded as above); `{}` when none. With
 *  `sameRequest` (a route quoted from its body, answering a caller that sent
 *  one), the call is the caller's own request: method, URL and the note, and
 *  no example body, whose quote would differ from the one stated. */
export function howToCall402Field(def, { sameRequest = false } = {}) {
  const file = Boolean(binaryTypesOf(def));
  const field = howToCallField(def, file ? { note: FILE_KEY_NOTE } : {});
  if (!sameRequest || !field.howToCall) return field;
  const { method, url } = field.howToCall;
  return { howToCall: { method, url, sameRequest: true, note: file ? `${SAME_REQUEST_NOTE} ${FILE_KEY_NOTE}` : SAME_REQUEST_NOTE } };
}
