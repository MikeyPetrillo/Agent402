// POST /api/onramp-session: a free, one-time Coinbase Onramp link for the
// wallet the local install (agent402-mcp pay.fetch) pays from, printed when a
// payment fails because that wallet is short. OFF unless all three are set:
//
//   CDP_ONRAMP_PROJECT_ID       the CDP project the Onramp key belongs to (the switch)
//   CDP_ONRAMP_API_KEY_ID       an Onramp-only CDP secret API key (never the settlement key)
//   CDP_ONRAMP_API_KEY_SECRET   its secret (Ed25519 base64, or an EC P-256 PEM)
//
// Off, the route is not registered (a 404 like any unknown path) and no
// surface names it, so every surface reads as before.
//
// On, it mints a session token (POST api.developer.coinbase.com/onramp/v1/token,
// a fresh CDP JWT per call) for exactly one destination address on base or
// solana, asset USDC, and answers the hosted Onramp URL that token opens. The
// token works once and expires in minutes; Coinbase sells the USDC under its
// own terms and the money never passes through Agent402. The address is
// passed to Coinbase and never kept here: not logged, not counted, not stored.
// The caller's IP is not sent. Counted per client address on its own limiter.
import { mintCdpJwt } from "./tools/cdp-kit.js";
import { readTextCapped } from "./capped-body.js";

export const ONRAMP_SESSION_PATH = "/api/onramp-session";
export const ONRAMP_ENV = Object.freeze({ project: "CDP_ONRAMP_PROJECT_ID", keyId: "CDP_ONRAMP_API_KEY_ID", keySecret: "CDP_ONRAMP_API_KEY_SECRET" });
const TOKEN_HOST = "api.developer.coinbase.com";
const TOKEN_PATH = "/onramp/v1/token";
export const TOKEN_ANSWER_MAX_BYTES = 16 * 1024;
export const ONRAMP_PAGE = "https://pay.coinbase.com/buy/select-asset";
const SHAPES = Object.freeze({
  base: /^0x[0-9a-fA-F]{40}$/,
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
});

/** The Onramp key, or null when any of the three settings is missing. */
export function onrampConfig(env = process.env) {
  const project = String(env[ONRAMP_ENV.project] || "").trim();
  const keyId = String(env[ONRAMP_ENV.keyId] || "").trim();
  const keySecret = String(env[ONRAMP_ENV.keySecret] || "").trim();
  return project && keyId && keySecret ? { project, keyId, keySecret } : null;
}

/** The hosted Onramp page for one session token. */
export function onrampUrl(token, network) {
  const u = new URL(ONRAMP_PAGE);
  u.searchParams.set("sessionToken", token);
  u.searchParams.set("defaultNetwork", network);
  u.searchParams.set("defaultAsset", "USDC");
  return u.href;
}

/** Mint one session token; returns the token string or throws (message names no address). */
export async function mintOnrampToken({ address, network, config, fetchImpl = fetch, timeoutMs = 8000 }) {
  const jwt = await mintCdpJwt({ method: "POST", path: TOKEN_PATH, host: TOKEN_HOST, apiKeyId: config.keyId, apiKeySecret: config.keySecret });
  const r = await fetchImpl(`https://${TOKEN_HOST}${TOKEN_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ addresses: [{ address, blockchains: [network] }], assets: ["USDC"] }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (r.status !== 200) throw new Error(`the onramp token request answered ${r.status}`);
  // The answer is read up to TOKEN_ANSWER_MAX_BYTES; a longer one parses as nothing.
  const j = await readTextCapped(r, TOKEN_ANSWER_MAX_BYTES).then((t) => JSON.parse(t)).catch(() => null);
  const token = typeof j?.token === "string" && /^[A-Za-z0-9._~+/=-]{8,2048}$/.test(j.token) ? j.token : null;
  if (!token) throw new Error("the onramp token answer carried no token");
  return token;
}

/**
 * The route handler. `limit(req)` is the limiter's verdict; `mint` is
 * injectable for tests.
 */
// A browser on another site can send a CORS-simple POST (text/plain, no
// preflight) that it cannot read but that would still count against the
// visitor's own per-address limit. So a call is judged BEFORE the limiter:
// only a JSON body, and no browser request from another origin (an Origin
// other than this server's, or Sec-Fetch-Site naming another site). A server,
// an agent or the local MCP client sends neither header and is served as before.
export function crossSiteOrJsonRefusal(req, ownOrigin) {
  const type = String(req.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { status: 415, error: "send the request as JSON: Content-Type: application/json" };
  const site = String(req.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  const origin = String(req.headers?.origin || "").trim();
  if ((site && site !== "same-origin" && site !== "none") || (origin && origin !== ownOrigin)) return { status: 403, error: "this route is not served to pages on other sites" };
  return null;
}

export function createOnrampSessionRoute({ config, ownOrigin = "", limit = () => ({ limited: false }), mint = mintOnrampToken, log = () => {} }) {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    const refused = crossSiteOrJsonRefusal(req, ownOrigin);
    if (refused) return res.status(refused.status).json({ error: refused.error });
    const rl = limit(req);
    if (rl?.limited) {
      res.set("Retry-After", String(Math.max(1, Number(rl.retryAfterSeconds) || 60)));
      return res.status(429).json({ error: "too many onramp links from this address; retry after the time in Retry-After" });
    }
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const network = typeof body.network === "string" ? body.network.trim().toLowerCase() : "base";
    const shape = Object.prototype.hasOwnProperty.call(SHAPES, network) ? SHAPES[network] : null;
    if (!shape) return res.status(400).json({ error: `network must be one of: ${Object.keys(SHAPES).join(", ")}` });
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (!shape.test(address)) return res.status(400).json({ error: `name one ${network} wallet address: {"address": "...", "network": "${network}"}` });
    let token;
    try { token = await mint({ address, network, config }); } catch (e) {
      // Fixed words and a status number only: no message that could carry the address.
      const status = (String(e?.message || "").match(/answered (\d{3})/) || [])[1];
      log(`[onramp-session] an onramp token could not be minted${status ? ` (HTTP ${status})` : ""}`);
      res.set("Retry-After", "60");
      return res.status(503).json({ error: "an onramp link could not be made just now; try again shortly" });
    }
    return res.json({ onrampUrl: onrampUrl(token, network), network, asset: "USDC", singleUse: true, expiresInSeconds: 300, note: "Opens Coinbase's own page to buy USDC for this address; Coinbase sells it under its own terms. Agent402 never receives or holds the money and keeps no record of the address." });
  };
}
