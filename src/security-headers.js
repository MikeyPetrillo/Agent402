// Browser security headers. Every answer carries the three that bind any
// client (nosniff, HSTS, referrer policy). The document-only four (CSP, frame,
// permissions, cross-domain policy) go on pages, and on an API path only when
// the answer is HTML; an API answer of a type a browser could open as a
// document gets a sandboxed policy instead (SANDBOX_CSP below).
// The JSON API paths serve no document: a CSP, frame or permissions policy
// means nothing to the agent reading them and costs about half a kilobyte on
// every answer, including the 402 challenge, whose total header size a
// buyer's HTTP client bounds. Pages keep the full set. On an API path the
// document headers are set only when the answer turns out to be HTML (read
// off Content-Type as the head is written), so a page added under /api later
// is covered without anyone remembering this rule.
import { BEARER_PAGE_PATH, beaconRefusedPath } from "./bearer-paths.js";
import { cdnRumOn, cdnRumServedTo } from "./cdn-rum.js";
import { isHostedService } from "./operator-identity.js";
import { hashMarkedStyles, withStyleSources } from "./style-hash.js";
import { responseOnce } from "./response-events.js";

const DOCUMENT_HEADERS_SKIP = /^\/(api|v1|mcp)(\/|$)/;
// Path prefixes a deployment adds to the JSON API class at boot (the referral
// gate's /ref, only while that gate is mounted: with it off, /ref is an
// unknown path like any other and answers exactly as one).
const EXTRA_API_PREFIXES = [];
/** Treat `prefix` (for example "/ref") as a JSON API path from now on. */
export function addApiHeaderPrefix(prefix) {
  const p = String(prefix || "").toLowerCase().replace(/\/+$/, "");
  if (/^\/[a-z0-9_-]+$/.test(p) && !EXTRA_API_PREFIXES.includes(p)) EXTRA_API_PREFIXES.push(p);
}
const isApiPath = (path) => {
  if (DOCUMENT_HEADERS_SKIP.test(path)) return true;
  if (!EXTRA_API_PREFIXES.length) return false;
  const p = String(path || "").toLowerCase();
  return EXTRA_API_PREFIXES.some((x) => p === x || p.startsWith(`${x}/`));
};
const HTML_TYPE_RE = /^\s*text\/html\b/i;
// A 304 revalidates the 200 a cache holds, and its headers may be folded into
// that stored answer, so it is decided as that 200 is. Express and the static
// file server remove Content-Type before a bodiless 304 goes out; the type the
// answer had at that moment is kept here (trackRemovedType below), so a 304 of
// a page is read as the page. HEAD keeps its Content-Type and needs nothing.
const REMOVED_TYPE = Symbol("removedContentType");
function trackRemovedType(res) {
  const removeHeader = res.removeHeader;
  if (typeof removeHeader !== "function") return;
  res.removeHeader = function (name) {
    try {
      if (typeof name === "string" && name.toLowerCase() === "content-type" && !res.headersSent) {
        const v = res.getHeader("content-type");
        if (v != null && v !== "") res[REMOVED_TYPE] = String(v);
      }
    } catch { /* the header goes either way */ }
    return removeHeader.apply(this, arguments);
  };
}
const headStatus = (res, headArgs) => (typeof headArgs[0] === "number" ? headArgs[0] : res.statusCode);
// The answer's type as written, or, on a 304 that carries none, the type the
// answer had before it was made bodiless ("" when none was ever set).
function revalidatedType(res, headArgs) {
  const now = headContentType(res, headArgs);
  if (now || headStatus(res, headArgs) !== 304) return now;
  return typeof res[REMOVED_TYPE] === "string" ? res[REMOVED_TYPE] : "";
}
// Whether the answer is a document: a 304 counts as the 200 it revalidates.
function answerIsHtml(res, headArgs) {
  return headIsHtml(res, headArgs) || HTML_TYPE_RE.test(revalidatedType(res, headArgs));
}
// Whether a policy naming the beacon must lose it for this visitor: on a
// document the CDN does not keep (and on a 304 of one), when the visitor's
// country is not one the beacon is served to. A document the CDN may keep is
// handed to every visitor whatever country filled it, so its policy names the
// beacon for everyone while the switch is on, and the loader decides in the
// browser (src/cdn-rum.js). A 304 whose type was never known is read as a page
// (nothing in src answers one by hand today); the strip only narrows it.
function beaconStripApplies(res, headArgs, country) {
  if (cdnRumServedTo(country)) return false;
  if (headStatus(res, headArgs) === 304 && !revalidatedType(res, headArgs)) return !edgeCacheable(res, headArgs);
  return answerIsHtml(res, headArgs) && !edgeCacheable(res, headArgs);
}
function headIsHtml(res, headArgs) {
  if (HTML_TYPE_RE.test(String(res.getHeader("content-type") || ""))) return true;
  for (const a of headArgs) {
    if (a && typeof a === "object" && !Array.isArray(a)) {
      for (const [k, v] of Object.entries(a)) if (k.toLowerCase() === "content-type" && HTML_TYPE_RE.test(String(v))) return true;
    }
  }
  return false;
}
// Any other answer on an API path that a browser could open as a document
// (SVG, XML, XHTML, an unknown or missing type) carries a policy that loads
// nothing and runs nothing: it is never one of our pages, so it needs no
// script, style or frame. The inert types below are data a browser shows as
// data (JSON, plain text, an event stream, media, a raster image, a PDF, an
// archive or an Office download) and keep the lean header set, so the 402
// challenge, the JSON answers and the media and file downloads are unchanged.
// A bodiless answer (204, 304) has nothing to open.
const SANDBOX_CSP = "default-src 'none'; sandbox";
const INERT_TYPE_RE = /^\s*(?:application\/(?:json|[\w.-]+\+json|x-ndjson|pdf|zip|gzip|x-gzip|octet-stream|msword|vnd\.ms-[\w.+-]+|vnd\.openxmlformats-officedocument\.[\w.+-]+|vnd\.oasis\.opendocument\.[\w.+-]+)|text\/(?:plain|event-stream|csv|markdown)|audio\/[\w.+-]+|video\/[\w.+-]+|image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|tiff|x-icon|vnd\.microsoft\.icon|heic|heif))\s*(?:;|$)/i;
function headContentType(res, headArgs) {
  for (const a of headArgs) {
    if (a && typeof a === "object" && !Array.isArray(a)) {
      for (const [k, v] of Object.entries(a)) if (k.toLowerCase() === "content-type") return String(v);
    }
  }
  return String(res.getHeader("content-type") || "");
}
function headIsInert(res, headArgs) {
  const status = headStatus(res, headArgs);
  if (status === 204 || status === 304) return true;
  return INERT_TYPE_RE.test(headContentType(res, headArgs));
}
// The analytics tag's script host is allowed per answer: only an HTML body
// that carries the first-party GA loader (src/ledger-chrome.js gaSnippet,
// which leaves it off every bearer-link page) gets it in script-src.
const GA_SCRIPT_HOST = "https://www.googletagmanager.com";
// The hosts the analytics tag reports to: the two host patterns Google's
// content security policy guidance for its analytics tag names for
// connect-src, since the tag may send its hits to a regional host under
// either domain (a measured run in scripts/test-csp-violations.js reads every
// host the tag contacts and checks each against these). Named only on an
// answer that carries the loader; it loads nothing and reports nothing until
// consent allows it. The third source is one path on the tag's own host, not
// the host: the tag sends its own diagnostics to www.googletagmanager.com/td
// (Google's content security policy guidance names that host for connect-src
// with the tag; this policy allows only that one path), so the loaded tag
// never meets a refused connection.
export const GA_TAG_DIAGNOSTICS = "https://www.googletagmanager.com/td";
export const GA_CONNECT_HOSTS = Object.freeze(["https://*.google-analytics.com", "https://*.analytics.google.com", GA_TAG_DIAGNOSTICS]);
// The live view's figures: the home page reads them from the live service.
export const LIVE_CONNECT_HOST = "https://live.agent402.tools";
// The origin the pages print (BASE_URL): a page script reads its own API at
// that address, which is this origin unless the page was opened at another
// of the server's hostnames. Named when it is an https origin.
const printedOrigin = () => { try { const u = new URL(process.env.BASE_URL || ""); return u.protocol === "https:" ? [u.origin] : []; } catch { return []; } };
// The CDN's cookieless page-speed beacon (its web analytics, served by our own
// loader while CF_WEB_ANALYTICS_TOKEN holds a site token, src/cdn-rum.js): the
// script's one host, and the one host it posts its timings to. The connect
// host is named on its own so the policy states it whatever else connect-src
// allows (scripts/test-security-headers.js pins both). Switch off, no policy
// names either.
export const CDN_RUM_SCRIPT_HOST = "https://static.cloudflareinsights.com";
export const CDN_RUM_CONNECT_HOST = "https://cloudflareinsights.com";
const GA_LOADER_MARK = "/js/ga-loader.js";
function bodyCarriesGaLoader(body) {
  if (typeof body === "string") return body.includes(GA_LOADER_MARK);
  if (Buffer.isBuffer(body)) return body.includes(GA_LOADER_MARK);
  return false;
}
// The three every answer carries. Strict-Transport-Security is sent on every
// answer, not only one read as secure: TLS ends at the edge, so whether a
// request "was https" is a reading of X-Forwarded-Proto that is only as good
// as TRUST_PROXY_HOPS, and an answer that lost the header to a wrong hop count
// would leave a browser free to downgrade. A browser ignores the header on an
// answer it received over plain http (RFC 6797 section 8.1), so a local http
// boot is unaffected by it.
// The hosted service's domain is on the browsers' preload list, so its header
// covers every subdomain. A self-hosted copy sends the plain form: with
// includeSubDomains, one visit to tools.example.com's parent domain would hold
// every other site under that domain to https in that browser for two years.
const HSTS = isHostedService() ? "max-age=63072000; includeSubDomains; preload" : "max-age=63072000";
const ALWAYS_HEADERS = Object.freeze([
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Strict-Transport-Security", HSTS],
]);
// A request the HTTP parser refuses (a malformed request line or header, a
// header block past the size limit, a request that never finished arriving)
// is answered by the server before any middleware runs, so the middleware
// below never sees it. The same status line Node writes by default, with the
// three headers above and a short JSON body. Attach with httpServer.on("clientError", answerClientError).
const PARSER_STATUS = Object.freeze({
  HPE_HEADER_OVERFLOW: "431 Request Header Fields Too Large",
  HPE_CHUNK_EXTENSIONS_OVERFLOW: "413 Payload Too Large",
  ERR_HTTP_REQUEST_TIMEOUT: "408 Request Timeout",
});
// Each answer carries a small fixed JSON body in the one error shape
// (src/stable-error-code.js). The parser refused the request before any
// header was read, so the body says no payment on it was read; it does not
// say charged false, since a payment that is final before the request (a
// push transfer) cannot be ruled out from a head that was never read.
const PARSER_BODY = Object.freeze({
  HPE_HEADER_OVERFLOW: { error: "request-header-fields-too-large", hint: "The request line and headers together are over this server's limit. Send long input in a JSON body with POST, not in the query string." },
  HPE_CHUNK_EXTENSIONS_OVERFLOW: { error: "payload-too-large", hint: "The chunk extensions of this request are over the limit. Send the body without chunk extensions." },
  ERR_HTTP_REQUEST_TIMEOUT: { error: "request-timeout", hint: "The request did not finish arriving in time. Send it again." },
  "transfer-coding": { error: "unsupported-transfer-encoding", hint: "Send the body with a Content-Length, or over HTTP/1.1 with Transfer-Encoding: chunked and no other coding." },
});
const PARSER_BODY_DEFAULT = Object.freeze({ error: "bad-request", hint: "The request could not be read as HTTP. Check the request line and the header names and values." });
/** The JSON body of a parser refusal, as text. */
export function clientErrorBody(code) {
  const own = typeof code === "string" && Object.hasOwn(PARSER_BODY, code) ? PARSER_BODY[code] : PARSER_BODY_DEFAULT;
  return JSON.stringify({ ok: false, error: own.error, errorCode: "invalid_input", hint: `${own.hint} No payment on this request was read.` });
}
export function clientErrorHead(code) {
  const status = (typeof code === "string" && Object.hasOwn(PARSER_STATUS, code) && PARSER_STATUS[code]) || "400 Bad Request";
  const body = clientErrorBody(code);
  return `HTTP/1.1 ${status}\r\n${ALWAYS_HEADERS.map(([n, v]) => `${n}: ${v}\r\n`).join("")}Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
}
export function answerClientError(err, socket) {
  // Nothing is written into an answer already under way, or to a socket that
  // can no longer take one (Node's own rule for its default answer).
  try {
    if (socket.writable && (!socket._httpMessage || !socket._httpMessage._headerSent)) socket.write(clientErrorHead(err?.code));
  } catch { /* the socket is closed below either way */ }
  socket.destroy(err);
}
// A request with more than one Host field is refused with 400 (RFC 9112
// section 3.2): Node keeps the first and drops the rest, so two readers of the
// same request (this server and a proxy or cache in front of it) could each act
// on a different host. Counted from the raw header list, any case. Mounted as
// the app's first middleware, so no reader runs on such a request; the answer
// carries the three headers every answer carries and closes the connection.
export function hostFieldCount(rawHeaders) {
  if (!Array.isArray(rawHeaders)) return 0;
  let n = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) if (typeof rawHeaders[i] === "string" && rawHeaders[i].length === 4 && rawHeaders[i].toLowerCase() === "host") n++;
  return n;
}
// Connections that run nothing more, each with the refusal every later request
// on it gets: one of the checks below refused a request there, or served one
// whose connection must close after it. `Connection: close` alone does not stop
// what follows: the parser may already have read the next request from the same
// bytes, and it would run with its answer thrown away. Each later request is
// answered, never dropped in silence: Node stops reading a connection once
// enough answers wait on it, and with none it reads for as long as the sender
// sends, however long an earlier call there takes.
const closingSockets = new WeakMap(); // socket -> { by: the request, why }
const REFUSALS = {
  host: ["text/plain; charset=utf-8", () => "Bad Request: more than one Host header\n"],
  coding: ["application/json; charset=utf-8", () => clientErrorBody("transfer-coding")],
};
/** Why this request is refused before anything reads it, or null. */
function framingRefusal(req) {
  const closing = req.socket && closingSockets.get(req.socket);
  if (closing && closing.by !== req) return closing.why;
  if (hostFieldCount(req.rawHeaders) > 1) return "host";
  const coding = req.headers["transfer-encoding"];
  return coding === undefined || coding.toLowerCase() === "chunked" ? null : "coding";
}
function refuse(req, res, why) {
  if (req.socket && !closingSockets.has(req.socket)) closingSockets.set(req.socket, { by: req, why });
  const [type, body] = REFUSALS[why];
  for (const [name, value] of ALWAYS_HEADERS) res.setHeader(name, value);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "close");
  res.statusCode = 400;
  res.setHeader("Content-Type", type);
  res.end(body());
}
export function refuseRepeatedHost() {
  return (req, res, next) => {
    const why = framingRefusal(req);
    return why === null ? next() : refuse(req, res, why);
  };
}
// A Transfer-Encoding other than chunked alone is refused with 400. Node's
// parser accepts any codings listed before a final chunked ("x, chunked") and
// decodes only the chunks, so such a body was never readable here, and a proxy
// that reads the list another way could end the request at another byte.
//
// Chunks over HTTP/1.0 are served, as a hop in front of this server may speak
// that version for a buyer. RFC 9112 section 6.1 has a server take the framing
// of such a message as faulty and close the connection after processing it: a
// hop that knows no chunks may hold the body's bytes for another request. So
// the connection closes once the answer is sent, whatever Connection header the
// route or the client asked for, and nothing sent behind the request runs.
export function refuseTransferCodings() {
  return (req, res, next) => {
    const why = framingRefusal(req);
    if (why !== null) return refuse(req, res, why);
    if (req.headers["transfer-encoding"] !== undefined && req.httpVersion === "1.0" && req.socket) {
      const { socket } = req;
      closingSockets.set(socket, { by: req, why: "coding" });
      res.shouldKeepAlive = false;
      responseOnce(res, "finish", () => socket.destroySoon());
    }
    next();
  };
}
// Node answers a request with an expectation it does not know ("Expect: x")
// 417 itself, before any middleware, and keeps the connection. The checks above
// run here first; a sound request gets the same 417.
// Attach with httpServer.on("checkExpectation", answerExpectation).
export function answerExpectation(req, res) {
  const why = framingRefusal(req);
  if (why !== null) return refuse(req, res, why);
  res.writeHead(417);
  res.end();
}
export function securityHeaders() {
  return (req, res, next) => {
    for (const [name, value] of ALWAYS_HEADERS) res.setHeader(name, value);
    // A page whose own URL is a bearer link sends no referrer: the next page's
    // document.referrer (and so the analytics tags on it) never carries it.
    if (BEARER_PAGE_PATH.test(req.path || "")) res.setHeader("Referrer-Policy", "no-referrer");
    const send = res.send;
    if (typeof send === "function") {
      res.send = function (body) {
        // Only the site policy is widened; a route that set its own is left as it is.
        const rum = beaconAllowedFor(req);
        if (!res.headersSent && res.getHeader("content-security-policy") === contentSecurityPolicy({ rum }) && bodyCarriesGaLoader(body)) {
          res.setHeader("Content-Security-Policy", contentSecurityPolicy({ analytics: true, rum }));
        }
        // The stylesheets this server wrote are named by hash in the policy
        // as the head is written (src/style-hash.js); their mark leaves here.
        if (!res.headersSent) {
          const text = Buffer.isBuffer(body) && body.includes(STYLE_MARK_PROBE) ? body.toString("utf8") : body;
          if (typeof text === "string") {
            const { html, hashes } = hashMarkedStyles(text);
            if (hashes.length) {
              res[STYLE_SOURCES] = hashes;
              const args = [...arguments];
              args[0] = Buffer.isBuffer(body) ? Buffer.from(html, "utf8") : html;
              return send.apply(this, args);
            }
          }
        }
        return send.apply(this, arguments);
      };
    }
    const api = isApiPath(req.path);
    // The path as the app saw it: a mounted router rewrites req.url before the head is written.
    const entryPath = String(req.path || "");
    const country = countryOf(req);
    trackRemovedType(res);
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
      if (api) {
        if (answerIsHtml(res, args)) setDocumentHeaders(res, req);
        else if (!res.getHeader("content-security-policy") && !headIsInert(res, args)) res.setHeader("Content-Security-Policy", SANDBOX_CSP);
      }
      setCrossOriginHeaders(entryPath, res, args);
      // A page the CDN may keep in its cache is handed to every visitor from
      // there, whatever country the request that filled it came from, so its
      // policy names the beacon for everyone while the switch is on (the
      // loader decides in the browser). A page the CDN does not keep follows
      // the country rule here too. A 304 is decided as the 200 it revalidates
      // (beaconStripApplies), never by the Content-Type it no longer carries.
      {
        const policy = res.getHeader("content-security-policy");
        if (typeof policy === "string" && namesBeacon(policy) && beaconStripApplies(res, args, country)) res.setHeader("Content-Security-Policy", withoutBeacon(policy));
      }
      const sources = res[STYLE_SOURCES];
      if (sources) {
        res[STYLE_SOURCES] = null;
        const policy = res.getHeader("content-security-policy");
        if (typeof policy === "string") res.setHeader("Content-Security-Policy", withStyleSources(policy, sources));
      }
      // An SVG on a page path (the social cards: /card.svg, /og/<section>.svg,
      // /answers/<id>/card.svg) carries its brand fonts inline as data: URLs,
      // so opened directly it is read under this policy: its font-src names
      // data: too, and the card renders as it does as an image. Nothing else
      // on the answer changes; an API path's SVG keeps the sandboxed policy.
      if (!api && SVG_TYPE_RE.test(revalidatedType(res, args))) {
        const policy = res.getHeader("content-security-policy");
        if (typeof policy === "string") res.setHeader("Content-Security-Policy", withFontDataSource(policy));
      }
      return writeHead.apply(this, args);
    };
    if (api) return next();
    setDocumentHeaders(res, req);
    next();
  };
}
// Cross-origin isolation, decided as the head is written, by what the answer is.
// Cross-Origin-Resource-Policy: same-site on a document (any path) and on our
// own page scripts (/js/), so another site cannot pull either into its page as
// a no-cors subresource; same-site keeps the live view (a subdomain) able to
// read them. Images, fonts, media, the logo, the badges and every API answer
// carry none, so the sites that load our images and the agents reading our
// API are answered as before. A document is not framed by this header (only
// a framer that asks for cross-origin isolation reads it on a frame).
// Cross-Origin-Opener-Policy: same-origin-allow-popups on a document, so a
// site that opens one of our pages keeps no handle to its window, while a
// popup our page opens (a checkout) keeps working. Not on the connector sign-in chain
// (/oauth/: authorize, consent, the card checkout's return), which an app may
// open as a popup and keep a handle to until the redirect back reaches it: a
// policy there would sever that handle and the app would read the sign-in as
// closed. A route that set either header itself keeps its own value.
export const CORP_VALUE = "same-site";
export const COOP_VALUE = "same-origin-allow-popups";
const OWN_SCRIPT_PATH = /^\/js\//;
const OPENER_KEPT_PATH = /^\/oauth(\/|$)/i;
function setCrossOriginHeaders(path, res, args) {
  const html = answerIsHtml(res, args);
  if ((html || OWN_SCRIPT_PATH.test(path)) && !res.getHeader("cross-origin-resource-policy")) res.setHeader("Cross-Origin-Resource-Policy", CORP_VALUE);
  if (html && !OPENER_KEPT_PATH.test(path) && !res.getHeader("cross-origin-opener-policy")) res.setHeader("Cross-Origin-Opener-Policy", COOP_VALUE);
}
// The per-answer list of stylesheet hashes, read once as the head is written.
const STYLE_SOURCES = Symbol("styleSources");
const STYLE_MARK_PROBE = "data-own-style=";
function setDocumentHeaders(res, req = res.req) {
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  // Disable browser features we never use — defense-in-depth against any future
  // XSS or third-party script accidentally probing for them.
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader("Content-Security-Policy", contentSecurityPolicy({ rum: beaconAllowedFor(req) }));
}
// The CDN's page-speed beacon is allowed only while its switch is on
// (cdnRumOn, src/cdn-rum.js), and then on every page but a bearer-link page or
// an operator page (BEARER_PAGE_PATH) or a page whose query carries a
// credential (QUERY_BEARER_PAGE_PATH): the beacon reports the page's URL, and
// those URLs are credentials, so there the policy names no outside host. On a
// page the CDN does not keep, the policy also names no beacon host for a
// visitor the beacon is not served to (cdnRumServedTo: a country in the region
// whose visitors are asked before any analytics loads, a country the CDN could
// not name, or no country at all), decided as the head is written
// (beaconStripApplies). cdnBeaconAllowed is that whole rule for one request.
export function cdnBeaconAllowed(path, country = "") {
  return cdnRumOn() && !beaconRefusedPath(path) && cdnRumServedTo(country);
}
// The page policy's base: the switch and the path. The country is applied as
// the head is written, where the cache decision is known.
const beaconPolicyFor = (path) => cdnRumOn() && !beaconRefusedPath(path);
// Whether the CDN may keep this answer: true unless its Cache-Control says
// no-store or private, or its CDN-Cache-Control (RFC 9213, read by the CDN)
// or Cloudflare-CDN-Cache-Control says no-store, private or no-cache. An
// answer with no Cache-Control counts as cacheable (a cache rule at the edge
// may keep it), so the policy is narrowed by country only where the answer
// itself keeps it out of every shared cache.
const HEAD_NAMES = ["cache-control", "cdn-cache-control", "cloudflare-cdn-cache-control"];
function headValue(res, args, name) {
  for (const a of args) {
    if (a && typeof a === "object" && !Array.isArray(a)) {
      for (const [k, v] of Object.entries(a)) if (k.toLowerCase() === name) return String(v);
    }
  }
  const v = res.getHeader(name);
  return v == null ? "" : String(v);
}
export function edgeCacheable(res, args = []) {
  const [cc, cdn, cf] = HEAD_NAMES.map((n) => headValue(res, args, n).toLowerCase());
  if (/(?:^|[\s,])(?:no-store|private)(?:[\s,=]|$)/.test(cc)) return false;
  if (/(?:^|[\s,])(?:no-store|private|no-cache)(?:[\s,=]|$)/.test(cdn) || /(?:^|[\s,])(?:no-store|private|no-cache)(?:[\s,=]|$)/.test(cf)) return false;
  return true;
}
const SVG_TYPE_RE = /^\s*image\/svg\+xml\s*(?:;|$)/i;
/** `policy` with data: added to its font-src directive (a policy with none, or one that names it, is returned as it is). */
export function withFontDataSource(policy) {
  const parts = String(policy).split(";");
  const i = parts.findIndex((p) => /^\s*font-src(\s|$)/i.test(p));
  if (i < 0 || parts[i].trim().split(/\s+/).includes("data:")) return policy;
  parts[i] = `${parts[i].replace(/\s+$/, "")} data:`;
  return parts.join(";");
}
// The page policy with the beacon's two hosts taken out, nothing else changed.
// Whether a policy names the beacon's script host as a source: a whole
// source token, never a substring of another host or path.
function namesBeacon(policy) {
  return String(policy).split(";").some((d) => d.split(" ").some((token) => token === CDN_RUM_SCRIPT_HOST));
}
export function withoutBeacon(policy) {
  return String(policy).split(";").map((d) => d.split(" ").filter((t) => t !== CDN_RUM_SCRIPT_HOST && t !== CDN_RUM_CONNECT_HOST).join(" ")).join(";");
}
// The CDN's country header on one request, bounded as the consent route reads it.
function countryOf(req) {
  const v = req?.headers?.["cf-ipcountry"];
  return typeof v === "string" ? v.slice(0, 8) : "";
}
const beaconAllowedFor = (req) => beaconPolicyFor(req?.path);
export function contentSecurityPolicy({ analytics = false, rum = true } = {}) {
  const scripts = ["'self'", ...(rum ? [CDN_RUM_SCRIPT_HOST] : []), ...(analytics ? [GA_SCRIPT_HOST] : [])].join(" ");
  // The live view is the hosted service's own: a self-hosted copy reads and frames nothing there.
  const live = isHostedService() ? [LIVE_CONNECT_HOST] : [];
  const connects = ["'self'", ...printedOrigin(), ...live, ...(rum ? [CDN_RUM_CONNECT_HOST] : []), ...(analytics ? GA_CONNECT_HOSTS : [])].join(" ");
  return (
    // script-src drops 'unsafe-inline' (2026-08-16): every page-behavior
    // script site-wide now lives in a real file under /js/:file (strict
    // filename allowlist, no path traversal - see server.js's /js/:file
    // route) or a dedicated route with its own scoped CSP (the SDK
    // playground's eval sandbox at /sdk-playground/sandbox). This is
    // defense-in-depth, not a fix for a live exploit — the site already
    // manually-escapes all third-party/user content (crawled seller names,
    // wish-board text, etc.) rather than relying on a templating engine's
    // automatic escaping, across hundreds of call sites; removing
    // 'unsafe-inline' means a future missed esc() call can no longer be
    // turned into a working <script> injection, only inert markup. The one
    // script host beyond 'self' is www.googletagmanager.com, added only to
    // an answer whose body carries the GA loader (see securityHeaders); it
    // serves the Google Analytics tag loaded by assets/js/ga-loader.js when
    // GA_MEASUREMENT_ID is set, and its collection requests ride the
    // img-src https: and the sources in GA_CONNECT_HOSTS (two report host
    // patterns and the tag's one diagnostics path), named in connect-src
    // only on that answer.
    // form-action: a form submits only to this origin, or to mailto: (the
    // /company contact form opens the visitor's email app). Card checkout is
    // a redirect, never a form post to another origin.
    // scripts/test-csp-form-action.js keeps every form in the tree inside it.
    // The CDN's page-speed beacon (on only with its site token, src/cdn-rum.js)
    // adds its script host to script-src and its collection host to
    // connect-src (CDN_RUM_*), nothing wider.
    // connect-src names the hosts the pages read (2026-12-12): this origin,
    // the live view's service, the beacon's host and, with the analytics
    // loader, its report hosts; no other host (scripts/test-csp-violations.js
    // loads every page and reads each request a page makes to another host).
    // Inline style is allowed by hash only (2026-12-12): style-src names 'self' here, and
    // the send above adds the hash of each stylesheet this server wrote into
    // the answer (src/style-hash.js), so no style attribute and no <style>
    // element that reached a page some other way is applied. Scripts set
    // el.style, which a policy never refuses.
    `default-src 'self'; img-src 'self' data: https:; style-src 'self'; font-src 'self'; script-src ${scripts}; connect-src ${connects}; frame-src ${["'self'", ...live].join(" ")}; object-src 'none'; base-uri 'self'; form-action 'self' mailto:; frame-ancestors 'self'`
  );
}

export { DOCUMENT_HEADERS_SKIP, setDocumentHeaders, headIsHtml, headIsInert, SANDBOX_CSP, ALWAYS_HEADERS };
