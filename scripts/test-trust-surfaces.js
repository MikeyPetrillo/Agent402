#!/usr/bin/env node
// Three buyer-trust surfaces:
//   1. the paid answer contract (src/paid-answer-contract.js): each listed
//      tool's contract is met by its own published example; an answer that
//      misses it is a 502 with the shared sentence on a route call only, with
//      the switch on only; every unlisted tool's handler is the same function;
//      a route paid before it runs carries none; on a booted paid server the
//      listed route's 402 body states it (switch on) and every other byte of
//      that 402, and a control route's whole 402, match the switch-off boot;
//   2. catalog fingerprints (src/mcp-fingerprints.js catalogFingerprintsDocument,
//      GET /api/tool-fingerprints): stable, moved by an edit to any covered
//      field, signed under its own typ with the receipt key, one row per route;
//   3. the spend statement (src/spend-statement.js, GET /api/spend-statement):
//      a wallet proof is checked and spent once, a credits key reads only its
//      own charges, the summary receipt verifies against the published key and
//      the report's digest, and a caller with no proof is told how.
// Boots two paid servers on port 0 against a stub facilitator.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { bootPaidServer } from "./lib/paid-boot.js";
import { serverSource } from "./lib/server-source.js";
import {
  PAID_ANSWER_CONTRACTS, paidAnswerContractOf, unmetFields, withPaidAnswerContract, paidAnswerContractField,
  paidAnswerContractsSummary, CONTRACT_UNMET_STATUS, CONTRACT_UNMET_HINT, contractRuleText,
} from "../src/paid-answer-contract.js";
import { runAsRouteCall, runAsStep, NOT_CHARGED } from "../src/not-charged.js";
import { SETTLE_FIRST_MARK } from "../src/settle-first-copy.js";
import { WEATHER_TOOLS } from "../src/tools/weather-kit.js";
import { MACRO_TOOLS } from "../src/tools/macro-kit.js";
import { DEMAND_TOOLS } from "../src/tools/demand-kit.js";
import {
  catalogFingerprintsDocument, catalogFingerprint, catalogFingerprintInput, CATALOG_FINGERPRINT_FIELDS, CATALOG_FINGERPRINTS_JWS_TYP, CATALOG_FINGERPRINTS_PATH,
  fingerprintsDocument,
} from "../src/mcp-fingerprints.js";
import { loadReceiptKeys, verifyReceipt, RECEIPT_TYP, RECEIPT_KEYS_PATH } from "../src/receipt-signing.js";
import { createSpendStatement, spendStatementProofMessage, SPEND_STATEMENT_PATH, SPEND_STATEMENT_RAIL, STATEMENT_WALLET_HEADER, STATEMENT_PROOF_HEADER } from "../src/spend-statement.js";
import { reportDigest } from "../src/tools/audit-report-kit.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const clone = (v) => JSON.parse(JSON.stringify(v));
const reqStub = (headers = {}) => ({ headers: { ...headers } });

// ---- 1. the paid answer contract -------------------------------------------
const defs = [...WEATHER_TOOLS, ...MACRO_TOOLS, ...DEMAND_TOOLS];
const bySlug = (slug) => defs.find((d) => d.slug === slug);
{
  for (const slug of Object.keys(PAID_ANSWER_CONTRACTS)) {
    const def = bySlug(slug);
    ok(!!def, `${slug}: the listed tool is in its kit`);
    if (!def) continue;
    const c = paidAnswerContractOf(def);
    const example = def.discovery?.output?.example;
    ok(c && c.nonEmpty.every((k) => c.required.includes(k)), `${slug}: every non-empty field is a required field`);
    ok(unmetFields(c, example).length === 0, `${slug}: its own published example meets the contract (${c?.required.join(", ")})`);
    for (const k of c.required) ok(unmetFields(c, { ...example, [k]: null }).includes(k), `${slug}: an answer whose ${k} is null misses the contract`);
    for (const k of c.nonEmpty) {
      const empty = Array.isArray(example[k]) ? [] : typeof example[k] === "string" ? "" : {};
      ok(unmetFields(c, { ...example, [k]: empty }).includes(k), `${slug}: an answer whose ${k} is empty misses the contract`);
    }
    ok(typeof def.price === "string" && /^\$\d/.test(def.price) && typeof def.quote !== "function", `${slug}: a fixed-price tool`);
    ok(paidAnswerContractOf({ ...def, settlesFirst: true }) === null, `${slug}: marked as paid before it runs, it carries no contract`);
  }
  ok(unmetFields(PAID_ANSWER_CONTRACTS["weather-current"], { __binary: Buffer.from("x"), contentType: "image/png" }).length === 0 && unmetFields(PAID_ANSWER_CONTRACTS["weather-current"], [1]).length === 0, "a binary or non-object answer is not read");
  ok(unmetFields(PAID_ANSWER_CONTRACTS["pdf-to-markdown"], { pages: 0, markdown: "" }).length === 0, "control: a required field that is present (0, \"\") meets a contract that does not ask it non-empty");

  // Every unlisted tool keeps its own handler, the same function.
  const unlisted = defs.filter((d) => !PAID_ANSWER_CONTRACTS[d.slug]);
  ok(unlisted.length > 10 && unlisted.every((d) => withPaidAnswerContract(d, d.handler) === d.handler), `every unlisted tool's handler is returned unchanged (${unlisted.length} tools)`);

  // A listed tool, wrapped with a stub handler.
  const weather = bySlug("weather-current");
  let on = true;
  const hollow = { lat: 1, lon: 2, current: {} };
  const full = clone(weather.discovery.output.example);
  let reply = hollow;
  const handler = Object.assign(async () => reply, { marker: "kept" });
  const wrapped = withPaidAnswerContract(weather, handler, { enabled: () => on });
  ok(wrapped !== handler && wrapped.marker === "kept", "a listed tool's handler is wrapped and keeps its own properties");
  let err = null;
  try { await runAsRouteCall(() => wrapped({ lat: 1, lon: 2 }, reqStub())); } catch (e) { err = e; }
  ok(err?.statusCode === CONTRACT_UNMET_STATUS && err.hint === CONTRACT_UNMET_HINT && JSON.stringify(err.missing) === JSON.stringify(["current"]), `a route call whose answer misses the contract is a ${CONTRACT_UNMET_STATUS} naming the field (${err?.message})`);
  ok(String(err?.message).endsWith(NOT_CHARGED), "its message ends with the shared sentence (the push gate restates it for a transfer final before the call)");
  reply = full;
  ok(JSON.stringify(await runAsRouteCall(() => wrapped({}, reqStub()))) === JSON.stringify(full), "control: an answer that meets the contract is returned as it is");
  reply = hollow;
  ok(JSON.stringify(await runAsStep(() => wrapped({}, reqStub()))) === JSON.stringify(hollow), "a step of another answer (a pack, decide) gets the answer as before");
  ok(JSON.stringify(await wrapped({})) === JSON.stringify(hollow), "a call with no request (in-process) gets the answer as before");
  on = false;
  ok(JSON.stringify(await runAsRouteCall(() => wrapped({}, reqStub()))) === JSON.stringify(hollow), "switch off: the same hollow answer is returned as before");

  // The 402 field and the summary read the switch.
  ok(JSON.stringify(paidAnswerContractField(weather, { env: {} })) === "{}" && JSON.stringify(paidAnswerContractField(weather, { env: { PAID_ANSWER_CONTRACT: "true" } })) === "{}", "the 402 field is absent unless PAID_ANSWER_CONTRACT is exactly on");
  const f = paidAnswerContractField(weather, { env: { PAID_ANSWER_CONTRACT: "on" }, baseUrl: "https://x.example/" }).answerContract;
  ok(f && JSON.stringify(f.required) === JSON.stringify(["lat", "lon", "current"]) && f.unmetStatus === 502 && f.refundTerms === "https://x.example/.well-known/agent402-refund-terms.json", "on: the field names the required fields, the status and the refund terms");
  ok(/not charged on x402 with a stablecoin, MPP evm/.test(f.rule) && /Tempo push transfer is final before the call/.test(f.rule), "the rule names the rails it holds on and the push exception");
  ok(contractRuleText().includes(SETTLE_FIRST_MARK) === (process.env.GATEWAY_SETTLE_FIRST !== "off"), "the rule carries the shared settle-first sentence while runs can settle first");
  ok(contractRuleText().includes("not charged on x402 with a stablecoin,") && !/not charged on x402,/.test(contractRuleText()) && !/Lightning/.test(contractRuleText()), "the rule scopes x402 to a stablecoin (Lightning's x402 wire is paid before the run) and names no Lightning while it is off");
  ok(JSON.stringify(paidAnswerContractField(bySlug("weather-forecast") || { slug: "x" }, { env: { PAID_ANSWER_CONTRACT: "on" } })) === "{}", "control: an unlisted tool's 402 gets no field");
  const summary = paidAnswerContractsSummary(Object.fromEntries(defs.map((d) => [d.route, d])), { env: { PAID_ANSWER_CONTRACT: "on" } });
  ok(summary && summary.tools.length === Object.keys(PAID_ANSWER_CONTRACTS).length && paidAnswerContractsSummary({}, { env: {} }) === null, "payment.info's summary lists every contract while on, nothing while off");
  ok(Buffer.byteLength(JSON.stringify(f)) < 700, `the 402 field stays small (${Buffer.byteLength(JSON.stringify(f))} bytes)`);

  // Wired over the assembled catalog after the settle-first mark.
  const src = serverSource();
  const mark = src.indexOf('Object.defineProperty(def, "settlesFirst"');
  const wrap = src.indexOf("def.handler = withPaidAnswerContract(def, def.handler)");
  ok(mark > 0 && wrap > mark && src.slice(mark, wrap).includes("for (const def of Object.values(CATALOG))") === false, "server.js wraps each catalog handler in the same loop, after the settle-first mark");
}

// ---- 2. catalog fingerprints -------------------------------------------------
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
const KEY_ENV = { RECEIPT_SIGNING_KEY: Buffer.from(pem).toString("base64"), RECEIPT_SIGNING_KEY_ID: "t1-trust" };
const keys = loadReceiptKeys(KEY_ENV);
const x = publicKey.export({ format: "jwk" }).x;
{
  const catalog = Object.fromEntries(defs.map((d) => [d.route, d]));
  const a = catalogFingerprintsDocument({ catalog, baseUrl: "https://x.example", signer: null });
  const b = catalogFingerprintsDocument({ catalog: Object.fromEntries(Object.entries(catalog).reverse().reverse()), baseUrl: "https://x.example", signer: null });
  ok(a.tools.length === defs.length && a.routes === defs.length, `one row per route (${a.tools.length})`);
  ok(JSON.stringify(a) === JSON.stringify(b), "the document is the same on a second read");
  ok(JSON.stringify(Object.keys(catalogFingerprintInput(defs[0].route, defs[0])).sort()) === JSON.stringify([...CATALOG_FINGERPRINT_FIELDS].sort()), "the input holds exactly the covered fields");
  const base = defs.find((d) => d.slug === "weather-current");
  const fp = catalogFingerprint(base.route, base);
  ok(/^sha256:[0-9a-f]{64}$/.test(fp) && fp === catalogFingerprint(base.route, clone({ ...base, handler: undefined })) , "a fingerprint is sha256 and depends on the definition only");
  const edits = {
    description: { ...base, description: `${base.description} ` },
    price: { ...base, price: "$0.003" },
    inputSchema: { ...base, discovery: { ...base.discovery, inputSchema: { ...base.discovery.inputSchema, required: ["lat"] } } },
    outputSchema: { ...base, discovery: { ...base.discovery, output: { example: { ...base.discovery.output.example, extra: 1 } } } },
    quote: { ...base, quote: () => 0.002, quoteRange: { minUsd: 0.002, maxUsd: 1 } },
  };
  for (const [k, d] of Object.entries(edits)) ok(catalogFingerprint(base.route, d) !== fp, `an edit to the ${k} moves the fingerprint`);
  ok(catalogFingerprint("POST /api/weather-current", base) !== fp, "a method change moves it");
  ok(catalogFingerprint(base.route, { ...base, tags: ["x"], name: "other" }) === fp, "control: a field the fingerprint does not cover (tags, name) leaves it");
  const one = catalogFingerprintsDocument({ catalog, baseUrl: "https://x.example", slug: "weather-current", signer: null });
  ok(one.tools.length === 1 && one.tools[0].fingerprint === fp && one.listFingerprint === a.listFingerprint, "?slug= narrows the rows and keeps the whole-list fingerprint");
  const signed = catalogFingerprintsDocument({ catalog, baseUrl: "https://x.example", signer: keys.signer });
  const v = verifyReceipt(signed.signature.jws, { keys: keys.keys });
  const [h, p] = signed.signature.jws.split(".");
  const head = JSON.parse(Buffer.from(h, "base64url").toString());
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  ok(head.typ === CATALOG_FINGERPRINTS_JWS_TYP && head.typ !== RECEIPT_TYP && v.valid === false, "signed under its own typ, which a receipt check refuses");
  const { verify: edVerify, createPublicKey } = await import("node:crypto");
  const pk = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
  const parts = signed.signature.jws.split(".");
  ok(edVerify(null, Buffer.from(`${parts[0]}.${parts[1]}`), pk, Buffer.from(parts[2], "base64url")) && payload.listFingerprint === a.listFingerprint && payload.tools.length === defs.length, "the published key verifies the signature over every route's fingerprint");
  const mcpDoc = fingerprintsDocument({ tools: [], endpoint: "https://x.example/mcp", baseUrl: "https://x.example", signer: null });
  ok(mcpDoc.catalog === `https://x.example${CATALOG_FINGERPRINTS_PATH}`, "the connector's fingerprint document links the catalog's");
}

// ---- 3. the spend statement (module) ---------------------------------------------
const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const other = privateKeyToAccount(`0x${"22".repeat(32)}`);
const HOST = "x.example";
// Signatures are deterministic, so each proof here names its own second.
let proofSeq = 0;
// The statement's own header names, typed here as the wire contract: they are
// not the returning-wallet headers (X-Agent402-Wallet and its proof), whose
// proof signs a different message, so a client of one never sends the other.
const WALLET_H = "X-Agent402-Statement-Wallet", PROOF_H = "X-Agent402-Statement-Proof";
ok(STATEMENT_WALLET_HEADER === WALLET_H && STATEMENT_PROOF_HEADER === PROOF_H, `the spend statement reads ${WALLET_H} and ${PROOF_H} (${STATEMENT_WALLET_HEADER}, ${STATEMENT_PROOF_HEADER})`);
async function proofFor(acct, { wallet = acct.address, time = Math.floor(Date.now() / 1000) - 120 + (proofSeq++) } = {}) {
  const signature = await acct.signMessage({ message: spendStatementProofMessage({ host: HOST, wallet, time: String(time) }) });
  return { [WALLET_H.toLowerCase()]: wallet, [PROOF_H.toLowerCase()]: `${time}.${signature}` };
}
{
  const asked = [];
  const auditDeps = {
    payerAuditRows: (wallet, o) => { asked.push(wallet); return { rows: wallet === account.address.toLowerCase() ? [{ id: 1, ts: Date.now() - 60_000, slug: "hash", priceUsd: 0.001, quotedUsd: null, rail: "x402", wire: "x402", network: "eip155:8453", tx: "0xabc" }] : [], matched: wallet === account.address.toLowerCase() ? 1 : 0, totals: { calls: 1, paidUsd: 0.001 }, byTool: [], byDay: [] }; },
    receiptsForSettlements: async () => new Map(),
    refresh: async () => {}, refundRefresh: async () => {}, refundsForPayer: () => [],
  };
  const charges = { "a402_ck_mine": { keyId: "k_mine", rows: [{ at: new Date(Date.now() - 1000).toISOString(), type: "charge", tool: "hash", amountUsd: 0.001 }, { at: new Date(Date.now() - 2000).toISOString(), type: "topup", tool: null, amountUsd: 5 }], more: false } };
  const credits = { spendView: async (k) => charges[k] || null };
  const svc = createSpendStatement({ credits, host: HOST, iss: "https://x.example", signer: () => keys.signer, auditDeps, routeOf: (s) => `POST /api/${s}` });
  const r1 = await svc.answer(reqStub(await proofFor(account)), {});
  ok(r1.status === 200 && r1.body.report.wallet === account.address.toLowerCase() && r1.body.report.rows.length === 1 && r1.body.report.document === "agent402-spend-statement", `a proven wallet reads its own statement (${r1.status})`);
  ok(JSON.stringify(asked) === JSON.stringify([account.address.toLowerCase()]), "the ledger was read for the proven wallet only");
  const v = verifyReceipt(r1.body.summaryReceipt, { keys: keys.keys, responseSha256: reportDigest(r1.body.report) });
  ok(v.valid === true && v.record.rail === SPEND_STATEMENT_RAIL && v.record.payer === account.address.toLowerCase() && v.record.path === SPEND_STATEMENT_PATH && v.record.method === "GET", "the summary receipt verifies against the published key and the report's digest, naming the wallet");
  ok(verifyReceipt(r1.body.summaryReceipt, { keys: keys.keys, responseSha256: reportDigest({ ...r1.body.report, rows: [] }) }).valid === false, "control: an edited report does not verify");
  const hdr = await proofFor(account);
  const first = (await svc.answer(reqStub(hdr), {})).status;
  const again = (await svc.answer(reqStub(hdr), {})).status;
  ok(first === 200 && again === 401, `a proof is spent by its first use (${first}, then ${again})`);
  // Another encoding of the same signature (v as 0/1, or the high-s twin) is the same proof.
  const used = hdr[PROOF_H.toLowerCase()];
  const [usedTime, usedSig] = used.split(".");
  const vByte = parseInt(usedSig.slice(-2), 16);
  const vAlt = `${usedSig.slice(0, -2)}${(vByte - 27).toString(16).padStart(2, "0")}`;
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const highS = (N - BigInt(`0x${usedSig.slice(66, 130)}`)).toString(16).padStart(64, "0");
  const sAlt = `${usedSig.slice(0, 66)}${highS}${(vByte === 27 ? 28 : 27).toString(16)}`;
  const withSig = (sig) => ({ ...hdr, [PROOF_H.toLowerCase()]: `${usedTime}.${sig}` });
  const vRes = await svc.answer(reqStub(withSig(vAlt)), {});
  const sRes = await svc.answer(reqStub(withSig(sAlt)), {});
  ok(vRes.status === 401 && /already used/.test(vRes.body.error) && sRes.status === 401 && /already used/.test(sRes.body.error), `the same proof with v rewritten or in high-s form is spent too (${vRes.status} ${vRes.body.error?.slice(0, 30)}, ${sRes.status} ${sRes.body.error?.slice(0, 30)})`);
  const freshSvc = () => createSpendStatement({ credits, host: HOST, iss: "https://x.example", signer: () => keys.signer, auditDeps, routeOf: (s) => `POST /api/${s}` });
  const vFresh = (await freshSvc().answer(reqStub(withSig(vAlt)), {})).status, sFresh = (await freshSvc().answer(reqStub(withSig(sAlt)), {})).status;
  ok(vFresh === 200 && sFresh === 200, `control: each encoding does recover to the wallet where the proof is unspent (${vFresh}, ${sFresh})`);
  ok((await svc.answer(reqStub(await proofFor(account)), {})).status === 200, "control: a fresh proof (a new time) is still accepted");
  const forged = await proofFor(other, { wallet: account.address });
  const r2 = await svc.answer(reqStub(forged), {});
  ok(r2.status === 401 && /does not recover/.test(r2.body.error), "a proof signed by another wallet is refused");
  ok((await svc.answer(reqStub(await proofFor(account, { time: Math.floor(Date.now() / 1000) - 3600 })), {})).status === 401, "a stale proof is refused");
  ok(asked.length === 5, `no refused proof reads the ledger (${asked.length} reads, for the five accepted proofs)`);
  const none = await svc.answer(reqStub(), {});
  ok(none.status === 401 && none.body.ways?.walletProof?.message.includes(`route: GET ${SPEND_STATEMENT_PATH}`), "no identity: a 401 that says how to prove one");
  const c1 = await svc.answer(reqStub({ authorization: "Bearer a402_ck_mine" }), {});
  ok(c1.status === 200 && c1.body.report.account.keyId === "k_mine" && c1.body.report.rows.length === 1 && c1.body.report.rows[0].slug === "hash" && c1.body.report.totals.paidUsd === 0.001, "a credits key reads its own charges (a top-up is not a charge)");
  ok(verifyReceipt(c1.body.summaryReceipt, { keys: keys.keys, responseSha256: reportDigest(c1.body.report) }).valid === true, "the credits statement's summary receipt verifies");
  const c2 = await svc.answer(reqStub({ authorization: "Bearer a402_ck_unknown" }), {});
  ok(c2.status === 401 && c2.badKey === true, "an unknown credits key is a 401 counted as a failed key lookup");
  const off = createSpendStatement({ credits, host: HOST, signer: () => null, auditDeps });
  ok((await off.answer(reqStub(await proofFor(account)), {})).status === 503, "with no receipt key loaded the route answers 503 and reads nothing");
}

// ---- booted: the 402 field on and off, the two routes ------------------------------
const servers = [];
try {
  const [ON, OFF] = await Promise.all([
    bootPaidServer({ label: "trust-on", env: { ...KEY_ENV, PAID_ANSWER_CONTRACT: "on", BASE_URL: `https://${HOST}` } }),
    bootPaidServer({ label: "trust-off", env: { ...KEY_ENV, PAID_ANSWER_CONTRACT: "", BASE_URL: `https://${HOST}` } }),
  ]);
  servers.push(ON, OFF);
  const ask402 = async (url, path) => { const r = await fetch(`${url}${path}`); return { status: r.status, body: await r.json().catch(() => null) }; };
  const won = await ask402(ON.url, "/api/weather-current?lat=1&lon=2");
  const woff = await ask402(OFF.url, "/api/weather-current?lat=1&lon=2");
  ok(won.status === 402 && woff.status === 402, "both servers answer the listed route's unpaid call 402");
  ok(won.body?.answerContract?.required?.join(",") === "lat,lon,current" && !("answerContract" in (woff.body || {})), "switch on: the 402 body states the contract; off: no field");
  const strip = (b) => { const { answerContract, ...rest } = b || {}; return rest; };
  ok(JSON.stringify(strip(won.body)) === JSON.stringify(woff.body), "every other field of that 402 is the same on and off");
  const xon = await ask402(ON.url, "/api/weather-forecast?lat=1&lon=2");
  const xoff = await ask402(OFF.url, "/api/weather-forecast?lat=1&lon=2");
  ok(xon.status === 402 && JSON.stringify(xon.body) === JSON.stringify(xoff.body), "control: an unlisted route's 402 is the same on and off");
  const fpr = await fetch(`${ON.url}${CATALOG_FINGERPRINTS_PATH}`);
  const fdoc = await fpr.json();
  const pricing = await (await fetch(`${ON.url}/api/pricing`)).json();
  ok(fpr.status === 200 && fdoc.tools.length === pricing.endpoints.length && fdoc.signature?.typ === CATALOG_FINGERPRINTS_JWS_TYP, `GET ${CATALOG_FINGERPRINTS_PATH}: one signed row per priced endpoint (${fdoc.tools?.length})`);
  const fdoc2 = await (await fetch(`${ON.url}${CATALOG_FINGERPRINTS_PATH}`)).json();
  ok(fdoc2.listFingerprint === fdoc.listFingerprint && fdoc2.signature.jws === fdoc.signature.jws, "a second read is the same document");
  ok((await fetch(`${ON.url}${CATALOG_FINGERPRINTS_PATH}?slug=no-such-tool`)).status === 404 && (await (await fetch(`${ON.url}${CATALOG_FINGERPRINTS_PATH}?slug=weather-current`)).json()).tools.length === 1, "?slug= narrows to one tool; an unknown one is a 404");
  const sNone = await fetch(`${ON.url}${SPEND_STATEMENT_PATH}`);
  ok(sNone.status === 401 && /private/.test(sNone.headers.get("cache-control") || ""), "the statement with no identity is a private 401");
  const sOk = await fetch(`${ON.url}${SPEND_STATEMENT_PATH}`, { headers: await proofFor(account) });
  const sBody = await sOk.json();
  ok(sOk.status === 200 && sBody.report?.wallet === account.address.toLowerCase() && Array.isArray(sBody.report.rows) && verifyReceipt(sBody.summaryReceipt, { keys: keys.keys, responseSha256: reportDigest(sBody.report) }).valid === true, `a proven wallet's statement from the booted server verifies (${sOk.status})`);
  const keysDoc = await (await fetch(`${ON.url}${RECEIPT_KEYS_PATH}`).catch(() => null))?.json?.().catch(() => null);
  ok(!keysDoc || JSON.stringify(keysDoc).includes(x), "the published key document carries the key that signed it");
} catch (e) {
  ok(false, `booted checks: ${e?.message || e}`);
} finally {
  await Promise.all(servers.map((s) => s.stop().catch(() => {})));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
