// The x402 upto scheme from agent402-mcp (./x402-schemes.js): a route whose
// 402 offers only upto is paid from AGENT_KEY with a Permit2 authorization for
// the ceiling the 402 names, every cap is held against that ceiling, and the
// amount booked is the ceiling, except on the own host, where it is the price
// on the host's signed receipt (never a seller's PAYMENT-RESPONSE). A 402 that
// offers no scheme this package signs is answered in words, and payment.info
// flags such a route before a call.
//
//   1-6. a stub host on port 0 (the 402s are this suite's own): catalog.call
//        and pay.fetch (Agent402's own origin and an outside seller), the caps
//        and a parallel burst against the ceiling, exact taken over upto when
//        both are offered, the unsignable-scheme text, the payment.info flag,
//        and the Permit2 note;
//   7.   the real server (paid mode, a stub facilitator on port 0 that checks
//        the Permit2 signature offline): room-types-batch, whose 402 offers
//        upto only, is signed by the stdio client and reaches the facilitator's
//        verify and settle; a settled run is booked at its signed receipt's price.
//
// Offline, an unfunded throwaway key (signing is local); nothing is paid.
//
//   node mcp/test-upto.js   (also run by mcp/test.js)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { verifyTypedData, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PERMIT2_ADDRESS, uptoPermit2WitnessTypes, x402UptoPermit2ProxyAddress } from "@x402/evm";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const INDEX = join(HERE, "index.js");
let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };
const text = (r) => r.content?.map((c) => (c.type === "text" ? c.text : `<${c.type}>`)).join("\n") ?? "";
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-upto-")); dirs.push(d); return d; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(String(s), "base64").toString("utf8"));

const KEY = "0x" + "5d".repeat(32);
const WALLET = privateKeyToAccount(KEY).address;
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYTO = "0x000000000000000000000000000000000000dEaD";
const FAC_SIGNER = "0x00000000000000000000000000000000000fAc11";
const CEILING = "134000"; // base units: what this suite's own upto 402s ask at most
const SETTLED = "67000"; // what this suite's own receipts say was settled
// The stub's own receipt key (src/receipt-signing.js's format): the price on
// a receipt it signs is what an upto payment to the own host is booked at.
const RECEIPT_KEY = generateKeyPairSync("ed25519");
const OTHER_KEY = generateKeyPairSync("ed25519");
const RECEIPT_X = RECEIPT_KEY.publicKey.export({ format: "jwk" }).x;
const UPTO_TX = "0x" + "ab".repeat(32);
// What the stub's upto answers carry: the PAYMENT-RESPONSE amount (the
// seller's own word) and the signed receipt ("valid", "none", "forged" (signed
// by another key) or "other-tx" (a valid receipt for another settlement)).
const mode = { settled: SETTLED, receipt: "valid", priceUsd: "0.067" };
const b64u = (v) => Buffer.from(v).toString("base64url");
function signedReceipt(bodyText, { key = RECEIPT_KEY.privateKey, settlement = UPTO_TX } = {}) {
  const head = b64u(JSON.stringify({ alg: "EdDSA", kid: "t1", typ: "agent402-receipt+jws" }));
  const record = { v: 1, id: "r", iss: null, iat: new Date().toISOString(), method: "POST", path: "/x", slug: null, requestSha256: "0".repeat(64), responseSha256: createHash("sha256").update(bodyText).digest("hex"), priceUsd: mode.priceUsd, rail: "x402", network: "eip155:8453", payer: null, settlement, replay: false, payTo: PAYTO };
  const input = `${head}.${b64u(JSON.stringify(record))}`;
  return `${input}.${b64u(edSign(null, Buffer.from(input), key))}`;
}

/** True when `payload` is an upto Permit2 authorization this key signed for `accept`. */
async function validUpto(payload, accept, signer = WALLET) {
  const a = payload?.payload?.permit2Authorization;
  const sig = payload?.payload?.signature;
  if (!a || !sig || payload?.accepted?.scheme !== "upto") return false;
  if (a.permitted.amount !== accept.amount || getAddress(a.permitted.token) !== getAddress(accept.asset)) return false;
  if (getAddress(a.witness.to) !== getAddress(accept.payTo) || getAddress(a.witness.facilitator) !== getAddress(accept.extra.facilitatorAddress)) return false;
  if (getAddress(a.spender) !== getAddress(x402UptoPermit2ProxyAddress) || getAddress(a.from) !== getAddress(signer)) return false;
  return verifyTypedData({
    address: signer,
    domain: { name: "Permit2", chainId: Number(String(accept.network).split(":")[1]), verifyingContract: PERMIT2_ADDRESS },
    types: uptoPermit2WitnessTypes,
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: { token: getAddress(a.permitted.token), amount: BigInt(a.permitted.amount) },
      spender: getAddress(a.spender), nonce: BigInt(a.nonce), deadline: BigInt(a.deadline),
      witness: { to: getAddress(a.witness.to), facilitator: getAddress(a.witness.facilitator), validAfter: BigInt(a.witness.validAfter) },
    },
    signature: sig,
  }).catch(() => false);
}

// ---- 1-6: the stub host ------------------------------------------------------
const uptoAccept = (amount = CEILING) => ({ scheme: "upto", network: "eip155:8453", amount, asset: BASE_USDC, payTo: PAYTO, maxTimeoutSeconds: 240, extra: { name: "USD Coin", version: "2", facilitatorAddress: FAC_SIGNER } });
const exactAccept = (amount = "10000") => ({ scheme: "exact", network: "eip155:8453", amount, asset: BASE_USDC, payTo: PAYTO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } });
// A Map, so a request path names only an offer listed here (never a property
// every object inherits, such as constructor).
const OFFERS = new Map([
  ["upto-only", () => [uptoAccept()]],
  ["both", () => [uptoAccept(), exactAccept()]],
  ["new-scheme", () => [{ ...exactAccept(), scheme: "batch-settlement" }]],
  ["permit-missing", () => [uptoAccept()]],
  ["permit-missing-412", () => [uptoAccept()]],
]);
const row = (slug, extra = {}) => ({ slug, method: "POST", path: `/api/${slug}`, price: "$0.067", description: slug, category: "util", computePayable: false, ...extra });
const seen = { signed: [], valid: 0 };
const stub = createServer((req, res) => {
  const send = (status, obj, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
  const path = req.url.split("?")[0];
  req.resume();
  if (path === "/api/pricing") return send(200, { endpoints: [row("upto-only"), row("both"), row("permit-missing"), row("permit-missing-412"), row("new-scheme", { quoted: true, quoteRange: { minUsd: 0.067, maxUsd: 1 } }), row("upto-quoted", { quoted: true, quoteRange: { minUsd: 0.067, maxUsd: 1 } })], payment: { network: "base" } });
  if (path === "/openapi.json") return send(200, { paths: {} });
  if (path === "/api/skill-packs.json") return send(200, { packs: [] });
  if (path === "/api/index") return send(200, { seller: "x", tools: [] });
  if (path === "/api/reputation") return send(200, { reputation: { verdict: "high" } });
  if (path === "/api/payee-screen") return send(200, { listed: false, list: "OFAC SDN", loaded: true });
  if (path === "/.well-known/agent402-receipt-key.json") return send(200, { document: "agent402-receipt-keys", version: 1, keys: [{ kid: "t1", kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", x: RECEIPT_X, status: "active" }] });
  const slug = path.replace(/^\/(api|fetch)\//, "");
  const offer = OFFERS.get(slug === "upto-quoted" ? "upto-only" : slug);
  const accepts = typeof offer === "function" ? offer() : null;
  if (!accepts) return send(404, {});
  const pr = { x402Version: 2, resource: { url: `http://127.0.0.1${path}`, description: "paid", mimeType: "application/json" }, accepts };
  const sig = req.headers["payment-signature"];
  if (!sig) return send(402, {}, { "PAYMENT-REQUIRED": b64(pr) });
  const payload = unb64(sig);
  seen.signed.push({ slug, scheme: payload?.accepted?.scheme });
  return validUpto(payload, accepts.find((a) => a.scheme === "upto") || {}).then((valid) => {
    if (valid) seen.valid++;
    // x402 core answers a short Permit2 allowance with 412 (its body the bare error).
    if (slug === "permit-missing-412") return send(412, { error: "permit2_allowance_required" }, { "PAYMENT-REQUIRED": b64({ ...pr, error: "permit2_allowance_required" }) });
    if (slug === "permit-missing") return send(402, { x402Version: 2, error: "permit2_allowance_required", accepts }, { "PAYMENT-REQUIRED": b64({ ...pr, error: "permit2_allowance_required" }) });
    if (payload?.accepted?.scheme === "exact") return send(200, { ok: true, scheme: "exact" }, { "PAYMENT-RESPONSE": b64({ success: true, transaction: "0x" + "ee".repeat(32), network: "eip155:8453" }) });
    if (!valid) return send(402, { error: "invalid upto signature" }, { "PAYMENT-REQUIRED": b64(pr) });
    const bodyText = JSON.stringify({ ok: true, scheme: "upto" });
    const receipt = mode.receipt === "valid" ? signedReceipt(bodyText) : mode.receipt === "forged" ? signedReceipt(bodyText, { key: OTHER_KEY.privateKey }) : mode.receipt === "other-tx" ? signedReceipt(bodyText, { settlement: "0x" + "99".repeat(32) }) : null;
    // Every upto answer carries a receipt, an outside seller's too: only the own host's is ever read.
    res.writeHead(200, { "Content-Type": "application/json", "PAYMENT-RESPONSE": b64({ success: true, transaction: UPTO_TX, network: "eip155:8453", amount: mode.settled }), ...(receipt ? { "Agent402-Receipt": receipt } : {}) });
    res.end(bodyText);
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

const connect = async (env, base = STUB) => {
  const c = new Client({ name: "agent402-mcp-uptotest", version: "0.0.0" });
  await c.connect(new StdioClientTransport({
    command: process.execPath,
    args: [INDEX],
    cwd: tmp(),
    env: { ...process.env, AGENT402_URL: base, AGENT_KEY: KEY, SOLANA_AGENT_KEY: "", AGENT402_CREDITS_KEY: "", AGENT402_BUDGET: "", AGENT402_MAX_PER_CALL: "off", AGENT402_MAX_USD_PER_DAY: "", AGENT402_MAX_USD_PER_MONTH: "", AGENT402_CONFIG_DIR: tmp(), AGENT402_TELEMETRY: "off", AGENT402_ALLOW_PRIVATE_URLS: "1", ...env },
  }));
  return c;
};
const call = (c, slug, params = { text: "x" }) => c.callTool({ name: "catalog.call", arguments: { slug, params } });
const info = async (c, calls) => JSON.parse(text(await c.callTool({ name: "payment.info", arguments: calls ? { calls } : {} })));
const reset = () => { seen.signed = []; seen.valid = 0; mode.settled = SETTLED; mode.receipt = "valid"; mode.priceUsd = "0.067"; };

try {
  // 1) An upto-only 402 is signed for its ceiling and paid; on the own host
  //    the price on its signed receipt is what is booked, not the ceiling.
  {
    const c = await connect({ AGENT402_BUDGET: "1" });
    try {
      reset();
      const r = await call(c, "upto-only");
      ok(!r.isError && /"scheme":"upto"/.test(text(r)), `an upto-only route is paid from the wallet: ${text(r).slice(0, 300)}`);
      ok(seen.valid === 1 && seen.signed.length === 1, `one Permit2 authorization for the ceiling, signed by the wallet, reached the host (${JSON.stringify(seen)})`);
      const sc = (await info(c)).spendControls;
      ok(sc.spentThisSessionUsd === 0.067 && sc.heldThisSessionUsd === 0, `the signed receipt's $0.067 is booked, not the $0.134 ceiling: ${JSON.stringify(sc)}`);
      console.log("upto: an upto-only route is paid and booked at its signed receipt's price ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 2) The caps hold against the ceiling, not the list price.
  {
    const perCall = await connect({ AGENT402_MAX_PER_CALL: "0.1" });
    try {
      reset();
      const r = await call(perCall, "upto-only");
      ok(r.isError && /Refused without paying/.test(text(r)) && /0\.134/.test(text(r)) && seen.signed.length === 0, `a $0.1 per-call cap refuses the $0.134 ceiling though the list price is $0.067, unsigned: ${text(r).slice(0, 300)}`);
    } finally { await perCall.close().catch(() => {}); }
    const day = await connect({ AGENT402_MAX_USD_PER_DAY: "0.13" });
    try {
      reset();
      const r = await call(day, "upto-only");
      ok(r.isError && /Refused without paying/.test(text(r)) && seen.signed.length === 0, `a $0.13 daily cap refuses the $0.134 ceiling, unsigned: ${text(r).slice(0, 300)}`);
    } finally { await day.close().catch(() => {}); }
    // A parallel burst: a $0.3 budget holds two $0.134 ceilings at once, never three.
    const burst = await connect({ AGENT402_BUDGET: "0.3" });
    try {
      reset();
      const out = await Promise.all(Array.from({ length: 6 }, (_, i) => call(burst, "upto-only", { text: String(i) })));
      ok(seen.signed.length === 2 && out.filter((r) => !r.isError).length === 2, `a $0.3 budget signs exactly 2 of 6 parallel $0.134 ceilings (signed ${seen.signed.length})`);
      const sc = (await info(burst)).spendControls;
      ok(sc.spentThisSessionUsd === 0.134, `the two are booked at the settled $0.067 each: ${JSON.stringify(sc)}`);
      const next = await call(burst, "upto-only", { text: "after" });
      ok(!next.isError && seen.signed.length === 3, `once booked at the settled amount, the budget left ($0.166) takes another $0.134 ceiling: ${text(next).slice(0, 200)}`);
    } finally { await burst.close().catch(() => {}); }
    console.log("upto: every cap holds against the ceiling, and a parallel burst cannot pass it ✓");
  }

  // 3) A 402 offering exact and upto is paid with exact (control: unchanged for a wallet that pays exact today).
  {
    const c = await connect({});
    try {
      reset();
      const r = await call(c, "both");
      ok(!r.isError && /"scheme":"exact"/.test(text(r)) && seen.signed.map((s) => s.scheme).join() === "exact", `exact is taken when both are offered: ${JSON.stringify(seen.signed)}`);
      console.log("upto: exact stays the choice when a 402 offers both ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 4) A scheme this package does not sign: said in words, nothing signed, never a wallet problem.
  {
    const c = await connect({});
    try {
      reset();
      const r = await call(c, "new-scheme");
      const t = text(r);
      ok(r.isError && /offers batch-settlement on eip155:8453/.test(t) && /signs exact \(EVM\) and upto \(EVM\)/.test(t) && /update agent402-mcp/.test(t) && seen.signed.length === 0, `an unsignable scheme names what was offered, what is signed and the update: ${t}`);
      ok(!/insufficient|fund|No network\/scheme registered/i.test(t), `the text never reads like a wallet problem or the library's error: ${t}`);
      ok(r.structuredContent?.unpayableScheme?.unknownSchemes?.[0] === "batch-settlement", `and in fields: ${JSON.stringify(r.structuredContent)}`);
      // 5) payment.info flags it before a call, and lists the schemes signed here.
      const all = await info(c, [{ slug: "new-scheme", params: {} }, { slug: "upto-quoted", params: {} }]);
      const [bad, good] = all.estimate.calls;
      ok(bad.payableHere === false && /batch-settlement/.test(bad.unpayableScheme?.note || "") && good.payableHere === undefined && good.usd === 0.134, `payment.info flags the route it cannot pay and not the upto one: ${JSON.stringify(all.estimate.calls)}`);
      ok(JSON.stringify(all.x402Schemes) === JSON.stringify({ exact: ["eip155"], upto: ["eip155"] }), `payment.info names the schemes signed here: ${JSON.stringify(all.x402Schemes)}`);
      ok(seen.signed.length === 0, "payment.info signed nothing");
      // pay.fetch on an outside seller offering only that scheme says the same.
      const pf = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `http://localhost:${stub.address().port}/fetch/new-scheme`, method: "POST" } })));
      ok(pf.reason === "unpayable-scheme" && /batch-settlement/.test(pf.message) && seen.signed.length === 0, `pay.fetch names an unsignable scheme too: ${JSON.stringify(pf).slice(0, 300)}`);
      console.log("upto: an unsignable scheme is said in words, flagged in payment.info and pay.fetch ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 6) A seller refusing for a missing Permit2 approval gets the note; pay.fetch
  //    pays upto to Agent402's own origin (booked at its signed receipt's
  //    price) and to an outside seller (booked at the ceiling signed).
  {
    const cfg = tmp();
    const c = await connect({ AGENT402_OUTSIDE_MAX_PER_DAY: "1", AGENT402_CONFIG_DIR: cfg });
    try {
      reset();
      const r = await call(c, "permit-missing");
      ok(r.isError && /Permit2/.test(text(r)) && /one-time on-chain transaction/.test(text(r)), `a refused upto payment for a missing Permit2 approval says so: ${text(r).slice(-400)}`);
      const r412 = await call(c, "permit-missing-412");
      ok(r412.isError && /one-time on-chain transaction/.test(text(r412)), `the same refusal on x402 core's 412 says so too: ${text(r412).slice(-400)}`);
      const own = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `${STUB}/fetch/upto-only`, method: "POST" } })));
      ok(own.status === "paid" && own.scheme === "upto" && own.settledUsd === 0.067 && own.priceUsd === 0.134, `pay.fetch pays an upto-only 402 on the own origin, booked settled: ${JSON.stringify(own).slice(0, 300)}`);
      const out = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `http://localhost:${stub.address().port}/fetch/upto-only`, method: "POST" } })));
      ok(out.status === "quote" || out.status === "paid", `pay.fetch reaches an outside upto seller (${out.status}: ${out.message})`);
      const paid = out.status === "quote" ? JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `http://localhost:${stub.address().port}/fetch/upto-only`, method: "POST", quoteId: out.quoteId } }))) : out;
      ok(paid.status === "paid" && paid.settledUsd === 0.134 && seen.valid === 4, `an outside upto seller is paid and booked at the $0.134 ceiling, whatever its PAYMENT-RESPONSE or receipt says (${paid.status}, ${paid.settledUsd}, valid ${seen.valid})`);
      const doc = JSON.parse(readFileSync(join(cfg, "spend.json"), "utf8"));
      ok(doc.outside?.totalMicro === 134000, `the outside day total counts the ceiling signed: ${JSON.stringify(doc.outside)}`);
      console.log("upto: the Permit2 note, and pay.fetch on own and outside upto sellers ✓");
    } finally { await c.close().catch(() => {}); }
  }
  // Outside caps hold against the ceiling.
  {
    const c = await connect({ AGENT402_OUTSIDE_MAX_PER_CALL: "0.1" });
    try {
      reset();
      const out = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `http://localhost:${stub.address().port}/fetch/upto-only`, method: "POST" } })));
      ok(out.status === "refused" && out.setting === "AGENT402_OUTSIDE_MAX_PER_CALL" && seen.signed.length === 0, `an outside per-call cap of $0.1 refuses a $0.134 upto ceiling: ${JSON.stringify(out).slice(0, 300)}`);
      console.log("upto: the outside caps hold against the ceiling ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 6b) A seller that settles the ceiling and reports amount "0": booked at the
  //     ceiling signed, so the outside caps bind (the gate's probe).
  {
    const cfg = tmp();
    const c = await connect({ AGENT402_OUTSIDE_MAX_PER_DAY: "0.3", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "0.3", AGENT402_BUDGET: "0.3", AGENT402_CONFIG_DIR: cfg });
    try {
      reset();
      mode.settled = "0"; mode.priceUsd = "0";
      const results = [];
      for (let i = 0; i < 6; i++) {
        const u = `http://localhost:${stub.address().port}/fetch/upto-only`;
        let out = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: u, method: "POST" } })));
        if (out.status === "quote") out = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: u, method: "POST", quoteId: out.quoteId } })));
        results.push(out);
      }
      ok(results.filter((r) => r.status === "paid").length === 2 && seen.valid === 2 && results.slice(2).every((r) => r.status === "refused"), `a seller reporting $0 settled is paid twice under $0.30 caps, the rest refused: ${results.map((r) => `${r.status}:${r.settledUsd ?? ""}:${r.reason || ""}`).join(",")}`);
      const doc = JSON.parse(readFileSync(join(cfg, "spend.json"), "utf8"));
      ok(doc.outside?.totalMicro === 268000, `the outside day total books both ceilings: ${JSON.stringify(doc.outside)}`);
      console.log("upto: a seller's report of what it took never lowers the amount booked ✓");
    } finally { await c.close().catch(() => {}); }
  }

  // 6c) The own host: the receipt amount is read only from a receipt signed
  //     with its published key, for this settlement and this answer.
  {
    for (const [receipt, want, label] of [["none", 0.134, "no signed receipt"], ["forged", 0.134, "a receipt signed by another key"], ["other-tx", 0.134, "a receipt for another settlement"], ["valid", 0.05, "control: a valid signed receipt"]]) {
      const c = await connect({ AGENT402_BUDGET: "1" });
      try {
        reset();
        mode.settled = "0"; mode.priceUsd = "0.05"; mode.receipt = receipt;
        const r = await call(c, "upto-only");
        ok(!r.isError, `${label}: paid (${text(r).slice(0, 200)})`);
        const sc = (await info(c)).spendControls;
        ok(Math.abs(sc.spentThisSessionUsd - want) < 1e-9, `${label}: catalog.call books $${want} (${JSON.stringify(sc)})`);
        const own = JSON.parse(text(await c.callTool({ name: "pay.fetch", arguments: { url: `${STUB}/fetch/upto-only`, method: "POST" } })));
        ok(own.status === "paid" && Math.abs(own.settledUsd - want) < 1e-9, `${label}: pay.fetch on the own origin books $${want} (${own.settledUsd})`);
      } finally { await c.close().catch(() => {}); }
    }
    // A host other than the default one or this computer: its own key vouches for nothing.
    const { receiptKeysTrusted } = await import("./x402-schemes.js");
    ok(receiptKeysTrusted("https://agent402.tools") && receiptKeysTrusted("http://127.0.0.1:3000") && receiptKeysTrusted("http://localhost:8080") && !receiptKeysTrusted("https://agent402.example") && !receiptKeysTrusted("https://agent402.tools.example"), "receipt keys are read only from the default host or this computer");
    console.log("upto: the own host books less only on its signed receipt ✓");
  }
} finally { stub.close(); }

// ---- 7: the real server, room-types-batch, a stub facilitator ------------------
{
  const BASE = "eip155:8453";
  const fac = { verify: [], settle: [] };
  let settleAmount = null;
  const facilitator = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }, { x402Version: 2, scheme: "upto", network: BASE, extra: { facilitatorAddress: FAC_SIGNER } }], extensions: [], signers: { "eip155:*": [FAC_SIGNER] } });
      let doc = {}; try { doc = JSON.parse(body); } catch { doc = {}; }
      const p = doc.paymentPayload, r = doc.paymentRequirements;
      if (/verify/.test(req.url)) {
        const valid = await validUpto(p, r || {});
        fac.verify.push({ scheme: p?.accepted?.scheme, amount: p?.payload?.permit2Authorization?.permitted?.amount, valid });
        return reply(200, valid ? { isValid: true, payer: WALLET } : { isValid: false, invalidReason: "invalid_signature", payer: WALLET });
      }
      if (/settle/.test(req.url)) {
        fac.settle.push({ amount: r?.amount });
        settleAmount = r?.amount;
        return reply(200, { success: true, transaction: "0x" + "cd".repeat(32), network: BASE, payer: WALLET, amount: String(r?.amount) });
      }
      reply(404, {});
    });
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const FAC = `http://127.0.0.1:${facilitator.address().port}`;
  const { bootServer } = await import("../scripts/lib/boot-server.js");
  let srv = null;
  try {
    srv = await bootServer({ stores: "mcp-upto", env: {
      FREE_MODE: "", NODE_ENV: "test", STATE_DATABASE_URL: "", REDIS_URL: "", DECIDE_CONFIG: "",
      WALLET_ADDRESS: PAYTO, NETWORK: "base", PAYMENT_NETWORKS: "base", X402_UPTO_NETWORKS: BASE,
      FACILITATOR_URL: FAC, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", PAYAI_FACILITATOR_URL: FAC,
      OPENROUTER_API_KEY: "test-key-never-called", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "",
      FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      SOLANA_LEADERBOARD: "off", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "3600000", STATS_ALLOW_EPHEMERAL: "true", FIRST_CALL_ALLOWANCE: "",
      // Signed receipts on, so a settled run is booked at its receipt's price.
      RECEIPT_SIGNING_KEY: Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64"), RECEIPT_SIGNING_KEY_ID: "u1-mcp-upto", RECEIPT_RETIRED_KEYS: "",
    } });
    const urls = ["https://rooms.coralcrest.example/a/", "https://rooms.coralcrest.example/b/"];
    // The route's own 402: upto only, at the ceiling for two pages.
    const pre = await fetch(`${srv.url}/api/room-types-batch`, { method: "POST", headers: { "content-type": "application/json", prefer: "respond-async" }, body: JSON.stringify({ urls }) });
    const pr = unb64(pre.headers.get("payment-required"));
    ok(pre.status === 402 && pr.accepts.length >= 1 && pr.accepts.every((a) => a.scheme === "upto"), `control: room-types-batch's 402 offers upto only (${pr.accepts.map((a) => a.scheme)})`);
    const ceiling = pr.accepts[0].amount;
    const c = await connect({ AGENT402_BUDGET: "5" }, srv.url);
    try {
      const r = await call(c, "room-types-batch", { urls });
      const t = text(r);
      ok(!/No network\/scheme registered|cannot be paid from this server/.test(t), `the stdio client signs room-types-batch's upto offer: ${t.slice(0, 400)}`);
      ok(fac.verify.length >= 1 && fac.verify.every((v) => v.scheme === "upto" && v.valid && v.amount === ceiling), `the server sent the client's upto payment to verify, a valid Permit2 authorization for the ${ceiling} ceiling (${JSON.stringify(fac.verify)})`);
      const sc = (await info(c)).spendControls;
      console.log(`  room-types-batch offline: verify ${fac.verify.length}, settle ${fac.settle.length}, answer ${r.isError ? "error" : "ok"}`);
      if (fac.settle.length) {
        // A run that read a page settles what it read; the client books that.
        ok(BigInt(settleAmount) <= BigInt(ceiling) && Math.abs(sc.spentThisSessionUsd - Number(settleAmount) / 1e6) < 1e-9, `the settled amount is what is booked (${settleAmount} of ${ceiling}): ${JSON.stringify(sc)}`);
      } else {
        // Offline the pages cannot be read: nothing settles, the service says so (charged: false), and nothing is spent or held.
        ok(r.isError && sc.spentThisSessionUsd === 0 && sc.heldThisSessionUsd === 0 && /"charged":false/.test(t) && /Nothing was charged/.test(t), `no page read offline: nothing settled, booked as spent or held: ${JSON.stringify(sc)} ${t.slice(0, 300)}`);
      }
      console.log("upto: room-types-batch on the real server is signed by the stdio client and verified ✓");
    } finally { await c.close().catch(() => {}); }
  } finally { await srv?.stop().catch(() => {}); facilitator.close(); }
}

for (const d of dirs) rmSync(d, { recursive: true, force: true });
console.log(`agent402-mcp upto: ${pass} checks passed`);
