// A sponsored first call paid by a credits key, on a booted PAID server
// (src/sponsored-listing.js, src/charge-waiver.js, the credits gate in
// src/credits.js): the key's first call to a sponsored tool answers 200 with
// `sponsoredOffer.charged: false`, takes nothing from the balance, holds
// nothing, and draws the campaign's budget once; the same key's second call to
// the tool is debited at list (the control that proves the debit path runs).
//
// The waiver is decided by one rule (chargeWaived) that both the credits
// gate's end and the sponsored close read, so the outcome does not depend on
// which of the two hears the response end first. SPONSORED_TEST_CLOSE_FIRST=1
// (read by scripts/lib/sponsored-close-first-preload.js) makes the sponsored
// close run BEFORE the credits gate decides; the same assertions must hold.
//
//   node scripts/test-sponsored-credits-serve.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { ownStoreEnv } from "./lib/own-stores.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = "sponsored-credits-operator-token-0123456789";
const TMP = mkdtempSync(join(tmpdir(), "sponsored-credits-"));
const STORES = ownStoreEnv("sponsored-credits");
const CREDITS_DIR = STORES.CREDITS_DIR;
looseCreditsChecks();

// ---- a key minted into the store the server will read ---------------------
process.env.CREDITS_SALES = "on";
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
const sessions = {}, charges = {};
const stripe = {
  checkout: { sessions: { create: async () => ({ id: "cs_x", url: "https://checkout.stripe.com/c/cs_x" }), retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
  refunds: { create: async () => ({ id: "re_1", status: "succeeded" }), retrieve: async () => ({}), list: async () => ({ data: [] }) },
};
const minter = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: CREDITS_DIR, log: () => {} });
// One key per boot: the sales ledger both boots share would read a used key as a returning buyer.
const mint = async (n) => {
  sessions[`cs_${n}`] = { id: `cs_${n}`, mode: "payment", payment_status: "paid", payment_intent: `pi_${n}`, customer_details: { email: `buyer${n}@example.com` }, metadata: { credits_pack: "credits-20" } };
  charges[`pi_${n}`] = { amount: CREDIT_PACKS["credits-20"].cents, amount_refunded: 0 };
  return minter.claim(`cs_${n}`);
};
const KEYS = [await mint(1), await mint(2)];
const record = (keyId) => {
  for (const f of readdirSync(CREDITS_DIR)) {
    if (!/^k_.*\.json$/.test(f)) continue;
    const r = JSON.parse(readFileSync(join(CREDITS_DIR, f), "utf8"));
    if (r.keyId === keyId) return r;
  }
  return null;
};
ok(KEYS.every((k) => typeof k.key === "string" && k.key.startsWith("a402_") && Number(record(k.keyId)?.balanceMicro) > 0), "two credits keys with a balance are minted into the server's store");

// ---- a stub facilitator: the paid boot's x402 rail, never called here ------
const facilitator = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; });
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/supported") return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }));
    if (req.url === "/rpc") return res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }));
    res.end(JSON.stringify({ isValid: false, success: false }));
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;

const ENV = {
  ...STORES, FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
  FACILITATOR_URL: FAC, AGENT402_BASE_RPC: `${FAC}/rpc`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", POSTHOG_API_KEY: "",
  STRIPE_SECRET_KEY: "sk_test_x", CREDITS_SALES: "on", CREDITS_BALANCE_MAX_USD: "50", CREDITS_DAILY_MAX_USD: "1000",
  SPONSORED_LISTINGS: "on", SPONSORED_LISTINGS_FILE: join(TMP, "sponsored.json"), AGENT402_OPERATOR_TOKEN: TOKEN,
  TRUST_PROXY_HOPS: "", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", X402_SYNC_ON_START: "false",
  LEADERBOARD_FIRST_REFRESH_DELAY_MS: "600000", OPENROUTER_API_KEY: "", OPENAI_API_KEY: "",
};
const op = { "x-operator-token": TOKEN, "content-type": "application/json" };
const campaign = (slug) => ({
  slug, sponsor: { name: "Example Data Co", domain: "example-data.test" }, advertiser: { legalName: "Example Data Co, Inc.", country: "US", legalNameVerifiedAt: "2026-12-09", legalNameSource: "business-registry" },
  screening: { sdnSearchedAt: "2026-12-09", sdnResult: "no-match", stripeScreened: true }, funding: { method: "card", reference: "pi_3AbCdEfGh1234567" }, budgetUsd: 25,
});

async function run(label, minted, extraArgs, extraEnv) {
  const KEY = minted.key;
  // A fresh balance and campaign store per boot: the run's key is new to the tool.
  const TXT = join(TMP, `txt-${label.replace(/\W+/g, "-")}.json`);
  writeFileSync(TXT, "{}");
  const srv = await bootServer({ stores: false, args: ["--import", "./scripts/lib/sponsored-dns-preload.js", ...extraArgs], env: { ...ENV, ...extraEnv, SPONSORED_TEST_TXT_FILE: TXT, SPONSORED_LISTINGS_FILE: join(TMP, `sponsored-${label}.json`) } });
  try {
    // hash: a fixed-price, pure-CPU tool a campaign may sponsor (sponsorableRefusal).
    const r0 = await fetch(`${srv.url}/__operator/sponsored/create`, { method: "POST", headers: op, body: JSON.stringify(campaign("hash")) });
    const made = r0.status === 200 ? await r0.json() : null;
    ok(Boolean(made?.id) && made.status === "pending" && /^agent402-site-verification=/.test(made.verification?.record || ""), `${label}: a campaign is made for hash, pending its domain check (${r0.status} ${made?.status})`);
    if (!made) return;
    const verify = () => fetch(`${srv.url}/__operator/sponsored/verify`, { method: "POST", headers: op, body: JSON.stringify({ id: made.id }) });
    const v0 = await verify();
    ok(v0.status === 409, `${label}: before the domain publishes the record the verify refuses (${v0.status})`);
    writeFileSync(TXT, JSON.stringify({ [made.verification.host]: ["v=spf1 -all", made.verification.record] }));
    const v1 = await verify();
    const vb = v1.status === 200 ? await v1.json() : null;
    ok(vb?.status === "active" && typeof vb.domainVerifiedAt === "string", `${label}: once it does, the campaign starts (${v1.status} ${vb?.status})`);
    const call = () => fetch(`${srv.url}/api/hash`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ text: "hello world", algo: "sha256" }) });
    const before = record(minted.keyId);
    const r1 = await call();
    const b1 = await r1.json().catch(() => null);
    await sleep(400);
    const after1 = record(minted.keyId);
    ok(r1.status === 200 && b1?.sponsoredOffer?.charged === false && b1.sponsoredOffer.rail === "credits", `${label}: the first credits call answers 200 with sponsoredOffer.charged false (${r1.status}, ${JSON.stringify(b1?.sponsoredOffer || null)?.slice(0, 80)})`);
    ok(r1.headers.get("x-agent402-offer") === "sponsored-first-call", `${label}: the answer carries the offer header`);
    ok(after1.balanceMicro === before.balanceMicro && Number(after1.heldMicro || 0) === 0 && Number(after1.spentMicro || 0) === Number(before.spentMicro || 0), `${label}: nothing is taken from the balance and nothing stays held (balance ${before.balanceMicro} -> ${after1.balanceMicro}, held ${after1.heldMicro})`);
    const rep = await (await fetch(`${srv.url}/__operator/sponsored.json`, { headers: op })).json();
    const c = rep.campaigns.find((x) => x.id === made.id);
    ok(c && c.redemptions === 1 && c.chargedUsd > 0 && c.heldUsd === 0, `${label}: the campaign's budget is drawn once (redemptions ${c?.redemptions}, charged ${c?.chargedUsd}, held ${c?.heldUsd})`);
    // Control: the same key's second call is not sponsored and is debited.
    const r2 = await call();
    const b2 = await r2.json().catch(() => null);
    await sleep(400);
    const after2 = record(minted.keyId);
    ok(r2.status === 200 && !b2?.sponsoredOffer && after2.balanceMicro < after1.balanceMicro, `${label}: CONTROL the second call is not sponsored and is debited (balance ${after1.balanceMicro} -> ${after2.balanceMicro})`);
    // A budget paid from this key's credits is taken at create and given back at the end.
    const r3 = await fetch(`${srv.url}/__operator/sponsored/create`, { method: "POST", headers: op, body: JSON.stringify({ ...campaign("uuid"), funding: { method: "credits", reference: minted.keyId }, budgetUsd: 5 }) });
    const made3 = r3.status === 200 ? await r3.json() : null;
    const after3 = record(minted.keyId);
    ok(made3?.creditsTakenUsd === 5 && after3.balanceMicro === after2.balanceMicro - 5_000_000 && after3.campaignFunds?.[made3.id]?.m === 5_000_000, `${label}: a credits budget is taken off the key at create (${r3.status}, balance ${after2.balanceMicro} -> ${after3.balanceMicro})`);
    const tooBig = await fetch(`${srv.url}/__operator/sponsored/create`, { method: "POST", headers: op, body: JSON.stringify({ ...campaign("uuid"), funding: { method: "credits", reference: minted.keyId }, budgetUsd: 500 }) });
    ok(tooBig.status === 409 && record(minted.keyId).balanceMicro === after3.balanceMicro, `${label}: a budget over the key's balance is refused and takes nothing (${tooBig.status})`);
    const e3 = await (await fetch(`${srv.url}/__operator/sponsored/end`, { method: "POST", headers: op, body: JSON.stringify({ id: made3?.id }) })).json();
    const after4 = record(minted.keyId);
    ok(e3?.budgetClose?.state === "returned" && e3.budgetClose.usd === 5 && after4.balanceMicro === after2.balanceMicro, `${label}: at its end the unspent budget is back on the key (${JSON.stringify(e3?.budgetClose)}, balance ${after4.balanceMicro})`);
    // The card campaign's unspent budget is owed in the refund ledger.
    const e1 = await (await fetch(`${srv.url}/__operator/sponsored/end`, { method: "POST", headers: op, body: JSON.stringify({ id: made.id }) })).json();
    ok(e1?.budgetClose?.state === "owed" && e1.budgetClose.evidence === `sponsored:${made.id}` && e1.budgetClose.usd > 0 && e1.budgetClose.usd < 25, `${label}: the card campaign's unspent budget is booked owed for its card (${JSON.stringify(e1?.budgetClose)})`);
    const owedRows = await (await fetch(`${srv.url}/__operator/refunds.json?status=owed`, { headers: op })).json().catch(() => null);
    const owedRow = (owedRows?.rows || owedRows?.refunds || []).find((x) => x.evidence === `sponsored:${made.id}`);
    ok(owedRow?.network === "card" && Math.abs(owedRow.priceUsd - e1.budgetClose.usd) < 1e-9, `${label}: the refund ledger holds the owed row the alarm reads (${JSON.stringify(owedRow || owedRows)?.slice(0, 160)})`);
  } catch (e) {
    fail++; console.log(`FAIL - ${label}: ${e?.stack || e}`); console.log(srv.log().split("\n").slice(-30).join("\n"));
  } finally { await srv.stop(); }
}

try {
  await run("credits gate decides first", KEYS[0], [], {});
  await run("sponsored close runs first", KEYS[1], ["--import", "./scripts/lib/sponsored-close-first-preload.js"], { SPONSORED_TEST_CLOSE_FIRST: "1" });
} finally {
  facilitator.close();
  rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
