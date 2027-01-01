// A payment goes to a network where the wallet holds the coin.
//
// A 402 may offer one price on several networks. pay.fetch reads what the
// wallet holds in those coins (only then), sets aside one it is short of, and
// pays the cheapest of the rest (on a tie a covered one first, then Base
// first): never a dearer one while a cheaper one may be payable. It refuses
// before signing when every balance was read and none covers its price. An
// unread balance is unknown, never zero. AGENT402_NETWORKS limits the networks
// and orders them on a tie. A catalog call chooses the same way.
//
//   1. the real stdio server: an outside seller offering Base and Polygon, a
//      Base RPC stub, a wallet with nothing on Base; a catalog call with a
//      wallet on Base and one on Solana;
//   2. pay.fetch's choice: covered, unknown, unread, short, one coin, quotes,
//      the approval prompt, caps, screening, one signature per call;
//   3. the reader: what is sent, parallel reads, the time limit, no known RPC;
//   4. the catalog's x402 client (withCoveredNetwork).
//
// Offline: stubs on port 0 and throwaway keys; nothing is paid.
//
//   node mcp/test-pay-balance.js   (also run by mcp/test.js)
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { openStdioSession, resultText } from "./stdio-call.js";
import { createPayAny } from "./pay-any.js";
import { OutsideCaps } from "./outside-caps.js";
import { Challenge } from "mppx";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { TEMPO_CHARGE_TOKENS } from "./mpp-pay.js";
import * as walletBalance from "./wallet-balance.js";

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); pass++; };
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-paybal-")); dirs.push(d); return d; };

const KEY = "0x" + "4c".repeat(32);
const WALLET = privateKeyToAccount(KEY).address;
const PAYTO = "0x1111111111111111111111111111111111111111";
const LISTED = "0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
const BASE = "eip155:8453", POLYGON = "eip155:137", ARBITRUM = "eip155:42161", SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const COIN = { [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", [POLYGON]: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", [ARBITRUM]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", [SOLANA]: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" };
const SOL_PAYTO = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", PROFILE_ACCOUNT = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const accept = (network, amount, over = {}) => ({ scheme: "exact", network, amount: String(amount), asset: COIN[network], payTo: network === SOLANA ? SOL_PAYTO : PAYTO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" }, ...over });
/** The token account @x402/svm pays from, derived by its own library. */
const payAccount = async (owner) => (await findAssociatedTokenPda({ owner, mint: COIN[SOLANA], tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
const tokenRow = (pubkey, units) => ({ pubkey, account: { owner: TOKEN_PROGRAM_ADDRESS, data: { parsed: { info: { tokenAmount: { amount: String(units) } } } } } });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

const offers = new Map(); // path -> accepts
const tempoOffers = new Map(); // path -> a Tempo charge beside them
let refuseFunds = false; // the seller refuses a payment for funds
const signedFor = []; // the accept each payment that arrived was signed for
const seller = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  const pay = req.headers["payment-signature"];
  if (pay) {
    signedFor.push(JSON.parse(Buffer.from(pay, "base64").toString("utf8")).accepted);
    if (refuseFunds) { res.writeHead(402, { "content-type": "application/json" }); return res.end('{"error":"insufficient_funds"}'); }
    res.writeHead(200, { "content-type": "application/json", "payment-response": b64({ success: true, transaction: "0xabc", network: BASE }) });
    return res.end('{"ok":true}');
  }
  res.writeHead(402, { "content-type": "application/json", ...(tempoOffers.has(path) ? { "www-authenticate": tempoOffers.get(path) } : {}), "payment-required": b64({ x402Version: 2, resource: { url: `http://x${path}`, description: "", mimeType: "application/json" }, accepts: offers.get(path) || [] }) });
  res.end("{}");
});
let screenListed = false, catalogPaid = 0;
const threePaid = [];
const service = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (b) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (u.pathname === "/api/pricing") return json({ endpoints: [{ slug: "two-nets", method: "POST", path: "/api/two-nets", price: "$0.01", description: "two-nets", category: "util", computePayable: false }, { slug: "three-nets", method: "POST", path: "/api/three-nets", price: "$0.01", description: "three-nets", category: "util", computePayable: false }] });
  if (u.pathname === "/api/three-nets") {
    const pay = req.headers["payment-signature"];
    if (pay) { threePaid.push(JSON.parse(Buffer.from(pay, "base64").toString("utf8")).accepted.network); res.writeHead(402, { "content-type": "application/json" }); return res.end('{"error":"payment refused","reason":"insufficient-funds"}'); }
    res.writeHead(402, { "content-type": "application/json", "payment-required": b64({ x402Version: 2, resource: { url: "http://x/api/three-nets", description: "", mimeType: "application/json" }, accepts: [accept(BASE, 10000), accept(SOLANA, 10000, { extra: { feePayer: SOL_PAYTO } }), accept(POLYGON, 5000)] }) });
    return res.end("{}");
  }
  if (u.pathname === "/api/two-nets") {
    if (req.headers["payment-signature"]) catalogPaid++;
    res.writeHead(402, { "content-type": "application/json", "payment-required": b64({ x402Version: 2, resource: { url: "http://x/api/two-nets", description: "", mimeType: "application/json" }, accepts: [accept(BASE, 10000), accept(SOLANA, 10000, { extra: { feePayer: SOL_PAYTO } })] }) });
    return res.end("{}");
  }
  if (u.pathname === "/openapi.json") return json({ paths: {} });
  if (u.pathname === "/api/skill-packs.json") return json({ packs: [] });
  if (u.pathname === "/api/index") return json({ seller: "x", tools: [] });
  if (u.pathname === "/api/reputation") return json({ reputation: { verdict: "high" } });
  if (u.pathname === "/api/payee-screen") return json({ listed: screenListed || u.searchParams.get("address") === LISTED, list: "OFAC SDN", loaded: true });
  res.writeHead(404); res.end("{}");
});
const rpcAsked = [];
const rpc = createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  const q = JSON.parse(body);
  rpcAsked.push(q);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: `0x${"0".repeat(64)}` })); // holds nothing
});
for (const s of [seller, service, rpc]) await new Promise((r) => s.listen(0, "127.0.0.1", r));
const at = (s) => `http://127.0.0.1:${s.address().port}`;
const SELLER = at(seller), SERVICE = at(service);

// ---- 1) the real server ------------------------------------------------------
{
  offers.set("/two", [accept(BASE, 10000), accept(POLYGON, 10000)]);
  const env = { PATH: process.env.PATH, HOME: tmp(), AGENT402_CONFIG_DIR: tmp(), AGENT402_URL: SERVICE, AGENT_KEY: KEY, AGENT402_BASE_RPC_URL: at(rpc), AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_TELEMETRY: "off" };
  const s = openStdioSession(process.execPath, [join(HERE, "index.js")], { env });
  try {
    await s.initialize();
    const r = await s.callTool("pay.fetch", { url: `${SELLER}/two` });
    ok(signedFor.length === 1 && signedFor[0].network === POLYGON, `a wallet with nothing on Base pays on the other network offered (signed for ${signedFor.map((a) => a.network)}; ${resultText(r).slice(0, 300)})`);
    ok(rpcAsked.length === 1 && rpcAsked[0].method === "eth_call", "the server made one balance read");
  } finally { s.close(); }
  // AGENT402_NETWORKS holds pay.fetch too: only Base may be paid on.
  signedFor.length = 0;
  const b = openStdioSession(process.execPath, [join(HERE, "index.js")], { env: { ...env, AGENT402_CONFIG_DIR: tmp(), AGENT402_NETWORKS: "base" } });
  try {
    await b.initialize();
    await b.callTool("pay.fetch", { url: `${SELLER}/two` });
    ok(signedFor.every((a) => a.network === BASE), `AGENT402_NETWORKS=base: nothing is signed for another network (${signedFor.map((a) => a.network)})`);
  } finally { b.close(); }
}

// A catalog call with a wallet on Base and one on Solana: the Solana RPC is
// answered in the server's own process (its address must be https).
{
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const secret = [...Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url"), ...Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")];
  const { createKeyPairSignerFromBytes } = await import("@solana/kit");
  const mine = await payAccount((await createKeyPairSignerFromBytes(Uint8Array.from(secret))).address);
  for (const [units, label] of [["9000", "short on both"], ["10000", "held on Solana only"]]) {
    const log = join(tmp(), "sol.log");
    const shim = `import { appendFileSync } from "node:fs"; const f = globalThis.fetch; globalThis.fetch = async (u, i) => { if (!String(u?.url || u).startsWith("https://sol.example")) return f(u, i); const q = JSON.parse(i?.body || await u.text()); appendFileSync(${JSON.stringify(log)}, q.method + "\\n"); return q.method === "getTokenAccountsByOwner" ? new Response(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: { value: ${JSON.stringify([tokenRow(SOL_PAYTO, 5_000_000), tokenRow(mine, units)])} } })) : new Response("{}", { status: 400 }); };`;
    const env = { PATH: process.env.PATH, HOME: tmp(), AGENT402_CONFIG_DIR: tmp(), AGENT402_URL: SERVICE, AGENT_KEY: KEY, SOLANA_AGENT_KEY: JSON.stringify(secret), AGENT402_BASE_RPC_URL: at(rpc), AGENT402_SOLANA_RPC_URL: "https://sol.example", AGENT402_TELEMETRY: "off" };
    const s = openStdioSession(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(shim)}`, join(HERE, "index.js")], { env });
    try {
      await s.initialize();
      const r = await s.callTool("catalog.call", { slug: "two-nets", args: {} });
      const text = resultText(r);
      const asked = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
      if (units === "9000") ok(r.isError && r.structuredContent?.reason === "wallet-short" && /USDC on Base asks \$0\.01, holds \$0\.00, \$0\.01 short; USDC on Solana asks \$0\.01, holds \$0\.009, \$0\.001 short/.test(text) && asked.join() === "getTokenAccountsByOwner" && catalogPaid === 0, `catalog.call, ${label}: refused before signing (${text.slice(0, 400)}; ${asked})`);
      if (units === "10000") {
        // A cheaper option on a network that is not read is paid first; refused
        // for funds, the answer names the one a balance covers.
        const c = await s.callTool("catalog.call", { slug: "three-nets", args: {} });
        ok(c.isError && threePaid.join() === POLYGON && /can also be paid in USDC on Solana for \$0\.01, which a balance read showed this wallet covers/.test(resultText(c)) && c.structuredContent?.coveredOption?.network === SOLANA, `catalog.call: the cheaper unread option is signed, and the covered one named (${threePaid}; ${resultText(c).slice(0, 500)})`);
      }
      if (units !== "9000") ok(asked.length > 1 && asked[0] === "getTokenAccountsByOwner" && catalogPaid === 0, `catalog.call, ${label}: the payment is built on Solana, and nothing is signed for Base (${asked}; ${text.slice(0, 300)})`);
    } finally { s.close(); }
  }
}

// ---- 2) pay.fetch's choice ---------------------------------------------------
const reads = [];
/** A reader answering from { [network]: bigint | null }. */
const holding = (h) => async (options) => { reads.push(options.map((o) => o.caip)); return options.map((o) => h[o.caip] ?? null); };
const registerSchemes = async (client) => {
  const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
  registerExactEvmScheme(client, { signer: privateKeyToAccount(KEY) });
};
function payer({ coinBalances, env = {}, general = () => 5, base = SERVICE, wallets = { evm: true, solana: false } }) {
  const dir = tmp();
  const full = { AGENT402_ALLOW_PRIVATE_URLS: "1", AGENT402_TELEMETRY: "off", ...env };
  return createPayAny({ base, fetchImpl: fetch, dir, env: full, caps: new OutsideCaps({ file: join(dir, "spend.json"), env: full }), wallets, registerSchemes, generalAllowance: general, coinBalances });
}
const go = async (path, o, args = {}, ctx = {}) => { signedFor.length = 0; reads.length = 0; return payer(o).payFetch({ url: SELLER + path, ...args }, ctx); };
offers.set("/three", [accept(POLYGON, 10000), accept(BASE, 10000), accept(ARBITRUM, 20000)]);
offers.set("/one", [accept(BASE, 10000)]);
offers.set("/one-coin", [accept(BASE, 20000), accept(BASE, 10000)]);
const P = 10000n;
for (const [label, held, want] of [
  ["both cheapest coins covered: Base first on a tie", { [BASE]: P, [POLYGON]: P, [ARBITRUM]: 50000n }, BASE],
  ["Base one unit short: Polygon", { [BASE]: P - 1n, [POLYGON]: P, [ARBITRUM]: 50000n }, POLYGON],
  ["only the dearer coin covered: that one", { [BASE]: 0n, [POLYGON]: 0n, [ARBITRUM]: 20000n }, ARBITRUM],
  ["nothing read: as before", {}, BASE],
  ["Base short and the rest unknown: the cheapest unknown, never read as zero", { [BASE]: 0n }, POLYGON],
  ["Base unknown and the rest short: Base", { [POLYGON]: 0n, [ARBITRUM]: 0n }, BASE],
]) {
  const r = await go("/three", { coinBalances: holding(held) });
  ok(r.status === "paid" && r.network === want && signedFor.length === 1 && signedFor[0].network === want, `${label} (${r.status}, ${r.network}, signed ${signedFor.map((a) => a.network)})`);
  ok(reads.length === 1, `${label}: one read`);
}
{
  const r = await go("/three", { coinBalances: async () => { throw new Error("rpc down"); } });
  ok(r.status === "paid" && r.network === BASE, "a reader that throws changes nothing");
  const none = await go("/three", {});
  ok(none.status === "paid" && none.network === BASE, "no reader: as before");
  for (const path of ["/one", "/one-coin"]) {
    const one = await go(path, { coinBalances: holding({ [BASE]: 0n }) });
    ok(one.status === "paid" && reads.length === 0 && signedFor[0].amount === "10000", `${path}: one coin costs no read, and nothing is refused on a balance`);
  }
}
{
  const r = await go("/three", { coinBalances: holding({ [BASE]: 4000n, [POLYGON]: 0n, [ARBITRUM]: 19999n }) });
  ok(r.status === "refused" && r.reason === "wallet-short" && r.paid === false && r.walletShort === true && signedFor.length === 0, `every balance read and none enough: refused, nothing signed (${r.reason})`);
  ok(/USDC on Base asks \$0\.01, holds \$0\.004, \$0\.006 short/.test(r.message) && /USDC on Polygon asks \$0\.01, holds \$0\.00, \$0\.01 short/.test(r.message) && /USDC on Arbitrum asks \$0\.02, holds \$0\.019999, \$0\.000001 short/.test(r.message), `the message names each network and the amount short (${r.message})`);
  ok(/No payment was signed/.test(r.message) && r.short.length === 3, "and says no payment was signed");
  const capped = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: 0n, [ARBITRUM]: 0n }), env: { AGENT402_OUTSIDE_MAX_PER_CALL: "0.001" } });
  ok(capped.reason === "cap", "a price over a cap is refused for the cap, as before");
  screenListed = true;
  const listed = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: 0n, [ARBITRUM]: 0n }) });
  const listedFunded = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: P }) });
  screenListed = false;
  ok(listed.reason === "sanctioned" && !listed.fundWallet && listedFunded.reason === "sanctioned" && signedFor.length === 0, "a listed payTo is refused for the screen, whatever the balances");
  const dear = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: 0n, [ARBITRUM]: 20000n }), env: { AGENT402_OUTSIDE_MAX_PER_CALL: "0.015" } });
  ok(dear.reason === "cap" && dear.network === ARBITRUM && signedFor.length === 0, "the caps are held against the price of the option chosen");
  const general = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: 0n, [ARBITRUM]: 20000n }), general: () => 0.015 });
  ok(general.reason === "package-cap" && signedFor.length === 0, "and so are the package's own caps");
  const own = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: 0n, [ARBITRUM]: 0n }), base: SELLER });
  ok(own.reason === "wallet-short" && signedFor.length === 0, "Agent402's own services: refused the same way");
  const ownPaid = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: P }), base: SELLER });
  ok(ownPaid.status === "paid" && signedFor[0].network === POLYGON, "and paid on the network that holds the coin");
}
{
  // The approval: the prompt names the network chosen, and a quote binds it.
  offers.set("/ask", [accept(BASE, 200000), accept(POLYGON, 200000)]);
  const prompts = [];
  const elicit = async (q) => { prompts.push(q.message); return { action: "accept", content: { pay: true } }; };
  const r = await go("/ask", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: 2000000n }) }, {}, { elicit });
  ok(r.status === "paid" && prompts.length === 1 && prompts[0].includes(`Network: ${POLYGON}.`) && !prompts[0].includes(BASE) && signedFor[0].network === POLYGON, `the prompt names the network that is signed (${prompts[0]})`);
  let held = { [BASE]: 0n, [POLYGON]: 2000000n };
  const p = payer({ coinBalances: (o) => holding(held)(o) });
  signedFor.length = 0; reads.length = 0;
  const q = await p.payFetch({ url: `${SELLER}/ask` });
  ok(q.status === "quote" && q.network === POLYGON && signedFor.length === 0, `the quote names the network chosen (${q.status})`);
  held = { [BASE]: 2000000n, [POLYGON]: 0n };
  const paid = await p.payFetch({ url: `${SELLER}/ask`, quoteId: q.quoteId });
  ok(paid.status === "paid" && signedFor.length === 1 && signedFor[0].network === POLYGON && reads.length === 1, "the option quoted is the option signed, with no second read, although the balances moved");
  held = { [BASE]: 0n, [POLYGON]: 2000000n };
  const q2 = await p.payFetch({ url: `${SELLER}/ask` });
  offers.set("/ask", [accept(BASE, 200000), accept(ARBITRUM, 200000)]);
  const gone = await p.payFetch({ url: `${SELLER}/ask`, quoteId: q2.quoteId });
  ok(gone.reason === "payto-changed" && signedFor.length === 1, `a quoted option the seller no longer offers is refused, and no other is taken (${gone.reason})`);
  offers.set("/ask", [accept(BASE, 200000), accept(POLYGON, 200000)]);
  const q3 = await p.payFetch({ url: `${SELLER}/ask` });
  offers.set("/ask", [accept(BASE, 200000), accept(POLYGON, 200001)]);
  const rose = await p.payFetch({ url: `${SELLER}/ask`, quoteId: q3.quoteId });
  ok(rose.reason === "price-rose" && signedFor.length === 1, "and a quoted option whose price rose is refused");
}
{
  // exact stays ahead of upto: an upto option is not read for, nor taken.
  offers.set("/mixed", [accept(BASE, 10000), accept(POLYGON, 5000, { scheme: "upto" })]);
  const r = await go("/mixed", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: P }) });
  ok(r.status === "paid" && reads.length === 0 && signedFor[0].scheme === "exact", "an upto option beside one exact option leaves the choice, and the read, as before");
}

{
  // A dearer option a balance covers never goes before a cheaper unread one.
  offers.set("/dear", [accept(ARBITRUM, 1000), accept(BASE, 40000)]);
  offers.set("/dearer", [accept(ARBITRUM, 10000), accept(BASE, 600000)]);
  for (const path of ["/dear", "/dearer"]) {
    const r = await go(path, { coinBalances: holding({ [BASE]: 5_000_000n }) });
    ok(r.status === "paid" && r.network === ARBITRUM && signedFor.length === 1 && reads.length === 1 && !r.coveredOption, `${path}: the cheaper unread option is paid, not the dearer one a balance covers (${r.status}, ${r.network}, ${r.priceUsd})`);
  }
  const same = await go("/three", { coinBalances: holding({ [POLYGON]: P }) });
  ok(same.network === POLYGON, "at one price, the option a balance covers goes before an unread one");
  const short = await go("/dear", { coinBalances: holding({ [BASE]: 5_000_000n, [ARBITRUM]: 999n }) });
  ok(short.status === "paid" && short.network === BASE && short.priceUsd === 0.04, "a cheaper option read as short is set aside, and the dearer covered one is paid");
  // Refused for funds: the covered option is named with its price, and nothing else is signed.
  refuseFunds = true;
  const refusedOne = await go("/dear", { coinBalances: holding({ [BASE]: 5_000_000n }) });
  const plain = await go("/dear", {});
  refuseFunds = false;
  ok(refusedOne.status === "unconfirmed" && signedFor.length === 1 && refusedOne.walletShort === true && refusedOne.coveredOption?.network === BASE && refusedOne.coveredOption.priceUsd === 0.04 && /can also be paid in USDC on Base for \$0\.04, which a balance read showed this wallet covers\. That costs more, so it was not paid instead\./.test(refusedOne.message), `refused for funds on the unread network: the covered one is named, never paid (${refusedOne.message})`);
  ok(!plain.coveredOption && !/can also be paid/.test(plain.message), "with no balance read nothing is claimed to be covered");
  // Every option over the caps: refused with no read.
  for (const o of [{ env: { AGENT402_OUTSIDE_MAX_PER_CALL: "0.005" } }, { general: () => 0.005 }, { general: () => 0.005, base: SELLER }]) {
    const r = await go("/three", { coinBalances: holding({ [BASE]: P }), ...o });
    ok(/^(cap|package-cap)$/.test(r.reason) && reads.length === 0 && signedFor.length === 0, `every option over the caps: refused before a balance is read (${r.reason}, ${reads.length} reads)`);
  }
}
{
  // x402 short everywhere, and the 402 also offers a Tempo charge.
  const tempo = (amount) => Challenge.serialize(Challenge.from({ realm: "s.test", expires: new Date(Date.now() + 60_000), secretKey: "s", method: "tempo", intent: "charge", request: { amount: String(amount), currency: TEMPO_CHARGE_TOKENS[0].address, recipient: PAYTO, methodDetails: { chainId: 4217 } } }));
  offers.set("/both", [accept(BASE, 200000), accept(ARBITRUM, 200000)]); tempoOffers.set("/both", tempo(200000));
  const none = { [BASE]: 0n, [ARBITRUM]: 0n };
  const p = payer({ coinBalances: holding(none) });
  const q = await p.payFetch({ url: `${SELLER}/both` });
  ok(q.status === "quote" && q.network === "eip155:4217", `short on every x402 coin: the Tempo charge is offered, not refused (${q.status}, ${q.reason}, ${q.network})`);
  const second = await p.payFetch({ url: `${SELLER}/both`, quoteId: q.quoteId });
  ok(second.reason === "not-signed" && second.network === "eip155:4217" && /no Tempo signer/.test(second.message), `and its quote is taken on Tempo (${second.reason}: ${second.message})`);
  const funded = await go("/both", { coinBalances: holding({ [BASE]: 200000n }) });
  ok(funded.status === "quote" && funded.network === BASE, "with a coin that covers it, x402 goes first as before");
  // AGENT402_NETWORKS: an allow-list, and the order at one price.
  for (const [nets, path, want] of [["polygon", "/three", POLYGON], ["polygon,base", "/three", POLYGON], ["base,polygon", "/three", BASE], ["arbitrum", "/three", ARBITRUM], ["arbitrum,base", "/three", BASE], ["eip155:137", "/three", POLYGON], ["tempo", "/both", "eip155:4217"], ["eip155:4217", "/both", "eip155:4217"]]) {
    const r = await go(path, { coinBalances: holding({}), env: { AGENT402_NETWORKS: nets } });
    ok(r.network === want && signedFor.every((a) => a.network === want), `AGENT402_NETWORKS=${nets} on ${path}: ${want} (${r.status}, ${r.network})`);
  }
  for (const [nets, path, says] of [["solana", "/three", /allows payment only on Solana, and this 402 can be paid from here only on .*Base/], ["base", "/tempo-only", /allows payment only on Base, and this 402 can be paid from here only on Tempo/]]) {
    offers.set("/tempo-only", []); tempoOffers.set("/tempo-only", tempo(10000));
    const r = await go(path, { coinBalances: holding({}), env: { AGENT402_NETWORKS: nets } });
    ok(r.status === "refused" && r.reason === "network-excluded" && says.test(r.message) && signedFor.length === 0 && reads.length === 0, `AGENT402_NETWORKS=${nets}: nothing on another network is paid (${r.reason}: ${r.message})`);
  }
  const shortHere = await go("/three", { coinBalances: holding({ [BASE]: 0n, [POLYGON]: P }), env: { AGENT402_NETWORKS: "base" } });
  ok(shortHere.status === "paid" && shortHere.network === BASE && reads.length === 0, "one network allowed: nothing to choose, so nothing is read and no other network is taken");
}

// ---- 3) the reader -----------------------------------------------------------
{
  const { createCoinReader, pickCovered } = walletBalance;
  const coin = (caip) => ({ caip, asset: COIN[caip] });
  const asked = [];
  let open = 0, most = 0;
  const mine = await payAccount(SOL_PAYTO);
  let solRows = [tokenRow(PROFILE_ACCOUNT, 9_000_000), tokenRow(mine, 7001)];
  const answer = async (url, init) => {
    asked.push({ url, body: JSON.parse(init.body), headers: init.headers });
    open++; most = Math.max(most, open);
    await new Promise((r) => setTimeout(r, 20));
    open--;
    const q = JSON.parse(init.body);
    const result = q.method === "eth_call" ? "0x2710" : { value: solRows };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  };
  const RPC = { [BASE]: "https://base.example", [SOLANA]: "https://sol.example" };
  const wallets = async () => ({ evm: WALLET, solana: SOL_PAYTO });
  const read = createCoinReader({ wallets, rpc: (c) => RPC[c] || null, fetchImpl: answer });
  const got = await read([coin(BASE), coin(SOLANA), coin(POLYGON), coin(BASE)]);
  ok(got[0] === 10000n && got[1] === 7001n && got[2] === null && got[3] === 10000n, `each coin's units, and null where no RPC is named (${got})`);
  ok(asked.length === 2 && most === 2, "each coin once, at the same time");
  const base = asked.find((a) => a.url === RPC[BASE]), sol = asked.find((a) => a.url === RPC[SOLANA]);
  ok(base.body.params[0].to === COIN[BASE] && base.body.params[0].data.endsWith(WALLET.slice(2).toLowerCase()) && sol.body.params[0] === SOL_PAYTO && sol.body.params[1].mint === COIN[SOLANA], "a read carries the wallet's address and the token");
  ok(!/127\.0\.0\.1|seller|amount|payTo/i.test(JSON.stringify(asked)) && asked.every((a) => Object.keys(a.headers).join() === "content-type"), "and nothing about the seller or the price");
  // Solana: only the account a payment is signed from counts.
  for (const [label, rows, want] of [["coins in another account only", [tokenRow(PROFILE_ACCOUNT, 9_000_000)], 0n], ["no account", [], 0n], ["an account with no address", [{ ...tokenRow(mine, 5), pubkey: undefined }], null], ["an unreadable amount", [tokenRow(mine, "x")], null]]) {
    solRows = rows;
    const [u] = await read([coin(SOLANA)]);
    ok(u === want, `Solana, ${label}: ${want === null ? "unknown" : want} (${u})`);
  }
  solRows = [tokenRow(mine, 7001)]; asked.length = 2;
  const unknownAsset = await read([{ caip: BASE, asset: PAYTO }]);
  ok(unknownAsset[0] === null && asked.length === 2, "an asset outside the table is not read");
  for (const [label, f] of [["a refusal", async () => new Response("{}", { status: 429 })], ["an rpc error", async () => new Response('{"error":{"message":"x"}}')], ["an empty result", async () => new Response('{"result":"0x"}')], ["a throw", async () => { throw new Error("x"); }]]) {
    const r = await createCoinReader({ wallets, rpc: (c) => RPC[c] || null, fetchImpl: f })([coin(BASE), coin(SOLANA)]);
    ok(r[0] === null && r[1] === null, `${label} is unknown, never zero`);
  }
  const t0 = Date.now();
  const half = await createCoinReader({ wallets, rpc: (c) => RPC[c] || null, timeoutMs: 150, fetchImpl: (u, i) => (u === RPC[BASE] ? new Promise(() => {}) : answer(u, i)) })([coin(BASE), coin(SOLANA)]);
  ok(half[0] === null && half[1] === 7001n && Date.now() - t0 < 1500, "a read that never answers ends at the limit, and the other one counts");
  ok(pickCovered([{ caip: BASE, asset: COIN[BASE], amount: "1", usd: 1 }], undefined).short === false, "no balances at all is not short");
}

// ---- 4) the catalog's x402 client --------------------------------------------
{
  const { withCoveredNetwork } = walletBalance;
  const both = { evm: true, solana: true };
  const canRead = (c) => c === BASE || c === SOLANA;
  const run = async (accepts, held, o = {}) => {
    const passed = []; let short = null, covers = null, readCount = 0, error = null;
    const client = { createPaymentPayload: async (pr) => { passed.push(pr.accepts.map((a) => a.network)); return {}; } };
    withCoveredNetwork(client, { wallets: both, canRead, read: async (os) => { readCount++; return os.map((x) => held[x.caip] ?? null); }, onShort: (rows) => { short = rows; }, onCovers: (c) => { covers = c; }, ...o });
    try { await client.createPaymentPayload({ x402Version: 2, accepts }); } catch (e) { error = e; }
    return { passed, short, covers, readCount, error };
  };
  const three = [accept(BASE, 10000), accept(POLYGON, 10000), accept(SOLANA, 10000)];
  let r = await run(three, { [BASE]: 0n, [SOLANA]: P });
  ok(r.passed[0].join() === SOLANA && r.passed.length === 1, `nothing on Base and USDC on Solana: paid on Solana (${r.passed})`);
  r = await run(three, { [BASE]: P, [SOLANA]: P });
  ok(r.passed[0].join() === BASE, "both hold it: Base");
  r = await run([three[0], three[2]], { [BASE]: P, [SOLANA]: P }, { prefs: [] });
  ok(r.passed[0].join() === BASE, "Base first on a tie");
  r = await run([three[2], three[0]], { [BASE]: P, [SOLANA]: P }, { prefs: [SOLANA, BASE] });
  ok(r.passed[0].join() === SOLANA, "the user's own network order stands");
  r = await run(three, { [BASE]: 0n, [SOLANA]: 0n });
  ok(r.passed[0].join() === POLYGON && !r.short, "none covered and one unknown: the unknown one, never one read as short");
  r = await run(three, {});
  ok(r.passed[0].join() === BASE, "nothing read: Base first, as before");
  r = await run([three[0], three[2]], { [BASE]: 0n, [SOLANA]: 9000n });
  ok(r.passed.length === 0 && r.short.length === 2 && /USDC on Solana asks \$0\.01, holds \$0\.009, \$0\.001 short/.test(r.error.message), `every one read and short: nothing signed (${r.error?.message})`);
  // The price goes before the balance, and before the user's own order.
  const cheapArb = [accept(ARBITRUM, 10000), accept(BASE, 400000), accept(SOLANA, 400000)];
  r = await run(cheapArb, { [BASE]: 5_000_000n });
  ok(r.passed[0].join() === ARBITRUM && r.covers?.caip === BASE && r.covers.usd === 0.4, `a cheaper unread option goes before a dearer covered one, which is named (${r.passed})`);
  r = await run([accept(SOLANA, 20000), accept(BASE, 10000)], { [BASE]: P, [SOLANA]: 20000n }, { prefs: [SOLANA, BASE] });
  ok(r.passed[0].join() === BASE, "the user's order decides among equal prices only");
  r = await run([accept(BASE, 400000), accept(ARBITRUM, 10000)], {}, { wallets: { evm: true, solana: false } });
  ok(r.readCount === 0 && r.passed[0].join() === [ARBITRUM, BASE].join(), "with nothing to read by, the cheapest option leads");
  r = await run(three, { [BASE]: P }, { allowance: () => 0.005 });
  ok(r.readCount === 0 && r.passed[0].length === 3, "every option over the caps: nothing is read, and the signing guard refuses");
  r = await run([three[0], three[1]], { [BASE]: 0n });
  ok(r.readCount === 0 && r.passed[0].length === 2, "one readable network leaves nothing to choose by balance: no read");
  r = await run(three, { [BASE]: 0n, [SOLANA]: P }, { wallets: { evm: true, solana: false } });
  ok(r.readCount === 0 && r.passed[0].length === 3, "a network whose key is not set is not read for");
}

for (const s of [seller, service, rpc]) { s.closeAllConnections?.(); s.close(); }
for (const d of dirs) rmSync(d, { recursive: true, force: true });
console.log(`a payment goes to a network that holds the coin ✓ (${pass} checks)`);
