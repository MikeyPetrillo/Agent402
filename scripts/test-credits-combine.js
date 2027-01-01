// Two prepaid balances combined into one (src/credits-combine.js, src/credits.js
// combineBalances, the balance page): the shared cases on the file store, a
// stop after every file write, the record a previous build reads, the route
// (own page only, own account only, a fresh sign-in, plan then confirm), a call
// sent again with the old key after the combine, and the page's own form.
// Offline: a stubbed Stripe, mail captured. The database half is
// scripts/test-credits-combine-pg.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { JSDOM } from "jsdom";
import { waitUntil } from "./lib/wait-until.js";
import { combineCases, stripeStub, EMAIL } from "./lib/credits-combine-cases.js";

const DIR = mkdtempSync(join(tmpdir(), "credits-combine-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
process.env.CREDITS_SALES = "on";
looseCreditsChecks();
const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");
const { createCreditsAccount, mountCreditsAccount, accountSecretFrom, buildCombinedEmail, ACCOUNT_COOKIE, NEW_KEY_FRESH_SIGN_IN_MS } = await import("../src/credits-account.js");
const { creditsAccountPage } = await import("../src/credits-account-page.js");
const { walletFinalStays, keyRefundAnswer } = await import("../src/credits-sales.js");
const { buildKeyOnPageEmail } = await import("../src/credits-key-notice.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createLimiter } = await import("../src/rate-limit.js");
const { createIdempotency } = await import("../src/idempotency.js");
const { stampUsed, unspentCapCents, giveBackUsed, taxMismatch } = await import("../src/credits-combine.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const clock = { at: Date.parse("2026-12-01T12:00:00Z") };
const S = stripeStub(CREDIT_PACKS);
const make = (hooks = {}) => createCredits({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock.at, ...hooks });
const file = (key) => JSON.parse(readFileSync(join(DIR, `k_${hashKey(key)}.json`), "utf8"));

// ---- each payment's own unspent part ------------------------------------------
{
  const pays = stampUsed([{ cents: 2000 }, { cents: 1000, creditCents: 2000 }, { cents: 500, refundedCents: 200 }], 12_345_678);
  ok(pays.map((p) => p.usedMicro).join() === "20000000,10654322,0", `the balance is counted against the newest payment first (${pays.map((p) => p.usedMicro)})`);
  ok(pays.map(unspentCapCents).join() === "0,935,300" && unspentCapCents({ cents: 5 }) === Infinity, "an unspent part is rounded up to the cent, and a payment never combined has no cap");
  ok(stampUsed(pays, 12_345_678).every((p, i) => p.usedMicro === pays[i].usedMicro), "stamping again changes nothing");
  const rec = { keyId: "k", payments: pays.map((p, i) => ({ ...p, ...(i === 1 ? { from: "s" } : {}) })) };
  giveBackUsed(rec, 1_000_000, "s");
  ok(rec.payments.map((p) => p.usedMicro).join() === "20000000,9654322,0", "a repaid call is given back to the balance it was charged to");
}

const { cr, buy, spend, bal } = await combineCases({ open: async (h) => make(h), ok, clock, S, readRec: async (_c, key) => file(key), ended: "file" });

// ---- a stop after each write, then a restart ------------------------------------
for (const [step, moved] of [["marked", false], ["moved", true], ["kept", true]]) {
  for (const how of ["restart", "next use"]) {
    const email = `${step}${how.length}@example.com`, A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
    await spend(A.key, 1);
    cr._combineCrashAt(step);
    let threw = false;
    try { await cr.combineBalances(A.keyId, B.keyId, email); } catch { threw = true; }
    const onDisk = (file(A.key).balanceMicro + file(B.key).balanceMicro) / 1e6;
    const c = how === "restart" ? make() : cr;
    const call = c.authorize(A.key, 1); // the kept balance's next use ends what was left
    if (call.ok) c.settle(call.hash, call.heldMicro, "whois");
    const a = file(A.key), b = file(B.key);
    ok(threw && onDisk <= 39 && call.ok && a.balanceMicro + b.balanceMicro === 38_000_000 && (b.balanceMicro === 0) === moved && !a.combineIn, `stopped after "${step}", then ${how}: ${moved ? "the combine is finished" : "nothing moved"} and the money is there once`);
    const r = await c.combineBalances(A.keyId, B.keyId, email);
    ok(r.status === "combined" && Boolean(r.already) === moved && file(A.key).balanceMicro === 38_000_000, "sent again, it ends combined once");
    if (how === "restart") { make(); ok(!file(B.key).combineOut && !/combineIn/.test(JSON.stringify(file(A.key))), "no copy of the kept record is left behind"); }
  }
}
// ---- a payment event after a stop, with no restart and no use of the balance -----------
// The payment is on neither record then: the event ends the combine and lands.
{
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_offline";
  const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
  const { createCardReversalHooks } = await import("../src/card-reversal-hooks.js");
  const charge = (pi) => ({ id: `ch_${pi}`, object: "charge", payment_intent: pi, amount: S.charges[pi].amount, amount_refunded: S.charges[pi].amount_refunded, refunded: false });
  const stripe = { ...S.stripe, charges: { retrieve: async (id) => charge(id.slice(3)) }, invoicePayments: { list: async () => ({ object: "list", data: [], has_more: false }) }, webhooks: { constructEvent: (b) => JSON.parse(b) } };
  const subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: join(DIR, "subs.json"), onFraudWarning: (pi, o) => cr.fraudWarning(pi, o), ...createCardReversalHooks({ markCardChargeReversed: async () => {}, markCardDisputeClosed: async () => {}, credits: () => cr, log: () => {} }) });
  await subs.ready();
  const send = (id, type, object) => subs.handleWebhook(JSON.stringify({ id, type, created: 1, data: { object } }), "x").then(() => 200, (e) => e.statusCode || 500);
  const events = {
    refund: { type: "charge.refunded", object: (b) => { S.charges[b.pi].amount_refunded = 500; return charge(b.pi); }, want: (a) => a.balanceMicro === 35_000_000 && a.disabled !== true },
    dispute: { type: "charge.dispute.created", object: (b) => ({ id: `dp_${b.id}`, payment_intent: b.pi, amount: 2000, currency: "usd", status: "needs_response" }), want: (a) => a.balanceMicro === 40_000_000 && a.disabled === true && a.disabledReason === "disputed" },
    "fraud warning": { type: "radar.early_fraud_warning.created", object: (b) => ({ id: `issfr_${b.id}`, payment_intent: b.pi }), want: (a) => a.balanceMicro === 40_000_000 && a.disabled === true && a.disabledReason === "fraud-warning" && a.fraudWarnings.length === 1 },
  };
  for (const [name, e] of Object.entries(events)) for (const which of ["moved", "kept"]) {
    const email = `ev${name.length}${which}@example.com`, A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
    cr._combineCrashAt("moved");
    await cr.combineBalances(A.keyId, B.keyId, email).catch(() => {});
    const paid = which === "moved" ? B : A, nowhere = ![A, B].some((x) => file(x.key).paymentIntents.includes(B.pi));
    const object = e.object(paid), code = await send(`evt_${paid.id}`, e.type, object), a = file(A.key), b = file(B.key);
    ok(nowhere && code === 200 && e.want(a) && !a.combineIn && b.balanceMicro === 0 && a.paymentIntents.length === 2, `a ${name} on the ${which} balance's payment, after a stop at "moved" and before a restart, lands on the kept balance (${code}, ${a.balanceMicro}, ${a.disabledReason || "on"})`);
    await send(`evt_${paid.id}_new`, e.type, object);
    ok(e.want(file(A.key)), `the same ${name} again moves nothing more`);
  }
  // A combine that cannot be ended decides nothing: the event is asked for again, and lands once it can.
  const email = "unread@example.com", A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
  cr._combineCrashAt("moved");
  await cr.combineBalances(A.keyId, B.keyId, email).catch(() => {});
  const path = join(DIR, `k_${hashKey(B.key)}.json`), body = readFileSync(path, "utf8"), object = events.refund.object(B);
  writeFileSync(path, "{");
  const first = await send("evt_unread", "charge.refunded", object);
  writeFileSync(path, body);
  const second = await send("evt_unread", "charge.refunded", object);
  ok(first === 503 && second === 200 && events.refund.want(file(A.key)), `with the closed record unreadable the refund is answered 503, and lands when it is read (${first}, ${second})`);
  ok(cr.disableByPaymentIntent("pi_nobody", "refunded", { amountRefundedCents: 5 }) === null, "a payment no balance holds is still answered so");
}
// ---- wallet-bought credit, and tax collected at the sale -------------------------
{
  const email = "wallet@example.com", A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
  await spend(B.key, 5);
  const edit = (key, more) => writeFileSync(join(DIR, `k_${hashKey(key)}.json`), JSON.stringify({ ...file(key), ...more }));
  edit(B.key, { payments: [{ rail: "mpp-tempo", tx: "0x1", session: "cp_1", cents: 2000, at: clock.at, kind: "topup" }], paymentIntents: [] });
  const plan = await cr.combineBalances(A.keyId, B.keyId, email, { plan: true });
  await cr.combineBalances(A.keyId, B.keyId, email);
  await spend(A.key, 1);
  const r = await cr.requestRefundFor(A.keyId, email);
  const mail0 = buildCombinedEmail({ keepId: "a", moveId: "b", movedUsd: 15, balanceUsd: 35, finalUsd: 15, accountUrl: "u" }).text;
  const mailHeld = buildCombinedEmail({ keepId: "a", moveId: "b", movedUsd: 0.999, balanceUsd: 1.996, accountUrl: "u" }).text;
  ok(/\(\$0\.99\) was combined/.test(mailHeld) && /now holds \$1\.99\./.test(mailHeld) && !/\$2\.00|\$1\.00/.test(mailHeld) && /now holds \$4\.35\./.test(buildCombinedEmail({ keepId: "a", moveId: "b", movedUsd: 0.29, balanceUsd: 4.35, accountUrl: "u" }).text), "the email never states more than a balance holds: $1.996 reads $1.99, and $4.35 stays $4.35");
  const mailFinal = buildCombinedEmail({ keepId: "a", moveId: "b", movedUsd: 1, balanceUsd: 1.996, finalUsd: 1.996, accountUrl: "u" }).text;
  ok(/now holds \$1\.99\./.test(mailFinal) && /\$1\.99 of the balance was bought from a wallet/.test(mailFinal) && !/\$2\.00/.test(mailFinal), "the part bought from a wallet is rounded down too: $1.996 of a $1.996 balance reads $1.99, never $2.00 of $1.99");
  ok(plan.finalUsd === 15 && /\$15\.00 of the balance was bought from a wallet: that part is final/.test(mail0) && !/from a wallet/.test(buildCombinedEmail({ keepId: "a", moveId: "b", movedUsd: 15, balanceUsd: 35, accountUrl: "u" }).text), "the plan and the email say what of it is final, only when some is");
  ok(r.finalUsd === 15 && S.charges[A.pi].amount_refunded === 1900 && file(A.key).balanceMicro === 15_000_000, `credit a wallet paid for stays final at its own unspent $15; the card gets its $19 (${r.finalUsd}, ${S.charges[A.pi].amount_refunded})`);
  const booked = [], T = make({ onDebit: (d) => booked.push(d) });
  const mail = "tax@example.com", C = await buy("credits-20", { email: mail }), D = await buy("credits-20", { email: mail });
  edit(D.key, { taxAtSale: true, taxCents: 100, taxedMicro: 20_000_000 });
  const late = make(); // reads the files as edited
  await late.combineBalances(C.keyId, D.keyId, mail);
  const pay = async (usd) => { const a = T.authorize(C.key, usd); return T.settle(a.hash, a.heldMicro, "whois"); };
  await pay(15); await pay(10);
  ok(booked.map((d) => `${d.taxStatus}:${d.priceUsd}`).join() === "collected:15,collected:5,null:5" && file(C.key).taxCents === 100 && file(C.key).taxAtSale === undefined, `each credit's tax is counted once: at the sale or at use (${booked.map((d) => `${d.taxStatus}:${d.priceUsd}`)})`);
}
// ---- a mark left behind, and a new key on the balance that would have moved --------
{
  const email = "mark@example.com", A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
  cr._combineCrashAt("marked"); // the closing write failed, and so did taking the mark back
  await cr.combineBalances(A.keyId, B.keyId, email).catch(() => {});
  ok(Boolean(file(A.key).combineIn), "the mark is left on the kept record");
  const k = await cr.issueNewKey(B.keyId, email);
  const c = make(), a = c.authorize(A.key, 1);
  ok(k.status === "issued" && a.ok && !file(A.key).combineIn && c.balance(k.key).balanceUsd === 20, "the other balance's new key does not lock the kept balance: nothing moved, both pay");
  c.release(a.hash, a.heldMicro);
  ok((await c.combineBalances(A.keyId, B.keyId, email)).status === "combined" && file(A.key).balanceMicro === 40_000_000, "and the combine goes through when asked again");
}
// ---- why tax keeps two apart ----------------------------------------------------------
{
  const de = (status, value) => ({ billing: { country: "DE" }, taxIdStatus: status, taxIds: value ? [{ type: "eu_vat", value }] : [] });
  ok(taxMismatch(de("unverified", "DE1"), de("unverified", "DE1")) === "tax_pending" && taxMismatch(de("verified", "DE1"), de("verified", "DE 1")) === null && taxMismatch(de("verified", "DE1"), de("verified", "DE2")) === "tax_id" && taxMismatch(de("none"), { billing: { country: "FR" }, taxIdStatus: "none" }) === "place", "each reason is its own: an unconfirmed number, two numbers, two places");
}
// ---- what a previous build reads -------------------------------------------------
{
  const email = "older@example.com", A = await buy("credits-20", { email }), B = await buy("credits-20", { email });
  await cr.combineBalances(A.keyId, B.keyId, email);
  const a = file(A.key), b = file(B.key);
  ok(a.payments.reduce((s, p) => s + p.cents, 0) * 10_000 === a.loadedMicro && a.paymentIntents.length === 2 && a.disabled !== true, "the kept record is a topped-up balance to a previous build");
  ok(b.disabled === true && b.balanceMicro === 0 && b.loadedMicro === 0 && b.paymentIntents.length === 0 && b.payments.length === 0 && b.sessions.length === 0, "and the closed one a switched-off balance with nothing to spend, refund or count");
}

// ---- the route ---------------------------------------------------------------------
const mails = [];
let account = null;
const web = make({ onCombined: (n) => { void account?.sendCombinedNotice(n); } });
account = createCreditsAccount({ credits: web, baseUrl: "https://agent402.tools", secret: accountSecretFrom({ SPONSORED_TOKEN_SECRET: "s".repeat(40) }), sendEmail: async (m) => { mails.push(m); return true; }, store: createJsonDocument({ name: "credits-combine-test", dir: DIR }), ipLimiter: createLimiter({ perMin: 1000, perHour: 1000 }), emailLimiter: createLimiter({ perMin: 1000, perHour: 1000 }), now: () => clock.at, log: () => {} });
const app = express();
app.use(express.json());
let U = "";
let runs = 0;
const packs = [{ id: "credits-5", usd: 5 }];
let w0 = 0;
const buyHere = async (email) => { const id = `cs_web${++w0}`; const pi = S.paid(id, "credits-20", { email }); return { ...(await web.claim(id)), id, pi }; };
mountCreditsAccount(app, { express, account, credits: web, baseUrl: "https://agent402.tools", salesOn: () => true, clientIp: () => "203.0.113.5", writeLimiter: null, packs: () => packs, capUsd: () => 100, page: { account: () => creditsAccountPage("https://agent402.tools", { packs }), verify: () => "", notice: () => "", noticeOff: () => "" } });
app.use(web.gate((m, p) => (p === "/api/whois" ? { priceUsd: 1, slug: "whois" } : null), { keptAnswersFirst: true }));
app.use(createIdempotency({ isCatalogRoute: (req) => req.path === "/api/whois" }));
app.get("/api/whois", (req, res) => { if (!req.creditsSettling) return res.status(402).json({ error: "pay" }); runs++; res.json({ run: runs }); });
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
U = `http://127.0.0.1:${server.address().port}`;
const signIn = async (email) => (await account.redeem(account.signInToken(email))).sid;
const post = async (body, { sid, headers = { "sec-fetch-site": "same-origin" } } = {}) => {
  const r = await fetch(`${U}/credits/account/combine`, { method: "POST", headers: { "content-type": "application/json", ...headers, ...(sid ? { cookie: `${ACCOUNT_COOKIE}=${sid}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
{
  const email = "web@example.com", A = await buyHere(email), B = await buyHere(email);
  const sid = await signIn(email), stranger = await signIn("other@example.com"), pair = { keep: A.keyId, move: B.keyId };
  ok((await post({ ...pair, confirm: true })).status === 401, "signed out, it is refused");
  ok((await post({ ...pair, confirm: true }, { sid, headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" } })).status === 403, "a request from another site is refused");
  const theirs = await post({ ...pair, confirm: true }, { sid: stranger }), none = await post({ keep: "0123456789ab", move: "ba9876543210", confirm: true }, { sid: stranger });
  ok(theirs.status === 404 && JSON.stringify(theirs.j) === JSON.stringify(none.j), "another account's balances answer as ones that do not exist");
  ok((await post({ keep: ["x"], move: { a: 1 }, confirm: true }, { sid })).status === 404, "junk ids are refused");
  const plan = await post(pair, { sid });
  ok(plan.status === 200 && plan.j.status === "ready" && web.balance(A.key).balanceUsd === 20, "without confirm it says what would change and moves nothing");
  ok((await post({ ...pair, confirm: "true" }, { sid })).j.status === "ready", "only a plain true confirms");
  clock.at += NEW_KEY_FRESH_SIGN_IN_MS + 1000;
  const stale = await post({ ...pair, confirm: true }, { sid });
  ok(stale.status === 403 && stale.j.status === "sign_in_again" && /Nothing changed/.test(stale.j.error), "an old sign-in is asked for a new code first");
  const sid2 = await signIn(email);
  // A paid call with the old key, just before.
  const call = (key, idem) => fetch(`${U}/api/whois`, { headers: { authorization: `Bearer ${key}`, ...(idem ? { "idempotency-key": idem } : {}) } });
  const first = await call(B.key, "order-0000000000000001"), body1 = await first.json();
  await waitUntil(async () => file(B.key).balanceMicro === 19_000_000 && !file(B.key).heldMicro);
  const did = await Promise.all([post({ ...pair, confirm: true }, { sid: sid2 }), post({ ...pair, confirm: true }, { sid: sid2 })]);
  ok(did.every((r) => r.status === 200 && r.j.status === "combined" && /\$19\.00 moved/.test(r.j.message)) && web.balance(A.key).balanceUsd === 39, `a double press answers done twice and moves once ("${did[0].j.message}")`);
  await waitUntil(() => mails.length > 0);
  ok(mails.length === 1 && mails[0].to === email && mails[0].text.includes(A.keyId) && mails[0].text.includes(B.keyId) && !/a402_/.test(mails[0].text), "one email says which key stopped, with no key in it");
  const again = await call(B.key, "order-0000000000000001"), body2 = await again.json();
  ok(first.status === 200 && again.status === 200 && body2.run === body1.run && runs === 1 && web.balance(A.key).balanceUsd === 39, "the same call sent again with the old key gets its kept answer, with no second run or charge");
  const late = await call(B.key, "order-0000000000000002"), lj = await late.json(), bare = await call(B.key);
  const rv = await fetch(`${U}/credits/account/revoke`, { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: `${ACCOUNT_COOKIE}=${sid2}` }, body: JSON.stringify({ key: B.keyId }) }), rvj = await rv.json();
  ok(rv.status === 409 && rvj.error.includes(A.keyId) && web.balance(A.key).disabled === false, `revoking the combined id answers 409 and names the kept balance ("${rvj.error}")`);
  ok(late.status === 402 && bare.status === 402 && lj.reason === "combined" && lj.combinedInto === A.keyId && lj.charged === false && lj.error.includes(A.keyId) && /combined/.test(lj.error) && runs === 1, `a new call with the old key says why it stopped ("${lj.error}")`);
  ok((await call(A.key)).status === 200, "the kept key pays");
}

// ---- what the answer says a balance holds: cut to cents, as the email says it ----
{
  const email = "cents@example.com", A = await buyHere(email), B = await buyHere(email), sid = await signIn(email);
  for (const [k, micro] of [[A.key, 997_000], [B.key, 999_000]]) writeFileSync(join(DIR, `k_${hashKey(k)}.json`), JSON.stringify({ ...file(k), balanceMicro: micro }));
  const from = mails.length, pair = { keep: A.keyId, move: B.keyId };
  const plan = (await post(pair, { sid })).j, did = (await post({ ...pair, confirm: true }, { sid })).j;
  await waitUntil(() => mails.length > from);
  ok(plan.balanceUsd === 1.996 && plan.message === "$0.99 will move, and the balance you keep will hold $1.99.", `the plan never states more than a balance holds ("${plan.message || plan.error}")`);
  ok(did.balanceUsd === 1.996 && /^\$0\.99 moved\. The balance you kept holds \$1\.99, /.test(did.message) && /\(\$0\.99\) was combined/.test(mails[from]?.text) && /now holds \$1\.99\./.test(mails[from]?.text), `the answer and the email state the same figures ("${did.message || did.error}")`);
  const stays = [walletFinalStays(1.996), keyRefundAnswer({ status: "wallet_final", keyId: "k", finalUsd: 1.996 }).body.message, buildKeyOnPageEmail({ keyId: "k", balanceUsd: 1.996, baseUrl: "u" }).text];
  ok(stays.every((t) => t.includes("$1.99") && !t.includes("$2.00")) && walletFinalStays(4.35).startsWith("$4.35 "), "so do the part that stays after a refund and the email on how to get a key");
}

// ---- the page's own form ---------------------------------------------------------------
{
  const email = "page@example.com", A = await buyHere(email), B = await buyHere(email);
  await web.setLimits(A.keyId, email, { dailyUsd: 3, blockedCategories: ["ai"], askAboveUsd: 0.5 });
  const sid = await signIn(email);
  const src = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  const openPage = async () => {
    const dom = new JSDOM(creditsAccountPage("https://agent402.tools", { packs }), { url: "https://agent402.tools/credits/account", runScripts: "outside-only", pretendToBeVisual: true });
    const w = dom.window;
    w.scrollTo = () => {}; w.confirm = () => true;
    w.fetch = (path, o = {}) => fetch(U + path, { ...o, headers: { ...(o.headers || {}), "sec-fetch-site": "same-origin", cookie: `${ACCOUNT_COOKIE}=${sid}` } });
    w.eval(src);
    await waitUntil(() => w.document.querySelector(".acct-bal"));
    return w;
  };
  const w = await openPage(), $ = (s) => w.document.querySelector(s), btn = (t) => [...w.document.querySelectorAll("#combine button")].find((x) => x.textContent === t);
  ok($("#combine") && $("#combine-keep").options.length === 2 && $('label[for="combine-keep"]') && $('label[for="combine-move"]') && $("#combine-keep").value !== $("#combine-move").value, "with two open balances the form is there, labeled, with two different ones picked");
  ok($("#buy-to").value === $("#buy-to").options[0].value && $("#buy-to").value !== "", "buying adds to a balance already held unless the buyer picks a separate one");
  $("#combine-keep").value = $("#combine-move").value; $("#combine-keep").dispatchEvent(new w.Event("change"));
  ok($("#combine-keep").value !== $("#combine-move").value, "the same balance cannot be on both sides");
  $("#combine-keep").value = A.keyId; $("#combine-keep").dispatchEvent(new w.Event("change"));
  $("#combine-move").value = B.keyId; $("#combine-move").dispatchEvent(new w.Event("change"));
  btn("Review").click();
  await waitUntil(() => btn("Combine them"));
  const said = $("#combine").textContent;
  ok(/\$20\.00 moves to/.test(said) && /will hold \$40\.00/.test(said) && /stops working at once/.test(said) && /Apps you connected/.test(said) && said.includes("The limits of the balance you keep stay: $3.00 a day, an \"Ask me above\" amount of $0.50 and its May not buy list of tool topics. Limits and the May not buy list set on the other one end, and calls waiting for your approval on either balance end too.") && /cannot undo/.test(said) && /lost to a dispute, its full amount comes off this balance/.test(said) && /issue a new key for that balance first/.test(said) && web.balance(B.key).balanceUsd === 20, "the confirm step says what changes before anything moves");
  ok(w.document.activeElement?.textContent === "Check before you combine", "and takes the focus");
  btn("Combine them").click();
  await waitUntil(() => $(".acct-note")?.textContent.includes("moved"));
  ok(/\$20\.00 moved\. The balance you kept holds \$40\.00/.test($(".acct-note").textContent) && !$("#combine") && web.balance(A.key).balanceUsd === 40, "the result is said, and the form goes once one balance is left");
  const card = $(`.acct-card[data-key="${B.keyId}"]`);
  ok(card && /Combined/.test(card.textContent) && card.textContent.includes(A.keyId) && card.querySelector('a[href*="history.csv"]') && !/Issue a new key/.test(card.textContent), "the closed balance stays listed with its history and says where its money is");
  w.close();
}
// ---- a run from the page charges a balance: the form's two lists name the new amount ----
{
  const email = "ran@example.com", A = await buyHere(email), B = await buyHere(email);
  const sid = await signIn(email);
  const src = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  const dom = new JSDOM(creditsAccountPage("https://agent402.tools", { packs }), { url: "https://agent402.tools/credits/account", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, $ = (s) => [...w.document.querySelectorAll(s)];
  let mounted = null;
  w.scrollTo = () => {};
  w.fetch = (path, o = {}) => fetch(U + path, { ...o, headers: { ...(o.headers || {}), "sec-fetch-site": "same-origin", cookie: `${ACCOUNT_COOKIE}=${sid}` } });
  // The page's run section, held to what the account script asks of it: it is handed the balance and the after-run hook.
  w.a402CreditsStart = { asked: () => "", askedTool: () => "", mount: (root, opts) => { mounted = opts; return null; } };
  w.eval(src);
  await waitUntil(() => w.document.querySelector(".acct-bal"));
  const ran = [A, B].find((x) => x.keyId === mounted?.keyId), other = ran === A ? B : A;
  const names = (id) => $(`#buy-to option, #combine-keep option, #combine-move option`).filter((o) => o.value === id).map((o) => o.textContent);
  ok(ran && names(ran.keyId).length === 3 && names(ran.keyId).every((t) => t.includes("($20.00 left)")), `before a run the three lists name what the balance holds (${names(ran?.keyId)})`);
  const paid = await fetch(`${U}/api/whois`, { headers: { authorization: `Bearer ${ran.key}` } });
  await waitUntil(async () => file(ran.key).balanceMicro === 19_000_000 && !file(ran.key).heldMicro);
  const picked = [w.document.querySelector("#combine-keep").value, w.document.querySelector("#combine-move").value];
  mounted.onRun({});
  await waitUntil(() => w.document.querySelector(`.acct-card[data-key="${ran.keyId}"] .acct-amt`)?.textContent === "$19.00");
  ok(paid.status === 200 && names(ran.keyId).length === 3 && names(ran.keyId).every((t) => t.includes("($19.00 left)") && !t.includes("$20.00")), `after a run charged it, the buy list and both combine lists name the new amount (${names(ran.keyId)})`);
  ok(names(other.keyId).every((t) => t.includes("($20.00 left)")) && w.document.querySelector("#combine-keep").value === picked[0] && w.document.querySelector("#combine-move").value === picked[1], "the other balance's lines and what was picked stay as they were");
  w.close();
}
server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
