#!/usr/bin/env node
// Solana history reads public-first (src/solana-history-rpc.js). Offline: stub
// JSON-RPC servers on port 0 play a public lane and a keyed lane.
//
//   * publics serve: the keyed lane is never touched
//   * a public 429 (HTTP or JSON-RPC), timeout or NULL: the keyed lane serves,
//     and the Solana board's result is identical to a keyed-only run
//   * every lane down: the read throws and the board batch fails as before
//     (no silent zero, the cursor does not move)
//   * a keyed null is authoritative; a public null alone is not
//   * a rate-limited public lane cools down instead of being hammered
//   * per-lane counters, the public one-word status, lane order and rollback
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PAYTO = "J7aN3PLJnTCF5qpEnvJHJsnCjcGuqC2rYtEM8Gv3xwg";
const FAC = "FacilitatorAccount11111111111111111111111111";
const now = Math.floor(Date.now() / 1000);
const SIGS = Array.from({ length: 30 }, (_, i) => `sig${i}`);
// A jsonParsed transaction the way a node answers it: the balance rows the
// readers use plus the bulk they do not (instructions, account keys, logs).
const txFor = (sig) => {
  const i = Number(sig.slice(3));
  const selfFunded = i % 7 === 6;
  const amt = 1000 + i * 10;
  const row = (accountIndex, owner, amount) => ({ accountIndex, mint: USDC, owner, uiTokenAmount: { amount, decimals: 6, uiAmount: Number(amount) / 1e6, uiAmountString: String(Number(amount) / 1e6) } });
  return { blockTime: now - 60 * (i + 1), slot: 300_000_000 + i,
    transaction: { signatures: [sig], message: { accountKeys: [{ pubkey: PAYTO, signer: false }, { pubkey: FAC, signer: true }], instructions: [{ program: "spl-token", parsed: { type: "transfer", info: { amount: String(amt) } } }] } },
    meta: { err: null, fee: 5000, logMessages: ["Program log: Instruction: Transfer", "Program log: ok"], innerInstructions: [], computeUnitsConsumed: 4000,
    preTokenBalances: [row(0, PAYTO, "1000"), row(1, selfFunded ? PAYTO : FAC, "900000")],
    postTokenBalances: [row(0, PAYTO, String(1000 + amt)), row(1, selfFunded ? PAYTO : FAC, String(900000 - amt))] } };
};

// A stub lane. `mode` (ok | http429 | rpc429 | null | hang | error) applies to
// getTransaction; account and signature reads always answer.
function stubLane(name) {
  const lane = { name, mode: "ok", hits: 0, txHits: 0, nullFor: new Set(), v1: new Set(), asked: [], server: null, url: "" };
  lane.server = createServer((req, res) => {
    let body = ""; req.on("data", (d) => body += d); req.on("end", () => {
      lane.hits++;
      const { method, params } = JSON.parse(body);
      const send = (o, status = 200) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
      if (method === "getTransaction") lane.txHits++;
      if (method === "getTransaction" && lane.mode === "hang") return;                           // never answers; the client times out
      if (method === "getTransaction" && lane.mode === "http429") { res.statusCode = 429; res.setHeader("retry-after", "1"); return res.end("Too Many Requests"); }
      if (method === "getTransaction" && lane.mode === "rpc429") return send({ jsonrpc: "2.0", id: 1, error: { code: -32429, message: "rate limit exceeded" } });
      if (method === "getTransaction" && lane.mode === "error") return send({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "internal" } }, 500);
      // A version-1 transaction is refused unless the caller supports it, the way a node answers.
      if (method === "getTransaction") lane.asked.push(params[1]?.maxSupportedTransactionVersion ?? null);
      if (method === "getTransaction" && lane.v1.has(params[0]) && !((params[1]?.maxSupportedTransactionVersion ?? -1) >= 1)) return send({ jsonrpc: "2.0", id: 1, error: { code: -32015, message: "Transaction version (1) is not supported by the requesting client. Please try the request again with the following configuration parameter: \"maxSupportedTransactionVersion\": 1" } });
      if (method === "getTokenAccountsByOwner") return send({ jsonrpc: "2.0", id: 1, result: { value: [{ pubkey: "ATA-1", account: {} }] } });
      if (method === "getSignaturesForAddress") {
        const until = params[1]?.until;
        let list = SIGS.map((signature, i) => ({ signature, blockTime: now - 60 * (i + 1), err: null }));
        if (until) list = list.slice(0, list.findIndex((s) => s.signature === until));
        return send({ jsonrpc: "2.0", id: 1, result: list });
      }
      if (method === "getTransaction") {
        if (lane.mode === "null" || lane.nullFor.has(params[0])) return send({ jsonrpc: "2.0", id: 1, result: null });
        return send({ jsonrpc: "2.0", id: 1, result: txFor(params[0]) });
      }
      send({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "unknown" } });
    });
  });
  return lane;
}
const pub = stubLane("public"), keyed = stubLane("keyed");
for (const l of [pub, keyed]) {
  await new Promise((r) => l.server.listen(0, "127.0.0.1", r));
  l.url = `http://127.0.0.1:${l.server.address().port}`;
}
// A lane nobody listens on: bind, read the port, close.
const dead = createServer(); await new Promise((r) => dead.listen(0, "127.0.0.1", r));
const deadUrl = `http://127.0.0.1:${dead.address().port}`; await new Promise((r) => dead.close(r));

process.env.SOLANA_HISTORY_PUBLIC_RPS = "1000";   // pacing has its own case below
const H = await import("../src/solana-history-rpc.js");
const { readPayToIncremental } = await import("../src/solana-leaderboard.js");
const { creditFromTx } = await import("../src/solana-buyer.js");

const LANES = () => [{ url: pub.url, keyed: false }, { url: keyed.url, keyed: true }];
const opts = { lanes: LANES(), publicTimeoutMs: 400, timeoutMs: 2000, maxWaitMs: 10_000 };
const reset = () => { H.__resetSolanaHistoryForTest(); for (const l of [pub, keyed]) { l.mode = "ok"; l.hits = 0; l.txHits = 0; l.nullFor.clear(); l.v1.clear(); l.asked.length = 0; } };
const TXARGS = { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 };

// The board, read the way the server reads it: getTransaction through the
// history lanes, the signature and account reads straight to the keyed stub.
const direct = (url) => async (method, params) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error("rpc error " + j.error.message); return j.result;
};
async function board(rpc) {
  const st = {};
  const r = await readPayToIncremental(PAYTO, st, { rpc, creditFromTx, budget: { left: 1000 }, backfillDays: 1, txConcurrency: 6 });
  return { r: JSON.stringify({ credits: r.credits, payers: r.payers, windows: r.windows, skipped: r.skipped }), hours: JSON.stringify(st.hours), lastSig: st.lastSig };
}

// ---- 0. the keyed-only baseline -------------------------------------------
reset();
const baseline = await board(direct(keyed.url));
ok(JSON.parse(baseline.r).credits > 0, `baseline: the keyed lane alone yields a board with credits (${JSON.parse(baseline.r).credits})`);

// ---- 1. publics serve: the keyed lane is untouched ------------------------
{
  reset();
  const b = await board(H.historyAwareRpc(direct(pub.url), opts));
  ok(keyed.hits === 0, `publics serve every read: the keyed lane saw ${keyed.hits} requests`);
  ok(b.r === baseline.r && b.hours === baseline.hours && b.lastSig === baseline.lastSig, "the board is identical to the keyed-only board");
  const s = H.solanaHistoryStatus({ full: true });
  const pl = H.laneLabel(pub.url);
  ok(s.lanes[pl]?.served === SIGS.length && !s.lanes[H.laneLabel(keyed.url)], `counter: the public lane served ${s.lanes[pl]?.served} of ${SIGS.length}, the keyed lane none`);
  ok(s.publicShare === 1 && s.status === "publics", `publicShare 1 and status "publics" (${s.publicShare}, ${s.status})`);
}

// ---- 2. public failure modes: the keyed lane serves, the board is identical ---
for (const mode of ["http429", "rpc429", "null", "hang", "error"]) {
  reset();
  pub.mode = mode;
  const t0 = Date.now();
  const b = await board(H.historyAwareRpc(direct(keyed.url), opts));
  ok(b.r === baseline.r && b.hours === baseline.hours && b.lastSig === baseline.lastSig, `public ${mode}: the board is identical to the keyed-only board (${Date.now() - t0} ms)`);
  ok(keyed.txHits === SIGS.length, `public ${mode}: the keyed lane served all ${SIGS.length} transaction reads (${keyed.txHits})`);
  const s = H.solanaHistoryStatus({ full: true });
  const c = s.lanes[H.laneLabel(pub.url)] || {};
  const field = { http429: "rateLimited", rpc429: "rateLimited", null: "nulls", hang: "failed", error: "failed" }[mode];
  ok(c[field] > 0 && s.status === "fallback", `public ${mode}: counted under ${field} (${JSON.stringify(c)}), status "fallback"`);
  if (mode !== "null") ok(pub.txHits < SIGS.length / 2, `public ${mode}: the lane cooled down instead of taking every read (${pub.txHits} of ${SIGS.length} reached it)`);
}

// ---- 3. a NULL for one existing transaction falls through ------------------
{
  // One read, no caller retry to hide behind: a rate-limited public lane
  // hands that same read to the keyed lane.
  for (const mode of ["http429", "rpc429"]) {
    reset();
    pub.mode = mode;
    let tx = null, err = null;
    try { tx = await H.solanaHistoryRead("getTransaction", ["sig2", TXARGS], opts); } catch (e) { err = e; }
    ok(!err && tx?.meta && pub.txHits === 1 && keyed.txHits === 1, `a single read rate-limited by the public lane (${mode}) is served by the keyed lane in the same call${err ? ` (threw ${err.message})` : ""}`);
  }
  reset();
  pub.nullFor.add("sig3");
  const tx = await H.solanaHistoryRead("getTransaction", ["sig3", TXARGS], opts);
  ok(tx && tx.meta && keyed.txHits === 1, "a public null is not 'no transaction': the keyed lane is asked and its answer returned");
  reset();
  keyed.nullFor.add("sig4");
  pub.mode = "null";
  ok(await H.solanaHistoryRead("getTransaction", ["sig4", TXARGS], opts) === null, "a keyed null is authoritative");
  reset();
  pub.mode = "null"; keyed.mode = "error";
  let threw = false; try { await H.solanaHistoryRead("getTransaction", ["sig5", TXARGS], opts); } catch { threw = true; }
  ok(threw, "a public null with the keyed lane failing THROWS (the batch retries), never a null");
  reset();
  pub.mode = "null";
  ok(await H.solanaHistoryRead("getTransaction", ["sig6", TXARGS], { ...opts, lanes: [{ url: pub.url, keyed: false }] }) === null, "with no keyed lane configured, a public null is returned as before");
}

// ---- 4. every lane down: the batch fails, nothing is folded ----------------
{
  reset();
  pub.mode = "error"; keyed.mode = "error";
  const st = {};
  let threw = false;
  try { await readPayToIncremental(PAYTO, st, { rpc: H.historyAwareRpc(async (m, p) => { if (m === "getTransaction") throw new Error("unreachable"); return direct(pub.url)(m, p); }, opts), creditFromTx, budget: { left: 1000 }, backfillDays: 1 }); }
  catch { threw = true; }
  ok(threw && !st.lastSig && Object.keys(st.hours || {}).length === 0, "every lane down: the read throws, nothing is folded and the cursor does not move (no silent zero)");
  const deadLanes = [{ url: deadUrl, keyed: false }, { url: deadUrl.replace("127.0.0.1", "localhost"), keyed: true }];
  let threw2 = false;
  try { await H.solanaHistoryRead("getTransaction", ["sig1", TXARGS], { ...opts, lanes: deadLanes }); } catch (e) { threw2 = /every lane/.test(e.message); }
  ok(threw2, "connection refused on every lane: throws, naming the lanes");
  const s = H.solanaHistoryStatus({ full: true });
  ok(s.failedEveryLane >= 1, `failedEveryLane counted (${s.failedEveryLane})`);
}

// ---- 5. pacing: a public lane is not asked faster than its rate -------------
// (Reads still in flight from the failed batch above settle first.)
await new Promise((r) => setTimeout(r, 1500));
{
  reset();
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "20";
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 10 }, (_, i) => H.solanaHistoryRead("getTransaction", [`sig${i}`, TXARGS], opts)));
  const ms = Date.now() - t0;
  ok(ms >= 400 && pub.txHits === 10 && keyed.txHits === 0, `ten concurrent reads at 20/s are spread out (${ms} ms) and all served by the public lane (${pub.txHits}/${keyed.txHits})`);
  reset();
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "2";
  await Promise.all(Array.from({ length: 6 }, (_, i) => H.solanaHistoryRead("getTransaction", [`sig${i}`, TXARGS], { ...opts, maxWaitMs: 600 })));
  ok(pub.txHits >= 1 && pub.txHits < 6 && keyed.txHits === 6 - pub.txHits, `past maxWaitMs a read skips the paced lane to the keyed one (${pub.txHits} public, ${keyed.txHits} keyed)`);
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "1000";
}

// ---- 6. cache: a finalized transaction is read once ------------------------
{
  reset();
  await H.solanaHistoryRead("getTransaction", ["sig9", TXARGS], opts);
  await H.solanaHistoryRead("getTransaction", ["sig9", TXARGS], opts);
  ok(pub.txHits === 1 && H.solanaHistoryStatus({ full: true }).cacheHits === 1, "a repeated read of the same signature is served from the cache");
  pub.mode = "null";
  await H.solanaHistoryRead("getTransaction", ["sig10", TXARGS], { ...opts, lanes: [{ url: pub.url, keyed: false }] });
  await H.solanaHistoryRead("getTransaction", ["sig10", TXARGS], { ...opts, lanes: [{ url: pub.url, keyed: false }] });
  ok(pub.txHits === 3, "a null is never cached");
}

// ---- 7. lane order per caller path ------------------------------------------
// keyedFirst (a visitor waiting: the revenue card, a cold activity scan),
// maxWaitMs 0 (a background refresh: public when the slot is open now, keyed
// otherwise), and the default (a scan that queues for its public slot).
{
  reset();
  await H.solanaHistoryRead("getTransaction", ["sig11", TXARGS], { ...opts, keyedFirst: true, caller: "card" });
  ok(keyed.txHits === 1 && pub.txHits === 0, "keyedFirst asks the keyed lane first");
  let s = H.solanaHistoryStatus({ full: true });
  ok(s.status === "fallback" && s.callers.card?.keyed === 1 && s.callers.card?.keyedBecause.keyedFirst === 1, `a keyed-first read counts: status "${s.status}", caller card ${JSON.stringify(s.callers.card)}`);
  keyed.mode = "error";
  const tx = await H.solanaHistoryRead("getTransaction", ["sig12", TXARGS], { ...opts, keyedFirst: true, caller: "card" });
  ok(tx && pub.txHits === 1, "keyedFirst still falls back to the public lane");
  s = H.solanaHistoryStatus({ full: true });
  ok(s.callers.card?.public === 1 && s.reads.public === 1 && s.reads.keyed === 1, `the fallback is a public read for that caller (${JSON.stringify(s.reads)})`);

  // The refresh path at the real pace: the first read finds the slot open and
  // goes public; the next, with the slot 1.25 s off and no waiting allowed,
  // goes keyed and is counted as paced. Nothing queues.
  reset();
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "0.8";
  const t0 = Date.now();
  await H.solanaHistoryRead("getTransaction", ["sig13", TXARGS], { ...opts, maxWaitMs: 0, caller: "refresh" });
  await H.solanaHistoryRead("getTransaction", ["sig14", TXARGS], { ...opts, maxWaitMs: 0, caller: "refresh" });
  const ms = Date.now() - t0;
  s = H.solanaHistoryStatus({ full: true });
  ok(pub.txHits === 1 && keyed.txHits === 1 && ms < 1000, `maxWaitMs 0: the open slot is taken, the next read goes keyed without waiting (${pub.txHits} public, ${keyed.txHits} keyed, ${ms} ms)`);
  ok(s.callers.refresh?.keyedBecause.paced === 1 && s.callers.refresh?.public === 1, `the keyed read is counted as paced for that caller (${JSON.stringify(s.callers.refresh)})`);
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "1000";

  // The default path queues for its slot instead.
  reset();
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "4";
  await H.solanaHistoryRead("getTransaction", ["sig15", TXARGS], { ...opts, caller: "board" });
  await H.solanaHistoryRead("getTransaction", ["sig16", TXARGS], { ...opts, caller: "board" });
  ok(pub.txHits === 2 && keyed.txHits === 0, `the default path waits for the public slot (${pub.txHits} public, ${keyed.txHits} keyed)`);
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "1000";
}

// ---- 7b. why the keyed lane got a read ---------------------------------------
{
  const why = async (mode, label) => {
    reset(); pub.mode = mode;
    await H.solanaHistoryRead("getTransaction", ["sig17", TXARGS], { ...opts, caller: "board" });
    const b = H.solanaHistoryStatus({ full: true }).callers.board;
    ok(b?.keyed === 1 && b?.keyedBecause[label] === 1, `public ${mode}: the keyed read is counted under ${label} (${JSON.stringify(b?.keyedBecause)})`);
  };
  await why("http429", "rateLimited");
  await why("rpc429", "rateLimited");
  await why("error", "error");
  await why("null", "null");
  await why("hang", "timeout");
  reset(); pub.mode = "http429";
  await H.solanaHistoryRead("getTransaction", ["sig18", TXARGS], { ...opts, caller: "board" });   // cools the lane
  await H.solanaHistoryRead("getTransaction", ["sig19", TXARGS], { ...opts, caller: "board" });
  let b = H.solanaHistoryStatus({ full: true }).callers.board;
  ok(b?.keyedBecause.cooling === 1 && b?.keyedBecause.rateLimited === 1, `a read that skips a cooling lane is counted under cooling (${JSON.stringify(b?.keyedBecause)})`);
  reset();
  await H.solanaHistoryRead("getTransaction", ["sig20", TXARGS], { ...opts, lanes: [{ url: keyed.url, keyed: true }], caller: "board" });
  b = H.solanaHistoryStatus({ full: true }).callers.board;
  ok(b?.keyedBecause.noPublicLane === 1, `with no public lane configured the reason is noPublicLane (${JSON.stringify(b?.keyedBecause)})`);
  reset(); pub.mode = "error"; keyed.mode = "error";
  try { await H.solanaHistoryRead("getTransaction", ["sig21", TXARGS], { ...opts, caller: "board" }); } catch { /* expected */ }
  const s = H.solanaHistoryStatus({ full: true });
  ok(s.callers.board?.none === 1 && s.reads.none === 1 && s.reads.keyed === 0, `a read that failed on every lane is counted under none (${JSON.stringify(s.reads)})`);
  ok(s.cache && typeof s.cache.size === "number" && s.cache.max === 2048, `the operator view carries the cache size and its bound (${JSON.stringify(s.cache)})`);
  reset();
  await H.solanaHistoryRead("getTransaction", ["sig22", TXARGS], opts);
  ok(H.solanaHistoryStatus({ full: true }).callers.other?.public === 1, "a read without a caller label is counted under other");
}

// ---- 7c. the trimmed record: one shape from a lane and from the cache --------
{
  reset();
  const full = txFor("sig23");
  const fresh = await H.solanaHistoryRead("getTransaction", ["sig23", TXARGS], opts);
  const hit = await H.solanaHistoryRead("getTransaction", ["sig23", TXARGS], opts);
  ok(pub.txHits === 1 && JSON.stringify(hit) === JSON.stringify(fresh), "the cache hit is the record the lane read answered");
  ok(Object.keys(fresh).sort().join(",") === "blockTime,meta" && Object.keys(fresh.meta).sort().join(",") === "err,postTokenBalances,preTokenBalances", `the record is the block time and the balance rows only (${Object.keys(fresh).join(",")}; meta ${Object.keys(fresh.meta).join(",")})`);
  ok(fresh.transaction === undefined && fresh.meta.logMessages === undefined && fresh.meta.preTokenBalances[0].uiTokenAmount.uiAmountString === undefined, "the instructions, account keys, logs and the string amounts are not kept");
  const { usdcDeltaForOwner, payerFromMeta } = await import("./revenue-scan-solana.js");
  const { parseSolanaTransfer } = await import("../src/revenue-live.js");
  const same = (f) => JSON.stringify(f(full)) === JSON.stringify(f(fresh));
  ok(same((t) => creditFromTx(t.meta, PAYTO)) && JSON.parse(JSON.stringify(creditFromTx(fresh.meta, PAYTO))).credited === true, "the credit rule reads the same verdict from the record as from the full transaction");
  ok(same((t) => usdcDeltaForOwner(t.meta, PAYTO)) && same((t) => payerFromMeta(t.meta, PAYTO)) && same((t) => parseSolanaTransfer(t, PAYTO)), "the delta, payer and activity helpers read the same values from the record");
  ok(JSON.stringify(H.trimTransaction({ blockTime: 1, meta: { err: { InstructionError: [0, "Custom"] }, preTokenBalances: [{ owner: PAYTO }] } })) === JSON.stringify({ blockTime: 1, meta: { err: { InstructionError: [0, "Custom"] }, preTokenBalances: [{ owner: PAYTO }], postTokenBalances: [] } }), "a failed transaction keeps its error and a sparse row keeps what it has");
  ok(H.trimTransaction(null) === null && H.trimTransaction({ meta: null }).meta === null, "null and a null meta pass through");
  const big = JSON.stringify(full).length, small = JSON.stringify(fresh).length;
  ok(small < big, `the record is smaller than the transaction the node sent (${small} of ${big} bytes)`);

  // The bound is the entry count: past it the oldest record is read again.
  reset();
  process.env.SOLANA_HISTORY_CACHE = "3";
  for (const s of ["sig24", "sig25", "sig26", "sig27"]) await H.solanaHistoryRead("getTransaction", [s, TXARGS], opts);
  await H.solanaHistoryRead("getTransaction", ["sig24", TXARGS], opts);
  ok(pub.txHits === 5 && H.solanaHistoryStatus({ full: true }).cache.size === 3, `the LRU holds the configured count and evicts the oldest (${pub.txHits} lane reads, size ${H.solanaHistoryStatus({ full: true }).cache.size})`);
  delete process.env.SOLANA_HISTORY_CACHE;
}

// ---- 8. public view is one word; operator view carries the counts ----------
{
  const p = H.solanaHistoryStatus();
  ok(Object.keys(p).join(",") === "status", `the public view is the status word only (${JSON.stringify(p)})`);
  reset();
  ok(H.solanaHistoryStatus().status === "idle", "idle before any read");
  // One failed read right after a restart is too few to page on: the word
  // stays idle until the window holds the minimum number of outcomes.
  pub.mode = "error"; keyed.mode = "error";
  const failOnce = async (i) => { try { await H.solanaHistoryRead("getTransaction", [`sig${20 + i}`, TXARGS], opts); } catch { /* counted */ } };
  await failOnce(0);
  ok(H.solanaHistoryStatus().status === "idle", `one failed read alone reads idle, not failing (${H.solanaHistoryStatus().status})`);
  for (let i = 1; i < 4; i++) await failOnce(i);
  ok(H.solanaHistoryStatus().status === "idle", `four failed reads still read idle (${H.solanaHistoryStatus().status})`);
  await failOnce(4);
  ok(H.solanaHistoryStatus().status === "failing", `five failed reads read failing (${H.solanaHistoryStatus().status})`);
  reset();
}

// ---- 10. a transaction newer than the version asked for ----------------------
// The node names the version it needs; the read is made once more with it,
// the lane remembers it, and the board reads such a payment like any other.
{
  reset();
  pub.v1.add("sig7"); pub.v1.add("sig8");
  const tx = await H.solanaHistoryRead("getTransaction", ["sig7", TXARGS], opts);
  ok(tx?.meta && pub.txHits === 2 && keyed.txHits === 0 && pub.asked.join(",") === "0,1", `a version-1 transaction is read on the same lane with the version the node named (asked ${pub.asked.join(",")}, keyed ${keyed.txHits})`);
  await H.solanaHistoryRead("getTransaction", ["sig8", TXARGS], opts);
  ok(pub.txHits === 3 && pub.asked.at(-1) === 1, `the lane is then asked with that version up front (asked ${pub.asked.join(",")})`);
  const s = H.solanaHistoryStatus({ full: true });
  ok((s.lanes[H.laneLabel(pub.url)]?.failed || 0) === 0 && s.status === "publics", "the refusal is not a lane failure: nothing cooled, status publics");
  reset();
  pub.v1.add("sig3"); pub.v1.add("sig9");
  const b = await board(H.historyAwareRpc(direct(pub.url), opts));
  ok(b.r === baseline.r && b.hours === baseline.hours && b.lastSig === baseline.lastSig && keyed.txHits === 0, "the board over a history with version-1 payments is identical to the keyed-only board");
  reset();
  pub.mode = "error"; keyed.v1.add("sig12");
  const k = await H.solanaHistoryRead("getTransaction", ["sig12", TXARGS], opts);
  ok(k?.meta && keyed.asked.join(",") === "0,1", `the keyed lane bumps the version the same way (asked ${keyed.asked.join(",")})`);
}

// ---- 9. lane order, env, rollback ------------------------------------------
{
  const KEY = "https://solana-mainnet.g.alchemy.com/v2/KEYXYZ";
  const env = { SOLANA_RPCS: `${KEY},https://solana-rpc.publicnode.com,https://fallback.example.org/rpc` };
  const order = H.solanaHistoryLanes(env).map((l) => `${H.laneLabel(l.url)}:${l.keyed ? "k" : "p"}`).join(" ");
  ok(order === "solana-rpc.publicnode.com:p alchemy:k fallback.example.org:p", `default order: the permitted public lane, keyed, then the remaining fallback (${order})`);
  const rb = H.solanaHistoryLanes({ ...env, SOLANA_HISTORY_ALCHEMY_FIRST: "on" }).map((l) => H.laneLabel(l.url)).join(" ");
  ok(rb === "alchemy solana-rpc.publicnode.com fallback.example.org", `SOLANA_HISTORY_ALCHEMY_FIRST=on restores keyed-first (${rb})`);
  const withUrl = H.solanaHistoryLanes({ SOLANA_RPCS: "https://solana-rpc.publicnode.com", SOLANA_RPC_URL: "https://rpc.example.org/k" });
  ok(withUrl.length === 2 && withUrl[1].keyed && withUrl[1].url === "https://rpc.example.org/k", "SOLANA_RPC_URL (the board's configured lane) joins as keyed");
  ok(!H.laneLabel(KEY).includes("KEYXYZ"), "a lane label never carries the key");
  const own = H.solanaHistoryLanes({ SOLANA_RPCS: KEY, SOLANA_HISTORY_PUBLIC_RPCS: "" });
  ok(own.length === 1 && own[0].keyed, "SOLANA_HISTORY_PUBLIC_RPCS='' leaves only the keyed lane");
}

// ---- 11. the board as a background reader -----------------------------------
// The board's reads queue for the public lane; the keyed lane serves them only
// under the day's background share. A read held for that share fails its batch
// (the cursor does not move), is never marked against the transaction, and the
// seller's row is kept as it was, marked stale, with no second pass.
{
  const caps = await import("../src/upstream-hard-caps.js");
  const lb = await import("../src/solana-leaderboard.js");
  const bgLanes = [{ url: pub.url, keyed: false }, { url: keyed.url, keyed: true, cap: "alchemy" }];
  const bg = { lanes: bgLanes, publicTimeoutMs: 400, timeoutMs: 2000, background: true, caller: "leaderboard" };
  const read = (st, extra = {}) => readPayToIncremental(PAYTO, st, { rpc: H.historyAwareRpc(direct(keyed.url), bg), creditFromTx, budget: { left: 1000 }, backfillDays: 1, txConcurrency: 2, ...extra });

  reset(); caps._resetHardCaps();
  const st0 = {};
  const whole = await read(st0);
  ok(whole.credits === JSON.parse(baseline.r).credits && keyed.txHits === 0 && pub.txHits === SIGS.length, `a background board read is served by the public lane alone (${pub.txHits} public, ${keyed.txHits} keyed) with the same credits`);

  // The public lane stops answering and the share allows four keyed reads.
  reset(); caps._resetHardCaps();
  process.env.SOLANA_HISTORY_BACKGROUND_KEYED_DAILY_MAX = "4";
  pub.mode = "error";
  const st = {};
  let err = null;
  for (let scan = 1; scan <= 4; scan++) { try { await read(st, { scanId: `s${scan}`, stuckScans: 2 }); err = null; } catch (e) { err = e; } }
  ok(err?.backgroundBudgetSpent === true, "with the share spent the batch fails with the held mark, scan after scan");
  ok(keyed.txHits === 4, `the keyed lane served exactly the share (${keyed.txHits} of 4) over four scans`);
  ok(!st.lastSig && Object.keys(st.hours || {}).length === 0 && (st.skipped || 0) === 0 && Object.keys(st.stuck || {}).length === 0, "nothing is folded, the cursor does not move, and no read is marked stuck or skipped for a spent share");
  // The live control: the same lanes failing for a reason that is not the share does mark and skip.
  reset(); caps._resetHardCaps();
  delete process.env.SOLANA_HISTORY_BACKGROUND_KEYED_DAILY_MAX;
  pub.mode = "error"; keyed.mode = "error";
  const st2 = {};
  for (let scan = 1; scan <= 2; scan++) { try { await read(st2, { scanId: `c${scan}`, stuckScans: 2 }); } catch { /* the first scan fails its batch */ } }
  ok((st2.skipped || 0) > 0, `control: reads that fail on every lane for two scans are skipped as before (${st2.skipped})`);

  // A held read is not tried a second time in the same scan, and a retry that
  // is held (after a first failure of another kind) leaves no mark either.
  {
    const heldErr = () => Object.assign(new Error("solana history read failed on every lane"), { backgroundBudgetSpent: true });
    let txCalls = 0;
    const countRpc = (first) => async (m, p) => { if (m !== "getTransaction") return direct(keyed.url)(m, p); txCalls++; throw (first && txCalls % 2 === 1 ? new Error("Solana RPC HTTP 500") : heldErr()); };
    const stA = {}; let eA = null;
    try { await readPayToIncremental(PAYTO, stA, { rpc: countRpc(false), creditFromTx, budget: { left: 1000 }, backfillDays: 1, txConcurrency: 2, scanId: "h1", stuckScans: 1 }); } catch (e) { eA = e; }
    ok(eA?.backgroundBudgetSpent === true && txCalls === 2, `a held read is not retried in the same scan (${txCalls} reads for a chunk of two)`);
    txCalls = 0;
    const stB = {}; let eB = null;
    try { await readPayToIncremental(PAYTO, stB, { rpc: countRpc(true), creditFromTx, budget: { left: 1000 }, backfillDays: 1, txConcurrency: 1, scanId: "h2", stuckScans: 1 }); } catch (e) { eB = e; }
    ok(eB?.backgroundBudgetSpent === true && txCalls === 2 && Object.keys(stB.stuck || {}).length === 0 && (stB.skipped || 0) === 0, "a retry that is held fails the batch with no stuck mark and nothing skipped, even where one failed scan would skip");
  }

  // The scan keeps a held seller's previous row, stale, and does not read it twice.
  let calls = 0;
  const held = Object.assign(new Error("solana history read failed on every lane"), { backgroundBudgetSpent: true });
  const snap = await lb.scanSolanaSellers(new Map([[PAYTO, new Set(["https://seller.example"])]]), { readFn: async () => { calls++; throw held; }, previous: [{ payTo: PAYTO, origins: ["https://seller.example"], credits: 9, payers: 2, at: 123 }], retryPauseMs: 0 });
  ok(calls === 1 && snap.heldForBudget === 1 && snap.rows[0].stale === true && snap.rows[0].credits === 9 && snap.rows[0].at === 123, `a held seller is read once, and its previous row is kept with its own time, marked stale (${calls} read, stale ${snap.rows[0].stale})`);
  let other = 0;
  await lb.scanSolanaSellers(new Map([[PAYTO, new Set(["https://seller.example"])]]), { readFn: async () => { other++; throw new Error("Solana RPC HTTP 429"); }, retryPauseMs: 0 });
  ok(other === 2, "control: any other failure is still retried once");
  reset(); caps._resetHardCaps();
}

// --- history older than a public node keeps ---------------------------------------
// The public lane is null for it every time: learned from the first one the
// keyed lane serves, then skipped without a request or a wait, and tried again later.
// An answer without the balance lists is no answer: the next lane is asked and it is never cached.
{
  const H = await import("../src/solana-history-rpc.js");
  const lanes = [{ url: "https://partial.example/", keyed: false }, { url: "https://keyed-partial.example/", keyed: true }];
  const whole = { blockTime: 1, meta: { err: null, preTokenBalances: [], postTokenBalances: [] } };
  let asked = [], keyedAnswer = { blockTime: 1, meta: { err: null } };
  const fetchImpl = async (url) => {
    const keyed = String(url).includes("keyed-partial"); asked.push(keyed ? "keyed" : "public");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: keyed ? keyedAnswer : { blockTime: 1, meta: null } }));
  };
  const read = () => H.solanaHistoryRead("getTransaction", ["partial-sig", { encoding: "jsonParsed" }], { lanes, fetchImpl, caller: "test-partial", maxWaitMs: 5000 });
  ok(await read() === null && asked.join() === "public,keyed", "an answer without balances from both lanes reads as no answer, never as a transaction that paid nothing");
  keyedAnswer = whole; asked = [];
  const got = await read();
  ok(Array.isArray(got?.meta?.postTokenBalances) && asked.includes("keyed"), "it was not cached, and a later whole answer is used");
}

{
  reset();
  process.env.SOLANA_HISTORY_PUBLIC_RPS = "1000";
  const HOUR = 3600, t0 = Math.floor(Date.now() / 1000);
  const old = (h) => t0 - h * HOUR;
  const ages = { o1: 40, o2: 50, o3: 41, y1: 2, o4: 60 };
  const hits = { pub: [], keyed: [] };
  const answer = (keeps) => async (url, init) => {
    const { params } = JSON.parse(init.body), keyedLane = String(url).includes("keyed");
    hits[keyedLane ? "keyed" : "pub"].push(params[0]);
    const result = !keyedLane && ages[params[0]] > keeps ? null : { blockTime: old(ages[params[0]]), meta: { err: null, preTokenBalances: [], postTokenBalances: [] } };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  };
  const lanes = [{ url: "http://pub.example/", keyed: false }, { url: "http://keyed.example/", keyed: true, cap: null }];
  const read = (sig, keeps = 34) => H.solanaHistoryRead("getTransaction", [sig, { encoding: "jsonParsed" }], { lanes, fetchImpl: answer(keeps), caller: "board", blockTime: old(ages[sig]) });
  await read("o1"); await read("o2"); await read("o3");
  ok(hits.pub.join() === "o1" && hits.keyed.join() === "o1,o2,o3", `one null teaches the lane's limit; older reads go straight to the keyed lane (public asked ${hits.pub.join()})`);
  await read("y1");
  ok(hits.pub.join() === "o1,y1" && hits.keyed.length === 3, "a transaction inside the limit still goes to the public lane");
  const why = H.solanaHistoryStatus({ full: true }).callers.board.keyedBecause;
  ok(why.null === 1 && why.pruned === 2, `and the counts say why the keyed lane got each one (null ${why.null}, pruned ${why.pruned})`);
  const realNow = Date.now;
  Date.now = () => realNow() + H.PRUNED_RECHECK_MS + 1000;
  try { await read("o4", 1000); } finally { Date.now = realNow; }
  ok(hits.pub.at(-1) === "o4" && hits.keyed.length === 3, "the limit is forgotten after a while: a lane that keeps more again serves again");
  // A null for a fresh transaction teaches nothing.
  reset(); ages.f1 = 1; ages.f2 = 1; hits.pub.length = 0;
  await read("f1", 0); await read("f2", 0);
  ok(hits.pub.join() === "f1,f2", "control: a null for a transaction not indexed yet never sets a limit");
  reset();
}

for (const l of [pub, keyed]) { l.server.closeAllConnections?.(); l.server.close(); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
