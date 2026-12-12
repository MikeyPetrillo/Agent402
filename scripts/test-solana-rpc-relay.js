// The narrow Solana RPC relay (src/solana-rpc-relay.js, POST /api/solana-relay):
// it answers only the two reads an x402 exact payment build on Solana makes
// (getLatestBlockhash, getAccountInfo of a listed mint), from cache, and
// refuses everything else as a JSON-RPC error without reading upstream; and
// it serves only a request that names, as the payment's payTo, one of this
// server's own Solana addresses (X-Agent402-Pay-To or ?payTo=), so the keyed
// upstream builds payments to us and nobody else. The package's fallback RPC
// is an endpoint src/rpc-terms.js records as permitted, never the chain's own
// public RPC.
//
// Offline, port 0: a stub upstream whose address holds a secret; the real
// ExactSvmScheme (v2 and v1) builds payloads against the relay; the egress
// meter's daily ceiling is exercised with a fetch spy under it, so nothing
// leaves the process.
//
//   node scripts/test-solana-rpc-relay.js
import "./lib/offline-stores.js";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { randomBytes } from "node:crypto";
import express from "express";
import { createSolanaRelay, solanaRelaySetting, solanaAcceptMints, requestPayTo, RELAY_PAY_TO_HEADER, SOLANA_RPC_RELAY_PATH, RELAY_BODY_MAX_BYTES, RELAY_BATCH_MAX, BLOCKHASH_TTL_MS, MINT_TTL_MS, FAILURE_TTL_MS } from "../src/solana-rpc-relay.js";
import { createLimiter } from "../src/rate-limit.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };

const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SECRET = "UPSTREAMSECRET" + randomBytes(6).toString("hex");

// Everything printed while the suite runs, to prove the upstream address is
// never logged.
const printed = [];
for (const k of ["log", "error", "warn", "info"]) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { printed.push(a.map(String).join(" ")); if (k === "error") orig(...a); };
}

const listen = (handler) => new Promise((resolve) => { const srv = createServer(handler); srv.listen(0, "127.0.0.1", () => resolve(srv)); });
const close = (srv) => new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(() => resolve()); });

// 1) The switch: on with the keyed RPC and our Solana payTo, off without
// either or with `off`.
const W = "OurSoLanaPayTo1111111111111111111111111111";
{
  ok(solanaRelaySetting({}).on === false, "no keyed RPC: off");
  ok(solanaRelaySetting({ ALCHEMY_API_KEY: "k" }).on === false, "no Solana payTo of ours: off (there is no payment to us to build)");
  const on = solanaRelaySetting({ ALCHEMY_API_KEY: "k", SOLANA_WALLET_ADDRESS: ` ${W} ` });
  ok(on.on === true && /solana-mainnet\.g\.alchemy\.com/.test(on.upstreamUrl), "keyed RPC and payTo present: on, reading the keyed Solana lane");
  ok(on.payTos.length === 1 && on.payTos[0] === W, "the payTo list is our Solana receiving address, trimmed, case kept");
  ok(solanaRelaySetting({ ALCHEMY_API_KEY: "k", SOLANA_WALLET_ADDRESS: W, SOLANA_RPC_RELAY: "off" }).on === false, "SOLANA_RPC_RELAY=off: off");
  ok(solanaRelaySetting({ ALCHEMY_API_KEY: "k", SOLANA_WALLET_ADDRESS: W, SOLANA_RPC_RELAY: "OFF " }).on === false, "off is read case-blind");
  ok(solanaRelaySetting({ ALCHEMY_API_KEY: "k", SOLANA_WALLET_ADDRESS: W, SOLANA_RPC_RELAY: "on" }).on === true, "control: another value leaves it on");
}

// 1b) The package's fallback RPC is a host whose terms permit it, never one
// marked non-commercial, and the package names the payTo the relay reads.
{
  const { PUBLIC_SOLANA_RPC_URL, RELAY_PAY_TO_PARAM, relayUrlForPayTo } = await import("../mcp/solana-rpc.js");
  const { PUBLICNODE_RPCS, PERMITTED_RPC_SOURCES, NON_COMMERCIAL_RPC_HOSTS } = await import("../src/rpc-terms.js");
  const host = new URL(PUBLIC_SOLANA_RPC_URL).hostname;
  ok(PUBLIC_SOLANA_RPC_URL === PUBLICNODE_RPCS.solana, `the package's fallback is the recorded public endpoint (${PUBLIC_SOLANA_RPC_URL})`);
  ok(PERMITTED_RPC_SOURCES.some((src) => src.hosts.test(host)) && !NON_COMMERCIAL_RPC_HOSTS.includes(host), "its host is in PERMITTED_RPC_SOURCES and not a non-commercial host");
  ok(RELAY_PAY_TO_PARAM === "payTo" && new URL(relayUrlForPayTo("https://x.test/api/solana-relay", W)).searchParams.get("payTo") === W, "the package names the payTo in the query parameter the relay reads");
  const pkg = readFileSync(new URL("../mcp/solana-rpc.js", import.meta.url), "utf8");
  ok(!/api\.mainnet-beta\.solana\.com/.test(pkg), "the package never names the chain's own public RPC");
}

// 2) The mint list comes from the scheme that builds our Solana accepts.
const { getDefaultAsset } = await import("@x402/svm");
const MINTS = await solanaAcceptMints(MAINNET);
{
  ok(MINTS.length === 1 && MINTS[0] === getDefaultAsset(MAINNET).asset, `the listed mint is our accepts' asset (${MINTS.join(",")})`);
  const pay = readFileSync(new URL("../src/payments.js", import.meta.url), "utf8");
  ok(/server\.register\(caip2, new ExactSvmScheme\(\)\)/.test(pay) && !/new ExactSvmScheme\(\)\.registerMoneyParser/.test(pay), "our Solana accepts are built by the plain server scheme the list reads");
  const srv = serverSource();
  const at = srv.indexOf("app.post(SOLANA_RPC_RELAY_PATH");
  const parser = srv.indexOf('express.json({ limit: "100kb" })');
  ok(at > 0 && parser > 0 && at < parser, "server.js mounts the relay before the global body parser (it reads its own small body)");
  ok(/solanaAcceptMints\(PAY_NETWORKS\.solana\)/.test(srv), "server.js lists the mints of the network our Solana accepts name");
  ok(/payTos: solanaRelaySet\.payTos/.test(srv), "server.js passes our own Solana payTo list to the relay");
  const { openapiSpec } = await import("../src/pages.js");
  ok(openapiSpec("https://example.test", {}, { solanaRelay: true }).paths[SOLANA_RPC_RELAY_PATH]?.post?.security?.length === 0, "on: /openapi.json lists the relay as free");
  ok(!openapiSpec("https://example.test", {}).paths[SOLANA_RPC_RELAY_PATH], "off: /openapi.json does not list it");
  // A retired route keeps answering 410 with its note for old catalog copies,
  // so the relay never takes a retired tool's path (the retired paid
  // solana-rpc tool keeps /api/solana-rpc).
  const { retiredEntryFor } = await import("../src/retired-tools.js");
  ok(retiredEntryFor(SOLANA_RPC_RELAY_PATH) === null && retiredEntryFor("/api/solana-rpc") !== null, `the relay's path is no retired route (${SOLANA_RPC_RELAY_PATH}); CONTROL: the retired tool's path still is`);
}

const mintData = (() => { const b = Buffer.alloc(82); b.writeBigUInt64LE(1n, 36); b.writeUInt8(6, 44); b.writeUInt8(1, 45); return b.toString("base64"); })();
const { getBase58Decoder, generateKeyPairSigner } = await import("@solana/kit");
const freshHash = () => getBase58Decoder().decode(randomBytes(32));

// The stub upstream: counts reads by method; `delayMs` holds each answer.
const up = { reads: [], delayMs: 0, status: 200 };
const upSrv = await listen((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", async () => {
    const m = JSON.parse(body);
    up.reads.push(m.method);
    if (up.delayMs) await new Promise((r) => setTimeout(r, up.delayMs));
    if (up.status !== 200) { res.writeHead(up.status); res.end(`failure at ${req.url}`); return; }
    res.writeHead(200, { "content-type": "application/json" });
    if (m.method === "getAccountInfo") return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { context: { slot: 1 }, value: { data: [mintData, "base64"], executable: false, lamports: 1, owner: TOKEN_PROGRAM, rentEpoch: 0, space: 82 } } }));
    if (m.method === "getLatestBlockhash") return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { context: { slot: 1 }, value: { blockhash: freshHash(), lastValidBlockHeight: 99 } } }));
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } }));
  });
});
const upstreamUrl = `http://127.0.0.1:${upSrv.address().port}/v2/${SECRET}`;
const upstreamHostPort = `127.0.0.1:${upSrv.address().port}`;

let clock = 1_000_000_000;
const mount = (opts) => {
  const app = express();
  const relay = createSolanaRelay({ upstreamUrl, mints: MINTS, payTos: [W], now: () => clock, ...opts });
  app.post(SOLANA_RPC_RELAY_PATH, relay.handler);
  app.use(express.json());
  return { app, relay };
};
const answers = [];
const post = async (base, body, headers = { [RELAY_PAY_TO_HEADER]: W }, query = "") => {
  const r = await fetch(`${base}${SOLANA_RPC_RELAY_PATH}${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  answers.push(text);
  let json = null; try { json = JSON.parse(text); } catch { /* left null */ }
  return { status: r.status, json, text, headers: r.headers };
};

const main = mount({});
const mainSrv = await listen(main.app);
const base = `http://127.0.0.1:${mainSrv.address().port}`;
const USDC = MINTS[0];

try {
  // 3) The real scheme builds a payload against the relay (v2 and v1), with
  // exactly the two reads it needs and nothing else.
  {
    const { ExactSvmScheme } = await import("@x402/svm/exact/client");
    const { ExactSvmSchemeV1 } = await import("@x402/svm/v1");
    const signer = await generateKeyPairSigner();
    const payTo = (await generateKeyPairSigner()).address;
    const feePayer = (await generateKeyPairSigner()).address;
    const req = { scheme: "exact", network: MAINNET, amount: "10000", asset: USDC, payTo, maxTimeoutSeconds: 60, extra: { feePayer } };
    // The relay mounted for this case serves the payTo the offer names.
    const own = mount({ payTos: [payTo] });
    const ownSrv = await listen(own.app);
    const ownUrl = `http://127.0.0.1:${ownSrv.address().port}${SOLANA_RPC_RELAY_PATH}?payTo=${payTo}`;
    up.reads = [];
    const p2 = await new ExactSvmScheme(signer, { rpcUrl: ownUrl }).createPaymentPayload(2, req);
    ok(typeof p2?.payload?.transaction === "string" && p2.payload.transaction.length > 100, "v2: the scheme built a signed payload from the relay");
    ok(up.reads.join(",") === "getAccountInfo,getLatestBlockhash", `v2: the relay read the mint and a blockhash upstream (${up.reads.join(",")})`);
    const p1 = await new ExactSvmSchemeV1(signer, { rpcUrl: ownUrl }).createPaymentPayload(1, { ...req, network: "solana", maxAmountRequired: "10000" });
    ok(typeof p1?.payload?.transaction === "string", "v1: the scheme built a signed payload from the relay");
    ok(up.reads.length === 2, `v1 inside the caches' life: no further upstream read (${up.reads.length})`);
    // A build for a payment to anyone else is refused, with no upstream read.
    const otherUrl = `http://127.0.0.1:${ownSrv.address().port}${SOLANA_RPC_RELAY_PATH}?payTo=${feePayer}`;
    let refused = null;
    try { await new ExactSvmScheme(signer, { rpcUrl: otherUrl }).createPaymentPayload(2, { ...req, payTo: feePayer }); } catch (e) { refused = e; }
    ok(refused && up.reads.length === 2 && own.relay.counts.refusedPayTo >= 1, `a build for another payTo is refused before any read (${refused?.message?.slice(0, 80)})`);
    await close(ownSrv);
  }

  // 3b) Payments to this server only: a request that names no payTo, or a
  // payTo that is not ours, is refused as a JSON-RPC error before any read;
  // the header and the query parameter are both read.
  {
    clock += MINT_TTL_MS + 1;
    up.reads = [];
    const call = { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" };
    const cases = [
      [{}, "", "no payTo named"],
      [{ [RELAY_PAY_TO_HEADER]: "SomeOtherSeLLer111111111111111111111111111" }, "", "another seller's payTo in the header"],
      [{}, "?payTo=SomeOtherSeLLer111111111111111111111111111", "another seller's payTo in the query"],
      [{ [RELAY_PAY_TO_HEADER]: W.toLowerCase() }, "", "our payTo case-folded"],
      [{}, `?payTo=${W}&payTo=${W}`, "the payTo named twice in the query"],
      [{ [RELAY_PAY_TO_HEADER]: W + "x".repeat(64) }, "", "an over-long payTo"],
      [{ [RELAY_PAY_TO_HEADER]: "Another1111111111111111111111111111111111" }, `?payTo=${W}`, "a foreign header beside our query (the header is read)"],
    ];
    const before = main.relay.counts.refusedPayTo;
    for (const [headers, query, label] of cases) {
      const r = await post(base, call, headers, query);
      ok(r.status === 200 && r.json?.error?.code === -32003 && r.json.result === undefined && /only payments to this server/.test(r.json.error.message), `${label}: refused (${r.text.slice(0, 80)})`);
      const m = await post(base, { jsonrpc: "2.0", id: 2, method: "getAccountInfo", params: [USDC, { encoding: "base64" }] }, headers, query);
      ok(m.json?.error?.code === -32003, `${label}: the mint read is refused too`);
    }
    ok(up.reads.length === 0, `no refused request reached upstream (${up.reads.length})`);
    ok(main.relay.counts.refusedPayTo - before === cases.length * 2, "each refusal is counted");
    // Controls: our payTo in the header, and in the query, is served.
    const h = await post(base, call);
    ok(h.json?.result?.value?.blockhash, "control: our payTo in the header is served");
    const q = await post(base, call, {}, `?payTo=${W}`);
    ok(q.json?.result?.value?.blockhash, "control: our payTo in the query is served");
    ok(requestPayTo({ headers: {}, url: `/api/solana-relay?payTo=${W}` }) === W && requestPayTo({ headers: { "x-agent402-pay-to": ` ${W} ` }, url: "/" }) === W, "requestPayTo reads the query and the trimmed header");
    // A relay with no payTo of its own serves nobody.
    const none = mount({ payTos: [] });
    const noneSrv = await listen(none.app);
    const n = await post(`http://127.0.0.1:${noneSrv.address().port}`, call);
    await close(noneSrv);
    ok(n.json?.error?.code === -32003, "a relay with no payTo list serves nobody");
    // Warm the main relay's mint (the next cases read it from cache).
    const warm = await post(base, { jsonrpc: "2.0", id: 3, method: "getAccountInfo", params: [USDC, { encoding: "base64" }] });
    ok(warm.json?.result?.value?.owner === TOKEN_PROGRAM, "control: our payTo's mint read is served");
  }

  // 4) Every other method is refused, and refused without an upstream read.
  {
    up.reads = [];
    const methods = ["sendTransaction", "simulateTransaction", "getBalance", "getTokenAccountsByOwner", "getProgramAccounts", "getSignaturesForAddress", "getTransaction", "requestAirdrop", "getMultipleAccounts", "getSlot", "getBlockHeight", "getHealth", "getFeeForMessage", "isBlockhashValid", "getTokenAccountBalance", "getLatestBlockhashX", "GETLATESTBLOCKHASH", "__proto__", "constructor"];
    for (const method of methods) {
      const r = await post(base, { jsonrpc: "2.0", id: 7, method, params: [USDC] });
      ok(r.status === 200 && r.json?.error?.code === -32601 && r.json.id === 7 && r.json.result === undefined, `${method} is refused (${r.text.slice(0, 80)})`);
    }
    ok(up.reads.length === 0, `no refused method reached upstream (${up.reads.length})`);
  }

  // 5) getAccountInfo of anything but a listed mint, or with an option that
  // would change the answer, is refused without an upstream read.
  {
    up.reads = [];
    const other = (await generateKeyPairSigner()).address;
    const cases = [
      [other, { encoding: "base64" }, "an unlisted address"],
      [USDC.toLowerCase(), { encoding: "base64" }, "a case-folded mint"],
      [` ${USDC}`, { encoding: "base64" }, "a padded mint"],
      [USDC, { encoding: "jsonParsed" }, "another encoding"],
      [USDC, { encoding: "base64", dataSlice: { offset: 0, length: 1 } }, "a data slice"],
      [USDC, { encoding: "base64", commitment: "nope" }, "an unknown commitment"],
      [USDC, undefined, "no options"],
      [USDC, "base64", "options that are not an object"],
    ];
    for (const [addr, opts, label] of cases) {
      const params = opts === undefined ? [addr] : [addr, opts];
      const r = await post(base, { jsonrpc: "2.0", id: "x", method: "getAccountInfo", params });
      ok(r.json?.error?.code === -32602 && r.json.result === undefined, `getAccountInfo with ${label} is refused`);
    }
    const r3 = await post(base, { jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [USDC, { encoding: "base64" }, {}] });
    ok(r3.json?.error?.code === -32602, "getAccountInfo with a third param is refused");
    ok(up.reads.length === 0, `no refused account read reached upstream (${up.reads.length})`);
    // Control: the listed mint as the scheme asks for it is answered (from cache).
    const good = await post(base, { jsonrpc: "2.0", id: "m", method: "getAccountInfo", params: [USDC, { encoding: "base64", commitment: "confirmed" }] });
    ok(good.json?.result?.value?.owner === TOKEN_PROGRAM && good.json.id === "m", "control: the listed mint is answered");
    ok(up.reads.length === 0, "control: the mint came from cache");
  }

  // 6) Batches: more than the allowed calls, or none, are refused whole; a
  // batch inside the bound answers each call on its own terms.
  {
    up.reads = [];
    const call = { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [] };
    const big = await post(base, Array.from({ length: RELAY_BATCH_MAX + 1 }, (_, i) => ({ ...call, id: i })));
    ok(!Array.isArray(big.json) && big.json?.error?.code === -32600, `a batch of ${RELAY_BATCH_MAX + 1} is refused whole`);
    const many = await post(base, Array.from({ length: 40 }, (_, i) => ({ ...call, id: i })));
    ok(many.json?.error?.code === -32600, "a batch of 40 is refused whole");
    const empty = await post(base, []);
    ok(empty.json?.error?.code === -32600, "an empty batch is refused");
    const nested = await post(base, [[call], call]);
    ok(Array.isArray(nested.json) && nested.json[0]?.error?.code === -32600, "a nested batch member is an invalid request");
    const mixed = await post(base, [{ ...call, id: "a" }, { jsonrpc: "2.0", id: "b", method: "sendTransaction", params: ["AAAA"] }]);
    ok(Array.isArray(mixed.json) && mixed.json[0]?.result?.value?.blockhash && mixed.json[1]?.error?.code === -32601, "a batch of two: the blockhash answered, the send refused");
    ok(!up.reads.includes("sendTransaction"), "the refused send never reached upstream");
  }

  // 7) Bodies: over the size bound (declared or streamed), not JSON, or not a
  // JSON-RPC call, are errors with no upstream read.
  {
    up.reads = [];
    const pad = "x".repeat(RELAY_BODY_MAX_BYTES);
    const big = await post(base, { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [pad] });
    ok(big.status === 413 && big.json?.error?.code === -32600, `a body over ${RELAY_BODY_MAX_BYTES} bytes is refused (${big.status})`);
    // A chunked body with no declared length, over the bound.
    const chunked = await new Promise((resolve) => {
      const r = new Readable({ read() {} });
      r.push(pad); r.push(pad); r.push(null);
      fetch(`${base}${SOLANA_RPC_RELAY_PATH}`, { method: "POST", headers: { "content-type": "application/json", [RELAY_PAY_TO_HEADER]: W }, body: r, duplex: "half" })
        .then(async (res) => resolve({ status: res.status, text: await res.text() }), (e) => resolve({ status: 0, text: String(e) }));
    });
    answers.push(chunked.text);
    ok(chunked.status === 413 || chunked.status === 0, `a streamed body over the bound is refused (${chunked.status})`);
    const notJson = await post(base, "{not json");
    ok(notJson.json?.error?.code === -32700, "a body that is not JSON is a parse error");
    for (const [body, label] of [[{ id: 1, method: "getLatestBlockhash" }, "no jsonrpc"], [{ jsonrpc: "1.0", id: 1, method: "getLatestBlockhash" }, "jsonrpc 1.0"], [{ jsonrpc: "2.0", id: {}, method: "getLatestBlockhash" }, "an object id"], [{ jsonrpc: "2.0", id: 1, method: 5 }, "a numeric method"], ["5", "a number"]]) {
      const r = await post(base, body);
      ok(r.json?.error?.code === -32600, `${label} is an invalid request`);
    }
    ok(up.reads.length === 0, `no refused body reached upstream (${up.reads.length})`);
  }

  // 8) The blockhash: params ignored, one shared answer for BLOCKHASH_TTL_MS,
  // then a fresh read; the mint lives MINT_TTL_MS.
  {
    clock += MINT_TTL_MS + 1;
    up.reads = [];
    const a = await post(base, { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "processed", minContextSlot: 5 }] });
    const b = await post(base, { jsonrpc: "2.0", id: 2, method: "getLatestBlockhash" });
    ok(a.json?.result?.value?.blockhash && a.json.result.value.blockhash === b.json?.result?.value?.blockhash, "two calls inside the cache's life share one answer whatever their params");
    ok(up.reads.length === 1, `one upstream read for both (${up.reads.length})`);
    clock += BLOCKHASH_TTL_MS;
    const c = await post(base, { jsonrpc: "2.0", id: 3, method: "getLatestBlockhash" });
    ok(up.reads.length === 2 && c.json.result.value.blockhash !== a.json.result.value.blockhash, "past its life the blockhash is read again");
    await post(base, { jsonrpc: "2.0", id: 4, method: "getAccountInfo", params: [USDC, { encoding: "base64" }] });
    ok(up.reads.filter((m) => m === "getAccountInfo").length === 1, "past the mint's life it is read again, once");
    clock += MINT_TTL_MS - 1;
    await post(base, { jsonrpc: "2.0", id: 5, method: "getAccountInfo", params: [USDC, { encoding: "base64" }] });
    ok(up.reads.filter((m) => m === "getAccountInfo").length === 1, "inside the mint's life it is not read again");
  }

  // 9) 1,000 concurrent getLatestBlockhash calls make exactly one upstream read.
  {
    clock += BLOCKHASH_TTL_MS + 1;
    up.reads = []; up.delayMs = 150;
    const { relay } = mount({});
    const call = (i) => new Promise((resolve) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: i, method: "getLatestBlockhash", params: [] }));
      const req = Readable.from([body]);
      req.headers = { "content-length": String(body.length), "x-agent402-pay-to": W };
      const res = { code: 200, set() { return res; }, status(c) { res.code = c; return res; }, json(o) { resolve({ code: res.code, o }); return res; } };
      relay.handler(req, res);
    });
    const out = await Promise.all(Array.from({ length: 1000 }, (_, i) => call(i)));
    up.delayMs = 0;
    const hashes = new Set(out.map((r) => r.o?.result?.value?.blockhash));
    ok(out.every((r) => r.code === 200 && r.o?.result?.value?.blockhash), "all 1,000 calls were answered");
    ok(hashes.size === 1, `all 1,000 share one blockhash (${hashes.size})`);
    ok(up.reads.length === 1, `1,000 concurrent calls made exactly one upstream read (${up.reads.length})`);
    ok(out.every((r, i) => r.o.id === i), "each answer carries its own call's id");
    answers.push(JSON.stringify(out.slice(0, 5)));
  }

  // 10) Upstream failures answer a fixed error that never names the upstream;
  // a failed read is remembered FAILURE_TTL_MS (a burst makes one read), then read again.
  {
    clock += MINT_TTL_MS + 1;
    up.reads = []; up.status = 500;
    const r = await post(base, { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" });
    ok(r.json?.error?.code === -32603, "an upstream failure is a JSON-RPC internal error");
    const m = await post(base, { jsonrpc: "2.0", id: 2, method: "getAccountInfo", params: [USDC, { encoding: "base64" }] });
    ok(m.json?.error?.code === -32603, "an upstream failure on the mint is an internal error");
    const failedReads = up.reads.length;
    const burst = [];
    for (let i = 0; i < 40; i++) burst.push(await post(base, { jsonrpc: "2.0", id: 10 + i, method: i % 2 ? "getLatestBlockhash" : "getAccountInfo", params: i % 2 ? undefined : [USDC, { encoding: "base64" }] }));
    ok(burst.every((b) => b.json?.error?.code === -32603) && up.reads.length === failedReads, `40 calls while the failure is remembered make no upstream read (${up.reads.length - failedReads})`);
    up.status = 200;
    clock += FAILURE_TTL_MS - 1;
    const early = await post(base, { jsonrpc: "2.0", id: 3, method: "getLatestBlockhash" });
    ok(early.json?.error?.code === -32603 && up.reads.length === failedReads, "inside FAILURE_TTL_MS the failure stands, with no read");
    clock += 2;
    const again = await post(base, { jsonrpc: "2.0", id: 4, method: "getLatestBlockhash" });
    ok(again.json?.result?.value?.blockhash && up.reads.length === failedReads + 1, "control: once FAILURE_TTL_MS has passed the next call reads again and is served");
    // A transport error whose text holds the address.
    const leaky = mount({ fetchImpl: async () => { throw new Error(`connect failed to ${upstreamUrl}`); } });
    const leakySrv = await listen(leaky.app);
    const lr = await post(`http://127.0.0.1:${leakySrv.address().port}`, { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" });
    await close(leakySrv);
    ok(lr.json?.error?.code === -32603 && !lr.text.includes(SECRET), "a transport error naming the address is answered without it");
  }

  // 11) Off (no upstream): 404, nothing read.
  {
    const off = mount({ upstreamUrl: null });
    const offSrv = await listen(off.app);
    up.reads = [];
    const r = await post(`http://127.0.0.1:${offSrv.address().port}`, { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" });
    await close(offSrv);
    ok(r.status === 404 && up.reads.length === 0, `off: 404 and no read (${r.status})`);
  }

  // 11b) The relay's share of the keyed ceiling: a unit per upstream read (a
  // cache hit takes none); past the share no read is made and the call gets a
  // JSON-RPC error (HTTP 200) the package falls back from. The counts say so.
  {
    const { HARD_CAP_SHARES, hardCapShareStatus } = await import("../src/upstream-hard-caps.js");
    ok(HARD_CAP_SHARES.some((sh) => sh.name === "solana-rpc-relay" && sh.of === "alchemy" && sh.env === "SOLANA_RPC_RELAY_KEYED_DAILY_MAX" && sh.fraction > 0 && sh.fraction <= 0.05), "the relay has its own small share of the keyed ceiling");
    const used0 = hardCapShareStatus()["solana-rpc-relay"].usedToday;
    process.env.SOLANA_RPC_RELAY_KEYED_DAILY_MAX = String(used0 + 1);
    try {
      clock += MINT_TTL_MS + 1;
      up.reads = []; up.status = 200;
      const sh = mount({ capName: "alchemy" });
      const shSrv = await listen(sh.app);
      const sb = `http://127.0.0.1:${shSrv.address().port}`;
      const a1 = await post(sb, { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" });
      const a2 = await post(sb, { jsonrpc: "2.0", id: 2, method: "getLatestBlockhash" });
      ok(a1.json?.result?.value?.blockhash && a2.json?.result?.value?.blockhash && up.reads.length === 1 && sh.relay.counts.cached === 1, `inside the share: one read, the second call cached (reads ${up.reads.length}, cached ${sh.relay.counts.cached})`);
      clock += BLOCKHASH_TTL_MS + 1;
      const a3 = await post(sb, { jsonrpc: "2.0", id: 3, method: "getLatestBlockhash" });
      ok(a3.status === 200 && a3.json?.error?.code === -32603 && /budget/.test(a3.json.error.message) && up.reads.length === 1, `past the share: no read, a JSON-RPC error with HTTP 200 (${a3.status}, ${a3.json?.error?.message})`);
      const st = sh.relay.status();
      ok(st.counts.served === 2 && st.counts.cached === 1 && st.counts.upstreamReads === 1 && st.counts.refusedByShare === 1 && st.counts.upstreamFailures === 0 && st.share?.refusedToday >= 1, `status counts: ${JSON.stringify(st.counts)}`);
      // Control: the same relay with the share unset (default budget) reads again.
      delete process.env.SOLANA_RPC_RELAY_KEYED_DAILY_MAX;
      clock += FAILURE_TTL_MS + 1;
      const a4 = await post(sb, { jsonrpc: "2.0", id: 4, method: "getLatestBlockhash" });
      ok(a4.json?.result?.value?.blockhash && up.reads.length === 2, "control: with room in the share the next call reads and is served");
      // A read that never left this process gives its unit back.
      const before = hardCapShareStatus()["solana-rpc-relay"].usedToday;
      const gone = mount({ capName: "alchemy", fetchImpl: async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); } });
      const goneSrv = await listen(gone.app);
      await post(`http://127.0.0.1:${goneSrv.address().port}`, { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" });
      await close(goneSrv);
      ok(hardCapShareStatus()["solana-rpc-relay"].usedToday === before, "a read that never left gives its share unit back");
      await close(shSrv);
    } finally { delete process.env.SOLANA_RPC_RELAY_KEYED_DAILY_MAX; }
    ok(BLOCKHASH_TTL_MS === 10_000, `the blockhash is cached 10 s (${BLOCKHASH_TTL_MS})`);
  }

  // 12) Per-address limit like the other free routes (the real limiter).
  {
    const limiter = createLimiter("solana-rpc-relay-test", { perMin: 5, perHour: 50 });
    const lim = mount({ limit: () => limiter.check("203.0.113.9") });
    const limSrv = await listen(lim.app);
    const lbase = `http://127.0.0.1:${limSrv.address().port}`;
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await post(lbase, { jsonrpc: "2.0", id: i, method: "getLatestBlockhash" })).status);
    const last = await post(lbase, { jsonrpc: "2.0", id: 9, method: "getLatestBlockhash" });
    await close(limSrv);
    ok(codes.slice(0, 5).every((c) => c === 200), `control: inside the limit every call is answered (${codes.join(",")})`);
    ok(codes[5] === 429 && Number(last.headers.get("retry-after")) >= 1, "past the limit: 429 with Retry-After");
  }

  // 13) The keyed upstream is counted against the provider's daily ceiling
  // by the egress meter, and refused past it before anything leaves.
  {
    const spied = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input) => { spied.push(String(input?.url || input)); return new Response("{}", { status: 200 }); };
    const { installEgressMeter } = await import("../src/egress-meter.js");
    const { hardCapStatus } = await import("../src/upstream-hard-caps.js");
    installEgressMeter();
    const keyed = solanaRelaySetting({ ALCHEMY_API_KEY: SECRET, SOLANA_WALLET_ADDRESS: W });
    const ask = () => new Promise((resolve) => {
      const capped = createSolanaRelay({ upstreamUrl: keyed.upstreamUrl, mints: MINTS, payTos: [W] });
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" }));
      const req = Readable.from([body]); req.headers = { "x-agent402-pay-to": W };
      const r = { code: 200, set() { return r; }, status(c) { r.code = c; return r; }, json(o) { resolve(o); return r; } };
      capped.handler(req, r);
    });
    // Control: under the ceiling the read goes out (to the spy) and is counted.
    process.env.HARDCAP_ALCHEMY_CALLS = "1000";
    await ask();
    ok(spied.length === 1, `control: under the ceiling the keyed read is made (${spied.length})`);
    const used = hardCapStatus().upstreams.alchemy?.usedToday;
    ok(used === 1, `control: the read is counted on the keyed provider's ceiling (${used})`);
    spied.length = 0;
    process.env.HARDCAP_ALCHEMY_CALLS = "0";
    const res = await ask();
    answers.push(JSON.stringify(res));
    ok(res?.error?.code === -32603, "past the keyed provider's daily ceiling the read is refused");
    ok(spied.length === 0, `nothing left the process past the ceiling (${spied.length})`);
    delete process.env.HARDCAP_ALCHEMY_CALLS;
    globalThis.fetch = realFetch;
  }

  // 14) The upstream address never appears in any answer or anything printed.
  {
    const all = answers.join("\n") + "\n" + printed.join("\n");
    ok(answers.length > 50, `answers were collected (${answers.length})`);
    ok(!all.includes(SECRET), "the upstream key never appears in an answer or a log line");
    ok(!all.includes(upstreamHostPort) && !all.includes("alchemy"), "the upstream host never appears in an answer or a log line");
  }
} finally {
  await close(mainSrv);
  await close(upSrv);
}

process.stdout.write(`test-solana-rpc-relay: ${pass} checks passed\n`);
process.exit(0);
