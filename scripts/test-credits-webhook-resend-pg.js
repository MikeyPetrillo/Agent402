// A payment event whose credits write hits an ordinary database error, on a
// REAL Postgres and through the real webhook handler (src/stripe-subscriptions.js,
// src/card-reversal-hooks.js): it is answered 503, so Stripe sends it again,
// the delivery sent again applies it once, and neither a third delivery nor
// the same event under a new id moves anything more. The same for a paid
// credits purchase and a paid card report, whose event may be all that starts
// them, also when it is Stripe's read of the session that fails.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { stripeStub } from "./lib/credits-combine-cases.js";
import { serverSource } from "./lib/server-source.js";
import { pushAll } from "./lib/spread-safe.js";
requireTestPg({ label: "test-credits-webhook-resend-pg" });
process.env.CREDITS_SALES = "on";
process.env.STATE_DB_POOL_MAX ||= "20"; // servers that stop here keep their connection
process.env.STRIPE_WEBHOOK_SECRET = "whsec_offline";
looseCreditsChecks();
const sdb = await import("../src/state-db.js");
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
const hooks = await import("../src/card-reversal-hooks.js");
const { createCardReversalHooks } = hooks;
// The claim as server.js hands it on (a build without it swallows the error).
const claimPaidCredits = hooks.claimPaidCredits || ((c, id) => c.claim(id));
const fulfillPaidReport = hooks.fulfillPaidReport || ((h, id) => h.fulfill(id, { fresh: true }));
const { createHumanCheckout } = await import("../src/human-checkout.js");
const { hookStatements } = await import("./lib/pg-statement-hook.js");
const sent = [];
const { waitUntil } = await import("./lib/wait-until.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "credits-resend-pg-"));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const keepAlive = setInterval(() => {}, 1000);
const S = stripeStub(CREDIT_PACKS);
const chargeOf = (pi) => { const c = S.charges[pi]; return { id: `ch_${pi}`, object: "charge", payment_intent: pi, amount: c.amount, amount_refunded: c.amount_refunded, refunded: c.amount_refunded >= c.amount, payment_method_details: { type: "card", card: { fingerprint: c.card } } }; };
Object.assign(S.stripe, {
  charges: { retrieve: async (id) => chargeOf(String(id).slice(3)) },
  invoicePayments: { list: async () => ({ object: "list", data: [], has_more: false }) },
  webhooks: { constructEvent: (b) => JSON.parse(b) },
});
const lines = [];
// Mail is sent for real by both, to a provider that is this file.
Object.assign(process.env, { RESEND_API_KEY: "re_offline", EMAIL_FROM: "tools@example.com" }); delete process.env.ZEPTOMAIL_TOKEN;
const mails = [];
globalThis.fetch = async (_u, o) => { mails.push(JSON.parse(o.body)); return new Response(JSON.stringify({ id: "m" }), { status: 200, headers: { "content-type": "application/json" } }); };
const mailsTo = (email) => mails.filter((m) => [m.to].flat().includes(email)).length;
// Stripe's next reads of a session fail as given.
let reads = null;
const readOptions = [];
const retrieve = S.stripe.checkout.sessions.retrieve;
S.stripe.checkout.sessions.retrieve = async (id, _p, o) => { if (S.sessions[id]?.metadata.credits_pack) readOptions.push(o); if (reads) { if (reads.hang) return new Promise(() => {}); throw Object.assign(new Error(`read of ${id} failed for buyer@example.com`), reads); } return retrieve(id); };
const READ_FAILS = { "no answer": { type: "StripeConnectionError" }, "a 500": { type: "StripeAPIError", statusCode: 500 }, "a rate limit": { type: "StripeRateLimitError", statusCode: 429 }, "a timeout": { code: "ETIMEDOUT" } };
try {
  const loads = [], mailedReceipts = [];
  const credits = createCredits({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, onLoad: (l) => loads.push(l.sessionId), onReceipt: (r) => mailedReceipts.push(r.sessionId) });
  // A statement whose answer is lost: before it runs, or after it landed.
  let drop = null;
  hookStatements(await sdb.stateDb(), async (sql, values, run) => {
    const lost = () => Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
    pushAll(sent, (values || []).filter((v) => typeof v === "string"));
    const hit = drop && drop.left > 0 && drop.re.test(String(sql).trim()) && drop.when(sent, values || []);
    if (!hit) return run();
    drop.left--;
    if (drop.after) await run();
    if (drop.hang) return new Promise(() => {});
    throw lost();
  });
  await credits.ready();
  const made = [], sales = [], delivered = [];
  const hc = createHumanCheckout({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "reports"), log: () => {}, sessionReadWaitMs: 200,
    generate: async (_k, _s, _i, ctx) => { made.push(ctx.buyerKey); return { report: "# R\nbody", title: "t", sources: [], tables: [] }; }, onSale: (s) => sales.push(s.sessionId), onDelivered: (d) => delivered.push(d.sessionId) });
  await hc.ready();
  const subs = createStripeSubscriptions({
    stripe: S.stripe, baseUrl: "https://agent402.tools", storePath: join(DIR, "subs.json"),
    onPaymentSession: (s) => (s.metadata.credits_pack ? claimPaidCredits(credits, s.id, { log: (l) => lines.push(l) }) : fulfillPaidReport(hc, s.id, { log: (l) => lines.push(l) })),
    ...createCardReversalHooks({ markCardChargeReversed: async () => {}, markCardDisputeClosed: async () => {}, credits: () => credits, log: (l) => lines.push(l) }),
  });
  await subs.ready();
  const T = `${sdb.stateDbSchema()}.records`;
  // Every write of a credits record fails, as a full disk or a lost primary makes it.
  // (Switched by a row, not by adding the trigger each time, which would wait on a job still writing.)
  const Q = sdb.stateDbSchema();
  await sdb.stateQuery(`CREATE TABLE ${Q}.refusing (collection text, ids text)`);
  await sdb.stateQuery(`CREATE FUNCTION ${Q}.no_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM ${Q}.refusing r WHERE r.collection = NEW.collection AND NEW.id LIKE r.ids) THEN RAISE EXCEPTION 'no space for buyer@example.com' USING ERRCODE = '53100'; END IF; RETURN NEW; END $$`);
  await sdb.stateQuery(`CREATE TRIGGER no_write BEFORE INSERT OR UPDATE ON ${T} FOR EACH ROW EXECUTE FUNCTION ${Q}.no_write()`);
  const refuse = async (on, collection, ids = "%") => { await sdb.stateQuery(`DELETE FROM ${Q}.refusing`); if (on) await sdb.stateQuery(`INSERT INTO ${Q}.refusing VALUES ($1, $2)`, [collection, ids]); };
  const failing = (on) => refuse(on, "credits");
  let n = 0;
  const send = (id, type, object) => subs.handleWebhook(JSON.stringify({ id, type, created: 1, data: { object } }), "x").then(() => 200, (e) => e.statusCode || 500);
  const buy = async () => { const id = `cs_w${++n}`, email = `w${n}@example.com`, pi = S.paid(id, "credits-20", { email }); return { ...(await credits.claim(id)), id, pi, email }; };
  const bodies = async () => JSON.stringify((await sdb.stateQuery(`SELECT id, body FROM ${T} WHERE collection = 'credits' ORDER BY id`)).rows);
  const state = async (b) => { const x = (await credits.balancesForEmail(b.email)).find((k) => k.keyId === b.keyId); return `${x.balanceUsd}/${x.disabled ? x.disabledReason : "on"}`; };
  const dispute = (b, status) => ({ id: `dp_${b.id}`, object: "dispute", payment_intent: b.pi, charge: `ch_${b.pi}`, amount: 2000, currency: "usd", status });
  const cases = {
    "part refund": { type: "charge.refunded", make: buy, object: (b) => { S.charges[b.pi].amount_refunded = 500; return chargeOf(b.pi); }, before: "20/on", after: "15/on" },
    "whole refund": { type: "charge.refunded", make: buy, object: (b) => { S.charges[b.pi].amount_refunded = 2000; return chargeOf(b.pi); }, before: "20/on", after: "0/refunded" },
    "dispute opened": { type: "charge.dispute.created", make: buy, object: (b) => dispute(b, "needs_response"), before: "20/on", after: "20/disputed" },
    "dispute lost": { type: "charge.dispute.closed", make: async () => { const b = await buy(); await send(`evt_open_${b.id}`, "charge.dispute.created", dispute(b, "needs_response")); return b; }, object: (b) => dispute(b, "lost"), before: "20/disputed", after: "0/disputed" },
    "dispute won": { type: "charge.dispute.closed", make: async () => { const b = await buy(); await send(`evt_open_${b.id}`, "charge.dispute.created", dispute(b, "needs_response")); return b; }, object: (b) => dispute(b, "won"), before: "20/disputed", after: "20/on" },
  };
  for (const [name, c] of Object.entries(cases)) {
    const b = await c.make(), object = c.object(b), id = `evt_${b.id}`, was = await state(b);
    lines.length = 0;
    await failing(true);
    const first = await send(id, c.type, object);
    await failing(false);
    const held = await state(b);
    ok(first === 503 && was === c.before && held === c.before, `${name}: a write the database refuses is answered 503 and moves nothing (${first}, ${was}, ${held})`);
    ok(lines.length === 1 && /\(53100\)/.test(lines[0]) && !lines[0].includes("@") && !lines[0].includes(b.keyId) && !lines[0].includes(b.pi) && !/\$|20\.00/.test(lines[0]), `${name}: one line, with the short code alone (${lines.join(" | ")})`);
    const second = await send(id, c.type, object), now = await state(b);
    ok(second === 200 && now === c.after, `${name}: sent again, it applies (${second}, ${now})`);
    const rows = await bodies();
    const third = await send(id, c.type, object), sameAfterThird = await bodies() === rows;
    const other = await send(`${id}_new`, c.type, object), at = await state(b);
    ok(third === 200 && sameAfterThird && other === 200 && at === c.after, `${name}: a third delivery, and the same event under a new id, move nothing more (${third}, ${other}, ${at})`);
  }
  // The paid session itself: a claim the database refused is made again.
  {
    const id = "cs_wpaid", email = "paid@example.com"; S.paid(id, "credits-20", { email });
    const total = async () => (await credits.balancesForEmail(email)).map((x) => x.balanceUsd).join();
    lines.length = 0;
    await failing(true);
    const first = await send("evt_paid", "checkout.session.completed", S.sessions[id]);
    await failing(false);
    const none = await total();
    ok(first === 503 && none === "" && lines.length === 1 && !lines[0].includes("@"), `a paid purchase the database refuses is answered 503 (${first}, "${none}", ${lines.join(" | ")})`);
    const second = await send("evt_paid", "checkout.session.completed", S.sessions[id]), one = await total();
    const more = [await send("evt_paid", "checkout.session.completed", S.sessions[id]), await send("evt_paid_new", "checkout.session.completed", S.sessions[id])];
    ok(second === 200 && one === "20" && more.join() === "200,200" && await total() === "20", `sent again, it issues one balance, and once only (${second}, ${one}, ${more}, ${await total()})`);
  }
  const count = (xs, id) => xs.filter((x) => String(x).includes(id)).length;
  const event = (id, tag = "") => send(`evt_${id}${tag}`, "checkout.session.completed", S.sessions[id] || { id, mode: "payment", metadata: { credits_pack: "credits-20" } });
  const clean = (l) => l.length === 1 && !/@|\$|cs_/.test(l[0]);
  // Stripe's read of the paid credits session fails.
  for (const [name, how] of Object.entries(READ_FAILS)) {
    const id = `cs_read${++n}`, email = `read${n}@example.com`; S.paid(id, "credits-20", { email });
    const total = async () => (await credits.balancesForEmail(email)).map((x) => x.balanceUsd).join();
    lines.length = 0;
    reads = how; const first = await event(id); reads = null;
    ok(first === 503 && await total() === "" && clean(lines), `a paid purchase whose session read got ${name} is answered 503 (${first}, ${lines.join(" | ")})`);
    const second = await event(id), one = await total();
    const more = [await event(id), await event(id, "_new")];
    await wait(30);
    ok(second === 200 && one === "20" && more.join() === "200,200" && await total() === "20" && mailsTo(email) === 1, `sent again, it issues and mails one key, once only (${second}, ${one}, ${more}, ${mailsTo(email)} mail)`);
  }
  ok(await event("cs_nosuch") === 200 && (await credits.claim("cs_nosuch")).status === "not_found", "a purchase Stripe says does not exist is still not found, and answered 200");
  // A paid card report: Stripe's read fails or hangs, or the database refuses its claim.
  const report = () => { const id = `cs_rep${++n}`, email = `rep${n}@example.com`; S.paid(id, "credits-20", { email }); Object.assign(S.sessions[id], { metadata: { product: "dossier", input: "MSFT" }, amount_total: 200 }); return { id, email }; };
  const failingReports = (on, ids) => refuse(on, "human-checkout", ids);
  const once = async (r, name) => {
    const second = await event(r.id);
    await waitUntil(async () => (await hc.peek(r.id))?.status === "done" && mailsTo(r.email) > 0, { deadlineMs: 4000, stepMs: 25 }).catch(() => {});
    const more = [await event(r.id), await event(r.id, "_new")];
    await wait(60);
    const got = [count(made, r.id), count(sales, r.id), count(delivered, r.id), mailsTo(r.email)].join();
    ok(second === 200 && more.join() === "200,200" && got === "1,1,1,1", `${name}: sent again, one report is made, booked and mailed, once only (${second}, ${more}, ${got})`);
  };
  for (const [name, how] of Object.entries({ ...READ_FAILS, "no answer in time": { hang: true } })) {
    const r = report(); lines.length = 0;
    reads = how; const first = await event(r.id); reads = null;
    ok(first === 503 && count(made, r.id) === 0 && clean(lines), `a paid report whose session read got ${name} is answered 503 (${first}, ${lines.join(" | ")})`);
    await once(r, name);
  }
  {
    const r = report(); lines.length = 0;
    await failingReports(true); const first = await event(r.id); await failingReports(false);
    ok(first === 503 && count(made, r.id) === 0 && clean(lines) && /\(53100\)/.test(lines[0]), `a paid report whose claim the database refuses is answered 503 (${first}, ${lines.join(" | ")})`);
    await once(r, "a refused claim");
  }
  {
    // The claim lands and the in-flight index does not: no job works on it, and no restart would find it.
    const r = report();
    await failingReports(true, "\\_%"); const first = await event(r.id); await failingReports(false);
    const again = await event(r.id);
    ok(first === 503 && again === 503 && count(made, r.id) === 0, `a claim no job works on keeps the event unacknowledged (${first}, ${again})`);
    await sdb.stateQuery(`UPDATE ${T} SET body = jsonb_set(body, '{claimedAt}', to_jsonb($2::bigint)) WHERE collection = 'human-checkout' AND id = $1`, [r.id, Date.now() - 11 * 60_000]);
    await once(r, "once that claim is stale");
  }
  {
    // Many deliveries at once: one report.
    const r = report(), all = await Promise.all(Array.from({ length: 6 }, (_, i) => event(r.id, `_p${i}`)));
    ok(all.every((c) => c === 200 || c === 503) && all.includes(200), `six deliveries at once are each acknowledged or asked again (${all})`);
    await once(r, "six deliveries at once");
  }
  // Only the session index refuses: no balance is left behind by a try that failed, whatever the number of tries.
  const rowsOf = async (email) => (await sdb.stateQuery(`SELECT body FROM ${T} WHERE collection = 'credits' AND id LIKE 'k\\_%' AND body->>'email' = $1`, [email])).rows.map((r) => r.body);
  const buyFor = (tag, meta = {}, o = {}) => { const id = `cs_${tag}${++n}`, email = o.email || `${tag}${n}@example.com`, pi = S.paid(id, "credits-20", { email, meta, ...o }); return { id, email, pi }; };
  {
    const b = buyFor("orphan"), codes = [];
    await refuse(true, "credits", "\\_sessions");
    for (let i = 0; i < 3; i++) codes.push(await event(b.id));
    await refuse(false);
    const left = (await rowsOf(b.email)).length;
    codes.push(await event(b.id));
    const rows = await rowsOf(b.email); await wait(30);
    ok(codes.join() === "503,503,503,200" && left === 0 && rows.length === 1 && rows[0].balanceMicro === 20_000_000 && mailsTo(b.email) === 1, `three tries whose session claim is refused leave no balance, and the fourth issues one (${codes}; ${left} left, then ${rows.length}; ${mailsTo(b.email)} mail)`);
  }
  // A top-up in the same case: nothing is credited until it is claimed, and it is booked once.
  {
    const a = buyFor("top"); await event(a.id);
    const key = (await credits.balancesForEmail(a.email))[0], t = buyFor("topup", { credits_topup: key.keyId, credits_account: a.email }, { email: a.email });
    await refuse(true, "credits", "\\_sessions"); const first = [await event(t.id), await event(t.id)]; await refuse(false);
    const held = (await rowsOf(a.email))[0].balanceMicro, bookedThen = count(loads, t.id);
    const second = await event(t.id), more = [await event(t.id), await event(t.id, "_new")];
    const at = (await rowsOf(a.email))[0].balanceMicro, receipts = mailedReceipts.filter((x) => x === t.id).length;
    ok(first.join() === "503,503" && held === 20_000_000 && bookedThen === 0 && second === 200 && more.join() === "200,200" && at === 40_000_000 && count(loads, t.id) === 1 && receipts === 1, `a top-up whose claim is refused credits nothing, then lands, is booked and receipted once (${first}; ${held / 1e6}; ${second}; ${at / 1e6}; ${count(loads, t.id)} booked, ${receipts} receipt)`);
    // One an earlier build credited and never claimed: booked by the event sent again, credited no further.
    const u = buyFor("half", { credits_topup: key.keyId, credits_account: a.email }, { email: a.email });
    await event(u.id);
    await sdb.stateQuery(`UPDATE ${T} SET body = body - $1::text WHERE collection = 'credits' AND id = '_sessions'`, [u.id]);
    loads.length = 0;
    const again = [await event(u.id, "_a"), await event(u.id, "_b")];
    ok(again.join() === "200,200" && (await rowsOf(a.email))[0].balanceMicro === 60_000_000 && count(loads, u.id) === 1, `one credited before and never claimed is booked once and credited no further (${again}, ${count(loads, u.id)})`);
  }
  // The write lands and only its reply is lost: the purchase goes on, mailed once.
  {
    const b = buyFor("reply");
    drop = { re: /^COMMIT/, after: true, left: 1, when: (seen) => seen.includes(b.id) };
    const code = await event(b.id), hit = drop.left === 0; drop = null; const next = await event(b.id, "_new"); await wait(30);
    ok(hit && code === 200 && next === 200 && (await rowsOf(b.email)).length === 1 && mailsTo(b.email) === 1 && count(loads, b.id) === 1, `a purchase whose commit lands with its reply lost is mailed and booked once (${code}, ${next}, ${mailsTo(b.email)} mail)`);
  }
  // The warned read after the key is issued fails: the key is mailed all the same, and the warning still lands.
  for (const warned of [false, true]) {
    const b = buyFor(warned ? "warned" : "unread"); let reads = 0;
    drop = { re: /SELECT/, left: 99, when: (_s, values) => values.includes("_warned") && ++reads > 1 };
    const first = await event(b.id); drop = null; await wait(30);
    const mailed = mailsTo(b.email);
    if (warned) await sdb.stateQuery(`INSERT INTO ${T} (collection, id, body) VALUES ('credits', '_warned', jsonb_build_object($1::text, '{"at":1}'::jsonb)) ON CONFLICT (collection, id) DO UPDATE SET body = ${T}.body || EXCLUDED.body`, [b.pi]);
    const second = await event(b.id), more = await event(b.id, "_new"); await wait(30);
    const row = (await rowsOf(b.email))[0];
    ok(first === 503 && mailed === 1 && second === 200 && more === 200 && mailsTo(b.email) === 1 && count(loads, b.id) === 1 && (row.disabledReason === "fraud-warning") === warned, `the warned check fails after the key is issued: mailed once at the first delivery${warned ? ", and the warning freezes it on the next" : ""} (${first}, ${mailed}; ${second}, ${more}; ${mailsTo(b.email)} mail, ${row.disabledReason || "on"})`);
  }
  // ---- a server that dies partway ------------------------------------------------
  // The event is held only while it is worked on: a repeat meanwhile is asked
  // for again, and once the hold ran out another server applies it.
  const { shared } = await import("../src/shared-limits.js");
  let skew = 0;
  let noticeThrows = false;
  const givenUp = [], { sendKeyMailGivenUpNotice } = await import("../src/unread-reversal-notice.js");
  const HOLD = 1_500, serverOf = async (dir) => {
    const cr = createCredits({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => Date.now() + skew, onLoad: (l) => loads.push(l.sessionId), onReceipt: (r) => mailedReceipts.push(r.sessionId), onKeyMailGivenUp: (n) => { givenUp.push(n); if (noticeThrows) throw new Error("the notice is away"); return sendKeyMailGivenUpNotice([n], { ours: () => true }); } });
    await cr.ready();
    const h = createHumanCheckout({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "reports"), log: () => {}, generate: async (_k, _s, _i, ctx) => { made.push(ctx.buyerKey); return { report: "# R\nbody", title: "t", sources: [], tables: [] }; }, onSale: (x) => sales.push(x.sessionId), onDelivered: (d) => delivered.push(d.sessionId) });
    await h.ready();
    const w = createStripeSubscriptions({ stripe: S.stripe, baseUrl: "https://agent402.tools", storePath: join(DIR, "subs.json"), eventWorkingMs: HOLD, eventWaitMs: 50, onInvoicePaid: (i) => invoices.push(i.invoiceId),
      onPaymentSession: (x) => (x.metadata.credits_pack ? claimPaidCredits(cr, x.id, { log: () => {} }) : fulfillPaidReport(h, x.id, { log: () => {} })),
      onFraudWarning: (pi, o) => cr.fraudWarning(pi, o), onRefundUpdated: (r) => cr.settleRefund(r),
      ...createCardReversalHooks({ markCardChargeReversed: async () => {}, markCardDisputeClosed: async () => {}, credits: () => cr, log: () => {} }) });
    await w.ready();
    return { cr, w, send: (id, type, object) => w.handleWebhook(JSON.stringify({ id, type, created: 1, data: { object } }), "x").then((r) => (r.duplicate ? "duplicate" : 200), (e) => e.statusCode || 500) };
  };
  const invoices = [];
  // The first server stops before the event is marked finished: `stop` hangs it there.
  const partway = async (id, type, object, { atFinish = true } = {}) => {
    const one = await serverOf(), two = await serverOf(), real = shared.flagSet;
    let hung = false;
    if (atFinish) shared.flagSet = (name, key, until, ...r) => (name === "stripe-event" && key === id && until - Date.now() > 3_600_000 && !hung ? (hung = true, new Promise(() => {})) : real(name, key, until, ...r));
    const first = Promise.race([one.send(id, type, object), wait(400).then(() => "no answer")]);
    const answer = await first, meanwhile = [await one.send(id, type, object), await two.send(id, type, object)];
    shared.flagSet = real;
    return { two, answer, meanwhile, again: async () => { await wait(HOLD); return [await two.send(id, type, object), await two.send(id, type, object)]; } };
  };
  const total = async (email) => (await rowsOf(email)).map((r) => `${r.balanceMicro / 1e6}/${r.disabled ? r.disabledReason : "on"}`).join();
  {
    const opened = async () => { const b = buyFor("die"); await event(b.id); await wait(30); return b; };
    const frozen = async () => { const b = await opened(); await send(`evt_do_${b.id}`, "charge.dispute.created", dispute(b, "needs_response")); return b; };
    // The first server knows it finished the work (a duplicate there); the other cannot, and asks for it again.
    const kinds = {
      "part refund": [opened, "charge.refunded", (b) => { S.charges[b.pi].amount_refunded = 500; return chargeOf(b.pi); }, "15/on"],
      "dispute opened": [opened, "charge.dispute.created", (b) => dispute(b, "needs_response"), "20/disputed"],
      "dispute lost": [frozen, "charge.dispute.closed", (b) => dispute(b, "lost"), "0/disputed"],
      "dispute won": [frozen, "charge.dispute.closed", (b) => dispute(b, "won"), "20/on"],
      "fraud warning": [opened, "radar.early_fraud_warning.created", (b) => ({ id: `issfr_${b.id}`, payment_intent: b.pi }), "20/fraud-warning"],
      "purchase": [async () => buyFor("die"), "checkout.session.completed", (b) => S.sessions[b.id], "20/on"],
    };
    for (const [name, [make, type, objectOf, want]] of Object.entries(kinds)) {
      const b = await make(), object = objectOf(b), id = `evt_die_${b.id}`, p = await partway(id, type, object), again = await p.again();
      await wait(40);
      ok(p.answer === "no answer" && p.meanwhile.join() === "duplicate,503" && again.join() === "200,duplicate" && await total(b.email) === want && count(loads, b.id) === 1 && mailsTo(b.email) === 1, `${name}: a server that stops before finishing the event leaves it to the next, which changes nothing twice (${p.meanwhile}; ${again}; ${await total(b.email)}, ${count(loads, b.id)} booked, ${mailsTo(b.email)} mail)`);
    }
    const r = report(), p = await partway(`evt_die_${r.id}`, "checkout.session.completed", S.sessions[r.id]), again = await p.again(); await wait(60);
    const got = [count(made, r.id), count(sales, r.id), count(delivered, r.id), mailsTo(r.email)].join();
    ok(p.meanwhile.join() === "duplicate,503" && again.join() === "200,duplicate" && got === "1,1,1,1", `paid report: the same (${p.meanwhile}; ${again}; ${got})`);
    const inv = { id: `in_die${++n}`, object: "invoice", subscription: `sub_die${n}`, payment_intent: `pi_die${n}`, amount_paid: 900, customer: "cus_1" };
    const q = await partway(`evt_${inv.id}`, "invoice.paid", inv), after = await q.again();
    ok(q.meanwhile.join() === "duplicate,503" && after.join() === "200,duplicate" && count(invoices, inv.id) === 1, `subscription invoice: the same, booked once (${q.meanwhile}; ${after}; ${count(invoices, inv.id)})`);
  }
  // Subscription records: the same event applied by a second server leaves the same record.
  for (const [type, change, want] of [["customer.subscription.updated", { status: "past_due" }, "past_due"], ["customer.subscription.deleted", { status: "canceled" }, "canceled"]]) {
    const sub = { id: `sub_run${++n}`, customer: "cus_1", metadata: { product: "x" }, ...change }, p = await partway(`evt_${sub.id}`, type, sub), again = await p.again();
    ok(p.meanwhile.join() === "duplicate,503" && again.join() === "200,duplicate" && p.two.w.get(sub.id)?.status === want, `${type}: the same, one record (${p.meanwhile}; ${again}; ${p.two.w.get(sub.id)?.status})`);
  }
  // It stops before anything is saved: nothing is there, and the next delivery issues it.
  {
    const b = buyFor("early"), realRead = S.stripe.checkout.sessions.retrieve; let stopped = false;
    S.stripe.checkout.sessions.retrieve = (...a) => (stopped ? realRead(...a) : (stopped = true, new Promise(() => {})));
    const p = await partway(`evt_${b.id}`, "checkout.session.completed", S.sessions[b.id], { atFinish: false }), then = await total(b.email), again = await p.again(); await wait(40);
    S.stripe.checkout.sessions.retrieve = realRead;
    ok(p.answer === "no answer" && p.meanwhile.join() === "503,503" && then === "" && again.join() === "200,duplicate" && await total(b.email) === "20/on" && mailsTo(b.email) === 1, `a purchase whose server stops before saving it is issued by the next delivery (${p.answer}; ${p.meanwhile}; "${then}"; ${again}; ${await total(b.email)})`);
  }
  // It stops after the balance is saved and before the key is mailed: the buyer is told once how to get a key.
  const lostMail = async (o = {}) => {
    const b = buyFor("nomail");
    drop = { re: /^COMMIT/, after: true, hang: true, left: 1, when: (seen) => seen.includes(b.id) };
    const p = await partway(`evt_${b.id}`, "checkout.session.completed", S.sessions[b.id], { atFinish: false }); drop = null;
    if (o.used) await sdb.stateQuery(`UPDATE ${T} SET body = body || '{"calls":1}' WHERE collection = 'credits' AND body->>'email' = $1`, [b.email]);
    return { b, p };
  };
  {
    const { b, p } = await lostMail(), saved = await total(b.email), young = await p.two.send(`evt_${b.id}_soon`, "checkout.session.completed", S.sessions[b.id]);
    const none = mailsTo(b.email); skew = 11 * 60_000;
    const again = await p.again(), other = await Promise.all([p.two.send(`evt_${b.id}_x`, "checkout.session.completed", S.sessions[b.id]), p.two.send(`evt_${b.id}_y`, "checkout.session.completed", S.sessions[b.id])]);
    skew = 0; const got = mails.filter((m) => [m.to].flat().includes(b.email));
    ok(saved === "20/on" && young === 503 && none === 0 && again.join() === "200,duplicate" && other.join() === "200,200" && got.length === 1 && got[0].subject === "Your Agent402 credits are ready: sign in to get your key" && /\/credits\/account/.test(got[0].text) && !/a402_/.test(got[0].text + got[0].html) && await total(b.email) === "20/on", `a balance saved with its key never mailed: asked again while it is young, then its buyer is told once how to get a key (${saved}; ${young}; ${again}; ${other}; ${got.length} mail)`);
    const { b: c, p: q } = await lostMail(); skew = 11 * 60_000;
    const send0 = globalThis.fetch; globalThis.fetch = async () => new Response("{}", { status: 500 });
    const failed = await q.two.send(`evt_${c.id}_f`, "checkout.session.completed", S.sessions[c.id]); globalThis.fetch = send0;
    const later = await q.two.send(`evt_${c.id}_f`, "checkout.session.completed", S.sessions[c.id]); skew = 0;
    ok(failed === 503 && later === 200 && mailsTo(c.email) === 1, `a mail that could not be sent is tried again (${failed}, ${later}, ${mailsTo(c.email)})`);
    const { b: d, p: r } = await lostMail({ used: true }); skew = 11 * 60_000;
    const used = await r.two.send(`evt_${d.id}_u`, "checkout.session.completed", S.sessions[d.id]); skew = 0;
    ok(used === 200 && mailsTo(d.email) === 0, "a key already in use is mailed nothing");
  }
  // The provider refuses every mail to the buyer (a mistyped address): given up after three tries.
  {
    const good = globalThis.fetch, tried = [], OPS = "Agent402 credits key mail that could not be delivered";
    // Mail to `email` is refused while `refuse()` says so; every try is counted.
    const refusing = (email, refuse) => { globalThis.fetch = async (u, o) => { const m = JSON.parse(o.body); if (![m.to].flat().includes(email)) return good(u, o); tried.push(m.subject); return refuse() ? new Response("{}", { status: 422 }) : good(u, o); }; };
    const about = (m) => m.subject === "Your Agent402 credits are ready: sign in to get your key";
    const bought = async (tag, refuse) => { const b = buyFor(tag), s = await serverOf(); tried.length = 0; refusing(b.email, refuse); const minted = await s.cr.claim(b.id); await wait(60); tried.length = 0; return { b, s, minted, ev: (t) => s.send(`evt_${b.id}_${t}`, "checkout.session.completed", S.sessions[b.id]) }; };
    const opsBefore = mails.filter((m) => m.subject === OPS).length;
    const { b, s, minted, ev } = await bought("refused", () => true); skew = 11 * 60_000;
    const answers = [await ev(1), await ev(2), await ev(3)], triesAt3 = tried.filter((x) => /sign in to get your key/.test(x)).length;
    const later = [await ev(4), await ev(5)], triesAfter = tried.filter((x) => /sign in to get your key/.test(x)).length; skew = 0;
    const rec = (await rowsOf(b.email))[0], ops = mails.filter((m) => m.subject === OPS).slice(opsBefore), opsText = JSON.stringify(ops), mine = givenUp.filter((n) => n.keyId === minted.keyId);
    ok(minted.status === "minted" && answers.join() === "503,503,200" && triesAt3 === 3, `a mail the provider always refuses is tried three times, and the third delivery is answered (${answers}; ${triesAt3} tries)`);
    ok(later.join() === "200,200" && triesAfter === 3 && mailsTo(b.email) === 0 && !rec.keyMailOwed && rec.keyMailRefused === 3, `later deliveries send nothing (${later}; ${triesAfter} tries; refused ${rec.keyMailRefused})`);
    ok(await total(b.email) === "20/on" && (await s.cr.balance(minted.key))?.balanceUsd === 20 && (await s.cr.keyDisabledById(minted.keyId)).disabled === false, `giving up changes no balance and the key still works (${await total(b.email)})`);
    ok(mine.length === 1 && ops.length === 1 && opsText.includes(minted.keyId) && !opsText.includes(b.email) && !/@example/.test(opsText.replace(/tools@example\.com/g, "")) && !opsText.includes(minted.key) && !/a402_[A-Za-z0-9_-]{20}/.test(opsText), `the operator is told once, by key id, with no address and no key (${mine.length} told, ${ops.length} mail)`);
    ok(/was not accepted by the mail provider each time it was tried/.test(ops[0]?.text || "") && !/refused by the mail provider/.test(opsText), "and the mail says the provider did not accept it, which a send with no answer is too");
    globalThis.fetch = good;
    const issued = await s.cr.issueNewKey(minted.keyId, b.email), after = (await rowsOf(b.email))[0];
    ok(issued.status === "issued" && issued.key !== minted.key && after.keyMailRefused === undefined && await total(b.email) === "20/on" && (await s.cr.balance(issued.key))?.balanceUsd === 20, `a new key is still issued for it, and starts clean (${issued.status}; ${await total(b.email)})`);
    // Refused twice, then taken: one mail, and nobody else is told.
    let left = 3; // the key mail itself, then two of the mail about it
    const two = await bought("twice", () => left-- > 0); left = 2; skew = 11 * 60_000;
    const mixed = [await two.ev(1), await two.ev(2), await two.ev(3), await two.ev(4)]; skew = 0;
    const got = mails.filter((m) => [m.to].flat().includes(two.b.email));
    ok(mixed.join() === "503,503,200,200" && got.length === 1 && about(got[0]) && tried.filter((x) => /sign in to get your key/.test(x)).length === 3 && !givenUp.some((n) => n.keyId === two.minted.keyId) && mails.filter((m) => m.subject === OPS).length === opsBefore + 1 && await total(two.b.email) === "20/on", `refused twice and then taken: one mail reaches the buyer and the operator is not told (${mixed}; ${got.length} mail)`);
    globalThis.fetch = good;
    // No mail goes at all, the operator's neither: nothing is given up, and the event is asked for again.
    const opsNow = () => mails.filter((m) => m.subject === OPS).length, ops0 = opsNow(), down = await bought("down", () => true);
    globalThis.fetch = async () => new Response("{}", { status: 500 }); skew = 11 * 60_000;
    const dark = [await down.ev(1), await down.ev(2), await down.ev(3), await down.ev(4)], owed = (await rowsOf(down.b.email))[0];
    globalThis.fetch = good;
    const back = [await down.ev(5), await down.ev(6)], reached = mails.filter((m) => [m.to].flat().includes(down.b.email)); skew = 0;
    ok(dark.join() === "503,503,503,503" && owed.keyMailOwed > 0 && givenUp.some((n) => n.keyId === down.minted.keyId) && await total(down.b.email) === "20/on", `with the operator's mail refused too, every delivery is asked for again and the mail stays owed (${dark}; owed ${Boolean(owed.keyMailOwed)})`);
    ok(back.join() === "200,200" && reached.length === 1 && about(reached[0]) && opsNow() === ops0 && !(await rowsOf(down.b.email))[0].keyMailOwed, `once mail goes again the next delivery tells the buyer once, and the operator nothing (${back}; ${reached.length} mail; ${opsNow() - ops0} to the operator)`);
    // The notice itself throws: not acknowledged either, and given up once it can be told.
    const thrown = await bought("thrown", () => true); noticeThrows = true; skew = 11 * 60_000;
    const unsaid = [await thrown.ev(1), await thrown.ev(2), await thrown.ev(3)], kept = (await rowsOf(thrown.b.email))[0]; noticeThrows = false;
    const said = [await thrown.ev(4), await thrown.ev(5)]; skew = 0;
    ok(unsaid.join() === "503,503,503" && kept.keyMailOwed > 0 && opsNow() === ops0 + 1 && said.join() === "200,200" && mailsTo(thrown.b.email) === 0 && await total(thrown.b.email) === "20/on", `a notice that throws leaves the event to be sent again, and it is given up once the operator is told (${unsaid}; ${said}; ${opsNow() - ops0} to the operator)`);
    globalThis.fetch = good;
  }
  // The payment itself cannot be read: no refund, wallet or sanctions check can be made, so nothing is issued.
  {
    const readPi = S.stripe.paymentIntents.retrieve, asked = [];
    const bad = { "no answer": () => { throw Object.assign(new Error("x"), { type: "StripeConnectionError" }); }, "a 500": () => { throw Object.assign(new Error("x"), { statusCode: 500 }); }, "a 404": () => { throw Object.assign(new Error("x"), { statusCode: 404 }); }, "no charge": async (id) => ({ id, latest_charge: null }), "a charge not expanded": async (id) => ({ id, latest_charge: "ch_1" }) };
    for (const [name, answer] of Object.entries(bad)) for (const top of [false, true]) {
      let b;
      if (top) { const a = buyFor("pt"); await event(a.id); const k = (await credits.balancesForEmail(a.email))[0]; b = buyFor("ptop", { credits_topup: k.keyId, credits_account: a.email }, { email: a.email }); } else b = buyFor("pay");
      const was = await total(b.email);
      S.stripe.paymentIntents.retrieve = async (id, x, o) => { asked.push(o); return answer(id); };
      const first = await event(b.id), held = await total(b.email); S.stripe.paymentIntents.retrieve = readPi;
      const second = await event(b.id), third = [await event(b.id), await event(b.id, "_new")];
      ok(first === 503 && held === was && second === 200 && third.join() === "200,200" && await total(b.email) === (top ? "40/on" : "20/on") && count(loads, b.id) === 1, `${top ? "a top-up" : "a purchase"} whose payment read got ${name}: 503 and nothing issued, then once (${first}, ${second}, ${await total(b.email)})`);
    }
    ok(asked.length > 0 && asked.every((o) => o?.timeout === 8000 && o?.maxNetworkRetries === 1), "that read has the same time limit");
    // Refunded in full while it could not be read: never issued.
    const b = buyFor("gone"); S.charges[b.pi].amount_refunded = 2000;
    S.stripe.paymentIntents.retrieve = bad["a 500"]; const first = await event(b.id); S.stripe.paymentIntents.retrieve = readPi;
    ok(first === 503 && await event(b.id) === 200 && await total(b.email) === "", "a payment refunded in full that could not be read at first issues nothing");
  }
  ok(readOptions.length > 0 && readOptions.every((o) => o?.timeout === 8000 && o?.maxNetworkRetries === 1), "every session read of a claim has a time limit");
  const server = serverSource();
  ok(/import \{ [^}]*\bsendKeyMailGivenUpNotice\b[^}]* \} from "\.\/unread-reversal-notice\.js";/.test(server) && /createCredits\(\{[^]{0,12000}?\bonKeyMailGivenUp: \(n\) => sendKeyMailGivenUpNotice\(\[n\]\),/.test(server), "server.js hands credits the operator notice for a key mail given up, and its answer with it");
  ok(/credits_pack && _credits \? claimPaidCredits\(_credits, session\.id\)/.test(server) && /_humanCheckout \? fulfillPaidReport\(_humanCheckout, session\.id\)/.test(server) && /\.\.\.createCardReversalHooks\(\{/.test(server), "server.js wires these same hooks");
} catch (e) { fail++; console.error(`FAIL - threw: ${e.stack}`); }
clearInterval(keepAlive);
rmSync(DIR, { recursive: true, force: true });
await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
