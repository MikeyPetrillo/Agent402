// GET /.well-known/x402list.txt: the ownership token a listing directory reads
// to confirm this domain is ours. The value is the Railway variable
// X402LIST_OWNERSHIP_TOKEN, served as one line of text/plain, no-store; unset,
// empty, longer than X402LIST_TOKEN_MAX characters or holding a line break,
// the route answers 404 (nothing to verify). The value is never logged.
// Free and unpaid, registered on the app itself beside security.txt, and,
// like security.txt, exempt from the sanctioned-regions gate
// (src/sanctioned-regions.js SANCTIONS_EXEMPT_PATHS).
export const X402LIST_PATH = "/.well-known/x402list.txt";
export const X402LIST_TOKEN_MAX = 200;

/** The token to serve, or null. Pure. */
export function x402ListTokenOf(env = process.env) {
  const raw = env?.X402LIST_OWNERSHIP_TOKEN;
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!v || v.length > X402LIST_TOKEN_MAX || /[\r\n\u0085\u2028\u2029]/.test(v)) return null;
  return v;
}

/** The route handler; `env` is read on every request. */
export function x402ListHandler(env = process.env) {
  return (_req, res) => {
    const token = x402ListTokenOf(env);
    res.set("Cache-Control", "no-store").type("text/plain");
    if (!token) return res.status(404).send("no listing token is configured on this host\n");
    return res.send(`${token}\n`);
  };
}
