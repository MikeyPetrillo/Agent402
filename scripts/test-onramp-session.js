#!/usr/bin/env node
// POST /api/onramp-session (src/onramp-session.js): the free one-time Onramp
// link the local install prints when its wallet is short.
//
// Offline:
//   - off unless CDP_ONRAMP_PROJECT_ID, CDP_ONRAMP_API_KEY_ID and
//     CDP_ONRAMP_API_KEY_SECRET are all set;
//   - the token request: POST api.developer.coinbase.com/onramp/v1/token with a
//     fresh CDP JWT for exactly that method, host and path, one address on one
//     network, asset USDC, and no client address; a non-200 or a missing token
//     throws with no address in the message;
//   - the route: a bad network or address shape is a 400 before anything is
//     minted, a limited caller a 429 with Retry-After, a failed mint a 503 that
//     names no address, and a good one the hosted page URL; the address is
//     never logged or echoed.
// Booted (FREE_MODE, port 0), twice:
//   - off: the path is a 404, and /llms.txt, /openapi.json and /api/pricing read
//     byte for byte as they do on;
//   - on (a throwaway key): the route answers 400 for a bad address.
//
//   node scripts/test-onramp-session.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync, createHash } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";

const { onrampConfig, mintOnrampToken, createOnrampSessionRoute, onrampUrl, ONRAMP_ENV, ONRAMP_SESSION_PATH } = await import("../src/onramp-session.js");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// A throwaway Ed25519 key in the CDP secret form (base64 of seed + public key).
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const seed = privateKey.export({ format: "jwk" }).d;
const pub = publicKey.export({ format: "jwk" }).x;
const SECRET = Buffer.concat([Buffer.from(seed, "base64url"), Buffer.from(pub, "base64url")]).toString("base64");
const ON = { [ONRAMP_ENV.project]: "proj-test", [ONRAMP_ENV.keyId]: "key-test", [ONRAMP_ENV.keySecret]: SECRET };
const ADDR = "0x000000000000000000000000000000000000bEEF";
const SOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

// --- the switch -----------------------------------------------------------------------
ok(onrampConfig({}) === null && onrampConfig({ ...ON, [ONRAMP_ENV.project]: "" }) === null && onrampConfig({ ...ON, [ONRAMP_ENV.keySecret]: " " }) === null, "off unless all three settings are set");
ok(onrampConfig(ON)?.keyId === "key-test", "CONTROL: on with all three");
ok(onrampConfig({ CDP_API_KEY_ID: "x", CDP_API_KEY_SECRET: SECRET, [ONRAMP_ENV.project]: "p" }) === null, "the settlement key never stands in for the Onramp key");

// --- the token request ----------------------------------------------------------------
{
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return new Response(JSON.stringify({ token: "ZWJjMTIzNDU2Nzg5", channel_id: "" }), { status: 200 }); };
  const token = await mintOnrampToken({ address: ADDR, network: "base", config: onrampConfig(ON), fetchImpl });
  ok(token === "ZWJjMTIzNDU2Nzg5", "a 200 with a token answers the token");
  const [{ url, init }] = sent;
  ok(url === "https://api.developer.coinbase.com/onramp/v1/token" && init.method === "POST" && init.redirect === "error", "POST to the session token API, no redirect followed");
  const body = JSON.parse(init.body);
  ok(JSON.stringify(body) === JSON.stringify({ addresses: [{ address: ADDR, blockchains: ["base"] }], assets: ["USDC"] }), `one address on one network, asset USDC, no client address (${init.body})`);
  const jwt = String(init.headers.authorization).replace(/^Bearer /, "").split(".");
  const header = JSON.parse(Buffer.from(jwt[0], "base64url").toString());
  const claims = JSON.parse(Buffer.from(jwt[1], "base64url").toString());
  ok(header.alg === "EdDSA" && header.kid === "key-test" && claims.sub === "key-test" && claims.iss === "cdp" && claims.uris?.[0] === "POST api.developer.coinbase.com/onramp/v1/token" && claims.exp - claims.nbf === 120, "the JWT is signed by the Onramp key for exactly this method, host and path");
  const failing = async () => new Response("{}", { status: 401 });
  let err = null;
  try { await mintOnrampToken({ address: ADDR, network: "base", config: onrampConfig(ON), fetchImpl: failing }); } catch (e) { err = e; }
  ok(err && /401/.test(err.message) && !err.message.includes(ADDR), "a refused request throws, naming the status and not the address");
  err = null;
  try { await mintOnrampToken({ address: ADDR, network: "base", config: onrampConfig(ON), fetchImpl: async () => new Response(JSON.stringify({ token: "<script>" }), { status: 200 }) }); } catch (e) { err = e; }
  ok(err, "an answer whose token is not a token shape throws");
  err = null;
  const { TOKEN_ANSWER_MAX_BYTES } = await import("../src/onramp-session.js");
  try { await mintOnrampToken({ address: ADDR, network: "base", config: onrampConfig(ON), fetchImpl: async () => new Response(JSON.stringify({ token: "ZWJjMTIzNDU2Nzg5", pad: "x".repeat(TOKEN_ANSWER_MAX_BYTES) }), { status: 200 }) }); } catch (e) { err = e; }
  ok(err && TOKEN_ANSWER_MAX_BYTES <= 64 * 1024, `an answer over the byte cap (${TOKEN_ANSWER_MAX_BYTES}) is not read whole and throws`);
  ok(onrampUrl("abc", "base") === "https://pay.coinbase.com/buy/select-asset?sessionToken=abc&defaultNetwork=base&defaultAsset=USDC", "the hosted page URL carries the token, network and asset only");
}

// --- the route ------------------------------------------------------------------------
const JSON_H = { "content-type": "application/json" };
function fakeRes() {
  const r = { statusCode: 200, headers: {}, body: null };
  r.set = (k, v) => { r.headers[k.toLowerCase()] = v; return r; };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}
{
  let mints = 0;
  const logs = [];
  const route = createOnrampSessionRoute({ config: onrampConfig(ON), mint: async () => { mints++; return "tok123456789"; }, log: (m) => logs.push(m) });
  const good = fakeRes(); await route({ headers: JSON_H, body: { address: ADDR, network: "base" } }, good);
  ok(good.statusCode === 200 && good.body.onrampUrl.startsWith("https://pay.coinbase.com/buy/select-asset?sessionToken=tok123456789") && good.body.singleUse === true && good.headers["cache-control"] === "no-store", "CONTROL: a base address gets the one-time hosted page link, never cached");
  ok(!JSON.stringify(good.body).includes(ADDR), "the answer does not echo the address");
  const sol = fakeRes(); await route({ headers: JSON_H, body: { address: SOL, network: "solana" } }, sol);
  ok(sol.statusCode === 200 && /defaultNetwork=solana/.test(sol.body.onrampUrl), "a Solana address on solana is served");
  const before = mints;
  for (const [label, body] of [["a Solana address on base", { address: SOL, network: "base" }], ["an EVM address on solana", { address: ADDR, network: "solana" }], ["an unknown network", { address: ADDR, network: "tempo" }], ["no address", { network: "base" }], ["an object address", { address: { toString: 1 }, network: "base" }], ["an array body", [ADDR]]]) {
    const r = fakeRes(); await route({ headers: JSON_H, body }, r);
    ok(r.statusCode === 400, `${label}: 400`);
  }
  ok(mints === before, "no 400 minted anything");
  const limited = createOnrampSessionRoute({ config: onrampConfig(ON), limit: () => ({ limited: true, retryAfterSeconds: 30 }), mint: async () => { mints++; return "x"; } });
  const r429 = fakeRes(); await limited({ headers: JSON_H, body: { address: ADDR, network: "base" } }, r429);
  ok(r429.statusCode === 429 && r429.headers["retry-after"] === "30" && mints === before, "a limited caller: 429 with Retry-After, nothing minted");
  const down = createOnrampSessionRoute({ config: onrampConfig(ON), mint: async ({ address }) => { throw new Error(`upstream said no for ${address}`); }, log: (m) => logs.push(m) });
  const r503 = fakeRes(); await down({ headers: JSON_H, body: { address: ADDR, network: "base" } }, r503);
  ok(r503.statusCode === 503 && !JSON.stringify(r503.body).includes(ADDR), "a failed mint: 503 naming no address");
  ok(logs.length === 1 && !logs[0].includes(ADDR) && !logs[0].includes(ADDR.slice(2)), `a failed mint is logged without the address (${logs[0]})`);
}

// --- booted, off and on -----------------------------------------------------------------
const BASE_ENV = { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" };
const read = async (srv) => {
  const out = {};
  // Each boot listens on its own port, which every surface names: read as one host.
  for (const p of ["/llms.txt", "/openapi.json", "/api/pricing"]) out[p] = createHash("sha256").update((await (await fetch(`${srv.url}${p}`)).text()).split(srv.url).join("BASE").split(srv.url.replace(/^http:\/\//, "")).join("HOST")).digest("hex");
  return out;
};
let offSurfaces = null;
{
  const env = { ...BASE_ENV };
  for (const k of Object.values(ONRAMP_ENV)) env[k] = "";
  const srv = await bootServer({ stores: "onramp-off", env });
  try {
    const r = await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: ADDR, network: "base" }) });
    ok(r.status === 404, `off: POST ${ONRAMP_SESSION_PATH} is a 404 (${r.status})`);
    offSurfaces = await read(srv);
  } finally { await srv.stop(); }
}
{
  const srv = await bootServer({ stores: "onramp-on", env: { ...BASE_ENV, ...ON } });
  try {
    const r = await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: "nope", network: "base" }) });
    ok(r.status === 400, `on: a bad address is a 400 before anything is minted (${r.status})`);
    ok(r.headers.get("access-control-allow-origin") === null, `on: the token route sends no Access-Control-Allow-Origin (${r.headers.get("access-control-allow-origin")})`);
    const pre = await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, { method: "OPTIONS", headers: { origin: "https://other.example", "access-control-request-method": "POST" } });
    ok(pre.headers.get("access-control-allow-origin") === null, `on: a browser preflight from another site is not granted (${pre.status})`);
    // A CORS-simple POST from another site (text/plain, or JSON naming another
    // origin) is refused before the per-address limit counts it: after four of
    // them, this address's own JSON call is still judged on its body (400), not 429.
    const simple = { method: "POST", headers: { origin: "https://other.example", "sec-fetch-site": "cross-site", "content-type": "text/plain;charset=UTF-8" }, body: "{}" };
    const s1 = await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, simple);
    ok(s1.status === 415, `on: a text/plain POST is refused before anything is counted (${s1.status})`);
    for (let i = 0; i < 3; i++) await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, simple);
    const xo = await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, { method: "POST", headers: { origin: "https://other.example", "content-type": "application/json" }, body: JSON.stringify({ address: "nope", network: "base" }) });
    ok(xo.status === 403, `on: a JSON POST naming another origin is refused (${xo.status})`);
    const own = await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: "nope", network: "base" }) });
    ok(own.status === 400, `CONTROL: after the refused cross-site calls, this address's own call is judged, not rate-limited (${own.status})`);
    const ctl = await fetch(`${srv.url}/api/pricing`, { headers: { origin: "https://other.example" } });
    ok(ctl.headers.get("access-control-allow-origin") === "*", "CONTROL: a public read route still answers every origin");
    const on = await read(srv);
    for (const p of Object.keys(on)) ok(on[p] === offSurfaces[p], `${p} reads byte for byte the same on and off`);
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
