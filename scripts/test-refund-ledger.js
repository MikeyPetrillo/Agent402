// Offline proof for the refund pipeline: the ledger (src/refund-ledger.js)
// and the planner (scripts/refund-run.js planRefunds).
//
// Money leaves a wallet at the end of this pipeline, so the tests concentrate
// on the mistakes that cost someone money or erase a debt: double-booking,
// silent write-offs, refunding the canary to ourselves, skipping caps, and
// case-folding an address on a case-sensitive rail.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.REFUND_DB_DIR = process.env.TMPDIR || "/tmp";
import { recordRefundOwed, receiptProvesCharge, listRefunds, markRefundPaid, markRefundVoid, claimRefundForSend, releaseStuckSend, refundAlarmStatus, refundTotals, __resetRefunds } from "../src/refund-ledger.js";
import { planRefunds, DUPLICATE_EVIDENCE_HOLD, familyOf, ourPayToSet, LASTING_HANGUP_HOLD, isLastingEffectHangup, REPEAT_HANGUP_HOLD, isRepeatHangup, refundMemo, refundMemoHex } from "./refund-run.js";
import { LASTING_EFFECT_SLUG_LIST } from "../src/hangup-forgiveness.js";
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

__resetRefunds();

// ---- ledger ----

// 1. A debt is recorded once per settle tx, however often detection fires.
{
  const row = { slug: "hash", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000001", priceUsd: 0.001, tx: "0xevidence1", httpStatus: 502 };
  ok(recordRefundOwed(row) === true, "first record creates the debt");
  ok(recordRefundOwed(row) === false, "same settle tx again is a no-op, not a second debt");
  ok(listRefunds().length === 1, "exactly one row on the books");
}

// 2. Without a tx the fallback key carries the request: one request is one
//    debt however often it is detected, and two charged failures of one payer
//    on one route in one minute are two debts (the second used to share the
//    first one's key and was never booked).
{
  const { fallbackEvidence } = await import("../src/refund-ledger.js");
  const row = { slug: "uuid", network: "stellar:pubnet", payer: "GBUYER", priceUsd: 0.002 };
  const reqA = "6f1c2b0e-0000-4000-8000-00000000000a", reqB = "6f1c2b0e-0000-4000-8000-00000000000b";
  ok(recordRefundOwed({ ...row, requestId: reqA }) === true && recordRefundOwed({ ...row, requestId: reqA }) === false, "the same request detected twice is one debt");
  ok(recordRefundOwed({ ...row, requestId: reqB }) === true, "a second request by the same payer on the same route in the same minute is its own debt");
  ok(listRefunds().filter((r) => r.slug === "uuid").length === 2, "two failures in one minute: two rows on the books");
  ok(recordRefundOwed({ ...row, slug: "uuid-2" }) === true && recordRefundOwed({ ...row, slug: "uuid-2" }) === true && listRefunds().filter((r) => r.slug === "uuid-2").length === 2, "a caller with no request id books each failure as its own request");
  // A payer the rail does not name (a card payment): two buyers, one route, one minute.
  ok(recordRefundOwed({ slug: "uuid-3", network: "stripe", payer: null, priceUsd: 0.01, requestId: reqA }) === true && recordRefundOwed({ slug: "uuid-3", network: "stripe", payer: null, priceUsd: 0.01, requestId: reqB }) === true, "two buyers with no payer recorded are never merged into one debt");
  const key = listRefunds().find((r) => r.slug === "uuid" && r.evidence.endsWith(reqA))?.evidence || "";
  ok(key.split("|").length === 4 && key.startsWith("GBUYER|uuid|"), `the fallback key is payer|slug|minute|request (${key.replace(/\|\d+\|/, "|<minute>|")})`);
  const odd = fallbackEvidence({ payer: "P", slug: "s", requestId: "x|y" });
  ok(!odd.endsWith("|x|y") && /^P\|s\|\d+\|[0-9a-f-]{36}$/.test(odd), "a request id outside the server's alphabet is not used (a fresh one stands in)");
}

// 2b. Every caller that books a debt on a request passes that request's id,
//     so a debt with no settle tx is keyed to it (a missing id is a fresh key
//     per detection: one request detected twice would book two debts). Read
//     from the source: each recordRefundOwed({ ... }) call names requestId.
{
  const spansOf = (src) => {
    const out = [];
    for (let at = src.indexOf("recordRefundOwed({"); at >= 0; at = src.indexOf("recordRefundOwed({", at + 1)) {
      let depth = 0, i = at + "recordRefundOwed(".length;
      for (; i < src.length; i++) { if (src[i] === "{") depth++; else if (src[i] === "}" && --depth === 0) break; }
      out.push(src.slice(at, i + 1));
    }
    return out;
  };
  const read = (f) => (f === "src/server.js" ? serverSource() : readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
  for (const [file, want] of [["src/server.js", 5], ["src/mcp-http.js", 1]]) {
    const spans = spansOf(read(file));
    const missing = spans.filter((sp) => !/\brequestId\b/.test(sp));
    ok(spans.length >= want && missing.length === 0, `${file}: every debt booking passes its request id (${spans.length} bookings${missing.length ? `; missing in: ${missing.map((m) => m.replace(/\s+/g, " ").slice(0, 70)).join(" | ")}` : ""})`);
  }
  ok(spansOf("recordRefundOwed({ slug, tx: null });").filter((sp) => !/\brequestId\b/.test(sp)).length === 1, "control: a booking without a request id is caught");
  // The id a booking on a request passes is the server's own (req.debtKey),
  // never the caller's X-Request-Id (req.requestId): two card buyers who send
  // the same id and fail on one route in one minute are two debts.
  const fromReq = spansOf(serverSource()).filter((sp) => /\breq\./.test(sp));
  const callerKeyed = fromReq.filter((sp) => !/requestId:\s*req\.debtKey\b/.test(sp) || /req\.requestId\b/.test(sp));
  ok(fromReq.length >= 4 && callerKeyed.length === 0, `src/server.js: every debt booked on a request is keyed by the server-made req.debtKey (${fromReq.length} bookings${callerKeyed.length ? `; caller-keyed: ${callerKeyed.map((m) => m.replace(/\s+/g, " ").slice(0, 90)).join(" | ")}` : ""})`);
  const { requestIdMiddleware } = await import("../src/request-id.js");
  const mw = requestIdMiddleware();
  const run = (incoming) => { const hdr = {}; const req = { header: (n) => (n.toLowerCase() === "x-request-id" ? incoming : undefined) }; mw(req, { setHeader: (k, v) => { hdr[k] = v; } }, () => {}); return { req, hdr }; };
  const a = run("same-id-123"), b = run("same-id-123"), c = run("x|y");
  ok(a.req.requestId === "same-id-123" && b.req.requestId === "same-id-123" && a.hdr["X-Request-Id"] === "same-id-123", "the caller's well-formed X-Request-Id is kept for logs and echoed");
  ok(/^[0-9a-f-]{36}$/.test(a.req.debtKey) && a.req.debtKey !== b.req.debtKey && a.req.debtKey !== a.req.requestId && c.req.requestId !== "x|y", "the debt key is made per request, never the caller's id");
  const row = { slug: "uuid-dk", network: "stripe", payer: null, priceUsd: 0.01 };
  ok(recordRefundOwed({ ...row, requestId: a.req.debtKey }) === true && recordRefundOwed({ ...row, requestId: b.req.debtKey }) === true && listRefunds().filter((r) => r.slug === "uuid-dk").length === 2, "two buyers with no payer who send the same X-Request-Id: two debts");
}

// 3. Addresses are stored verbatim - case-folding merges distinct buyers on
//    base58/base32 rails and misdirects a refund.
{
  recordRefundOwed({ slug: "t", network: "algorand:x", payer: "MiXeDcAsEaDdReSs", priceUsd: 0.001, tx: "algo-tx-1" });
  const r = listRefunds().find((x) => x.evidence === "algo-tx-1");
  ok(r.payer === "MiXeDcAsEaDdReSs", "payer case preserved exactly");
}

// 4. Paid requires the outbound tx; void requires a note. Neither can be
//    silent, and a resolved row cannot resolve again.
{
  const r = listRefunds().find((x) => x.evidence === "0xevidence1");
  ok(markRefundPaid(r.id, "") === false, "paid without a tx is refused");
  ok(markRefundPaid(r.id, "0xrefundtx") === true, "paid with the tx succeeds");
  ok(markRefundPaid(r.id, "0xagain") === false, "an already-paid row cannot be paid twice");
  const v = listRefunds().find((x) => x.evidence === "algo-tx-1");
  ok(markRefundVoid(v.id, "") === false, "void without a note is refused");
  ok(markRefundVoid(v.id, "test write-off") === true, "void with a note succeeds");
  const t = refundTotals();
  ok(t.paid.n === 1 && t.void.n === 1, `totals track transitions (paid ${t.paid.n}, void ${t.void.n})`);
}

// 5. Synthetic rows are recorded (the ledger reflects reality) and flagged.
{
  recordRefundOwed({ slug: "canary", network: "eip155:8453", payer: "0xburner", priceUsd: 0.001, tx: "0xsynth", synthetic: true });
  const r = listRefunds().find((x) => x.evidence === "0xsynth");
  ok(r && r.synthetic === 1, "canary self-harm lands on the books, flagged synthetic");
}

// ---- planner ----

const mk = (over) => ({ id: 1, status: "owed", slug: "hash", network: "eip155:8453", payer: "0xB", priceUsd: 0.001, synthetic: 0, ...over });
const SENDERS = { evm: true, stellar: true, algorand: true, solana: false };

// 6. The plain case sends; total is the sum.
{
  const p = planRefunds([mk({ id: 1 }), mk({ id: 2, priceUsd: 0.002 })], { senders: SENDERS });
  ok(p.send.length === 2 && p.totalUsd === 0.003, `sends both and sums the total ($${p.totalUsd})`);
}

// 6a. Two owed rows whose evidence is one EVM hash in two spellings are one
// payment: the row with the lowest id is planned, the other held with a
// reason. A Solana signature in two cases is two ids and is never folded.
{
  const h = "0x" + "aB".repeat(32);
  const p = planRefunds([mk({ id: 7, evidence: h.toLowerCase() }), mk({ id: 3, evidence: h }), mk({ id: 9, evidence: h.toUpperCase().replace(/^0X/, "0x") })], { senders: SENDERS });
  ok(p.send.length === 1 && p.send[0].id === 3, `one payment under three spellings is planned once, the earliest row (sent ${p.send.map((r) => r.id)})`);
  ok((p.held[DUPLICATE_EVIDENCE_HOLD] || []).map((r) => r.id).sort().join() === "7,9", "the later spellings are held with the duplicate-evidence reason");
  const sol = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
  const s2 = planRefunds([mk({ id: 1, network: "eip155:8453", evidence: sol }), mk({ id: 2, network: "eip155:8453", evidence: sol.toLowerCase() })], { senders: SENDERS });
  ok(s2.send.length === 2 && !s2.held[DUPLICATE_EVIDENCE_HOLD], "ids that are not EVM hex hashes are never folded together");
  const k = planRefunds([mk({ id: 1, evidence: `${h}#0x${"11".repeat(32)}` }), mk({ id: 2, evidence: `${h}#0x${"22".repeat(32)}` })], { senders: SENDERS });
  ok(k.send.length === 2, "two payments settled in one transaction (two nonces) stay two debts");
}

// 6b. A row carrying the SALES LEDGER's short chain name plans exactly like
// its CAIP-2 twin. The 2026-09-01 backfill minted "base" where receipts write
// "eip155:8453", and familyOf + the accepts lookup both key on CAIP-2 - four
// provably-owed Base rows were held "unsupported network base" on the first
// live dry run. Normalization at intake is what un-held them; this pins it.
{
  const p = planRefunds([mk({ id: 1, network: "base" }), mk({ id: 2, network: "solana" })], { senders: SENDERS });
  ok(p.send.length === 1 && p.send[0].network === "eip155:8453",
    "a short-name base row normalizes to eip155:8453 and plans as evm");
  const heldReasons = Object.keys(p.held).join("|");
  ok(/no sender\/key for solana/.test(heldReasons),
    `a short-name solana row normalizes and is held for the REAL reason - no sender - not "unsupported network" (got ${heldReasons})`);
}

// 6c. Every network label the server writes (stats.js CAIP2_NAMES, including
// "robinhood (USDG)") normalizes to a chain the planner knows, never
// "unsupported network". A Robinhood debt was held on that label 2026-10-10.
{
  const { CAIP2_NAMES } = await import("../src/stats.js");
  const { normalizeNetwork, familyOf } = await import("./refund-run.js");
  // A chain spelled two ways on the wire (Algorand mainnet) normalizes to
  // its canonical id from either spelling and from its label.
  const unknown = Object.entries(CAIP2_NAMES)
    .filter(([caip]) => !/sepolia|devnet|testnet/.test(caip + CAIP2_NAMES[caip]))
    .filter(([caip, label]) => normalizeNetwork(label) !== normalizeNetwork(caip) || familyOf(normalizeNetwork(label)) === "unknown")
    .map(([, label]) => label);
  ok(!unknown.length, `every mainnet network label normalizes to its CAIP-2 and a known family (unmapped: ${unknown.join(", ") || "none"})`);
  const p = planRefunds([mk({ id: 1, network: "robinhood (USDG)" })], { senders: SENDERS });
  ok(p.send.length === 1 && p.send[0].network === "eip155:4663", `a "robinhood (USDG)" row plans as an evm refund on eip155:4663 (held: ${Object.keys(p.held).join("|") || "none"})`);
}

// 7. Synthetic rows are HELD by default - refunding our own canary is churn.
{
  const p = planRefunds([mk({ synthetic: 1 })], { senders: SENDERS });
  ok(p.send.length === 0 && Object.keys(p.held).some((k) => /synthetic/.test(k)), "canary rows held, with the reason named");
  const p2 = planRefunds([mk({ synthetic: 1 })], { senders: SENDERS, includeSynthetic: true });
  ok(p2.send.length === 1, "explicit opt-in includes them");
}

// 8. Caps. Per-refund over-cap is held; the run total stops adding, and the
//    overflow is HELD as deferred rather than silently dropped.
{
  const p = planRefunds([mk({ priceUsd: 0.5 })], { senders: SENDERS, maxEachUsd: 0.25 });
  ok(p.send.length === 0 && Object.keys(p.held).some((k) => /per-refund cap/.test(k)), "over per-refund cap -> held");
  // Distinct payers on purpose: this asserts the RUN cap, and the per-payer
  // cap is a separate control that would otherwise bind first (it did, when
  // these rows all shared one payer - the run-cap assertion then measured the
  // per-payer cap instead).
  const rows = Array.from({ length: 12 }, (_, i) => mk({ id: i + 1, priceUsd: 0.2, payer: `0xP${i}` }));
  const p2 = planRefunds(rows, { senders: SENDERS, maxEachUsd: 0.25, maxTotalUsd: 1 });
  ok(p2.send.length === 5 && p2.totalUsd === 1, `run cap enforced (sent ${p2.send.length}, $${p2.totalUsd})`);
  ok((p2.held[Object.keys(p2.held).find((k) => /deferred/.test(k))] || []).length === 7, "overflow is deferred and listed");
}

// 9. A chain with no sender keeps its debt ON the ledger and says so - the
//    silent-drop is the failure mode this planner exists to prevent.
{
  const p = planRefunds([mk({ network: "solana:mainnet" })], { senders: SENDERS });
  ok(p.send.length === 0 && Object.keys(p.held).some((k) => /no sender\/key for solana/.test(k)), "solana held with the reason named");
  const p2 = planRefunds([mk({ network: "cosmos:hub" })], { senders: SENDERS });
  ok(Object.keys(p2.held).some((k) => /unsupported network/.test(k)), "an unknown chain is unsupported, not guessed");
}

// 10. Guard rails: no payer, zero amount, already-resolved rows.
{
  const p = planRefunds([mk({ payer: null }), mk({ priceUsd: 0 }), mk({ status: "paid" })], { senders: SENDERS });
  ok(p.send.length === 0, "no-payer, zero-amount and resolved rows never send");
  ok(Object.keys(p.held).some((k) => /no payer/.test(k)) && Object.keys(p.held).some((k) => /zero amount/.test(k)),
    "each held bucket names its reason");
}

// 11. familyOf routing - the wrong family would use the wrong signer.
{
  ok(familyOf("eip155:42220") === "evm", "celo -> evm family");
  ok(familyOf("stellar:pubnet") === "stellar", "stellar family");
  ok(familyOf("algorand:wGHE2Pw") === "algorand", "algorand family");
  ok(familyOf("solana:5eykt4") === "solana", "solana family");
  ok(familyOf("") === "unknown" && familyOf(null) === "unknown", "empty/None -> unknown, never a default family");
}


// ---- abuse resistance (the "can someone milk the wallet" review) ----

// 12. PER-PAYER CAP. Gas is sponsored for buyers on EVM, so one wallet can
//     force charged-failures for free while every refund costs US gas. Each
//     debt is real, so the answer is a bound per wallet - not a refusal.
{
  const rows = Array.from({ length: 10 }, (_, i) => mk({ id: i + 1, priceUsd: 0.1, payer: "0xGRIEFER" }));
  const p = planRefunds(rows, { senders: SENDERS, maxPerPayerUsd: 0.5, maxTotalUsd: 100 });
  ok(p.send.length === 5, `one wallet is capped per run (sent ${p.send.length}/10)`);
  ok(Object.keys(p.held).some((k) => /per-payer cap/.test(k)), "the rest are held under a named per-payer reason");
}

// 13. The per-payer cap is PER WALLET, not global - one abuser must not block
//     everyone else's refunds.
{
  const rows = [
    mk({ id: 1, priceUsd: 0.5, payer: "0xGRIEFER" }),
    mk({ id: 2, priceUsd: 0.5, payer: "0xGRIEFER" }),
    mk({ id: 3, priceUsd: 0.1, payer: "0xHONEST" }),
  ];
  const p = planRefunds(rows, { senders: SENDERS, maxPerPayerUsd: 0.5, maxTotalUsd: 100, maxEachUsd: 1 });
  ok(p.send.some((r) => r.payer === "0xHONEST"), "an innocent payer still gets refunded while another is capped");
  ok(p.send.filter((r) => r.payer === "0xGRIEFER").length === 1, "the capped wallet gets exactly its allowance");
}

// 14. Dust floor is OFF by default - a real debt is owed however small, and
//     silently withholding one is the failure mode this pipeline prevents.
{
  const p = planRefunds([mk({ priceUsd: 0.001 })], { senders: SENDERS });
  ok(p.send.length === 1, "a $0.001 debt is repaid by default");
  const p2 = planRefunds([mk({ priceUsd: 0.001 })], { senders: SENDERS, minRefundUsd: 0.01 });
  ok(p2.send.length === 0 && Object.keys(p2.held).some((k) => /dust floor/.test(k)),
    "an explicit floor holds it, loudly, rather than dropping it");
}


// 15. THE MINT GUARD. A debt requires positive proof of settlement. The alarm
//     may stay loud on ambiguity; money may not. An unreadable or legacy
//     receipt reaching the debt path would create refundable rows for calls
//     nobody paid for - and with no tx to key on, one per slug per minute.
{
  ok(receiptProvesCharge({ success: true }) === true, "explicit success:true proves the charge");
  ok(receiptProvesCharge({ success: false }) === false, "a rejected settle is not a debt (the buyer kept their money)");
  ok(receiptProvesCharge(null) === false, "an UNREADABLE receipt never mints a debt");
  ok(receiptProvesCharge({}) === false, "a receipt with no success field never mints a debt");
  ok(receiptProvesCharge({ success: "true" }) === false, "a truthy STRING is not proof - strict true only");
  ok(receiptProvesCharge({ success: 1 }) === false, "a truthy number is not proof either");
  ok(receiptProvesCharge("success") === false && receiptProvesCharge(undefined) === false,
    "non-objects are never proof");
}


// 16. THE DOUBLE-REFUND WINDOW. Verification proves we were PAID; it can never
//     prove we have not already refunded, and it stays true forever. So a row
//     whose money left but whose mark-paid failed would be re-sent by the next
//     run. Claiming before broadcast turns that into a stuck row for a human.
{
  __resetRefunds();
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xC", priceUsd: 0.001, tx: "0xclaimtest" });
  const r = listRefunds().find((x) => x.evidence === "0xclaimtest");
  ok(claimRefundForSend(r.id) === true, "an owed row can be claimed for sending");
  ok(claimRefundForSend(r.id) === false, "a claimed row cannot be claimed again (no second sender)");
  ok(listRefunds({ status: "owed" }).some((x) => x.id === r.id) === false,
    "a claimed row leaves the owed queue, so the next run will not re-send it");
  ok(listRefunds({ status: "sending" }).some((x) => x.id === r.id) === true,
    "it is visible as sending - stuck, not lost");
  ok(markRefundPaid(r.id, "0xoutbound") === true, "the sender can complete it to paid");
  ok(refundTotals().paid.n === 1, "and it counts as paid");
}

// 16b. A stuck send a human checked on chain goes back to owed, with a note.
{
  __resetRefunds();
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xE", priceUsd: 0.001, tx: "0xstuck" });
  const r = listRefunds().find((x) => x.evidence === "0xstuck");
  ok(releaseStuckSend(r.id, "chain checked") === false, "an owed row is not 'released' (only sending rows)");
  claimRefundForSend(r.id);
  ok(releaseStuckSend(r.id, "") === false, "release without a note is refused");
  ok(releaseStuckSend(r.id, "chain checked: no transfer, nonce unchanged") === true, "a sending row with a note goes back to owed");
  ok(listRefunds({ status: "owed" }).some((x) => x.id === r.id), "and is in the owed queue again");
  ok(claimRefundForSend(r.id) === true, "so the next run can claim and pay it");
  markRefundPaid(r.id, "0xout");
  ok(releaseStuckSend(r.id, "oops") === false, "a paid row can never be released back to owed");
}

// 16b2. A decide-execute run's unspent budget (class decide-unspent) is an
//       owed row like any other: listed, and read on the alarm word only
//       past the same notice grace.
{
  __resetRefunds();
  const { decideUnspentNote, isDecideUnspentRefund } = await import("../src/tools/decide-kit.js");
  recordRefundOwed({ slug: "decide-execute", network: "eip155:8453", payer: "0xD", priceUsd: 0.01, tx: "0xdecide", httpStatus: 200, requestId: "run_x", note: decideUnspentNote("run_x") });
  const row = listRefunds({ status: "owed" }).find((x) => x.evidence === "0xdecide");
  ok(row && isDecideUnspentRefund(row) && row.priceUsd === 0.01, `a decide-unspent row is listed owed under its class (${row?.note})`);
  ok(refundAlarmStatus().status === "ok", "...reads ok inside the notice grace");
  const past = refundAlarmStatus({ now: Date.now() + 16 * 60_000 });
  ok(past.status === "owed" && past.owedCount === 1, "...and owed past it, like every other buyer's debt");
  __resetRefunds();
}

// 16c. The alarm word: owed too long reads "aging", a row left mid-send reads
//      "stuck", and the public view never needs more than the word.
{
  __resetRefunds();
  ok(refundAlarmStatus().status === "ok", "an empty ledger reads ok");
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xF", priceUsd: 0.001, tx: "0xfresh" });
  ok(refundAlarmStatus().status === "ok", "a debt younger than the notice grace reads ok");
  const noticed = refundAlarmStatus({ now: Date.now() + 16 * 60_000 });
  ok(noticed.status === "owed" && noticed.owedCount === 1 && noticed.owedBuyers === 1, `any buyer's debt past the 15 min grace reads owed, with counts for the operator (${JSON.stringify(noticed)})`);
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xF", priceUsd: 0.002, tx: "0xfresh2" });
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xG", priceUsd: 0.003, tx: "0xfresh3" });
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xBURN", priceUsd: 0.003, tx: "0xsynth", synthetic: true });
  const many = refundAlarmStatus({ now: Date.now() + 16 * 60_000 });
  ok(many.owedCount === 3 && many.owedBuyers === 2, `owed counts rows and distinct buyers, our synthetic rows left out (${many.owedCount} rows, ${many.owedBuyers} buyers)`);
  for (const ev of ["0xfresh2", "0xfresh3", "0xsynth"]) markRefundVoid(listRefunds().find((x) => x.evidence === ev).id, "test");
  ok(refundAlarmStatus({ now: Date.now() + 16 * 60_000, noticeMinutes: 30 }).status === "ok", "the grace is a parameter (REFUND_OWED_NOTICE_MINUTES on the server)");
  const later = Date.now() + 49 * 3600_000;
  const a = refundAlarmStatus({ now: later });
  ok(a.status === "aging" && a.agingCount === 1, "a debt owed past 48 h reads aging");
  const r = listRefunds().find((x) => x.evidence === "0xfresh");
  claimRefundForSend(r.id);
  ok(refundAlarmStatus().status === "ok", "a row claimed seconds ago (a run in progress) is not stuck");
  ok(refundAlarmStatus({ now: Date.now() + 31 * 60_000 }).status === "stuck", "a row mid-send past 30 min reads stuck");
  releaseStuckSend(r.id, "chain checked");
  ok(refundAlarmStatus({ now: Date.now() + 31 * 60_000 }).status === "owed", "releasing it clears stuck: back to owed (not yet aging)");
  claimRefundForSend(r.id);
  markRefundPaid(r.id, "0xout2");
  ok(refundAlarmStatus({ now: later }).status === "ok", "a paid debt never alarms");
}

// 16d. A debt to one of our own payers (a wallet of ours, the CI burner, our
//      own credits key: a test purchase of ours) makes none of the alarm's
//      words, however old. The row is recorded, listed and counted as owed;
//      only the word leaves it out. A buyer's debt beside it still alarms.
{
  __resetRefunds();
  const OURS = new Set(["0xburner", "GOURSTELLARWALLET"]);
  const ownPayer = (p) => OURS.has(p);
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xburner", priceUsd: 0.001, tx: "0xown1" });
  recordRefundOwed({ slug: "hash", network: "stellar:pubnet", payer: "GOURSTELLARWALLET", priceUsd: 0.001, tx: "0xown2" });
  const DAY = 86_400_000;
  const far = Date.now() + 40 * DAY;
  const plain = refundAlarmStatus({ now: far });
  ok(plain.status === "overdue" && plain.agingCount === 2 && !("ownOwedCount" in plain), `control: with no own payers named, those two debts read as before (${plain.status}, aging ${plain.agingCount})`);
  const mine = refundAlarmStatus({ now: far, ownPayer });
  ok(mine.status === "ok" && mine.agingCount === 0 && mine.owedCount === 0 && mine.overdueCount === 0 && mine.oldestOwedHours === null && mine.ownOwedCount === 2, `debts owed only to our own payers read ok at 40 days, counted apart (${JSON.stringify(mine)})`);
  ok(listRefunds({ status: "owed" }).length === 2 && refundTotals().owed.n === 2, "the rows are still owed in the ledger: listed and in the totals");
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xbuyer", priceUsd: 0.002, tx: "0xtheirs" });
  const notice = refundAlarmStatus({ now: Date.now() + 16 * 60_000, ownPayer });
  ok(notice.status === "owed" && notice.owedCount === 1 && notice.owedBuyers === 1 && notice.ownOwedCount === 2, `a buyer's debt beside them reads owed past the notice, counted alone (${notice.owedCount} row, ${notice.owedBuyers} buyer)`);
  const aging = refundAlarmStatus({ now: Date.now() + 49 * 3600_000, ownPayer });
  ok(aging.status === "aging" && aging.agingCount === 1 && aging.oldestOwedHours === 49, `and aging past 48 h, its own age (${aging.agingCount} row, ${aging.oldestOwedHours} h)`);
  const overdue = refundAlarmStatus({ now: far, ownPayer });
  ok(overdue.status === "overdue" && overdue.overdueCount === 1, "and overdue past the overdue age");
  // A synthetic row of a payer that is not ours keeps its place: in aging, out of owed and overdue.
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xprobe", priceUsd: 0.001, tx: "0xsynth2", synthetic: true });
  const withSynth = refundAlarmStatus({ now: far, ownPayer }), noOwn = refundAlarmStatus({ now: far });
  ok(withSynth.agingCount === 2 && withSynth.owedCount === 1 && withSynth.overdueCount === 1 && noOwn.agingCount === 4 && noOwn.owedCount === 3, `a synthetic row counts where it did before (aging ${withSynth.agingCount}, owed ${withSynth.owedCount}; without own payers named ${noOwn.agingCount} and ${noOwn.owedCount})`);
  // A send to one of our own stuck mid-way still reads stuck: that is a transfer to check.
  const own = listRefunds({ status: "owed" }).find((x) => x.evidence === "0xown1");
  claimRefundForSend(own.id);
  ok(refundAlarmStatus({ now: Date.now() + 31 * 60_000, ownPayer }).status === "stuck", "a row to one of our own left mid-send still reads stuck");
  releaseStuckSend(own.id, "chain checked");
  // A predicate that throws is read as not ours: the alarm rings.
  const thrown = refundAlarmStatus({ now: far, ownPayer: () => { throw new Error("list unreadable"); } });
  ok(thrown.status === "overdue" && thrown.agingCount === 4 && thrown.ownOwedCount === 0, "an own-payer check that throws excuses nothing");
  __resetRefunds();
}

// 17. A claim cannot resurrect a resolved debt.
{
  __resetRefunds();
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xD", priceUsd: 0.001, tx: "0xdone" });
  const r = listRefunds().find((x) => x.evidence === "0xdone");
  markRefundVoid(r.id, "written off in test");
  ok(claimRefundForSend(r.id) === false, "a voided row can never be claimed for sending");
}


// 18. THE PUBLIC-LOG RULE. This repo is public, so Actions logs are
//     world-readable, and the project's standing rule is "counts only, never
//     addresses - a per-day roster of who pays us is a customer list". The
//     refund run must not print one, and it printed the whole plan BEFORE the
//     live check, so even a dry run published it.
{
  const src = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
  const logLines = src.split("\n").filter((l) => /console\.(log|warn|error)/.test(l));
  const leaks = logLines.filter((l) => /\$\{(r|row)\.payer\}|\$\{(r|row)\.evidence\}|\$\{tx\}|proof\.tx/.test(l));
  ok(leaks.length === 0, `no log line prints a raw payer, evidence or tx (${leaks.length} found)`);
  // A thrown Error reaches the same public log through the catch-all, so the
  // THROW sites matter as much as the console lines - one of them printed the
  // address verbatim.
  const throwLeaks = src.split("\n").filter((l) => /throw new Error/.test(l) && /\$\{row\.payer\}/.test(l));
  ok(throwLeaks.length === 0, `no thrown error interpolates a raw payer (${throwLeaks.length} found)`);
  ok(/createHmac\(/.test(src), "the log tag is KEYED - an unsalted digest over an enumerable buyer set is confirmable, not private");
  ok(/createHash\(/.test(src) && /payer:\$\{/.test(src.replace(/\\/g, "")) === false || /tag\(/.test(src),
    "addresses are logged through a non-reversible tag");
  // The asset/payTo source falls back to a one-cent route for any rail the
  // sub-cent 402 does not offer right now (Algorand while the facilitator's
  // sponsored sub-cent allowance is spent), so those debts do not hold for
  // want of an asset id - and it only FILLS gaps, never overrides the first.
  ok(/accepts402\("\/api\/solidity-scan", \{\}\)\) if \(!byNet\[a\.network\]\) byNet\[a\.network\] = a;/.test(src),
    "a rail missing from the sub-cent 402 is read from the one-cent route, filling gaps only");
}


// 19. CAPS MUST FAIL CLOSED. They come from free-text workflow inputs, and
//     Number("$2") is NaN - every `x > NaN` is false, so a malformed cap did
//     not clamp, it DISAPPEARED. Measured before the fix: a "$2" run cap sent
//     40 refunds totalling $10 where "2" sent 8 totalling $2. That is the one
//     direction this pipeline must never fail, reachable by a single typo.
{
  const rows = Array.from({ length: 40 }, (_, i) => mk({ id: i + 1, priceUsd: 0.25, payer: `0xP${i}` }));
  const nan = planRefunds(rows, { senders: SENDERS, maxEachUsd: Number("$0.25"), maxTotalUsd: Number("$2") });
  ok(nan.send.length === 0, `a NaN cap holds every row instead of sending (${nan.send.length})`);
  // Each cap is asserted ALONE. With several NaN at once every guard covers
  // the others, so a mutation of any single comparison survives - the caps
  // must each fail closed on their own.
  const onlyEach = planRefunds(rows, { senders: SENDERS, maxEachUsd: Number("$0.25"), maxTotalUsd: 1e9, maxPerPayerUsd: 1e9 });
  ok(onlyEach.send.length === 0, `a NaN per-refund cap alone holds everything (${onlyEach.send.length})`);
  const onlyTotal = planRefunds(rows, { senders: SENDERS, maxEachUsd: 1e9, maxTotalUsd: Number("$2"), maxPerPayerUsd: 1e9 });
  ok(onlyTotal.send.length === 0, `a NaN run cap alone holds everything (${onlyTotal.send.length})`);
  const onlyPayer = planRefunds(rows, { senders: SENDERS, maxEachUsd: 1e9, maxTotalUsd: 1e9, maxPerPayerUsd: Number("x") });
  ok(onlyPayer.send.length === 0, `a NaN per-payer cap alone holds everything (${onlyPayer.send.length})`);
  const good = planRefunds(rows, { senders: SENDERS, maxEachUsd: 0.25, maxTotalUsd: 2 });
  ok(good.send.length === 8 && good.totalUsd === 2, `a valid cap still works (${good.send.length} rows, $${good.totalUsd})`);
  const nanPayer = planRefunds(rows, { senders: SENDERS, maxPerPayerUsd: Number("abc") });
  ok(nanPayer.send.length === 0, "a NaN per-payer cap holds too");
}


// 20. A PLACEHOLDER IS NOT EVIDENCE. A sender reading the wrong field off an
//     SDK response yields the STRING "undefined", which passes a non-empty
//     check while proving nothing - in the one column the ledger treats as
//     proof of repayment. (The Algorand sender did exactly this: algosdk v3
//     returns `txid`, the code read `txId`.)
{
  __resetRefunds();
  recordRefundOwed({ slug: "hash", network: "algorand:x", payer: "AAA", priceUsd: 0.001, tx: "algo-placeholder" });
  const r = listRefunds().find((x) => x.evidence === "algo-placeholder");
  for (const junk of ["undefined", "null", "NaN", "false", "0", "  undefined  "]) {
    ok(markRefundPaid(r.id, junk) === false, `"${junk.trim()}" is refused as a refund tx`);
  }
  ok(markRefundPaid(r.id, "REALTXID123") === true, "a real tx id still resolves the row");
}


// 21. THE PAYTO SET MUST NOT FOLD CASE OFF EVM. This is the caller-path
//     function the verifier tests never touch - they pass payToSetFor
//     directly - and the first version lowercased EVERY address. Correct for
//     EVM, fatal for base32/base58: the Algorand indexer returns
//     C7IIHG7SPL...OY2XIE and a folded copy never matches, so every Algorand
//     and Solana debt would have been held forever. Same rule stated in
//     src/payer.js and src/revenue-ledger.js.
{
  const ALGO = "C7IIHG7SPLPZ5H7ZT6HW3UV2OQMQQE6Y2HBNGZXSLRJULE42BEE2OY2XIE";
  const SOL = "J7aN3PLJnTCF5qpEnvJHJsnCjcGuqC2rYtEM8Gv3xwg";
  const EVM = "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0";
  const s = ourPayToSet({
    "eip155:8453": { payTo: EVM },
    "algorand:x": { payTo: ALGO },
    "solana:y": { payTo: SOL },
  }, {});
  ok([...s.get("algorand:x")].includes(ALGO), "Algorand base32 payTo is preserved verbatim");
  ok([...s.get("solana:y")].includes(SOL), "Solana base58 payTo is preserved verbatim");
  ok([...s.get("eip155:8453")].includes(EVM.toLowerCase()), "EVM payTo IS folded (case-insensitive by spec)");

  // The spending wallets from env follow the same rule.
  const s2 = ourPayToSet(
    { "eip155:8453": { payTo: EVM }, "algorand:x": { payTo: ALGO } },
    { X402_UPSTREAM_BUYER_ADDRESS: "0x7706D81E18AD403BCD6E9A0616B288E16744121A",
      ALGORAND_UPSTREAM_BUYER_ADDRESS: "W4GZHN36AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
  );
  ok([...s2.get("algorand:x")].includes("W4GZHN36AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
    "the AVM spending wallet keeps its case too");
  ok([...s2.get("eip155:8453")].includes("0x7706d81e18ad403bcd6e9a0616b288e16744121a"),
    "the EVM spending wallet is folded");
  ok(s2.get("eip155:8453").size === 2, "both EVM wallets are accepted, not one replacing the other");
}

// 22. A DISCONNECT ON A ROUTE WHOSE EFFECT WAS DELIVERED IS A REVIEW, NOT A
//     REFUND. The serving side books a buyer who closed the socket before the
//     first byte as http 499 (recordHangupDebt), and never forgives one on a
//     route whose effect outlives the answer (hasLastingEffect): the router
//     tiers had already paid an outside seller from our wallet, a memory write
//     or an attestation had already landed. Those rows stay owed and are
//     listed in their own bucket; only an explicit opt-in repays them.
{
  const hang = (over) => mk({ status: "owed", httpStatus: 499, ...over });
  const p = planRefunds([
    hang({ id: 1, slug: "route-execute-plus", priceUsd: 0.05, payer: "0xR1" }),
    hang({ id: 2, slug: "route-execute", priceUsd: 0.01, payer: "0xR2" }),
  ], { senders: SENDERS });
  ok(p.send.length === 0 && (p.held[LASTING_HANGUP_HOLD] || []).length === 2,
    `a route-execute disconnect is held in its own bucket by default (sent ${p.send.length}, held ${(p.held[LASTING_HANGUP_HOLD] || []).length})`);
  ok(/include_lasting_hangups/.test(LASTING_HANGUP_HOLD), "the bucket names the input that releases it");

  const every = planRefunds(LASTING_EFFECT_SLUG_LIST.map((slug, i) => hang({ id: 100 + i, slug, payer: `0xL${i}`, priceUsd: 0.001 })), { senders: SENDERS });
  ok(every.send.length === 0 && (every.held[LASTING_HANGUP_HOLD] || []).length === LASTING_EFFECT_SLUG_LIST.length,
    `every lasting-effect slug is held on a disconnect (${LASTING_EFFECT_SLUG_LIST.length} slugs, one list shared with the serving side)`);
  ok(isLastingEffectHangup({ slug: "route-execute", httpStatus: "499" }), "a status that arrives as text still reads as a disconnect");

  // Controls: the honest paths are exactly as before.
  const honest = planRefunds([
    mk({ id: 10, slug: "route-execute", httpStatus: 500, payer: "0xH1", priceUsd: 0.01 }),  // an answer that failed
    mk({ id: 11, slug: "route-execute", payer: "0xH2", priceUsd: 0.01 }),                   // no status recorded
    hang({ id: 12, slug: "hash", payer: "0xH3", hangupReason: "settled in flight" }),       // a disconnect on an ordinary route
    hang({ id: 13, slug: "memory-read", payer: "0xH4", hangupReason: "no ticket" }),        // a reader leaves nothing behind
  ], { senders: SENDERS });
  ok(honest.send.map((r) => r.id).join(",") === "10,11,12,13" && !honest.held[LASTING_HANGUP_HOLD],
    `a failed answer, an unrecorded status and a disconnect on an ordinary route all plan to send (${honest.send.map((r) => r.id)})`);

  // Opted in, the same rows plan to send, still under every cap.
  const optIn = planRefunds([
    hang({ id: 20, slug: "route-execute-plus", priceUsd: 0.05, payer: "0xO1" }),
    hang({ id: 21, slug: "memory-write", payer: "0xO2" }),
  ], { senders: SENDERS, includeLastingHangups: true });
  ok(optIn.send.length === 2 && !optIn.held[LASTING_HANGUP_HOLD], "with include_lasting_hangups the held rows plan to send");
  const optInCapped = planRefunds([hang({ id: 22, slug: "route-execute-max", priceUsd: 0.55, payer: "0xO3" })],
    { senders: SENDERS, includeLastingHangups: true, maxEachUsd: 0.25 });
  ok(optInCapped.send.length === 0 && (optInCapped.held["over per-refund cap $0.25"] || []).length === 1,
    "opting in does not lift the per-refund cap");

  // Lifting a cap does not release them: the hold is its own rule.
  const lifted = planRefunds([hang({ id: 30, slug: "route-execute-max", priceUsd: 0.55, payer: "0xM1" })],
    { senders: SENDERS, maxEachUsd: 1, maxTotalUsd: 100, maxPerPayerUsd: 100 });
  ok(lifted.send.length === 0 && (lifted.held[LASTING_HANGUP_HOLD] || []).length === 1,
    "raising max_each_usd does not release a held disconnect");

  // Held before the caps, so a held row takes no share of the budget.
  const budget = planRefunds([
    hang({ id: 40, slug: "route-execute", priceUsd: 0.25, payer: "0xSAME" }),
    mk({ id: 41, slug: "hash", httpStatus: 502, priceUsd: 0.25, payer: "0xSAME" }),
  ], { senders: SENDERS, maxPerPayerUsd: 0.25, maxTotalUsd: 0.25 });
  ok(budget.send.map((r) => r.id).join(",") === "41",
    "a held disconnect does not use up the wallet's or the run's budget for an honest debt");
}

// 23. A REPEAT HANG-UP IS A REVIEW, NOT A REFUND. A disconnect is booked as
//     owed (http 499) only when no forgiveness ticket covered it; when the
//     reason is a spent budget (this wallet, this IP, the whole service), the
//     caller had already abandoned its window's worth of runs, and repaying
//     each debt would make every further abandoned run free. Held in its own
//     bucket, before the caps, released only by an explicit opt-in.
{
  const hang = (over) => mk({ status: "owed", httpStatus: 499, ...over });
  const p = planRefunds([
    hang({ id: 1, slug: "v1-images-pro", priceUsd: 0.05, payer: "0xP1", hangupReason: "payer budget" }),
    hang({ id: 2, slug: "v1-images-pro", priceUsd: 0.05, payer: "0xP2", hangupReason: "ip budget" }),
    hang({ id: 3, slug: "hash", priceUsd: 0.001, payer: "0xP3", hangupReason: "global budget" }),
    hang({ id: 4, slug: "hash", priceUsd: 0.001, payer: "0xP4" }),   // booked before the reason was stored
  ], { senders: SENDERS });
  ok(p.send.length === 0 && (p.held[REPEAT_HANGUP_HOLD] || []).map((r) => r.id).join(",") === "1,2,3,4",
    `budget-denied and reasonless disconnects are held in their own bucket (sent ${p.send.map((r) => r.id)}, held ${(p.held[REPEAT_HANGUP_HOLD] || []).map((r) => r.id)})`);
  ok(/include_repeat_hangups/.test(REPEAT_HANGUP_HOLD), "the bucket names the input that releases it");
  ok(!isRepeatHangup({ httpStatus: 500, hangupReason: "payer budget" }), "only a disconnect (499) can be a repeat hang-up");

  // Controls: every other disconnect is an ordinary debt, as before.
  const honest = planRefunds([
    hang({ id: 10, slug: "hash", payer: "0xH1", hangupReason: "settled in flight" }),
    hang({ id: 11, slug: "hash", payer: "0xH2", hangupReason: "no ticket" }),
    hang({ id: 12, slug: "v1-images-pro", priceUsd: 0.05, payer: "0xH3", hangupReason: "over per-key budget" }),
    hang({ id: 13, slug: "hash", payer: "0xH4", hangupReason: "disabled" }),
    mk({ id: 14, slug: "hash", httpStatus: 502, payer: "0xH5" }),
  ], { senders: SENDERS });
  ok(honest.send.map((r) => r.id).join(",") === "10,11,12,13,14" && !honest.held[REPEAT_HANGUP_HOLD],
    `in-flight, ticketless, over-key, disabled and failed-answer debts all plan to send (${honest.send.map((r) => r.id)})`);

  // A lasting-effect disconnect stays in its own bucket whatever its reason.
  const lasting = planRefunds([hang({ id: 20, slug: "route-execute", payer: "0xL1", hangupReason: "lasting effect" }),
    hang({ id: 21, slug: "memory-write", payer: "0xL2" })], { senders: SENDERS });
  ok((lasting.held[LASTING_HANGUP_HOLD] || []).length === 2 && !lasting.held[REPEAT_HANGUP_HOLD],
    "a lasting-effect disconnect is held under its own reason, not counted twice");

  // Opted in, they plan to send, still under every cap; lifting a cap alone does not.
  const optIn = planRefunds([
    hang({ id: 30, slug: "hash", payer: "0xO1", hangupReason: "payer budget" }),
    hang({ id: 31, slug: "v1-images-pro", priceUsd: 0.5, payer: "0xO2", hangupReason: "ip budget" }),
  ], { senders: SENDERS, includeRepeatHangups: true, maxEachUsd: 0.25 });
  ok(optIn.send.map((r) => r.id).join(",") === "30" && (optIn.held["over per-refund cap $0.25"] || []).length === 1,
    "with include_repeat_hangups they plan to send, and the per-refund cap still applies");
  const lifted = planRefunds([hang({ id: 40, slug: "hash", payer: "0xM1", hangupReason: "global budget" })],
    { senders: SENDERS, maxEachUsd: 1, maxTotalUsd: 100, maxPerPayerUsd: 100 });
  ok((lifted.held[REPEAT_HANGUP_HOLD] || []).length === 1, "raising the caps does not release a repeat hang-up");
  const shared = planRefunds([
    hang({ id: 50, slug: "hash", priceUsd: 0.25, payer: "0xSAME", hangupReason: "payer budget" }),
    mk({ id: 51, slug: "hash", httpStatus: 502, priceUsd: 0.25, payer: "0xSAME" }),
  ], { senders: SENDERS, maxPerPayerUsd: 0.25, maxTotalUsd: 0.25 });
  ok(shared.send.map((r) => r.id).join(",") === "51", "a held repeat hang-up takes no share of the wallet's or the run's budget");

  // The ledger stores the reason, and only a bounded string.
  __resetRefunds();
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xRR", priceUsd: 0.001, tx: "0xreason1", httpStatus: 499, hangupReason: "payer budget" });
  recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xRR", priceUsd: 0.001, tx: "0xreason2", httpStatus: 502 });
  const stored = listRefunds({ status: "owed" });
  ok(stored.find((r) => r.evidence === "0xreason1")?.hangupReason === "payer budget"
    && stored.find((r) => r.evidence === "0xreason2")?.hangupReason === null,
    "the ledger keeps a disconnect's reason and leaves every other debt's NULL");
}

// ---- EVM refunds carry a UTF-8 memo after the transfer arguments ----
{
  const tx = "0x" + "ab".repeat(32);
  ok(refundMemo({ evidence: tx }) === `agent402 refund for ${tx}` && refundMemo({ evidence: "0xpayer|research|123" }) === "agent402 refund", "the memo names the settlement tx only when the row holds a real transaction hash");
  ok(Buffer.from(refundMemoHex({ evidence: tx }).slice(2), "hex").toString("utf8") === `agent402 refund for ${tx}`, "the memo hex decodes back to the same UTF-8 text");
  const { encodeFunctionData, decodeFunctionData, concat } = await import("viem");
  const abi = [{ type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }];
  const to = "0x" + "11".repeat(20);
  const data = concat([encodeFunctionData({ abi, functionName: "transfer", args: [to, 600000n] }), refundMemoHex({ evidence: tx })]);
  const d = decodeFunctionData({ abi, data });
  ok(d.functionName === "transfer" && d.args[0].toLowerCase() === to && d.args[1] === 600000n, "transfer calldata with the memo suffix still decodes to the same recipient and amount");
  const src = readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
  // The calldata is built in the pre-claim step (prepareEvm) and the sender
  // signs and broadcasts exactly that data.
  const prep = src.slice(src.indexOf("export async function prepareEvm"), src.indexOf("async function sendEvm"));
  const send = src.slice(src.indexOf("async function sendEvm"), src.indexOf("async function sendStellar"));
  ok(/concat\(\[encodeFunctionData\(\{ abi: ERC20, functionName: "transfer"[^\n]*refundMemoHex\(row\)\]\)/.test(prep) && /prepareTransactionRequest\(\{ to: token, data, gas \}\)/.test(send) && /sendRawTransaction\(\{ serializedTransaction: serialized \}\)/.test(send) && !/writeContract/.test(prep + send), "the EVM sender sends the transfer with the memo suffix appended");
}

// EVM transaction hashes are hex, so two spellings of one hash are one
// payment: one debt row, found under either spelling. Base58 and base32 ids
// are case-sensitive and are never folded.
{
  __resetRefunds();
  const { refundByEvidence, refundsByTransaction, voidOwedOnClaim } = await import("../src/refund-ledger.js");
  const hex = "aBcDeF0123456789".repeat(4);
  const upper = `0x${hex.toUpperCase()}`, mixed = `0x${hex}`, lower = `0x${hex.toLowerCase()}`;
  const base = { slug: "case", network: "eip155:8453", payer: "0xAbCd000000000000000000000000000000000009", priceUsd: 0.001, httpStatus: 502 };
  ok(recordRefundOwed({ ...base, tx: upper }) === true, "an EVM hash in capitals books the debt");
  ok(recordRefundOwed({ ...base, tx: mixed }) === false, "the same EVM hash in mixed case is the same debt");
  ok(listRefunds().filter((r) => r.slug === "case").length === 1, "one owed row for one payment under two spellings");
  ok(listRefunds().find((r) => r.slug === "case")?.evidence === lower, "an EVM hash is keyed in lowercase");
  ok(refundByEvidence(upper)?.evidence === lower && refundByEvidence(mixed)?.evidence === lower, "the row is found under any spelling of its hash");
  ok(refundsByTransaction(upper).length === 1, "a transaction's debts are found under any spelling");
  const sol = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
  const algo = "TXIDALGORANDBASE32ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCD";
  ok(recordRefundOwed({ ...base, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", tx: sol }) === true && refundByEvidence(sol)?.evidence === sol, "a Solana signature is stored exactly as given");
  ok(recordRefundOwed({ ...base, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", tx: sol.toLowerCase() }) === true, "a Solana signature in another case is another id, never folded");
  ok(recordRefundOwed({ ...base, network: "algorand:mainnet", tx: algo }) === true && refundByEvidence(algo)?.evidence === algo && !refundByEvidence(algo.toLowerCase()), "an Algorand id is stored and read exactly as given");
  // A row an earlier build wrote in mixed case still matches: a new debt for
  // it is a duplicate, and reads and owed-row changes reach it.
  const { __insertRefundVerbatim } = await import("../src/refund-ledger.js");
  const legacyHex = `0x${"F0e1D2c3B4a59687".repeat(4)}`;
  ok(__insertRefundVerbatim({ evidence: legacyHex, slug: "legacy", network: "eip155:8453", payer: base.payer, priceUsd: 0.001 }), "a mixed-case row as an earlier build wrote it");
  ok(recordRefundOwed({ ...base, slug: "legacy", tx: legacyHex.toLowerCase() }) === false, "a debt for a hash already booked in mixed case is a duplicate");
  ok(listRefunds().filter((r) => r.slug === "legacy").length === 1, "one row for the legacy payment");
  ok(refundByEvidence(legacyHex.toLowerCase())?.evidence === legacyHex && refundsByTransaction(legacyHex.toUpperCase()).length === 1, "the legacy mixed-case row is read under the lowercase spelling");
  ok(voidOwedOnClaim(legacyHex.toUpperCase(), "served on the resend") === true && refundByEvidence(legacyHex)?.status === "void", "an owed-row change reaches the legacy mixed-case row");
  // Every owed-row change keyed on evidence reaches the row under another spelling.
  const { renoteOwedRefund, restateOwedAsHandlerFailure, voidOwedForServe, reopenHeldClaim, promoteOwedToHangup, renoteVoidRefund } = await import("../src/refund-ledger.js");
  const h = `0x${"9a8B7c6D5e4F3a2b".repeat(4)}`, H = h.toUpperCase().replace(/^0X/, "0x");
  recordRefundOwed({ ...base, slug: "changes", tx: h.toLowerCase(), note: "n1" });
  ok(renoteOwedRefund(H, "n1", "n2") === true, "renote reaches the row under another spelling");
  ok(restateOwedAsHandlerFailure(H, { from: "n2", httpStatus: 502, append: "failed" }) === true, "restate reaches the row under another spelling");
  ok(voidOwedForServe(H, "held") === true && refundByEvidence(h)?.status === "void", "the serve hold reaches the row under another spelling");
  ok(reopenHeldClaim(H, { held: refundByEvidence(h)?.note, httpStatus: 502, note: "n3" }) === true && refundByEvidence(h)?.status === "owed", "reopen reaches the row under another spelling");
  ok(promoteOwedToHangup(H, { from: "n3", hangupReason: "payer budget", append: "hung up" }) === true && refundByEvidence(h)?.httpStatus === 499, "promote reaches the row under another spelling");
  voidOwedForServe(h, "held2");
  ok(renoteVoidRefund(H, refundByEvidence(h)?.note, "served") === true && refundByEvidence(h)?.note === "served", "renote of a void row reaches it under another spelling");
}

// ---- the large crawl's one row a settlement (src/refund-ledger.js raiseCrawlOwed) ----
{
  const { unreadNote } = await import("../src/tools/crawl-large-kit.js");
  const { isLargeCrawlUnreadRefund } = await import("../src/tools/crawl-large-price.js");
  const { refundsByTransaction } = await import("../src/refund-ledger.js");
  const tx = (n) => `0x${String(n).padStart(64, "c")}`;
  const crawlRows = (t) => refundsByTransaction(t);
  {
    // A row raised by a lost answer's debt is held in both readings: its note (the refund run) and its reason (the lookup).
    const { lostAnswerDebt } = await import("../src/idempotency-files.js");
    const { publicRefundStatusOf } = await import("../src/refund-status-word.js");
    const { isReviewHold } = await import("./refund-run.js");
    const t = `0x${"7e".repeat(32)}`, own = { slug: "site-crawl-large", network: "eip155:8453", payer: "0xP1", tx: t, wire: "x402" };
    recordRefundOwed({ ...own, priceUsd: 0.05, httpStatus: 502 });
    ok(recordRefundOwed(lostAnswerDebt({ ...own, priceUsd: 0.2 }, { lost: true })) === true, "the lost answer raises the crawl's row");
    const [r] = crawlRows(t);
    ok(r.priceUsd === 0.2 && isReviewHold(r) && publicRefundStatusOf(r) === "held", `held for the refund run and for the lookup (${publicRefundStatusOf(r)}, ${r.hangupReason}, ${r.note})`);
  }
  const unread = (t, usd) => recordRefundOwed({ slug: "site-crawl-large", network: "eip155:8453", payer: "0xP1", priceUsd: usd, tx: t, httpStatus: 200, note: unreadNote("https://site.example", 30, 100) });
  const lost = (t, usd) => recordRefundOwed({ slug: "site-crawl-large", network: "eip155:8453", payer: "0xP1", priceUsd: usd, tx: t, httpStatus: 500 });
  {
    // The unread pages at settlement, then the answer lost: one row, raised to the whole charge.
    const t = tx(1);
    ok(unread(t, 0.14) === true, "the unread pages are booked at settlement");
    ok(lost(t, 0.2) === true, "the answer lost after settlement raises that row");
    const rows = crawlRows(t);
    ok(rows.length === 1 && rows[0].priceUsd === 0.2 && rows[0].httpStatus === 500 && isLargeCrawlUnreadRefund(rows[0]), `one row, owed the whole charge, in the crawl class (${JSON.stringify(rows.map((r) => [r.priceUsd, r.note]))})`);
    ok(lost(t, 0.2) === false && unread(t, 0.14) === false && crawlRows(t).length === 1 && crawlRows(t)[0].priceUsd === 0.2, "a resend of either books nothing more and never lowers it");
  }
  {
    // The other order: the loss first, the unread pages after: one row at the whole charge.
    const t = tx(2);
    ok(lost(t, 0.2) === true && unread(t, 0.14) === false, "the loss first, then the unread pages: the second books nothing");
    const rows = crawlRows(t);
    ok(rows.length === 1 && rows[0].priceUsd === 0.2 && isLargeCrawlUnreadRefund(rows[0]) && /undelivered \(HTTP 500\)/.test(rows[0].note), `a charged failure alone is booked in the crawl class (${rows[0]?.note})`);
  }
  {
    // The unread row already paid out by a refund run: only the rest is owed, once.
    const t = tx(3);
    unread(t, 0.14);
    const row = crawlRows(t)[0];
    markRefundPaid(row.id, "0xpaidout");
    ok(lost(t, 0.2) === true, "a loss after the unread row was paid books the rest");
    const rows = crawlRows(t).filter((r) => r.status === "owed");
    ok(rows.length === 1 && Math.abs(rows[0].priceUsd - 0.06) < 1e-9 && rows[0].evidence.endsWith("#undelivered") && isLargeCrawlUnreadRefund(rows[0]), `only the rest ($0.06) is owed (${JSON.stringify(rows.map((r) => [r.evidence, r.priceUsd]))})`);
    ok(lost(t, 0.2) === false && crawlRows(t).filter((r) => r.status === "owed").length === 1, "and a resend books nothing more");
    const { crawlRemainderBaseStatus } = await import("../src/refund-ledger.js");
    const rem = crawlRows(t).find((r) => r.status === "owed");
    ok(crawlRemainderBaseStatus(rem) === "paid" && crawlRemainderBaseStatus(crawlRows(t).find((r) => r.status === "paid")) === null, "the remainder row reads its base row's status; the base row is no remainder");
  }
  {
    // Control: another tool's duplicate transaction is still dropped, never raised.
    const t = tx(4);
    recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xP2", priceUsd: 0.01, tx: t, httpStatus: 502 });
    ok(recordRefundOwed({ slug: "hash", network: "eip155:8453", payer: "0xP2", priceUsd: 0.05, tx: t, httpStatus: 500 }) === false && crawlRows(t).length === 1 && crawlRows(t)[0].priceUsd === 0.01, "control: another tool's second debt for one transaction stays dropped");
  }
}

// ---- the large crawl's unread pages apart from its whole-charge debt (`<tx>#unread`) ----
// A resend that serves a stored crawl answer voids the settlement's own row
// (a hang-up or lost-answer debt); the unread pages that answer promised are
// keyed apart and survive it. The two together never exceed the charge.
{
  const { unreadNote } = await import("../src/tools/crawl-large-kit.js");
  const { refundsByTransaction, voidOwedOnResend, refundByEvidence } = await import("../src/refund-ledger.js");
  const { RESEND_SERVED_NOTE } = await import("../src/idempotency.js");
  const { proofTxOf } = await import("./refund-run.js");
  const { refundLookup, evidenceTx } = await import("../src/refund-lookup.js");
  const tx = (n) => `0x${String(n).padStart(64, "e")}`;
  const unread = (t, usd) => recordRefundOwed({ slug: "site-crawl-large", network: "eip155:8453", payer: "0xP1", priceUsd: usd, tx: t, httpStatus: 200, note: unreadNote("https://site.example", 100, 500), crawlPart: "unread" });
  const hangup = (t, usd) => recordRefundOwed({ slug: "site-crawl-large", network: "eip155:8453", payer: "0xP1", priceUsd: usd, tx: t, httpStatus: 499, hangupReason: "client gone" });
  const owedOf = (t) => Math.round(refundsByTransaction(t).filter((r) => r.status === "owed").reduce((a, r) => a + r.priceUsd, 0) * 1e6) / 1e6;
  for (const [label, first, second, n] of [["unread, then hang-up", unread, hangup, 11], ["hang-up, then unread", hangup, unread, 12]]) {
    const t = tx(n);
    ok(first(t, first === unread ? 0.8 : 1) === true && second(t, second === unread ? 0.8 : 1) === true, `${label}: both debts book`);
    ok(owedOf(t) === 1 && refundByEvidence(`${t}#unread`)?.priceUsd === 0.8 && refundByEvidence(t)?.priceUsd === 0.2, `${label}: $0.80 unread under #unread and $0.20 under the transaction, $1.00 in all (${JSON.stringify(refundsByTransaction(t).map((r) => [r.evidence.slice(-7), r.priceUsd, r.status]))})`);
    ok(voidOwedOnResend(t, RESEND_SERVED_NOTE) === true, `${label}: the resend that serves the stored answer voids the settlement's own row`);
    ok(owedOf(t) === 0.8 && refundByEvidence(`${t}#unread`)?.status === "owed", `${label}: the $0.80 the answer promised is still owed after the resend (${owedOf(t)})`);
    ok(hangup(t, 1) === false && unread(t, 0.8) === false && owedOf(t) === 0.8, `${label}: a second booking of either changes nothing`);
  }
  {
    // A plain resend of a delivered crawl: only the unread row; the resend voids nothing.
    const t = tx(1);
    ok(unread(t, 0.3) === true && voidOwedOnResend(t, RESEND_SERVED_NOTE) === false && owedOf(t) === 0.3, "a resend of a delivered crawl voids nothing: its unread pages stay owed");
    // At most one unread row a settlement, whatever amount a second booking names.
    ok(unread(t, 0.5) === false && unread(t.toUpperCase().replace("0X", "0x"), 0.3) === false && refundsByTransaction(t).length === 1 && owedOf(t) === 0.3, "at most one unread row a settlement, under any spelling of it");
    // Proven by its settlement; looked up by it; the public view names the transaction.
    const row = refundByEvidence(`${t}#unread`);
    ok(proofTxOf(row) === t && evidenceTx(row.evidence) === t && refundLookup(t).refunds?.length === 1, `the unread row is proven by and found under its settlement (${proofTxOf(row)})`);
    // Control: another tool's `#unread`-looking key is its own evidence.
    ok(proofTxOf({ slug: "hash", evidence: `${t}#unread` }) === `${t}#unread`, "control: another tool's row with that suffix is proven by its own evidence");
  }
  {
    // The whole charge already paid back: an unread row after it books nothing.
    const t = tx(2);
    hangup(t, 1);
    markRefundPaid(refundByEvidence(t).id, "0xpaidwhole");
    ok(unread(t, 0.8) === false && owedOf(t) === 0, "the whole charge already repaid: the unread pages book nothing more");
  }
  {
    // Every page slot unread and the answer lost: the unread row is the whole charge; nothing more under the transaction.
    const t = tx(3);
    ok(unread(t, 1) === true && hangup(t, 1) === false && owedOf(t) === 1 && !refundByEvidence(t), "an unread row worth the whole charge leaves nothing to book under the transaction");
    const u = tx(4);
    ok(hangup(u, 1) === true && unread(u, 1) === true && owedOf(u) === 1 && refundByEvidence(u)?.status === "void", "the other order: the transaction's row is voided, covered by the unread row");
  }
}

// ---- a crawl remainder row: proven by its settlement, paid only after its base, once ----
{
  const { proofTxOf, CRAWL_REMAINDER_BASE_HOLD } = await import("./refund-run.js");
  const base = "0x" + "ab".repeat(32);
  const rem = (over) => mk({ id: 40, slug: "site-crawl-large", evidence: `${base}#undelivered`, note: "site-crawl-large-unread: undelivered (HTTP 500)", priceUsd: 0.06, payer: "0xJ", ...over });
  const heldBy = (p, row) => Object.entries(p.held).find(([, rs]) => rs.some((x) => x.id === row.id))?.[0] || null;
  ok(proofTxOf(rem()) === base, "the proof reads the settlement a remainder names");
  ok(proofTxOf(mk({ evidence: base })) === base && proofTxOf(mk({ slug: "hash", evidence: `${base}#undelivered` })) === `${base}#undelivered`, "control: every other row, another tool's suffix included, is proven by its own evidence");
  {
    const r = rem({ baseStatus: "paid" });
    const p = planRefunds([r], { senders: SENDERS });
    ok(p.send.length === 1 && p.send[0].id === r.id, `a remainder whose base is paid is planned in a dry run (${JSON.stringify(p.held)})`);
  }
  for (const st of ["owed", "sending", undefined]) {
    const r = rem(st ? { baseStatus: st } : {});
    const p = planRefunds([r], { senders: SENDERS });
    ok(p.send.length === 0 && heldBy(p, r) === CRAWL_REMAINDER_BASE_HOLD, `a remainder whose base is ${st || "not named"} is held (${heldBy(p, r)})`);
  }
  {
    const a = rem({ id: 41, baseStatus: "paid" }), b = rem({ id: 42, baseStatus: "paid", payer: "0xK", evidence: `${base.toUpperCase().replace("0X", "0x")}#undelivered` }); // another payer, so the one-per-wallet rule is not what holds it
    const p = planRefunds([a, b], { senders: SENDERS });
    ok(p.send.length === 1 && p.send[0].id === 41, `one remainder per settlement is paid, whatever the spelling (${p.send.length} planned)`);
  }
  {
    // The live run proves the row by proofTxOf.
    const src = (await import("node:fs")).readFileSync(new URL("./refund-run.js", import.meta.url), "utf8");
    ok(/tx: proofTxOf\(row\), createdAt: row\.createdAt/.test(src) && !/tx: row\.evidence, createdAt/.test(src), "refund-run's on-chain proof reads proofTxOf(row)");
  }
}

// ---- per-class caps: the large crawl's unread pages (scripts/refund-run.js CLASS_CAPS) ----
{
  const { CLASS_CAPS, ONE_CLASS_ROW_PER_PAYER_HOLD } = await import("./refund-run.js");
  const { CRAWL_LARGE_MAX_QUOTE_USD, MAX_PAGES, PER_PAGE_USD, LARGE_CRAWL_UNREAD } = await import("../src/tools/crawl-large-price.js");
  const { unreadNote } = await import("../src/tools/crawl-large-kit.js");
  const crawl = (over) => mk({ slug: "site-crawl-large", note: unreadNote("https://site.example", 1, 500), ...over });
  const heldBy = (p, row) => Object.entries(p.held).find(([, rs]) => rs.some((x) => x.id === row.id))?.[0] || null;
  const sent = (p, row) => p.send.some((x) => x.id === row.id); // the planner plans copies of the rows
  ok(CLASS_CAPS.length === 2 && CLASS_CAPS[1].name === "credits-wallet-top-up" && CLASS_CAPS[1].maxEachUsd === 100 && CLASS_CAPS[1].onePerPayerPerRun === true && CLASS_CAPS[0].name === LARGE_CRAWL_UNREAD && CRAWL_LARGE_MAX_QUOTE_USD === Math.round(MAX_PAGES * PER_PAGE_USD * 1e6) / 1e6 && CLASS_CAPS[0].maxEachUsd === CRAWL_LARGE_MAX_QUOTE_USD, `two named classes: the crawl's, capped at its largest quote ($${CRAWL_LARGE_MAX_QUOTE_USD}), and the wallet top-up's, capped at the largest pack`);
  {
    const a = crawl({ id: 1, priceUsd: 0.998, payer: "0xC1" });
    const p = planRefunds([a], { senders: SENDERS });
    ok(sent(p, a) && p.totalUsd === 0.998, `a $0.998 crawl-unread row is planned at the default caps (${JSON.stringify(p.held)})`);
  }
  {
    const a = crawl({ id: 1, priceUsd: 0.998, payer: "0xC2" }), b = crawl({ id: 2, priceUsd: 0.4, payer: "0xC2" });
    const p = planRefunds([a, b], { senders: SENDERS });
    ok(sent(p, a) && !sent(p, b) && heldBy(p, b) === ONE_CLASS_ROW_PER_PAYER_HOLD, `a payer with two crawl rows gets one this run and one waits (${heldBy(p, b)})`);
  }
  {
    // Controls: any other class keeps $0.25 a refund and $0.50 a payer.
    const other = mk({ id: 3, slug: "hash", priceUsd: 0.3, payer: "0xD" });
    const p = planRefunds([other], { senders: SENDERS });
    ok(!sent(p, other) && /over per-refund cap \$0\.25/.test(heldBy(p, other)), `a $0.30 row of another class is still held at $0.25 (${heldBy(p, other)})`);
    const o1 = mk({ id: 4, priceUsd: 0.25, payer: "0xE" }), o2 = mk({ id: 5, priceUsd: 0.25, payer: "0xE" }), o3 = mk({ id: 6, priceUsd: 0.01, payer: "0xE" });
    const q = planRefunds([o1, o2, o3], { senders: SENDERS });
    ok(q.send.length === 2 && /per-payer cap \$0\.5 /.test(heldBy(q, o3)), `another class still meets $0.50 a payer (${heldBy(q, o3)})`);
    // A crawl-class note on another slug is not the class.
    const fake = mk({ id: 7, slug: "hash", note: `${LARGE_CRAWL_UNREAD}: forged`, priceUsd: 0.9, payer: "0xF" });
    const f = planRefunds([fake], { senders: SENDERS });
    ok(!sent(f, fake) && /over per-refund cap \$0\.25/.test(heldBy(f, fake)), "the class note on another slug gets no class cap");
    // A crawl row over the crawl's largest quote is held.
    // A row of the crawl tool in another class (a charged failure) keeps $0.25.
    const failure = mk({ id: 11, slug: "site-crawl-large", note: "charged failure: answered 502", priceUsd: 0.3, payer: "0xI" });
    ok(/over per-refund cap \$0\.25/.test(heldBy(planRefunds([failure], { senders: SENDERS }), failure) || ""), "a crawl-tool row of another class (a charged failure) keeps the $0.25 cap");
    const over = crawl({ id: 8, priceUsd: CRAWL_LARGE_MAX_QUOTE_USD + 0.001, payer: "0xG" });
    ok(/over per-refund cap/.test(heldBy(planRefunds([over], { senders: SENDERS }), over) || ""), "a crawl row above the largest quote is held");
    // The crawl row's allowance does not widen the payer's other rows.
    const c1 = crawl({ id: 9, priceUsd: 0.6, payer: "0xH" }), h2 = mk({ id: 10, priceUsd: 0.01, payer: "0xH" });
    const r = planRefunds([c1, h2], { senders: SENDERS });
    ok(sent(r, c1) && !sent(r, h2), "after a crawl row, the payer's other rows still meet $0.50");
  }
  {
    // Control: the run total caps crawl rows too.
    const rows = [1, 2, 3].map((i) => crawl({ id: 20 + i, priceUsd: 0.9, payer: `0xR${i}` }));
    const p = planRefunds(rows, { senders: SENDERS });
    ok(p.send.length === 2 && p.totalUsd <= 2 && /run total would exceed \$2/.test(heldBy(p, rows[2])), `the $2 run total still binds crawl rows (${p.send.length} sent, ${heldBy(p, rows[2])})`);
  }
}

__resetRefunds();
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
