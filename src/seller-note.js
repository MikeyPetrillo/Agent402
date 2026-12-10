// The fixed seller note on an answer that carries an outside seller's own
// words: every JSON answer that holds a `sellerProvided` envelope (on any row,
// at any depth) states SELLER_PROVIDED_NOTE once, at its top level, as
// `sellerProvidedNote`; an answer that holds none is sent as given.
//
// Whether an answer holds one is read at the least cost that still decides it:
//   - when the answer's JSON text is at hand (a tool answer is serialized for
//     its response digest), a text that names no envelope key with an object
//     or array value holds none, and nothing is walked;
//   - otherwise, or when the text names one, the answer's objects are walked
//     (at most SELLER_NOTE_WALK_MAX of them);
//   - an answer larger than the walk's bound is decided by its JSON text, so a
//     large answer with no seller text is never given the note.
// An answer already checked on its way to res.json (markNoteChecked) is not
// read again by the JSON middleware.
// scripts/test-seller-provided-envelope.js.

import { SELLER_PROVIDED_NOTE, SELLER_NOTE_WALK_MAX } from "./listing-text.js";

// A `sellerProvided` key whose value is an object or an array. Inside a JSON
// string every quote is escaped, so this text only ever matches a key.
const ENVELOPE_TEXT = /"sellerProvided":[{[]/;

/** True when the JSON text names an envelope (a key with an object value). */
export const textNamesEnvelope = (text) => typeof text === "string" && ENVELOPE_TEXT.test(text);

// true or false, or null when the walk passed `max` objects.
function walk(body, max) {
  const stack = [body];
  let seen = 0;
  while (stack.length) {
    const v = stack.pop();
    if (++seen > max) return null;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const x = v[i]; if (x && typeof x === "object") stack.push(x); } continue; }
    if (Object.hasOwn(v, "sellerProvided") && v.sellerProvided && typeof v.sellerProvided === "object") return true;
    for (const k in v) { if (!Object.hasOwn(v, k)) continue; const x = v[k]; if (x && typeof x === "object") stack.push(x); }
  }
  return false;
}

const jsonText = (body) => { try { return JSON.stringify(body); } catch { return null; } };

/**
 * True when `body` holds a seller-provided envelope. `text`, when given, is
 * the body's JSON text (what is sent): read first, so a body whose text names
 * no envelope is not walked.
 */
export function holdsSellerText(body, { text = null, max = SELLER_NOTE_WALK_MAX } = {}) {
  if (!body || typeof body !== "object") return false;
  if (typeof text === "string" && !ENVELOPE_TEXT.test(text)) return false;
  const found = walk(body, max);
  if (found !== null) return found;
  return textNamesEnvelope(typeof text === "string" ? text : jsonText(body));
}

const plainAnswer = (body) => body && typeof body === "object" && !Array.isArray(body) && !Buffer.isBuffer(body);

/** The answer with the note at its top level when it holds seller text; any
 *  other value, and an answer that already states the note, as given. */
export function withSellerNote(body, { text = null } = {}) {
  if (!plainAnswer(body) || body.sellerProvidedNote === SELLER_PROVIDED_NOTE) return body;
  return holdsSellerText(body, { text }) ? { sellerProvidedNote: SELLER_PROVIDED_NOTE, ...body } : body;
}

/**
 * A tool answer ready to send, with its JSON text (for the response digest),
 * serialized once when it holds no seller text: { body, text }. The body is
 * marked checked, so the JSON middleware sends it without reading it again.
 */
export function sellerNotedAnswer(body) {
  let text = jsonText(body);
  const noted = withSellerNote(body, { text });
  if (noted !== body) text = jsonText(noted);
  return { body: markNoteChecked(noted), text };
}

const checked = new WeakSet();
/** Mark an answer whose note is already decided; returns it. */
export function markNoteChecked(body) {
  if (body && typeof body === "object") checked.add(body);
  return body;
}

/** True for a JSON-RPC message (an own `jsonrpc` member): its members are the
 *  protocol's, and a strict client refuses one it does not know. */
export const isJsonRpcBody = (body) => Boolean(body) && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "jsonrpc");

/** Express middleware: every res.json answer goes through withSellerNote,
 *  except one already checked on its way here, the connector's own answers
 *  (/mcp and under it) and any JSON-RPC body, which are sent as built. */
export function sellerNoteJsonMiddleware() {
  return (req, res, next) => {
    const path = String(req?.path || "");
    if (path === "/mcp" || path.startsWith("/mcp/")) return next();
    const json = res.json.bind(res);
    res.json = (body) => json(body && typeof body === "object" && (checked.has(body) || isJsonRpcBody(body)) ? body : withSellerNote(body));
    next();
  };
}
