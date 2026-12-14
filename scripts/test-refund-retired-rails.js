#!/usr/bin/env node
// A past sale on a retired rail (src/rails.js RETIRED_RAILS: OP Mainnet, Avalanche
// C-Chain, Sei) stays refundable after the rail left the live 402.
//
//   node scripts/test-refund-retired-rails.js      (offline: a local RPC stub only)
//
// The refund job reads payTo and the asset from our own live 402, which no
// longer carries those networks. Pinned here:
//   - the job's accepts gain each retired rail with the EVM rails' one
//     receiving wallet (Base's live payTo) and the rail's USDC from the pinned
//     domain table; a live accept is never replaced;
//   - for a seeded owed row on each of the three chains: the dry run plans it
//     as a send, the inbound proof passes on a stubbed on-chain read of a
//     transfer of that chain's USDC into the treasury, and the prepared
//     refund is a transfer of that USDC, for the debt, to the payer;
//   - controls: a network that is neither live nor retired still has no
//     payTo (the proof holds it) and no asset (the transfer refuses before any
//     claim), and with no Base payTo no retired accept is made up.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { readFileSync } from "node:fs";

process.env.AGENT402_OPERATOR_TOKEN ||= "test-operator-token";
const rr = await import("./refund-run.js");
const { withRetiredRails, ourPayToSet, prepareEvm, planRefunds, familyOf } = rr;
const { verifyInboundPayment } = await import("../src/payment-verify.js");
const { RETIRED_RAILS } = await import("../src/rails.js");
const { USDC_DOMAIN_BY_NETWORK } = await import("../src/evm-usdc-domain.js");
const { decodeFunctionData } = await import("viem");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const TREASURY = "0x1111111111111111111111111111111111111111";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BUYER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topic = (a) => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
const amt = (v) => `0x${BigInt(v).toString(16).padStart(64, "0")}`;
const hex64 = (c) => `0x${c.repeat(64)}`;
const UNKNOWN = "eip155:999999";

// The live 402 as the job reads it today: Base, and no retired rail.
const LIVE = { "eip155:8453": { scheme: "exact", network: "eip155:8453", payTo: TREASURY, asset: BASE_USDC } };
const accepts = withRetiredRails(LIVE);
const payToSets = ourPayToSet(accepts, {});

// ---- 1. the accepts the job builds --------------------------------------------
ok(RETIRED_RAILS.length === 3, `three retired rails (${RETIRED_RAILS.map((r) => r.caip2).join(", ")})`);
for (const r of RETIRED_RAILS) {
  const a = accepts[r.caip2];
  ok(a && a.payTo === TREASURY && a.asset === USDC_DOMAIN_BY_NETWORK[r.caip2].asset && /^0x[0-9a-fA-F]{40}$/.test(a.asset), `${r.name}: the treasury and the pinned USDC (${a?.asset})`);
  ok([...(payToSets.get(r.caip2) || [])].includes(TREASURY), `${r.name}: the treasury is in the payTo set the proof reads`);
}
ok(accepts["eip155:8453"] === LIVE["eip155:8453"], "the live Base accept is kept as it was");
const liveOp = withRetiredRails({ ...LIVE, "eip155:10": { network: "eip155:10", payTo: "0x2222222222222222222222222222222222222222", asset: "0x" + "33".repeat(20) } });
ok(liveOp["eip155:10"].asset === "0x" + "33".repeat(20), "a network the live 402 still carries keeps its live accept");
ok(!accepts[UNKNOWN], "control: a network neither live nor retired gets no accept");
const noBase = withRetiredRails({ "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": { payTo: "So1ana" } });
ok(RETIRED_RAILS.every((r) => !noBase[r.caip2]), "control: with no Base payTo no retired accept is made up");
const src = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
ok(/return withRetiredRails\(byNet\);\n\}/.test(src), "the job's live accepts go through withRetiredRails");

// ---- 2. a stub RPC: a receipt of each chain's USDC into the treasury ---------
const reads = [];
const server = http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => {
    const net = decodeURIComponent(req.url.slice(1));
    const { method, id } = JSON.parse(b || "{}");
    reads.push(`${net}:${method}`);
    const reply = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id, ...body })); };
    const asset = USDC_DOMAIN_BY_NETWORK[net]?.asset || "0x" + "44".repeat(20);
    if (method === "eth_getTransactionReceipt") return reply({ result: { status: "0x1", logs: [{ address: asset, topics: [TRANSFER, topic(BUYER), topic(TREASURY)], data: amt(10_000) }] } });
    if (method === "eth_call") return reply({ result: amt(6) });
    reply({ error: { code: -32601, message: "not in stub" } });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const rpcFor = (n) => [`http://127.0.0.1:${server.address().port}/${encodeURIComponent(n)}`];
const verify = (network) => verifyInboundPayment({
  network, payer: BUYER, amountUsd: 0.01, tx: hex64("e"), createdAt: Date.now() - 60_000,
  acceptsFor: (n) => accepts[n], payToSetFor: (n) => payToSets.get(n) || [], rpcFor, pause: async () => {},
});
const fakeClient = { readContract: async () => 6, estimateGas: async () => 60_000n, estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000_000n }), getBalance: async () => 10n ** 18n };
const clientFor = async () => ({ client: fakeClient, account: { address: "0x" + "55".repeat(20) } });

try {
  // ---- 3. a seeded owed row on each retired chain -------------------------------
  const rows = RETIRED_RAILS.map((r, i) => ({ id: 10 + i, slug: "hash", network: r.caip2, payer: BUYER, priceUsd: 0.01, evidence: hex64(String(i + 1)), status: "owed", synthetic: 0, createdAt: Date.now() - 60_000, httpStatus: 500 }));
  const plan = planRefunds([...rows, { id: 99, slug: "hash", network: UNKNOWN, payer: BUYER, priceUsd: 0.01, evidence: hex64("9"), status: "owed", synthetic: 0, createdAt: Date.now() - 60_000, httpStatus: 500 }],
    { senders: { evm: true }, maxEachUsd: 0.25, maxTotalUsd: 2, maxPerPayerUsd: 0.5 });
  for (const r of RETIRED_RAILS) ok(plan.send.some((x) => x.network === r.caip2) && familyOf(r.caip2) === "evm", `${r.name}: the dry run plans its owed row as an EVM send`);
  for (const [i, r] of RETIRED_RAILS.entries()) {
    const v = await verify(r.caip2);
    ok(v.verified === true, `${r.name}: the inbound proof passes on the stubbed on-chain read (${v.reason || "verified"})`);
    const prep = await prepareEvm(rows[i], accepts[r.caip2], { clientFor });
    const call = decodeFunctionData({ abi: [{ type: "function", name: "transfer", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }], data: prep.data.slice(0, 2 + 8 + 128) });
    ok(prep.token === USDC_DOMAIN_BY_NETWORK[r.caip2].asset && prep.amount === 10_000n && call.functionName === "transfer" && String(call.args[0]).toLowerCase() === BUYER && call.args[1] === 10_000n,
      `${r.name}: the prepared refund transfers 10000 units of its USDC to the payer`);
  }
  // ---- 4. controls: an unknown network is still refused --------------------------
  const unknown = await verify(UNKNOWN);
  ok(unknown.verified === false && /no live payTo/.test(unknown.reason || ""), `control: an unknown network's proof holds (${unknown.reason})`);
  let refused = null;
  try { await prepareEvm({ ...rows[0], network: UNKNOWN }, accepts[UNKNOWN], { clientFor }); } catch (e) { refused = e; }
  ok(refused && /no ERC-20 asset/.test(refused.message) && /nothing was claimed or sent/.test(refused.message), "control: an unknown network's transfer is refused before any claim");
  const wrongAsset = await verifyInboundPayment({
    network: "eip155:10", payer: BUYER, amountUsd: 0.01, tx: hex64("e"), createdAt: Date.now() - 60_000,
    acceptsFor: () => ({ ...accepts["eip155:10"], asset: "0x" + "66".repeat(20) }), payToSetFor: (n) => payToSets.get(n) || [], rpcFor, pause: async () => {},
  });
  ok(wrongAsset.verified === false, "control: a transfer of another token is not proof on a retired chain either");
} finally {
  server.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
