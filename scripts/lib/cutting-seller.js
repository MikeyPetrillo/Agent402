// A paid seller on this computer that cuts its answers at the worst moments,
// for the tests of what a buyer's package says and does then. It keeps an
// answer the way the service does: under the payer (or the credits key) and the
// Idempotency-Key, or under the signed payment when no key came with it, so a
// repeat is answered from the first run and not charged. An answer bought under a
// key is not given to its payment without that key. Every run
// answers its own number, so a kept answer is told from a new one. Local only,
// and no payment is ever sent anywhere: a "settlement" is a line in `charges`.
//
//   const s = await cuttingSeller();
//   s.faults.push("mid");       // the next paid request's fault, one each
//   s.charges                   // [{ id, by }], one per payment taken
//
// Faults: "before" (the connection drops before the request is read as paid),
// "no-headers" (charged, then dropped before a byte), "headers" (charged, the
// status and headers sent, then dropped), "mid" (dropped half way through the
// body), "stall" (half the body, then nothing), "500", "slow" (answers late),
// "unconfirmed" (the payment left and its settlement is not proven: a 402 that
// asks for the same payment), "settled-first" (taken before the run, which then
// failed: a 500 that asks for the same payment),
// "running" (runs for 1.5 s; a repeat meanwhile is told 409, still running).
// `s.files = "kept"` answers every call with a file (image/png, its run number
// in its bytes) kept like any answer; `s.files = "dropped"` keeps the charge and
// not the file, so a repeat is the service's own 409 (idempotency-files.js).
import { createServer } from "node:http";
import { notKeptAnswer } from "../../src/idempotency-files.js";
import { usedPaymentError } from "../../src/used-payment.js";

export const FAULTS = Object.freeze(["before", "no-headers", "headers", "mid", "stall"]);
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NETWORK = "eip155:8453";
const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

export async function cuttingSeller({ priceBase = "10000", path = "/api/paid-tool", extraRoutes = [] } = {}) {
  const faults = [], charges = [], seen = [], kept = new Map();
  const accept = { scheme: "exact", network: NETWORK, amount: priceBase, asset: USDC_BASE, payTo: `0x${"11".repeat(20)}`, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } };
  const paths = [path, ...extraRoutes];
  let base = "", files = null;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8"), url = new URL(req.url, "http://x");
    const json = (status, o, headers = {}) => { const b = JSON.stringify(o); res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(b), ...headers }); res.end(b); };
    if (url.pathname === "/api/pricing") return json(200, { endpoints: [{ slug: "paid-tool", name: "Paid tool", method: "POST", path, price: "$0.01", computePayable: false, category: "data", description: "A paid tool.", inputSchema: { type: "object", properties: { q: { type: "number" } } }, discovery: { input: { q: 1 }, inputSchema: { properties: { q: { type: "number" } } } } }] });
    if (url.pathname === "/v1/models") return json(200, { object: "list", data: [{ id: "auto", object: "model", x402: { endpoint: path, priceUsd: 0.01, tier: "v1-chat-auto" } }] });
    if (url.pathname === "/openapi.json") return json(200, { openapi: "3.1.0", paths: { [path]: { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { q: { type: "number" } } } } } } } } } });
    if (!paths.includes(url.pathname)) return json(404, { error: "no such route" });
    const signed = req.headers["payment-signature"] || req.headers["x-payment"], bearer = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1], idem = req.headers["idempotency-key"];
    if (!signed && !bearer) {
      const required = { x402Version: 2, error: "payment required", resource: { url: `${base}${url.pathname}` }, accepts: [accept] };
      return json(402, required, { "payment-required": enc(required) });
    }
    const pay = signed ? JSON.parse(Buffer.from(signed, "base64").toString("utf8")).payload?.authorization : null;
    const payer = signed ? pay?.from : bearer;
    const id = signed ? `nonce ${pay?.nonce}` : null, own = idem ? `key ${payer} ${idem} ${body}` : null;
    const fault = faults.shift() || null;
    seen.push({ fault, idem, id, payer, streamed: /"stream":true/.test(body) });
    if (fault === "before") return req.socket.destroy();
    if (fault === "500") return json(500, { error: "it broke", charged: false });
    let was = (id && kept.get(id)) || (own && kept.get(own)) || null;
    if (was?.running) return json(409, { error: "idempotent_request_in_flight", charged: false, message: "a request with the same key is still running" }, { "retry-after": "1" });
    if (was?.keyed && was.keyed !== own) return json(409, { error: usedPaymentError("consumed"), reason: "consumed" });
    const replay = Boolean(was);
    if (!was) {
      was = { n: charges.length + 1, keyed: own };
      charges.push({ id: id || own, by: payer });
      if (id) kept.set(id, was);
      if (own) kept.set(own, was);
    }
    if (fault === "no-headers") return req.socket.destroy();
    if (fault === "unconfirmed") return json(402, { error: "settlement not confirmed yet", reason: "settlement-unconfirmed", retry: "same-payment" });
    if (fault === "settled-first") return json(500, { error: "the run failed", charged: true, refundOwed: true, retry: "same-payment" });
    if (replay && files === "dropped") return json(409, notKeptAnswer({ charged: null }, { contact: "help@example.test" }));
    if (fault === "running") { was.running = true; await new Promise((r) => setTimeout(r, 1500)); was.running = false; }
    if (fault === "slow") await new Promise((r) => setTimeout(r, 1500));
    const answer = files ? Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]), Buffer.from(`run ${was.n};`), Buffer.alloc(4000, 0xfe)]) : JSON.stringify({ run: was.n, pad: "x".repeat(4000), choices: [{ message: { role: "assistant", content: `run ${was.n}` } }] });
    res.writeHead(200, { "content-type": files ? "image/png" : "application/json", "content-length": Buffer.byteLength(answer), ...(replay ? { "x-idempotent-replay": "true" } : { "payment-response": enc({ success: true, transaction: `0x${String(was.n).padStart(64, "0")}`, network: NETWORK, payer }) }) });
    if (fault === "headers") { res.flushHeaders(); return setTimeout(() => req.socket.destroy(), 30); }
    if (fault === "mid" || fault === "stall") { res.write(answer.slice(0, 2000)); return fault === "mid" ? setTimeout(() => req.socket.destroy(), 30) : undefined; }
    res.end(answer);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  return { url: base, faults, charges, seen, kept, get files() { return files; }, set files(v) { files = v; }, reset() { faults.length = 0; charges.length = 0; seen.length = 0; kept.clear(); }, async stop() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); } };
}
