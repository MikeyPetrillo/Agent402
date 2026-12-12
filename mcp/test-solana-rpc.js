// The Solana payment's RPC (./solana-rpc.js): AGENT402_SOLANA_RPC_URL names
// the RPC a Solana payment is built from (https only, never printed), else the
// public endpoint src/rpc-terms.js records as allowed, for the catalog client
// and pay.fetch alike; a build the RPC refused for rate limit (HTTP 429) or
// that failed for a transient cause (a 5xx, a dropped connection) is tried
// again, at most twice, before the paid request exists, so a payment header
// is sent at most once per call.
//
// Offline: the real ExactSvmScheme with a throwaway key, a stub Solana RPC on
// port 0 (answers 429 a set number of times, then the mint and a blockhash)
// and a stub seller on port 0 that answers 402 with a Solana exact offer and
// counts the requests that carry a payment.
//
//   node mcp/test-solana-rpc.js   (also run by mcp/test.js)
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { registerExactSvmScheme } from "@x402/svm/exact/client";
import { generateKeyPairSigner, getBase58Decoder } from "@solana/kit";
import { solanaRpcUrlOf, registerSolanaExact, isRpcRateLimited, isRpcTransient, withRpcRetry, SOLANA_RPC_VAR, RPC_RETRY_DELAYS_MS, PUBLIC_SOLANA_RPC_URL } from "./solana-rpc.js";

let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };

const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const USDC_SOLANA = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

// 1) The setting: https only; anything else is ignored with one note that
// never quotes the value.
{
  const notes = [];
  const warn = (m) => notes.push(m);
  ok(solanaRpcUrlOf({}, warn) === null && notes.length === 0, "unset: no RPC and no note");
  ok(solanaRpcUrlOf({ [SOLANA_RPC_VAR]: "  " }, warn) === null && notes.length === 0, "blank: no RPC and no note");
  const good = "https://rpc.example.test/?api-key=SECRETKEY123";
  ok(solanaRpcUrlOf({ [SOLANA_RPC_VAR]: good }, warn) === good && notes.length === 0, "an https address is used as written, with no note");
  for (const bad of ["http://rpc.example.test/?api-key=SECRETKEY123", "ftp://rpc.example.test/SECRETKEY123", "not a url SECRETKEY123", "wss://rpc.example.test/SECRETKEY123"]) {
    const before = notes.length;
    ok(solanaRpcUrlOf({ [SOLANA_RPC_VAR]: bad }, warn) === null, `"${bad.split(":")[0]}" is ignored`);
    ok(notes.length === before + 1 && notes.at(-1).includes(SOLANA_RPC_VAR), "one note names the variable");
    ok(!notes.at(-1).includes("SECRETKEY123") && !notes.at(-1).includes("rpc.example.test"), "the note never quotes the value");
  }
}

// 2) Which RPC errors are a rate limit (controls: other failures are not).
{
  const solanaError = Object.assign(new Error("HTTP error (429): Too Many Requests"), { context: { statusCode: 429 } });
  ok(isRpcRateLimited(solanaError), "the Solana kit's HTTP 429 error is a rate limit");
  ok(isRpcRateLimited(new Error("wrapped", { cause: solanaError })), "a wrapped 429 is a rate limit");
  ok(isRpcRateLimited(new Error("HTTP error (429): Too Many Requests")), "the message alone is read");
  ok(!isRpcRateLimited(Object.assign(new Error("HTTP error (500): Internal Server Error"), { context: { statusCode: 500 } })), "control: a 500 is not a rate limit");
  ok(!isRpcRateLimited(new Error("insufficient funds")), "control: another error is not a rate limit");
  ok(!isRpcRateLimited(null), "control: nothing is not a rate limit");
}

// 3) Registration: parity with registerExactSvmScheme plus a mainnet entry
// (v2 and v1) built from the named RPC, or, unset, from the public endpoint
// whose terms allow automated use (never the chain's own public RPC).
const signer = await generateKeyPairSigner();
const payTo = (await generateKeyPairSigner()).address;
const feePayer = (await generateKeyPairSigner()).address;
const keysOf = (client) => Object.fromEntries([...client.registeredClientSchemes.entries()].map(([v, m]) => [v, [...m.keys()].sort()]));
const schemeFor = (client, version, network) => {
  const byNet = client.registeredClientSchemes.get(version);
  const direct = byNet.get(network);
  if (direct) return direct.get("exact");
  for (const [pattern, m] of byNet) if (new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(network)) return m.get("exact");
  return undefined;
};
{
  const helper = new x402Client();
  registerExactSvmScheme(helper, { signer });
  const plain = new x402Client();
  const s = await registerSolanaExact(plain, signer, {});
  const withMainnet = keysOf(helper);
  withMainnet[2] = [...withMainnet[2], MAINNET].sort();
  ok(JSON.stringify(keysOf(plain)) === JSON.stringify(withMainnet), `without an RPC the registrations are the library helper's plus v2 mainnet (${JSON.stringify(keysOf(plain))})`);
  ok(schemeFor(plain, 2, MAINNET) === s.mainnet && s.mainnet.config?.rpcUrl === PUBLIC_SOLANA_RPC_URL, "without an RPC mainnet is built from the public endpoint");
  ok(schemeFor(plain, 1, "solana") === s.mainnetV1 && s.mainnetV1.config?.rpcUrl === PUBLIC_SOLANA_RPC_URL, "without an RPC v1 mainnet is built from the public endpoint");
  ok(new URL(PUBLIC_SOLANA_RPC_URL).hostname !== "api.mainnet-beta.solana.com", "the public endpoint is not the chain's own public RPC");
  {
    const { PERMITTED_RPC_SOURCES, PUBLICNODE_RPCS } = await import("../src/rpc-terms.js");
    const host = new URL(PUBLIC_SOLANA_RPC_URL).hostname;
    ok(PUBLICNODE_RPCS.solana === PUBLIC_SOLANA_RPC_URL && PERMITTED_RPC_SOURCES.some((src) => src.hosts.test(host)), "the public endpoint is recorded as allowed in src/rpc-terms.js");
  }
  {
    const { readFileSync } = await import("node:fs");
    const index = readFileSync(new URL("./index.js", import.meta.url), "utf8");
    const calls = [...index.matchAll(/registerSolanaExact\(client, await solanaSigner\(\), \{([^}]*)\}\)/g)].map((m) => m[1].trim());
    ok(calls.length === 2 && calls.every((c) => c === "rpcUrl: SOLANA_RPC_URL"), `the catalog client and pay.fetch build Solana payments the same way: the named RPC, else the public endpoint (${JSON.stringify(calls)})`);
    ok(!/relay/i.test(readFileSync(new URL("./solana-rpc.js", import.meta.url), "utf8")) && !/SOLANA_RELAY|solana-relay/.test(index), "no relay is read or named");
  }

  const rpc = new x402Client();
  const r = await registerSolanaExact(rpc, signer, { rpcUrl: "https://rpc.example.test/" });
  ok(schemeFor(rpc, 2, MAINNET) === r.mainnet && r.mainnet.config?.rpcUrl === "https://rpc.example.test/", "with an RPC the v2 mainnet scheme is the one built with it");
  ok(schemeFor(rpc, 1, "solana") === r.mainnetV1 && r.mainnetV1.config?.rpcUrl === "https://rpc.example.test/", "with an RPC the v1 mainnet scheme is the one built with it");
  ok(schemeFor(rpc, 2, DEVNET) === r.any && r.any.config === undefined, "control: devnet keeps its own default RPC");
  ok(schemeFor(rpc, 1, "solana-devnet") === r.v1["solana-devnet"] && r.v1["solana-devnet"].config === undefined, "control: v1 devnet keeps its own default RPC");
  const want = keysOf(helper);
  want[2] = [...want[2], MAINNET].sort();
  ok(JSON.stringify(keysOf(rpc)) === JSON.stringify(want), "with an RPC the only added entry is v2 mainnet (v1 mainnet is replaced in place)");
}

// 4) End to end: a stub RPC and a stub seller, through the real fetch wrapper.
const listen = (handler) => new Promise((resolve) => { const srv = createServer(handler); srv.listen(0, "127.0.0.1", () => resolve(srv)); });
const close = (srv) => new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(() => resolve()); });

const mintData = (() => {
  const b = Buffer.alloc(82);
  b.writeUInt32LE(0, 0);   // no mint authority
  b.writeBigUInt64LE(1000000000n, 36);
  b.writeUInt8(6, 44);     // decimals
  b.writeUInt8(1, 45);     // initialized
  b.writeUInt32LE(0, 46);  // no freeze authority
  return b.toString("base64");
})();
const blockhash = getBase58Decoder().decode(randomBytes(32));

// mode: { refuse: n } answers 429 to the first n requests; { status } answers that status always.
const rpcState = { mode: { refuse: 0 }, requests: 0, refused: 0 };
const rpcSrv = await listen((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    rpcState.requests++;
    const m = rpcState.mode;
    if (m.status) { res.writeHead(m.status, { "content-type": "text/plain" }); res.end("no"); return; }
    if (rpcState.refused < m.refuse) { rpcState.refused++; res.writeHead(429, { "content-type": "text/plain", "retry-after": "1" }); res.end("Too Many Requests"); return; }
    let msg; try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
    const reply = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })); };
    if (msg.method === "getAccountInfo") return reply({ context: { slot: 1 }, value: { data: [mintData, "base64"], executable: false, lamports: 1461600, owner: TOKEN_PROGRAM, rentEpoch: 0, space: 82 } });
    if (msg.method === "getLatestBlockhash") return reply({ context: { slot: 1 }, value: { blockhash, lastValidBlockHeight: 1000 } });
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }));
  });
});
const rpcUrl = `http://127.0.0.1:${rpcSrv.address().port}/?api-key=STUBSECRET`;

const sellerState = { unpaid: 0, paid: 0, dropPaid: false };
const sellerSrv = await listen((req, res) => {
  const sig = req.headers["payment-signature"] || req.headers["x-payment"];
  if (!sig) {
    sellerState.unpaid++;
    const pr = { x402Version: 2, resource: { url: `http://127.0.0.1:${sellerSrv.address().port}/tool`, description: "stub", mimeType: "application/json" }, accepts: [{ scheme: "exact", network: MAINNET, amount: "10000", asset: USDC_SOLANA, payTo, maxTimeoutSeconds: 60, extra: { feePayer } }] };
    res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(pr)).toString("base64") });
    res.end("{}");
    return;
  }
  sellerState.paid++;
  if (sellerState.dropPaid) { req.socket.destroy(); return; }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
const sellerUrl = `http://127.0.0.1:${sellerSrv.address().port}/tool`;

const run = async (mode, { dropPaid = false } = {}) => {
  rpcState.mode = mode; rpcState.requests = 0; rpcState.refused = 0;
  sellerState.unpaid = 0; sellerState.paid = 0; sellerState.dropPaid = dropPaid;
  const waits = [], retries = [];
  const client = new x402Client();
  client.setSpendControls?.(false);
  await registerSolanaExact(client, signer, { rpcUrl, retry: { sleep: async (ms) => { waits.push(ms); }, onRetry: (n) => retries.push(n) } });
  const pay = wrapFetchWithPayment(fetch, client);
  let res = null, error = null;
  try { res = await pay(sellerUrl); } catch (e) { error = e; }
  return { res, error, waits, retries, rpcRequests: rpcState.requests, unpaid: sellerState.unpaid, paid: sellerState.paid };
};

try {
  // Control: an RPC that answers at once builds and pays with no retry.
  {
    const r = await run({ refuse: 0 });
    ok(r.res?.status === 200 && !r.error, `control: a working RPC pays the call (${r.error?.message || r.res?.status})`);
    ok(r.retries.length === 0 && r.waits.length === 0, "control: no retry when the RPC answers");
    ok(r.paid === 1 && r.unpaid === 1, "control: one unpaid ask, one paid request");
    ok(r.rpcRequests === 2, `control: the build reads the mint and a blockhash from the named RPC (${r.rpcRequests} reads)`);
  }
  // Two 429s, then success: the build is tried three times and the payment is sent once.
  {
    const r = await run({ refuse: 2 });
    ok(r.res?.status === 200 && !r.error, `429 twice then success: the call is paid (${r.error?.message || r.res?.status})`);
    ok(r.retries.join(",") === "1,2", `the build was tried again twice (${r.retries.join(",")})`);
    ok(r.waits.length === 2 && r.waits[0] >= RPC_RETRY_DELAYS_MS[0] * 0.75 && r.waits[0] <= RPC_RETRY_DELAYS_MS[0] * 1.25 && r.waits[1] >= RPC_RETRY_DELAYS_MS[1] * 0.75 && r.waits[1] <= RPC_RETRY_DELAYS_MS[1] * 1.25, `the waits are the backoff with jitter (${r.waits.join(", ")} ms)`);
    ok(r.paid === 1, `a payment header was sent exactly once (${r.paid})`);
    ok(r.unpaid === 1, "the unpaid ask was made once: only the build was repeated");
    ok(r.rpcRequests === 4, `every retry was an RPC read (${r.rpcRequests} reads: two refused, then mint and blockhash)`);
  }
  // Always 429: nothing is sent, and the error says why and names the variable, never the address.
  {
    const r = await run({ refuse: Infinity });
    ok(r.res === null && r.error, "always 429: the call fails");
    ok(r.paid === 0, `always 429: no payment header was sent (${r.paid})`);
    ok(r.rpcRequests === 3, `always 429: three tries, no more (${r.rpcRequests} reads)`);
    const msg = String(r.error?.message || "");
    ok(/rate limit/.test(msg) && msg.includes(SOLANA_RPC_VAR) && /nothing was sent or charged/.test(msg), `the error names the rate limit and the variable (${msg})`);
    ok(!msg.includes("STUBSECRET") && !msg.includes("127.0.0.1"), "the error never prints the RPC address");
    ok(msg.length <= 200, `the error fits a 200-character cut (${msg.length})`);
  }
  // A transient failure (a 5xx) is tried again like a rate limit, and still
  // failing it says the RPC did not answer; nothing is sent.
  {
    const r = await run({ status: 503 });
    ok(r.error && r.retries.join(",") === "1,2" && r.rpcRequests === 3, `a 503 is tried again twice (${r.rpcRequests} reads)`);
    ok(/did not answer/.test(String(r.error?.message)) && !/rate limit/.test(String(r.error?.message)), "a 503 is reported as an RPC that did not answer, not a rate limit");
    ok(r.paid === 0, "nothing sent on a failed build");
  }
  // Control: a failure that is neither (a 400) is not retried.
  {
    const r = await run({ status: 400 });
    ok(r.error && r.retries.length === 0 && r.rpcRequests === 1, `control: a 400 is not retried (${r.rpcRequests} reads)`);
    ok(r.paid === 0, "control: nothing sent on a failed build");
  }
  ok(isRpcTransient(Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) })) && isRpcTransient(Object.assign(new Error("HTTP error (502)"), { context: { statusCode: 502 } })) && !isRpcTransient(new Error("insufficient funds")) && !isRpcTransient(Object.assign(new Error("HTTP error (404)"), { context: { statusCode: 404 } })), "a dropped connection and a 5xx are transient; a 404 and another error are not");
  // A paid request that fails after it was sent is never retried here: the
  // retry is inside the build, which had already succeeded.
  {
    const r = await run({ refuse: 1 }, { dropPaid: true });
    ok(r.error && r.paid === 1, `a paid request that fails is sent once and not again (${r.paid})`);
    ok(r.retries.length === 1 && r.rpcRequests === 3, "only the refused build read was retried");
  }
  // The retry wraps the build alone: a scheme whose build fails after its
  // reads (say, a bad signature) is not retried.
  {
    let calls = 0;
    const scheme = withRpcRetry({ scheme: "exact", createPaymentPayload: async () => { calls++; throw new Error("signer refused"); } }, { sleep: async () => {} });
    let err = null; try { await scheme.createPaymentPayload(2, {}); } catch (e) { err = e; }
    ok(err?.message === "signer refused" && calls === 1, "control: a non-RPC failure is thrown as it is, once");
    let n = 0;
    const flaky = withRpcRetry({ scheme: "exact", createPaymentPayload: async () => { if (++n < 3) throw Object.assign(new Error("HTTP error (429): Too Many Requests"), { context: { statusCode: 429 } }); return { ok: n }; } }, { sleep: async () => {} });
    ok((await flaky.createPaymentPayload()).ok === 3, "the third try's payload is returned");
    const pub = withRpcRetry({ scheme: "exact", createPaymentPayload: async () => { throw new Error("HTTP error (429): Too Many Requests"); } }, { sleep: async () => {}, customRpc: false });
    let perr = null; try { await pub.createPaymentPayload(); } catch (e) { perr = e; }
    ok(/the public Solana RPC/.test(perr?.message) && perr.message.includes(SOLANA_RPC_VAR) && perr.code === "SOLANA_RPC_RATE_LIMITED", "on the public RPC the error says so and names the variable to set");
  }
} finally {
  await close(rpcSrv);
  await close(sellerSrv);
}

console.log(`test-solana-rpc: ${pass} checks passed`);
