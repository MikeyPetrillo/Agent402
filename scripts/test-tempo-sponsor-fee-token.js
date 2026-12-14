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
import { readFileSync } from "node:fs";
import { SPONSOR_FEE_BUDGET_FLOOR_USD, SPONSOR_FEE_TOKEN_ORDER, TEMPO_FEE_MANAGER_ADDRESS, SPONSOR_READ_TTL_MS, readSponsorFeeTokens, readSponsorPayingToken, resetSponsorReadCache, selfPaidFeeToken, sponsorDrawableUsd, sponsorPayingToken, sponsorTokenUsd } from "../src/tempo-sponsor-fee-token.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const mppxFeeToken = await import(new URL("../node_modules/mppx/dist/tempo/internal/fee-token.js", import.meta.url).href);
const lc = (a) => String(a).toLowerCase();

// The stub chain: each token's balance for the sponsor, and its fee-token preference.
let chain = { balances: {}, pref: null, failToken: null };
let rpcCalls = 0;
const rpc = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const calls = [].concat(JSON.parse(body));
    rpcCalls += calls.length;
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
  const ours = await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 });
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
  ok((await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 }))?.none === true, "an empty sponsor reads none (the alarm says low)");
  chain = { balances: { [lc(TEMPO_PATH_USD_ADDRESS)]: micro(4) }, pref: null, failToken: TEMPO_USDC_E_ADDRESS };
  ok(await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 }) === null, "a balance read that fails ahead of the answer leaves it unknown, never ok");
  chain = { balances: {}, pref: null, failToken: TEMPO_FEE_MANAGER_ADDRESS };
  ok(await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 }) === null, "an unread preference leaves it unknown");

  // What the low word and the reserve hold: the total mppx can draw, not the paying token.
  const dust = await both("two cents of USDC.e beside $4 of PathUSD", { [TEMPO_PATH_USD_ADDRESS]: 4, [TEMPO_USDC_E_ADDRESS]: 0.02 });
  ok(dust?.label === "USDC.e" && dust.usd === 0.02 && dust.totalUsd === 4.02 && sponsorDrawableUsd(dust, 2) === 4.02, `dust of the paying token: the asset is USDC.e, the drawable total is $4.02, over a $2 reserve (${JSON.stringify(dust)})`);
  const tiny = await both("a token under one send's budget is not counted", { [TEMPO_PATH_USD_ADDRESS]: 4, [TEMPO_OUSD_ADDRESS]: 0.005 });
  ok(tiny?.totalUsd === 4, "a balance under one send's budget adds nothing mppx can draw");
  const low = await both("CONTROL: really low across both", { [TEMPO_PATH_USD_ADDRESS]: 0.1, [TEMPO_USDC_E_ADDRESS]: 0.05 });
  ok(sponsorDrawableUsd(low, 0.25) === 0.15 && sponsorDrawableUsd(low, 0.25) < 0.25, "CONTROL: a wallet that is low in all is still under the line");
  chain = { balances: {}, pref: null, failToken: null };
  ok(sponsorDrawableUsd(await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 }), 0.25) === 0, "an empty sponsor draws nothing");
  chain = { balances: { [lc(TEMPO_USDC_E_ADDRESS)]: micro(5) }, pref: null, failToken: TEMPO_PATH_USD_ADDRESS };
  const partial = await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 });
  ok(partial?.totalComplete === false && sponsorDrawableUsd(partial, 2) === 5 && sponsorDrawableUsd(partial, 10) === null, "an unread balance: the read total answers only when it already clears the line, else unknown");

  // The charge rail pins its fee token to PathUSD, so its reserve reads
  // PathUSD alone from the same read (src/tempo-charge-sponsor.js).
  chain = { balances: { [lc(TEMPO_PATH_USD_ADDRESS)]: micro(1), [lc(TEMPO_USDC_E_ADDRESS)]: micro(50), [lc(TEMPO_OUSD_ADDRESS)]: micro(50) }, pref: null, failToken: null };
  const rich = await readSponsorFeeTokens(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 });
  ok(sponsorTokenUsd(rich, TEMPO_PATH_USD_ADDRESS) === 1 && rich.paying.totalUsd === 101, `PathUSD alone is $1 though the wallet draws $101 for subscriptions (${sponsorTokenUsd(rich, TEMPO_PATH_USD_ADDRESS)}, ${rich.paying.totalUsd})`);
  chain = { balances: { [lc(TEMPO_PATH_USD_ADDRESS)]: micro(0.005), [lc(TEMPO_USDC_E_ADDRESS)]: micro(50) }, pref: null, failToken: null };
  ok(sponsorTokenUsd(await readSponsorFeeTokens(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 }), TEMPO_PATH_USD_ADDRESS) === 0, "PathUSD under one send's budget counts nothing");
  chain = { balances: { [lc(TEMPO_PATH_USD_ADDRESS)]: micro(3) }, pref: null, failToken: TEMPO_FEE_MANAGER_ADDRESS };
  const noPref = await readSponsorFeeTokens(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 });
  ok(noPref?.paying === null && sponsorTokenUsd(noPref, TEMPO_PATH_USD_ADDRESS) === 3, "an unread preference leaves the paying token unknown, but not the pinned token's balance");
  chain = { balances: { [lc(TEMPO_USDC_E_ADDRESS)]: micro(50) }, pref: null, failToken: TEMPO_PATH_USD_ADDRESS };
  ok(sponsorTokenUsd(await readSponsorFeeTokens(sponsor.address, { TEMPO_RPC_URL: RPC }, { maxAgeMs: 0 }), TEMPO_PATH_USD_ADDRESS) === null, "an unread PathUSD balance is unknown, never the other tokens' total");
  ok(sponsorTokenUsd(null, TEMPO_PATH_USD_ADDRESS) === null, "no read: unknown");
  // A self-paid send that names no fee token (the session operator's settle and close).
  ok(selfPaidFeeToken(null) === lc(TEMPO_PATH_USD_ADDRESS) && selfPaidFeeToken("0x" + "0".repeat(40)) === lc(TEMPO_PATH_USD_ADDRESS), "no preference: PathUSD");
  ok(selfPaidFeeToken(TEMPO_USDC_E_ADDRESS) === lc(TEMPO_USDC_E_ADDRESS), "CONTROL: a set preference is the token");
  // The pin and the resolver, held to the installed mppx and our method: if
  // either moves, the charge reserve's token set must be read again.
  const mppxCharge = readFileSync(new URL("../node_modules/mppx/dist/tempo/server/Charge.js", import.meta.url), "utf8");
  const mppxSub = readFileSync(new URL("../node_modules/mppx/dist/tempo/server/Subscription.js", import.meta.url), "utf8");
  const ours = readFileSync(new URL("../src/mpp-tempo.js", import.meta.url), "utf8");
  ok(/feeToken: configuredFeeToken/.test(mppxCharge) && /const feeToken = configuredFeeToken \?\?/.test(mppxCharge), "mppx's charge method uses a configured fee token as given");
  ok(!/feeToken: configuredFeeToken/.test(mppxSub) && /resolveFeeToken\(\{/.test(mppxSub), "mppx's subscription method takes no fee token and resolves among the allowed ones");
  ok(/PATH_USD_ADDRESS as SPONSOR_FEE_TOKEN \}/.test(ours) && /feePayer: acct,[\s\S]{0,120}feeToken: SPONSOR_FEE_TOKEN,/.test(ours), "our sponsored charge method pins PathUSD");

  // One read is kept for SPONSOR_READ_TTL_MS: the public status surface asks on every hit.
  resetSponsorReadCache();
  chain = { balances: { [lc(TEMPO_PATH_USD_ADDRESS)]: micro(4) }, pref: null, failToken: null };
  const t0 = Date.now();
  rpcCalls = 0;
  const [r1, r2] = await Promise.all([readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { now: t0 }), readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { now: t0 })]);
  const first = rpcCalls;
  const r3 = await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { now: t0 + SPONSOR_READ_TTL_MS - 1000 });
  ok(first === 4 && rpcCalls === 4 && r1 === r2 && r2 === r3 && r3?.usd === 4, `two callers at once and a third inside the window share one read of four calls (${first}, then ${rpcCalls})`);
  chain.balances[lc(TEMPO_PATH_USD_ADDRESS)] = micro(1);
  const r4 = await readSponsorPayingToken(sponsor.address, { TEMPO_RPC_URL: RPC }, { now: Date.now() + SPONSOR_READ_TTL_MS + 1000 });
  ok(rpcCalls === 8 && r4?.usd === 1, "CONTROL: past the window the next caller reads the chain again");
  resetSponsorReadCache();

  const m = (o) => new Map(Object.entries(o).map(([a, v]) => [lc(a), v]));
  ok(sponsorPayingToken(m({ [TEMPO_USDC_E_ADDRESS]: 0, [TEMPO_OUSD_ADDRESS]: 0, [TEMPO_PATH_USD_ADDRESS]: 2 }))?.label === "PathUSD", "the pure rule: the first token that covers a send");
  ok(sponsorPayingToken(m({ [TEMPO_USDC_E_ADDRESS]: 0, [TEMPO_OUSD_ADDRESS]: 0, [TEMPO_PATH_USD_ADDRESS]: 2 }), "0x" + "99".repeat(20))?.label === "PathUSD", "a preference mppx does not allow is passed over");
} finally {
  rpc.close();
}
console.log(`\ntest-tempo-sponsor-fee-token: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
