// The Agent402 Solana relay as the default RPC of a Solana payment build
// (./solana-rpc.js): without AGENT402_SOLANA_RPC_URL, a Solana mainnet
// payment in a listed mint is built from `<AGENT402_URL>/api/solana-relay`,
// naming the payment's payTo (?payTo=), which the relay serves only when it
// is its server's own; a relay that answers 404 or refuses a read is left for
// the public endpoint (that build only is repeated, so the payment is sent
// once); the chain's own public RPC is never read; with
// AGENT402_SOLANA_RPC_URL set the relay is never called; AGENT402_SOLANA_RELAY
// =off never uses it.
//
// Offline: the real ExactSvmScheme with a throwaway key; a stub relay, a stub
// "public RPC" and a stub seller on port 0. The public mainnet RPC's host is
// sent to the stub by a fetch wrapper installed before any Solana module
// loads, so a read of it is counted, never made; a read of the chain's own
// public RPC is counted apart and must stay zero.
//
//   node mcp/test-solana-relay.js   (also run by mcp/test.js)
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };

const listen = (handler) => new Promise((resolve) => { const srv = createServer(handler); srv.listen(0, "127.0.0.1", () => resolve(srv)); });
const close = (srv) => new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(() => resolve()); });

const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const mintData = (() => {
  const b = Buffer.alloc(82);
  b.writeBigUInt64LE(1000000000n, 36);
  b.writeUInt8(6, 44);
  b.writeUInt8(1, 45);
  return b.toString("base64");
})();

// A JSON-RPC stub: `state.mode` is "ok", a status number (answered as that
// HTTP status), or "refuse" (a JSON-RPC error). Logs each method.
const rpcStub = (state) => (req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let msg = null; try { msg = JSON.parse(body); } catch { /* counted below */ }
    state.methods.push(msg?.method || "?");
    if (typeof state.mode === "number") { res.writeHead(state.mode, { "content-type": "application/json" }); res.end("{}"); return; }
    const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: msg?.id ?? null, ...o })); };
    if (state.mode === "refuse") return reply({ error: { code: -32602, message: "refused" } });
    if (msg?.method === "getAccountInfo") return reply({ result: { context: { slot: 1 }, value: { data: [mintData, "base64"], executable: false, lamports: 1461600, owner: TOKEN_PROGRAM, rentEpoch: 0, space: 82 } } });
    if (msg?.method === "getLatestBlockhash") return reply({ result: { context: { slot: 1 }, value: { blockhash: state.blockhash, lastValidBlockHeight: 1000 } } });
    return reply({ error: { code: -32601, message: "method not found" } });
  });
};

const relay = { mode: "ok", methods: [] };
const pub = { mode: "ok", methods: [] };
const named = { mode: "ok", methods: [] };
const relaySrv = await listen(rpcStub(relay));
const pubSrv = await listen(rpcStub(pub));
const namedSrv = await listen(rpcStub(named));

// Every read of Solana's public mainnet RPC goes to the public stub (counted
// there); installed before any Solana module is imported.
const realFetch = globalThis.fetch;
let publicHostReads = 0;
let chainPublicReads = 0;
const relayPayTos = [];
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
  const host = url ? new URL(url).hostname : null;
  if (host === "api.mainnet-beta.solana.com") {
    chainPublicReads++;
    return realFetch(`http://127.0.0.1:${pubSrv.address().port}/`, init);
  }
  if (host === "solana-rpc.publicnode.com") {
    publicHostReads++;
    return realFetch(`http://127.0.0.1:${pubSrv.address().port}/`, init);
  }
  if (url && url.includes("/api/solana-relay")) relayPayTos.push(new URL(url).searchParams.get("payTo"));
  return realFetch(input, init);
};

const { x402Client } = await import("@x402/core/client");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const { generateKeyPairSigner, getBase58Decoder } = await import("@solana/kit");
const { getDefaultAsset } = await import("@x402/svm");
const { registerSolanaExact, solanaRelayUrlOf, SOLANA_RELAY_VAR, RELAY_PATH, RELAY_COOLDOWN_MS } = await import("./solana-rpc.js");

const LISTED = getDefaultAsset(MAINNET).asset;
const blockhash = getBase58Decoder().decode(randomBytes(32));
relay.blockhash = pub.blockhash = named.blockhash = blockhash;
const signer = await generateKeyPairSigner();
const payTo = (await generateKeyPairSigner()).address;
const feePayer = (await generateKeyPairSigner()).address;
const otherMint = (await generateKeyPairSigner()).address;

// 1) The relay address: the base's https origin, or http on loopback; `off`
// and other bases give none.
{
  ok(solanaRelayUrlOf({}, "https://agent402.tools") === `https://agent402.tools${RELAY_PATH}`, "default: the relay on the default host");
  ok(solanaRelayUrlOf({}, "https://agent402.tools/") === `https://agent402.tools${RELAY_PATH}`, "a trailing slash is dropped");
  ok(solanaRelayUrlOf({}, "http://127.0.0.1:3000") === `http://127.0.0.1:3000${RELAY_PATH}`, "a local http server is used");
  ok(solanaRelayUrlOf({}, "http://example.test") === null, "control: plain http off loopback is never used");
  ok(solanaRelayUrlOf({ [SOLANA_RELAY_VAR]: "off" }, "https://agent402.tools") === null, "AGENT402_SOLANA_RELAY=off: no relay");
  ok(solanaRelayUrlOf({ [SOLANA_RELAY_VAR]: " OFF " }, "https://agent402.tools") === null, "off is read case-blind");
  ok(solanaRelayUrlOf({ [SOLANA_RELAY_VAR]: "on" }, "https://agent402.tools") !== null, "control: another value keeps the relay");
}

const seller = { unpaid: 0, paid: 0, asset: LISTED };
const sellerSrv = await listen((req, res) => {
  const sig = req.headers["payment-signature"] || req.headers["x-payment"];
  if (!sig) {
    seller.unpaid++;
    const pr = { x402Version: 2, resource: { url: `http://127.0.0.1:${sellerSrv.address().port}/tool`, description: "stub", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: MAINNET, amount: "10000", asset: seller.asset, payTo, maxTimeoutSeconds: 60, extra: { feePayer } }] };
    res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(pr)).toString("base64") });
    res.end("{}");
    return;
  }
  seller.paid++;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
const sellerUrl = `http://127.0.0.1:${sellerSrv.address().port}/tool`;
const relayUrl = `http://127.0.0.1:${relaySrv.address().port}${RELAY_PATH}`;
const namedUrl = `http://127.0.0.1:${namedSrv.address().port}/?api-key=NAMEDSECRET`;

const reset = () => { relay.methods = []; pub.methods = []; named.methods = []; publicHostReads = 0; relayPayTos.length = 0; seller.unpaid = 0; seller.paid = 0; };
const payOnce = async (client) => {
  const pay = wrapFetchWithPayment(fetch, client);
  let res = null, error = null;
  try { res = await pay(sellerUrl); } catch (e) { error = e; }
  return { res, error };
};
const newClient = async (opts) => {
  const client = new x402Client();
  client.setSpendControls?.(false); // the unlisted-mint control pays a non-default token
  const events = [];
  const schemes = await registerSolanaExact(client, signer, { retry: { sleep: async () => {} }, onRelay: (e) => events.push(e), ...opts });
  return { client, events, schemes };
};

try {
  // 2) The relay answers: the payment is built with zero public-RPC reads.
  {
    reset(); relay.mode = "ok"; seller.asset = LISTED;
    const { client, events } = await newClient({ relayUrl });
    const r = await payOnce(client);
    ok(r.res?.status === 200 && !r.error, `relay: the call is paid (${r.error?.message || r.res?.status})`);
    ok(relay.methods.join(",") === "getAccountInfo,getLatestBlockhash", `relay: the build read the mint and a blockhash from the relay (${relay.methods.join(",")})`);
    ok(pub.methods.length === 0 && publicHostReads === 0, `relay: zero public-RPC reads (${pub.methods.length})`);
    ok(seller.paid === 1 && events.join(",") === "relay", "relay: one payment sent, built by the relay");
    ok(relayPayTos.length === 2 && relayPayTos.every((p) => p === payTo), `relay: every relay read names the payment's payTo (${relayPayTos.join(",")})`);
  }
  // 3) The relay answers 404 (switched off): the build falls back to the
  // public RPC, the payment is sent once, and the relay is left alone after.
  {
    reset(); relay.mode = 404; seller.asset = LISTED;
    let t = 1_000_000;
    const { client, events } = await newClient({ relayUrl });
    // The routed scheme reads time through Date.now by default; drive it here.
    const realNow = Date.now; Date.now = () => t;
    try {
      const r = await payOnce(client);
      ok(r.res?.status === 200 && !r.error, `relay 404: the call is paid from the public RPC (${r.error?.message || r.res?.status})`);
      ok(relay.methods.length === 1, `relay 404: one relay read was tried (${relay.methods.length})`);
      ok(pub.methods.join(",") === "getAccountInfo,getLatestBlockhash" && publicHostReads === 2, `relay 404: the public RPC built it (${pub.methods.join(",")})`);
      ok(seller.paid === 1, `relay 404: a payment header was sent once (${seller.paid})`);
      ok(events.join(",") === "fallback", "relay 404: counted as a fallback");
      relay.methods = []; pub.methods = []; seller.paid = 0;
      t += RELAY_COOLDOWN_MS.absent - 1;
      const r2 = await payOnce(client);
      ok(r2.res?.status === 200 && relay.methods.length === 0, `relay 404: inside the rest the relay is not asked again (${relay.methods.length})`);
      relay.mode = "ok"; relay.methods = [];
      t += 2;
      const r3 = await payOnce(client);
      ok(r3.res?.status === 200 && relay.methods.includes("getLatestBlockhash"), "relay 404: after the rest the relay is asked again");
    } finally { Date.now = realNow; }
  }
  // 4) The relay refuses a read (a JSON-RPC error): fallback, sent once.
  {
    reset(); relay.mode = "refuse"; seller.asset = LISTED;
    const { client } = await newClient({ relayUrl });
    const r = await payOnce(client);
    ok(r.res?.status === 200 && seller.paid === 1, `relay refusal: paid once from the public RPC (${r.error?.message || r.res?.status})`);
    ok(relay.methods.length === 1 && pub.methods.length === 2, `relay refusal: one relay read, then the public build (${relay.methods.length}, ${pub.methods.length})`);
  }
  // 5) Control: an asset the relay does not list never goes to the relay.
  {
    reset(); relay.mode = "ok"; seller.asset = otherMint;
    const { client } = await newClient({ relayUrl });
    const r = await payOnce(client);
    ok(r.res?.status === 200 && relay.methods.length === 0, `unlisted mint: the relay is never called (${relay.methods.length}; ${r.error?.message || r.res?.status})`);
    ok(pub.methods.length === 2, "unlisted mint: built from the public RPC");
  }
  // 6) AGENT402_SOLANA_RPC_URL set: the named RPC builds it and the relay is
  // never called, even when a relay address is passed too.
  {
    reset(); relay.mode = "ok"; seller.asset = LISTED;
    const { client } = await newClient({ rpcUrl: namedUrl, relayUrl });
    const r = await payOnce(client);
    ok(r.res?.status === 200 && seller.paid === 1, `named RPC: the call is paid (${r.error?.message || r.res?.status})`);
    ok(relay.methods.length === 0 && pub.methods.length === 0, `named RPC: the relay and the public RPC are never called (${relay.methods.length}, ${pub.methods.length})`);
    ok(named.methods.length === 2, "named RPC: the build read the named RPC");
  }
  // 7) No relay address (AGENT402_SOLANA_RELAY=off): the public RPC, as before.
  {
    reset(); relay.mode = "ok"; seller.asset = LISTED;
    const { client, schemes } = await newClient({ relayUrl: solanaRelayUrlOf({ [SOLANA_RELAY_VAR]: "off" }, "https://agent402.tools") });
    const r = await payOnce(client);
    ok(schemes.mainnet?.config?.rpcUrl === "https://solana-rpc.publicnode.com", "relay off: mainnet is the public endpoint's scheme, not a relay route");
    ok(r.res?.status === 200 && relay.methods.length === 0 && pub.methods.length === 2 && publicHostReads === 2, "relay off: built from the public endpoint");
  }
  // 8) The package passes the relay to the catalog client only: pay.fetch to
  // an outside seller never builds from it.
  {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./index.js", import.meta.url), "utf8");
    const call = /registerSolanaExact\(client, await solanaSigner\(\), \{[^}]*\}\)/g;
    const calls = [...src.matchAll(call)].map((m) => m[0]);
    const payAny = src.slice(src.indexOf("const PAY_ANY = createPayAny("), src.indexOf("function getPayFetch()"));
    const catalog = src.slice(src.indexOf("function getPayFetch()"));
    const payAnyCalls = [...payAny.matchAll(call)].map((m) => m[0]);
    const catalogCalls = [...catalog.matchAll(call)].map((m) => m[0]);
    ok(calls.length === 2 && calls.filter((c) => c.includes("relayUrl")).length === 1, `one of the two registrations passes the relay (${calls.length})`);
    ok(payAnyCalls.length === 1 && !payAnyCalls[0].includes("relayUrl"), "pay.fetch's registration passes no relay");
    ok(catalogCalls.length === 1 && catalogCalls[0].includes("relayUrl: SOLANA_RELAY_URL"), "the catalog client's registration passes the relay");
  }
  ok(chainPublicReads === 0, `the chain's own public RPC was never read (${chainPublicReads})`);
} finally {
  globalThis.fetch = realFetch;
  await close(relaySrv); await close(pubSrv); await close(namedSrv); await close(sellerSrv);
}

console.log(`test-solana-relay: ${pass} checks passed`);
