// What a proxy in front of a site has to fix so that visitors notice nothing.
// Shared by the Node proxy (proxy.js) and the Worker (worker.js). No node:*
// imports: the Worker loads this too.
//
// The site behind the gate is reached at one address (the upstream) and
// visitors use another (the public one). A redirect or a cookie that names
// the upstream would send a visitor to an address that is not for them, so it
// is put back on the public one. Anything naming a third address is left alone.

const DEFAULT_PORTS = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443" };
const portOf = (u) => u.port || DEFAULT_PORTS[u.protocol] || "";

/** Whether `url` names the upstream: the same host name, and its port, or no
 *  port at all (a site that builds "https://its-name/" and drops the port). */
function namesUpstream(url, upstream) {
  return url.hostname.toLowerCase() === upstream.hostname.toLowerCase() && (portOf(url) === portOf(upstream) || url.port === "");
}

/**
 * A Location (or Content-Location) header with the upstream's address replaced
 * by the public one. Relative addresses and other hosts are returned as sent.
 * @param {string} value
 * @param {URL} upstream
 * @param {{ host: string, proto: string }} pub the address visitors use; an
 *   empty proto (not known) keeps the visitor's own scheme ("//host/path")
 */
export function publicLocation(value, upstream, pub) {
  const v = String(value);
  if (!pub?.host || !/^(https?:)?\/\//i.test(v)) return v;
  let u;
  try { u = new URL(v, upstream); } catch { return v; }
  if (u.host.toLowerCase() === pub.host.toLowerCase()) {
    // The site knows its public name but built the link with the scheme this
    // gate reaches it by: the visitor's own scheme is the right one.
    if (!pub.proto || namesUpstream(u, upstream) || u.protocol !== upstream.protocol) return v;
    return v.replace(/^https?:/i, `${pub.proto}:`);
  }
  if (!namesUpstream(u, upstream)) return v;
  // A site that asks for the other scheme by name means it (http to https).
  const proto = /^https?:/i.test(v) && u.protocol !== upstream.protocol ? u.protocol.slice(0, -1) : pub.proto;
  return `${proto ? `${proto}:` : ""}//${pub.host}${v.replace(/^(https?:)?\/\/[^/?#]*/i, "")}`;
}

/** A Set-Cookie header whose Domain is the upstream's own name, without that
 *  Domain: a browser drops such a cookie on the public address. */
export function publicCookie(value, upstream, pub) {
  const host = upstream.hostname.toLowerCase();
  if (!pub?.host || hostName(pub.host) === host) return String(value);
  return String(value).replace(/;\s*domain\s*=\s*\.?([^;\s]*)\s*(?=;|$)/gi, (all, d) => (d.toLowerCase() === host ? "" : all));
}

/** The name in a Host value, without its port. */
export function hostName(host) {
  try { return new URL(`http://${host}`).hostname.toLowerCase(); } catch { return ""; }
}

/** A name only this machine or this private network uses (localhost, a
 *  container name, a private address): no site is set up to answer to it. */
export function isPrivateName(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if (h.includes(":")) return h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return /^(0|10|127)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h);
  return !h.includes(".") || /\.(local|localhost|internal|lan|home\.arpa)$/.test(h);
}

/** Whether the client asked for a web page (a person's browser does). */
export const wantsHtml = (accept) => /\btext\/html\b/i.test(String(accept || ""));

const PAGE_WORDS = {
  400: ["This address cannot be read", "Check the address and try again."],
  413: ["That is too large", "The file or form you sent is larger than this site takes."],
  500: ["Something went wrong", "The site could not answer this request. Please try again in a few minutes."],
  502: ["The site is not answering", "The site is down for the moment. Please try again in a few minutes."],
  504: ["The site is taking too long", "The site did not answer in time. Please try again in a few minutes."],
};
/** The page a person sees when the site behind the gate gives none. */
export function errorPageHtml(status) {
  const [title, text] = PAGE_WORDS[status] || PAGE_WORDS[500];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:1rem/1.6 system-ui,sans-serif}main{padding:24px;max-width:32rem}h1{font-size:1.5rem;line-height:1.3;margin:0 0 .5rem}p{margin:0}</style></head>
<body><main><h1>${title}</h1><p>${text}</p></main></body></html>
`;
}
