// What a failed crawl read means, in words a seller can act on.
//
// The crawl stores the message of the error that ended a read: a fetch
// guard's sentence, or JSON.parse's own text ("Unexpected token '<' ..."),
// which names a parser and not a cause. This module reads that message and
// names the cause: a stable code (`errorCause`), one plain sentence
// (`errorSummary`), and whether the stored message is a raw parser message
// that the served `error` should not show as it is (`raw`). The stored
// message is never changed: it is served beside the summary as `errorDetail`.
//
// A leaf module (no imports), so the index, the pages and the tests can all
// read one vocabulary.

/** The codes `errorCause` can carry, each with what it means. */
export const CRAWL_ERROR_CAUSES = Object.freeze({
  "returned-html": "the document URL returned an HTML page, not JSON",
  "not-json": "the document URL returned a body that is not valid JSON",
  "not-found": "the document URL returned 404 (not found)",
  "gone": "the document URL returned 410 (gone)",
  "payment-required": "the document URL returned 402: the manifest itself must be free to read",
  "access-refused": "the host refused our crawler's request (401 or 403)",
  "rate-limited": "the host rate-limited our crawler (429)",
  "client-error": "the document URL returned a 4xx status",
  "server-error": "the host returned a 5xx status",
  "timed-out": "the host did not answer within our time limit",
  "redirected-to-another-host": "the document URL redirected to another host, whose routes are not listed under this one",
  "redirected-outside-prefix": "the document URL redirected outside the seller's own path",
  "redirect-loop": "the document URL redirected too many times",
  "host-not-resolving": "the seller's host name does not resolve",
  "host-not-found": "the seller's host name does not resolve, or resolves to a private address",
  "our-lookup-incomplete": "our own name lookup for this host did not finish; nothing is known about the host yet",
  "tls-failed": "the TLS handshake with the host failed (certificate or protocol)",
  "connection-failed": "the connection to the host failed or was closed",
  "robots-blocked": "the host's robots.txt excludes our crawler",
  "too-large": "the document is larger than our size limit",
  "not-parsed": "a document this origin serves could not be parsed here",
  "backed-off": "this URL failed on several reads in a row, so it is read less often for now",
  "registry-only": "the origin has not answered a read of its own documents; this listing comes from a registry",
});

const TLS_CODE = /\b(ERR_SSL_[A-Z0-9_/]+|ERR_TLS_[A-Z0-9_]+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?)\b/;
const JSON_PARSE = /is not valid JSON|Unexpected (?:token|end of JSON input|non-whitespace|number|string)|Bad (?:control character|escaped character|Unicode escape)|JSON\.parse|in JSON at position/;
// "Expected <something> in JSON ...": two plain finds, so a long message is
// read once.
const isJsonParse = (m) => JSON_PARSE.test(m) || (m.includes("Expected ") && m.includes(" in JSON", m.indexOf("Expected ")));

const summaryWithStatus = (code, status) => (status ? CRAWL_ERROR_CAUSES[code].replace(/\b[0-9]xx\b/, String(status)) : CRAWL_ERROR_CAUSES[code]);

/**
 * The cause of one stored crawl error message.
 * @param {unknown} message  the stored `error` (or a fallback's `error`)
 * @returns {{ code: string, summary: string, raw: boolean, status?: number } | null}
 *   null for an empty message; `code: "other"` when no rule reads it (the
 *   message is then its own summary). `raw` is true for a parser's message.
 */
export function crawlErrorCause(message) {
  const m = typeof message === "string" ? message.trim() : "";
  if (!m) return null;
  const hit = (code, extra = {}) => ({ code, summary: CRAWL_ERROR_CAUSES[code], raw: false, ...extra });
  if (isJsonParse(m)) {
    // JSON.parse quotes the start of the body: an HTML page starts with "<".
    const html = /Unexpected token '?<'?/.test(m) || /"\s*<(?:!doctype|!--|html|head|body|\?xml)/i.test(m);
    return { ...hit(html ? "returned-html" : "not-json"), raw: true };
  }
  const http = m.match(/\bHTTP (\d{3})\b/);
  if (http) {
    const status = Number(http[1]);
    const code = status === 404 ? "not-found" : status === 410 ? "gone" : status === 402 ? "payment-required"
      : status === 401 || status === 403 ? "access-refused" : status === 429 ? "rate-limited"
      : status >= 500 ? "server-error" : "client-error";
    return { code, summary: summaryWithStatus(code, code === "server-error" || code === "client-error" ? status : 0), raw: false, status };
  }
  if (/redirected to another host/i.test(m)) return hit("redirected-to-another-host");
  if (/redirected outside the seller's path prefix/i.test(m)) return hit("redirected-outside-prefix");
  if (/redirect count|too many redirects/i.test(m)) return hit("redirect-loop");
  if (/did not respond within|timed? ?out|\bETIMEDOUT\b|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT/i.test(m) && !/Name resolution/i.test(m)) return hit("timed-out");
  if (/host name did not resolve on/i.test(m)) return hit("host-not-resolving");
  if (/Name resolution for the URL host is temporarily unavailable/i.test(m)) return hit("our-lookup-incomplete");
  if (/could not be resolved, or resolves to a private address/i.test(m)) return hit("host-not-found");
  if (/robots\.txt forbids/i.test(m)) return hit("robots-blocked");
  { const low = m.toLowerCase(), at = low.indexOf("exceeds "); if (low.includes("too large") || (at > -1 && low.includes(" limit", at))) return hit("too-large"); }
  if (/was not parsed on \d+ reads in a row/i.test(m)) return hit("not-parsed");
  if (/^probe backed off\b/i.test(m)) return hit("backed-off");
  if (TLS_CODE.test(m)) return hit("tls-failed");
  if (/Could not connect|fetch failed|\bECONN(?:RESET|REFUSED|ABORTED)\b|\bEHOSTUNREACH\b|\bENETUNREACH\b|\bEPIPE\b|socket hang up/i.test(m)) return hit("connection-failed");
  return { code: "other", summary: m.slice(0, 300), raw: false };
}

/** The served sentence for a parser's message about `path`: the cause and the
 *  document it was read from, never the parser's own words. */
export function plainCrawlError(cause, path = null) {
  if (!cause) return null;
  const at = typeof path === "string" && path ? ` (${path})` : "";
  return `${cause.summary}${at}`;
}
