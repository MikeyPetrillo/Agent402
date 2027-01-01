// What a first-time user meets: a wallet that is still empty, a wrong key, a
// mistyped command, the help text, the README and the tool listing. Offline:
// a loopback stub stands in for the service and for the Base RPC, and a
// preload sends the package's requests for the hosted service's origin and
// Base's public RPC to those stubs, so the default-host paths run as they do
// for a user and nothing leaves this machine.
//
//   - an empty wallet never breaks a free tool: a proof-of-work-eligible tool
//     is paid with proof-of-work, with nothing signed, and the result says so;
//     an unread balance pays as before and a refusal for funds then runs free;
//     AGENT402_PREFER_POW=on does it with a funded wallet too;
//   - a paid tool the wallet cannot cover leads with one plain sentence (the
//     price, the balance, nothing charged where that is known, how to fund,
//     the card route), with no signed-offer blob and no "may have been charged";
//   - payment.info reads the balance (bounded), and says empty, unknown or
//     invalid, never ready, when that is what it found;
//   - the no-wallet refusal names `wallet new`, `setup` and the card route;
//   - an unknown command or flag exits 1 with the help hint;
//   - `wallet export` prints the key only when asked, never to a pipe unforced;
//   - `--help`, the README and ./settings.js name the same settings and hosts;
//   - every listed tool has a title, a "Use when" line and annotations.
//
//   node mcp/test-surface.js   (also run by mcp/test.js)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SETTINGS, SETTING_NAMES, INIT_HOSTS, COMMANDS, usageText, powSetting, creditsKeyText, serviceUrlSetting } from "./settings.js";
import { associatedTokenAccount, readBaseUsdc, readSolanaUsdc, createBalanceReader, knownShort, balanceLine, usdLabel } from "./wallet-balance.js";
import { listingProblems } from "./test-listing-bar.js";
import { listedDescription, humanTitle, TOOL_DESCRIPTION_MAX } from "./output-schemas.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = join(HERE, "index.js");
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };
const text = (r) => r.content?.map((c) => (c.type === "text" ? c.text : `<${c.type}>`)).join("\n") ?? "";
const dirs = [];
const temp = (label) => { const d = mkdtempSync(join(tmpdir(), `a402-surface-${label}-`)); dirs.push(d); return d; };

// ---------------------------------------------------------------------------
// 1) The balance reads, alone.
{
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const ADDR = `0x${"ab".repeat(20)}`;
  let seen = null;
  const base = await readBaseUsdc(ADDR, { rpcUrl: "http://rpc.test", fetchImpl: async (u, init) => { seen = JSON.parse(init.body); return json({ jsonrpc: "2.0", id: 1, result: `0x${(1_500_000).toString(16)}` }); } });
  ok(base === 1.5 && seen.method === "eth_call" && seen.params[0].to === "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" && seen.params[0].data === `0x70a08231${"0".repeat(24)}${"ab".repeat(20)}`, `USDC on Base is read with balanceOf on the Base USDC contract (${base})`);
  ok(await readBaseUsdc(ADDR, { rpcUrl: "http://rpc.test", fetchImpl: async () => json({ error: { message: "limit" } }) }) === null, "an RPC error is unknown, not zero");
  ok(await readBaseUsdc(ADDR, { rpcUrl: "http://rpc.test", fetchImpl: async () => json({}, 500) }) === null, "an RPC 500 is unknown");
  ok(await readBaseUsdc(ADDR, { rpcUrl: "http://rpc.test", fetchImpl: async () => json({ result: "0x" }) }) === null, "an empty result is unknown, not zero");
  ok(await readBaseUsdc("not-an-address", { rpcUrl: "http://rpc.test", fetchImpl: async () => { throw new Error("must not fetch"); } }) === null, "no read for a value that is not an address");
  const t0 = Date.now();
  // AbortSignal.timeout does not keep the process alive on its own; the server's stdio does, and here a timer stands in.
  const alive = setInterval(() => {}, 1000);
  const hung = await readBaseUsdc(ADDR, { rpcUrl: "http://rpc.test", timeoutMs: 80, fetchImpl: (u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))) });
  clearInterval(alive);
  ok(hung === null && Date.now() - t0 < 2000, "a read that never answers ends at its timeout as unknown");
  const SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const OWN = await associatedTokenAccount(SOL, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const acct = (amount, pubkey = OWN) => ({ pubkey, account: { data: { parsed: { info: { tokenAmount: { amount } } } } } });
  const solana = (value) => readSolanaUsdc(SOL, { rpcUrl: "https://sol.test", fetchImpl: async () => json({ result: { value } }) });
  ok(await solana([acct("250000"), acct("1000000", "So11111111111111111111111111111111111111112")]) === 0.25, "USDC on Solana is what the associated token account holds, the one a payment is signed from");
  ok(await readSolanaUsdc(SOL, { rpcUrl: "https://sol.test", fetchImpl: async () => json({ result: { value: [] } }) }) === 0, "a Solana wallet with no USDC account holds 0");
  ok(await readSolanaUsdc(SOL, { rpcUrl: "https://sol.test", fetchImpl: async () => json({ result: {} }) }) === null, "a Solana answer without accounts is unknown");

  let calls = 0, mode = "ok", clock = 0;
  const reader = createBalanceReader({
    wallets: async () => ({ evm: ADDR, solana: null }), rpc: (n) => (n === "base" ? "http://rpc.test" : null), ttlMs: 1000, now: () => clock,
    fetchImpl: async () => { calls++; return mode === "ok" ? json({ result: "0x0" }) : json({}, 500); },
  });
  const first = await reader.read();
  await reader.read();
  ok(calls === 1 && first.length === 1 && first[0].state === "read" && first[0].usd === 0, `a read is kept for a short time: two reads, one RPC call (${calls})`);
  clock = 2000; mode = "down";
  const down = await reader.read();
  ok(calls === 2 && down[0].state === "unknown" && down[0].usd === null, "after the keep time the network is read again, and a failed read is unknown");
  ok(knownShort(first, 0.001) && !knownShort(down, 0.001) && !knownShort([], 0.001) && !knownShort([{ state: "read", usd: 1 }], 0.5) && !knownShort([{ state: "read", usd: 0 }, { state: "not-read", usd: null }], 1), "short only when every wallet network was read and holds less than the price");
  reader.note("base", ADDR, 0.25);
  ok((await reader.read())[0].usd === 0.25 && calls === 2, "what a seller's refusal said the wallet holds is kept like a read");
  const unread = createBalanceReader({ wallets: async () => ({ evm: ADDR, solana: null }), rpc: () => null, fetchImpl: async () => { throw new Error("must not fetch"); } });
  ok((await unread.read())[0].state === "not-read", "with no RPC to read, the balance is not-read and nothing is fetched");
  ok(balanceLine(first[0]) === "USDC on Base: $0.00" && /balance unknown/.test(balanceLine(down[0])) && usdLabel(0.002) === "$0.002" && usdLabel(4.2) === "$4.20" && usdLabel(0.0015) === "$0.0015", "balances and prices read as dollars");
  const powOf = (v) => powSetting({ AGENT402_PREFER_POW: v });
  ok(["on", "1", " Always ", "YES", "true"].every((v) => powOf(v) === true) && ["off", "0", "False", " no "].every((v) => powOf(v) === false) && [undefined, "", "maybe"].every((v) => powOf(v) === null), "AGENT402_PREFER_POW reads on, off, or not set");
  const K = `a402_${"k".repeat(40)}`;
  ok([K, ` ${K}\n`, `"${K}"`, `'${K}'`, `Bearer ${K}`, `"bearer  ${K}"`, `\u201c${K}\u201d`].every((v) => creditsKeyText(v) === K) && creditsKeyText(undefined) === "" && creditsKeyText('""') === "", "a credits key is read with or without quotes, spaces and Bearer");
}

// ---------------------------------------------------------------------------
// 2) The service and RPC stubs, and the preload that points the hosted
// service's origin and Base's public RPC at them.
const KEY = `0x${"5a".repeat(32)}`;
const { privateKeyToAccount } = await import("viem/accounts");
const WALLET = privateKeyToAccount(KEY).address;
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BLOB = "eyJhbGciOiJFZERTQSJ9." + "Qk".repeat(1500);
const state = { funded: false, creditsEmpty: true, rpc: "ok", balanceUnits: 0, creditsUsd: 0, account: {}, pow: "ok" };
const CREDITS_KEY = `a402_${"k".repeat(40)}`;
const hits = { pow: 0, signed: 0, unpaid: 0, credits: 0, rpc: 0, other: [] };
const reset = () => { hits.pow = 0; hits.signed = 0; hits.unpaid = 0; hits.credits = 0; hits.rpc = 0; hits.other = []; };
const service = createServer((req, res) => {
  req.resume();
  const u = new URL(req.url, "http://stub");
  const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  if (u.pathname === "/api/pricing") return send(200, { credits: { onSale: true, buy: "https://agent402.tools/credits" }, payment: { network: "base", networks: ["base"] }, endpoints: [
    { slug: "free-tool", name: "Free tool", method: "GET", path: "/api/free-tool", price: "$0.001", description: "A pure-CPU tool.", category: "util", computePayable: true },
    { slug: "paid-tool", name: "Paid tool", method: "GET", path: "/api/paid-tool", price: "$0.002", description: "A tool that reaches the network.", category: "util", computePayable: false },
    { slug: "weather-current", name: "Current weather (global)", method: "GET", path: "/api/weather-current", price: "$0.002", description: "Weather now. Use when an agent needs current conditions in a place. Current conditions anywhere.", category: "weather", computePayable: false },
    { slug: "decide", name: "Decide: tool plan for a task", method: "POST", path: "/api/decide", price: "$0.003", description: "Describe a job and get a call-ready plan.", category: "agent", computePayable: false },
    { slug: "decide-execute", name: "Decide: execute a plan", method: "POST", path: "/api/decide/execute", price: "$0.002", description: "Run a decision's plan (decisionId from POST /api/decide), or a free plan sketch (steps), through Agent402.", category: "agent", computePayable: false },
  ] });
  if (u.pathname === "/openapi.json") return send(200, { paths: {} });
  if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
  if (u.pathname === "/api/credits/balance") return req.headers.authorization === `Bearer ${CREDITS_KEY}` ? send(200, { balanceUsd: Number(state.creditsUsd.toFixed(6)), ...state.account }) : send(401, { error: "not recognized" });
  if (u.pathname === "/api/pow/challenge" && state.pow === "down") return send(500, { error: "no challenge" });
  if (u.pathname === "/api/pow/challenge") return send(200, { challenge: `c-${Math.random()}`, difficulty: 8, token: "tok" });
  if (u.pathname === "/api/find") return send(200, { results: [{ slug: "free-tool", name: "Free tool", price: "$0.001", description: "A pure-CPU tool.", example: { text: "x" }, required: [], inputSchema: { type: "object" } }] });
  if (u.pathname === "/api/free-tool" || u.pathname === "/api/paid-tool") {
    const usd = u.pathname === "/api/free-tool" ? 0.001 : 0.002;
    const amount = String(usd * 1e6);
    const doc = { x402Version: 2, resource: { url: `https://agent402.tools${u.pathname}` }, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] };
    const header = { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(doc)).toString("base64") };
    if (req.headers["x-pow-solution"] && state.pow === "refused") { hits.pow++; return send(402, { error: "proof-of-work was not accepted" }); }
    if (req.headers["x-pow-solution"]) { hits.pow++; return u.pathname === "/api/free-tool" ? send(200, { ok: true, paidBy: "proof-of-work" }) : send(402, { error: "proof-of-work does not pay this tool" }); }
    if (req.headers.authorization) { hits.credits++; return state.creditsEmpty ? send(402, { error: "Insufficient credits: this call costs $0.002 and the key holds $0.", reason: "insufficient", balanceUsd: 0, priceUsd: 0.002, topup: "https://agent402.tools/credits" }) : (() => { state.creditsUsd -= usd; return send(200, { ok: true, paidBy: "credits" }, { "x-credits-balance": String(Number(state.creditsUsd.toFixed(6))) }); })(); }
    if (req.headers["payment-signature"] || req.headers["x-payment"]) {
      hits.signed++;
      if (state.funded) return send(200, { ok: true, paidBy: "wallet" });
      // The hosted service's refusal for an empty wallet, with its signed offer.
      return send(402, { ...doc, reason: "insufficient-funds", retry: "fund-wallet", hint: `0x5a5a...5a5a holds $0.0000 USDC on Base and this call costs $${usd.toFixed(4)}. If this payment was sent before, that attempt may have been charged: check the wallet's transfers first. Fund the wallet, then sign a NEW authorization.`, needs: { network: "eip155:8453", asset: BASE_USDC, amount, usd }, payerUsdcOnBase: 0, cardCredits: "https://agent402.tools/credits", signedOffer: BLOB, signedOfferPostQuantum: BLOB + BLOB, paymentRequiredHeader: { bytes: 8536 } }, header);
    }
    hits.unpaid++;
    return send(402, {}, header);
  }
  hits.other.push(`${req.method} ${u.pathname}`);
  return send(404, { error: "not found" });
});
await new Promise((r) => service.listen(0, "127.0.0.1", r));
const rpc = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    hits.rpc++;
    if (state.rpc === "hang") return; // never answers: the read's own timeout ends it
    if (state.rpc === "down") { res.writeHead(500).end("{}"); return; }
    let id = 1; try { id = JSON.parse(body).id; } catch { /* keep 1 */ }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: `0x${state.balanceUnits.toString(16)}` }));
  });
});
await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
const SERVICE = `http://127.0.0.1:${service.address().port}`;
const RPC = `http://127.0.0.1:${rpc.address().port}`;
const preloadDir = temp("preload");
const PRELOAD = pathToFileURL(join(preloadDir, "loopback.mjs")).href;
writeFileSync(join(preloadDir, "loopback.mjs"), `// Sends the hosted service's origin and Base's public RPC to loopback stubs; any other https request fails here.
const real = globalThis.fetch;
const MAP = [["https://agent402.tools", ${JSON.stringify(SERVICE)}], ["https://mainnet.base.org", ${JSON.stringify(RPC)}]];
globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  for (const [from, to] of MAP) if (url === from || url.startsWith(from + "/") || url.startsWith(from + "?")) return input instanceof Request ? real(new Request(to + url.slice(from.length), input), init) : real(to + url.slice(from.length), init);
  if (url.startsWith("http://127.0.0.1:")) return real(input, init);
  return Promise.reject(new Error("test preload: no request leaves loopback (" + new URL(url).origin + ")"));
};
`);

/** Open the stdio server. `hosted: true` leaves AGENT402_URL unset, so the package talks to the hosted service's origin (the stub, through the preload). */
const open = async (env = {}, { hosted = true } = {}) => {
  const cfg = temp("cfg");
  const e = { PATH: process.env.PATH, HOME: cfg, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: join(cfg, "agent402"), AGENT402_OUTPUT_DIR: join(cfg, "out"), AGENT402_TELEMETRY: "off", ...(hosted ? {} : { AGENT402_URL: SERVICE }), ...env };
  const c = new Client({ name: "agent402-mcp-surface-test", version: "0.0.0" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", PRELOAD, INDEX], env: e, stderr: "ignore" }));
  return c;
};
const call = (c, name, args = {}) => c.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
const free = (c) => call(c, "catalog.call", { slug: "free-tool", params: {} });
const paid = (c) => call(c, "catalog.call", { slug: "paid-tool", params: {} });
const info = async (c) => { const r = await call(c, "payment.info"); return { r, doc: JSON.parse(text(r)) }; };

try {
  // ---- an empty wallet, read as empty ---------------------------------------
  {
    reset(); Object.assign(state, { funded: false, rpc: "ok", balanceUnits: 0 });
    const c = await open({ AGENT_KEY: KEY });
    try {
      const a = await free(c);
      ok(!a.isError && /"paidBy":"proof-of-work"/.test(text(a)), `with an empty wallet a free tool still runs (${text(a).slice(0, 200)})`);
      ok(hits.signed === 0 && hits.unpaid === 0 && hits.pow === 1, `it is paid with proof-of-work and nothing is signed or sent for payment (signed ${hits.signed}, unpaid ${hits.unpaid}, pow ${hits.pow})`);
      ok(/Paid with proof-of-work, not the wallet/.test(text(a)) && /USDC on Base: \$0\.00/.test(text(a)) && /Nothing was signed or charged/.test(text(a)), `the result says it was paid with proof-of-work and why (${text(a).slice(0, 400)})`);
      ok(a._meta?.["tools.agent402/paid-with"]?.method === "proof-of-work" && a._meta["tools.agent402/paid-with"].reason === "short", "the result's _meta names proof-of-work and the reason");
      await free(c);
      ok(hits.rpc === 1 && hits.pow === 2, `the balance is read once for a run of calls (RPC reads ${hits.rpc})`);

      const p = await paid(c);
      const lead = p.content[0].text;
      ok(p.isError === true && lead.startsWith(`Not run: "paid-tool" costs $0.002 and this server's wallet (${WALLET}) holds $0.00 USDC on Base, so the x402 payment was refused and nothing was charged.`), `a paid tool an empty wallet cannot cover leads with one plain sentence (${lead.slice(0, 260)})`);
      ok(lead.includes(`send USDC on Base to ${WALLET}`) && /To pay by card with no wallet: get prepaid credits at https:\/\/agent402\.tools\/credits/.test(lead) && /agent402-mcp@[0-9.]+ login/.test(lead) && /AGENT402_CREDITS_KEY/.test(lead), "it says how to fund the wallet and names the card route");
      const all = JSON.stringify(p);
      ok(!all.includes(BLOB.slice(0, 60)) && !/signedOffer/.test(text(p)) && all.length < 2500, `no signed-offer blob reaches the model (${all.length} characters)`);
      ok(!/may have been charged/.test(all), "nothing says a payment may have been charged");
      ok(p.structuredContent?.charged === false && p.structuredContent.reason === "insufficient-funds" && p.structuredContent.priceUsd === 0.002 && p.structuredContent.wallet?.balanceUsd === 0 && p.structuredContent.fund?.address === WALLET, `the figures are in structuredContent (${JSON.stringify(p.structuredContent)})`);

      const { doc } = await info(c);
      ok(doc.walletState === "empty" && /^Wallet empty \(USDC on Base: \$0\.00\): free tools work/.test(doc.summary) && /paid tools need funds or a credits key/.test(doc.summary), `payment.info says the wallet is empty and what still works (${doc.summary})`);
      ok(doc.balances?.[0]?.network === "base" && doc.balances[0].usd === 0 && doc.balances[0].state === "read" && doc.note === doc.summary, "payment.info shows the balance it read, per network");
      ok(!/Every tool is available/.test(JSON.stringify(doc)) && !/Wallet ready/.test(doc.summary), "payment.info never calls an empty wallet ready");
      ok(Object.keys(doc)[0] === "summary", "the summary is the first thing in payment.info");
    } finally { await c.close().catch(() => {}); }
  }

  // ---- a funded wallet pays, unless the setting prefers proof-of-work --------
  {
    reset(); Object.assign(state, { funded: true, rpc: "ok", balanceUnits: 5_000_000 });
    let c = await open({ AGENT_KEY: KEY });
    try {
      const a = await free(c);
      ok(!a.isError && /"paidBy":"wallet"/.test(text(a)) && hits.signed === 1 && hits.pow === 0 && !/proof-of-work, not/.test(text(a)), `control: a funded wallet pays a free-tier tool as before (${text(a).slice(0, 200)})`);
      const { doc } = await info(c);
      const walletTools = (await c.listTools()).tools;
      ok(walletTools.some((t) => t.name === "pay.fetch") && listingProblems(walletTools).length === 0, `the tools a wallet adds meet the listing bar too (${listingProblems(walletTools).join("; ")})`);
      ok(doc.walletState === "ready" && /^Wallet ready \(USDC on Base: \$5\.00\)/.test(doc.summary) && doc.mode === "usdc" && doc.preferProofOfWork === false, `payment.info says ready only for a wallet read as funded (${doc.summary})`);
    } finally { await c.close().catch(() => {}); }
    reset();
    c = await open({ AGENT_KEY: KEY, AGENT402_PREFER_POW: "on" });
    try {
      const a = await free(c);
      ok(!a.isError && /"paidBy":"proof-of-work"/.test(text(a)) && hits.signed === 0 && hits.rpc === 0 && /AGENT402_PREFER_POW is on/.test(text(a)) && a._meta?.["tools.agent402/paid-with"]?.reason === "setting", `AGENT402_PREFER_POW=on pays an eligible tool with proof-of-work even with a funded wallet (${text(a).slice(0, 300)})`);
      const p = await paid(c);
      ok(!p.isError && /"paidBy":"wallet"/.test(text(p)) && hits.signed === 1, "the setting changes nothing for a tool proof-of-work cannot pay: the wallet pays it");
      ok((await info(c)).doc.preferProofOfWork === true, "payment.info shows the setting");
    } finally { await c.close().catch(() => {}); }
  }

  // ---- a balance that cannot be read ----------------------------------------
  {
    reset(); Object.assign(state, { funded: false, rpc: "down", balanceUnits: 0 });
    const c = await open({ AGENT_KEY: KEY });
    try {
      const { doc } = await info(c);
      ok(doc.walletState === "unknown" && /balance unknown/.test(doc.summary) && doc.balances[0].usd === null && !/Wallet ready|Wallet empty/.test(doc.summary), `a failed read is "balance unknown", not ready and not empty (${doc.summary})`);
      const a = await free(c);
      ok(!a.isError && /"paidBy":"proof-of-work"/.test(text(a)) && hits.signed === 1 && hits.pow === 1, `with the balance unknown the wallet is tried, and a refusal for funds runs the free tool with proof-of-work (signed ${hits.signed}, pow ${hits.pow}: ${text(a).slice(0, 200)})`);
      ok(/was refused because the wallet holds too little/.test(text(a)) && /refused before it settled, so nothing was charged\./.test(text(a)) && a._meta?.["tools.agent402/paid-with"]?.reason === "refused", "the result says the wallet was refused and the tool ran free");
      const before = hits.signed;
      await free(c);
      ok(hits.signed === before && hits.pow === 2, "what the refusal said the wallet holds is kept: the next free-tier call signs nothing");
    } finally { await c.close().catch(() => {}); }
    reset(); state.rpc = "hang";
    const c2 = await open({ AGENT_KEY: KEY });
    try {
      const t0 = Date.now();
      const { doc } = await info(c2);
      ok(doc.walletState === "unknown" && Date.now() - t0 < 8000, `an RPC that never answers is bounded: payment.info answers "balance unknown" (${Date.now() - t0} ms)`);
    } finally { await c2.close().catch(() => {}); state.rpc = "ok"; }
  }

  // ---- a key that does not parse ---------------------------------------------
  {
    reset(); Object.assign(state, { funded: false, rpc: "ok", balanceUnits: 0 });
    const c = await open({ AGENT_KEY: "not-a-wallet-key" });
    try {
      const { doc } = await info(c);
      ok(doc.mode === "proof-of-work" && doc.walletState === "invalid-key" && /^Wallet key invalid: AGENT_KEY is set but does not parse/.test(doc.summary) && !/not-a-wallet-key/.test(JSON.stringify(doc)), `a key that does not parse is not "usdc mode": payment.info names it, never prints it (${doc.mode}: ${doc.summary})`);
      ok(hits.rpc === 0, "no balance is read for a key that does not parse");
      const a = await free(c);
      ok(!a.isError && /"paidBy":"proof-of-work"/.test(text(a)) && /no wallet key set on this server parses/.test(text(a)), `a free tool still runs with a key that does not parse (${text(a).slice(0, 300)})`);
    } finally { await c.close().catch(() => {}); }
  }

  // ---- another server: no balance is read unless an RPC is named -------------
  {
    reset(); Object.assign(state, { funded: true, rpc: "ok", balanceUnits: 0 });
    let c = await open({ AGENT_KEY: KEY }, { hosted: false });
    try {
      const { doc } = await info(c);
      ok(doc.walletState === "not-read" && doc.balances[0].state === "not-read" && hits.rpc === 0 && /not read on this server/.test(doc.summary), `on another server the balance is not read and no RPC is called (${doc.summary})`);
      const a = await free(c);
      ok(!a.isError && /"paidBy":"wallet"/.test(text(a)) && hits.pow === 0, "control: there, a free-tier tool is paid from the wallet as before");
    } finally { await c.close().catch(() => {}); }
    reset();
    c = await open({ AGENT_KEY: KEY, AGENT402_BASE_RPC_URL: RPC }, { hosted: false });
    try {
      const a = await free(c);
      ok(!a.isError && /"paidBy":"proof-of-work"/.test(text(a)) && hits.rpc === 1 && hits.signed === 0, "with AGENT402_BASE_RPC_URL set the balance is read there too, and an empty wallet runs free tools with proof-of-work");
      const p = await paid(c);
      ok(!p.isError, "control: a paid tool is still sent to the wallet (a balance never refuses a paid call before the seller does)");
    } finally { await c.close().catch(() => {}); }
  }

  // ---- a credits key that cannot cover the call ------------------------------
  {
    reset(); Object.assign(state, { creditsEmpty: true });
    const c = await open({ AGENT402_CREDITS_KEY: CREDITS_KEY, AGENT402_PREFER_POW: "off" });
    try {
      const a = await free(c);
      ok(!a.isError && /"paidBy":"proof-of-work"/.test(text(a)) && /Paid with proof-of-work, not credits/.test(text(a)) && /Nothing was debited/.test(text(a)), `an empty credits key does not break a free tool either (${text(a).slice(0, 300)})`);
      const p = await paid(c);
      ok(p.isError && /^Not run: "paid-tool" costs \$0\.002 a call and the balance is too low for it\. The balance is \$0\. The credits balance was not charged for this call/.test(text(p)) && /Add credits by card in one step, signed in at https:\/\/agent402\.tools\/credits\/account/.test(text(p)), `a paid tool an empty credits key cannot cover says so in one sentence, with the balance, no charge and the one-step top-up link (${text(p).slice(0, 300)})`);
      ok(p.structuredContent?.charged === false && p.structuredContent?.creditsRefusal?.reason === "insufficient" && p.structuredContent.creditsRefusal.balanceUsd === 0, "the refusal carries the same facts in fields");
    } finally { await c.close().catch(() => {}); }
  }

  // ---- a credits key: free tools run free, paid tools are debited -----------
  {
    reset(); Object.assign(state, { creditsEmpty: false, creditsUsd: 1, account: {}, pow: "ok" });
    const callText = async (c) => (await c.listTools()).tools.find((t) => t.name === "catalog.call").description;
    let c = await open({ AGENT402_CREDITS_KEY: `"Bearer ${CREDITS_KEY}"` });
    try {
      const instr = c.getInstructions() || "";
      ok(/This server pays with prepaid credits bought by card: no wallet is needed\. The pure-CPU tools run free through proof-of-work and use no credits\. payment\.info gives the balance\./.test(instr) && !/memory\.(read|write)/.test(instr), `with only a credits key the instructions say credits first, free tools free, and name no memory tool (${instr.slice(0, 1200)})`);
      const est = JSON.parse(text(await call(c, "payment.info", { calls: [{ slug: "free-tool" }, { slug: "paid-tool" }] }))).estimate;
      ok(est.totalUsd === 0.002 && est.calls[0].usd === 0 && est.calls[0].basis === "free", `an estimate counts a free-tier tool as free (${JSON.stringify(est)})`);
      const a = await free(c);
      ok(!a.isError && /"paidBy":"proof-of-work"/.test(text(a)) && hits.pow === 1 && hits.credits === 0 && state.creditsUsd === 1 && /ran through proof-of-work and no credits were used/.test(text(a)) && a._meta?.["tools.agent402/paid-with"]?.reason === "credits", `a pure-CPU tool leaves the balance alone (${text(a).slice(0, 300)})`);
      const p = await paid(c);
      ok(!p.isError && /"paidBy":"credits"/.test(text(p)) && hits.credits === 1 && Number(state.creditsUsd.toFixed(6)) === 0.998 && /Credits balance: \$0\.998\./.test(text(p)), `a paid tool is debited and the answer gives the balance after it (${text(p).slice(0, 300)})`);
      const { doc } = await info(c);
      ok(doc.mode === "credits" && doc.creditsBalanceUsd === 0.998 && doc.preferProofOfWork === true && /free tools run through proof-of-work and use no credits/.test(doc.summary) && !/debited too/.test(JSON.stringify(doc)) && /pure-CPU tools run free/.test(doc.note), `payment.info says so (${doc.summary})`);
      ok(/pure-CPU tools run free through proof-of-work; other tools are debited/.test(await callText(c)), "and so does catalog.call");
      // A free run that does not go through is said, and never debited in silence.
      for (const mode of ["down", "refused"]) {
        reset(); state.pow = mode;
        const f = await free(c);
        ok(f.isError === true && hits.credits === 0 && /its free proof-of-work run did not go through/.test(text(f)) && /No credits were used/.test(text(f)) && /AGENT402_PREFER_POW=off/.test(text(f)) && f.structuredContent?.charged === false, `proof-of-work ${mode}: the answer says so and no credits are used (${text(f).slice(0, 300)})`);
      }
      state.pow = "ok";
      // After a refund, or while the key is switched off, the balance reads closed.
      for (const [account, re] of [[{ refund: { state: "refunded", amountUsd: 1 } }, /This balance is closed and its refund is done, so its key pays for nothing\./], [{ refund: { state: "pending" } }, /its refund is being sent/], [{ disabled: true }, /This balance is closed, so its key pays for nothing\./]]) {
        state.account = account;
        const { doc: d } = await info(c);
        ok(d.creditsState === "closed" && re.test(d.summary) && /buy a new pack at/.test(d.summary), `payment.info says the balance is closed (${d.summary})`);
      }
      state.account = {};
    } finally { await c.close().catch(() => {}); }
    for (const off of ["off", "0", "false", "no"]) {
      reset(); state.creditsUsd = 1;
      c = await open({ AGENT402_CREDITS_KEY: CREDITS_KEY, AGENT402_PREFER_POW: off });
      try {
        await free(c); await paid(c);
        ok(hits.pow === 0 && hits.credits === 2 && Number(state.creditsUsd.toFixed(6)) === 0.997, `AGENT402_PREFER_POW=${off} debits both (${state.creditsUsd})`);
        if (off === "off") {
          const { doc } = await info(c);
          ok(doc.preferProofOfWork === false && /AGENT402_PREFER_POW is off, so the pure-CPU tools are debited too/.test(doc.summary) && /each call is debited/.test(await callText(c)) && !/use no credits/.test(c.getInstructions() || ""), `and every text says so (${doc.summary})`);
        }
      } finally { await c.close().catch(() => {}); }
    }
    // A wallet beside the credits key pays as it did: the default is for credits alone.
    reset(); Object.assign(state, { funded: true, balanceUnits: 5_000_000 });
    c = await open({ AGENT402_CREDITS_KEY: CREDITS_KEY, AGENT_KEY: KEY });
    try {
      const a = await free(c);
      ok(/"paidBy":"wallet"/.test(text(a)) && hits.pow === 0 && hits.credits === 0, `with a wallet key too, nothing changes (${text(a).slice(0, 200)})`);
    } finally { await c.close().catch(() => {}); }
    // The other names of the wallet key are read only when nothing else can pay.
    for (const [extra, paidBy] of [[{}, "wallet"], [{ AGENT402_CREDITS_KEY: CREDITS_KEY }, "credits"]]) {
      for (const name of ["AGENT402_WALLET_KEY", "EVM_PRIVATE_KEY"]) {
        reset(); state.creditsUsd = 1;
        c = await open({ [name]: KEY, ...extra });
        try { const p = await paid(c); ok(text(p).includes(`"paidBy":"${paidBy}"`), `${name} ${extra.AGENT402_CREDITS_KEY ? "never takes the place of a credits key" : "is read as the wallet key"} (${text(p).slice(0, 200)})`); } finally { await c.close().catch(() => {}); }
      }
    }
    // Two names for one cap: the lower applies, and the refusal names it.
    for (const [env, name] of [[{ AGENT402_MAX_PER_CALL: "1", AGENT402_MAX_PER_CALL_USD: "0.001" }, "AGENT402_MAX_PER_CALL_USD"], [{ AGENT402_MAX_PER_CALL: "0.001", AGENT402_MAX_PER_CALL_USD: "1" }, "AGENT402_MAX_PER_CALL"], [{ AGENT402_DAILY_LIMIT_USD: "0.001", AGENT402_MAX_USD_PER_DAY: "1" }, "AGENT402_DAILY_LIMIT_USD"]]) {
      reset();
      c = await open({ AGENT402_CREDITS_KEY: CREDITS_KEY, ...env });
      try { const p = await paid(c); ok(p.isError && hits.credits === 0 && text(p).includes(`Raise ${name},`), `the lower of two names for one cap applies: ${name} (${text(p).slice(0, 260)})`); } finally { await c.close().catch(() => {}); }
    }
    Object.assign(state, { creditsEmpty: true, funded: false, balanceUnits: 0 });
  }

  // ---- a host that does not answer ------------------------------------------
  {
    const c = await open({ AGENT402_URL: "http://127.0.0.1:1", AGENT402_CREDITS_KEY: CREDITS_KEY });
    try {
      for (const r of [await free(c), await call(c, "catalog.search", { query: "x" })]) {
        ok(r.isError && /could not be read from 127\.0\.0\.1:1/.test(text(r)) && /nothing was paid, from credits or a wallet/.test(text(r)) && /Check AGENT402_URL \(http:\/\/127\.0\.0\.1:1\)/.test(text(r)) && !/Unknown tool slug/.test(text(r)), `a dead host is named, with nothing paid (${text(r).slice(0, 300)})`);
      }
    } finally { await c.close().catch(() => {}); }
  }

  // ---- a redirect to another host: the key goes no further ------------------
  // (The address is only ever the hosted service's or the environment's, so
  // the environment's key has no other host to reach.)
  {
    const strayed = [];
    const elsewhere = createServer((req, res) => { req.resume(); strayed.push(req.url); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    await new Promise((r) => elsewhere.listen(0, "127.0.0.1", r));
    let keyed = 0;
    const moving = createServer((req, res) => {
      if (!req.headers.authorization) { req.resume(); return service.emit("request", req, res); }
      req.resume(); keyed++;
      res.writeHead(307, { location: `http://127.0.0.1:${elsewhere.address().port}${req.url}` }); res.end();
    });
    await new Promise((r) => moving.listen(0, "127.0.0.1", r));
    const c = await open({ AGENT402_URL: `http://127.0.0.1:${moving.address().port}`, AGENT402_CREDITS_KEY: CREDITS_KEY });
    try {
      const r = await paid(c);
      await call(c, "payment.info");
      ok(r.isError && keyed > 0 && strayed.length === 0, `a redirect of a call sent with the credits key is refused, and the other host gets nothing (${text(r).slice(0, 160)})`);
    } finally { await c.close().catch(() => {}); for (const s of [moving, elsewhere]) { s.closeAllConnections?.(); s.close(); } }
  }

  // ---- the address, under each of its names -----------------------------------
  {
    const at = (env) => serviceUrlSetting(env);
    ok(at({}) === null && at({ AGENT402_BASE_URL: "http://a/" }).value === "http://a" && at({ AGENT402_UPSTREAM: "http://b", AGENT402_BASE_URL: "http://a" }).name === "AGENT402_BASE_URL" && /using AGENT402_URL/.test(at({ AGENT402_URL: "http://c", AGENT402_UPSTREAM: "http://b" }).conflict) && at({ AGENT402_URL: "http://c/", AGENT402_UPSTREAM: "http://c" }).conflict === "", "the address is AGENT402_URL, then AGENT402_BASE_URL, then AGENT402_UPSTREAM; a second one that differs is named");
    const c = await open({ AGENT402_URL: "", AGENT402_BASE_URL: "http://127.0.0.1:1", AGENT402_CREDITS_KEY: `${CREDITS_KEY.slice(0, 9)} ${CREDITS_KEY.slice(9)}` });
    try {
      const r = await free(c);
      ok(r.isError && /could not be read from 127\.0\.0\.1:1/.test(text(r)) && /Check AGENT402_BASE_URL/.test(text(r)), `with only AGENT402_BASE_URL set the server uses it, never the hosted service (${text(r).slice(0, 200)})`);
    } finally { await c.close().catch(() => {}); }
  }

  // ---- no wallet at all: the refusal names every way in ----------------------
  {
    reset();
    const c = await open({});
    try {
      const a = await free(c);
      ok(!a.isError && hits.pow === 1 && !/Paid with proof-of-work/.test(text(a)), "control: with no wallet a free tool runs with proof-of-work and no note is added");
      const p = await paid(c);
      const t = text(p);
      ok(p.isError && /^Not run: "paid-tool" costs \$0\.002 a call/.test(t) && /No payment was sent\./.test(t), `the no-wallet refusal leads with what happened (${t.slice(0, 200)})`);
      ok(/npx -y agent402-mcp@\d+\.\d+\.\d+ wallet new/.test(t) && /npx -y agent402-mcp@\d+\.\d+\.\d+ setup/.test(t) && /AGENT_KEY/.test(t), "it names both wallet paths: wallet new (no key yet) and setup (a key you have)");
      ok(/Pay by card, with no wallet and no crypto: get prepaid credits at https:\/\/agent402\.tools\/credits/.test(t) && /agent402-mcp@\d+\.\d+\.\d+ login/.test(t) && /AGENT402_CREDITS_KEY/.test(t), "and the card path");
      ok(t.indexOf("Pay by card") > 0 && t.indexOf("Pay by card") < t.indexOf("wallet new") && !/requires? a (USDC )?wallet|needs? a wallet/i.test(t), "the card route comes before the wallet route, and nothing says a wallet is required");
      const { doc } = await info(c);
      ok(doc.mode === "proof-of-work" && doc.walletState === undefined && /^No way to pay is set up yet/.test(doc.summary) && doc.summary.indexOf("Pay by card") < doc.summary.indexOf("wallet new"), "payment.info with no wallet says so in its summary, card first");
      ok(doc.needPayment === doc.tools - doc.payableWithCompute && doc.walletOnly === 1 && doc.creditsPay === doc.needPayment - 1 && doc.needPaymentHow?.creditsPay === doc.creditsPay && doc.needPaymentHow.walletOnly === doc.walletOnly && doc.needPaymentHow.of === doc.needPayment && /^Pay by card/.test(doc.note) && /card/.test(doc.needPaymentHow.card), `payment.info counts the tools that need payment, those credits pay and those only a wallet pays, the same in both places, and leads its note with the card (${String(doc.note).slice(0, 120)})`);
      // Per tool, in a search row: the card first where a credits key pays, and never where it does not.
      const found = await c.callTool({ name: "catalog.search", arguments: { query: "paid tool execute free" } });
      const rows = Object.fromEntries((found.structuredContent?.results || JSON.parse(text(found)).results || []).map((r) => [r.slug, r.payment]));
      ok(/^a credits key \(bought by card\), or USDC/.test(rows["paid-tool"]) && /^USDC from a wallet only/.test(rows["decide-execute"]) && /^free via proof-of-work/.test(rows["free-tool"]), `catalog.search says how each tool is paid, card first (${JSON.stringify(rows)})`);
      const only = text(await c.callTool({ name: "catalog.call", arguments: { slug: "decide-execute", params: { decisionId: "d", goal: "g", steps: [], budgetUsd: 1 } } }));
      ok(/paid from a wallet only/.test(only) && !/Pay by card/.test(only) && /wallet new/.test(only), `a tool credits do not pay never sends a card buyer to buy credits for it (${only.slice(0, 160)})`);
      // ---- the listing: titles, "Use when", annotations ----------------------
      const tools = (await c.listTools()).tools;
      const problems = listingProblems(tools);
      ok(problems.length === 0, `every listed tool has a title, a "Use when" line and annotations (${problems.join("; ")})`);
      const by = Object.fromEntries(tools.map((t2) => [t2.name, t2]));
      ok(by["weather.current"]?.title === "Current weather (global)" && by["weather.current"].description.startsWith("Use when you need the current weather in a place.") && (by["weather.current"].description.match(/Use when/g) || []).length === 1, `a flagship's title is the catalog's name and its description leads with one "Use when" line (${by["weather.current"]?.description})`);
      ok(/for a job that needs several tools in order use decide\.plan/.test(by["catalog.find"].description) && /For one tool, use catalog\.find/.test(by["decide.plan"].description), "catalog.find and decide.plan each say when to use the other");
      ok(/decide\.plan/.test(by["decide.execute"].description) && !/\/api\//.test(by["decide.execute"].description) && by["decide.execute"].annotations.destructiveHint === true, `decide.execute cites the MCP tool names, not an HTTP route (${by["decide.execute"].description})`);
      ok(by["payment.info"].annotations.readOnlyHint === true && by["payment.info"].annotations.openWorldHint === true && by["catalog.call"].annotations.readOnlyHint === false && by["catalog.search"].annotations.openWorldHint === false, "read-only is set where a tool never charges or writes, and payment.info is open-world (it reads the chain)");
      for (const t2 of tools.filter((x) => by[x.name] && !/^(catalog|payment|server|demand|decide\.feedback|sellers|router|pay)\b/.test(x.name))) ok(t2.description.length <= TOOL_DESCRIPTION_MAX, `${t2.name}: a catalog tool's listed description fits ${TOOL_DESCRIPTION_MAX} characters (${t2.description.length})`);

      // ---- catalog.find: each match once in the text -------------------------
      const f = await call(c, "catalog.find", { task: "do a thing" });
      const shown = JSON.parse(text(f));
      ok(Array.isArray(shown.results) && shown.results.length === 1 && !("matches" in shown), "catalog.find's text carries the matches once, as results");
      ok(JSON.stringify(f.structuredContent.matches) === JSON.stringify(f.structuredContent.results) && f.structuredContent.results[0].slug === "free-tool", "structuredContent keeps matches as an alias of results, for clients that read it");
      ok(!/\n {2}"/.test(text(f)) && !/\n {2}"/.test(text((await info(c)).r)), "a JSON answer's text is compact: no indentation");
    } finally { await c.close().catch(() => {}); }
  }
  ok(hits.other.length === 0 || hits.other.every((p) => p === "POST /api/onramp-session"), `nothing unexpected was asked of the service (${hits.other.join(", ")})`);

  // ---- listing helpers --------------------------------------------------------
  ok(listedDescription("some-tool", "Paid ($0.01/call).", "Does a thing. Use when you want a thing. More.", "", "Some tool") === "Use when you want a thing. Paid ($0.01/call). Does a thing. More.", "a tool's own Use when sentence is moved to the front");
  ok(listedDescription("other-tool", "Paid.", "Does a thing.", "", "Other tool").startsWith("Use when you need this tool: Other tool. Paid."), "a tool with no Use when sentence gets one from its name");
  ok(humanTitle("", "unit-convert") === "Unit convert" && humanTitle("unit-convert", "unit-convert") === "Unit convert" && humanTitle("Hash", "hash") === "Hash", "a title is the catalog's name, else the slug in words, never the bare slug");

  // ---------------------------------------------------------------------------
  // 3) The command line.
  const run = (args, { env = {}, input = null } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", PRELOAD, INDEX, ...args], { env: { PATH: process.env.PATH, HOME: preloadDir, AGENT402_KEY_STORE: "off", AGENT402_TELEMETRY: "off", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    if (input !== null) child.stdin.end(input); else child.stdin.end();
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ code: "timeout", out, err }); }, 15_000);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
  reset();
  for (const args of [["frobnicate"], ["--frob"], ["wallet", "frob"], ["Init"], ["help"]]) {
    const r = await run(args);
    ok(r.code === 1 && r.err.startsWith(args[0].startsWith("-") ? `unknown option ${args[0]}\n` : "unexpected argument (not shown)\n") && /--help for the commands/.test(r.err) && r.out === "", `${args.join(" ")}: an unknown command gets the help hint and exits 1 (code ${r.code}: ${r.err.slice(0, 120)})`);
  }
  ok(hits.other.length === 0 && hits.pow === 0, "an unknown command starts no server and calls no service");
  {
    // Controls: a bare invocation, and --stdio, do start the server (they read the catalog).
    for (const args of [[], ["--stdio"]]) {
      let seen = 0;
      const probe = createServer((req, res) => { seen++; res.writeHead(500).end(); });
      await new Promise((r) => probe.listen(0, "127.0.0.1", r));
      const child = spawn(process.execPath, [INDEX, ...args], { env: { PATH: process.env.PATH, HOME: preloadDir, AGENT402_KEY_STORE: "off", AGENT402_URL: `http://127.0.0.1:${probe.address().port}` }, stdio: ["pipe", "ignore", "ignore"] });
      const deadline = Date.now() + 15_000;
      while (seen === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      child.kill("SIGKILL"); probe.close();
      ok(seen > 0, `control: ${args.length ? args.join(" ") : "a bare invocation"} still starts the server`);
    }
  }

  // ---- wallet new and wallet export -------------------------------------------
  {
    const home = temp("wallet");
    const env = { HOME: home, AGENT402_CONFIG_DIR: join(home, "agent402"), AGENT402_KEY_STORE: "file" };
    const none = await run(["wallet", "export", "--force", "--yes"], { env });
    ok(none.code === 1 && none.out === "" && /No wallet key is stored/.test(none.err), "wallet export with no stored key prints nothing and says so");
    const made = await run(["wallet", "new"], { env });
    const address = /Wallet address: (0x[0-9a-fA-F]{40})/.exec(made.out)?.[1];
    ok(made.code === 0 && address && /Free tools keep working while the wallet is empty/.test(made.out) && /wallet export/.test(made.out) && !/0x[0-9a-f]{64}/i.test(made.out), `wallet new says free tools keep working and how to back the key up, and prints no key (${made.out.slice(0, 200)})`);
    const piped = await run(["wallet", "export"], { env, input: "yes\n" });
    ok(piped.code === 1 && piped.out === "" && /not a terminal/.test(piped.err) && /--force/.test(piped.err), `wallet export refuses when its output is not a terminal (code ${piped.code}: ${piped.err.slice(0, 160)})`);
    const declined = await run(["wallet", "export", "--force"], { env, input: "no\n" });
    ok(declined.code === 1 && declined.out === "" && /Nothing was printed/.test(declined.err), "forced, it still asks, and anything but yes prints nothing");
    const silent = await run(["wallet", "export", "--force"], { env });
    ok(silent.code === 1 && silent.out === "", "forced with no answer on stdin, nothing is printed");
    const forced = await run(["wallet", "export", "--force"], { env, input: "yes\n" });
    ok(forced.code === 0 && /^0x[0-9a-f]{64}\n$/.test(forced.out) && privateKeyToAccount(forced.out.trim()).address === address, "forced and answered yes, stdout is the key of the wallet wallet new made, and nothing else");
    ok(new RegExp(`private key of wallet ${address}`).test(forced.err) && /Warning: anyone who sees this key can spend/.test(forced.err) && !forced.err.includes(forced.out.trim()), "the warning and the wallet's address go to stderr, the key does not");
    const yes = await run(["wallet", "export", "--force", "--yes"], { env });
    ok(yes.code === 0 && yes.out === forced.out, "--yes prints without asking");
    const bad = await run(["wallet", "export", "--frob"], { env });
    ok(bad.code === 1 && bad.out === "" && /unknown option --frob/.test(bad.err), "an unknown option prints nothing");
    const off = await run(["wallet", "export", "--force", "--yes"], { env: { ...env, AGENT402_KEY_STORE: "off" } });
    ok(off.code === 1 && off.out === "", "with the key store off there is nothing to export");
  }

  // ---------------------------------------------------------------------------
  // 4) --help, the README and settings.js agree.
  {
    const readme = readFileSync(join(HERE, "README.md"), "utf8");
    const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8"));
    const help = (await run(["--help"])).out;
    ok(help === `${usageText(pkg.version)}\n`, "--help prints the usage built from settings.js");
    const NAME = /\b(AGENT402_[A-Z0-9]+(?:_[A-Z0-9]+)*|SOLANA_AGENT_KEY|AGENT_KEY)\b/g;
    const namesIn = (s) => new Set([...s.matchAll(NAME)].map((m) => m[1]));
    for (const name of SETTING_NAMES) {
      ok(help.includes(`  ${name} `), `--help lists ${name}`);
      ok(readme.includes(`\`${name}\``) || readme.includes(`\`${name}=`), `the README documents ${name}`);
    }
    const known = new Set(SETTING_NAMES);
    const strays = [...namesIn(readme)].filter((n) => !known.has(n) && n !== "AGENT402_OUTSIDE");
    ok(strays.length === 0, `every setting the README names is in settings.js, so --help lists it (${strays.join(", ")})`);
    // Every setting a shipped file reads is one of them (a name that is not a
    // setting, such as an error code, is listed here with what it is).
    const NOT_SETTINGS = new Map([["AGENT402_FOLDER_CHANGED", "an error code (media-output.js)"], ["AGENT402_MCP_VERSION", "a constant (output-schemas.js)"], ["AGENT402_OUTSIDE", "the prefix in AGENT402_OUTSIDE_*"]]);
    const read = new Set();
    for (const f of pkg.files.filter((x) => x.endsWith(".js"))) for (const n of namesIn(readFileSync(join(HERE, f), "utf8"))) read.add(n);
    const undocumented = [...read].filter((n) => !known.has(n) && !NOT_SETTINGS.has(n));
    ok(undocumented.length === 0, `every setting a shipped file names is in settings.js (${undocumented.join(", ")})`);
    ok(SETTINGS.every(([n, what]) => what && what.length <= 100) && new Set(SETTING_NAMES).size === SETTING_NAMES.length, "each setting has one short line");
    // The hosts init sets up: the usage, the README's Quick start line and init.js.
    const { CLIENTS, INIT_USAGE } = await import("./init.js");
    const initLine = help.split("\n").find((l) => /^ {2}init /.test(l)) || "";
    const quick = /One command sets it up for ([^:]+):/.exec(readme)?.[1] || "";
    for (const host of INIT_HOSTS) {
      ok(initLine.includes(host), `--help's init line names ${host}`);
      ok(quick.includes(host), `the README's Quick start names ${host} (${quick})`);
    }
    ok(CLIENTS.length === INIT_HOSTS.length && INIT_HOSTS.every((h) => CLIENTS.includes(h.toLowerCase().replace(/ /g, "-"))) && CLIENTS.every((c) => INIT_USAGE.includes(c)), `init sets up exactly the hosts the usage names (${CLIENTS.join(", ")})`);
    for (const [cmd] of COMMANDS.filter(([c]) => !c.startsWith("-"))) ok(new RegExp(`agent402-mcp(@[0-9.]+)? ${cmd}\\b`).test(readme), `the README shows the ${cmd} command`);
    // The card option is in the Quick start, with its setting and the credits page.
    const quickStart = readme.slice(readme.indexOf("## Quick start"), readme.indexOf("## Configuration"));
    ok(/\*\*2\. Paid by card/.test(quickStart) && /AGENT402_CREDITS_KEY/.test(quickStart) && /agent402\.tools\/credits/.test(quickStart), "the README's Quick start has a Paid by card option with the credits key setting and the credits page");
    // The order a newcomer reads: free, then by card, then with a wallet; and no line says a wallet is required for the paid tools.
    const at = (re) => quickStart.search(re);
    ok(at(/\*\*1\. Free/) > 0 && at(/\*\*1\. Free/) < at(/\*\*2\. Paid by card/) && at(/\*\*2\. Paid by card/) < at(/\*\*3\. Paid with a wallet/), "the Quick start offers Free, Paid by card, Paid with a wallet, in that order");
    ok(!/ask for a wallet|requires? a (USDC )?wallet|need a wallet to/i.test(quickStart), "no Quick start line says the paid tools ask for a wallet");
    const cardPart = quickStart.slice(at(/\*\*2\. Paid by card/), at(/\*\*3\. Paid with a wallet/));
    ok(/claude mcp add agent402 -s user -e AGENT402_CREDITS_KEY=a402_YOUR_KEY -- npx -y agent402-mcp@[0-9.]+/.test(cardPart) && /codex mcp add agent402 --env AGENT402_CREDITS_KEY=/.test(cardPart) && /"environment": \{ "AGENT402_CREDITS_KEY"/.test(cardPart) && /"env": \{ "AGENT402_CREDITS_KEY"/.test(cardPart), "the card option carries the copy-paste line for Claude Code, Claude Desktop and Grok Build, Codex and OpenCode");
    ok(/agent402-mcp@[0-9.]+ login/.test(cardPart) && /stops working at once/.test(cardPart) && /does not ask for a card/.test(cardPart), "the card option names login, what it does to the earlier key, and that it asks for no card");
    ok(/wallet export/.test(quickStart) && /AGENT402_PREFER_POW/.test(readme), "the README documents wallet export and AGENT402_PREFER_POW");
    // The chains the README says the service settles on are the server's own
    // list (src/rails.js RAILS), read here when the suite runs in the repo;
    // the README states no count of them, so a new rail is one name to add.
    let RAILS = null;
    try { ({ RAILS } = await import("../src/rails.js")); } catch { RAILS = null; }
    if (process.env.CI && !RAILS) fail("under CI the server's rails list (src/rails.js) must be readable");
    if (RAILS) {
      const chains = readme.split("\n").find((l) => l.startsWith("**Chains.**")) || "";
      const missing = RAILS.map((r) => r.name).filter((n) => !chains.includes(n));
      ok(missing.length === 0, `the README's Chains paragraph names every network the server settles on (missing: ${missing.join(", ")})`);
      ok(!/\b\d+ (chains|networks) total\b/.test(readme), "the README states no count of chains");
      ok(/payment\.info/.test(chains), "the Chains paragraph says where the live list is (payment.info)");
    }
    // The hosted connector's paid tools: both wires it takes are named.
    const hostedLine = readme.split("\n").find((l) => l.startsWith("**Hosted connector (no install).**")) || "";
    ok(/x402/.test(hostedLine) && /_meta\["x402\/payment"\]/.test(hostedLine) && /MPP/.test(hostedLine) && !/payable on the connector over \[MPP\]/.test(hostedLine), "the README says the hosted connector takes x402 and MPP in the call");
  }
} finally {
  service.close(); rpc.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`mcp first-use surface: ${pass} checks passed`);
