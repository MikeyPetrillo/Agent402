// A loopback seller for the adapter tests' mppClient checks. It serves a
// one-tool catalog (/api/pricing, /openapi.json, /health) and one paid route
// that answers an MPP-only 402 (a Tempo charge for $0.01) until a request
// carries an MPP credential, then 200. Nothing reaches a chain: the signer
// is a push signer of our own that records what it would broadcast.
import http from "node:http";

const TEMPO_USDC_E = "0x20C000000000000000000000b9537d11c60E8b50";
export const MPP_SLUG = "chat";
const PATH = "/v1/chat/completions";

const challenge = (usd) => `Payment id="t", realm="seller.example", method="tempo", intent="charge", request="${Buffer.from(JSON.stringify({ amount: String(Math.round(usd * 1e6)), currency: TEMPO_USDC_E, recipient: `0x${"1".repeat(40)}`, methodDetails: { chainId: 4217 } })).toString("base64url")}"`;

/** Start the seller on an OS-assigned loopback port. */
export async function startMppSeller({ usd = 0.01 } = {}) {
  const seen = { unpaid: 0, credentials: [] };
  const json = (res, status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/health") return json(res, 200, { ok: true });
    if (url.pathname === "/api/pricing") return json(res, 200, { endpoints: [{ slug: MPP_SLUG, method: "POST", path: PATH, computePayable: false, price: `$${usd}` }] });
    if (url.pathname === "/openapi.json") return json(res, 200, { openapi: "3.1.0", info: { title: "stub", version: "0" }, paths: {} });
    if (url.pathname === PATH) {
      req.resume();
      const auth = req.headers.authorization || "";
      if (/^Payment\s/i.test(auth)) { seen.credentials.push(auth); return json(res, 200, { ok: true, paidBy: "mpp" }); }
      seen.unpaid++;
      return json(res, 402, {}, { "www-authenticate": challenge(usd) });
    }
    return json(res, 404, { error: "not found" });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  return { baseUrl, seen, close: () => new Promise((r) => srv.close(r)) };
}

/** A push signer: every createCredential call counts as money moved. */
export function pushSigner() {
  const st = { broadcasts: [] };
  return {
    st,
    createCredential: async (res) => {
      const raw = res.headers.get("www-authenticate");
      const p = Object.fromEntries([...raw.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      st.broadcasts.push(JSON.parse(Buffer.from(p.request, "base64url").toString("utf8")).amount);
      return `Payment ${Buffer.from(JSON.stringify({ challenge: { id: p.id, realm: p.realm, method: p.method, intent: p.intent, request: p.request }, payload: { type: "hash", hash: "0x" + "ab".repeat(32) } })).toString("base64url")}`;
    },
  };
}
