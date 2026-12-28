#!/usr/bin/env node
// MPP session payments through the real server (src/server.js in paid mode),
// paid by a stock mppx session client over the fake Tempo chain served on a
// local port (scripts/lib/fake-tempo-escrow.js). The gate's own rules are in
// scripts/test-mpp-sessions.js; this suite holds what only the whole server
// shows: the 402 with and without the switch, one sale per call at list price
// under the session wire, the signed receipt, no sale and no debt for a call
// that was not served, the status word, the statement and the rails entry.
import "./lib/offline-stores.js";
import { waitUntil } from "./lib/wait-until.js";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Challenge, Credential } from "mppx";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { createFakeTempo } from "./lib/fake-tempo-escrow.js";
import { makeBuyer } from "./lib/mpp-session-rig.js";
import { verifyReceipt, RECEIPT_HEADER, RECEIPT_KEYS_PATH, SIGNED_RAILS } from "../src/receipt-signing.js";
import { settlementKindOf } from "../src/gateway-wire.js";
import { MPP_WIRES } from "../src/revenue-sources.js";
import { MPP_SESSION_WIRE } from "../src/mpp-sessions.js";
import { serverSource } from "./lib/server-source.js";
import { MPP_SESSION_POLLING_SLUGS } from "../src/mpp-session-slugs.js";
import { REPEAT_USE_SLUGS } from "../src/repeat-use-tools.js";
import { isUnreadShareSlug } from "../src/tools/crawl-large-price.js";

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failures.push(name); console.log(`FAIL ${name}\n     ${String(e?.stack || e).split("\n").slice(0, 6).join("\n     ")}`); }
}
const { privateKey } = generateKeyPairSync("ed25519");
const RECEIPT_ENV = { RECEIPT_SIGNING_KEY: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"), RECEIPT_SIGNING_KEY_ID: "r1-test" };
const operatorKey = generatePrivateKey();
const operator = privateKeyToAccount(operatorKey);
const TREASURY = "0x000000000000000000000000000000000000dEaD"; // the rig server's payTo
const HASH = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "session" }) };
const offersOf = (res) => { try { return Challenge.deserializeList(res.headers.get("www-authenticate") || ""); } catch { return []; } };
const salesOf = async (rig) => {
  const doc = await rig.operator("/__operator/sales.json");
  return Array.isArray(doc?.recentExternal) ? doc.recentExternal : [];
};

const chain = createFakeTempo();
const rpc = await chain.listen();
let off = null, on = null, narrow = null;
try {
  off = await bootPaidWires({ label: "mpp-sessions-off", env: { ...RECEIPT_ENV, TEMPO_CURRENCY: "usdc" } });
  on = await bootPaidWires({ label: "mpp-sessions-on", env: { ...RECEIPT_ENV, TEMPO_CURRENCY: "usdc", TEMPO_RPC_URL: rpc.url, TEMPO_SESSION_OPERATOR_KEY: operatorKey, MPP_SESSION_STORE: "memory", MPP_SESSION_SLUGS: "", MPP_SESSION_SETTLE_MIN_USD: "0.000001", MPP_SESSION_SWEEP_SECONDS: "15" } });
  // The allowlist set (to a name no route has), so only the named polling list widens it.
  narrow = await bootPaidWires({ label: "mpp-sessions-narrow", env: { TEMPO_CURRENCY: "usdc", TEMPO_RPC_URL: rpc.url, TEMPO_SESSION_OPERATOR_KEY: generatePrivateKey(), MPP_SESSION_STORE: "memory", MPP_SESSION_SLUGS: "hash-not-a-slug" } });

  await test("switch off: no session offer, no rails entry, no status word, no statement", async () => {
    const r = await fetch(`${off.url}/api/hash`, HASH);
    assert.equal(r.status, 402);
    assert.equal(offersOf(r).some((c) => c.intent === "session"), false);
    assert.ok(offersOf(r).some((c) => c.method === "tempo" && c.intent === "charge"), "the one-shot Tempo offer is there as before");
    assert.equal("mppSessions" in (await (await fetch(`${off.url}/api/rails`)).json()), false);
    assert.equal("mppSessions" in (await off.gatewayStatus()), false);
    assert.equal((await fetch(`${off.url}/api/mpp/session/0x${"1".repeat(64)}`)).status, 404);
    assert.equal(/MPP session payments enabled|\[mpp-session\]/.test(off.log()), false);
    assert.equal((await (await fetch(`${off.url}/llms.txt`)).text()).includes("MPP sessions"), false);
    assert.equal("mppSessions" in ((await (await fetch(`${off.url}/api/pricing`)).json()).payment || {}), false);
  });

  await test("switch on: the 402 gains the session offer, last, and nothing else in it changes", async () => {
    const a = await fetch(`${off.url}/api/hash`, HASH);
    const b = await fetch(`${on.url}/api/hash`, HASH);
    assert.equal(b.status, 402);
    const offA = offersOf(a), offB = offersOf(b);
    assert.deepEqual(offB.slice(0, offA.length).map((c) => `${c.method}/${c.intent}`), offA.map((c) => `${c.method}/${c.intent}`));
    assert.deepEqual(offB.slice(offA.length).map((c) => `${c.method}/${c.intent}`), ["tempo/session"]);
    const x402 = (r) => JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString("utf8"));
    const strip = (o) => JSON.parse(JSON.stringify(o).split(off.url).join("H").split(on.url).join("H"));
    const pa = strip(x402(a)), pb = strip(x402(b));
    for (const acc of [...pa.accepts, ...pb.accepts]) { if (acc.extra) { delete acc.extra.feePayer; } }
    assert.deepEqual(pb.accepts.map((x) => [x.scheme, x.network, x.amount, x.asset]), pa.accepts.map((x) => [x.scheme, x.network, x.amount, x.asset]), "the x402 offers are the same");
    assert.deepEqual(Object.keys(pb.extensions || {}).sort(), Object.keys(pa.extensions || {}).sort());
    const s = offB.find((c) => c.intent === "session");
    assert.equal(s.request.methodDetails.operator.toLowerCase(), operator.address.toLowerCase());
    const rails = await (await fetch(`${on.url}/api/rails`)).json();
    assert.equal(rails.mppSessions.intent, "session");
    assert.deepEqual(rails.mppSessions.currencies, ["USDC.e"]);
    assert.deepEqual((await on.gatewayStatus()).mppSessions, { status: "ok" });
    assert.equal(/MPP session payments enabled/.test(on.log()), true);
    const llms = await (await fetch(`${on.url}/llms.txt`)).text();
    assert.ok(llms.includes("**MPP sessions, one deposit for many calls") && llms.includes("/api/mpp/session/{channelId}"));
    assert.equal(((await (await fetch(`${on.url}/api/pricing`)).json()).payment || {}).mppSessions?.intent, "session");
    assert.equal(on.log().includes(operatorKey.slice(2, 40)), false, "the operator key is never logged");
  });

  // The buyer's guide, with the sitemap, the guides index and /llms-full.txt,
  // only while the switch is on.
  await test("the guide: absent with the switch off; served, listed and linked with it on", async () => {
    assert.equal((await fetch(`${off.url}/guides/mpp-sessions`)).status, 404);
    assert.equal((await (await fetch(`${off.url}/guides`)).text()).includes("/guides/mpp-sessions"), false);
    assert.equal((await (await fetch(`${off.url}/sitemap-guides.xml`)).text()).includes("/guides/mpp-sessions"), false);
    assert.equal((await (await fetch(`${off.url}/llms-full.txt`)).text()).includes("/guides/mpp-sessions"), false);
    const g = await fetch(`${on.url}/guides/mpp-sessions`);
    assert.equal(g.status, 200);
    const html = await g.text();
    assert.ok(html.includes("MPP sessions: one deposit, many calls"));
    for (const words of ["Open, pay, top up, close", "When a call is counted", "/api/mpp/session/{channelId}"]) assert.ok(html.includes(words), words);
    assert.match(html, /cover the x402\s+accepts of a 402 only/, "signed offers cover the x402 accepts only");
    assert.ok((await (await fetch(`${on.url}/guides`)).text()).includes("/guides/mpp-sessions"));
    assert.ok((await (await fetch(`${on.url}/sitemap-guides.xml`)).text()).includes("/guides/mpp-sessions"));
    assert.ok((await (await fetch(`${on.url}/llms-full.txt`)).text()).includes("/guides/mpp-sessions"));
  });

  // The per-route /openapi.json offers and the tool page, only while the
  // switch is on, on exactly the routes whose 402 carries the offer.
  const sessionOffersIn = (op) => (op?.["x-payment-info"]?.offers || []).filter((o) => o.intent === "session");
  await test("/openapi-full.json and the tool pages: no session offer with the switch off; with it on, exactly where the 402 carries one", async () => {
    assert.equal(JSON.stringify(await (await fetch(`${off.url}/openapi-full.json`)).json()).includes('"intent":"session"'), false);
    assert.equal((await (await fetch(`${off.url}/tools/hash`)).text()).includes("MPP session:"), false);
    const doc = await (await fetch(`${on.url}/openapi-full.json`)).json();
    const hash = doc.paths["/api/hash"].post;
    const offers = sessionOffersIn(hash);
    assert.equal(offers.length, 1);
    assert.equal(offers[0].method, "tempo");
    assert.equal(offers[0].chainId, 4217);
    const live = offersOf(await fetch(`${on.url}/api/hash`, HASH)).find((c) => c.intent === "session");
    assert.equal(offers[0].amount, live.request.amount, "the document's amount is the 402's");
    assert.equal(offers[0].currency.toLowerCase(), live.request.currency.toLowerCase());
    assert.ok(hash["x-payment-info"].protocols.some((p) => p.mpp?.intent === "session"));
    // Every operation the document marks is one whose 402 carries the offer,
    // and the ones it does not mark carry none (a sample of each).
    const marked = [], unmarked = [];
    for (const [path, ops] of Object.entries(doc.paths)) for (const [m, op] of Object.entries(ops)) {
      if (!op?.["x-payment-info"]) continue;
      (sessionOffersIn(op).length ? marked : unmarked).push({ m: m.toUpperCase(), path, op });
    }
    assert.ok(marked.length > 0 && unmarked.length > 0);
    const offAt = async ({ m, path }) => {
      const r = await fetch(`${on.url}${path.replace(/\{[^}]+\}/g, "x")}`, { method: m, ...(m === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}) });
      return r.status === 402 ? offersOf(r).some((c) => c.intent === "session") : null;
    };
    const seen = [0, 0];
    for (const row of marked.slice(0, 6)) { const v = await offAt(row); if (v !== null) { seen[0]++; assert.equal(v, true, `${row.m} ${row.path} is marked and its 402 offers a session`); } }
    for (const row of unmarked.filter((r) => /memory|attest|route-execute|v1\//.test(r.path)).slice(0, 6)) { const v = await offAt(row); if (v !== null) { seen[1]++; assert.equal(v, false, `${row.m} ${row.path} is unmarked and its 402 offers none`); } }
    assert.ok(seen[0] > 0 && seen[1] > 0, `both kinds were read live (${seen})`);
    assert.ok((await (await fetch(`${on.url}/tools/hash`)).text()).includes("MPP session:"));
    assert.equal((await (await fetch(`${on.url}/tools/memory-set`)).text()).includes("MPP session:"), false);
  });

  const buyer = makeBuyer(chain);
  let channelId = null;
  await test("a session call is served, booked once at list price under the session wire, and carries a signed receipt", async () => {
    const before = (await salesOf(on)).length;
    const p = await buyer.pay(`${on.url}/api/hash`, HASH);
    const body = await p.res.text();
    assert.equal(p.res.status, 200, body.slice(0, 300));
    assert.ok(JSON.parse(body));
    channelId = p.payload.channelId.toLowerCase();
    assert.ok(p.res.headers.get("payment-receipt"));
    assert.equal(p.res.headers.get("payment-response"), null, "no x402 settlement ran");
    const keys = (await (await fetch(`${on.url}${RECEIPT_KEYS_PATH}`)).json()).keys;
    const v = verifyReceipt(p.res.headers.get(RECEIPT_HEADER), { keys, responseBody: body });
    assert.equal(v.valid, true, `receipt: ${v.reason}`);
    assert.equal(v.record.rail, "mpp-session");
    assert.equal(v.record.network, "eip155:4217");
    assert.match(v.record.payTo || "", /^0x[0-9a-f]{40}$/, "the receipt names the address paid");
    assert.equal(v.record.payer, buyer.account.address.toLowerCase());
    assert.ok(v.record.settlement.startsWith(`${channelId}:`));
    const second = await buyer.pay(`${on.url}/api/hash`, HASH);
    assert.equal(second.res.status, 200);
    const v2 = verifyReceipt(second.res.headers.get(RECEIPT_HEADER), { keys });
    assert.notEqual(v2.record.settlement, v.record.settlement, "each call has its own settlement reference");
    await new Promise((r) => setTimeout(r, 400));
    const sales = await salesOf(on);
    assert.equal(sales.length - before, 2, "two calls, two sales");
    const price = Number(p.challenge.request.amount) / 1e6;
    for (const s of sales) {
      assert.equal(s.slug, "hash");
      assert.equal(s.priceUsd, price);
      assert.equal(s.network, "tempo");
      assert.equal(s.payer, buyer.account.address.toLowerCase());
      assert.equal(s.tx, null, "a session call names no transaction of its own");
    }
    // The wire those rows carry, and how it reads on the books.
    const src = serverSource();
    assert.match(src, /const wireFor = \(\) => \(mppSessionCallOf\(req\) \? MPP_SESSION_WIRE : /);
    assert.equal(MPP_SESSION_WIRE, "mpp-session");
    assert.equal(settlementKindOf("mpp-session"), "offchain");
    assert.ok(MPP_WIRES.includes("mpp-session") && SIGNED_RAILS.includes("mpp-session"));
  });

  await test("a call the route refuses on input is not charged, not booked and owes nothing", async () => {
    const before = await (await fetch(`${on.url}/api/mpp/session/${channelId}`)).json();
    const bad = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) };
    const { credential } = await buyer.credentialFor(`${on.url}/api/hash`, HASH);
    const r = await buyer.send(`${on.url}/api/hash`, credential, bad);
    assert.ok(r.status >= 400 && r.status < 500, `refused (${r.status})`);
    await new Promise((r2) => setTimeout(r2, 300));
    const after = await (await fetch(`${on.url}/api/mpp/session/${channelId}`)).json();
    assert.equal(after.spent, before.spent);
    assert.equal((await salesOf(on)).length, 2);
    assert.equal(/booked as owed/.test(on.log()), false);
    // The credential it did not spend still pays.
    assert.equal((await buyer.send(`${on.url}/api/hash`, credential, HASH)).status, 200);
  });

  await test("a buyer gone before the call started: the hold goes back to the channel, nothing is booked and nothing is owed", async () => {
    const before = await (await fetch(`${on.url}/api/mpp/session/${channelId}`)).json();
    const salesBefore = (await salesOf(on)).length;
    const { credential } = await buyer.credentialFor(`${on.url}/api/hash`, HASH);
    // The gate's read of the channel's state on chain is cached a few seconds;
    // past that it reads again, and a slow chain keeps the call in the gate
    // long enough for the buyer to leave before any byte is written.
    await new Promise((r) => setTimeout(r, 5300));
    chain.setDelay(350);
    const ac = new AbortController();
    const gone = buyer.send(`${on.url}/api/hash`, credential, { ...HASH, signal: ac.signal }).then(() => "answered", () => "aborted");
    await new Promise((r) => setTimeout(r, 120));
    ac.abort();
    assert.equal(await gone, "aborted");
    chain.setDelay(0);
    await new Promise((r) => setTimeout(r, 2500));
    const after = await (await fetch(`${on.url}/api/mpp/session/${channelId}`)).json();
    assert.equal(after.spent, before.spent, "nothing stays charged");
    assert.equal((await salesOf(on)).length, salesBefore, "an undelivered call is not a sale");
    assert.equal(/booked as owed/.test(on.log()), false);
  });

  await test("identity-bound, model and seller-paying routes carry no session offer and refuse a session credential", async () => {
    const pricing = await (await fetch(`${on.url}/api/pricing`)).json();
    const list = pricing.endpoints || pricing.tools || [];
    const pathOf = (slug) => list.find((e) => e.slug === slug);
    // Identity-bound (the memory writer and reader, attest), seller-paying
    // (route-execute) and model-backed (summarize): each must be served, so a
    // renamed or retired slug fails here instead of passing unchecked.
    for (const slug of ["memory-write", "memory-read", "attest", "route-execute", "summarize"]) {
      const e = pathOf(slug);
      assert.ok(e, `${slug} is in the catalog`);
      const [m, path] = String(e.route || `${e.method} ${e.path}`).split(" ");
      const r = await fetch(`${on.url}${path}`, { method: m, ...(m === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}) });
      assert.equal(r.status, 402, `${slug} answers 402 unpaid`);
      assert.equal(offersOf(r).some((c) => c.intent === "session"), false, `${slug} offers no session`);
      const { credential } = await buyer.credentialFor(`${on.url}/api/hash`, HASH);
      const paid = await fetch(`${on.url}${path}`, { method: m, headers: { Authorization: credential, "Content-Type": "application/json" }, ...(m === "POST" ? { body: "{}" } : {}) });
      assert.notEqual(paid.status, 200, `${slug} is not served on a session credential`);
    }
  });

  // The hosted connector's payment path (src/mcp-mpp.js): the session
  // credential rides in _meta, the connector replays the call over its own
  // loopback, and the session gate decides as it does for any request.
  await test("the hosted connector: a session-paid call through /mcp runs once with its receipt; the same credential buys nothing more", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = new Client({ name: "test-mpp-sessions-mcp", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${on.url}/mcp`)));
    try {
      const mcpBuyer = makeBuyer(chain);
      // A wallet-only tool (a free-tier one runs free on the connector) that
      // reaches no network: its link is built here.
      const args = { name: "catalog.call", arguments: { slug: "archive-snapshot", params: { url: "https://example.com" } } };
      const askFor = async () => {
        const ask = await client.callTool(args);
        assert.equal(ask.isError, true, "an unpaid call is asked to pay");
        const ch = (ask._meta?.["org.paymentauth/payment-required"]?.challenges || []).find((c) => c.method === "tempo" && c.intent === "session");
        assert.ok(ch, "the connector's ask carries the session challenge");
        return ch;
      };
      const pay = async (credential) => client.callTool({ ...args, _meta: { "org.paymentauth/credential": Credential.deserialize(credential) } });
      const salesBefore = (await salesOf(on)).length;
      const first = await mcpBuyer.method.createCredential({ challenge: await askFor(), context: {} });
      const paid = await pay(first);
      assert.notEqual(paid.isError, true, JSON.stringify(paid.content).slice(0, 300));
      assert.equal(paid.structuredContent?.slug, "archive-snapshot");
      assert.ok(paid._meta?.["org.paymentauth/receipt"], "the receipt rides in _meta");
      const id = Credential.deserialize(first).payload.channelId.toLowerCase();
      const price = Number((await askFor()).request.amount) / 1e6;
      const st1 = await (await fetch(`${on.url}/api/mpp/session/${id}`)).json();
      assert.equal(Number(st1.spent), price, "one call counted against the channel");
      // The same credential again: no second charge, no second run.
      const replay = await pay(first).catch((e) => ({ isError: true, error: e }));
      assert.equal(replay.isError, true, "a credential already spent pays for nothing more");
      assert.equal(Number((await (await fetch(`${on.url}/api/mpp/session/${id}`)).json()).spent), price);
      // The next voucher on the same channel pays the next call.
      const second = await mcpBuyer.method.createCredential({ challenge: await askFor(), context: {} });
      assert.equal(Credential.deserialize(second).payload.action, "voucher", "the second call is a voucher, not a new channel");
      const paid2 = await pay(second);
      assert.notEqual(paid2.isError, true);
      assert.equal(Number((await (await fetch(`${on.url}/api/mpp/session/${id}`)).json()).spent), price * 2);
      await new Promise((r) => setTimeout(r, 400));
      const sales = (await salesOf(on)).slice(0, (await salesOf(on)).length - salesBefore);
      assert.equal((await salesOf(on)).length - salesBefore, 2, "two paid calls through the connector, two sales");
      assert.ok(sales.every((x) => x.slug === "archive-snapshot" && x.tx === null));
    } finally { await client.close().catch(() => {}); }
  });

  await test("the named polling list: every slug is served and offered a session while MPP_SESSION_SLUGS is set; every other route is as before", async () => {
    const endpoints = (await (await fetch(`${narrow.url}/api/pricing`)).json()).endpoints;
    const bySlug = new Map(endpoints.map((e) => [e.slug, e]));
    const sessionOn = async (rig, slug) => {
      const e = bySlug.get(slug);
      assert.ok(e, `${slug} is served`);
      const r = await fetch(`${rig.url}${e.path}`, { method: e.method });
      assert.equal(r.status, 402, `${slug} answers 402 unpaid`);
      return offersOf(r).some((c) => c.intent === "session");
    };
    assert.equal(new Set(MPP_SESSION_POLLING_SLUGS).size, MPP_SESSION_POLLING_SLUGS.length, "no slug twice");
    for (const slug of MPP_SESSION_POLLING_SLUGS) {
      assert.equal(isUnreadShareSlug(slug), false, `${slug} owes an unread share, so a session call could not repay it`);
      assert.equal(await sessionOn(narrow, slug), true, `${slug}: listed, so its 402 carries the session offer with the allowlist set`);
    }
    // Controls: an eligible route on neither list takes no session while the
    // allowlist is set, and takes one when it is unset, as before.
    assert.equal(await sessionOn(narrow, "hash"), false);
    assert.equal(await sessionOn(on, "hash"), true);
    // The unread-share tools stay off the list, so the allowlist leaves them out.
    for (const slug of ["onchain-sql", "onchain-sql-v2", "funding-screener"]) {
      assert.equal(await sessionOn(narrow, slug), false, `${slug} is not offered a session through the list`);
      assert.equal(await sessionOn(on, slug), true, `${slug} still passes the predicate with the allowlist unset`);
    }
    // Ineligible routes stay without the offer whatever the list says.
    assert.equal(await sessionOn(narrow, "memory-read"), false);
    // Every repeat-use tool that takes a session with the allowlist unset,
    // and owes no unread share, is on the list.
    for (const slug of REPEAT_USE_SLUGS) {
      if (!bySlug.has(slug) || isUnreadShareSlug(slug)) continue;
      if (await sessionOn(on, slug)) assert.ok(MPP_SESSION_POLLING_SLUGS.includes(slug), `${slug} is a repeat-use tool that takes sessions: list it`);
    }
  });

  await test("the statement and the sweep: spend settles to the payTo and the totals agree", async () => {
    const st = await (await fetch(`${on.url}/api/mpp/session/${channelId}`)).json();
    assert.equal(st.status, "open");
    assert.equal(st.spent, "0.003000", "three kept calls");
    let settled = 0n;
    await waitUntil(() => { settled = chain.channel(channelId).settled; return settled !== 0n; }, { stepMs: 500 });
    assert.ok(settled > 0n, "the sweep settled the channel");
    // The chain counts the settle when the transaction arrives; the store
    // records it only after the server has read the receipt back (mppx's
    // settle waits for it), so the statement is read once it has caught up.
    let after = null;
    const onStatement = (doc) => BigInt(Math.round(Number(doc?.settledOnChain || 0) * 1e6));
    await waitUntil(async () => { after = await (await fetch(`${on.url}/api/mpp/session/${channelId}`)).json(); return onStatement(after) === chain.channel(channelId).settled; }, { stepMs: 250 });
    settled = chain.channel(channelId).settled;
    assert.equal(onStatement(after), settled);
    // One sweep settles every open channel, the other tests' included.
    assert.ok(chain.paidTo(TREASURY) >= settled, "what settled went to the payTo");
    assert.equal(chain.sent().filter((t) => t.fn === "settle").every((t) => t.from === operator.address.toLowerCase()), true);
    assert.deepEqual((await on.gatewayStatus()).mppSessions, { status: "ok" });
    assert.equal((await fetch(`${on.url}/api/mpp/session/not-an-id`)).status, 400);
    assert.equal((await fetch(`${on.url}/api/mpp/session/0x${"2".repeat(64)}`)).status, 404);
  });
} finally {
  await on?.stop();
  await off?.stop();
  await narrow?.stop();
  await rpc.close();
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join("; ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
