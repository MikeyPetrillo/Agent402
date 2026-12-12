// Tools marked `ownOriginOnly` (today: the Onramp link tool, and every pack
// that runs it, through inheritedDefFields) mint a session on this server's
// own provider key. The provider forbids a minting endpoint that answers
// every origin, so no page on another site may call one from a browser, on
// any surface: the tool's own route, its /ref copy, a pack route, or a tool
// call over a connector. A server, an agent or the local MCP client sends no
// Origin and no Sec-Fetch-Site and is served as before.

/** True when the request is a browser call from a page on another site: a
 *  Sec-Fetch-Site other than same-origin or none, or an Origin other than
 *  `ownOrigin`. */
export function browserCrossSite(req, ownOrigin) {
  const site = String(req?.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  const origin = String(req?.headers?.origin || "").trim();
  return Boolean((site && site !== "same-origin" && site !== "none") || (origin && origin !== ownOrigin));
}

export const OWN_ORIGIN_ONLY_ERROR = "this tool is not served to pages on other sites";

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
