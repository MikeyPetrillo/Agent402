// A payment event (a refund, a dispute, a fraud warning, a refund whose charge
// cannot be read, a paid top-up) that lands while its balance moves, by a
// combine or by a new key, on a REAL Postgres: the event finds the record,
// waits for its lock, and the payment is gone once it holds it. It has to be
// looked up again (src/credits.js onPaying, mutateLive) and reach the balance
// the payment is on now. Many rounds of each, the event started 0 to 7 ms
// after the move, and one that never stops moving throws, so the webhook is
// sent again.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { stripeStub } from "./lib/credits-combine-cases.js";
requireTestPg({ label: "test-credits-moved-payment-pg" });
process.env.CREDITS_SALES = "on";
looseCreditsChecks();
const sdb = await import("../src/state-db.js");
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");

const ROUNDS = 24;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "credits-moved-pg-"));
const S = stripeStub(CREDIT_PACKS);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
S.stripe.customers = { listTaxIds: async () => { await wait(4); return { data: [] }; } }; // a slow tax number check
const keepAlive = setInterval(() => {}, 1000);
const open = async () => { const c = createCredits({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {} }); await c.ready(); return c; };
try {
  const here = await open(), there = await open();
  let n = 0;
  const buy = async (email) => { const id = `cs_m${++n}`; const pi = S.paid(id, "credits-20", { email }); return { ...(await here.claim(id)), id, pi, email }; };
  const of = async (b) => { const id = await here.liveKeyId?.(b.keyId) || b.keyId; const all = await here.balancesForEmail(b.email); const via = all.find((x) => x.keyId === b.keyId); return all.find((x) => x.keyId === (via?.combinedInto?.keyId || id)); };
  const frozen = async (b) => { const x = await of(b); return x.disabled === true && x.disabledReason !== "combined"; };
  const EVENTS = {
    refund: { run: (b) => { S.charges[b.pi].amount_refunded = 500; return there.disableByPaymentIntent(b.pi, "refunded", { amountRefundedCents: 500, fullyRefunded: false }); }, landed: async (b, total) => Math.abs(total - (b.total - 5)) < 1e-9 },
    dispute: { run: (b) => there.disableByPaymentIntent(b.pi, "disputed", { disputeId: `dp_${b.id}` }), landed: frozen },
    "fraud warning": { run: (b) => there.fraudWarning(b.pi, { warningId: `efw_${b.id}` }), landed: frozen },
    "refund with an unread charge": { run: (b) => there.holdUnreadRefund(b.pi, {}), landed: async (b, _t, out) => out === (await of(b)).keyId },
    "paid top-up": { run: async (b) => {
      const id = `cs_m${b.id}top`; S.paid(id, "credits-20", { email: b.email, meta: { credits_topup: b.keyId, credits_account: b.email }, billing: { country: "DE" } });
      Object.assign(S.sessions[id], { customer: "cus_1" }); S.sessions[id].customer_details.tax_ids = [{ type: "eu_vat", value: "DE123456789" }];
      return there.claim(id);
    }, landed: async (b, total, out) => out?.status === "topped_up" && Math.abs(total - (b.total + 20)) < 1e-9 },
  };
  const MOVES = {
    "a combine": { two: true, run: (b, a) => here.combineBalances(a.keyId, b.keyId, b.email) },
    "a new key": { two: false, run: (b) => here.issueNewKey(b.keyId, b.email) },
  };
  for (const [move, m] of Object.entries(MOVES)) for (const [name, e] of Object.entries(EVENTS)) {
    let lost = 0, moved = 0, threw = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const email = `r${++n}@example.com`, a = m.two ? await buy(email) : null, b = await buy(email);
      b.total = m.two ? 40 : 20;
      const [r, out] = await Promise.all([m.run(b, a), wait(i % 8).then(() => e.run(b)).catch(() => { threw++; return null; })]);
      if (r.status === "combined" || r.status === "issued") moved++;
      const total = (await here.balancesForEmail(email)).reduce((x, y) => x + y.balanceUsd, 0);
      if (!(await e.landed(b, total, out))) lost++;
    }
    ok(lost === 0 && threw === 0 && moved > 0, `a ${name} racing ${move} always lands (${ROUNDS} rounds, ${moved} moved, ${lost} lost, ${threw} asked again)`);
  }
  // Exactly between the lookup and the lock: the balance moves under a held lock.
  for (const [move, m] of Object.entries(MOVES)) for (const [name, e] of Object.entries(EVENTS)) {
    const email = `h${++n}@example.com`, a = m.two ? await buy(email) : null, b = await buy(email);
    b.total = m.two ? 40 : 20;
    let moving, event;
    await sdb.withStateTx(async (c) => {
      await c.query(`SELECT 1 FROM ${sdb.stateDbSchema()}.records WHERE collection = 'credits' AND body->>'keyId' = $1 FOR UPDATE`, [b.keyId]);
      moving = m.run(b, a); await wait(60);   // first in line for the row
      event = e.run(b).catch(() => null); await wait(60); // it has found the record and waits behind the move
    });
    await moving; const out = await event;
    const total = (await here.balancesForEmail(email)).reduce((x, y) => x + y.balanceUsd, 0);
    ok(await e.landed(b, total, out), `a ${name} already waiting behind ${move} lands on the balance as it is now`);
  }
  // One that never holds still: the error asks for the event again, and the next delivery lands.
  for (const [name, e] of Object.entries(EVENTS)) if (name !== "paid top-up") {
    const b = await buy(`u${++n}@example.com`); b.total = 20;
    there._internals.missPayments(5);
    const err = await e.run(b).then(() => null, (x) => x);
    const out = await e.run(b);
    ok(err?.retryEvent === true && await e.landed(b, (await here.balance(b.key)).balanceUsd, out), `a ${name} that cannot be pinned throws for the webhook to be sent again, and then lands`);
  }
} catch (e) { fail++; console.error(`FAIL - threw: ${e.stack}`); }
clearInterval(keepAlive);
rmSync(DIR, { recursive: true, force: true });
await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
