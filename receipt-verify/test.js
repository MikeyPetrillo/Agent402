// Standalone checks of agent402-receipt-verify (no network, no repo imports):
// a receipt signed with a test key verifies against a pin of its document, a
// tampered payload or signature does not, a retired key keeps verifying
// inside its window, an unknown key id is refused, the answer and request
// digests are checked, and a refresh that changes a pinned key is refused.
import { generateKeyPairSync, sign } from "node:crypto";
import { pinKeys, refreshPin, verifyReceipt, requestDigest, responseDigest, cli, fetchAndPin, verifyOffer, acceptDigest, DEFAULT_OFFER_KEYS_URL, OFFER_REASONS, verifyReport, REPORT_REASONS } from "./index.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const b64u = (v) => Buffer.from(v).toString("base64url");
const keyPair = () => { const k = generateKeyPairSync("ed25519"); return { ...k, x: k.publicKey.export({ format: "jwk" }).x }; };
const mint = (kp, kid, record) => {
  const input = `${b64u(JSON.stringify({ alg: "EdDSA", kid, typ: "agent402-receipt+jws" }))}.${b64u(JSON.stringify(record))}`;
  return `${input}.${b64u(sign(null, Buffer.from(input), kp.privateKey))}`;
};
const OLD = keyPair(), CUR = keyPair(), OTHER = keyPair();
const answer = JSON.stringify({ ok: true });
const req = { method: "POST", path: "/api/hash", body: { text: "hi" } };
const record = (iat) => ({ v: 1, id: "r1", iss: "https://seller.example", iat, method: "POST", path: "/api/hash", slug: "hash", requestSha256: requestDigest(req.method, req.path, req.body), responseSha256: responseDigest(answer), priceUsd: "0.001", rail: "x402", network: "eip155:8453", payer: null, settlement: "0xabc", replay: false });
const doc = { keys: [
  { kid: "cur", kty: "OKP", crv: "Ed25519", x: CUR.x, status: "current", validFrom: "2026-11-01T00:00:00.000Z", validUntil: null },
  { kid: "old", kty: "OKP", crv: "Ed25519", x: OLD.x, status: "retired", validFrom: null, validUntil: "2026-11-01T00:00:00.000Z" },
] };
const pin = pinKeys(doc, { source: "test" });
const good = mint(CUR, "cur", record("2026-11-20T00:00:00.000Z"));
const v = verifyReceipt(good, { keys: pin, body: answer, request: req });
ok(v.valid && v.checks.response && v.checks.request && v.kid === "cur", "a current-key receipt verifies with its answer and request");
{
  const w = verifyReceipt(mint(CUR, "cur", { ...record("2026-11-20T00:00:00.000Z"), payTo: "0xdef" }), { keys: pin, body: answer });
  ok(w.valid && w.record.payTo === "0xdef" && !("payTo" in v.record), "a receipt that names the address paid verifies, and one signed before that field does too");
}
const [h, , s] = good.split(".");
ok(verifyReceipt(`${h}.${b64u(JSON.stringify({ ...record("2026-11-20T00:00:00.000Z"), priceUsd: "9" }))}.${s}`, { keys: pin }).reason === "bad_signature", "a tampered payload is bad_signature");
ok(verifyReceipt(`${good.slice(0, -4)}AAAA`, { keys: pin }).valid === false, "a tampered signature does not verify");
const oldR = mint(OLD, "old", record("2026-10-15T00:00:00.000Z"));
ok(verifyReceipt(oldR, { keys: pin }).valid === true, "a retired key's receipt from inside its window still verifies");
ok(verifyReceipt(mint(OLD, "old", record("2026-11-15T00:00:00.000Z")), { keys: pin }).reason === "key_not_valid_at_issue", "a retired key's receipt dated after its window does not");
ok(verifyReceipt(mint(OTHER, "zzz", record("2026-11-20T00:00:00.000Z")), { keys: pin }).reason === "unknown_kid", "an unpinned key id is unknown_kid");
ok(verifyReceipt(mint(OTHER, "cur", record("2026-11-20T00:00:00.000Z")), { keys: pin }).reason === "bad_signature", "another key signing under a pinned kid is bad_signature");
ok(verifyReceipt(good, { keys: pin, body: answer + " " }).reason === "response_mismatch" && verifyReceipt(good, { keys: pin, request: { ...req, body: { text: "bye" } } }).reason === "request_mismatch", "another answer or request is refused");
ok(verifyReceipt("x.y", { keys: pin }).reason === "not_a_compact_jws" && verifyReceipt(42, { keys: pin }).reason === "not_a_receipt", "garbage is refused with a reason");
let threw = null;
try { refreshPin(pin, { keys: [{ kid: "cur", x: OTHER.x }] }); } catch (e) { threw = e; }
ok(threw && /different key bytes/.test(threw.message), "a refresh that swaps a pinned key's bytes is refused");
const next = refreshPin(pin, { keys: [{ kid: "new", x: OTHER.x, status: "current" }] });
ok(next.keys.map((k) => k.kid).sort().join() === "cur,new,old", "a refresh adds new key ids and keeps every pinned one");
let pinned = null;
const fetched = await fetchAndPin("https://keys.example/k.json", { fetchImpl: async () => ({ ok: true, json: async () => doc }) });
pinned = fetched;
ok(pinned.keys.length === 2 && pinned.source === "https://keys.example/k.json", "fetchAndPin reads the document once and pins it");
const lines = [];
const code = await cli(["--help"], { stdout: { write: (t) => lines.push(t) }, stderr: { write: () => {} } });
ok(code === 0 && /check <receipt>/.test(lines.join("")), "--help prints the usage");
// Signed offers: signed the way src/offer-signing.js signs them, checked
// against a pin of the offer key document under the receipt keys' rules.
{
  const mintOffer = (kp, kid, rec, typ = "agent402-offer+jws") => {
    const input = `${b64u(JSON.stringify({ alg: "EdDSA", kid, typ }))}.${b64u(JSON.stringify(rec))}`;
    return `${input}.${b64u(sign(null, Buffer.from(input), kp.privateKey))}`;
  };
  const acc = { scheme: "exact", network: "eip155:8453", asset: "0xA0b8", payTo: "0xabc", amount: "1000" };
  const pr = { resource: { url: "https://seller.example/api/hash" }, accepts: [acc] };
  const iat = Math.floor(Date.parse("2026-11-20T00:00:00.000Z") / 1000);
  const orec = (o = {}) => ({ v: 1, id: "o1", iss: "did:web:seller.example", iat, exp: iat + 300, method: "POST", resource: "https://seller.example/api/hash", accepts: [acceptDigest(acc)], ...o });
  const now = (iat + 60) * 1000;
  const opin = pinKeys(doc, { source: DEFAULT_OFFER_KEYS_URL });
  const offer = mintOffer(CUR, "cur", orec());
  const v1 = verifyOffer(offer, { keys: opin, now, method: "post", paymentRequired: pr, accept: acc });
  ok(v1.valid && v1.checks.accepts && v1.checks.accept && v1.checks.method && v1.kid === "cur", "a signed offer verifies against the pinned offer keys, method, accept and PAYMENT-REQUIRED");
  const [oh, , os] = offer.split(".");
  ok(verifyOffer(`${oh}.${b64u(JSON.stringify(orec({ resource: "https://seller.example/api/other" })))}.${os}`, { keys: opin, now }).reason === "bad_signature", "a tampered offer field is bad_signature");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, amount: "1" } }).reason === "accept_not_in_offer", "an accept with another amount is not in the offer");
  ok(verifyOffer(offer, { keys: opin, now, paymentRequired: { ...pr, accepts: [acc, { ...acc, payTo: "0xdef" }] } }).reason === "accept_not_in_offer", "a PAYMENT-REQUIRED holding an unsigned accept is refused");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxAmountRequired: "1000" } }).valid && verifyOffer(offer, { keys: opin, now, paymentRequired: { ...pr, accepts: [{ ...acc, maxAmountRequired: 1000 }] } }).valid, "an accept whose amount and maxAmountRequired agree verifies");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxAmountRequired: "999999" } }).reason === "amount_fields_disagree" && verifyOffer(offer, { keys: opin, now, paymentRequired: { ...pr, accepts: [{ ...acc, maxAmountRequired: "999999" }] } }).reason === "amount_fields_disagree" && acceptDigest({ ...acc, maxAmountRequired: "999999" }) === acceptDigest(acc), "an accept whose amount and maxAmountRequired disagree is refused (digest form unchanged)");
  ok(verifyOffer(offer, { keys: opin, now, paymentRequired: pr }).valid && verifyOffer(offer, { keys: opin, now, paymentRequired: { accepts: pr.accepts } }).reason === "resource_missing" && verifyOffer(offer, { keys: opin, now, resource: "https://seller.example/api/hash", paymentRequired: { ...pr, resource: {} } }).reason === "resource_missing", "a PAYMENT-REQUIRED with its resource stripped is refused; the intact one verifies");
  ok(OFFER_REASONS.resource_missing && OFFER_REASONS.amount_fields_disagree && OFFER_REASONS.binding_unreadable && OFFER_REASONS.timeout_too_long, "every new offer reason is worded");
  ok(verifyOffer(offer, { keys: opin, now, method: "POST", resource: pr.resource.url, accept: acc, paymentRequired: pr }).valid
    && [{ paymentRequired: [pr] }, { paymentRequired: Buffer.from(JSON.stringify(pr)).toString("base64") }, { paymentRequired: 5 }, { method: ["POST"] }, { resource: { url: pr.resource.url } }, { accept: [acc] }, { accept: "exact" }]
      .every((o) => verifyOffer(offer, { keys: opin, now, ...o }).reason === "binding_unreadable"), "binding material of the wrong type is refused as binding_unreadable; each readable form verifies");
  const timed = mintOffer(CUR, "cur", orec({ maxTimeoutSeconds: [300] }));
  ok(verifyOffer(timed, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 300 }, paymentRequired: { ...pr, accepts: [{ ...acc, maxTimeoutSeconds: 300 }] } }).valid
    && verifyOffer(timed, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 301 } }).reason === "timeout_too_long"
    && verifyOffer(timed, { keys: opin, now, paymentRequired: { ...pr, accepts: [{ ...acc, maxTimeoutSeconds: 301 }] } }).reason === "timeout_too_long", "an accept is held to the window the offer signed for it");
  ok(verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 86400 } }).valid
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 86401 } }).reason === "timeout_too_long"
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 604900, extra: { name: "GatewayWalletBatched" } } }).valid
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: 608401, extra: { name: "GatewayWalletBatched" } } }).reason === "timeout_too_long"
    && verifyOffer(offer, { keys: opin, now, accept: { ...acc, maxTimeoutSeconds: "soon" } }).reason === "binding_unreadable", "an offer that signs no window holds an accept to a day (a gateway accept to a week and an hour)");
  const twinA = { ...acc, maxTimeoutSeconds: 60 }, twinB = { ...acc, maxTimeoutSeconds: 600 };
  const twinOffer = mintOffer(CUR, "cur", orec({ accepts: [acceptDigest(acc), acceptDigest(acc)], maxTimeoutSeconds: [60, 600] }));
  ok(verifyOffer(twinOffer, { keys: opin, now, paymentRequired: { ...pr, accepts: [twinA, twinB] } }).valid
    && verifyOffer(twinOffer, { keys: opin, now, accept: twinA }).valid
    && verifyOffer(twinOffer, { keys: opin, now, paymentRequired: { ...pr, accepts: [twinB, twinA] } }).reason === "timeout_too_long"
    && verifyOffer(twinOffer, { keys: opin, now, accept: twinB }).reason === "timeout_too_long"
    && verifyOffer(twinOffer, { keys: opin, now, paymentRequired: { ...pr, accepts: [twinB] } }).reason === "timeout_too_long", "accepts sharing a digest are held to their own position's window, else the shortest");
  ok(verifyOffer(mintOffer(CUR, "cur", orec({ maxTimeoutSeconds: [300, 300] })), { keys: opin, now }).reason === "unexpected_record", "a signed window list that does not line up with the accepts is refused");
  ok(verifyOffer(offer, { keys: opin, now, resource: "https://seller.example/api/x" }).reason === "resource_mismatch" && verifyOffer(offer, { keys: opin, now, method: "GET" }).reason === "method_mismatch", "another resource or method is refused");
  ok(verifyOffer(mintOffer(OTHER, "zzz", orec()), { keys: opin, now }).reason === "unknown_kid", "an offer under an unpinned key id is unknown_kid");
  ok(verifyOffer(mintOffer(OTHER, "cur", orec()), { keys: opin, now }).reason === "bad_signature", "another key signing under a pinned offer kid is bad_signature");
  ok(verifyOffer(offer, { keys: opin, now: (iat + 300 + 31) * 1000 }).reason === "expired" && verifyOffer(offer, { keys: opin, now: (iat + 300 + 29) * 1000 }).valid, "an offer past exp, beyond the skew, is expired");
  ok(verifyOffer(offer, { keys: opin, now: (iat - 31) * 1000 }).reason === "not_yet_valid", "an offer dated in the future is refused");
  ok(verifyOffer(mintOffer(OLD, "old", orec()), { keys: opin, now }).reason === "key_not_valid_at_issue", "an offer under a retired key dated after its window is refused");
  ok(verifyOffer(mintOffer(CUR, "cur", orec(), "agent402-receipt+jws"), { keys: opin, now }).reason === "unexpected_header", "a receipt header is not an offer");
  ok(verifyOffer(good, { keys: opin, now }).valid === false && verifyOffer(offer, { keys: [], now }).reason === "unknown_kid", "a receipt is not an offer, and no pinned key verifies nothing");
  const olines = [];
  const { writeFileSync: wf, mkdtempSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync((await import("node:os")).tmpdir() + "/rv-offer-");
  wf(`${dir}/k.json`, JSON.stringify(opin));
  const realNow = Date.now;
  Date.now = () => now;
  const ocode = await cli(["check-offer", offer, "--keys", `${dir}/k.json`, "--method", "POST"], { stdout: { write: (t) => olines.push(t) }, stderr: { write: () => {} } });
  Date.now = realNow;
  rmSync(dir, { recursive: true, force: true });
  ok(ocode === 0 && JSON.parse(olines.join("")).valid === true, "check-offer verifies an offer against a pinned offer key file");
}
// A whole spend report: each call against its receipt, the sums, the pages.
{
  const W = "0xaaaa00000000000000000000000000000000000a";
  const D1 = "2026-11-20T10:00:00.000Z", D2 = "2026-11-21T10:00:00.000Z";
  const call = (n, at, usd, over = {}) => {
    const rec = { ...record(at), id: `r${n}`, payer: W, settlement: `0x${n}`, priceUsd: String(usd), ...over };
    return { at, slug: rec.slug, route: `${rec.method} ${rec.path}`, priceUsd: usd, quotedUsd: null, rail: rec.rail, network: "base", settlement: rec.settlement, requestSha256: rec.requestSha256, responseSha256: rec.responseSha256, receiptId: rec.id, receipt: mint(CUR, "cur", rec) };
  };
  const bare = (row) => ({ ...row, route: null, receipt: null, receiptId: null });
  const grouped = (rows, key, of) => [...new Set(rows.map(of))].sort().map((k) => { const g = rows.filter((x) => of(x) === k); return { [key]: k, calls: g.length, usd: Number(g.reduce((t, x) => t + x.priceUsd, 0).toFixed(6)) }; });
  const answerOf = (rows, { all = rows, after = null, wallet = W, refunds = { count: 0 }, ...over } = {}) => {
    const report = { document: "agent402-audit-report", version: 1, wallet, window: { from: "2026-11-01", to: "2026-11-30" }, page: { after }, totals: { calls: all.length, paidUsd: Number(all.reduce((t, x) => t + x.priceUsd, 0).toFixed(6)) }, byTool: grouped(all, "slug", (x) => x.slug), byDay: grouped(all, "day", (x) => x.at.slice(0, 10)), refunds, rows, ...over };
    return { report, summaryReceipt: mint(CUR, "cur", { ...record(D2), id: "sum", slug: "audit-report", payer: W, rail: "audit-summary", settlement: null, priceUsd: null, responseSha256: responseDigest(JSON.stringify(report)) }) };
  };
  const check = (a) => verifyReport(a, { keys: pin });
  const why = (v) => [...v.problems, ...v.unproven].map((p) => p.reason + (p.fields ? `:${p.fields}` : "")).join();
  const rows = [call(1, D1, 0.001), call(2, D1, 0.0123), call(3, D2, 0.005, { slug: "uuid", path: "/api/uuid" })];
  const full = answerOf(rows);
  const v1 = check(full);
  ok(v1.valid && v1.proven && v1.receipts.calls === 3 && v1.receipts.usd === 0.0183, `a report whose every call has its receipt is proven (${why(v1)})`);
  ok(v1.byDay.map((d) => `${d.day} ${d.calls} ${d.provenUsd}`).join() === "2026-11-20 2 0.0133,2026-11-21 1 0.005" && v1.byRoute.map((d) => `${d.route} ${d.calls}`).join() === "POST /api/hash 2,POST /api/uuid 1", "totals by day and by route");
  const open = check(answerOf([...rows, bare(call(4, D2, 0.02))], { refunds: { count: 1, owedUsd: 0, repaidUsd: 0.001 } }));
  ok(open.valid && !open.proven && why(open) === "no_receipt,refunds" && open.receipts.usd === 0.0183 && open.given.usd === 0.0383, "a call with no receipt and the repayments are listed as unproven, the report stays valid");
  const edited = JSON.parse(JSON.stringify(full)); edited.report.rows[0].priceUsd = 0.0001;
  ok(!check(edited).valid && why(check(edited)).startsWith("report_changed,row_differs:priceUsd"), `a changed amount is refused twice: by the summary and by the call's receipt (${why(check(edited))})`);
  const dropped = JSON.parse(JSON.stringify(full)); dropped.report.rows.pop();
  ok(why(check(dropped)) === "report_changed,calls_not_given", "so is a dropped call");
  ok(why(check(answerOf([rows[0], call(5, D1, 0.001, { payer: "0xbbbb00000000000000000000000000000000000b" })]))) === "row_differs:wallet", "another wallet's call is refused even in a signed report");
  ok(why(check(answerOf([{ ...rows[0], receipt: rows[0].receipt.slice(0, -8) + "AAAAAAAA" }]))) === "receipt_invalid", "a receipt that does not verify is refused");
  ok(why(check(answerOf([rows[0], rows[0]]))) === "call_repeated,calls_not_given" && check(answerOf([rows[0], rows[0]])).receipts.calls === 1, "a call listed twice counts once");
  ok(why(check(answerOf(rows, { byDay: [{ day: "2026-11-20", calls: 3, usd: 0.0183 }] }))) === "totals_differ" && why(check(answerOf(rows, { all: rows.slice(1) }))) === "totals_differ", "totals that are not the sum of the calls are refused");
  ok(why(check(answerOf([call(6, D1, 0.001, { payer: null, rail: "mpp-tempo" })]))) === "wallet_not_named" && why(check(answerOf([{ ...rows[0], at: "2026-11-25T10:00:00.000Z" }]))) === "row_differs:at", "a receipt naming no wallet proves no wallet's call, and one from another day is not the call's");
  const p1 = answerOf(rows.slice(0, 2), { all: rows }), p2 = answerOf(rows.slice(2), { all: rows, after: "c1" });
  ok(check([p1, p2]).proven && why(check(p1)) === "calls_not_given" && check(p1).unproven[0].usd === 0.005, "every page together is proven; one page alone names what the others hold");
  ok(why(check([p1, p1, p2])) === "page_repeated" && why(check([p1, answerOf(rows.slice(2), { all: rows, after: "c1", window: { from: "2026-10-01" } })])) === "another_report,calls_not_given", "a page given twice or from another report is refused");
  ok(why(check({ ...full, summaryReceipt: null })) === "not_signed" && why(check({ ...full, summaryReceipt: rows[0].receipt })) === "report_changed" && why(verifyReport(full, { keys: [{ kid: "zzz", x: OTHER.x }] })).startsWith("summary_invalid,receipt_invalid"), "an unsigned report, another receipt in the summary's place and unpinned keys are refused");
  ok([null, 5, "x", {}, { report: {} }, { report: { document: "agent402-audit-report", totals: {}, rows: [null] } }].every((x) => why(check(x)) === "not_a_report") && !check([]).valid, "anything else is not a report");
  const { writeFileSync: wf, mkdtempSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync((await import("node:os")).tmpdir() + "/rv-report-");
  const run = async (...args) => { const o = []; const c = await cli(["check-report", ...args, "--keys", `${dir}/k.json`], { stdout: { write: (t) => o.push(t) }, stderr: { write: () => {} }, fetchImpl: () => { throw new Error("network"); } }); return [c, o.join("")]; };
  wf(`${dir}/k.json`, JSON.stringify(pin));
  for (const [n, a] of Object.entries({ p1, p2, edited })) wf(`${dir}/${n}.json`, JSON.stringify(a, null, 2));
  const [c0, t0] = await run(`${dir}/p1.json`, `${dir}/p2.json`), [c3] = await run(`${dir}/p1.json`), [c1, t1] = await run("--json", `${dir}/edited.json`), [c2] = await run();
  rmSync(dir, { recursive: true, force: true });
  ok(`${c0}${c1}${c2}${c3}` === "0123" && /^PROVEN/.test(t0) && /2026-11-20: 2 calls, \$0\.0133/.test(t0) && JSON.parse(t1).valid === false, `check-report reads the saved pages offline and exits 0, 1, 2 or 3 (${c0}${c1}${c2}${c3})`);
  ok(Object.keys(REPORT_REASONS).every((k) => REPORT_REASONS[k].endsWith(".")), "every report finding is worded");
}
// The receipt log: a receipt, its proof and the day's root, checked with no
// network. The tree here is built by hand from the published rules.
{
  const { createHash } = await import("node:crypto");
  const { verifyInclusion, inclusionRoot, parseCommitment, readRootFromChain, INCLUSION_REASONS } = await import("./index.js");
  const sha = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
  const day = "2026-11-20", zero = Buffer.from([0]);
  const receipts = [0, 1, 2].map((i) => mint(CUR, "cur", { ...record("2026-11-20T10:00:00.000Z"), id: `log${i}` }));
  const leaf = (r) => sha(zero, "agent402-receipt-log/v1/leaf", zero, day, sha(Buffer.from(r, "ascii")));
  // A tree 22 levels deep with the three receipts at places 0, 1 and 5. A part with no receipt
  // under it holds a value only the server can make; to a checker it is any 32 bytes.
  const DEPTH = 22, places = [0, 1, 5];
  const fill = (l, i) => sha("some value the server made", String(l), String(i));
  const levels = [new Map(receipts.map((r, k) => [places[k], leaf(r)]))];
  for (let l = 0; l < DEPTH; l++) {
    const up = new Map();
    for (const i of levels[l].keys()) { const p = Math.floor(i / 2); if (!up.has(p)) up.set(p, sha(Buffer.from([1]), levels[l].get(2 * p) || fill(l, 2 * p), levels[l].get(2 * p + 1) || fill(l, 2 * p + 1))); }
    levels.push(up);
  }
  const root = sha(Buffer.from([3]), "agent402-receipt-log/v1/day", zero, day, levels[DEPTH].get(0)).toString("hex");
  const sorted = receipts.map((r) => ({ r }));
  const proofs = places.map((slot) => ({ v: 1, day, index: slot, siblings: Array.from({ length: DEPTH }, (_, l) => { const sib = Math.floor(slot / 2 ** l) ^ 1; return (levels[l].get(sib) || fill(l, sib)).toString("hex"); }) }));
  const all = sorted.map((s, i) => verifyInclusion(s.r, { keys: pin, proof: proofs[i], root }));
  ok(all.every((v) => v.valid && v.day === day && !("count" in v) && v.carriedDays === 0) && inclusionRoot(sorted[2].r, proofs[2]) === root && proofs.every((p) => p.siblings.length === 22), "verifyInclusion: each of three receipts proves against the day root built by hand from the rules, with 22 siblings and no count");
  const text = `agent402-receipt-log:v1:${day}:${root}`;
  ok(verifyInclusion(sorted[0].r, { keys: pin, proof: proofs[0], commitment: text }).valid && parseCommitment(text).root === root && parseCommitment(`${text}0`) === null && parseCommitment(`agent402-receipt-log:v1:${day}:3:${root}`) === null, "verifyInclusion: the published commitment text stands in for the root, and it holds no count");
  {
    // The same receipt written another way is refused: one receipt, one text.
    const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const r = sorted[0].r, parts = r.split(".");
    const respelled = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -1)}${ABC[ABC.indexOf(parts[2].at(-1)) ^ 1]}`;
    const same = Buffer.from(respelled.split(".")[2], "base64url").equals(Buffer.from(parts[2], "base64url"));
    const reasons = [respelled, `${r}=`, ` ${r}`, `${r}\n`].map((x) => verifyReceipt(x, { keys: pin }).reason);
    ok(same && respelled !== r && reasons.every((x) => x === "not_a_compact_jws") && verifyInclusion(respelled, { keys: pin, proof: proofs[0], root }).reason === "not_a_compact_jws" && verifyReceipt(r, { keys: pin }).valid, `verifyReceipt: a receipt with unused bits changed, padding or spaces around it is refused, and the text as issued verifies (${reasons.join(", ")})`);
  }
  // One character in the middle of the signature becomes another one, so the bytes always change
  // (the last characters of a signature are often zero bits already, and writing zeros there changes nothing).
  const changedSignature = (r) => { const at = r.lastIndexOf(".") + 20; return `${r.slice(0, at)}${r[at] === "A" ? "B" : "A"}${r.slice(at + 1)}`; };
  const bad = {
    root_mismatch: verifyInclusion(sorted[0].r, { keys: pin, proof: proofs[1], root }).reason,
    commitment_mismatch: verifyInclusion(sorted[0].r, { keys: pin, proof: proofs[0], commitment: `agent402-receipt-log:v1:2026-11-21:${root}` }).reason,
    root_missing: verifyInclusion(sorted[0].r, { keys: pin, proof: proofs[0] }).reason,
    proof_unreadable: verifyInclusion(sorted[0].r, { keys: pin, proof: { ...proofs[0], siblings: proofs[0].siblings.slice(1) }, root }).reason,
    bad_signature: verifyInclusion(changedSignature(sorted[0].r), { keys: pin, proof: proofs[0], root }).reason,
    unknown_kid: verifyInclusion(sorted[0].r, { keys: pinKeys({ keys: [doc.keys[1]] }), proof: proofs[0], root }).reason,
  };
  ok(Object.entries(bad).every(([want, got]) => want === got) && Object.values(INCLUSION_REASONS).every((t) => t.endsWith(".")), `verifyInclusion: another receipt's proof, another day's commitment, no root, a proof with a sibling missing, a changed signature and an unpinned key are each refused with their reason (${Object.values(bad).join(", ")})`);
  let asked = 0;
  const refused = await readRootFromChain({ rpcUrl: "https://node.example", tx: `0x${"1".repeat(64)}`, from: `0x${"2".repeat(40)}`, fetchImpl: async () => { asked++; return { ok: true, json: async () => ({ result: { from: `0x${"3".repeat(40)}`, to: `0x${"3".repeat(40)}`, input: "0x" } }) }; } }).then(() => false, () => true);
  ok(refused && asked === 1, "readRootFromChain: a transaction from another sender is not read as a root");
}
{
  // entriesUrl is the caller's: its trailing slashes are dropped the same way for
  // every input, and a long run of slashes costs no more than its length.
  const { readRootFromRepository } = await import("./index.js");
  const urlFor = async (entriesUrl) => { let seen = null; try { await readRootFromRepository({ day: "2026-11-21", entriesUrl, fetchImpl: async (u) => { seen = u; return { status: 404, ok: false }; } }); } catch { /* no entry: only the address asked is read here */ } return seen; };
  const long = "/".repeat(100_000);
  // each input with what is left of it once its trailing slashes are dropped
  const table = [["", ""], ["/", ""], ["//", ""], ["///", ""], ["a", "a"], ["a/", "a"], ["a//", "a"], ["/a", "/a"], ["/a/", "/a"], ["//a//", "//a"], ["a/b", "a/b"], ["a/b/", "a/b"], ["a//b//", "a//b"],
    ["https://e.example", "https://e.example"], ["https://e.example/", "https://e.example"], ["https://e.example/x/", "https://e.example/x"], ["https://e.example/x///", "https://e.example/x"], ["https://e.example/?q=/", "https://e.example/?q="],
    ["a/ ", "a/ "], [" /", " "], ["/\n", "/\n"], ["a/\n/", "a/\n"], [long, ""], [`https://e.example/x${long}`, "https://e.example/x"], [`${long}x`, `${long}x`], [`${long}x${long}`, `${long}x`], [`a${long}b/`, `a${long}b`]];
  const want = (left) => `${left}/2026/2026-11-21.json`;
  const wrong = [];
  let slowest = 0;
  for (const [base, left] of table) {
    const t0 = performance.now();
    const got = await urlFor(base);
    slowest = Math.max(slowest, performance.now() - t0);
    if (got !== want(left)) wrong.push(JSON.stringify(base.length > 40 ? `${base.slice(0, 20)}..(${base.length})` : base));
  }
  ok(wrong.length === 0, `readRootFromRepository: trailing slashes of entriesUrl are dropped as before on ${table.length} inputs, the empty one and the all-slashes one among them (${wrong.join(", ") || "none differ"})`);
  ok(slowest < 50, `readRootFromRepository: 100,000 slashes in entriesUrl, at the end or before another character, cost under 50 ms (${slowest.toFixed(1)} ms)`);
  ok(await urlFor(12) === "12/2026/2026-11-21.json" && await urlFor(null) === "null/2026/2026-11-21.json", "readRootFromRepository: an entriesUrl that is not text is read as its text, as before");
}
// First-use findings: a command's own --help, a named file in a parse error, and a junk --rpc.
{
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/a402-rv-first-`);
  const run = async (args, fetchImpl = () => { throw new Error("network"); }) => { const o = [], e = []; let c, thrown = null; try { c = await cli(args, { stdout: { write: (t) => o.push(t) }, stderr: { write: (t) => e.push(t) }, fetchImpl }); } catch (x) { thrown = String(x?.message || x); } return { c, out: o.join(""), err: e.join(""), thrown }; };
  for (const cmd of ["pin", "check", "check-report", "check-offer", "check-inclusion", "read-root"]) {
    const h = await run([cmd, "--help"]), want = cmd.startsWith("check") ? 2 : 0;
    ok(h.c === want && h.out.startsWith("Usage:") && h.out.includes(`agent402-receipt-verify ${cmd}`) && h.err === "" && h.thrown === null, `${cmd} --help prints the usage and exits ${want}, with no request`);
  }
  ok((await run(["check", "-h"])).c === 2 && (await run(["pin", "-h"])).c === 0 && (await run(["no-such-command"])).c === 2 && (await run(["check"])).c === 2, "-h works after a command too, and is never a pass where a receipt goes; an unknown command and a missing receipt are still usage errors");
  for (const [cmd, line] of [["check-report", "check-report needs a file."], ["check-offer", "check-offer needs an offer."]]) {
    const r = await run([cmd]);
    ok(r.c === 2 && r.out === "" && r.err.startsWith(`${line}\nUsage:`), `${cmd} with nothing to check names what is missing, before the usage text (${r.err.split("\n")[0]})`);
  }
  writeFileSync(`${dir}/k.json`, JSON.stringify(pin));
  writeFileSync(`${dir}/bad.json`, "{ not json");
  const bad = await run(["check-inclusion", good, "--proof", `${dir}/bad.json`, "--root", "ab".repeat(32), "--keys", `${dir}/k.json`]);
  ok(bad.thrown !== null && bad.thrown.startsWith(`${dir}/bad.json: `), "a proof file that is not JSON fails with the file's name in front");
  const gone = await run(["check-inclusion", good, "--proof", `${dir}/none.json`, "--root", "ab".repeat(32), "--keys", `${dir}/k.json`]);
  ok(gone.thrown !== null && gone.thrown.includes(`${dir}/none.json`) && !gone.thrown.startsWith(`${dir}/none.json: `), "a missing proof file's error names the file once");
  const badEntry = await run(["check-inclusion", good, "--proof", `${dir}/k.json`, "--entry", `${dir}/bad.json`, "--keys", `${dir}/k.json`]);
  const badReport = await run(["check-report", `${dir}/bad.json`, "--keys", `${dir}/k.json`]);
  ok(badEntry.thrown?.startsWith(`${dir}/bad.json: `) && badReport.thrown?.startsWith(`${dir}/bad.json: `), "so do an entry file and a report file that are not JSON");
  // Nothing a script passes in place of a receipt, and no option left without its value, is a pass.
  {
    const K = ["--keys", `${dir}/k.json`], D = "ab".repeat(32);
    writeFileSync(`${dir}/answer.json`, answer);
    writeFileSync(`${dir}/other.json`, `${answer} `);
    writeFileSync(`${dir}/noentry.json`, "{}");
    const fine = await run(["check", good, "--body", `${dir}/answer.json`, ...K]), wrong = await run(["check", good, "--body", `${dir}/other.json`, ...K]);
    ok(fine.c === 0 && wrong.c === 1, "control: the answer's own file passes and another one does not");
    const passes = [];
    for (const text of ["--help", "-h", "--version", "-v", "--json", "", " ", "--keys", "--body"]) for (const cmd of ["check", "check-report", "check-offer", "check-inclusion"]) for (const more of [[], K, ["--body", `${dir}/answer.json`, ...K]]) {
      const r = await run([cmd, text, ...more]);
      if (r.c === 0) passes.push(`${cmd} ${JSON.stringify(text)} ${more.length}`);
    }
    ok(passes.length === 0, `no help, version or option text in place of a receipt exits 0 (${passes.join(", ") || "none"})`);
    const named = async (args, line) => { const r = await run(args); return r.c === 2 && r.out === "" && r.thrown === null && r.err.split("\n")[0] === line ? null : `${args.filter((a) => a !== good).join(" ")} -> ${r.c} ${r.err.split("\n")[0]}`; };
    const missed = [];
    const needValue = { check: ["--body", "--body-sha256", "--keys"], "check-offer": ["--method", "--resource", "--keys"], "check-report": ["--keys"], "check-inclusion": ["--root", "--commitment", "--entry", "--proof", "--keys"], "read-root": ["--day", "--rpc", "--tx", "--from", "--entries-url"], pin: ["--keys-url", "--out"] };
    for (const [cmd, flags] of Object.entries(needValue)) for (const f of flags) {
      const own = cmd === "pin" || cmd === "read-root" ? [] : [good];
      for (const tail of [[f], [f, ""], [f, " "], [f, "--other"]]) missed.push(await named([cmd, ...own, ...tail], `${f} needs a value.`));
    }
    missed.push(await named(["check", good, ...K, "--body", ""], "--body needs a value."), await named(["check", good, "--body", ...K], "--body needs a value."));
    missed.push(await named(["check-inclusion", good, "--proof", `${dir}/k.json`, "--commitment", `agent402-receipt-log:v1:2026-11-21:${D}`, "--root", "", ...K], "--root needs a value."));
    missed.push(await named(["check", good, ...K, `--body=${dir}/other.json`], `--body is written without "=": its value goes after a space.`), await named(["check", good, ...K, "--bodysha256", D], "check has no such option (not shown). Did you mean --body-sha256?"));
    missed.push(await named(["check", good, ...K, "--body", `${dir}/answer.json`, "--body", `${dir}/other.json`], "--body is given twice."));
    missed.push(await named(["check-inclusion", good, ...K, "--proof", `${dir}/k.json`, "--commitment", "x", "--entry", `${dir}/noentry.json`], "give --commitment or --entry, not both."));
    ok(missed.filter(Boolean).length === 0, `an option with no value, an empty one, an unknown one or one given twice exits 2 and is named (${missed.filter(Boolean).slice(0, 3).join("; ") || "none missed"})`);
    // An option typed with one dash or another dash, and an argument too many, never leave a check out quietly.
    {
      const { DEFAULT_KEYS_URL } = await import("./index.js");
      const wrongFile = `${dir}/other.json`, left = [], tooMany = "one argument too many was given (not shown).";
      const takes = { check: ["--body", "--body-sha256"] };
      const line = (cmd, dash) => {
        const own = (takes[cmd] || []).find((o) => o.replace(/-/g, "") === dash.replace(/[^a-z0-9]/g, ""));
        return `${dash === "-body" ? `${cmd} has no option -body.` : `${cmd} has no such option (not shown).`}${own ? ` Did you mean ${own}?` : ""}`;
      };
      const base = { pin: [], check: [good, ...K], "check-report": [wrongFile, ...K], "check-offer": ["offer", ...K], "check-inclusion": [good, "--proof", `${dir}/k.json`, "--root", D, ...K], "read-root": ["--day", "2026-11-21"] };
      for (const [cmd, args] of Object.entries(base)) for (const dash of ["-body", "-body-sha256", "-", "\u2014body", "\u2013body", "\u2212body", "\uff0d\uff0dbody"]) left.push(await named([cmd, ...args, dash, wrongFile], line(cmd, dash)), await named([cmd, dash, wrongFile, ...args], line(cmd, dash)));
      for (const cmd of ["check", "check-offer", "check-inclusion"]) for (const extra of [wrongFile, good, D]) left.push(await named([cmd, ...base[cmd], extra], `${cmd} takes one ${cmd === "check-offer" ? "offer" : "receipt"}, and ${tooMany}`));
      for (const cmd of ["pin", "read-root"]) left.push(await named([cmd, ...base[cmd], DEFAULT_KEYS_URL], `${cmd} takes options only, and ${tooMany}`));
      left.push(await named(["check", good, ...K, "--body", "-body-sha256"], "--body needs a value."), await named(["check", good, ...K, ""], "check takes one receipt, and an empty argument is one argument too many."), await named(["-check", good], "there is no command -check."));
      ok(left.filter(Boolean).length === 0, `on every command an argument that starts with any dash and is no option, and one argument too many, exit 2 and are named (${left.filter(Boolean).slice(0, 3).join("; ") || "none missed"})`);
      // A key typed in the wrong place is never printed; a mistyped option of letters and hyphens is, up to 40 characters.
      const key = "a7c3".repeat(16), forty = `--${"b".repeat(38)}`, shown = [];
      for (const typed of [key, `0x${key}`, `-${key}`, `--${key}`, `--key=${key}`]) for (const args of [[typed], ...Object.entries(base).map(([cmd, a]) => [cmd, ...a, typed])]) {
        const r = await run(args);
        if (r.c !== 2 && !(args[0] === "check-report" && !typed.startsWith("-"))) shown.push(`${args[0].slice(0, 15)} exit ${r.c}`);
        if (r.c === 2 && `${r.out}${r.err}${r.thrown || ""}`.includes("a7c3")) shown.push(args[0].slice(0, 15));
      }
      ok(shown.length === 0, `a key typed as a command, an option or one argument too many is not printed (${shown.slice(0, 3).join("; ") || "none printed"})`);
      const names = [await named(["check", good, ...K, "--boddy", wrongFile], "check has no option --boddy."), await named(["check", good, ...K, forty], `check has no option ${forty}.`), await named(["check", good, ...K, `${forty}b`], "check has no such option (not shown).")];
      ok(!names.some(Boolean), `a mistyped option of letters and hyphens is named, up to 40 characters (${names.filter(Boolean).join("; ") || "as written"})`);
      const two = await run(["check-report", `${dir}/k.json`, `${dir}/k.json`, ...K]);
      ok(two.c === 1 && two.err === "", "control: check-report still takes several files");
    }
    const both = await run(["check", good, ...K, "--body", `${dir}/answer.json`, "--body-sha256", D]);
    ok(both.c === 1 && /response_mismatch/.test(both.out), "a body and a digest given together are both checked");
  }
  // The library functions: an empty value is a value, never a check left out.
  {
    const why = (o) => verifyReceipt(good, { keys: pin, ...o }).reason;
    ok(why({ body: "" }) === "response_mismatch" && why({ bodySha256: "" }) === "response_mismatch" && why({ body: answer, bodySha256: "" }) === "response_mismatch" && why({ body: answer, bodySha256: "ab".repeat(32) }) === "response_mismatch", "verifyReceipt: an empty body or digest is checked, and both are when both are given");
    ok(["", 0, false, [], "POST /api/hash", {}].every((request) => why({ request }) === "request_mismatch"), "verifyReceipt: a request that is empty or not an object is a mismatch, not a check left out");
    ok(why({ body: undefined, bodySha256: null, request: null }) === null, "control: null and undefined mean not given");
  }
  // No pin file yet: the error gives the command that makes it.
  {
    const at = `${dir}/none.json`, said = async (...args) => (await run([...args, "--keys", at])).thrown;
    const want = `there is no pinned key file ${at}. Pin the keys first: agent402-receipt-verify pin --out ${at}`;
    ok(await said("check", good) === want && await said("check-report", `${dir}/k.json`) === want && await said("check-inclusion", good, "--proof", `${dir}/k.json`, "--root", "ab".repeat(32)) === want, "a check with no pin file says to run pin first, for that file");
    ok(await said("check-offer", "offer") === `there is no pinned key file ${at}. Pin the keys first: agent402-receipt-verify pin --keys-url ${DEFAULT_OFFER_KEYS_URL} --out ${at}`, "check-offer with no pin file names the offer keys' own pin command");
    const from = process.cwd(); process.chdir(dir);
    const plain = (await run(["check", good])).thrown; process.chdir(from);
    ok(plain === "there is no pinned key file agent402-receipt-keys.json. Pin the keys first: agent402-receipt-verify pin", "with no --keys it is the plain pin command");
    ok(/not a pinned key file/.test((await run(["check", good, "--keys", `${dir}/answer.json`])).thrown), "control: a file that is there and is no pin keeps its own error");
  }
  // A receipt's iat is a date string. Anything else is named as that, not as a key out of its window.
  {
    const why = (iat) => verifyReceipt(mint(CUR, "cur", record(iat)), { keys: pin }).reason;
    ok([1795132800, 1795132800000, "1795132800", "soon", null, undefined, {}, true].every((iat) => why(iat) === "iat_not_a_date"), "a receipt whose iat is a number or no date is iat_not_a_date");
    ok(why("2026-10-01T00:00:00.000Z") === "key_not_valid_at_issue" && why("2026-11-20T00:00:00.000Z") === null, "control: a date outside the key's window is still key_not_valid_at_issue, and one inside passes");
  }
  // A file that is no report: the reason and nothing about a wallet or a period it does not have.
  {
    writeFileSync(`${dir}/notreport.json`, JSON.stringify({ hello: 1 }));
    const r = await run(["check-report", `${dir}/notreport.json`, "--keys", `${dir}/k.json`]);
    ok(r.c === 1 && r.out === `NOT VALID: this is not a report.\n  not_a_report (page 1): ${REPORT_REASONS.not_a_report}\n`, "check-report on a file that is not a report prints only that");
  }
  {
    const r = await run(["bogus"]);
    ok(r.c === 2 && r.err.startsWith("there is no such command (not shown).\nUsage:"), "an unknown command gets one line before the usage");
  }
  // The sample passes with its own key and answer, and with no other key.
  {
    const { readFileSync } = await import("node:fs");
    const at = (f) => new URL(`./sample/${f}`, import.meta.url).pathname;
    const sample = readFileSync(at("receipt.txt"), "utf8").trim(), keys = JSON.parse(readFileSync(at("sample-keys.json"), "utf8"));
    const r = await run(["check", sample, "--keys", at("sample-keys.json"), "--body", at("answer.json")]);
    ok(r.c === 0 && JSON.parse(r.out).valid === true, "the sample receipt checks out with the README's command");
    ok(verifyReceipt(sample, { keys: pin }).reason === "unknown_kid" && verifyReceipt(good, { keys }).reason === "unknown_kid", "another pin refuses the sample, and the sample's key checks nothing but the sample");
    ok(keys.keys.length === 1 && keys.keys[0].kid === "sample-not-agent402" && /^https:\/\/sample\.invalid$/.test(JSON.parse(Buffer.from(sample.split(".")[1], "base64url")).iss) && !/"d"|PRIVATE/.test(readFileSync(at("sample-keys.json"), "utf8")), "the sample names itself as one and carries no private key");
  }
  let asked = 0;
  const junk = await run(["read-root", "--day", "2026-11-21", "--rpc", "not-a-url"], () => { asked++; return { status: 404, ok: false }; });
  ok(junk.thrown === "give the address of a JSON-RPC node (rpcUrl)" && asked === 0, "read-root refuses a junk --rpc before it reads anything, also for a day with no chain record");
  const { readRoot } = await import("./index.js");
  const entry = { day: "2026-11-21", root: "ab".repeat(32), commitment: `agent402-receipt-log:v1:2026-11-21:${"ab".repeat(32)}` };
  const fine = await readRoot({ day: "2026-11-21", fetchImpl: async (u) => (String(u).endsWith(".chain.json") ? { status: 404, ok: false } : { status: 200, ok: true, json: async () => entry }) }).catch((x) => String(x?.message || x));
  ok(fine?.root === entry.root && fine.chainNote === "this day has no chain record", "read-root with no --rpc reads the repository entry as before");
  // A missing value is named in one line before the usage text.
  const first = (r) => r.err.split("\n")[0];
  const usageNext = (r) => r.c === 2 && r.out === "" && r.thrown === null && r.err.split("\n")[1] === "Usage:";
  const noReceipt = await run(["check"]), noProof = await run(["check-inclusion", good, "--root", "ab".repeat(32)]), noIncReceipt = await run(["check-inclusion", "--proof", `${dir}/k.json`]), noDay = await run(["read-root", "--rpc", "https://node.example"]);
  ok(first(noReceipt) === "check needs a receipt." && usageNext(noReceipt), "check with no receipt says so before the usage");
  ok(first(noProof) === "check-inclusion needs --proof <file>." && usageNext(noProof), "check-inclusion with no --proof says so before the usage");
  ok(first(noIncReceipt) === "check-inclusion needs a receipt." && usageNext(noIncReceipt), "check-inclusion with no receipt says so before the usage");
  ok(first(noDay) === "read-root needs --day <YYYY-MM-DD>, or --rpc, --tx and --from." && usageNext(noDay), "read-root with neither a day nor a transaction says so before the usage");
  const both = await run(["check-inclusion"]);
  ok(both.c === 2 && both.err.startsWith("check-inclusion needs --proof <file>.\ncheck-inclusion needs a receipt.\nUsage:"), "check-inclusion with neither names both, one line each");
  // read-root: a day with no entry gets the sentence that fits how long ago it was.
  const now = Date.parse("2026-12-30T10:00:00Z");
  const said = (day) => readRoot({ day, now, fetchImpl: async () => ({ status: 404, ok: false }) }).then(() => null, (x) => String(x?.message || x));
  ok(await said("2026-12-30") === "that day has not ended yet, so it has no root" && await said("2027-01-02") === "that day has not ended yet, so it has no root", "read-root: today (UTC) or a later day has not ended, so it has no root");
  ok(await said("2025-11-24") === "the repository has no entry for that day; the log may not have been running then" && await said("2020-01-01") === "the repository has no entry for that day; the log may not have been running then", "read-root: a day more than 400 days back may be from before the log ran");
  ok(await said("2026-12-29") === "the repository has no entry for that day yet (the daily job can be late)" && await said("2025-11-25") === "the repository has no entry for that day yet (the daily job can be late)", "read-root: a closed day within 400 days keeps the sentence it had");
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
