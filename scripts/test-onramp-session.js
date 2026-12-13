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
// The Buy USDC offer (src/onramp-offer.js), offline:
//   - a refused payment whose Base or Solana wallet is short carries
//     nextStep.buyUsdc for the SAME wallet and network: an instruction to POST
//     the route, never a minted link; nothing is minted per 402;
//   - off, another network, a Gateway deposit and a refusal that is not about
//     funds carry none (controls beside each).
// Booted (FREE_MODE, port 0), twice:
//   - off: the path is a 404, and no page, index, openapi, pricing or
//     payment.info answer names the route, the line or the guide;
//   - on (a throwaway key): the route answers 400 for a bad address, and every
//     surface carries the line once, the guide is served, and nothing grants a
//     wildcard origin.
//
//   node scripts/test-onramp-session.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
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

// --- the 402 offer (src/verify-hint.js, src/onramp-offer.js) ---------------------------
{
  const { noteVerifyFailure, verifyHintMiddleware, _testResetForTest } = await import("../src/verify-hint.js");
  const { buyUsdcOffer, buyUsdcGuide, onrampNetworkOf, BUY_USDC_LINE, BUY_USDC_GUIDE_PATH, BUY_USDC_TERMS } = await import("../src/onramp-offer.js");
  const { emptyWalletGuide } = await import("../src/next-step.js");
  const PAYER = "0xc59e74eD6386B2a12d892fFf2509A6965a0498DC";
  const REVERT = "[CDP (Base)] invalid_payload: contract call failed: unable to call contract: execution reverted";
  const SIG = "0x" + "11".repeat(65);
  const cred = (nonce, network = "eip155:8453") => ({ x402Version: 2, scheme: "exact", network, accepted: { scheme: "exact", network }, payload: { signature: SIG, authorization: { from: PAYER, to: "0x000000000000000000000000000000000000dEaD", value: "5000", validAfter: "0", validBefore: "9999999999", nonce } } });
  const toHeader = (c) => Buffer.from(JSON.stringify(c)).toString("base64");
  const mkRes = (status) => ({ statusCode: status, headersSent: false, headers: {}, out: null, setHeader(k, v) { this.headers[k] = v; }, json(b) { this.out = b; return this; } });
  const REQS = (network = "eip155:8453") => ({ scheme: "exact", network, asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", amount: "5000", payTo: "0x000000000000000000000000000000000000dEaD" });
  const withEnv = async (env, fn) => {
    const prior = Object.fromEntries(Object.values(ONRAMP_ENV).map((k) => [k, process.env[k]]));
    for (const k of Object.values(ONRAMP_ENV)) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
    try { return await fn(); } finally { for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  };
  let n = 0;
  const refused = async ({ network = "eip155:8453", reason = REVERT, balance = 0, payload } = {}) => {
    const C = payload || cred(`0x${(++n).toString(16).padStart(64, "0")}`, network);
    await noteVerifyFailure({ paymentPayload: C, network, reason, priceUsd: 0.005, requirements: REQS(network), now: () => Date.now(), balanceReader: async () => balance });
    const r = mkRes(402); verifyHintMiddleware({ origin: "https://host.test" })({ headers: { "payment-signature": toHeader(C) } }, r, () => {}); r.json({ x402Version: 2, accepts: [] });
    return r.out;
  };
  _testResetForTest();
  ok(onrampNetworkOf("eip155:8453") === "base" && onrampNetworkOf("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp") === "solana" && onrampNetworkOf("eip155:137") === null && onrampNetworkOf("constructor") === null, "the offer's networks: Base and Solana mainnet only");
  await withEnv({}, async () => {
    const out = await refused();
    ok(out.nextStep?.state === "wallet-empty" && !("buyUsdc" in out.nextStep), "off: a short Base wallet's 402 carries nextStep and no buyUsdc");
    ok(!JSON.stringify(out).includes("onramp") && !JSON.stringify(out).includes("Coinbase"), "off: the 402 names neither the route nor Coinbase");
    ok(buyUsdcOffer({ caip2: "eip155:8453", address: PAYER }) === null && buyUsdcGuide("https://host.test") === null && !("buyUsdc" in emptyWalletGuide("https://host.test")), "off: no offer, no guide block, payment.info's emptyWallet unchanged");
  });
  await withEnv(ON, async () => {
    const out = await refused();
    const b = out.nextStep?.buyUsdc;
    ok(b && b.method === "POST" && b.url === `https://host.test${ONRAMP_SESSION_PATH}` && b.body?.address === PAYER && b.body?.network === "base" && b.singleUse === true && b.expiresInSeconds === 300, `on: an empty Base wallet's 402 asks for a link for the same wallet and network (${JSON.stringify(b)?.slice(0, 160)})`);
    ok(!/pay\.coinbase\.com|sessionToken|onrampUrl"/.test(JSON.stringify(out)), "on: the 402 carries the request, never a minted link (nothing is minted per 402)");
    ok(typeof b?.note === "string" && !/\bfree\b|card|instant|one step/i.test(b.note) && /Coinbase's own page/.test(b.note) && /rails it already pays on/.test(b.note), "on: the note frames it as funding the wallet, with no free, card, instant or one-step claim");
    ok(b.note.includes(BUY_USDC_TERMS) && !/may ask/i.test(b.note), "on: the note says Coinbase asks for a Coinbase account (sign in or create one), its fees and the country caveat, never \"may ask\"");
    const below = await refused({ balance: 0.002 });
    ok(below.retry === "lower-price-route" && below.nextStep?.buyUsdc?.body?.address === PAYER, "on: a wallet under the price is offered the link beside the cheaper routes");
    const covers = await refused({ balance: 12 });
    ok(covers.retry === "fresh-authorization" && !covers.nextStep, "CONTROL on: a refusal that is not about funds carries no offer");
    // A Circle Gateway batched payment is paid from its deposit, not the wallet: no link.
    const { GATEWAY_KIND_NAME } = await import("../src/gateway-wire.js");
    const gw = cred(`0x${(++n).toString(16).padStart(64, "0")}`);
    gw.accepted = { scheme: "exact", network: "eip155:8453", extra: { name: GATEWAY_KIND_NAME } };
    const gateway = await refused({ payload: gw, reason: "insufficient_balance" });
    ok(gateway.retry === "fund-gateway-deposit" && gateway.nextStep?.state === "gateway-deposit-short" && !gateway.nextStep.buyUsdc, `on: a short Circle Gateway deposit gets its own step and no link (${gateway.nextStep?.state})`);
    const polygon = await refused({ network: "eip155:137", reason: "insufficient_funds" });
    ok(polygon.retry === "fund-wallet" && polygon.nextStep && !polygon.nextStep.buyUsdc, "on: a short wallet on a network the route does not serve gets nextStep without buyUsdc");
    // Solana: the wallet is the transfer's signing authority, read from the payment itself.
    const kit = await import("@solana/kit");
    const u32 = (x) => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, x, true); return a; };
    const u64 = (x) => { const a = new Uint8Array(8); new DataView(a.buffer).setBigUint64(0, BigInt(x), true); return a; };
    const buyer = await kit.generateKeyPairSigner(), feePayer = await kit.generateKeyPairSigner(), dest = await kit.generateKeyPairSigner(), src = await kit.generateKeyPairSigner();
    const ixs = [
      { programAddress: kit.address("ComputeBudget111111111111111111111111111111"), accounts: [], data: new Uint8Array([2, ...u32(20000)]) },
      { programAddress: kit.address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), accounts: [
        { address: src.address, role: kit.AccountRole.WRITABLE },
        { address: kit.address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), role: kit.AccountRole.READONLY },
        { address: dest.address, role: kit.AccountRole.WRITABLE },
        { address: buyer.address, role: kit.AccountRole.READONLY_SIGNER, signer: buyer },
      ], data: new Uint8Array([12, ...u64(5000), 6]) },
    ];
    const msg = kit.pipe(kit.createTransactionMessage({ version: 0 }), (m) => kit.setTransactionMessageFeePayer(feePayer.address, m), (m) => kit.setTransactionMessageLifetimeUsingBlockhash({ blockhash: kit.blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n }, m), (m) => kit.appendTransactionMessageInstructions(ixs, m));
    const tx = kit.getBase64EncodedWireTransaction(await kit.partiallySignTransactionMessageWithSigners(msg));
    const SOLNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
    const solPayload = { x402Version: 2, accepted: { scheme: "exact", network: SOLNET, extra: { feePayer: feePayer.address } }, payload: { transaction: tx } };
    const sol = await refused({ network: SOLNET, reason: "transaction_simulation_failed: Error processing Instruction 1: custom program error: 0x1 (insufficient funds)", payload: solPayload });
    ok(sol.retry === "fund-wallet" && sol.nextStep?.buyUsdc?.body?.network === "solana" && sol.nextStep.buyUsdc.body.address === buyer.address, `on: a short Solana wallet is offered the link for its signing authority, never the fee payer (${JSON.stringify(sol.nextStep?.buyUsdc?.body)})`);
    const g = buyUsdcGuide("https://host.test/");
    ok(g && g.line === BUY_USDC_LINE && g.guide === `https://host.test${BUY_USDC_GUIDE_PATH}` && emptyWalletGuide("https://host.test").buyUsdc?.url === `https://host.test${ONRAMP_SESSION_PATH}`, "on: payment.info's emptyWallet carries the general request and the guide");
    ok(buyUsdcOffer({ caip2: "eip155:8453", address: "not-an-address" }) === null && buyUsdcOffer({ caip2: SOLNET, address: PAYER }) === null, "on: an address that is not the network's shape gets no offer");
  });
}

// --- booted, off and on -----------------------------------------------------------------
const BASE_ENV = { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" };
const { BUY_USDC_LINE, BUY_USDC_GUIDE_PATH, BUY_USDC_TERMS } = await import("../src/onramp-offer.js");
// The account sentence every surface that describes the hosted buy carries (whitespace folded for HTML).
const ACCOUNT = "Coinbase asks you to sign in to a Coinbase account, or to create one";
const folded = (t) => String(t).replace(/\s+/g, " ");
// Every surface the offer is named on, and what each serves as text.
const SURFACES = ["/llms.txt", "/llms-full.txt", "/openapi.json", "/api/pricing", "/start", "/how-to-pay", "/quickstart", "/docs", "/guides", "/sitemap.xml", "/privacy", "/terms"];
const readAll = async (srv) => {
  const out = {};
  for (const p of SURFACES) out[p] = await (await fetch(`${srv.url}${p}`, { headers: { accept: "text/html,application/json,text/plain" } })).text();
  const r = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "payment.info", arguments: {} } }) });
  const t = await r.text();
  const line = t.split("\n").find((l) => l.startsWith("data:"));
  const rpc = JSON.parse(line ? line.slice(5) : t);
  out["payment.info"] = JSON.stringify(rpc?.result?.structuredContent || rpc?.result?.content?.[0]?.text || "");
  return out;
};
// The line without its period: the short index ends it with the guide path.
const LINE = BUY_USDC_LINE.replace(/\.$/, "");
const NAMES = [ONRAMP_SESSION_PATH, LINE, BUY_USDC_GUIDE_PATH, "buyUsdc", "Get a one-time link"];
{
  const env = { ...BASE_ENV };
  for (const k of Object.values(ONRAMP_ENV)) env[k] = "";
  const srv = await bootServer({ stores: "onramp-off", env });
  try {
    const r = await fetch(`${srv.url}${ONRAMP_SESSION_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: ADDR, network: "base" }) });
    ok(r.status === 404, `off: POST ${ONRAMP_SESSION_PATH} is a 404 (${r.status})`);
    const g = await fetch(`${srv.url}${BUY_USDC_GUIDE_PATH}`);
    ok(g.status === 404, `off: ${BUY_USDC_GUIDE_PATH} is a 404 (${g.status})`);
    const texts = await readAll(srv);
    for (const [p, text] of Object.entries(texts)) {
      const named = NAMES.filter((x) => text.includes(x));
      ok(text.length > 200 && named.length === 0, `off: ${p} names none of the offer's words${named.length ? ` (found ${named.join(", ")})` : ""}`);
    }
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
    const guide = await fetch(`${srv.url}${BUY_USDC_GUIDE_PATH}`, { headers: { origin: "https://other.example" } });
    const guideText = await guide.text();
    ok(guide.status === 200 && guideText.includes(BUY_USDC_LINE) && guideText.includes(`${srv.url}${ONRAMP_SESSION_PATH}`), `on: ${BUY_USDC_GUIDE_PATH} is served with the line and this origin's route (${guide.status})`);
    const texts = await readAll(srv);
    const has = (p, x) => texts[p].includes(x);
    ok(folded(guideText).includes(ACCOUNT) && !/may ask/i.test(guideText), "on: the guide says Coinbase asks for a Coinbase account, never \"may ask\"");
    for (const p of ["/llms-full.txt", "/openapi.json", "/api/pricing", "payment.info"]) ok(has(p, BUY_USDC_TERMS), `on: ${p} carries the account, fees and country sentence`);
    for (const p of ["/privacy", "/terms"]) ok(folded(texts[p]).includes(ACCOUNT), `on: ${p} says Coinbase asks for a Coinbase account`);
    for (const p of ["/llms-full.txt", "/openapi.json", "/privacy", "/terms"]) ok(!/buy(ing)? (it|the )?usdc[^.]{0,200}may ask/i.test(folded(texts[p])), `on: ${p} never says Coinbase \"may ask\" about the hosted buy`);
    ok(has("/llms.txt", `${LINE}: ${BUY_USDC_GUIDE_PATH}`), "on: /llms.txt carries the line and the guide");
    ok(has("/llms-full.txt", BUY_USDC_LINE) && has("/llms-full.txt", "nextStep.buyUsdc"), "on: /llms-full.txt carries the line and the 402 field");
    const spec = JSON.parse(texts["/openapi.json"]);
    ok(spec.paths?.[ONRAMP_SESSION_PATH]?.post?.description?.startsWith(BUY_USDC_LINE) && spec.paths[ONRAMP_SESSION_PATH].post.security?.length === 0, "on: /openapi.json describes the route, opening with the line");
    const pricing = JSON.parse(texts["/api/pricing"]);
    ok(pricing.payment?.buyUsdc?.line === BUY_USDC_LINE && pricing.payment.buyUsdc.url === `${srv.url}${ONRAMP_SESSION_PATH}`, "on: /api/pricing names payment.buyUsdc");
    for (const p of ["/start", "/how-to-pay", "/quickstart", "/docs"]) ok(has(p, `href="${BUY_USDC_GUIDE_PATH}"`) && has(p, "Get a one-time link</a> to buy it on Coinbase."), `on: ${p} carries the line, linked to the guide`);
    ok(has("/guides", BUY_USDC_GUIDE_PATH) && has("/sitemap.xml", `${BUY_USDC_GUIDE_PATH}<`), "on: the guide is listed on /guides and in the sitemap");
    ok(has("payment.info", "buyUsdc") && has("payment.info", ONRAMP_SESSION_PATH), "on: the hosted payment.info carries emptyWallet.buyUsdc");
    ok(has("/privacy", 'id="onramp-session"') && /not logged, counted or stored/.test(texts["/privacy"]) && /does not refund it/.test(texts["/terms"]), "on: /privacy and /terms say what goes to Coinbase and what is not kept");
    // Factual mention only: no logo, no partnership wording, no wildcard origin on the route.
    for (const [p, text] of Object.entries(texts)) {
      const partner = /powered by coinbase|in partnership with coinbase|coinbase partner|official coinbase|integrated with coinbase|coinbase-logo|coinbase\.svg|coinbase\.png/i.exec(text);
      ok(!partner, `on: ${p} carries no Coinbase logo or partnership wording${partner ? ` (${partner[0]})` : ""}`);
    }
    for (const p of ["/llms.txt", "/start", "/how-to-pay"]) ok(!/(buy|buying) (it|usdc)[^.]{0,40}\b(free|instantly|in one step|with a card)\b/i.test(texts[p]), `on: ${p} makes no free, instant, one-step or card claim about the buy`);
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
