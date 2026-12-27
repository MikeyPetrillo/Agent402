#!/usr/bin/env node
// POST /api/batch on a paid-mode boot (x402 on Base, the keyed facilitator
// client and the query service answered by a loopback stand-in through
// scripts/lib/cdp-origin-preload.js, which refuses every other egress).
// The attacks from the settlement-accounting review, each with a control:
//
//   1. One signed authorization, nineteen valid SQL inputs and an empty one
//      last: refused 400 before any input runs (no query sent, nothing
//      settled). Control: the same inputs without the bad one run and settle.
//   2. The bad input passes every check and fails only when it runs (the
//      query service refuses it): the same credential sent again and again
//      runs at most COMPOSITE_GUARD_MAX_FAILS batches, then the buyer is
//      refused 429 before any input runs. Control: another wallet is served.
//   3. An own-origin-only tool (onramp-link) through the batch from another
//      site: refused, nothing minted.
//   4. testnet-fund (a faucet drip) through the batch: refused, nothing sent.
//   5. A payment too short-lived for the batch to settle: refused before any
//      input runs. Control: the same batch on 300 s runs and settles.
//   6. Batches that end unpaid reach the settle-first budget: from then on a
//      wallet that never settled is charged after its first input, once, and
//      served; a payment that does not settle runs no more; a batch that fails
//      after it was charged says so. Nobody is refused. Control: a wallet
//      that has paid is served first throughout.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { createHash, generateKeyPairSync } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const counts = { verifies: 0, settled: 0, sql: 0, onramp: 0, faucet: 0 };
const settledNonces = new Set();
let order = []; // the query and settle calls of one purchase, as they arrive
const cdp = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (s, o) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    let j = {}; try { j = body ? JSON.parse(body) : {}; } catch { j = {}; }
    const path = req.url.split("?")[0];
    const auth = j?.paymentPayload?.payload?.authorization || null;
    const reqAmt = j?.paymentRequirements?.amount;
    const payer = auth?.from || "0x0000000000000000000000000000000000000000";
    const covers = !!auth && /^0x[0-9a-f]{64}$/i.test(String(auth.nonce || "")) && reqAmt != null && BigInt(auth.value) >= BigInt(reqAmt);
    if (path === "/platform/v2/x402/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (path === "/platform/v2/x402/verify") { counts.verifies++; return reply(200, covers ? { isValid: true, payer } : { isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_value", payer }); }
    if (path === "/platform/v2/x402/settle") {
      const nonce = String(auth?.nonce || "").toLowerCase();
      order.push("settle");
      if (!covers || settledNonces.has(nonce) || /^0x0{30}dead/.test(payer)) return reply(200, { success: false, errorReason: "invalid", transaction: "", network: "eip155:8453", payer });
      settledNonces.add(nonce); counts.settled++;
      return reply(200, { success: true, transaction: `0x${createHash("sha256").update(nonce).digest("hex")}`, network: "eip155:8453", payer });
    }
    if (path === "/platform/v2/data/query/run") {
      counts.sql++; order.push("sql");
      if (/source_down/.test(String(j?.sql || ""))) return reply(503, { errorType: "internal_server_error", errorMessage: "unavailable" });
      if (/refused_column/.test(String(j?.sql || ""))) return reply(400, { errorType: "invalid_request", errorMessage: "Unknown column refused_column" });
      if (/slow_first/.test(String(j?.sql || ""))) return void setTimeout(() => reply(200, { result: [{ txs: 1 }] }), 7_000);
      return reply(200, { result: [{ txs: 1 }] });
    }
    if (path === "/platform/v2/onramp/sessions") { counts.onramp++; return reply(200, { session: { onrampUrl: `https://pay.example/onramp/${counts.onramp}` } }); }
    if (/\/faucet$/.test(path)) { counts.faucet++; return reply(200, { transactionHash: `0x${"ab".repeat(32)}` }); }
    if (path === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return reply(404, { errorMessage: "not stubbed" });
  });
});
await new Promise((r) => cdp.listen(0, "127.0.0.1", r));
const CDP_PORT = cdp.address().port;

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
let srv = null;
const OPERATOR = "batch-paid-guard-operator-token-0123456789abcdef";
try {
  srv = await bootServer({
    args: ["--import", "./scripts/lib/cdp-origin-preload.js", "--import", "./scripts/lib/ours-busy-preload.js"], stores: "batch-paid-guard", readyPath: "/health", timeoutMs: 180_000,
    env: {
      FREE_MODE: "", NODE_ENV: "", CDP_ORIGIN_STUB: "1", CDP_ORIGIN_STUB_PORT: String(CDP_PORT),
      CDP_API_KEY_ID: "organizations/test/apiKeys/test", CDP_API_KEY_SECRET: privateKey.export({ type: "pkcs8", format: "pem" }),
      CDP_FACILITATOR_URL: "", FACILITATOR_URL: "", SOLANA_FACILITATOR_URL: "", PAYAI_FACILITATOR_URL: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", PAYMENT_SETTLE_FALLBACK: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      AGENT402_BASE_RPC: `http://127.0.0.1:${CDP_PORT}/rpc`, MPP_SECRET_KEY: "", CIRCLE_FACILITATOR_API_KEY: "", FIRST_CALL_ALLOWANCE: "",
      UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: "", REDIS_URL: "", STATE_DATABASE_URL: "", REFERRAL_SLUGS: "",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", FACILITATOR_GAS_CHECK: "off",
      RATE_LIMIT_REPLICAS: "1", STRIPE_SECRET_KEY: "", OPENROUTER_API_KEY: "", RECEIPT_SIGNING_KEY: "", POSTHOG_API_KEY: "",
      SOLANA_LEADERBOARD: "off", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "3600000", STATS_ALLOW_EPHEMERAL: "true",
      AGENT402_OPERATOR_TOKEN: OPERATOR, BATCH_JOBS: "on", COMPOSITE_GUARD_MAX_FAILS: "3", GATEWAY_SETTLE_FIRST: "", GATEWAY_SETTLE_FIRST_BUDGET_USD: "1.5",
    },
  });
  const B = srv.url;
  let nonceN = Math.floor(Math.random() * 1e9);
  const freshNonce = () => `0x${(++nonceN).toString(16).padStart(64, "0")}`;
  const offer = async (body, headers = {}) => {
    const r = await fetch(`${B}/api/batch`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    const pr = r.headers.get("payment-required");
    const req402 = pr ? JSON.parse(Buffer.from(pr, "base64").toString("utf8")) : null;
    await r.text();
    return { status: r.status, accept: (req402?.accepts || []).find((a) => a.network === "eip155:8453" && a.scheme === "exact") || null };
  };
  const credential = (accept, nonce, from, validBefore = "9999999999") => Buffer.from(JSON.stringify({
    x402Version: 2, resource: accept.resource, accepted: accept,
    payload: { signature: `0x${"11".repeat(65)}`, authorization: { from, to: accept.payTo, value: accept.amount, validAfter: "0", validBefore, nonce } },
  })).toString("base64");
  const pay = (cred, body, headers = {}) => fetch(`${B}/api/batch`, { method: "POST", headers: { "content-type": "application/json", "payment-signature": cred, ...headers }, body });
  const ATTACKER = "0x00000000000000000000000000000000000000a1";
  // The requirements a determined caller can sign for a batch the pre-payment
  // input check refuses unquoted: the batch's own, read from the 402 that
  // answers a payment signed for a valid batch, else the valid batch's.
  const requirementsFor = async (body, headers = {}) => {
    const unpaid = await offer(body, headers);
    if (unpaid.accept) return { accept: unpaid.accept, unpaid: unpaid.status };
    const valid = await offer(JSON.stringify({ slug: "onchain-sql-lean", inputs: [{ sql: "SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > 0 LIMIT 1" }] }));
    const own = await offer(body, { ...headers, "payment-signature": credential(valid.accept, `0x${"7".repeat(63)}${String(Date.now() % 10)}`, ATTACKER) });
    return { accept: own.accept || valid.accept, unpaid: unpaid.status };
  };
  const BUYER = "0x00000000000000000000000000000000000000b2";
  const sqlInputs = (n) => Array.from({ length: n }, (_, i) => ({ sql: `SELECT COUNT(*) AS txs FROM base.transactions WHERE block_number > ${i} LIMIT 1` }));

  // 1. The review's PoC: an empty query last.
  {
    const body = JSON.stringify({ slug: "onchain-sql-lean", inputs: [...sqlInputs(19), { sql: "" }] });
    // The bad batch is refused before any quote (the pre-payment input check).
    // The attacker gets its quote another way: a payment signed for a valid
    // batch, sent with the bad one, is answered 402 with the bad batch's own
    // requirements, and those are signed next.
    const unpaid = await offer(body);
    ok(unpaid.status === 400 && !unpaid.accept, `the bad batch is refused before any quote (${unpaid.status})`);
    const valid = await offer(JSON.stringify({ slug: "onchain-sql-lean", inputs: sqlInputs(20) }));
    ok(valid.status === 402 && valid.accept, `a valid batch of the same size is quoted (${valid.status})`);
    const q = await offer(body, { "payment-signature": credential(valid.accept, freshNonce(), ATTACKER) });
    ok(q.status === 402 && q.accept, `a payment signed for the valid batch, sent with the bad one, is answered its own requirements (${q.status})`);
    const cred = credential(q.accept, freshNonce(), ATTACKER);
    const sql0 = counts.sql, s0 = counts.settled;
    const statuses = [];
    for (let round = 0; round < 3; round++) { const r = await pay(cred, body); statuses.push(r.status); await r.text(); }
    ok(statuses.every((s) => s === 400) && counts.sql === sql0 && counts.settled === s0, `the attack: refused 400 before any input runs, three times (${statuses.join(",")}; ${counts.sql - sql0} queries sent, ${counts.settled - s0} settled)`);
  }
  // Control: the same valid inputs alone run and settle once.
  {
    const body = JSON.stringify({ slug: "onchain-sql-lean", inputs: sqlInputs(5) });
    const q = await offer(body);
    const sql0 = counts.sql, s0 = counts.settled;
    const r = await pay(credential(q.accept, freshNonce(), BUYER), body);
    const j = await r.json().catch(() => null);
    ok(r.status === 200 && j?.complete === true && counts.sql - sql0 === 5 && counts.settled - s0 === 1, `control: valid inputs all run and the batch settles once (${r.status}, ${counts.sql - sql0} queries, ${counts.settled - s0} settled)`);
  }
  // 2. The bad input fails only when it runs: the guard bounds the reuse.
  {
    const body = JSON.stringify({ slug: "onchain-sql-lean", inputs: [...sqlInputs(19), { sql: "SELECT refused_column FROM base.transactions LIMIT 1" }] });
    const q = await offer(body);
    const cred = credential(q.accept, freshNonce(), ATTACKER);
    const sql0 = counts.sql, s0 = counts.settled;
    const statuses = [];
    const perRound = [];
    for (let round = 0; round < 6; round++) {
      const before = counts.sql;
      const r = await pay(cred, body); statuses.push(r.status); await r.text();
      perRound.push(counts.sql - before);
    }
    const ran = statuses.filter((s) => s === 422).length;
    ok(ran <= 3 && statuses.slice(ran).every((s) => s === 429) && statuses.length - ran >= 3, `the same credential runs at most three failing batches, then is refused 429 (${statuses.join(",")})`);
    ok(perRound.slice(ran).every((n) => n === 0) && counts.sql - sql0 <= 3 * 20 && counts.settled === s0, `nothing runs once refused: at most the guard's bound of queries in all (${perRound.join(",")}; ${counts.sql - sql0} queries, nothing settled)`);
    const other = JSON.stringify({ slug: "onchain-sql-lean", inputs: sqlInputs(2) });
    const q2 = await offer(other);
    const r = await pay(credential(q2.accept, freshNonce(), BUYER), other);
    ok(r.status === 200, `control: another wallet's batch is served while the first is refused (${r.status})`);
    await r.text();
  }
  // 5. A payment that expires before a batch of several inputs could settle.
  {
    const soon = () => String(Math.floor(Date.now() / 1000) + 20);
    const body = JSON.stringify({ slug: "onchain-sql-lean", inputs: sqlInputs(20).map((x) => ({ sql: x.sql.replace("LIMIT 1", "LIMIT 2") })) });
    const q = await offer(body);
    const sql0 = counts.sql, s0 = counts.settled;
    const statuses = [];
    for (let i = 0; i < 5; i++) { const r = await pay(credential(q.accept, freshNonce(), `0x${"0".repeat(38)}c${i}`, soon()), body); const j = await r.json().catch(() => ({})); statuses.push(/Nothing was charged\./.test(j.error || "") && /sign a payment valid for 60 s or more/.test(j.error) && j.hint === "payment-expires-before-run" ? r.status : `${r.status} ${String(j.error || "").slice(0, 200)}`); }
    ok(statuses.every((s) => s === 422) && counts.sql === sql0 && counts.settled === s0, `refused before any input runs, whatever the wallet (${statuses.join(",")}; ${counts.sql - sql0} queries, ${counts.settled - s0} settled)`);
    const r = await pay(credential(q.accept, freshNonce(), BUYER, String(Math.floor(Date.now() / 1000) + 300)), body);
    await r.text();
    ok(r.status === 200 && counts.sql - sql0 === 20 && counts.settled - s0 === 1, `control: the same batch on a stock client's 300 s runs and settles (${r.status}, ${counts.sql - sql0} queries)`);
  }
  // 3. An own-origin-only tool through the batch, from another site.
  {
    const evil = { Origin: "https://other.example", "Sec-Fetch-Site": "cross-site" };
    const direct = await fetch(`${B}/api/onramp-link`, { method: "POST", headers: { "content-type": "application/json", ...evil }, body: JSON.stringify({ address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "base" }) });
    ok(direct.status === 403, `control: the tool's own route refuses another site (${direct.status})`);
    await direct.text();
    const body = JSON.stringify({ slug: "onramp-link", inputs: [{ address: "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0", network: "base", amount: "10" }] });
    const q = await requirementsFor(body, evil);
    ok(q.unpaid === 400 && q.accept, `the batch is refused before any quote (${q.unpaid})`);
    const o0 = counts.onramp, s0 = counts.settled;
    const r = await pay(credential(q.accept, freshNonce(), BUYER), body, evil);
    const j = await r.json().catch(() => ({}));
    ok(r.status === 400 && /cannot run as a batch/.test(j.error || "") && counts.onramp === o0 && counts.settled === s0, `the batch refuses it, nothing minted or settled (${r.status} ${String(j.error || "").slice(0, 80)})`);
  }
  // 4. A faucet drip through the batch.
  {
    const body = JSON.stringify({ slug: "testnet-fund", inputs: [{ address: "0x1111111111111111111111111111111111111111" }, { address: "not-an-address" }] });
    const q = await requirementsFor(body);
    ok(q.unpaid === 400 && q.accept, `the batch is refused before any quote (${q.unpaid})`);
    const f0 = counts.faucet, s0 = counts.settled;
    const r = await pay(credential(q.accept, freshNonce(), BUYER), body);
    const j = await r.json().catch(() => ({}));
    ok(r.status === 400 && /outlives/.test(j.error || "") && counts.faucet === f0 && counts.settled === s0, `testnet-fund is refused by the batch, nothing dripped (${r.status})`);
  }
  // 6. The settle-first budget, last: it stays spent for the rest of the boot.
  {
    const good = JSON.stringify({ slug: "onchain-sql-lean", inputs: sqlInputs(6) });
    const bad = JSON.stringify({ slug: "onchain-sql-lean", inputs: [...sqlInputs(19), { sql: "SELECT refused_column FROM base.transactions LIMIT 1" }] });
    const buy = async (body, from) => { const q = await offer(body); order = []; const cred = credential(q.accept, freshNonce(), from); const r = await pay(cred, body); return { cred, status: r.status, j: await r.json().catch(() => ({})), order: order.join() }; };
    // Charged before the rest ran: after one answer for a short batch, after three for a long one.
    const paidEarly = (order) => /^(sql,){1,5}settle/.test(order);
    const wallet = (n) => `0x${"0".repeat(36)}f${String(n).padStart(3, "0")}`;
    const meters = async () => { const s = (await (await fetch(`${B}/api/gateway-status`, { headers: { "X-Operator-Token": OPERATOR } })).json())?.settleFailures?.settleFirst; return { batch: s?.batchMeter?.unsettledUsd24h, run: s?.meter?.unsettledUsd24h }; };
    // What one purchase adds to the batch budget, in USD.
    const adds = async (fn) => { const was = (await meters()).batch; const r = await fn(); return { ...r, added: Math.round(((await meters()).batch - was) * 1e6) / 1e6 }; };
    const before = await adds(() => buy(good, wallet(0)));
    ok(before.added === 0, `a batch that settled adds nothing to the budget (${before.added})`);
    const down = JSON.stringify({ slug: "onchain-sql-lean", inputs: Array.from({ length: 6 }, (_, i) => ({ sql: `SELECT source_down FROM base.transactions WHERE block_number > ${i} LIMIT 1` })) });
    const outage = await adds(() => buy(down, wallet(60)));
    ok(outage.status >= 500 && outage.order.startsWith("sql") && outage.added === 0, `a source that is down adds nothing (${outage.status}; ${outage.added})`);
    const unpaid = await adds(() => buy(good, `0x${"0".repeat(30)}dead000002`));
    ok(unpaid.status === 402 && unpaid.order === "sql,sql,sql,sql,sql,sql,settle" && unpaid.added === 0.09, `a batch whose payment did not settle adds its six inputs once (${unpaid.status}; ${unpaid.added})`);
    ok(before.status === 200 && before.order === "sql,sql,sql,sql,sql,sql,settle", `under the budget a new wallet is served first and charged after (${before.status}; ${before.order})`);
    let first = null, n = 1;
    for (; n <= 12 && !first; n++) { const r = await buy(bad, wallet(n)); if (paidEarly(r.order)) first = r; else if (r.status !== 422) break; }
    ok(first && n > 2 && first.order.split(",").filter((x) => x === "settle").length === 1, `batches that end unpaid, each from a new wallet, reach the budget (after ${n - 2})`);
    ok(first?.status === 422 && first.j.charged === true && first.j.retry === "same-payment" && /a changed request needs a new payment/.test(first.j.error) && !/with the same payment/.test(first.j.error) && !/Nothing was charged/.test(JSON.stringify(first.j)), `a batch that fails after it was charged says so (${first?.status}, ${JSON.stringify(first?.j).slice(0, 1500)})`);
    ok((await meters()).run === 0, "unpaid batches leave the model and report budget untouched");
    const rerun = await adds(async () => { order = []; const r = await pay(first.cred, bad); return { status: r.status, j: await r.json().catch(() => ({})), order: order.join() }; });
    ok(rerun.status === 422 && !rerun.order.includes("settle") && rerun.added === 0.3, `the same request and payment again runs with no second charge, and is metered once (${rerun.status}; ${rerun.added})`);
    const repeat = [];
    for (let i = 0; i < 5; i++) { const r = await buy(bad, wallet(70)); repeat.push(`${r.status}${r.order ? (paidEarly(r.order) ? " charged first" : " ran") : ""}`); }
    ok(repeat[0] === "422 charged first" && repeat.slice(3).every((x) => x === "429"), `a wallet charged first meets the same per-buyer bound on batches its inputs fail (${repeat.join(", ")})`);
    // The first free rerun (a client sends it by itself) is not counted; the second is.
    const again = async (cred) => { const r = await pay(cred, bad); await r.text(); return r.status; };
    const one = await buy(bad, wallet(71)), reruns = [await again(one.cred), await again(one.cred)];
    const two = await buy(bad, wallet(71)), then = (await buy(good, wallet(71))).status;
    ok(one.status === 422 && reruns.join() === "422,422" && two.status === 422 && then === 429, `a failed batch counts once, its first free rerun never, its second as one more (${[one.status, ...reruns, two.status, then].join(", ")})`);
    // Reruns a source failed are not the buyer's doing either, and a rerun the block refuses is not used up.
    const late = JSON.stringify({ slug: "onchain-sql-lean", inputs: [...sqlInputs(3), { sql: "SELECT source_down FROM base.transactions LIMIT 1" }] });
    const again2 = async (cred, body) => { const r = await pay(cred, body); await r.text(); return r.status; };
    const sourceRuns = [];
    for (let i = 0; i < 3; i++) { const b = await buy(late, wallet(72)); sourceRuns.push(b.status, await again2(b.cred, late), await again2(b.cred, late)); }
    const afterSource = (await buy(good, wallet(72))).status;
    ok(sourceRuns.every((x) => x >= 500) && afterSource === 200, `reruns that the source failed do not block their buyer (${sourceRuns.join(",")}; then ${afterSource})`);
    let owed = null;
    for (let i = 0; i < 3; i++) owed = await buy(bad, wallet(73));
    const whileBlocked = [];
    for (let i = 0; i < 4; i++) whileBlocked.push(await again2(owed.cred, bad));
    ok(owed.status === 422 && owed.j.charged === true && whileBlocked.every((x) => x === 429), `a rerun the block refuses is not used up (${whileBlocked.join(",")})`);
    const s1 = counts.settled, lost = await adds(() => buy(down, wallet(61)));
    ok(lost.status >= 500 && !lost.order.includes("settle") && counts.settled === s1 && /Nothing was charged/.test(JSON.stringify(lost.j)), `a source that is down charges nobody first (${lost.status}; ${lost.order})`);
    const twenty = JSON.stringify({ slug: "onchain-sql-lean", inputs: sqlInputs(20) }), s2 = counts.settled;
    const q20 = await offer(twenty);
    const together = await Promise.all([80, 81, 82, 83, 84, 85].map(async (n) => { const r = await pay(credential(q20.accept, freshNonce(), wallet(n)), twenty); return { status: r.status, j: await r.json().catch(() => ({})) }; }));
    const served = together.filter((r) => r.status === 200).length;
    ok(served >= 1 && counts.settled - s2 === served && together.every((r) => r.status === 200 || (r.status === 503 && r.j.charged !== true && /Nothing was charged/.test(r.j.error))), `batches sent together past our query pace: none is charged and then refused for it (${together.map((r) => `${r.status}${r.j.charged ? " charged" : ""}`).join(", ")}; ${counts.settled - s2} settled)`);
    // Good batches a limit of ours refused never block their buyer.
    const crowd = async () => Promise.all([90, 91, 92, 93, 94].map(async (n) => { const r = await pay(credential(q20.accept, freshNonce(), wallet(n)), twenty); await r.text(); return r.status; }));
    const seen = [];
    for (let i = 0; i < 4; i++) seen.push(await crowd()); // past the block's three
    ok(seen.flat().filter((x) => x === 503).length >= 5 && !seen.flat().some((x) => x === 429), `buyers refused busy again and again are never blocked for it (${seen.map((x) => x.join(",")).join(" | ")})`);
    // A batch a limit of ours cut short after it ran inputs unpaid: not counted toward the block, and the buyer's next ones are charged first.
    const cut = JSON.stringify({ slug: "sql-guard", inputs: [{ sql: "select 1" }, { sql: "select 'ours_busy'" }] });
    const armed = async () => (await (await fetch(`${B}/api/gateway-status`, { headers: { "X-Operator-Token": OPERATOR } })).json())?.settleFailures?.settleFirst?.armed?.["batch-cut-short"] || 0;
    const steps = [];
    const step = async (body) => { const r = await buy(body, wallet(75)); steps.push(`${r.status}${r.j.charged ? " charged" : ""}`); return r; };
    await step(good); await step(bad); await step(bad);
    const armed0 = await armed();
    await step(cut);
    const armed1 = await armed(), last = await step(good), armed2 = await armed();
    ok(steps.join(", ") === "200, 422, 422, 503, 200" && armed1 === armed0 && armed2 === armed0 + 1 && paidEarly(last.order), `a batch our own limit cut short is not counted toward the block, and the buyer's next one is charged first (${steps.join(", ")}; ${armed2 - armed0} charged first)`);
    const cuts = [];
    for (let i = 0; i < 4; i++) { const r = await buy(cut, wallet(75)); cuts.push(`${r.status}${r.j.charged ? " charged" : ""}`); }
    const still = await buy(good, wallet(75));
    ok(cuts.every((x) => x === "503 charged") && still.status === 200, `cut short again and again, it is charged each time, owed back, and never blocked (${cuts.join(", ")}; then ${still.status})`);
    // Wallets that crowd each other after one sale run nothing for free: a batch refused busy has sent no query.
    const ran = () => order.filter((x) => x === "sql").length;
    order = []; const settled0 = counts.settled;
    const pair = [];
    for (let i = 0; i < 1; i++) pair.push(await crowd());
    const paidRuns = counts.settled - settled0;
    ok(ran() <= 20 * paidRuns + 15, `a crowd refused busy leaves no unpaid queries behind (${ran()} sent, ${paidRuns} batches paid; ${pair.map((x) => x.join(",")).join(" | ")})`);
    // A slow first input ends nobody's batch: it is served whole each time, charged once the others show that it fits.
    const slow = JSON.stringify({ slug: "onchain-sql-lean", inputs: [{ sql: "SELECT COUNT(*) AS slow_first FROM base.transactions LIMIT 1" }, ...sqlInputs(19)] });
    const slows = [];
    for (let i = 0; i < 4; i++) { const b = await buy(slow, wallet(76)); const at = b.order.split(",").indexOf("settle"); slows.push(`${b.status} ${b.order.split(",").filter((x) => x === "sql").length} ${at > 0 && at < 20 ? "charged before the rest" : `settle at ${at}`}`); }
    ok(slows.every((x, i) => x.startsWith("200 20 ") && (i || x.endsWith("charged before the rest"))), `a batch with a slow first input is served every time (${slows.join(", ")})`);
    // And when one of its other inputs fails, it is uncharged, and its wallet meets the per-buyer bound on failing batches.
    const slowBad = JSON.stringify({ slug: "onchain-sql-lean", inputs: [{ sql: "SELECT COUNT(*) AS slow_first FROM base.transactions LIMIT 1" }, { sql: "SELECT refused_column FROM base.transactions LIMIT 1" }, ...sqlInputs(18)] });
    const bads = [];
    for (let i = 0; i < 4; i++) { const b = await buy(slowBad, wallet(77)); bads.push(`${b.status}${b.order.includes("settle") ? " charged" : ""}`); }
    ok(bads.join() === "422,422,422,429", `one whose inputs fail beside a slow first is not charged, and stops after three (${bads.join(", ")})`);
    const fresh = await buy(good, wallet(50));
    ok(fresh.status === 200 && fresh.j.complete === true && /^(sql,){1,3}settle(,sql){3,5}$/.test(fresh.order) && fresh.order.split(",").length === 7, `past it a new wallet is charged once, after its first inputs, and served (${fresh.status}; ${fresh.order})`);
    const broke = await buy(good, `0x${"0".repeat(30)}dead000001`);
    ok(broke.status === 402 && /^(sql,){1,3}settle$/.test(broke.order), `a payment that does not settle runs only the first input, or the three that join a slow one (${broke.status}; ${broke.order})`);
    const known = await buy(good, wallet(0));
    ok(known.status === 200 && known.order === "sql,sql,sql,sql,sql,sql,settle", `control: a wallet that has paid is served first (${known.status}; ${known.order})`);
  }
} finally {
  await srv?.stop().catch(() => {});
  cdp.close();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
