// The two host redirects this server owns: the platform's generated hostname
// and the www twin, each sent to the canonical host BASE_URL names.
//
// Both decide on the Host header the request arrived with, never on
// req.hostname: with trust proxy set, Express reads req.hostname from the
// first X-Forwarded-Host value, which a client can write. The edge in front
// overwrites that header today, but a change there would let a forged
// X-Forwarded-Host turn a cached page into a redirect (a redirect loop kept
// at the edge for the home page). The Host header is the name the request was
// actually sent to, and the one the edge routes on.

/** The host name the request was sent to, from its Host header: lower case, no port. */
export function requestHostName(req) {
  const raw = req?.headers?.host;
  if (typeof raw !== "string") return "";
  const host = raw.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end > 0 ? host.slice(0, end + 1) : "";
  }
  const colon = host.indexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
}

// 308 for anything with a body: RFC 7231 lets a client turn a 301 into a GET
// and drop the body, and the first call of every x402 flow is a bare POST with
// no credential on it. A buyer who reaches us on another hostname would
// otherwise arrive as a bodiless GET and be told a field they sent was
// missing. GET and HEAD keep 301: no body to lose, and the permanent
// canonical signal is what it is for.
const redirectStatus = (req) => (["GET", "HEAD"].includes(req.method) ? 301 : 308);

/** The platform's generated hostname (*.up.railway.app) to the canonical host. */
export function platformHostRedirect(baseUrl) {
  const base = String(baseUrl || "").replace(/\/$/, "");
  return (req, res, next) => {
    if (requestHostName(req).endsWith(".up.railway.app")) return res.redirect(redirectStatus(req), `${base}${req.originalUrl}`);
    next();
  };
}

/**
 * www.<canonical host> to the canonical host. A request carrying a payment
 * credential is never redirected: it is answered where it was sent.
 */
export function wwwHostRedirect(baseUrl, canonicalHost) {
  const base = String(baseUrl || "").replace(/\/$/, "");
  const twin = canonicalHost ? `www.${String(canonicalHost).toLowerCase()}` : "";
  return (req, res, next) => {
    if (twin && requestHostName(req) === twin && !req.headers["payment-signature"] && !req.headers["x-payment"] && !req.__paymentHeaderAsSent && !req.headers.authorization) {
      return res.redirect(redirectStatus(req), `${base}${req.originalUrl}`);
    }
    next();
  };
}
