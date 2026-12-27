#!/usr/bin/env node
// The free seller check against the stock x402 client.
//
// POST /api/index/validate says whether a buyer can pay a 402
// (buyersCanPay, src/seller-accept-warnings.js). Every verdict here is held to
// what the installed @x402 client does with the same answer, signing offline
// with a throwaway key: what it refuses reads false, and what it signs never
// does, except the few named cases where it signs a payment no chain or
// contract would take. Version 1 and 2, every scheme this server accepts, and
// the EVM, Solana, Algorand and Stellar signers. No network: the Solana
// and Algorand signers read a stub, and the Stellar one stops at it.
import "./lib/offline-stores.js"; // per-process stores whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ExactEvmSchemeV1 } from "@x402/evm/exact/v1/client";
import { UptoEvmScheme } from "@x402/evm/upto/client";
import { BatchSettlementEvmScheme } from "@x402/evm/batch-settlement/client";
import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/client";
import { NETWORKS as EVM_V1, EVM_NETWORK_CHAIN_ID_MAP } from "@x402/evm/v1";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { ExactSvmSchemeV1, NETWORKS as SVM_V1 } from "@x402/svm/v1";
import { V1_TO_V2_NETWORK_MAP } from "@x402/svm";
import { ALGORAND_MAINNET_CAIP2 } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/client";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { generateKeyPairSigner } from "@solana/kit";
import { validateSellerDocuments } from "../src/seller-validate.js";
import { V1_NETWORKS } from "../src/seller-accept-warnings.js";
import { gradeX402Response } from "../src/tools/x402-kit.js";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; if (process.env.VERBOSE) console.log(`ok - ${m}`); };

// Every request a signer makes lands here: a token account for Solana, the
// transaction parameters for Algorand, and a refusal that names itself for the rest.
const REACHED = "stubbed network";
const mint = Buffer.alloc(82); mint.writeUInt32LE(1, 0); mint[44] = 6; mint[45] = 1;
globalThis.fetch = async (_url, init) => {
  if (String(_url?.url || _url).includes("/v2/transactions/params")) return new Response(JSON.stringify({ "consensus-version": "future", fee: 0, "genesis-hash": "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", "genesis-id": "mainnet-v1.0", "last-round": 1000, "min-fee": 1000 }), { status: 200, headers: { "content-type": "application/json" } });
  let q; try { q = JSON.parse(init?.body ?? await _url.text?.()); } catch { throw new Error(REACHED); }
  const answer = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  if (q.method === "getAccountInfo") return answer({ context: { slot: 1 }, value: { data: [mint.toString("base64"), "base64"], executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 82 } });
  if (q.method === "getLatestBlockhash") return answer({ context: { slot: 1 }, value: { blockhash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", lastValidBlockHeight: 1000 } });
  throw new Error(REACHED);
};

const account = privateKeyToAccount(generatePrivateKey());
const solana = await generateKeyPairSigner();
const evm2 = [new ExactEvmScheme(account), new UptoEvmScheme(account), new BatchSettlementEvmScheme(account), new AuthCaptureEvmScheme(account)];
const signers = [
  ...evm2.map((s) => ["eip155:*", s]),
  ["solana:*", new ExactSvmScheme(solana)],
  ["algorand:*", new ExactAvmScheme({ address: "A".repeat(52) + "Y5HFKQ", signTransactions: async () => [] })],
  ["stellar:*", new ExactStellarScheme({ address: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", signAuthEntry: async () => { throw new Error(REACHED); } }, { url: "https://rpc.invalid" })],
];
const every = new x402Client();
for (const [net, s] of signers) every.register(net, s);
for (const name of EVM_V1) every.registerV1(name, new ExactEvmSchemeV1(account));
for (const name of SVM_V1) every.registerV1(name, new ExactSvmSchemeV1(solana));
/** A stock buyer that holds money on one network, for one scheme. */
function buyerOf({ network, scheme }) {
  const c = new x402Client(), hit = signers.find(([net, s]) => s.scheme === scheme && String(network).startsWith(net.slice(0, -1)));
  return hit ? c.register(network, hit[1]) : null;
}
/** What the stock client does with an answer: null when it signs (or gets as
 *  far as the chain), else why it refuses. */
async function stockRefusal({ headers, body }, client = every) {
  try {
    const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    // A pasted body stands for what the route sends: version 2 buyers read it from the header.
    const required = headers ? new x402HTTPClient(client).getPaymentRequiredResponse((k) => h[k.toLowerCase()] ?? null, body) : body;
    await client.createPaymentPayload(required);
    return null;
  } catch (e) {
    const text = [e?.message, e?.cause?.message, e?.cause?.cause?.message, e?.context && JSON.stringify(e.context)].filter(Boolean).join(" / ");
    return text.includes(REACHED) || /fetch failed|Network request|status code|Failed to (?:get|fetch)/i.test(text) ? null : text.slice(0, 160);
  }
}

const BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", POLYGON = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359";
const TO = "0x1c7f2a9e35b04dd86ef1a0cb97e3d5264f8a0b19", OTHER = "0x2c7f2a9e35b04dd86ef1a0cb97e3d5264f8a0b19";
const name = { name: "USD Coin", version: "2" };
const good = { scheme: "exact", network: "eip155:8453", amount: "10000", asset: BASE, payTo: TO, maxTimeoutSeconds: 60, extra: name };
const { amount: _a, ...rest } = good;
const goodV1 = { ...rest, network: "base", maxAmountRequired: "10000", resource: "https://api.acme.dev/v1/quote", description: "", mimeType: "application/json" };
const SOL = { scheme: "exact", network: V1_TO_V2_NETWORK_MAP.solana, amount: "10000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", maxTimeoutSeconds: 60, extra: { feePayer: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" } };
const ALGO = { scheme: "exact", network: ALGORAND_MAINNET_CAIP2, amount: "10000", asset: "31566704", payTo: "A".repeat(52) + "Y5HFKQ", maxTimeoutSeconds: 60 };
const XLM = { scheme: "exact", network: "stellar:pubnet", amount: "10000", asset: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75", payTo: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
const capture = { ...name, captureAuthorizer: OTHER, feeRecipient: OTHER, captureDeadline: Math.floor(Date.now() / 1000) + 600, refundDeadline: Math.floor(Date.now() / 1000) + 1200, minFeeBps: 0, maxFeeBps: 0 };
const without = (a, k) => { const { [k]: _gone, ...left } = a; return left; };
const extraWithout = (a, k) => ({ ...a, extra: without(a.extra, k) });
const v2 = (...accepts) => ({ body: { x402Version: 2, accepts, resource: { url: "https://api.acme.dev/v1/quote", description: "", mimeType: "" } } });
const v1 = (...accepts) => ({ body: { x402Version: 1, error: "", accepts } });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

const upto = { ...good, scheme: "upto", extra: { ...name, facilitatorAddress: OTHER } };
const batch = { ...good, scheme: "batch-settlement", extra: { ...name, receiverAuthorizer: OTHER } };
const auth = { ...good, scheme: "auth-capture", extra: capture };
const polygon = { ...good, network: "eip155:137", asset: POLYGON };
const custom = { ...without(good, "extra"), asset: OTHER };

const CASES = {
  // Payable: each is signed, so none may read false.
  "a complete version 2 answer": v2(good),
  "the same in its header": { headers: { "PAYMENT-REQUIRED": b64(v2(good).body) }, body: {} },
  "a complete version 1 answer": v1(goodV1),
  "a version 1 answer with headers and no PAYMENT-REQUIRED": { headers: { "content-type": "application/json" }, body: v1(goodV1).body },
  "an amount written as a number": v2({ ...good, amount: 10000 }),
  "a payTo whose letter case is no checksum": v2({ ...good, payTo: "0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02914" }),
  "both amount names, equal": v2({ ...good, maxAmountRequired: "10000" }),
  "both amount names, different": v2({ ...good, maxAmountRequired: "20000" }),
  "a timeout written as text": v2({ ...good, maxTimeoutSeconds: "60" }),
  "an amount of zero": v2({ ...good, amount: "0" }),
  "a price of a dollar": v2({ ...good, amount: "1000000" }),
  "upto": v2(upto), "batch-settlement": v2(batch), "auth-capture": v2(auth),
  "a Permit2 price with no token name": v2({ ...good, extra: { assetTransferMethod: "permit2" } }),
  "good, then a version 1 network name": v2(good, { ...good, network: "base" }),
  "a version 1 network name, then good": v2({ ...good, network: "base" }, good),
  "an unknown scheme, then good": v2({ ...good, scheme: "exakt" }, good),
  "good, then one with no extra": v2(good, without(good, "extra")),
  "an unknown token with no name, then good": v2(custom, good),
  "one over a dollar with no name, then good": v2({ ...without(good, "extra"), amount: "9000000" }, good),
  "no asset, then good": v2(without(good, "asset"), good),
  "Polygon": v2(polygon),
  "Solana": v2(SOL), "Solana, version 1": v1({ ...without(SOL, "amount"), network: "solana", maxAmountRequired: "10000" }),
  "Solana with no timeout": v2(without(SOL, "maxTimeoutSeconds")),
  "Algorand": v2(ALGO), "Stellar": v2(XLM),
  ...Object.fromEntries(EVM_V1.map((net) => [`version 1 on ${net}`, v1({ ...goodV1, network: net, asset: { base: BASE, polygon: POLYGON }[net] || BASE })]).filter(([k]) => /base$|polygon$/.test(k))),
  // Refused: each must read false.
  "scheme exakt": v2({ ...good, scheme: "exakt" }),
  "scheme Exact": v2({ ...good, scheme: "Exact" }),
  "no scheme": v2(without(good, "scheme")),
  "maxAmountRequired under version 2": v2({ ...rest, maxAmountRequired: "10000" }),
  "amount under version 1": v1({ ...without(goodV1, "maxAmountRequired"), amount: "10000" }),
  "no x402Version": { body: without(v2(good).body, "x402Version") },
  "x402Version as text": { body: { ...v2(good).body, x402Version: "2" } },
  "x402Version 3": { body: { ...v2(good).body, x402Version: 3 } },
  "no maxTimeoutSeconds": v2(without(good, "maxTimeoutSeconds")),
  "no maxTimeoutSeconds, version 1": v1(without(goodV1, "maxTimeoutSeconds")),
  "maxTimeoutSeconds of 60s": v2({ ...good, maxTimeoutSeconds: "60s" }),
  "no extra": v2(without(good, "extra")), "no extra, version 1": v1(without(goodV1, "extra")),
  "no extra.version": v2(extraWithout(good, "version")),
  "no amount": v2(rest), "a price in dollars": v2({ ...good, amount: "$0.01" }), "a decimal amount": v2({ ...good, amount: "0.01" }), "a negative amount": v2({ ...good, amount: "-5" }),
  "only a price field": v2({ ...rest, price: "$0.01" }),
  "another chain's token": v2({ ...good, asset: POLYGON }),
  "no asset": v2(without(good, "asset")), "asset USDC": v2({ ...good, asset: "USDC" }),
  "no payTo": v2(without(good, "payTo")), "a short payTo": v2({ ...good, payTo: TO.slice(0, -1) }), "a name as payTo": v2({ ...good, payTo: "acme.eth" }), "a payTo with a space": v2({ ...good, payTo: ` ${TO}` }),
  "network base under version 2": v2({ ...good, network: "base" }), "network eip155:8453 under version 1": v1({ ...goodV1, network: "eip155:8453" }), "network 8453": v2({ ...good, network: "8453" }), "network as a number": v2({ ...good, network: 8453 }), "no network": v2(without(good, "network")), "a network with a space": v2({ ...good, network: " eip155:8453" }), "network mainnet": v2({ ...good, network: "mainnet" }),
  "upto with no facilitatorAddress": v2(extraWithout(upto, "facilitatorAddress")), "upto with no timeout": v2(without(upto, "maxTimeoutSeconds")), "upto under version 1": v1({ ...goodV1, scheme: "upto" }),
  "batch-settlement with no receiverAuthorizer": v2(extraWithout(batch, "receiverAuthorizer")), "batch-settlement with no name": v2(extraWithout(batch, "name")), "batch-settlement with no timeout": v2(without(batch, "maxTimeoutSeconds")),
  ...Object.fromEntries(["name", "version", "captureAuthorizer", "feeRecipient", "captureDeadline", "refundDeadline", "minFeeBps", "maxFeeBps"].map((k) => [`auth-capture with no ${k}`, v2(extraWithout(auth, k))])),
  "auth-capture with no timeout": v2(without(auth, "maxTimeoutSeconds")),
  "no extra, then good on the same network": v2(without(good, "extra"), good),
  "good, then an unreadable amount on the same network": v2(good, { ...good, amount: "$0.01" }),
  "Solana with no feePayer": v2(without(SOL, "extra")), "Solana with a 0x payTo": v2({ ...SOL, payTo: TO }), "a Solana network by name": v2({ ...SOL, network: "solana:mainnet" }),
  "Stellar with no areFeesSponsored": v2({ ...XLM, extra: {} }), "Stellar with a number amount": v2({ ...XLM, amount: 10000 }), "Stellar with a 0x payTo": v2({ ...XLM, payTo: TO }), "Stellar with amount 0": v2({ ...XLM, amount: "0" }), "upto on Stellar": v2({ ...XLM, scheme: "upto" }),
  "Algorand with a 0x payTo": v2({ ...ALGO, payTo: TO }),
  "options under another name": { body: { x402Version: 2, paymentRequirements: [good] } },
  "options inside another object": { body: { payment: v2(good).body } },
  "version 2 with no PAYMENT-REQUIRED header": { headers: { "content-type": "application/json" }, body: v2(good).body },
  "a PAYMENT-REQUIRED header that is not base64": { headers: { "payment-required": JSON.stringify(v2(good).body) }, body: v2(good).body },
};
// The client signs these, and what it signs cannot be paid: false is right.
const SIGNED_UNPAYABLE = {
  "another token name": v2({ ...good, extra: { name: "USDC", version: "2" } }),
  "the token name in another case": v2({ ...good, extra: { name: "usd coin", version: "2" } }),
  "another token version": v2({ ...good, extra: { name: "USD Coin", version: "1" } }),
  "the zero address": v2({ ...good, payTo: `0x${"0".repeat(40)}` }),
  "no time to pay": v2({ ...good, maxTimeoutSeconds: 0 }),
};

const check = ({ headers, body }) => validateSellerDocuments({ paymentRequired: { status: 402, ...(headers ? { headers } : {}), body } }).body;
// The paid audit reads the live answer: a version 2 body pasted alone stands
// for the header the route sends.
const audit = ({ headers, body }, grade = gradeX402Response) => {
  const sent = headers ? Object.entries(headers).find(([k]) => k.toLowerCase() === "payment-required")?.[1] : body?.x402Version === 1 ? null : b64(body);
  return grade({ href: "https://api.acme.dev/v1/quote", protocol: "https:", status: 402, cacheControl: "no-store", bodyText: JSON.stringify(headers || !sent ? body : {}), paymentRequiredHeader: sent || null });
};
const termsOf = (r) => r.checks.find((c) => c.id === "terms-present");
let signed = 0, refused = 0;
const wrong = [];
for (const [what, answer] of Object.entries(CASES)) {
  const why = await stockRefusal(answer), b = check(answer);
  if (process.env.VERBOSE) console.log(`${why ? "refuses" : "signs  "}  ${b.buyersCanPay}  ${what}${why ? `: ${why.slice(0, 90)}` : ""}`);
  if (why) refused++; else signed++;
  const graded = audit(answer), terms = termsOf(graded);
  if ((terms.status === "pass") !== !why || (why && graded.grade === "A")) wrong.push(`${what}: the client ${why ? "refuses" : "signs"}, x402-audit says ${terms.status}, ${graded.grade} (${terms.detail})`);
  if (b.buyersCanPay !== !why) wrong.push(`${what}: the client ${why ? `refuses (${why})` : "signs"}, the check says ${b.buyersCanPay} ${JSON.stringify(b.warnings || b.error || "")}`);
  else if (why && !b.warnings?.some((w) => w.stops)) wrong.push(`${what}: refused, and no warning stops`);
  else if (!why && b.warnings?.some((w) => w.stops)) wrong.push(`${what}: signed, and a warning says it stops: ${JSON.stringify(b.warnings)}`);
}
assert.deepEqual(wrong, [], wrong.join("\n"));
ok(signed >= 25 && refused >= 55, `the check agrees with the stock client on ${signed} answers it signs and ${refused} it refuses`);
for (const [what, answer] of Object.entries(SIGNED_UNPAYABLE)) {
  assert.equal(await stockRefusal(answer), null, what);
  ok(check(answer).buyersCanPay === false && termsOf(audit(answer)).status === "fail", `${what}: signed, and refused on chain, so the check says so`);
}

// Every ordered pair of version 2 options, against the stock buyers there are:
// one with a signer for everything, and one each for the two options' own
// network and scheme. A buyer takes the first option it knows, so the order
// decides. The answer can be paid when any of them signs.
const singles = Object.entries(CASES).filter(([, x]) => !x.headers && x.body?.x402Version === 2 && x.body.accepts?.length === 1).map(([k, x]) => [k, x.body.accepts[0]]);
let pairs = 0;
const off = [];
for (const [ka, a] of singles) for (const [kb, b] of singles) {
  if (a === b) continue;
  const says = check(v2(a, b)).buyersCanPay;
  let signs = false;
  for (const c of [every, buyerOf(a), buyerOf(b)]) if (c && !signs) signs = (await stockRefusal(v2(a, b), c)) === null;
  pairs++;
  if (says !== signs) off.push(`${ka} + ${kb}: ${signs ? "signed" : "refused by every buyer"}, the check says ${says}`);
}
assert.deepEqual(off.slice(0, 40), [], `${off.length} of ${pairs} pairs`);
ok(pairs > 2000, `${pairs} pairs of options read as the stock buyers do`);

// The version 1 names are the installed client's own.
assert.deepEqual(Object.fromEntries(Object.entries(V1_NETWORKS).sort()), Object.fromEntries([...EVM_V1.map((k) => [k, `eip155:${EVM_NETWORK_CHAIN_ID_MAP[k]}`]), ...SVM_V1.map((k) => [k, V1_TO_V2_NETWORK_MAP[k]])].sort()));
ok(true, "the version 1 network names are the installed client's");

console.log(`test-seller-check-stock-client: ${n} checks, ${signed} signed and ${refused} refused answers agree`);
process.exit(0);
