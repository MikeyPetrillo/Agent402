#!/usr/bin/env node
// The router's upstream buyer and the x402 payment-identifier extension.
//
// A v2 seller may declare `extensions["payment-identifier"]` in its 402, and
// one that sets `info.required: true` answers a payload without an id 400
// before it verifies or settles. Offline: a local stub seller that judges the
// payload with the extension's own SDK validators and settles through a
// counting stand-in facilitator, a throwaway signing key, nothing spent.
//
//   1. The issue's three steps: a stock payload (no id) is answered 400; the
//      buyer's payload carries one id and is answered 200; the same header
//      sent again gets the same answer and settles once.
//   2. One id per purchase, never reused; the id rides the result, the
//      outbound record and the own-purchase record.
//   3. A paid request whose answer is lost is resent once with the IDENTICAL
//      header (same signed payment, same id), and the seller settles once.
//   4. A required declaration this buyer cannot fill is refused before any
//      signature, hold or paid request.
//   5. A seller without the extension (or with one this buyer leaves alone)
//      is signed exactly as before.
//   6. Solana: the same id rides the SVM payload.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js"; // file backends: never the caller's database or Redis
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declarePaymentIdentifierExtension, validatePaymentIdentifierRequirement, extractPaymentIdentifier, isValidPaymentId, PAYMENT_IDENTIFIER } from "@x402/extensions/payment-identifier";

const scratch = mkdtempSync(join(tmpdir(), "payment-identifier-buyer-"));
process.env.X402_UPSTREAM_BUYER_KEY = "0x" + randomBytes(32).toString("hex");
process.env.WALLET_DAILY_LEDGER_FILE = join(scratch, "wallet-daily-spend.json");
process.env.OUTBOUND_LEDGER_FILE = join(scratch, "outbound-spend.ndjson");
process.env.X402_INDEX_CRAWL = "off";

(await import("../src/tools/sanctions-kit.js")).__seedPayoutListForTests();
const buyer = await import("../src/x402-buyer.js");
buyer.__setBuyerAddressGuardForTest(false); // this suite's sellers are local stubs
const pid = await import("../src/payment-identifier-buyer.js");

const origWarn = console.warn; const origLog = console.log;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; origLog(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
console.warn = () => {}; console.log = () => {};

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(String(s), "base64").toString("utf8"));
const accept = () => ({ scheme: "exact", network: "eip155:8453", asset: USDC, amount: "1000", payTo: "0x" + "5e".repeat(20), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } });

// ---------------------------------------------------------------------------
// The stub seller. `mode.extensions` is what its 402 declares; `mode.required`
// is whether it refuses a payload without an id. Each id is answered from its
// first answer; the same id under a different payment is a conflict (409).
// `mode.resetAfterSettle` drops that many paid answers (the connection closes
// before a byte), the first one after its settle.
const mode = { extensions: undefined, required: false, resetAfterSettle: 0, x402Version: 2 };
const counters = { verify: 0, settle: 0, paid: 0, bare: 0 };
const seenHeaders = [];
const answers = new Map(); // id -> { header, status, body, receipt }
const seller = createServer((req, res) => {
  const header = req.headers["payment-signature"] || req.headers["x-payment"];
  const self = `http://${req.headers.host}${req.url}`;
  if (!header) {
    counters.bare++;
    const challenge = { x402Version: mode.x402Version, resource: { url: self }, accepts: [accept()], ...(mode.extensions !== undefined ? { extensions: mode.extensions } : {}) };
    res.writeHead(402, { "payment-required": b64(challenge), "content-type": "application/json" });
    return res.end("{}");
  }
  counters.paid++;
  seenHeaders.push(String(header));
  let payload;
  try { payload = unb64(header); } catch { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "payment_payload_invalid" })); }
  const verdict = validatePaymentIdentifierRequirement(payload, mode.required);
  if (!verdict.valid) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "payment_identifier_required" })); }
  const id = extractPaymentIdentifier(payload, true);
  if (id && answers.has(id)) {
    const prior = answers.get(id);
    if (prior.header !== String(header)) { res.writeHead(409, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "payment_identifier_conflict" })); }
    if (mode.resetAfterSettle > 0) { mode.resetAfterSettle--; return req.socket.destroy(); }
    res.writeHead(prior.status, { "content-type": "application/json", "payment-response": prior.receipt });
    return res.end(prior.body);
  }
  counters.verify++; counters.settle++;
  const receipt = b64({ success: true, transaction: "0x" + randomBytes(32).toString("hex"), network: "eip155:8453" });
  const body = JSON.stringify({ answer: 42, n: counters.settle });
  if (id) answers.set(id, { header: String(header), status: 200, body, receipt });
  // The answer is lost after the settle: the connection drops before a byte.
  if (mode.resetAfterSettle > 0) { mode.resetAfterSettle--; return req.socket.destroy(); }
  res.writeHead(200, { "content-type": "application/json", "payment-response": receipt });
  res.end(body);
});
await new Promise((r) => seller.listen(0, "127.0.0.1", r));
const sellerUrl = `http://127.0.0.1:${seller.address().port}/x`;
const reset = (m = {}) => { Object.assign(mode, { extensions: undefined, required: false, resetAfterSettle: 0, x402Version: 2 }, m); for (const k of Object.keys(counters)) counters[k] = 0; seenHeaders.length = 0; };

// A spy on the signer: every payload the payer asks the x402 client to build.
const { client, http } = await buyer.getUpstreamBuyer();
const signCalls = [];
const realCreate = client.createPaymentPayload.bind(client);
client.createPaymentPayload = async (pr) => { signCalls.push(JSON.parse(JSON.stringify(pr))); return realCreate(pr); };

const signedRecords = [];
const onSigned = (rec) => { signedRecords.push(rec); return null; };
const notDebited = async () => ({ debited: false, observed: 1, expired: false });
const buy = (opts = {}) => buyer.payX402(sellerUrl, { maxAtomic: 500000n, method: "POST", body: {}, chain: "base", timeoutMs: 3000, notDebited, onSigned, ...opts }).then((r) => ({ r }), (e) => ({ e }));
const outboundRows = () => (existsSync(process.env.OUTBOUND_LEDGER_FILE) ? readFileSync(process.env.OUTBOUND_LEDGER_FILE, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const idOfHeader = (h) => unb64(h)?.extensions?.[PAYMENT_IDENTIFIER]?.info?.id ?? null;

// ===========================================================================
// 1. THE ISSUE'S THREE STEPS
// ===========================================================================
{
  reset({ extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) }, required: true });
  // Step 1: the unsigned POST returns an offer that requires an id.
  const bare = await fetch(sellerUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const challenge = http.getPaymentRequiredResponse((n) => bare.headers.get(n), undefined);
  ok(bare.status === 402 && challenge.extensions?.[PAYMENT_IDENTIFIER]?.info?.required === true, "step 1: the stub's 402 declares the payment identifier as required");
  // Step 2 (CONTROL, what the buyer did before): a stock payload carries no id
  // and the seller answers 400 before verify or settle.
  const stock = await realCreate(challenge);
  ok(!stock.extensions?.[PAYMENT_IDENTIFIER]?.info?.id, "step 2 control: the stock client's payload carries no purchase id");
  const refused = await fetch(sellerUrl, { method: "POST", headers: { "content-type": "application/json", ...http.encodePaymentSignatureHeader(stock) }, body: "{}" });
  ok(refused.status === 400 && /payment_identifier_required/.test(await refused.text()) && counters.verify === 0 && counters.settle === 0, "step 2 control: that payload is answered 400 payment_identifier_required, nothing verified or settled");

  // The fix: the buyer's own purchase.
  reset({ extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) }, required: true });
  signedRecords.length = 0;
  const { r, e } = await buy();
  ok(r && r.result?.answer === 42 && r.receipt?.transaction, `step 3: the buyer's payment is answered 200 with a receipt${e ? ` (threw ${e.message})` : ""}`);
  const sent = seenHeaders[0] ? idOfHeader(seenHeaders[0]) : null;
  ok(isValidPaymentId(sent || ""), `the payload carries an id in the extension's format (${sent})`);
  ok(r && r.paymentId === sent, "the result names the id the payment was sent with");
  ok(counters.verify === 1 && counters.settle === 1 && counters.paid === 1, `one verify, one settle, one paid request (verify ${counters.verify}, settle ${counters.settle}, paid ${counters.paid})`);
  const decoded = seenHeaders[0] ? unb64(seenHeaders[0]) : null;
  ok(decoded?.extensions?.[PAYMENT_IDENTIFIER]?.info?.required === true && decoded?.extensions?.[PAYMENT_IDENTIFIER]?.schema?.properties?.id, "the seller's declaration is echoed whole (required flag and schema) beside the id");
  // Replaying the exact same request and header returns the same answer and
  // receipt; verify and settle stay at one.
  const replay = await fetch(sellerUrl, { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": seenHeaders[0] }, body: "{}" });
  const replayBody = await replay.json().catch(() => null);
  ok(replay.status === 200 && replayBody?.answer === 42 && replayBody?.n === r?.result?.n && unb64(replay.headers.get("payment-response")).transaction === r?.receipt?.transaction, "the same header sent again gets the same answer and the same receipt");
  ok(counters.settle === 1 && counters.verify === 1, "and settles once");
  // The id is kept with the purchase's records.
  const row = outboundRows().filter((x) => x.result === "delivered").pop();
  ok(row && row.paymentId === sent, `the outbound record keeps the id (${row?.paymentId})`);
  ok(signedRecords.length === 1 && signedRecords[0].paymentId === sent, "the own-purchase record is handed the id at signing");
}

// ===========================================================================
// 2. ONE ID PER PURCHASE
// ===========================================================================
{
  reset({ extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) }, required: true });
  const ids = [];
  for (let i = 0; i < 3; i++) { const { r } = await buy(); ids.push(r?.paymentId); }
  ok(ids.every((x) => isValidPaymentId(x || "")) && new Set(ids).size === 3, `three purchases from one seller carry three different ids (${ids.join(", ")})`);
  ok(counters.settle === 3, "and each settles as its own purchase");
  const many = new Set(Array.from({ length: 500 }, () => pid.newPaymentId()));
  ok(many.size === 500 && [...many].every(isValidPaymentId), "500 fresh ids: all distinct, all in the extension's format");
  // An optional declaration gets an id too.
  reset({ extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(false) }, required: false });
  const { r } = await buy();
  ok(r && isValidPaymentId(r.paymentId || "") && idOfHeader(seenHeaders[0]) === r.paymentId, "an optional declaration: the purchase carries an id as well");
}

// ===========================================================================
// 3. A LOST ANSWER IS RESENT WITH THE SAME PAYMENT AND THE SAME ID
// ===========================================================================
{
  reset({ extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) }, required: true, resetAfterSettle: 1 });
  const signsBefore = signCalls.length;
  const held = buyer._spentThisWindow();
  const { r, e } = await buy();
  ok(r && r.result?.answer === 42, `the seller settled and dropped the connection; the resend is answered from the first answer${e ? ` (threw ${e.message})` : ""}`);
  ok(counters.paid === 2 && seenHeaders[0] === seenHeaders[1], "two paid requests, byte-identical headers (the same signed payment)");
  ok(idOfHeader(seenHeaders[0]) === r?.paymentId && idOfHeader(seenHeaders[1]) === r?.paymentId, "both carry the purchase's one id");
  ok(counters.settle === 1, `the seller settled once (${counters.settle})`);
  ok(signCalls.length === signsBefore + 1, "one signature for the purchase: the resend signs nothing new");
  ok(buyer._spentThisWindow() === held + 1000n, "one hold for the purchase");
  // CONTROL: the same lost answer from a seller WITHOUT the extension is not
  // resent (unchanged behavior: committed, the hold stands).
  reset({ resetAfterSettle: 1 });
  const { e: e2 } = await buy();
  ok(e2 && e2.paidUnanswered === true && e2.committed === true && counters.paid === 1, "CONTROL: a seller without the extension is not resent to; the unanswered payment stays committed");
  ok(e2 && e2.paymentId === undefined, "CONTROL: and its error carries no id");
  // A lost answer and a lost resend: committed, the error names the id.
  reset({ extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) }, required: true, resetAfterSettle: 2 });
  answers.clear();
  const { e: e3 } = await buy();
  ok(e3 && e3.paidUnanswered === true && e3.committed === true && counters.paid === 2, "both sends unanswered: committed, one resend only");
  ok(e3 && isValidPaymentId(e3.paymentId || "") && e3.paymentId === idOfHeader(seenHeaders[0]), "the error names the purchase's id, for recovery");
  const row = outboundRows().filter((x) => x.result === "unknown").pop();
  ok(row && row.paymentId === e3?.paymentId, "the outbound record of the unanswered payment keeps the id");
}

// ===========================================================================
// 4. A REQUIRED DECLARATION THIS BUYER CANNOT FILL: REFUSED BEFORE SIGNING
// ===========================================================================
{
  const shapes = [
    ["required as a string", { [PAYMENT_IDENTIFIER]: { info: { required: "yes" } } }],
    ["the flag outside info", { [PAYMENT_IDENTIFIER]: { required: true } }],
    ["a schema whose id bounds admit no id of the extension's format", { [PAYMENT_IDENTIFIER]: { ...declarePaymentIdentifierExtension(true), schema: { type: "object", properties: { required: { type: "boolean" }, id: { type: "string", minLength: 129, maxLength: 200 } } } } }],
    ["an id schema that is not a string", { [PAYMENT_IDENTIFIER]: { ...declarePaymentIdentifierExtension(true), schema: { type: "object", properties: { id: { type: "integer" } } } } }],
  ];
  for (const [label, extensions] of shapes) {
    reset({ extensions, required: true });
    const signsBefore = signCalls.length;
    const held = buyer._spentThisWindow();
    signedRecords.length = 0;
    const { e } = await buy();
    ok(e && e.unsupportedExtension === "payment-identifier" && e.statusCode === 502 && /Nothing was signed/.test(e.message), `${label}: refused, naming the extension (${e?.message?.slice(0, 90)})`);
    ok(signCalls.length === signsBefore, `${label}: the signer was never called`);
    ok(counters.paid === 0 && signedRecords.length === 0, `${label}: no paid request, no purchase record`);
    ok(buyer._spentThisWindow() === held && e?.committed !== true && e?.refused !== true, `${label}: no hold, not committed, and not marked a seller refusal`);
  }
  // The index reads the same judgment off the probe's 402 (header or body),
  // so the listing says "not payable by our router" before any buy.
  const lq = await import("../src/x402-live-quote.js");
  for (const [label, extensions] of shapes) {
    const challenge = { x402Version: 2, accepts: [accept()], extensions };
    const viaHeader = lq.unfillableExtensionOf(lq.challengeFromLive402({ header: Buffer.from(JSON.stringify(challenge)).toString("base64") }));
    const viaBody = lq.unfillableExtensionOf(lq.challengeFromLive402({ body: JSON.stringify({ payment: challenge }) }));
    ok(viaHeader?.extension === PAYMENT_IDENTIFIER && typeof viaHeader.reason === "string" && viaBody?.extension === PAYMENT_IDENTIFIER, `${label}: the index's probe judge marks it unfillable (header and wrapped body)`);
  }
  for (const [label, extensions] of [["optional", { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(false) }], ["fillable required", { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) }], ["absent", undefined]]) {
    const challenge = { x402Version: 2, accepts: [accept()], ...(extensions ? { extensions } : {}) };
    ok(lq.unfillableExtensionOf(lq.challengeFromLive402({ header: Buffer.from(JSON.stringify(challenge)).toString("base64") })) === null, `${label} declaration: the index's probe judge records nothing`);
  }
  ok(buyer.sellerRouteRefusedRecently(sellerUrl, "base") === null && !buyer.sellerDeliveryMemoEntries().some((m) => String(m.origin || m.key || "").includes("127.0.0.1")), "no refusal or delivery memo is written against the seller");
  // The plan itself, for the shapes a parsed 402 can carry.
  const v1 = { x402Version: 1, accepts: [accept()], extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) } };
  ok(pid.paymentIdentifierPlan(v1).kind === "unsupported", "a required declaration on a v1 challenge (no extensions in a v1 payload) is unsupported");
  ok(pid.paymentIdentifierPlan({ ...v1, extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(false) } }).kind === "ignored", "an optional one there is left alone");
  ok(pid.paymentIdentifierPlan({ x402Version: 2, extensions: { [PAYMENT_IDENTIFIER]: { info: { required: "false" } } } }).kind === "ignored", "a malformed optional declaration is left alone");
  ok(pid.paymentIdentifierPlan({ x402Version: 2, extensions: { [PAYMENT_IDENTIFIER]: "required" } }).kind === "ignored", "a non-object declaration states no requirement and is left alone");
  ok(pid.paymentIdentifierPlan({ x402Version: 2, extensions: { [PAYMENT_IDENTIFIER]: { ...declarePaymentIdentifierExtension(true), schema: { properties: { id: { pattern: "^(a+)+$" } } } } } }).kind === "attach", "a seller's pattern is never compiled (a seller regex is not run here)");
  ok(pid.paymentIdentifierPlan({ x402Version: 2, extensions: {} }).kind === "absent" && pid.paymentIdentifierPlan({ x402Version: 2 }).kind === "absent", "no declaration: absent");
  const pr = { x402Version: 2, accepts: [accept()], extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true), bazaar: { x: 1 } } };
  const before = JSON.stringify(pr);
  const attached = pid.withPaymentIdentifier(pr, pid.newPaymentId());
  ok(JSON.stringify(pr) === before && attached.extensions.bazaar === pr.extensions.bazaar && isValidPaymentId(attached.extensions[PAYMENT_IDENTIFIER].info.id), "attaching copies the declaration: the parsed 402 is not changed, other extensions are untouched");
}

// ===========================================================================
// 5. SELLERS WITHOUT THE EXTENSION ARE SIGNED EXACTLY AS BEFORE
// ===========================================================================
{
  for (const [label, extensions] of [
    ["no extensions at all", undefined],
    ["another extension only", { bazaar: { info: { input: { type: "http", method: "POST" } } } }],
    ["a malformed optional declaration", { [PAYMENT_IDENTIFIER]: { info: { required: "false" } } }],
  ]) {
    reset({ extensions });
    const signsBefore = signCalls.length;
    const { r, e } = await buy();
    ok(r && r.result?.answer === 42 && r.paymentId === undefined, `${label}: delivered, no id on the result${e ? ` (threw ${e.message})` : ""}`);
    const handed = signCalls[signsBefore];
    const challenge = { x402Version: 2, resource: { url: sellerUrl }, accepts: [handed?.accepts?.[0]], ...(extensions !== undefined ? { extensions } : {}) };
    ok(handed && JSON.stringify(handed) === JSON.stringify(challenge), `${label}: the signer is handed the seller's challenge byte for byte`);
    const wire = seenHeaders[0] ? unb64(seenHeaders[0]) : null;
    ok(wire && JSON.stringify(wire.extensions) === JSON.stringify(extensions), `${label}: the payload's extensions are the seller's own, unchanged`);
    const row = outboundRows().filter((x) => x.result === "delivered").pop();
    ok(row && !("paymentId" in row), `${label}: the outbound record has no paymentId field`);
  }
}

// ===========================================================================
// 6. SOLANA: THE SAME ID RIDES THE SVM PAYLOAD
// ===========================================================================
{
  const SVM_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const keypairBytes = new Uint8Array(64);
  const gen = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", gen.privateKey));
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", gen.publicKey));
  keypairBytes.set(pkcs8.slice(pkcs8.length - 32), 0);
  keypairBytes.set(rawPub, 32);
  process.env.SOLANA_UPSTREAM_BUYER_KEY = JSON.stringify([...keypairBytes]);
  let svmSeen = null; let svmSettles = 0;
  const svmSeller = createServer((req, res) => {
    const pay = req.headers["payment-signature"] || req.headers["x-payment"];
    if (!pay) {
      const accepts = [{ scheme: "exact", network: MAINNET, asset: SVM_USDC, amount: "5000", payTo: "JBTACMs35KqALb85iEpat8GT7uwukLc6wZ4vrHWpeQSv", maxTimeoutSeconds: 60,
        extra: { feePayer: "8Y9wxHqJt3mfMUv7pQnBRZUKGdCwjrLBGWtaeu6AGFfe", recentBlockhash: "GfVcyD4kkTrj4bKc7WA9sZCin9JDbdT4Zkd3EittNR1W", lastValidBlockHeight: "250000000" } }];
      res.writeHead(402, { "payment-required": b64({ x402Version: 2, accepts, extensions: { [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true) } }), "content-type": "application/json" });
      return res.end("{}");
    }
    const payload = unb64(pay);
    if (!validatePaymentIdentifierRequirement(payload, true).valid) { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "payment_identifier_required" })); }
    svmSeen = payload; svmSettles++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ okFromSeller: true }));
  });
  await new Promise((r) => svmSeller.listen(0, "127.0.0.1", r));
  const { r, e } = await buyer.payX402(`http://127.0.0.1:${svmSeller.address().port}/thing`, { maxAtomic: "10000", chain: "solana", sellerProof: async () => 25, onSigned }).then((r) => ({ r }), (e) => ({ e }));
  ok(r && r.result?.okFromSeller === true, `Solana: a seller requiring the id is paid and answers 200${e ? ` (threw ${e.message})` : ""}`);
  ok(svmSeen && isValidPaymentId(svmSeen.extensions?.[PAYMENT_IDENTIFIER]?.info?.id || "") && svmSeen.extensions[PAYMENT_IDENTIFIER].info.id === r?.paymentId && typeof svmSeen.payload?.transaction === "string", "Solana: the signed SVM payload carries the purchase's id beside its transaction");
  ok(svmSettles === 1, "Solana: one settle");
  await new Promise((r) => svmSeller.close(r));
}

seller.close();
console.warn = origWarn; console.log = origLog;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
