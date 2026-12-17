// Tools marked `ownOriginOnly` (today: the Onramp link tool, and every pack
// that runs it, through inheritedDefFields) mint a session on this server's
// own provider key. The provider forbids a minting endpoint that answers
// every origin, so no page on another site may call one from a browser, on
// any surface: the tool's own route, its /ref copy, a pack route, or a tool
// call over a connector. A server, an agent or the local MCP client sends no
// Origin and no Sec-Fetch-Site and is served as before.

/** The header this server's own relays of a caller-chosen URL send (the
 *  seller payability check, both legs): an answer to it goes back to a caller
 *  the route cannot see, so it is judged as a page on another site. Present
 *  at all = a relay; a caller can only add refusals by sending it. */
export const RELAY_HEADER = "X-Agent402-Relay";

/** True when the request is a browser call from a page on another site (a
 *  Sec-Fetch-Site other than same-origin or none, or an Origin other than
 *  `ownOrigin`), or one of this server's relays (RELAY_HEADER). */
export function browserCrossSite(req, ownOrigin) {
  const site = String(req?.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  const origin = String(req?.headers?.origin || "").trim();
  const relayed = req?.headers?.[RELAY_HEADER.toLowerCase()] !== undefined;
  return Boolean((site && site !== "same-origin" && site !== "none") || (origin && origin !== ownOrigin) || relayed);
}

export const OWN_ORIGIN_ONLY_ERROR = "this tool is not served to pages on other sites";

/** Why a tool cannot be run by slug from inside another answer or another
 *  front door (a batch, a plan, the router, a marketplace gate), or null.
 *  Those paths cannot judge the page that sent the request: the tool's own
 *  route (and its /ref copy, by path) and the connector (by its tool call)
 *  are where an own-origin-only tool is served. Every place that runs a
 *  catalog handler chosen by slug reads this
 *  (scripts/test-own-origin-only.js lists them). */
export function ownOriginOnlyRefusalOf(def) {
  return def && typeof def === "object" && def.ownOriginOnly === true
    ? "mints a one-time link on this server's key: call it directly"
    : null;
}

/** The lower-cased paths that serve an own-origin-only tool: each route's
 *  path and its /ref copy. */
export function ownOriginOnlyPaths(catalog) {
  const out = new Set();
  for (const [key, def] of Object.entries(catalog || {})) {
    if (def?.ownOriginOnly !== true) continue;
    const path = String(def.route || key).split(" ").pop().toLowerCase();
    if (path.startsWith("/")) out.add(path);
    if (def.slug) out.add(`/ref/${String(def.slug).toLowerCase()}`);
  }
  return out;
}

/** The request's path as those paths are spelled: lower-cased, one trailing
 *  slash dropped (the router matches both). */
export function ownOriginOnlyKey(path) {
  const p = String(path || "").toLowerCase();
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/** Why a request to an own-origin-only route is refused, or null: a browser
 *  page on another site or one of this server's relays is 403; with
 *  `requireJsonPost` (a server with no payment gate), anything but a POST is
 *  405 and a body that is not JSON is 415. */
export function ownOriginOnlyRequestRefusal(req, ownOrigin, { requireJsonPost = true } = {}) {
  if (!requireJsonPost) return browserCrossSite(req, ownOrigin) ? { status: 403, error: OWN_ORIGIN_ONLY_ERROR } : null;
  if (String(req?.method || "").toUpperCase() !== "POST") return { status: 405, error: "send a POST with a JSON body" };
  const type = String(req?.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { status: 415, error: "send the request as JSON: Content-Type: application/json" };
  if (browserCrossSite(req, ownOrigin)) return { status: 403, error: OWN_ORIGIN_ONLY_ERROR };
  return null;
}
