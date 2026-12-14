// upstreamErrorDetail: the words an upstream's error body may lend one of our
// error answers.
//
// The paid kits relay an upstream 4xx's own message so an agent can correct
// its request ("max_tokens is too large", "unknown voice"). That message is
// only ever the `error.message` (or `error`, `message`, `detail` string) of a
// JSON body. A body that is not JSON, or whose message is markup, is a page
// (a proxy's or a CDN's HTML error page, a load balancer's plain text) and is
// never relayed: the detail is then a fixed neutral text naming the status,
// so an answer of ours carries our own JSON error fields and no upstream page.
// The whole body is redacted before it is read (src/tools/redact.js), and the
// detail is one line of at most `max` characters.
import { redactSecrets } from "./redact.js";

// An HTML or XML page, or a fragment of one: a doctype, a comment, or a tag
// that only a page carries.
const MARKUP_RE = /<!--|<!doctype|<\?xml|<\/?(?:html|head|body|title|meta|div|span|script|style|center|h[1-6]|p|br|pre|table|a)\b[^<>]*>/i;

/** True when the text reads as markup (an HTML or XML page or fragment). */
export function looksLikeMarkup(text) {
  return MARKUP_RE.test(String(text ?? ""));
}

/** The neutral detail for an upstream error body we do not relay. */
export function neutralUpstreamDetail(status) {
  const n = Number(status);
  return Number.isInteger(n) && n > 0 ? `no readable detail (HTTP ${n})` : "no readable detail";
}

/** The message of a JSON error body, or null when the text is not JSON or
 *  names no message. Reads `error.message`, a string `error`, `message`,
 *  then `detail`. */
function jsonMessageOf(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || typeof j !== "object") return null;
  const e = j.error;
  const pick = [e && typeof e === "object" ? e.message : null, typeof e === "string" ? e : null, j.message, j.detail]
    .find((v) => typeof v === "string" && v.trim() !== "");
  return pick ?? null;
}

/** The detail an error answer of ours may carry for an upstream body: the
 *  redacted JSON message on one line, cut to `max`, or the neutral text. */
export function upstreamErrorDetail(text, status, { max = 200 } = {}) {
  const safe = redactSecrets(String(text ?? ""));
  const msg = jsonMessageOf(safe.trim());
  if (msg == null) return neutralUpstreamDetail(status);
  const line = msg.replace(/\s+/g, " ").trim();
  if (!line || looksLikeMarkup(line)) return neutralUpstreamDetail(status);
  return line.slice(0, max);
}

/** The same rule for a message already taken out of a JSON body (an error
 *  object inside a 200): the message, or the neutral text when it is markup. */
export function upstreamMessageDetail(message, status, { max = 200 } = {}) {
  const line = redactSecrets(String(message ?? "")).replace(/\s+/g, " ").trim();
  if (!line || looksLikeMarkup(line)) return neutralUpstreamDetail(status);
  return line.slice(0, max);
}
