#!/usr/bin/env node
// The Tempo gas sponsor's fee token (src/tempo-sponsor-fee-token.js): the
// token the low-water alarm and the per-call reserve read is the one the
// installed mppx will actually make the sponsor pay with. Each case runs
// mppx's own resolveFeeToken (the call its subscription and charge servers
// make, over defaultFeeTokens) against a stub chain, and our
// readSponsorPayingToken against the same chain, and holds the two equal: an
// mppx release that reorders the fee tokens fails here before the alarm
// watches the wrong wallet balance. Offline.
//
//   node scripts/test-tempo-sponsor-fee-token.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { createClient, http } from "viem";
import { tempo as tempoChain } from "viem/tempo/chains";
import { privateKeyToAccount } from "viem/accounts";
import { TEMPO_OUSD_ADDRESS, TEMPO_PATH_USD_ADDRESS, TEMPO_USDC_E_ADDRESS } from "../src/tempo-currencies.js";
import { SPONSOR_FEE_BUDGET_FLOOR_USD, SPONSOR_FEE_TOKEN_ORDER, TEMPO_FEE_MANAGER_ADDRESS, readSponsorPayingToken, sponsorPayingToken } from "../src/tempo-sponsor-fee-token.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const mppxFeeToken = await import(new URL("../node_modules/mppx/dist/tempo/internal/fee-token.js", import.meta.url).href);
const lc = (a) => String(a).toLowerCase();

// The stub chain: each token's balance for the sponsor, and its fee-token preference.
let chain = { balances: {}, pref: null, failToken: null };
const rpc = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const calls = [].concat(JSON.parse(body));
    const answers = calls.map((j) => {
      let result = "0x";
      if (j.method === "eth_chainId") result = "0x1079";
      else if (j.method === "eth_call") {
        const to = lc(j.params?.[0]?.to);
        if (chain.failToken && to === lc(chain.failToken)) return { jsonrpc: "2.0", id: j.id, error: { code: -32000, message: "stub read failure" } };
        if (to === lc(TEMPO_FEE_MANAGER_ADDRESS)) result = "0x" + (chain.pref ? lc(chain.pref).slice(2) : "").padStart(64, "0");
        else result = "0x" + BigInt(chain.balances[to] ?? 0).toString(16).padStart(64, "0");
      }
      return { jsonrpc: "2.0", id: j.id, result };
    });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(JSON.parse(body)) ? answers : answers[0]));
  });
});
await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
const RPC = `http://127.0.0.1:${rpc.address().port}`;
const sponsor = privateKeyToAccount("0x" + "22".repeat(32));
// The client the subscription server builds: Tempo mainnet with no fee token of its own.
const client = createClient({ chain: tempoChain, transport: http(RPC) });
const allowed = mppxFeeToken.defaultFeeTokens(tempoChain.id);
// mppx passes over a token whose balance is under the send's fee budget
// (token units of 1e-6 USD); a sponsored send's fee is bounded at our floor.
const minBalance = BigInt(Math.round(SPONSOR_FEE_BUDGET_FLOOR_USD * 1e6));

const micro = (usd) => BigInt(Math.round(usd * 1e6));
async function both(name, balancesUsd, pref = null) {
  chain = { balances: Object.fromEntries(Object.entries(balancesUsd).map(([a, usd]) => [lc(a), micro(usd)])), pref, failToken: null };
  const theirs = await mppxFeeToken.resolveFeeToken({ account: sponsor.address, allowedTokens: allowed, candidateTokens: allowed, client, minBalance });
  const ours = await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC });
  ok(ours && !ours.none && lc(ours.address) === lc(theirs), `${name}: the alarm reads the token mppx pays with (mppx ${theirs}, ours ${ours?.label})`);
  return ours;
}

try {
  ok(SPONSOR_FEE_TOKEN_ORDER.length === 3 && allowed.every((a) => SPONSOR_FEE_TOKEN_ORDER.some((b) => lc(a) === lc(b))), `our list holds every fee token mppx allows a sponsor (${allowed.join(", ")})`);
  const pathOnly = await both("a sponsor holding only PathUSD", { [TEMPO_PATH_USD_ADDRESS]: 4 });
  ok(pathOnly?.label === "PathUSD" && pathOnly.usd === 4, "CONTROL: today's wallet (PathUSD only) is read as PathUSD with its balance");
  const withUsdc = await both("a sponsor that also holds USDC.e", { [TEMPO_PATH_USD_ADDRESS]: 4, [TEMPO_USDC_E_ADDRESS]: 0.5 });
  ok(withUsdc?.label === "USDC.e" && withUsdc.usd === 0.5, "a sponsor holding USDC.e pays in it, so the alarm reads USDC.e, not the PathUSD it was funded with");
  await both("a sponsor holding OUSD and PathUSD", { [TEMPO_PATH_USD_ADDRESS]: 4, [TEMPO_OUSD_ADDRESS]: 3 });
  await both("dust USDC.e under one send's budget", { [TEMPO_PATH_USD_ADDRESS]: 4, [TEMPO_USDC_E_ADDRESS]: 0.00001 });
  await both("USDC.e just over one send's budget", { [TEMPO_PATH_USD_ADDRESS]: 4, [TEMPO_USDC_E_ADDRESS]: 0.02 });
  const preferred = await both("an on-chain preference for PathUSD", { [TEMPO_PATH_USD_ADDRESS]: 4, [TEMPO_USDC_E_ADDRESS]: 5 }, TEMPO_PATH_USD_ADDRESS);
  ok(preferred?.label === "PathUSD", "the sponsor's own fee-token preference leads, as it does in mppx");

  chain = { balances: {}, pref: null, failToken: null };
  ok((await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }))?.none === true, "an empty sponsor reads none (the alarm says low)");
  chain = { balances: { [lc(TEMPO_PATH_USD_ADDRESS)]: micro(4) }, pref: null, failToken: TEMPO_USDC_E_ADDRESS };
  ok(await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }) === null, "a balance read that fails ahead of the answer leaves it unknown, never ok");
  chain = { balances: {}, pref: null, failToken: TEMPO_FEE_MANAGER_ADDRESS };
  ok(await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }) === null, "an unread preference leaves it unknown");

  const m = (o) => new Map(Object.entries(o).map(([a, v]) => [lc(a), v]));
  ok(sponsorPayingToken(m({ [TEMPO_USDC_E_ADDRESS]: 0, [TEMPO_OUSD_ADDRESS]: 0, [TEMPO_PATH_USD_ADDRESS]: 2 }))?.label === "PathUSD", "the pure rule: the first token that covers a send");
  ok(sponsorPayingToken(m({ [TEMPO_USDC_E_ADDRESS]: 0, [TEMPO_OUSD_ADDRESS]: 0, [TEMPO_PATH_USD_ADDRESS]: 2 }), "0x" + "99".repeat(20))?.label === "PathUSD", "a preference mppx does not allow is passed over");
} finally {
  rpc.close();
}
console.log(`\ntest-tempo-sponsor-fee-token: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
