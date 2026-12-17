// Where paying buyers came from (src/buyer-origin.js, the sales ledger's
// buyer_origin column, /__operator/sales-by-origin.json).
//
//   1. The setting: BUYER_ORIGIN_SOURCES is checked strictly (labels, counts,
//      lengths, reserved words) and a refusal names no label or host; the
//      matcher reads Referer and Origin hosts (the host or a subdomain, never a
//      look-alike) and the User-Agent (substring, case ignored), first source
//      first, else "direct"; unset, nothing is read.
//   2. The view, on a seeded ledger: per origin, sales, payers, new payers and
//      revenue; the referral and marketplace rails count as "marketplace" and
//      the AWS rail as "aws" whatever the stored label; a direct-route row with
//      no label is "unrecorded"; our own traffic and card sales are left out.
//   3. A REAL paid boot (a stub facilitator that verifies and settles; sources
//      with made-up labels and example.test hosts): a paid call with a listed
//      Referer, one with a listed User-Agent and one with neither are booked
//      under their labels, and only the label is kept; an unpaid 402 and a
//      paid call refused on input (400, not settled) book nothing; the route
//      is 404 without the operator token.
//   4. A boot with a malformed setting logs the refusal, never the value, and
//      books the paid sale with no label ("unrecorded").
//   5. A Tempo subscription: the subscribe route hands the engine the
//      request's label (null with no sources loaded) and the server books every
//      period, renewals included, with the label kept on the subscription.
//
//   node scripts/test-buyer-origin.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const dir = mkdtempSync(join(tmpdir(), "buyer-origin-"));
process.env.SALES_LEDGER_DB = join(dir, "sales.db");
const bo = await import("../src/buyer-origin.js");
const ledger = await import("../src/sales-ledger.js");
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");

const SOURCES = [
  { label: "dir-one", hosts: ["example.test"], userAgents: [] },
  { label: "dir-two", hosts: [], userAgents: ["SampleListingBot/"] },
  { label: "dir-three", hosts: ["shop.example.test"], userAgents: ["other-agent"] },
];
const SETTING = JSON.stringify(SOURCES);

// --- 1. the setting and the matcher ------------------------------------------
{
  const parsed = bo.parseBuyerOriginSources(SETTING);
  ok(parsed.length === 3 && parsed[1].userAgents[0] === "samplelistingbot/", `a well-formed setting loads, user agents kept lower-case (${parsed.length})`);
  const refused = (raw) => { try { bo.parseBuyerOriginSources(raw); return null; } catch (e) { return e.message; } };
  const one = (o) => JSON.stringify([{ label: "fine", hosts: ["a.example.test"], ...o }]);
  const bad = {
    "not JSON": "{oops",
    "an object, not an array": JSON.stringify({ label: "x", hosts: ["a.example.test"] }),
    "an empty array": "[]",
    "21 sources": JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ label: `s${i}`, hosts: ["a.example.test"] }))),
    "an upper-case label": one({ label: "Dir" }),
    "a 25-character label": one({ label: "a".repeat(25) }),
    "a label with a dot": one({ label: "a.b" }),
    "the reserved label direct": one({ label: "direct" }),
    "the reserved label unrecorded": one({ label: "unrecorded" }),
    "the reserved label marketplace": one({ label: "marketplace" }),
    "the reserved label aws": one({ label: "aws" }),
    "the reserved label connector": one({ label: "connector" }),
    "a repeated label": JSON.stringify([{ label: "x", hosts: ["a.example.test"] }, { label: "x", hosts: ["b.example.test"] }]),
    "an unknown field": one({ pattern: ".*" }),
    "21 hosts": one({ hosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.test`) }),
    "a 65-character host": one({ hosts: [`${"a".repeat(52)}.example.test`] }),
    "a host with a path": one({ hosts: ["example.test/x"] }),
    "an upper-case host": one({ hosts: ["Example.test"] }),
    "a host with no dot": one({ hosts: ["localhost"] }),
    "a two-character user agent": one({ userAgents: ["ab"] }),
    "a 65-character user agent": one({ userAgents: ["a".repeat(65)] }),
    "a user agent with a control character": one({ userAgents: ["bot\u0001x"] }),
    "a source with nothing to match": JSON.stringify([{ label: "x" }]),
  };
  const missed = Object.entries(bad).filter(([, raw]) => refused(raw) === null).map(([k]) => k);
  ok(missed.length === 0, `every malformed setting is refused (${missed.join(", ") || "all refused"})`);
  // Controls: the same shapes at their limits are accepted.
  const fine = [one({ label: "a".repeat(24) }), one({ hosts: [`${"a".repeat(51)}.example.test`] }), one({ userAgents: ["abc", "a".repeat(64)] }), JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ label: `s${i}`, hosts: ["a.example.test"] })))];
  ok(fine.every((raw) => refused(raw) === null), "controls: a 24-character label, a 64-character host, 3- and 64-character user agents and 20 sources load");
  const msg = refused(JSON.stringify([{ label: "secret-label", hosts: ["private-host.example.test"] }, { label: "secret-label", hosts: ["private-host.example.test"] }]));
  ok(msg && !msg.includes("secret-label") && !msg.includes("private-host"), `a refusal names a source by position only (${msg})`);

  const lines = [];
  const log = { log: (m) => lines.push(m), warn: (m) => lines.push(m) };
  ok(bo.loadBuyerOriginSources({}, log) === 0 && !bo.buyerOriginOn() && bo.buyerOriginOf({ headers: { referer: "https://example.test/" } }) === null && lines.length === 0, "unset: nothing logged, nothing read (null, never direct)");
  ok(bo.loadBuyerOriginSources({ BUYER_ORIGIN_SOURCES: JSON.stringify([{ label: "aws", hosts: ["private-host.example.test"] }]) }, log) === 0 && !bo.buyerOriginOn() && /refused/.test(lines.at(-1)) && !lines.at(-1).includes("private-host"), `refused: one line, no host named, nothing read (${lines.at(-1)})`);
  ok(bo.loadBuyerOriginSources({ BUYER_ORIGIN_SOURCES: SETTING }, log) === 3 && bo.buyerOriginOn() && lines.at(-1) === "[buyer-origin] BUYER_ORIGIN_SOURCES loaded: 3 source(s)", `loaded: one line naming only the count (${lines.at(-1)})`);

  const of = (headers) => bo.buyerOriginOf({ headers });
  ok(of({ referer: "https://example.test/tools" }) === "dir-one", "a listed Referer host is labeled");
  ok(of({ referer: "https://app.example.test/x" }) === "dir-one", "a subdomain of a listed host is labeled");
  ok(of({ origin: "https://example.test" }) === "dir-one", "a listed Origin host is labeled");
  ok(of({ referer: "https://notexample.test/" }) === "direct" && of({ referer: "https://example.test.evil.test/" }) === "direct", "a look-alike host is not (direct)");
  ok(of({ "user-agent": "Mozilla/5.0 samplelistingBOT/2.1" }) === "dir-two", "a listed User-Agent substring is labeled, case ignored");
  ok(of({ "user-agent": "curl/8.0" }) === "direct" && of({}) === "direct", "no match is direct");
  ok(of({ referer: "https://shop.example.test/", "user-agent": "other-agent" }) === "dir-one", "the first source that matches wins (shop.example.test is under example.test)");
  ok(of({ "user-agent": "other-agent/1" }) === "dir-three", "control: the third source matches on its own");
  ok(of({ referer: "not a url", origin: "null" }) === "direct", "an unreadable Referer or Origin is direct");
  ok(of({ referer: `https://example.test/${"a".repeat(100_000)}` }) === "dir-one" && of({ referer: `https://x.test/${"a".repeat(3000)}.example.test` }) === "direct", "a long Referer is cut before it is read: its host still reads, text past the cut is never a host");
  ok(bo.cleanBuyerOrigin("dir-one") === "dir-one" && bo.cleanBuyerOrigin("direct") === "direct" && ["aws", "marketplace", "connector", "unrecorded", "Bad", "x".repeat(25), 5].every((v) => bo.cleanBuyerOrigin(v) === null), "only a label or direct is ever stored");
  bo.loadBuyerOriginSources({}, log);
}

// --- 2. the view on a seeded ledger --------------------------------------------
{
  let n = 0;
  const tx = () => `0x${(++n).toString(16).padStart(64, "0")}`;
  const A = "0x1111111111111111111111111111111111111111", B = "0x2222222222222222222222222222222222222222", C = "0x3333333333333333333333333333333333333333";
  const OURS = [...OUR_EVM_WALLETS][0];
  const sale = (o) => ledger.recordSale({ slug: "base64", rail: "usdc", network: "eip155:8453", wire: "x402", tx: tx(), priceUsd: 0.01, ...o });
  sale({ payer: A, buyerOrigin: "dir-one" });
  sale({ payer: A, buyerOrigin: "dir-one" });
  sale({ payer: B, buyerOrigin: "dir-one" });
  sale({ payer: C, buyerOrigin: "direct" });
  sale({ payer: C }); // no label: unrecorded
  sale({ payer: OURS, buyerOrigin: "dir-one", priceUsd: 5 }); // our own: left out
  sale({ payer: B, buyerOrigin: "dir-one", priceUsd: 1, slug: "old" }); // backdated below: B is not new
  sale({ rail: "referral", payer: A, priceUsd: 0.0075, quoteUsd: 0.01, buyerOrigin: "dir-one" }); // a stored label never overrides the rail
  sale({ rail: "marketplace", payer: B, priceUsd: 0.01 });
  sale({ rail: "aws", network: "aws:base", wire: null, payer: null, tx: "aws-payment-1", priceUsd: 0.05, quoteUsd: 0.05 });
  sale({ rail: "card", network: "stripe", wire: "stripe-checkout", payer: null, tx: "pi_card1", priceUsd: 9 }); // card: its own source count
  ledger.recordSale({ slug: "base64", rail: "credits", network: "stripe", payer: "0123456789ab", tx: null, wire: "credits", priceUsd: 0.02, buyerOrigin: "dir-two", creditsKey: "0123456789ab" });
  // The hosted connector, from the stored path: its loopback and its x402 transport, by wallet or credits.
  const D = "0x4444444444444444444444444444444444444444";
  sale({ payer: D, via: "mcp", buyerOrigin: "dir-one" }); // connector wins over a header label
  sale({ payer: D, via: "x402-mcp" });
  ledger.recordSale({ slug: "base64", rail: "credits", network: "stripe", payer: "abcdefabcdef", tx: null, wire: "credits", priceUsd: 0.02, via: "mcp", creditsKey: "abcdefabcdef" });
  sale({ rail: "referral", payer: D, priceUsd: 0.0075, quoteUsd: 0.01, via: "mcp" }); // marketplace before connector
  sale({ payer: D, via: "agent402-client/1.0.0", buyerOrigin: "dir-one", slug: "pkg" }); // control: a package path is a direct route
  sale({ payer: D, via: "http", buyerOrigin: "direct", slug: "plain" }); // control: plain HTTP
  { const f = new Database(process.env.SALES_LEDGER_DB); f.prepare("UPDATE sales SET ts = ? WHERE slug = 'old'").run(Date.now() - 40 * 86_400_000); f.close(); }

  const v = await ledger.operatorSalesByOriginAsync({ days: 30 });
  const o = (k) => v.origins.find((x) => x.origin === k);
  ok(o("dir-one")?.sales === 4 && o("dir-one").payers === 3 && o("dir-one").newPayers === 2 && o("dir-one").revenueUsd === 0.04, `dir-one: 4 sales (one through a client package), 3 payers, 2 new (B bought before the window), $0.04 (${JSON.stringify(o("dir-one"))})`);
  ok(o("connector")?.sales === 3 && o("connector").payers === 1 && o("connector").salesWithoutPayer === 1 && o("connector").revenueUsd === 0.04, `the connector loopback (wallet and credits) and its x402 transport count as connector, over a stored label; a credits sale names no wallet (${JSON.stringify(o("connector"))})`);
  ok(o("direct")?.sales === 2 && o("unrecorded")?.sales === 1 && o("unrecorded").payers === 1, `a label-less direct-route row is unrecorded, a direct one direct (${JSON.stringify([o("direct"), o("unrecorded")])})`);
  ok(o("marketplace")?.sales === 3 && o("marketplace").revenueUsd === 0.03 && o("marketplace").payers === 3, `referral and marketplace rails count as marketplace at the buyer's price, before a stored label or the connector path (${JSON.stringify(o("marketplace"))})`);
  ok(o("aws")?.sales === 1 && o("aws").revenueUsd === 0.05 && o("aws").salesWithoutPayer === 1, `the AWS rail counts as aws (${JSON.stringify(o("aws"))})`);
  ok(o("dir-two")?.sales === 1 && o("dir-two").revenueUsd === 0.02, "a credits sale keeps its label");
  ok(v.sales === 15 && !v.origins.some((x) => x.revenueUsd >= 5) && v.origins.reduce((n, x) => n + x.revenueUsd, 0) < 5 && !/card/.test(JSON.stringify(v.origins.map((x) => x.origin))), `our own sale and the card sale are left out (${v.sales} sales)`);
  ok(!JSON.stringify(v).includes(A) && !JSON.stringify(v).includes("0x2222") && !JSON.stringify(v).includes("aws-payment-1"), "no address and no payment id in the answer");
  const all = await ledger.operatorSalesByOriginAsync({ days: "all" });
  ok(all.origins.find((x) => x.origin === "dir-one")?.sales === 5 && all.origins.find((x) => x.origin === "dir-one").newPayers === 3, "days=all reads the older sale and every payer is new");
  let bad = 0;
  for (const d of [0, 366, "x"]) { try { await ledger.operatorSalesByOriginAsync({ days: d }); } catch (e) { if (e.statusCode === 400) bad++; } }
  ok(bad === 3, "days is 1 to 365 or all");
}

// --- 5. a Tempo subscription's periods ----------------------------------------
// A renewal has no request: the subscribe route hands the engine the label of
// the request that started the subscription, the engine keeps it on the record
// and books every period with it (scripts/test-mpp-subscriptions.js, "Buyer
// origin"), and the server's onCharge passes it to the ledger. With no sources
// loaded the route hands null, so the periods stay unrecorded, never direct.
{
  const { mppSubscribeHandler } = await import("../src/mpp-subscribe-route.js");
  const { serverSource } = await import("./lib/server-source.js");
  const seen = [];
  const engine = { activateFromCredential: async (_auth, opts) => { seen.push(opts?.buyerOrigin ?? null); return { subId: "mpp_x", status: "active" }; } };
  const handler = mppSubscribeHandler({ engine, rateLimited: () => false, isCanary: () => false, salesOn: () => true, warn: () => {} });
  const run = (headers) => new Promise((resolve) => {
    const res = { set() { return res; }, status() { return res; }, json(b) { resolve(b); return res; } };
    handler({ headers: { authorization: "Payment abc", ...headers }, body: {} }, res);
  });
  const quiet = { log() {}, warn() {} };
  bo.loadBuyerOriginSources({ BUYER_ORIGIN_SOURCES: SETTING }, quiet);
  await run({ referer: "https://example.test/x" });
  await run({ "user-agent": "curl/8.0" });
  bo.loadBuyerOriginSources({}, quiet);
  await run({ referer: "https://example.test/x" });
  ok(seen[0] === "dir-one" && seen[1] === "direct", `subscribe: the route hands the engine the request's label, direct when none matches (${seen.slice(0, 2).join(",")})`);
  ok(seen[2] === null, "subscribe (control): with no sources loaded the engine is handed null, never direct");
  const src = serverSource();
  const at = src.indexOf("onCharge: ({ product, priceUsd, payer, tx, buyerOrigin");
  const line = at < 0 ? "" : src.slice(at, src.indexOf("\n", at));
  ok(/wire: "mpp-tempo-subscription", buyerOrigin \}\)/.test(line), "the server books each subscription period with the label the engine passes");
}

// --- 3 and 4. paid boots ------------------------------------------------------------
const BASE = "eip155:8453";
let settles = 0;
const facilitator = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const reply = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    let b = {}; try { b = JSON.parse(body || "{}"); } catch { b = {}; }
    const payer = b?.paymentPayload?.payload?.authorization?.from || "0x" + "ab".repeat(20);
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE }], extensions: [], signers: {} });
    if (req.url === "/verify") return reply({ isValid: true, payer });
    if (req.url === "/settle") { settles++; return reply({ success: true, transaction: `0x${String(settles).padStart(64, "f")}`, network: BASE, payer }); }
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;
const TOKEN = "buyer-origin-test-token-0123456789abcdef";
const env = (setting) => ({
  FREE_MODE: "", NODE_ENV: "test", NETWORK: "base", PAYMENT_NETWORKS: "base", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD",
  FACILITATOR_URL: FAC, PAYMENT_SETTLE_FALLBACK: "", CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
  MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "", FIRST_CALL_ALLOWANCE: "", TRIAL_MODE: "", FACILITATOR_GAS_CHECK: "off",
  X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true",
  AGENT402_OPERATOR_TOKEN: TOKEN, BUYER_ORIGIN_SOURCES: setting,
});
const { x402Client } = await import("@x402/core/client");
const { ExactEvmScheme } = await import("@x402/evm/exact/client");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const account = privateKeyToAccount(generatePrivateKey());
const client = new x402Client((_v, accepts) => accepts.find((a) => a.scheme === "exact" && a.network === BASE) || accepts[0]);
client.register(BASE, new ExactEvmScheme({ ...account, readContract: async () => 10n ** 30n }));
const paid = wrapFetchWithPayment(fetch, client);
const call = (url, headers = {}, body = { text: "hello" }) => paid(`${url}/api/base64`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
/** Every row of a boot's own ledger file. */
function ledgerRows(file) {
  const db = new Database(file, { readonly: true });
  try { return db.prepare("SELECT * FROM sales ORDER BY id").all(); } finally { db.close(); }
}
const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 100)); } };

let srv = null;
try {
  const FILE1 = join(dir, "on.db");
  srv = await bootServer({ stores: "buyer-origin-on", env: { ...env(SETTING), SALES_LEDGER_DB: FILE1 } });
  const U = srv.url;
  ok(/\[buyer-origin\] BUYER_ORIGIN_SOURCES loaded: 3 source\(s\)/.test(srv.log()) && !srv.log().includes("example.test"), "the boot logs the count only");
  const view = async (h = { "X-Operator-Token": TOKEN }) => fetch(`${U}/__operator/sales-by-origin.json?days=1`, { headers: h });

  const unpaid = await fetch(`${U}/api/base64`, { method: "POST", headers: { "Content-Type": "application/json", Referer: "https://example.test/" }, body: JSON.stringify({ text: "hello" }) });
  ok(unpaid.status === 402, `an unpaid call is a 402 (${unpaid.status})`);
  const refusedInput = await call(U, { Referer: "https://example.test/" }, { mode: "encode" });
  ok(refusedInput.status === 400 && settles === 0, `a paid call refused on input is a 400 and is not settled (${refusedInput.status}, ${settles} settles)`);
  await new Promise((r) => setTimeout(r, 300));
  const none = await (await view()).json();
  ok(none.sales === 0 && (none.origins || []).length === 0, `nothing is booked for the 402 or the 400 (${none.sales})`);

  const r1 = await call(U, { Referer: "https://app.example.test/listing" });
  const r2 = await call(U, { "User-Agent": "Mozilla/5.0 SampleListingBot/1.0" });
  const r3 = await call(U, { "User-Agent": "curl/8.0" });
  ok(r1.status === 200 && r2.status === 200 && r3.status === 200 && settles === 3, `three paid calls served and settled (${r1.status}, ${r2.status}, ${r3.status}; ${settles})`);
  const v = await waitFor(async () => { const j = await (await view()).json(); return j.sales === 3 ? j : null; });
  const o = (k) => v?.origins?.find((x) => x.origin === k);
  ok(o("dir-one")?.sales === 1 && o("dir-two")?.sales === 1 && o("direct")?.sales === 1 && !o("unrecorded"), `the Referer sale is dir-one, the User-Agent sale dir-two, the third direct (${JSON.stringify(v?.origins)})`);
  ok(o("dir-one")?.payers === 1 && o("dir-one").newPayers === 1 && o("dir-one").revenueUsd === 0.001, "per origin: one payer, new, at the list price");
  const rows = ledgerRows(FILE1);
  const flat = JSON.stringify(rows);
  ok(rows.length === 3 && rows.map((r) => r.buyer_origin).join() === "dir-one,dir-two,direct", `the ledger keeps the label on each row (${rows.map((r) => r.buyer_origin)})`);
  ok(!/example\.test|SampleListingBot|curl\/8|Mozilla/i.test(flat), "no Referer, Origin or User-Agent text is kept in any column");
  const anon = await view({}), wrong = await view({ "X-Operator-Token": "nope" }), good = await view();
  ok(anon.status === 404 && wrong.status === 404 && good.status === 200 && good.headers.get("cache-control")?.includes("no-store"), `the route is refused without the token, private with it (${anon.status}, ${wrong.status}, ${good.status})`);
  ok((await fetch(`${U}/__operator/sales-by-origin.json?days=400`, { headers: { "X-Operator-Token": TOKEN } })).status === 400, "a bad ?days= is a 400");
  await srv.stop(); srv = null;

  // A malformed setting: refused at boot, the sale kept with no label.
  const FILE2 = join(dir, "bad.db");
  srv = await bootServer({ stores: "buyer-origin-bad", env: { ...env(JSON.stringify([{ label: "marketplace", hosts: ["private-host.example.test"] }])), SALES_LEDGER_DB: FILE2 } });
  ok(/\[buyer-origin\] BUYER_ORIGIN_SOURCES refused \(source 1: label is a reserved word\)/.test(srv.log()) && !srv.log().includes("private-host"), "a malformed setting is refused at boot with the reason, never the value");
  const r4 = await call(srv.url, { Referer: "https://private-host.example.test/" });
  ok(r4.status === 200, `the paid call is still served (${r4.status})`);
  const v2 = await waitFor(async () => { const j = await (await fetch(`${srv.url}/__operator/sales-by-origin.json?days=1`, { headers: { "X-Operator-Token": TOKEN } })).json(); return j.sales === 1 ? j : null; });
  ok(v2?.origins?.length === 1 && v2.origins[0].origin === "unrecorded", `it is booked with no label, counted unrecorded (${JSON.stringify(v2?.origins)})`);
  const rows2 = ledgerRows(FILE2);
  ok(rows2.length === 1 && rows2[0].buyer_origin === null, "control: the row exists and its label is NULL");
} catch (err) {
  fail++;
  console.error(`FAIL - threw: ${err?.stack || err}`);
  if (srv) for (const l of srv.log().split("\n").slice(-30)) console.error("  server:", l);
} finally {
  if (srv) await srv.stop().catch(() => {});
  facilitator.close();
  rmSync(dir, { recursive: true, force: true });
  console.log(`\ntest-buyer-origin: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
