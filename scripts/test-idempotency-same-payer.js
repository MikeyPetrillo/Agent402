#!/usr/bin/env node
// One Idempotency-Key, one payment, for a buyer whose client signs a fresh
// x402 payment on every call (every stock client does): src/idempotency.js
// THE SAME CALL UNDER A FRESH PAYMENT.
//
// Against a paid-mode server on local stubs that settle like a chain, with
// wallets that really sign:
//   - the same keyed call twice through the stock fetch wrapper settles once
//     and answers the first answer again;
//   - nobody else reads it: another wallet, a settled authorization anyone can
//     copy off the chain, a forged signature, another body or route;
//   - two at once: one runs, the other waits, one settlement;
//   - a failed call is not remembered; a payment that may still land is, so
//     its retry is not a second payment;
//   - what cannot prove a payer keeps the exact-credential rule.
// Then the middleware alone: a refunded charge buys a new run, a claim is
// always let go, a store that throws never blocks a call.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { generateKeyPairSync } from "node:crypto";
import { bootPaidWires, BASE } from "./lib/paid-wires-rig.js";
import { createIdempotency } from "../src/idempotency.js";
import { createLocalIdempotencyStore } from "../src/idempotency-store.js";
import { canonicalJson, CANONICAL_MAX_DEPTH, CANONICAL_MAX_FIELDS } from "../src/body-digest.js";
import { createCredits } from "../src/credits.js";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const { x402Client } = await import("@x402/core/client");
const { registerExactEvmScheme } = await import("@x402/evm/exact/client");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const signingKey = Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64");
const rig = await bootPaidWires({ label: "same-payer", env: { RECEIPT_SIGNING_KEY: signingKey, RECEIPT_SIGNING_KEY_ID: "same-payer", RECEIPT_RETIRED_KEYS: "" } });
// Every run answers its own ids, so a stored answer is told from a new run.
const IDS = { method: "POST", path: "/api/uuid", body: { count: 2 } };
const buyer = () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: account });
  const w = { wire: "evm", id: `evm:${account.address.toLowerCase()}`, address: account.address, account };
  rig.fund(w, 10n ** 12n);
  let last = null; // the payment header the wrapper sent last
  const spy = (u, init) => {
    const h = u instanceof Request ? u.headers.get("payment-signature") : new Headers(init?.headers).get("payment-signature");
    if (h) last = h;
    return fetch(u, init);
  };
  return { w, payFetch: wrapFetchWithPayment(spy, client), lastHeader: () => last };
};
const call = async (b, key, { route = IDS, f = b.payFetch, headers = {} } = {}) => {
  const r = await f(`${rig.url}${route.path}`, { method: route.method, headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}), ...headers }, body: JSON.stringify(route.body) });
  const text = await r.text();
  return { status: r.status, text, replay: r.headers.get("x-idempotent-replay"), receipt: r.headers.get("agent402-receipt"), paid: r.headers.get("payment-response") };
};
const settled = (b) => rig.outcomesOf(b.w).settled;
const recode = (h, over = (p) => p) => Buffer.from(JSON.stringify(over(JSON.parse(Buffer.from(h, "base64").toString("utf8"))), null, 1)).toString("base64");

try {
  // 1. The reproduction: the documented call, twice, one key.
  const a = buyer();
  const first = await call(a, "same-payer-1");
  const second = await call(a, "same-payer-1");
  ok(first.status === 200 && first.paid && settled(a) === 1, `the first keyed call is answered and paid once (${first.status}, ${settled(a)} settled)`);
  ok(second.status === 200 && second.text === first.text && second.replay === "true", `the same call again with the same key answers the first answer (${second.status}, replay ${second.replay})`);
  ok(settled(a) === 1 && rig.outcomesOf(a.w).attempts === 1, `one key, one payment: the second signature was never settled (${settled(a)} settled, ${rig.outcomesOf(a.w).attempts} attempts)`);
  ok(!second.paid, "the replay names no settlement, since its own payment moved nothing");
  ok(first.receipt && second.receipt === first.receipt, "the replay carries the first answer's signed receipt");

  // 2. Nobody else reads it.
  const other = buyer();
  const theirs = await call(other, "same-payer-1");
  ok(theirs.status === 200 && theirs.replay !== "true" && theirs.text !== first.text && settled(other) === 1, `another wallet with the same key and body pays for its own answer (${theirs.status}, replay ${theirs.replay}, ${settled(other)} settled)`);
  const b = buyer();
  const mine = await call(b, "same-payer-2");
  const spent = b.lastHeader();
  const copied = await call(b, "same-payer-2", { f: fetch, headers: { "payment-signature": recode(spent, (p) => ({ ...p, resource: { ...p.resource, description: "rebuilt" } })) } });
  ok(copied.text !== mine.text && copied.replay !== "true", `a settled authorization copied off the chain, rebuilt into a new header, reads nothing (${copied.status}, replay ${copied.replay})`);
  const forged = recode(spent, (p) => ({ ...p, payload: { ...p.payload, authorization: { ...p.payload.authorization, nonce: `0x${"5a".repeat(32)}` } } }));
  const f = await call(b, "same-payer-2", { f: fetch, headers: { "payment-signature": forged } });
  ok(f.replay !== "true" && f.text !== mine.text, `a header that names the payer without its signature reads nothing (${f.status})`);
  const elsewhere = recode(spent, (p) => ({ ...p, payload: { ...p.payload, authorization: { ...p.payload.authorization, to: `0x${"77".repeat(20)}` } } }));
  ok((await call(b, "same-payer-2", { f: fetch, headers: { "payment-signature": elsewhere } })).replay !== "true", "a payment to someone else reads nothing");

  // 3. Another body or no key is another call.
  const c = buyer();
  await call(c, "same-payer-3");
  const body2 = await call(c, "same-payer-3", { route: { ...IDS, body: { count: 3 } } });
  ok(body2.status === 200 && body2.replay !== "true" && settled(c) === 2, "the same key with another body is another call, and is paid");
  const key2 = await call(c, "same-payer-3b");
  ok(key2.status === 200 && key2.replay !== "true" && settled(c) === 3, "another key is another call, and is paid");
  await call(c, null); await call(c, null);
  ok(settled(c) === 5, `with no key each call is its own payment (${settled(c)} settled)`);

  // 3b. The fixed keys of packages already installed: each call is its own
  // purchase, as before; the exact same signed payment still reads its answer.
  for (const key of ["a402-0123456789abcdef01234567", "a402lcpy-0123456789abcdef01234567", "a402gamepy-0123456789abcdef01234567"]) {
    const o = buyer();
    const o1 = await call(o, key), header = o.lastHeader(), o2 = await call(o, key);
    ok(o1.status === 200 && o2.status === 200 && o1.text !== o2.text && o2.replay !== "true" && settled(o) === 2, `an installed package's key ${key.split("-")[0]}-: two calls, two fresh answers (${settled(o)} settled, replay ${o2.replay})`);
    const same = await call(o, key, { f: fetch, headers: { "payment-signature": header } });
    ok(settled(o) === 2 && (same.text === o1.text || same.status === 409 || same.status === 402), `and the same signed payment is never charged again (${same.status}, replay ${same.replay})`);
  }
  for (const key of ["a402v2-0123456789abcdef01234567", "a402lcpy2-0123456789abcdef01234567", "a402gamepy2-0123456789abcdef01234567"]) {
    const o = buyer();
    const o1 = await call(o, key), o2 = await call(o, key);
    ok(o1.text === o2.text && o2.replay === "true" && settled(o) === 1, `a new package's key ${key.split("-")[0]}-: one key, one payment`);
  }

  // 3c. The order of the input's fields is not another call.
  const o = buyer();
  const SQL = { method: "POST", path: "/api/json-diff", body: { a: { x: 1, y: [1, 2] }, b: { y: [2, 1], x: 1 } } };
  const turned = { ...SQL, body: { b: { x: 1, y: [2, 1] }, a: { y: [1, 2], x: 1 } } };
  const o1 = await call(o, "same-payer-order", { route: SQL }), header = o.lastHeader(), o2 = await call(o, "same-payer-order", { route: turned });
  ok(o1.status === 200 && o2.text === o1.text && o2.replay === "true" && settled(o) === 1, `the same input with its fields in another order is the same call (${o1.status}, ${o2.status}, replay ${o2.replay}, ${settled(o)} settled)`);
  const same = await call(o, null, { route: turned, f: fetch, headers: { "payment-signature": header } });
  ok(same.status === 409 && /send that same key with this same payment to read the answer/.test(same.text) && settled(o) === 1, `the same signed payment sent again with its key left out reads nothing, settles nothing and is told to send the key (${same.status})`);
  const used = await call(o, null, { route: { ...SQL, body: { a: { x: 7 }, b: { x: 8 } } }, f: fetch, headers: { "payment-signature": header } });
  const bare = buyer(), n1 = await call(bare, null, { route: SQL }), n2 = await call(bare, null, { route: turned, f: fetch, headers: { "payment-signature": bare.lastHeader() } });
  ok(n2.status === 200 && n2.text === n1.text && settled(bare) === 1, `so is the same signed payment with no key at all (${n2.status})`);
  ok(used.status === 409 && /send that same key with this same payment to read the answer/.test(used.text) && used.text.indexOf("send that same key") < used.text.indexOf("sign a fresh authorization"), `a used payment is told how to get its answer before it is told to pay again (${used.status} ${used.text.slice(0, 120)})`);
  const listed = await call(o, "same-payer-order", { route: { ...SQL, body: { a: { x: 1, y: [2, 1] }, b: { y: [2, 1], x: 1 } } } });
  ok(listed.replay !== "true" && settled(o) === 2, "a list in another order is another call");

  // 4. A copy sent while the first runs.
  const d = buyer();
  rig.st.settleDelayMs = 1500;
  const running = call(d, "same-payer-4");
  await wait(600);
  const copy = await call(d, "same-payer-4");
  const done = await running;
  rig.st.settleDelayMs = 50;
  ok(copy.status === 409 && /idempotent_request_in_flight/.test(copy.text), `a retry while the first still runs is told to wait (${copy.status})`);
  ok(done.status === 200 && settled(d) === 1, `the first is served and paid once (${done.status}, ${settled(d)} settled)`);
  const after = await call(d, "same-payer-4");
  ok(after.status === 200 && after.replay === "true" && after.text === done.text && settled(d) === 1, "the retry after it gets the answer, still one payment");
  const both = await Promise.all([call(d, "same-payer-5"), call(d, "same-payer-5"), call(d, "same-payer-5")]);
  ok(both.filter((r) => r.status === 200 && r.replay !== "true").length === 1 && both.every((r) => r.status === 200 || r.status === 409) && settled(d) === 2, `three at once: one runs and one payment settles (${both.map((r) => `${r.status}${r.replay === "true" ? "r" : ""}`).join(" ")}, ${settled(d) - 1} settled)`);

  // 5. A refused payment is not remembered: the retry runs and pays once.
  const e = buyer();
  rig.fund(e.w, 0n);
  const broke = await call(e, "same-payer-6");
  rig.fund(e.w, 10n ** 12n);
  const funded = await call(e, "same-payer-6");
  ok(broke.status === 402 && funded.status === 200 && funded.replay !== "true" && settled(e) === 1, `a payment refused for funds leaves nothing behind; the retry is served and paid once (${broke.status}, ${funded.status}, ${settled(e)} settled)`);

  // 6. A settle whose outcome is not known: the retry is not a second payment.
  const g = buyer();
  rig.st.settleAnswer = ({ id }) => (id === g.w.id ? { destroy: true } : null);
  const lost = await call(g, "same-payer-7");
  const attempts = rig.outcomesOf(g.w).attempts;
  rig.st.settleAnswer = null;
  const again = await call(g, "same-payer-7");
  if (/unconfirmed/.test(lost.text)) ok(again.status === 402 && /unconfirmed/.test(again.text) && rig.outcomesOf(g.w).attempts === attempts, `a payment that may still land: the retry under the same key is told so, and nothing new is settled (${again.status})`);
  else ok(false, `the rig's dropped settle did not read as unconfirmed (${lost.status} ${lost.text.slice(0, 160)})`);

  // 7. What cannot prove its payer keeps the exact-credential rule.
  const plain = await rig.wallet("evm"); // the rig's own wallet: a signature that proves no one, as a contract wallet's
  rig.fund(plain, 10n ** 12n);
  const p1 = await rig.send(IDS, { ...(await rig.credentialFor(plain, IDS)), "idempotency-key": "same-payer-8" });
  const cred = await rig.credentialFor(plain, IDS);
  const p2 = await rig.send(IDS, { ...cred, "idempotency-key": "same-payer-8" });
  const p3 = await rig.send(IDS, { ...cred, "idempotency-key": "same-payer-8" });
  ok(p1.status === 200 && p2.status === 200 && p2.headers.get("x-idempotent-replay") !== "true" && rig.outcomesOf(plain).settled === 2, "a payment whose signature proves no payer here is a payment of its own");
  ok(p3.status === 200 && p3.headers.get("x-idempotent-replay") === "true" && rig.outcomesOf(plain).settled === 2, "and that same payment sent again replays its answer");
  void BASE;

  // 8. The hosted MCP address: what it does with a key, a wrong amount and a wrong name.
  const rpc = async (args, { headers = {}, meta = null, tool = "catalog.call" } = {}) => {
    const r = await fetch(`${rig.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args, ...(meta ? { _meta: meta } : {}) } }) });
    const t = await r.text(), j = JSON.parse(t.startsWith("{") ? t : t.split("\n").find((l) => l.startsWith("data:")).slice(5));
    return { r: j.result, text: (j.result?.content || []).map((c) => c.text).join("\n") || JSON.stringify(j.error || {}) };
  };
  const CARD = `a402_ck_${"Q".repeat(43)}`, WHOIS = { slug: "whois", params: { domain: "example.com" } };
  for (const headers of [{ authorization: `Bearer ${CARD}` }, { "x-credits-key": CARD }]) {
    const k = await rpc(WHOIS, { headers });
    ok(k.r?.isError && /Keys are not read at this address/.test(k.text) && /AGENT402_CREDITS_KEY/.test(k.text) && !k.text.includes("QQQQ"), `a credits key sent to /mcp as ${Object.keys(headers)[0]} is told what reads it, and is not repeated (${k.text.slice(-260)})`);
  }
  const none = await rpc(WHOIS);
  ok(none.r?.isError && !/credits key came with/.test(none.text), "a call that sent none is told nothing about one");
  const typo = await rpc({ slug: "whoiss", params: {} });
  ok(/Did you mean whois/.test(typo.text), `a mistyped tool gets a suggestion (${typo.text})`);
  const h = buyer(), offer = JSON.parse(none.r.content[0].text);
  let signed = null;
  const cheap = { ...offer, accepts: offer.accepts.filter((x) => x.network === "eip155:8453" && x.scheme === "exact").slice(0, 1).map((x) => ({ ...x, amount: "7" })) };
  { const xc = new x402Client(); xc.setSpendControls?.(false); registerExactEvmScheme(xc, { signer: h.w.account }); signed = await xc.createPaymentPayload(cheap); }
  const low = await rpc(WHOIS, { meta: { "x402/payment": signed } });
  ok(low.r?.isError && /\b7\b/.test(low.text.slice(0, 1200)) && new RegExp(`\\b${offer.accepts[0].amount}\\b`).test(JSON.parse(low.r.content[0].text).error), `a payment for too little is told both amounts (${JSON.parse(low.r.content[0].text).error})`);
  const found = await rpc({ task: "whois lookup for a domain" }, { tool: "catalog.find" });
  ok(/payable here, in the call, over x402/.test(found.text), `catalog.find says a wallet pays in the call (${/"access":\s*"[^"]*"/.exec(found.text)?.[0]})`);
  const agents = await (await fetch(`${rig.url}/agents.md`)).text(), skill = await (await fetch(`${rig.url}/skill.md`)).text();
  ok([agents, skill].every((t) => /the hosted connector does not read this header/.test(t.replace(/\s+/g, " ")) && !/every retry needs a fresh signature/.test(t.replace(/\s+/g, " "))), "/agents.md and /skill.md say the header is not read there, and to resend the same payment first");
  const api = await (await fetch(`${rig.url}/openapi.json`)).json();
  const prem = api.paths["/v1/premium/chat/completions"]?.post;
  if (prem) ok(Number(prem["x-payment-info"].price.min) < 0.01, `premium chat's least price is the cheapest model's it takes (${prem["x-payment-info"].price.min})`);
} finally {
  await rig.stop();
}

// ---- the middleware alone -------------------------------------------------------
const serve = async ({ store = createLocalIdempotencyStore({ maxEntries: 100 }), onReplay = null, run } = {}) => {
  const app = express();
  app.use(express.json());
  app.use(createIdempotency({ isCatalogRoute: () => true, store, onReplay, ownerOf: async (req) => req.header("x-owner") || null }));
  app.post("/api/x", run);
  const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const send = async (cred, owner, key = "k") => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/x`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key, "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, n: cred })).toString("base64"), ...(owner ? { "x-owner": owner } : {}) }, body: "{\"a\":1}" });
    const text = await r.text();
    await wait(15);
    return { status: r.status, text, replay: r.headers.get("x-idempotent-replay") };
  };
  return { send, close: () => new Promise((r) => srv.close(r)) };
};
{
  let n = 0;
  const s = await serve({ run: (req, res) => { n++; res.json({ n }); } });
  await s.send("1", "alice");
  ok((await s.send("2", "alice")).text === "{\"n\":1}" && n === 1, "the owner's retry reads the stored answer");
  ok((await s.send("3", "bob")).text === "{\"n\":2}" && (await s.send("4", null)).text === "{\"n\":3}", "another owner, and none, run their own");
  await s.close();
}
{
  // The charge behind the stored answer was given back: a fresh payment buys a new run; the old one stays refused.
  let n = 0, refunded = false;
  const s = await serve({ run: (req, res) => { n++; res.json({ n }); }, onReplay: async () => (refunded ? { serve: false, status: 402, body: { error: "payment_refunded" } } : undefined) });
  await s.send("1", "alice");
  refunded = true;
  const old = await s.send("1", "alice");
  const fresh = await s.send("2", "alice");
  ok(old.status === 402 && /payment_refunded/.test(old.text), "the refunded payment itself is refused");
  ok(fresh.status === 200 && fresh.text === "{\"n\":2}", `a fresh payment after a refund buys a new run (${fresh.status} ${fresh.text})`);
  refunded = false;
  ok((await s.send("3", "alice")).text === "{\"n\":2}", "and that run's answer is the one kept under the key");
  await s.close();
}
{
  // An answer that is not a 200 keeps nothing and lets both claims go.
  let n = 0;
  const s = await serve({ run: (req, res) => { n++; if (n === 1) return res.status(503).json({ error: "busy" }); res.json({ n }); } });
  ok((await s.send("1", "alice")).status === 503 && (await s.send("2", "alice")).text === "{\"n\":2}" && (await s.send("3", "alice")).text === "{\"n\":2}", "a failed run is not remembered, its claims are let go, and the next answer is kept");
  await s.close();
}
{
  // The digest: field order alone is dropped, and sorted input reads as it always did.
  const eq = (a, b) => canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b));
  ok(eq('{"b":1,"a":{"d":[{"z":1,"y":2}],"c":3}}', '{"a":{"c":3,"d":[{"y":2,"z":1}]},"b":1}') && eq('{"a":1,"a":2}', '{"a":2}') && eq('{"a":1.0}', '{"a":1}'), "fields sort at every depth; the last of two equal names counts; 1.0 is 1");
  ok(!eq("[1,2]", "[2,1]") && !eq('{"a":1}', '{"a":"1"}') && !eq('{"a":null}', "{}") && !eq('{"__proto__":{"a":1}}', "{}") && !eq('{"a":{"b":1}}', '{"a":{"b":2}}'), "list order, 1 and \"1\", null and a missing field, and a field named __proto__ stay apart");
  const sorted = { a: [1, { b: 2, c: null }], z: "é" };
  ok(canonicalJson(sorted) === JSON.stringify(sorted), "an input already in order digests as before");
  const deep = (n, leaf) => { let v = leaf; for (let i = 0; i < n; i++) v = { b: 1, a: v }; return v; };
  const wide = () => Object.fromEntries(Array.from({ length: CANONICAL_MAX_FIELDS + 1 }, (_, i) => [`k${CANONICAL_MAX_FIELDS - i}`, 1]));
  ok(canonicalJson(deep(5000, 1)) === JSON.stringify(deep(5000, 1)) && canonicalJson(wide()) === JSON.stringify(wide()) && canonicalJson(deep(CANONICAL_MAX_DEPTH - 2, 1)) !== JSON.stringify(deep(CANONICAL_MAX_DEPTH - 2, 1)), "past the depth and field bounds an input is read in the order it was sent");
}
{
  // An answer kept, and a run still going, under the reading before this one.
  let n = 0;
  const store = createLocalIdempotencyStore({ maxEntries: 100 });
  const app = express();
  app.use(express.json(), createIdempotency({ isCatalogRoute: () => true, store }));
  app.post("/api/x", (req, res) => { n++; res.json({ n }); });
  const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const KEY = `a402_${"Z".repeat(32)}`, body = '{"sql":"s","a":1}';
  const oldKey = (k) => createHash("sha256").update(`POST /api/x\n${k}\ncredits:${createHash("sha256").update(KEY).digest("hex")}\n${createHash("sha256").update(body).digest("hex")}`).digest("hex");
  const ask = async (k) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/x`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "idempotency-key": k }, body }); return { status: r.status, text: await r.text() }; };
  await store.set(oldKey("kept"), { n: "before" }, 20);
  const kept = await ask("kept");
  ok(kept.text === '{"n":"before"}' && n === 0, `an answer kept before fields were sorted is still found (${kept.text})`);
  await store.claim(oldKey("going"));
  const going = await ask("going");
  await store.release(oldKey("going"));
  const free = await ask("going");
  ok(going.status === 409 && free.status === 200 && n === 1, `and a run started before it is waited for (${going.status}, ${free.status})`);
  await new Promise((r) => srv.close(r));
}
{
  // A credits key with too little left: an answer it paid for is served, a new call is refused.
  const dir = mkdtempSync(join(tmpdir(), "same-payer-credits-"));
  process.env.CREDITS_SALES ??= "on";
  const session = { id: "cs_1", mode: "payment", payment_status: "paid", payment_intent: "pi_1", customer_details: { email: "a@x.com" }, metadata: { credits_pack: "credits-5" } };
  const credits = createCredits({ stripe: { checkout: { sessions: { retrieve: async () => session } } }, baseUrl: "https://agent402.tools", storeDir: dir, log: () => {} });
  const { key: KEY } = await credits.claim("cs_1");
  let n = 0;
  for (const keptAnswersFirst of [true, false]) {
    const app = express();
    app.use(express.json(), credits.gate(() => ({ priceUsd: 2.5, slug: "x" }), { keptAnswersFirst }), createIdempotency({ isCatalogRoute: (req) => req.path === "/api/x" }));
    app.post(["/api/x", "/api/y"], (req, res) => { if (!req.creditsSettling) return res.json({ free: true }); n++; res.json({ n }); });
    const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const ask = async (k, body = '{"b":1,"a":2}', path = "/api/x", more = {}) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, ...(k ? { "idempotency-key": k } : {}), ...more }, body }); const j = await r.json(); await wait(15); return { status: r.status, j }; };
    if (keptAnswersFirst) {
      const one = await ask("k1"), two = await ask("k2");
      ok(one.j.n === 1 && two.j.n === 2 && credits.balance(KEY).balanceUsd === 0, "the balance is spent on two calls");
      const again = await ask("k1"), turned = await ask("k1", '{"a":2,"b":1}');
      ok(again.status === 200 && again.j.n === 1 && turned.j.n === 1 && n === 2, `with $0 left the same call reads its answer (${again.status}, ${JSON.stringify(again.j).slice(0, 80)})`);
      const refused = [await ask("k3"), await ask(null), await ask("k1", '{"a":3}'), await ask("k1", '{"a":2,"b":1}', "/api/y"), await ask("k3", '{"a":2}', "/api/x", { "x-pow-solution": "made-up", "payment-signature": "made-up" })];
      ok(refused.every((r) => r.status === 402 && r.j.reason === "insufficient" && r.j.charged === false) && n === 2, `anything else is refused as before and never runs (${refused.map((r) => `${r.status} ${r.j.reason}`)})`);
      ok(credits.balance(KEY).balanceUsd === 0 && credits.balance(KEY).heldUsd === 0, "nothing is held or taken for either");
    } else ok((await ask("k1")).status === 402, "a gate with no kept-answer store behind it refuses at once");
    await new Promise((r) => srv.close(r));
  }
  rmSync(dir, { recursive: true, force: true });
}
{
  // A store that fails: the call still runs.
  const broken = { async get() { throw new Error("down"); }, async set() { throw new Error("down"); }, async claim() { throw new Error("down"); }, async renew() {}, async release() {} };
  const s = await serve({ store: broken, run: (req, res) => res.json({ ran: true }) });
  ok((await s.send("1", "alice")).status === 200, "with the store down the call runs as before");
  await s.close();
}

console.log(`\n${fail ? "FAILED" : "PASSED"} - ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
