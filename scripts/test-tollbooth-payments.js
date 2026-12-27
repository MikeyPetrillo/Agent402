// One signed payment buys one page, a page paid for is not lost, the counts
// add up, and an owner hears when payments fail. The Node gate with the real
// payment middleware against a stand-in payment service, and the edge gate.
//
//   node scripts/test-tollbooth-payments.js
import { createServer, get } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTollbooth, buildCliX402Middleware } from "../tollbooth/index.js";
import { createEdgeTollbooth } from "../tollbooth/edge.js";
import { REQUEST_PARTS, kvStatsSink } from "../tollbooth/sinks.js";
import { paymentIdentity, plainRefusal } from "../tollbooth/payment-id.js";
import { createOutcomes } from "../tollbooth/payment-outcomes.js";
import { createPaymentAlert } from "../tollbooth/alerts.js";
import { createAgentTally, publicStats, DAYS_KEPT, DAY_NAMES } from "../tollbooth/agents.js";

let pass = 0;
const servers = new Set();
const dir = mkdtempSync(join(tmpdir(), "tb-pay-"));
const done = (code) => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } rmSync(dir, { recursive: true, force: true }); process.exit(code); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); done(1); } };
process.on("unhandledRejection", (e) => { console.error("FAIL: unhandled rejection", e); done(1); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await pause(10); } };
const listen = async (handler) => { const s = createServer(handler); servers.add(s); await new Promise((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${s.address().port}`; };
const log = []; // what the gates write, kept out of the test's own output
for (const k of ["warn", "error"]) { const real = console[k]; console[k] = (...a) => { const t = a.join(" "); if (/^FAIL/.test(t)) real(...a); else log.push(t); }; }
const tally = (list) => list.reduce((o, x) => { o[x] = (o[x] || 0) + 1; return o; }, {});

const BOT = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const PERSON = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/126 Safari/537.36";
const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const SECRET = "payments-test-secret-0123456789";

// ---- The stand-in payment service --------------------------------------------------
const fac = { verify: "ok", settle: "ok", repeat: "refuse", delay: 0, calls: { verify: 0, settle: 0 }, held: [], used: new Map() };
const FAC = await listen((req, res) => {
  let body = ""; req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const what = req.url.slice(1), say = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (what === "supported") return say({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    fac.calls[what]++;
    const a = JSON.parse(body).paymentPayload.payload.authorization, network = "eip155:8453", payer = a.from;
    const no = (r) => say(what === "verify" ? { isValid: false, invalidReason: r, payer } : { success: false, errorReason: r, transaction: "", network, payer });
    if (fac[what] === "drop") return req.socket.destroy();
    if (fac[what] !== "ok" && fac[what] !== "hang" && fac[what] !== "land-then-hang") return no(fac[what]);
    const answer = () => {
      if (what === "verify") return say({ isValid: true, payer });
      const had = fac.used.get(a.nonce);
      if (had && fac.repeat === "refuse") return no("nonce_already_used");
      const transaction = had || `0x${randomBytes(32).toString("hex")}`;
      fac.used.set(a.nonce, transaction);
      return say({ success: true, transaction, network, payer });
    };
    if (fac[what] === "land-then-hang") { fac.used.set(a.nonce, `0x${"1".repeat(64)}`); return; }
    if (fac[what] === "hang") { fac.held.push(answer); return; }
    if (fac.delay) setTimeout(answer, fac.delay); else answer();
  });
});

// ---- A gate in front of a small site --------------------------------------------------
const BIG = "x".repeat(24 * 1024 * 1024);
async function site(options = {}) {
  const x402 = options.verifyX402 ? null : await buildCliX402Middleware({ TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC });
  const gate = createTollbooth({ payTo: PAYTO, x402, powSecret: SECRET, powDifficulty: 6, replayStore: "memory", settleTimeoutMs: 400, verifyTimeoutMs: 400, ...options });
  const own = { made: 0, status: 200, wait: 0 };
  const url = await listen((req, res) => gate(req, res, async () => {
    own.made++;
    if (own.wait) await pause(own.wait);
    if (own.status !== 200) { res.statusCode = own.status; return res.end("sorry"); }
    res.end(req.url.startsWith("/big") ? BIG : `page ${req.url}`);
  }));
  const ask = async (path, headers = {}, method = "GET") => { const r = await fetch(url + path, { method, headers: { "user-agent": BOT, ...headers } }); const text = await r.text(); let body = null; try { body = JSON.parse(text); } catch { /* a page */ } return { status: r.status, headers: r.headers, body, text }; };
  /** A signed payment for a path, as a client makes it: the header's value. */
  const sign = async (path, change = {}) => {
    const terms = JSON.parse(Buffer.from((await ask(path)).headers.get("payment-required"), "base64").toString());
    return payment(terms.accepts[0], change);
  };
  /** Ask, and hang up when `when(res)` says so (or after `ms`). */
  const hangUp = (path, headers, { ms = 0, onData = false } = {}) => new Promise((resolve) => {
    const r = get(url + path, { headers: { "user-agent": BOT, ...headers } }, (res) => { if (onData) res.once("data", () => { r.destroy(); resolve(); }); });
    r.on("error", () => resolve());
    if (ms) setTimeout(() => { r.destroy(); resolve(); }, ms);
  });
  return { gate, url, own, ask, sign, hangUp };
}
const payment = (accepted, { nonce = `0x${randomBytes(32).toString("hex")}`, from = "0x52908400098527886E0F7030069857D2E4169EE7", signature = `0x${randomBytes(65).toString("hex")}`, accept = {} } = {}) =>
  Buffer.from(JSON.stringify({ x402Version: 2, accepted: { ...accepted, ...accept }, payload: { signature, authorization: { from, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + (accepted.maxTimeoutSeconds || 300)), nonce } } })).toString("base64");
const paid = (h) => ({ "payment-signature": h });
const sum = (s) => REQUEST_PARTS.reduce((n, k) => n + (s[k] || 0), 0);
const addsUp = (s) => s.requests === sum(s) && s.uncounted === 0;

const FROM_A = "0x52908400098527886E0F7030069857D2E4169EE7";
const TERMS = await (async () => { const s = await site(); return JSON.parse(Buffer.from((await s.ask("/a")).headers.get("payment-required"), "base64").toString()).accepts[0]; })();
const zeros = (b) => { let n = 0; for (const x of b) { if (x === 0) { n += 8; continue; } n += Math.clz32(x) - 24; break; } return n; };
const solve = (p) => { let n = 0; while (zeros(createHash("sha256").update(`${p.challenge}:${n}`).digest()) < p.difficulty) n++; return n; };

// ---- 5. One payment, one page ------------------------------------------------------------
for (const repeat of ["same", "refuse"]) {
  fac.repeat = repeat; fac.delay = 60;
  const s = await site();
  const h = await s.sign("/a");
  fac.calls.settle = 0; fac.calls.verify = 0;
  const got = await Promise.all(Array.from({ length: 20 }, () => s.ask("/a", paid(h))));
  ok(got.filter((r) => r.status === 200).length === 1 && got.filter((r) => r.status === 402).length === 19 && s.own.made === 1 && fac.calls.settle === 1, `a service that answers a repeat with ${repeat === "same" ? "the same transaction" : "a refusal"}: twenty copies at once get one page, one settlement (${JSON.stringify(tally(got.map((r) => r.status)))}, settles ${fac.calls.settle})`);
  const later = await s.ask("/a", paid(h)), other = await s.ask("/b", paid(h));
  ok(later.status === 402 && other.status === 402 && fac.calls.settle === 1 && fac.calls.verify === 1, "nor does it buy anything later, there or on another path, and the payment service is not asked again");
  ok(/already paid for a page/.test(later.body.payment.reason) && later.body.payment.accepted === false && later.headers.get("payment-required") && later.body.proofOfWork && later.headers.get("cache-control") === "no-store", "the refusal says why and carries the terms again");
  const rows = s.gate.payments();
  ok(rows.length === 1 && rows[0].outcome === "settled" && s.gate.stats().x402Paid === 1 && s.gate.stats().paymentReused === 21 && addsUp(s.gate.stats()), `the record has one row, and the counts add up (${JSON.stringify(rows.map((r) => r.outcome))})`);
  fac.delay = 0;
}
{
  // Written another way, it is the same payment.
  const s = await site();
  const nonce = `0x0a${"5".repeat(62)}`, from = "0x52908400098527886E0F7030069857D2E4169EE7";
  const h = await s.sign("/a", { nonce, from });
  ok((await s.ask("/a", paid(h))).status === 200, "control: it buys its page");
  const p = JSON.parse(Buffer.from(h, "base64").toString());
  const again = (change) => { const q = structuredClone(p); change(q); return Buffer.from(JSON.stringify(q)).toString("base64"); };
  const forms = [
    again((q) => { q.payload.authorization.nonce = nonce.toUpperCase().replace("0X", "0x"); }), again((q) => { q.payload.authorization.from = from.toLowerCase(); }), again((q) => { q.extra = 1; }),
    again((q) => { q.payload.signature = `0x${"9".repeat(130)}`; }), ` ${h}`, again((q) => { q.accepted.note = "x"; }),
  ];
  fac.repeat = "same";
  const got = [];
  for (const f of forms) got.push((await s.ask("/a", paid(f))).status);
  got.push((await s.ask("/a", { "x-payment": h })).status);
  ok(got.every((x) => x === 402) && fac.calls.settle && s.own.made === 1, `other spellings of it, another signature on it and the older header name buy nothing (${got.join()})`);
  const both = await s.ask("/a", paid(again((q) => { q.payload.permit2Authorization = { from, nonce: "7" }; })));
  ok(both.status === 402 && /two authorizations/.test(both.body.payment.reason), "a payment with two authorizations in it is turned away");
  ok((await s.ask("/a", paid(await s.sign("/a")))).status === 200, "control: a new payment by the same wallet is served");
  // Every kind of payment, written every way a payment service may take it.
  const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64");
  const name = (body, top = {}) => paymentIdentity(b64({ x402Version: 2, accepted: { network: "solana:x" }, payload: body, ...top }));
  const real = (junk = 0, tail = []) => Buffer.concat([Buffer.from([2]), Buffer.alloc(64, junk), Buffer.alloc(64, 7), Buffer.from([0x80, 2, 0, 1, 3]), Buffer.alloc(96, 251), Buffer.alloc(32, 255), Buffer.from([1, 2, 0, 1, 66, 0]), Buffer.from(tail)]);
  const t = real().toString("base64"), sol = name({ transaction: t }).id;
  const ways = { "=": `${t}=`, "====": `${t}====`, "no padding": t.replace(/=+$/, ""), "web alphabet": t.replace(/\+/g, "-").replace(/\//g, "_"), spaces: ` ${t.slice(0, 9)}\n${t.slice(9)} `, "the empty signature filled": real(9).toString("base64"), "bytes after its end": real(0, [1, 2, 3]).toString("base64") };
  ok(/[+/]/.test(t) && /=$/.test(t) && Object.values(ways).every((w) => name({ transaction: w })?.id === sol), `a Solana payment is one payment: ${Object.keys(ways).filter((k) => name({ transaction: ways[k] })?.id !== sol).join() || "every way it is written"}`);
  ok(name({ Transaction: t }).id === sol && name({ junk: 1, transaction: t }).id === sol && name({ transaction: t }, { accepted: { network: "eip155:1" } }).id === sol && paymentIdentity(b64({ payload: { transaction: t }, x402Version: 2 }).replace(/=+$/, "")).id === sol, "whatever stands around it");
  const auth = { from: FROM_A, nonce: `0x${"0a".repeat(32)}` }, eip = name({ authorization: auth, signature: "0xAB" });
  ok([{ from: FROM_A.toLowerCase().slice(2), nonce: "0A".repeat(32) }, { nonce: ` 0X${"0a".repeat(32)}`, FROM: FROM_A }].every((a) => name({ signature: "ab", authorization: a }).id === eip.id && name({ signature: "ab", authorization: a }).proof === eip.proof), "an authorization is known whatever its hex and its field names look like");
  ok(name({ permit2Authorization: { from: FROM_A, nonce: "255" } }).id === name({ permit2_authorization: { from: FROM_A, nonce: "0xFF" } }).id, "and so is a permit, its nonce in either base");
  ok(name({ voucher: { channelId: `0x${"AB".repeat(32)}`, maxClaimableAmount: "10", signature: "0x1" } }).id === name({ x: 1, voucher: { channelId: `0x${"ab".repeat(32)}`, maxClaimableAmount: 10, signature: "0x2" } }).id && name({ voucher: { channelId: `0x${"ab".repeat(32)}`, maxClaimableAmount: "11", signature: "0x1" } }).id !== name({ voucher: { channelId: `0x${"ab".repeat(32)}`, maxClaimableAmount: "10", signature: "0x1" } }).id, "and a channel's voucher");
  const odd = { "= in the middle": { transaction: `${t.slice(0, 8)}=${t.slice(8)}` }, "no base64": { transaction: "@@@@" }, "an empty one": { transaction: "" }, "a nonce that is no number": { authorization: { from: FROM_A, nonce: "0xzz" } }, "half a transaction": { transaction: real().subarray(0, 200).toString("base64") }, "no nonce": { authorization: { from: FROM_A } }, "a nonce in a list": { authorization: { from: FROM_A, nonce: [`0x${"0a".repeat(32)}`] } }, "an unsafe number": { permit2Authorization: { from: FROM_A, nonce: 1e21 } }, "a kind it does not know": { receipt: "abc" } };
  const read = Object.keys(odd).filter((k) => !name(odd[k])?.unreadable);
  ok(!read.length && paymentIdentity(`${b64({ payload: { transaction: t } }).slice(0, 40)}!${b64({ payload: { transaction: t } }).slice(40)}`).unreadable, `one that cannot be told from another is unreadable, never guessed at (${read.join() || "all"})`);
  ok([{ transaction: t, authorization: auth }, { transaction: t, Transaction: "AAAA" }, { authorization: auth, voucher: { channelId: `0x${"ab".repeat(32)}`, maxClaimableAmount: "1" } }].every((b) => name(b)?.twofold), "two in one are twofold, under any spelling");
  {
    fac.calls.settle = 0; fac.calls.verify = 0;
    const s = await site(); let asked = 0;
    const v = await site({ network: "solana:x", verifyX402: async () => { asked++; return true; } });
    const bad = b64({ x402Version: 2, accepted: TERMS, payload: { transaction: `${t.slice(0, 8)}=${t.slice(8)}` } });
    for (const g of [s, v]) { const r = await g.ask("/a", paid(bad)); ok(r.status === 402 && /could not be read, so it was not sent for settlement/.test(r.body.payment.reason) && r.body.payment.charged === false && addsUp(g.gate.stats()), "an unreadable payment is turned away with the reason"); }
    ok(fac.calls.verify === 0 && fac.calls.settle === 0 && asked === 0, "and nobody was asked to take it");
    const good = b64({ payload: { transaction: t } });
    const r = await v.ask("/a", { "payment-signature": good, "x-payment": b64({ payload: { transaction: real(0).fill(1, 260, 262).toString("base64") } }) });
    ok(r.status === 402 && asked === 0, "two payments under the two header names are turned away: the check may read either");
    const got = [];
    for (const w of [t, ...Object.values(ways)]) got.push((await v.ask("/a", paid(b64({ payload: { transaction: w } })))).status);
    ok(got.filter((x) => x === 200).length === 1 && got[0] === 200 && asked === 1, `written eight ways it buys one page (${got.join()})`);
  }
  ok(paymentIdentity("not a payment") === null && paymentIdentity("") === null, "a header that is no signed payment has no name, and is left to the payment check");
}
{
  // An answer that did not arrive: the same request with the same payment gets it.
  fac.repeat = "refuse"; fac.delay = 150;
  const s = await site();
  let h = await s.sign("/a");
  fac.calls.settle = 0;
  await s.hangUp("/a", paid(h), { ms: 220 }); // while it settles
  await pause(200);
  const wrong = await s.ask("/a", paid(Buffer.from(Buffer.from(h, "base64").toString().replace(/"signature":"0x..../, '"signature":"0x0000')).toString("base64")));
  ok(wrong.status === 402, "a stranger who copies the wallet and nonce but not the signature does not get the page that is owed");
  ok((await s.ask("/b", paid(h))).status === 402, "nor does the payment buy another page");
  let r = await s.ask("/a", paid(h));
  ok(r.status === 200 && r.headers.get("payment-response") && fac.calls.settle === 1, `a client cut off while its payment settled gets its page and receipt, with no second settlement (${r.status}, settles ${fac.calls.settle})`);
  ok((await s.ask("/a", paid(h))).status === 402 && s.gate.payments().length === 1, "once");
  fac.delay = 0; fac.calls.settle = 0;
  h = await s.sign("/big");
  await s.hangUp("/big", paid(h), { onData: true });
  r = await until(async () => { const x = await s.ask("/big", paid(h)); return x.status === 200 && x; });
  ok(r && r.text.length === BIG.length && fac.calls.settle === 1, "so does one cut off in the middle of the page");
  ok((await s.ask("/big", paid(h))).status === 402, "and once it had it whole, no more");
  // Gone before the page was made: nothing is settled.
  fac.calls.settle = 0; s.own.wait = 200;
  h = await s.sign("/slow");
  await s.hangUp("/slow", paid(h), { ms: 60 });
  await pause(250); s.own.wait = 0;
  ok(fac.calls.settle === 0 && s.gate.payments()[0].outcome === "not taken", "a client that left before its page was ready is not charged");
  ok((await s.ask("/slow", paid(h))).status === 200 && fac.calls.settle === 1, "and its payment is still good");
  ok(await until(() => addsUp(s.gate.stats())), `the counts add up (${JSON.stringify(s.gate.stats().uncounted)})`);
}
{
  // Never refuse a good payment: a page that failed, a check that failed.
  const s = await site();
  let h = await s.sign("/a");
  s.own.status = 500;
  ok((await s.ask("/a", paid(h))).status === 500, "a page that fails passes its error through");
  s.own.status = 200;
  ok((await s.ask("/other", paid(h))).status === 200, "the payment was not taken, so it buys the next page asked for");
  h = await s.sign("/a");
  fac.verify = "hang";
  ok((await s.ask("/a", paid(h))).status === 503, "a check with no answer is a 503");
  fac.verify = "ok";
  ok((await s.ask("/a", paid(h))).status === 200, "and the same payment is good afterwards");
  ok(addsUp(s.gate.stats()), "the counts add up");
}
{
  // Used payments outlive a restart in the stats file; two processes share a store.
  fac.repeat = "same";
  const file = join(dir, "s.json");
  const one = await site({ statsFile: file });
  const h = await one.sign("/a");
  ok((await one.ask("/a", paid(h))).status === 200, "control: served");
  await until(async () => { await one.gate.flush(); return JSON.parse(readFileSync(file, "utf8")).used.length; });
  const saved = readFileSync(file, "utf8");
  ok(!saved.includes(JSON.parse(Buffer.from(h, "base64").toString()).payload.authorization.nonce.slice(2)), "the stats file holds no nonce");
  const two = await site({ statsFile: file });
  ok((await two.ask("/a", paid(h))).status === 402, "after a restart a used payment still buys nothing");
  const claims = new Set();
  const replayStore = { claim: async (k) => { await pause(5); if (claims.has(k)) return false; claims.add(k); return true; } };
  const [a, b] = [await site({ replayStore }), await site({ replayStore })];
  const p = await a.sign("/a");
  const got = await Promise.all([a.ask("/a", paid(p)), b.ask("/a", paid(p)), a.ask("/a", paid(p)), b.ask("/a", paid(p))]);
  ok(got.filter((r) => r.status === 200).length === 1 && a.gate.stats().x402Paid + b.gate.stats().x402Paid === 1, `two processes with one store serve one page and record one payment (${got.map((r) => r.status).join()})`);
  const down = await site({ replayStore: { claim: async () => { throw new Error("store down"); } } });
  ok((await down.ask("/a", paid(await down.sign("/a")))).status === 200, "a store that is down does not hold a paid page back");
}
{
  // The verifyX402 rail, and a header that is no signed payment.
  let calls = 0;
  const s = await site({ verifyX402: async () => { calls++; await pause(20); return true; } });
  const h = payment({ payTo: PAYTO, amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", network: "eip155:8453", scheme: "exact" });
  const got = await Promise.all([1, 2, 3, 4].map(() => s.ask("/a", paid(h))));
  ok(got.filter((r) => r.status === 200).length === 1 && calls === 1, `verifyX402: four copies, one page, one check (${got.map((r) => r.status).join()})`);
  ok((await s.ask("/a", { "x-payment": "voucher" })).status === 200 && (await s.ask("/a", { "x-payment": "voucher" })).status === 200, "a header your own check reads, and that is no signed payment, is left to your check");
  ok(addsUp(s.gate.stats()), "the counts add up");
}
{
  let t = 1_000_000;
  const o = createOutcomes({ max: 100, now: () => t });
  for (let i = 0; i < 1000; i++) { const e = o.open(`k${i}`, "checking", { keepUntil: t + 7_200_000 }); e.end("used"); }
  ok(o.size === 100 && o.get("k999").state === "used", "the memory of payments is bounded");
  t += 3_700_000; ok(o.get("k999")?.state === "used", "a used one is kept as long as its signature is good");
  t += 3_600_000; ok(o.get("k999") === undefined, "and no longer");
}

// ---- 7. A refused settlement says why ------------------------------------------------------
{
  const s = await site({ mppNetworks: "all" });
  fac.settle = "insufficient_funds"; fac.repeat = "refuse";
  const h = await s.sign("/a");
  const r = await s.ask("/a", paid(h));
  ok(r.status === 402 && /does not hold enough of the token \(insufficient_funds\)/.test(r.body.payment.reason) && /not charged/.test(r.body.payment.reason) && r.body.payment.charged === false && r.body.error === "Payment Required", `a refused settlement gives a plain reason (${r.body.payment?.reason})`);
  const terms = JSON.parse(Buffer.from(r.headers.get("payment-required"), "base64").toString());
  ok(terms.accepts[0].payTo === PAYTO && terms.resource.url.endsWith("/a") && r.body.proofOfWork && /Payment /.test(r.headers.get("www-authenticate")) && r.headers.get("payment-response") && r.headers.get("cache-control") === "no-store" && !r.headers.get("x-tollbooth-paid"), "and the terms again, with the service's own answer");
  ok(!/page \/a/.test(r.text), "the page is not in it");
  fac.settle = "ok";
  ok((await s.ask("/a", paid(h))).status === 200, "the same payment is taken once the wallet holds enough");
  const st = s.gate.stats();
  ok(st.paymentRefused === 1 && s.gate.payments().map((x) => x.outcome).join() === "settled" && addsUp(st), "a payment has one row, with what became of it, and both answers are in the counts");
  fac.verify = "invalid_exact_evm_payload_signature";
  const v = await s.ask("/a", paid(await s.sign("/a")));
  ok(v.status === 402 && /signature does not match/.test(v.body.payment.reason) && v.headers.get("payment-required"), "a payment the check refuses gives its reason too");
  fac.verify = "ok";
  ok(/gave no reason/.test(plainRefusal("")) && /refused it \(odd_code\)/.test(plainRefusal("odd_code")), "a code it does not know is shown as it is");
}

// ---- 8. The wait the 503 names is true -------------------------------------------------------
{
  const realNow = Date.now;
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  try {
    for (const how of ["hang", "land-then-hang"]) {
      const s = await site();
      const h = await s.sign("/a");
      fac.settle = how; fac.held.length = 0; fac.repeat = "refuse"; fac.calls.settle = 0;
      let r = await s.ask("/a", paid(h));
      ok(r.status === 503 && r.headers.get("retry-after") === "30" && r.body.charged === "unknown", `${how}: a settlement that hangs is a 503 that names 30 seconds`);
      ahead += 12_000;
      r = await s.ask("/a", paid(h));
      const left = Number(r.headers.get("retry-after"));
      ok(r.status === 503 && left >= 15 && left <= 18 && r.body.retryAfterSeconds === left && r.body.message.includes(`${left} seconds`) && fac.calls.settle === 1, `${how}: one that comes back early is told what is left of it, and nothing is settled again (${left})`);
      fac.settle = "ok";
      ahead += left * 1000;
      r = await s.ask("/a", paid(h));
      ok(r.status === 200 && r.headers.get("x-tollbooth-paid") === "x402", `${how}: at the time it was told, with the service back, the client has its page (${r.status} ${r.text.slice(0, 200)})`);
      const n = fac.used.size;
      fac.held.forEach((f) => f());
      await pause(50);
      ok(fac.used.size === n && (await s.ask("/a", paid(h))).status === 402 && s.gate.payments().length === 1 && s.gate.stats().x402Paid === 1, `${how}: the first settlement ending late changes nothing: one transfer, one page sent, one row`);
      ok(addsUp(s.gate.stats()), "the counts add up");
    }
  } finally { Date.now = realNow; }
}

// ---- 4. Every request is counted once, in one part ----------------------------------------------
{
  let seed = 20260102;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 12) % n; };
  const ua = [BOT, "ClaudeBot/1.0", "PerplexityBot/1.0"];
  for (const observe of [true, false]) {
    fac.repeat = "same"; fac.verify = fac.settle = "ok";
    const s = await site({ observe });
    let sent = 0;
    const kept = [];
    for (let round = 0; round < 25; round++) {
      fac.verify = ["ok", "ok", "ok", "insufficient_funds", "drop"][rnd(5)];
      fac.settle = ["ok", "ok", "ok", "insufficient_funds", "drop"][rnd(5)];
      s.own.status = [200, 200, 200, 404, 500][rnd(5)];
      await Promise.all(Array.from({ length: 8 }, async () => {
        const path = `/p${rnd(5)}`, agent = { "user-agent": ua[rnd(3)] };
        sent++;
        switch (rnd(8)) {
          case 0: return s.ask(path, { "user-agent": PERSON, accept: "text/html" });
          case 1: return s.ask("/robots.txt", agent);
          case 2: return s.ask(path, agent);
          case 3: { sent++; const r = await s.ask(path, agent); const p = r.body?.proofOfWork; return s.ask(path, { ...agent, "x-pow-solution": p ? `${p.token}:${solve(p)}` : "x:1" }); }
          case 4: return s.hangUp(path, { ...agent, ...paid(payment(TERMS)) }, { ms: 1 + rnd(12) });
          case 5: return s.ask(path, { ...agent, "payment-signature": "junk" });
          case 6: if (kept.length) return s.ask(path, { ...agent, ...paid(kept[rnd(kept.length)]) }); // a payment sent before
          // falls through
          default: { const h = payment(TERMS); kept.push(h); return Promise.all([s.ask(path, { ...agent, ...paid(h) }), ...(rnd(2) ? [sent++, s.ask(path, { ...agent, ...paid(h) })].slice(1) : [])]); }
        }
      }));
    }
    const st = await until(() => { const x = s.gate.stats(); return addsUp(x) && x; }) || s.gate.stats();
    ok(addsUp(st) && st.requests <= sent && st.requests > sent * 0.9, `${observe ? "watching" : "charging"}: ${st.requests} requests of every kind, each in one part (${REQUEST_PARTS.map((k) => `${k} ${st[k]}`).join(", ")}, uncounted ${st.uncounted})`);
    for (const [name, n] of Object.entries(st.agents.charged)) ok(Object.values(st.agents.split[name]).reduce((a, b) => a + b, 0) === n, `${name}: its parts sum to its ${n} requests (${JSON.stringify(st.agents.split[name])})`);
    const day = Object.values(st.agents.days)[0];
    ok(Object.entries(st.agents.charged).every(([name, n]) => Object.values(day[name]).reduce((a, b) => a + b, 0) === n), "and so do the day's");
    ok(observe ? st.wouldCharge > 0 && st.charged === 0 && st.paidServed === 0 : st.paidServed > 0 && st.paymentRefused > 0 && st.paymentReused > 0 && st.paymentNotTaken > 0 && st.powSolved > 0, "the mix had every kind in it");
    ok(Object.keys(st.agents.paid).every((n) => st.agents.split[n]), "who paid is there");
    const open = JSON.stringify(publicStats(st));
    ok(!/"(paid|notServed)":/.test(JSON.stringify(publicStats(st).agents)) && !/"alert"/.test(open), "a public page does not say who paid, or tried to");
  }
  fac.verify = fac.settle = "ok";
  // A file of an earlier version, and one written now.
  const file = join(dir, "old.json");
  writeFileSync(file, JSON.stringify({ v: 1, counters: { since: "2026-01-01T00:00:00.000Z", requests: 9, charged: 5, freeAllowed: 2 }, agents: { charged: { GPTBot: 7 }, paid: { GPTBot: 1 } } }));
  const old = createTollbooth({ statsFile: file, powDifficulty: 6 }).stats();
  ok(old.requests === 9 && old.agents.charged.GPTBot === 7 && old.uncounted === 7 && old.paidServed === 0 && JSON.stringify(old.agents.split) === "{}", "a stats file of an earlier version loads, and what it did not sort is shown as such");
  const now = await site({ statsFile: file });
  await now.ask("/a"); await now.gate.flush();
  const back = createTollbooth({ statsFile: file, powDifficulty: 6 }).stats();
  ok(back.agents.split.GPTBot.asked === 1 && back.agents.charged.GPTBot === 8 && Object.values(back.agents.days)[0].GPTBot.asked === 1, "the new counts come back from the file, counted once");
}

// ---- 10. History by day, and an alert ---------------------------------------------------------------
{
  const t = createAgentTally();
  for (let d = 1; d <= 30; d++) for (let i = 0; i < 60; i++) t.addDay(`2026-01-${String(d).padStart(2, "0")}`, `Agent${i}`, "asked", 1);
  const { days } = t.snapshot();
  ok(Object.keys(days).length === DAYS_KEPT && Object.keys(days)[0] === "2026-01-30" && Object.keys(days["2026-01-30"]).length === DAY_NAMES + 1 && days["2026-01-30"]["(others)"].asked === 20, "the history is the last 14 days, 40 names a day and the rest together");
  t.addDay("__proto__", "x", "asked", 1); t.addDay("2026-01-30", "x", "__proto__", 1);
  ok(!("__proto__" in Object.fromEntries(Object.entries(t.snapshot().days))) || Object.keys(t.snapshot().days).length === DAYS_KEPT, "a day that is no day is not kept");
  const kv = new Map();
  const store = { put: async (k, v) => { kv.set(k, v); }, get: async (k) => kv.get(k), list: async () => ({ keys: [...kv.keys()].map((name) => ({ name })), list_complete: true }) };
  const sink = kvStatsSink(store);
  const gate = createEdgeTollbooth({ secret: SECRET, statsSink: sink, powDifficulty: 6 });
  await gate(new Request("https://site.example/a", { headers: { "user-agent": BOT } })); await gate.flush();
  for (const [k, v] of kv) kv.set(k, JSON.stringify({ ...JSON.parse(v), _ts: Date.parse("2026-01-05T10:00:00Z") }));
  await gate(new Request("https://site.example/robots.txt", { headers: { "user-agent": BOT } })); await gate.flush();
  const snap = await gate.snapshot();
  ok(snap.agents.days["2026-01-05"].GPTBot.asked === 1 && Object.keys(snap.agents.days).length === 2 && snap.agents.split.GPTBot.freeFile === 1 && snap.requests === 2 && snap.uncounted === 0, "a KV store's records are read back under the day they were written");

  const said = [], hooks = [];
  const HOOK = await listen((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { hooks.push({ url: req.url, body: JSON.parse(b) }); res.end("ok"); }); });
  const s = await site({ onPaymentAlert: (a) => { said.push(a); throw new Error("an owner's mistake"); }, alertWebhook: `${HOOK}/hook-key-123` });
  fac.settle = "insufficient_funds"; log.length = 0;
  for (let i = 0; i < 4; i++) await s.ask("/a", paid(await s.sign("/a")));
  ok(s.gate.stats().alert === null && said.length === 0, "four failed payments raise nothing");
  for (let i = 0; i < 3; i++) await s.ask("/a", paid(await s.sign("/a")));
  await until(() => hooks.length);
  const st = s.gate.stats();
  ok(st.alert.failures === 7 && /7 payment attempts in a row/.test(st.alert.text) && /insufficient_funds/.test(st.alert.text), `the fifth in a row does (${st.alert.text})`);
  ok(log.filter((l) => /PAYMENTS ARE FAILING/.test(l)).length === 1 && said.length === 1 && hooks.length === 1 && hooks[0].body.failures === 5 && hooks[0].body.text, "one line in the log, one call, one webhook");
  ok(!log.join().includes("hook-key-123") && !JSON.stringify(hooks).includes("0x5290"), "the webhook's address is not logged, and no wallet is sent");
  fac.settle = "ok";
  await s.ask("/a", paid(await s.sign("/a")));
  ok(s.gate.stats().alert === null && log.some((l) => /payments work again/.test(l)), "a payment that works ends it");
  const used = await s.sign("/a"); for (let i = 0; i < 8; i++) await s.ask("/a", paid(used));
  ok(s.gate.stats().alert === null, "a used payment sent again and again is not a failure");
  let clock = 0; const told = [];
  const a = createPaymentAlert({ onAlert: (x) => told.push(x), now: () => clock });
  for (let i = 0; i < 100; i++) { a.fail("page", "x"); clock += 60_000; }
  ok(told.length === 2, `it is told at most once an hour (${told.length} in 100 minutes)`);
  let threw = ""; try { createTollbooth({ alertWebhook: "hooks.example" }); } catch (e) { threw = e.message; }
  ok(/alertWebhook/.test(threw), "a webhook that is no address is refused at start");
}

// ---- The dashboard shows all of it, and sums ---------------------------------------------------------
{
  const { requestsHtml, agentsHtml, daysHtml, alertHtml, dashboardHtml } = await import("../tollbooth/dashboard.js");
  const st = { requests: 10, freeAllowed: 3, asked: 4, paidServed: 1, paymentRefused: 1, uncounted: 1, agents: { charged: { GPTBot: 7 }, split: { GPTBot: { watched: 1, asked: 4, paid: 1 } }, days: { "2026-01-02": { GPTBot: { asked: 4 }, "<b>x": { free: 2 } } }, paid: { GPTBot: 1 } } };
  const cells = (html) => [...html.matchAll(/<td class="n">(?:<strong>)?(\d+)/g)].map((m) => Number(m[1]));
  const all = cells(requestsHtml(st));
  ok(all.at(-1) === 10 && all.slice(0, -1).reduce((a, b) => a + b, 0) === 10, `the request rows sum to the total (${all.join()})`);
  const row = cells(agentsHtml(st.agents).split("</table>")[0]);
  ok(row.join() === "7,1,4,1,1", `an agent's row: total, watched, told to pay, paid, earlier (${row.join()})`);
  const pub = publicStats(st), open = agentsHtml(pub.agents);
  ok(!/got the page|no page/.test(open.split("</table>")[0]) && /private page only/.test(open), "a public page leaves the paid columns out");
  const days = daysHtml(st.agents);
  ok(days.includes("2026-01-02") && !days.includes("<b>x") && daysHtml({}) === "", "the day table names its agents, escaped");
  ok(alertHtml({ text: "<i>5" }).includes("&#60;i&#62;5") && alertHtml(null) === "", "the alert banner is escaped, and absent when there is none");
  const page = dashboardHtml();
  new Function(page.split("<script>")[1].split("</script>")[0].replace(/bindWindows\(\);\s*initProbes\(\);[\s\S]*$/, "")); // it parses
  ok(["function partsTable(", "function daysHtml(", "function requestsHtml(", "function alertHtml(", 'id="days"', 'id="alert"', 'id="requests"'].every((x) => page.includes(x)), "the page carries them");
}

// ---- The edge gate: the same rules as far as it can see ------------------------------------------------
{
  let calls = 0, verdict = true;
  const claims = new Set();
  const store = { claim: async (k) => { if (claims.has(k)) return false; claims.add(k); return true; } };
  const make = (more = {}) => createEdgeTollbooth({ secret: SECRET, payTo: PAYTO, powDifficulty: 6, store, verifyTimeoutMs: 200, verifyX402: async () => { calls++; await pause(10); if (verdict === "hang") await new Promise(() => {}); return verdict; }, ...more });
  const g = make(), other = make();
  const req = (path, h, more = {}) => new Request(`https://site.example${path}`, { headers: { "user-agent": BOT, ...h }, ...more });
  const h = payment(TERMS);
  const got = await Promise.all(Array.from({ length: 10 }, () => g(req("/a", paid(h)))));
  ok(got.filter((r) => r === null).length === 1 && calls === 1 && got.filter((r) => r?.status === 402).length === 9, `edge: ten copies, one page, one check (${got.map((r) => r?.status ?? 200).join()})`);
  const again = await g(req("/b", { "x-payment": h }));
  ok(again.status === 402 && /already paid for a page/.test((await again.json()).payment.reason), "edge: nor does it buy another page");
  ok((await other(req("/a", paid(h)))).status === 402, "edge: nor on another isolate, with a shared store");
  const gone = new AbortController();
  const cut = payment(TERMS);
  ok((await g(req("/a", paid(cut), { signal: gone.signal }))) === null, "control: served");
  gone.abort(); await pause(5);
  ok((await g(req("/a", paid(cut)))) === null && (await g(req("/a", paid(cut)))).status === 402, "edge: where the runtime says the client was cut off, it gets the page once more");
  verdict = false;
  const no = payment(TERMS), r = await g(req("/a", paid(no)));
  verdict = true;
  ok(r.status === 402 && (await r.json()).payment.charged === "unknown" && (await g(req("/a", paid(no)))) === null, "edge: a refused payment may be tried again");
  verdict = "hang";
  const slow = payment(TERMS), realNow = Date.now;
  const u = await g(req("/a", paid(slow)));
  ok(u.status === 503 && u.headers.get("retry-after") === "30", "edge: no answer is a 503");
  verdict = true; Date.now = () => realNow() + 30_000;
  try { ok((await g(req("/a", paid(slow)))) === null, "edge: at the time it was told, it is asked again and served"); } finally { Date.now = realNow; }
  const st = g.stats();
  ok(addsUp(st) && st.outcomeUnknown === 1 && st.outcomeResolved === 1 && Object.values(st.agents.split.GPTBot).reduce((a, b) => a + b, 0) === st.requests, `edge: the counts add up (${REQUEST_PARTS.map((k) => st[k]).join()})`);
}

console.log(`\n${pass} passed`);
done(0);
