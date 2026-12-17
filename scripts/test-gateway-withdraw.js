#!/usr/bin/env node
// scripts/gateway-withdraw.js, driven offline against a stub Gateway and a
// stub RPC (nothing reaches a network; no key leaves the process):
//   - --amount without --from refuses before any read and names every domain
//     it would have spent from;
//   - the burn intent's maxBlockHeight is the source chain's current block
//     plus the documented window (or --expiry-blocks), never max uint256, in
//     the plan the dry run prints and in the intent --execute signs;
//   - an unreadable block number refuses the run (no unbounded intent);
//   - the dry run is the default and prints no key;
//   - a whole-balance withdrawal leaves room for the fee (value plus maxFee
//     within the balance), an --amount past that is refused, and the
//     --max-fee default is 1% of the default withdraw alert;
//   - no part of an RPC URL (which can carry a provider key) is printed on a
//     failed block read, a failed mint or a thrown error.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { maxUint256, parseUnits } from "viem";
import { runWithdraw, DEFAULT_EXPIRY_BLOCKS, MAX_EXPIRY_BLOCKS, DEFAULT_MAX_FEE_USD, USDC as WITHDRAW_USDC } from "./gateway-withdraw.js";
import { GATEWAY_API_BASE, DEFAULT_WITHDRAW_ALERT_USD, GATEWAY_WITHDRAW_NETWORK_NAMES, GATEWAY_DOMAINS } from "../src/gateway-nanopayments.js";
import { USDC_DOMAIN_BY_NETWORK } from "../src/evm-usdc-domain.js";

let pass = 0;
const check = async (name, fn) => {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { console.error(`FAIL - ${name}\n${e?.stack || e}`); process.exitCode = 1; }
};

const KEY = generatePrivateKey();
const SELLER = privateKeyToAccount(KEY).address;
const RPC_BASE = "https://rpc-base.example.invalid/";
const RPC_ARC = "https://rpc-arc.example.invalid/";
const HEAD = { [RPC_BASE]: 0x1234567n, [RPC_ARC]: 0x89abcn };
const env = { GATEWAY_SELLER_KEY: KEY, EVM_RPC_8453: RPC_BASE, EVM_RPC_5042: RPC_ARC };
// Every other Gateway network gets a stub RPC of its own, so a whole-balance
// run plans one transfer per domain without reaching a network.
for (const [i, net] of Object.values(GATEWAY_WITHDRAW_NETWORK_NAMES).entries()) {
  const id = net.split(":")[1];
  if (env[`EVM_RPC_${id}`]) continue;
  const rpc = `https://rpc-${id}.example.invalid/`;
  env[`EVM_RPC_${id}`] = rpc;
  HEAD[rpc] = 0x1000n + BigInt(i);
}

function stub({ rpcDown = false } = {}) {
  const calls = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, body });
    if (u === `${GATEWAY_API_BASE}/v1/balances`) return json(200, { token: "USDC", balances: body.sources.map((s) => ({ domain: s.domain, depositor: s.depositor, balance: "12.5" })) });
    if (Object.hasOwn(HEAD, u)) {
      if (rpcDown) return json(503, { error: "down" });
      return json(200, { jsonrpc: "2.0", id: 1, result: `0x${HEAD[u].toString(16)}` });
    }
    if (u === `${GATEWAY_API_BASE}/v1/transfer`) return json(500, { message: "stub: nothing is minted in a test" });
    throw new Error(`unexpected fetch ${u}`);
  };
  return { calls, fetchImpl };
}
const run = async (argv, { rpcDown = false, envOver = {} } = {}) => {
  const s = stub({ rpcDown });
  const out = [], err = [];
  const code = await runWithdraw({ argv, env: { ...env, ...envOver }, fetchImpl: s.fetchImpl, log: (m) => out.push(String(m)), error: (m) => err.push(String(m)) });
  return { code, out: out.join("\n"), err: err.join("\n"), calls: s.calls };
};

await check("--amount without --from refuses, names the domains it would spend from, and reads nothing", async () => {
  const r = await run(["--amount", "5"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /--amount needs --from/);
  assert.match(r.err, /arc \(Gateway domain 26\)/);
  assert.match(r.err, /base \(Gateway domain 6\)/);
  assert.equal(r.calls.length, 0, "no balance or RPC read before the refusal");
  // Control: the same amount with a source is planned.
  const ok = await run(["--amount", "5", "--from", "base"]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /plan: 5 USDC from the eip155:8453 domain/);
});

await check("the dry run is the default: the plan carries a bounded expiry (source block + window) and the output never prints the key", async () => {
  const r = await run([]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /dry run: pass --execute/);
  const want8453 = HEAD[RPC_BASE] + DEFAULT_EXPIRY_BLOCKS, want5042 = HEAD[RPC_ARC] + DEFAULT_EXPIRY_BLOCKS;
  assert.match(r.out, new RegExp(`eip155:8453 block ${want8453}, ${DEFAULT_EXPIRY_BLOCKS} blocks past ${HEAD[RPC_BASE]}`));
  assert.match(r.out, new RegExp(`eip155:5042 block ${want5042}, `), "each source reads its own chain");
  assert.ok(!r.out.includes(maxUint256.toString()) && !r.err.includes(maxUint256.toString()), "no max uint256 expiry");
  const lower = (r.out + r.err).toLowerCase();
  assert.ok(!lower.includes(KEY.toLowerCase()) && !lower.includes(KEY.slice(2).toLowerCase()), "the key is never printed");
  assert.ok(!r.calls.some((c) => c.url.endsWith("/v1/transfer")), "a dry run submits nothing");
  assert.ok(r.calls.some((c) => c.url === RPC_BASE && c.body?.method === "eth_blockNumber"), "the block came from the chain's RPC (src/evm-rpcs.js)");
  assert.equal(SELLER.length, 42);
});

await check("--address reads balances and plans with no key: the key is never read, --execute is refused, a bad address is refused", async () => {
  const ADDR = "0x00000000000000000000000000000000000ab0de";
  const noKey = { ...env }; delete noKey.GATEWAY_SELLER_KEY;
  const s = stub();
  const out = [], err = [];
  // The env is a proxy that fails the run if GATEWAY_SELLER_KEY is ever read.
  let keyRead = false;
  const watched = new Proxy({ ...noKey, GATEWAY_SELLER_KEY: KEY }, { get(t, k) { if (k === "GATEWAY_SELLER_KEY") keyRead = true; return t[k]; } });
  const code = await runWithdraw({ argv: ["--address", ADDR], env: watched, fetchImpl: s.fetchImpl, log: (m) => out.push(String(m)), error: (m) => err.push(String(m)) });
  assert.equal(code, 0, err.join("\n"));
  assert.equal(keyRead, false, "GATEWAY_SELLER_KEY is not read in read-only mode");
  const text = out.join("\n");
  assert.match(text, new RegExp(`seller ${ADDR}`));
  assert.match(text, /Gateway USDC available: /);
  assert.match(text, /plan: [0-9.]+ USDC from the eip155:8453 domain to 0x00000000000000000000000000000000000ab0de/);
  assert.match(text, /read only \(--address\): no key was read and nothing was signed/);
  const asked = s.calls.find((c) => c.url === `${GATEWAY_API_BASE}/v1/balances`);
  assert.ok(asked && asked.body.sources.every((x) => x.depositor.toLowerCase() === ADDR), "the balances read names the given address");
  assert.ok(!s.calls.some((c) => c.url.endsWith("/v1/transfer")), "nothing submitted");
  // With no key in the shell at all, the same read runs.
  const bare = await run(["--address", ADDR], { envOver: { GATEWAY_SELLER_KEY: "" } });
  assert.equal(bare.code, 0, bare.err);
  // --execute needs the key: refused before any read.
  const ex = await run(["--address", ADDR, "--execute"], { envOver: { GATEWAY_SELLER_KEY: "" } });
  assert.equal(ex.code, 2);
  assert.match(ex.err, /--execute needs GATEWAY_SELLER_KEY/);
  assert.equal(ex.calls.length, 0);
  const badAddr = await run(["--address", "0xnope"], { envOver: { GATEWAY_SELLER_KEY: "" } });
  assert.equal(badAddr.code, 2);
  assert.equal(badAddr.calls.length, 0);
  // Control: with no --address and no key, the run still refuses and names the read-only mode.
  const none = await run([], { envOver: { GATEWAY_SELLER_KEY: "" } });
  assert.equal(none.code, 2);
  assert.match(none.err, /--address <0x address> to read balances with no key/);
});

await check("--execute signs an intent whose maxBlockHeight is the source block plus --expiry-blocks (stub Gateway refuses; nothing minted)", async () => {
  const r = await run(["--from", "base", "--execute", "--expiry-blocks", "500"]);
  assert.equal(r.code, 1, "the stub refuses the transfer");
  const sent = r.calls.find((c) => c.url === `${GATEWAY_API_BASE}/v1/transfer`);
  assert.ok(sent, "the signed intent was submitted to the stub");
  const intent = sent.body[0].burnIntent;
  assert.equal(BigInt(intent.maxBlockHeight), HEAD[RPC_BASE] + 500n);
  assert.match(sent.body[0].signature, /^0x[0-9a-f]{130}$/);
  assert.ok(!JSON.stringify(sent.body).toLowerCase().includes(KEY.slice(2).toLowerCase()), "the key is not in the request");
});

await check("an unreadable block refuses the run; an out-of-range window refuses before any read", async () => {
  const r = await run(["--from", "base", "--execute"], { rpcDown: true });
  assert.equal(r.code, 1);
  assert.match(r.err, /never signed without an expiry/);
  assert.ok(!r.calls.some((c) => c.url.endsWith("/v1/transfer")), "nothing signed or submitted");
  for (const bad of ["0", "99", String(MAX_EXPIRY_BLOCKS + 1n), "abc", "-5"]) {
    const x = await run(["--from", "base", "--expiry-blocks", bad]);
    assert.equal(x.code, 2, bad);
    assert.equal(x.calls.length, 0, bad);
  }
});

await check("a whole-balance withdrawal leaves room for Gateway's fee: value = available - max fee, value + maxFee never above the balance; an --amount past that is refused; the default max fee is 1% of the default alert", async () => {
  assert.equal(DEFAULT_MAX_FEE_USD, DEFAULT_WITHDRAW_ALERT_USD / 100, "the stated rule");
  const r = await run(["--from", "base", "--execute"]);
  assert.equal(r.code, 1, "the stub refuses the transfer");
  const intent = r.calls.find((c) => c.url === `${GATEWAY_API_BASE}/v1/transfer`).body[0].burnIntent;
  const balance = parseUnits("12.5", 6);
  assert.equal(BigInt(intent.maxFee), parseUnits(String(DEFAULT_MAX_FEE_USD), 6), "the default ceiling");
  assert.equal(BigInt(intent.spec.value), balance - BigInt(intent.maxFee), "the whole balance less the fee ceiling");
  assert.ok(BigInt(intent.spec.value) + BigInt(intent.maxFee) <= balance, "value plus fee fits the balance");
  const custom = await run(["--from", "base", "--max-fee", "1"]);
  assert.equal(custom.code, 0, custom.err);
  assert.match(custom.out, /plan: 11\.5 USDC from the eip155:8453 domain/);
  const over = await run(["--from", "base", "--amount", "12.4"]);
  assert.equal(over.code, 2);
  assert.match(over.err, /leaves no room for the fee: at most 12\.25/);
  assert.ok(!over.calls.some((c) => c.url.endsWith("/v1/transfer") || c.url === RPC_BASE), "refused before any block read or signature");
  const fits = await run(["--from", "base", "--amount", "12.25"]);
  assert.equal(fits.code, 0, fits.err);
  const tiny = await run(["--from", "base", "--max-fee", "12.5"]);
  assert.equal(tiny.code, 0);
  assert.match(tiny.out, /does not cover --max-fee/);
  assert.match(tiny.out, /nothing to withdraw/);
});

await check("--recipient is limited to our own wallets unless --allow-external-recipient is given, and the dry run says which", async () => {
  const OUTSIDE = privateKeyToAccount(generatePrivateKey()).address;
  const OURS = privateKeyToAccount(generatePrivateKey()).address;
  const own = await run(["--from", "base"]);
  assert.equal(own.code, 0, own.err);
  assert.match(own.out, new RegExp(`recipient ${SELLER}: the seller address itself`));

  const outside = await run(["--from", "base", "--recipient", OUTSIDE, "--execute"]);
  assert.equal(outside.code, 2, "an outside address is refused");
  assert.match(outside.err, /not one of our own wallets.*--allow-external-recipient/);
  assert.ok(!outside.calls.length, "refused before any read, block or signature");

  const ours = await run(["--from", "base", "--recipient", OURS.toLowerCase()], { envOver: { WALLET_ADDRESS: OURS } });
  assert.equal(ours.code, 0, ours.err);
  assert.match(ours.out, /: one of our own wallets/);
  assert.match(ours.out, new RegExp(`to ${OURS.toLowerCase()} on eip155:8453`));
  const listed = [...(await import("../src/revenue-live.js")).OUR_EVM_WALLETS][0];
  const fromList = await run(["--from", "base", "--recipient", listed]);
  assert.equal(fromList.code, 0, fromList.err);
  assert.match(fromList.out, /: one of our own wallets/, "an address on the internal wallet list is ours");

  const allowed = await run(["--from", "base", "--recipient", OUTSIDE, "--allow-external-recipient"]);
  assert.equal(allowed.code, 0, allowed.err);
  assert.match(allowed.out, /: an EXTERNAL address, allowed by --allow-external-recipient/);
  const intent = await run(["--from", "base", "--recipient", OUTSIDE, "--allow-external-recipient", "--execute"]);
  assert.equal(intent.calls.find((c) => c.url === `${GATEWAY_API_BASE}/v1/transfer`).body[0].burnIntent.spec.destinationRecipient.slice(-40), OUTSIDE.slice(2).toLowerCase(), "the flag carries the outside address into the intent");

  const { setOwnWalletImportForTest } = await import("../src/own-wallets.js");
  setOwnWalletImportForTest(async () => { throw new Error("list unavailable"); });
  try {
    const blind = await run(["--from", "base", "--recipient", OUTSIDE]);
    assert.equal(blind.code, 2, "an unreadable own-wallet list never clears an address");
    assert.match(blind.err, /could not be checked against our own wallets/);
    const self = await run(["--from", "base"]);
    assert.equal(self.code, 0, "the seller address itself needs no list");
  } finally { setOwnWalletImportForTest(null); }
});

await check("an RPC URL, which can carry a provider key, is never printed: not on a failed block read, not on a failed mint, not on a thrown error", async () => {
  const SECRET = "Zk9pRqT7vW2xY5aB";
  const KEYED = `https://ops:${SECRET}pw@${SECRET.toLowerCase()}.rpc-keyed.example.invalid/v2/${SECRET}?apikey=${SECRET}q`;
  const keyedEnv = { EVM_RPC_8453: KEYED, EVM_RPC_5042: KEYED };
  const leaks = (text) => text.includes(SECRET) || text.toLowerCase().includes(SECRET.toLowerCase()) || text.includes("rpc-keyed.example.invalid");
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const drive = async (argv, rpc, { attest = false } = {}) => {
    const out = [], err = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      const body = init.body ? JSON.parse(init.body) : null;
      if (u === `${GATEWAY_API_BASE}/v1/balances`) return json(200, { token: "USDC", balances: body.sources.map((s) => ({ domain: s.domain, depositor: s.depositor, balance: "12.5" })) });
      if (u === `${GATEWAY_API_BASE}/v1/transfer`) return attest ? json(200, { transferId: "t1", attestation: "0x01", signature: "0x02", fees: { total: "0", token: "USDC" } }) : json(500, {});
      if (u === KEYED) return rpc(u, body);
      throw new Error(`unexpected fetch ${u}`);
    };
    // The mint's own client must use the same stub: nothing reaches a network.
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    let code, thrown = null;
    try {
      code = await runWithdraw({ argv, env: { ...env, ...keyedEnv }, fetchImpl, log: (m) => out.push(String(m)), error: (m) => err.push(String(m)) });
    } catch (e) { thrown = e; } finally { globalThis.fetch = realFetch; }
    return { code, thrown, text: `${out.join("\n")}\n${err.join("\n")}`, err: err.join("\n") };
  };
  // A fetch that fails naming the URL it was given (as a parse failure or a
  // socket error message does).
  const named = await drive(["--from", "base", "--execute"], (u) => { throw new TypeError(`fetch failed: request to ${u} failed, reason: getaddrinfo ENOTFOUND ${new URL(u).hostname}`); });
  assert.equal(named.thrown, null, "the run answers with a code, never a thrown error");
  assert.equal(named.code, 1);
  assert.match(named.err, /never signed without an expiry/);
  assert.ok(!leaks(named.text), "the failed block read prints no part of the RPC URL");
  // The block read works, Gateway attests, and the mint's RPC refuses: the
  // client error that names its URL is printed without it.
  let blockReads = 0;
  const mint = await drive(["--from", "base", "--execute"], (u, body) => {
    if (body?.method === "eth_blockNumber" && blockReads++ === 0) return json(200, { jsonrpc: "2.0", id: body.id, result: "0x1234567" });
    return json(500, { error: `upstream ${u} refused` });
  }, { attest: true });
  assert.equal(mint.thrown, null, "the mint failure answers with a code, never a thrown error carrying the URL");
  assert.equal(mint.code, 1);
  assert.ok(mint.err.length > 0, "the mint failure is reported");
  assert.ok(!leaks(mint.text), `the failed mint prints no part of the RPC URL (${mint.err.slice(0, 300)})`);
});

await check("the redaction keeps a message readable and leaves text with no URL as it was", async () => {
  const { redactRpcText } = await import("./gateway-withdraw.js");
  const keyed = "https://rpc.example.invalid/v2/abcdef123456";
  const out = redactRpcText(`HTTP request failed. URL: ${keyed} Status: 500`, { EVM_RPC_8453: keyed });
  assert.ok(!out.includes("abcdef123456") && !out.includes("rpc.example.invalid") && /HTTP request failed\. URL: \S+ Status: 500/.test(out), out);
  assert.equal(redactRpcText("eip155:8453 RPC answered HTTP 503", {}), "eip155:8453 RPC answered HTTP 503");
});

// The say/warn wrapper in runWithdraw is what redacts every line the run
// prints: a value Gateway answers (printed by log) and an error the run
// catches (printed by error) that carry the RPC URL are both withheld, so a
// run whose wrapper is removed fails here.
const keyedRun = async (rpcUrl, { transferId = "t1", transferThrows = null } = {}) => {
  const out = [], err = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    if (u === `${GATEWAY_API_BASE}/v1/balances`) return json(200, { token: "USDC", balances: body.sources.map((s) => ({ domain: s.domain, depositor: s.depositor, balance: "12.5" })) });
    if (u === `${GATEWAY_API_BASE}/v1/transfer`) {
      if (transferThrows) throw new Error(transferThrows);
      return json(200, { transferId, attestation: "0x01", signature: "0x02", fees: { total: "0", token: "USDC" } });
    }
    if (u === rpcUrl && body?.method === "eth_blockNumber") return json(200, { jsonrpc: "2.0", id: body.id, result: "0x1234567" });
    if (u === rpcUrl) return json(500, { error: "refused" });
    throw new Error(`unexpected fetch ${u}`);
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  let code, thrown = null;
  try {
    code = await runWithdraw({ argv: ["--from", "base", "--execute"], env: { ...env, EVM_RPC_8453: rpcUrl, EVM_RPC_5042: rpcUrl }, fetchImpl, log: (m) => out.push(String(m)), error: (m) => err.push(String(m)) });
  } catch (e) { thrown = e; } finally { globalThis.fetch = realFetch; }
  return { code, thrown, out: out.join("\n"), err: err.join("\n") };
};

await check("every printed line passes the redaction wrapper: a logged Gateway value and a caught error carrying the RPC URL are withheld", async () => {
  const SECRET = "Pq8sLm3nVx6cWe1R";
  const KEYED = `https://rpc.wrapper-keyed.example.invalid/v2/${SECRET}`;
  const logged = await keyedRun(KEYED, { transferId: `t-${KEYED}` });
  assert.equal(logged.thrown, null);
  assert.match(logged.out, /attestation for eip155:8453: transferId t-/, "the logged line is still printed");
  assert.ok(!logged.out.includes(SECRET) && !logged.out.includes("wrapper-keyed"), `a logged line prints no part of the RPC URL (${logged.out.slice(-300)})`);
  const caught = await keyedRun(KEYED, { transferThrows: `connect to ${KEYED} refused` });
  assert.equal(caught.thrown, null, "a thrown error answers with a code");
  assert.equal(caught.code, 1);
  assert.match(caught.err, /gateway-withdraw stopped: connect to \S+ refused/, "the caught error is still printed");
  assert.ok(!caught.err.includes(SECRET) && !caught.err.includes("wrapper-keyed"), `a caught error prints no part of the RPC URL (${caught.err})`);
});

await check("an RPC password whose % is not valid URL encoding is withheld and every line still prints", async () => {
  const { redactRpcText } = await import("./gateway-withdraw.js");
  const PW = "ab%zzSecretPw9";
  const KEYED = `https://ops:${PW}@rpc.pct-keyed.example.invalid/v2/k`;
  const e = { EVM_RPC_8453: KEYED };
  let line;
  assert.doesNotThrow(() => { line = redactRpcText(`request to ${KEYED} failed; password ${PW}`, e); }, "redaction never throws on a malformed escape");
  assert.ok(!line.includes("zzSecretPw9") && !line.includes("pct-keyed"), line);
  assert.match(line, /^request to \S+ failed; password \S+$/);
  assert.equal(redactRpcText("eip155:8453 RPC answered HTTP 503", e), "eip155:8453 RPC answered HTTP 503", "text with no URL prints as it was");
  // A lone surrogate in a configured value (encodeURI throws on one) does not stop the output either.
  assert.doesNotThrow(() => redactRpcText("x", { EVM_RPC_8453: "https://rpc.example.invalid/\uD800abcdef" }));
  // Should the check itself fail, the line is withheld whole, never printed as it came.
  const unreadable = new Proxy({}, { get() { throw new Error("env unreadable"); } });
  const whole = redactRpcText(`request to ${KEYED} failed`, unreadable);
  assert.ok(!whole.includes("pct-keyed") && !whole.includes("zzSecretPw9") && /withheld/.test(whole), whole);
  const r = await keyedRun(KEYED, { transferId: `t-${PW}` });
  assert.equal(r.thrown, null, "the run answers with a code");
  assert.match(r.out, /seller 0x[0-9a-fA-F]{40}/, "the run's lines are printed");
  assert.ok(!`${r.out}\n${r.err}`.includes("zzSecretPw9") && !`${r.out}\n${r.err}`.includes("pct-keyed"), `no part of the password or host is printed (${r.out.slice(-200)} | ${r.err})`);
});

await check("every Gateway network is withdrawn from with its own USDC, domain and block", async () => {
  for (const [name, net] of Object.entries(GATEWAY_WITHDRAW_NETWORK_NAMES)) {
    const usdc = USDC_DOMAIN_BY_NETWORK[net]?.asset;
    assert.ok(/^0x[0-9a-f]{40}$/.test(String(usdc)), `${name}: the chain-checked table names its USDC`);
    assert.equal(WITHDRAW_USDC[net], usdc, `${name}: the withdraw script burns and mints that USDC`);
    assert.ok(Number.isInteger(GATEWAY_DOMAINS[net]), `${name}: a Gateway domain id`);
    const r = await run(["--from", name]);
    assert.equal(r.code, 0, `${name}: ${r.err}`);
    const head = HEAD[env[`EVM_RPC_${net.split(":")[1]}`]];
    assert.match(r.out, new RegExp(`plan: [0-9.]+ USDC from the ${net} domain to 0x[0-9a-fA-F]{40} on ${net} .*${net} block ${head + DEFAULT_EXPIRY_BLOCKS}, `), `${name}: planned from its own chain's block`);
    const asked = r.calls.find((c) => c.url.endsWith("/v1/balances"));
    assert.deepEqual(asked.body.sources.map((x) => x.domain), [GATEWAY_DOMAINS[net]], `${name}: only its own domain's balance is read`);
  }
  assert.equal(new Set(Object.values(GATEWAY_DOMAINS)).size, Object.keys(GATEWAY_DOMAINS).length, "no two networks share a Gateway domain id");
});

console.log(process.exitCode ? `FAILED (${pass} passed)` : `${pass} passed`);
