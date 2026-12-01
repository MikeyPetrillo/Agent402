// The router's chain join reads further down the same merchant ranking the
// published top twelve come from, under the same evidence rules (offline).
//
//   1. merchantsQuery takes a row limit (default 12, clamped to 1..2000), our
//      own wallets still left out; chainJoinMerchantLimit reads
//      SOR_CHAIN_JOIN_MERCHANTS (default 500, at least 12, at most 2000).
//   2. The snapshot builder runs ONE merchant query at that limit, publishes
//      twelve rows as topMerchants and keeps the rest off the snapshot: the
//      chain-join rows ride a symbol key, so JSON.stringify of the snapshot
//      (the public /api/x402-economy answer) never carries them.
//   3. A crawled origin whose own Base payTo is merchant 13 clears the
//      settlement floor through the join (it did not with the top twelve
//      alone), and the same rules still hold: a payTo two origins share
//      credits neither, and a wallet with too few distinct payers does not
//      pass the router's gate.
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
import { merchantsQuery, chainJoinMerchantLimit, chainJoinMerchants, __snapshotWithChainJoinRows, TOP_MERCHANTS_PUBLISHED, CHAIN_JOIN_MERCHANTS_DEFAULT } from "../src/x402-economy.js";
import { provenByChain, meetsRouterGate } from "../src/settlement-proof.js";
import { OUR_EVM_WALLETS } from "../src/revenue-live.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// 1. The query and the limit.
{
  const lim = (sql) => Number((/LIMIT (\d+)\s*$/.exec(sql) || [])[1]);
  ok(lim(merchantsQuery("2026-01-01 00:00:00")) === 12, "the default query still reads twelve rows");
  ok(lim(merchantsQuery("2026-01-01 00:00:00", { limit: 500 })) === 500 && lim(merchantsQuery("x", { limit: 99999 })) === 2000 && lim(merchantsQuery("x", { limit: "drop" })) === 12, "a limit is honored, capped at 2000, and a bad one reads as twelve");
  ok([...OUR_EVM_WALLETS].every((w) => merchantsQuery("x", { limit: 500 }).includes(`'${w}'`)), "our own wallets are still left out at any limit");
  ok(chainJoinMerchantLimit({}) === CHAIN_JOIN_MERCHANTS_DEFAULT && CHAIN_JOIN_MERCHANTS_DEFAULT === 500, "SOR_CHAIN_JOIN_MERCHANTS unset reads 500");
  ok(chainJoinMerchantLimit({ SOR_CHAIN_JOIN_MERCHANTS: "3" }) === 12 && chainJoinMerchantLimit({ SOR_CHAIN_JOIN_MERCHANTS: "9000" }) === 2000 && chainJoinMerchantLimit({ SOR_CHAIN_JOIN_MERCHANTS: "250" }) === 250 && chainJoinMerchantLimit({ SOR_CHAIN_JOIN_MERCHANTS: "off" }) === 500, "the setting is clamped to 12..2000; a value that is not a number reads the default");
}

// 2. The builder: one query, twelve published, the rest held off the snapshot.
{
  const econ = readFileSync(new URL("../src/x402-economy.js", import.meta.url), "utf8");
  const build = econ.slice(econ.indexOf("async function buildEconomySnapshot("), econ.indexOf("function startEconomyRefresh("));
  ok((build.match(/merchantsQuery\(/g) || []).length === 1 && /merchantsQuery\(utcStamp\(7 \* DAY_MS\), \{ limit: chainJoinMerchantLimit\(\) \}\)/.test(build), "the builder runs one merchant query, at the chain-join limit");
  ok(/out\.topMerchants = rows\.slice\(0, TOP_MERCHANTS_PUBLISHED\)/.test(build) && TOP_MERCHANTS_PUBLISHED === 12, "it publishes twelve rows as topMerchants");
  const rows = Array.from({ length: 40 }, (_, i) => ({ merchant: `0x${String(i + 1).padStart(40, "0")}`, payments: 1000 - i, payers: 10, volumeUsd: 1 }));
  const snap = __snapshotWithChainJoinRows({ spec: "s", topMerchants: rows.slice(0, 12) }, rows);
  const text = JSON.stringify(snap);
  ok(chainJoinMerchants(snap).length === 40 && !text.includes(rows[12].merchant) && text.includes(rows[11].merchant), "the chain-join rows are read by the router and never serialized with the snapshot");
  ok(chainJoinMerchants({ topMerchants: rows.slice(0, 12) }).length === 12 && chainJoinMerchants(null).length === 0, "a snapshot without them falls back to the published twelve, and none to nothing");
}

// 3. The widening, under the same rules.
{
  const W = (n) => `0x${String(n).padStart(40, "0")}`;
  const ranking = Array.from({ length: 20 }, (_, i) => ({ merchant: W(i + 1), payments: 900 - i * 10, payers: 8, volumeUsd: 5 }));
  ranking[12] = { merchant: W(13), payments: 60, payers: 5, volumeUsd: 1 };     // rank 13: clears the floor on its own
  ranking[13] = { merchant: W(14), payments: 70, payers: 2, volumeUsd: 1 };     // rank 14: too few distinct payers
  ranking[14] = { merchant: W(15), payments: 80, payers: 9, volumeUsd: 1 };     // rank 15: a payTo two origins share
  const seller = (origin, payTo) => ({ origin, payToByNetwork: { "eip155:8453": payTo } });
  const sellers = [seller("https://thirteen.example", W(13)), seller("https://fourteen.example", W(14)), seller("https://a.example", W(15)), seller("https://b.example", W(15))];
  const top12 = provenByChain({ sellers, merchants: ranking.slice(0, 12) });
  const wide = provenByChain({ sellers, merchants: chainJoinMerchants(__snapshotWithChainJoinRows({ topMerchants: ranking.slice(0, 12) }, ranking)) });
  ok(!top12.has("https://thirteen.example"), "control: with the published twelve alone, rank 13 has no chain evidence");
  const t = wide.get("https://thirteen.example");
  ok(t?.settled === 60 && t.payers === 5 && t.payTo === W(13) && meetsRouterGate({ settled: t.settled, payers: t.payers }).ok, `read further down, rank 13 is credited at its own payTo and clears the router's gate (${JSON.stringify(t)})`);
  const f = wide.get("https://fourteen.example");
  ok(f && !meetsRouterGate({ settled: f.settled, payers: f.payers }).ok, "a wallet with too few distinct payers is credited and still fails the gate");
  ok(!wide.has("https://a.example") && !wide.has("https://b.example"), "a payTo two origins share credits neither");
}

// 4. The measurement: counts per row limit from the two inputs, by the same rules.
{
  const { chainJoinEffect } = await import("../src/settlement-proof.js");
  const { measureFixture } = await import("./chain-join-measure.js");
  const W = (n) => `0x${String(n).padStart(40, "0")}`;
  const ranking = Array.from({ length: 60 }, (_, i) => ({ merchant: W(i + 1), payments: 900 - i * 10, payers: 8, volumeUsd: 5 }));
  ranking[13] = { merchant: W(14), payments: 70, payers: 2, volumeUsd: 1 };   // credited, fails the gate (payers)
  const seller = (origin, payTo) => ({ origin, payToByNetwork: { "eip155:8453": payTo } });
  // One origin in the top twelve, three below it (one failing the gate), one shared pair, one at rank 55.
  const sellers = [seller("https://two.example", W(2)), seller("https://thirteen.example", W(13)), seller("https://fourteen.example", W(14)), seller("https://a.example", W(15)), seller("https://b.example", W(15)), seller("https://fiftyfive.example", W(55)), seller("https://absent.example", W(999))];
  const e = chainJoinEffect({ sellers, merchants: ranking });
  const step = (n) => e.steps.find((x) => x.limit === n);
  ok(e.rows === 60 && e.published === 12 && JSON.stringify(e.steps.map((x) => x.limit)) === "[12,50,60]", `the steps are the limits the list reaches, and the whole list (${JSON.stringify(e.steps.map((x) => x.limit))})`);
  ok(step(12).credited === 1 && step(12).passingGate === 1, "the published twelve credit the one origin among them");
  ok(step(50).credited === 3 && step(50).passingGate === 2, `fifty rows credit two more, one of which fails the gate; the shared address credits nobody (${JSON.stringify(step(50))})`);
  ok(step(60).credited === 4 && step(60).passingGate === 3 && e.addedPastPublished.credited === 3 && e.addedPastPublished.passingGate === 2, `the whole list adds three credited origins and two that pass the gate (${JSON.stringify(e.addedPastPublished)})`);
  ok(!/example|0x0/.test(JSON.stringify(e)), "the answer is counts only: no origin and no address");
  ok(JSON.stringify(measureFixture({ merchants: ranking, sellers })) === JSON.stringify(e) && measureFixture({ merchants: ranking, sellers }, [20]).steps.some((x) => x.limit === 20), "the offline script measures a saved copy of the two inputs the same way");
  let refused = false; try { measureFixture({ merchants: [] }); } catch { refused = true; }
  ok(refused && chainJoinEffect({ sellers: [], merchants: [] }).rows === 0 && chainJoinEffect({}).addedPastPublished.credited === 0, "a fixture missing an input is refused, and empty inputs measure zero");
  const srv4 = serverSource();
  const at4 = srv4.indexOf('app.get("/__operator/chain-join.json"');
  const body4 = srv4.slice(at4, at4 + 900);
  ok(at4 > 0 && /if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(body4) && /private, no-store/.test(body4) && !/runSql|x402EconomySnapshot\(/.test(body4), "the operator read is token-gated, never cached, and makes no query of its own");
}

// The server reads the join from the chain-join rows.
{
  const srv = serverSource();
  const at = srv.indexOf("function buildChainProven(");
  ok(/const merchants = chainJoinMerchants\(econ\);/.test(srv.slice(at, at + 400)), "the server's chain join reads chainJoinMerchants");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
