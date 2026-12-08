// Our own card-side sales (src/own-sales.js): a credits call or pack load on
// one of OWN_CREDITS_KEY_IDS, and a card checkout whose buyer email hashes to
// one of OWN_CARD_EMAILS_SHA256, are booked internal and leave cardSales and
// every public total; an unlisted key or email is an outside sale exactly as
// before (control). The operator backfill (markOwnSalesInternal, POST
// /__operator/sales/mark-own) previews by default, marks only the matching
// rows on `confirm: true`, and a second run is a no-op. The route refuses
// without the operator token and drops the cached public figures it changes.
// File mode here; database mode in scripts/test-sales-ledger-pg.js.
//
//   node scripts/test-own-sales.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import express from "express";
import { serverSource } from "./lib/server-source.js";

const dir = mkdtempSync(join(tmpdir(), "a402-own-sales-"));
const DB = join(dir, "own-sales.db");
process.env.SALES_LEDGER_DB = DB;
delete process.env.OWN_CREDITS_KEY_IDS;
delete process.env.OWN_CARD_EMAILS_SHA256;
const sl = await import("../src/sales-ledger.js");
const own = await import("../src/own-sales.js");
const { registerOperatorMarketplace } = await import("../src/server/operator-marketplace.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const near = (a, b) => Math.abs(a - b) < 1e-9;
const card = () => sl.cardSales({ days: 30 });
const ext = () => sl.salesSummary({ days: 30 }).totals.external;
const rowsOf = (sql, ...a) => { const d = new Database(DB, { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };

const OWN_KEY = "aaaaaaaaaaaa", OTHER_KEY = "bbbbbbbbbbbb", LATE_KEY = "cccccccccccc";
const OWN_EMAIL = "Owner@Example.test ";
const digest = (e) => createHash("sha256").update(e.trim().toLowerCase()).digest("hex");

try {
  // ---- unset: nothing is ours (today's behavior exactly) ----
  {
    own._resetOwnSales();
    const c0 = card(), e0 = ext();
    sl.recordSale({ slug: "echo", priceUsd: 0.5, rail: "credits", network: "stripe", payer: OWN_KEY, tx: null, wire: "credits", creditsKey: OWN_KEY });
    sl.recordSale({ slug: "brief", priceUsd: 2, rail: "card", network: "stripe", payer: null, tx: "pi_before1", wire: "stripe-checkout", buyerEmail: OWN_EMAIL });
    const c1 = card();
    ok(c1.allTimeCount === c0.allTimeCount + 1 && near(c1.allTimeUsd, c0.allTimeUsd + 2) && ext().sales === e0.sales + 2, "unset: a credits call and a card checkout are outside sales; only the checkout is a card payment (control)");
    ok(own.isOwnCreditsKey(OWN_KEY) === false && own.isOwnCardEmail(OWN_EMAIL) === false, "unset: no key or email is ours");
  }

  // ---- configured: our own key and email are internal at record time ----
  process.env.OWN_CREDITS_KEY_IDS = ` ${OWN_KEY.toUpperCase()}, not-a-key ,${LATE_KEY}`;
  process.env.OWN_CARD_EMAILS_SHA256 = `${digest(OWN_EMAIL)},zz`;
  own._resetOwnSales();
  {
    const cfg = own.ownSalesConfig();
    ok(cfg.creditsKeyIds.size === 2 && cfg.cardEmailDigests.size === 1, "the lists keep only well-formed key ids and digests");
    const c0 = card(), e0 = ext();
    sl.recordSale({ slug: "echo", priceUsd: 0.25, rail: "credits", network: "stripe", payer: OWN_KEY, tx: null, wire: "credits", creditsKey: OWN_KEY });
    sl.recordSale({ slug: "credits:starter", priceUsd: 5, rail: "card-prepaid", network: "stripe", payer: OWN_KEY, tx: "pi_ownload", wire: "stripe-checkout", creditsKey: OWN_KEY });
    sl.recordSale({ slug: "brief", priceUsd: 3, rail: "card", network: "stripe", payer: null, tx: "pi_ownbuy", wire: "stripe-checkout", buyerEmail: "owner@example.test" });
    sl.recordSale({ slug: "monitor", priceUsd: 4, rail: "card", network: "stripe", payer: null, tx: "in_ownsub", wire: "stripe-subscription", buyerEmail: OWN_EMAIL });
    const c1 = card();
    ok(c1.allTimeCount === c0.allTimeCount && near(c1.allTimeUsd, c0.allTimeUsd) && ext().sales === e0.sales && c1.subscriptionInvoices === c0.subscriptionInvoices, "our own credits call, pack load, checkout and invoice add nothing to cardSales or the external totals");
    const r = rowsOf("SELECT tx, rail, internal FROM sales WHERE tx IN ('pi_ownload','pi_ownbuy','in_ownsub') OR (rail = 'credits' AND price_usd = 0.25)");
    ok(r.length === 4 && r.every((x) => x.internal === 1), `the four own rows are booked internal (${JSON.stringify(r)})`);
    sl.recordSale({ slug: "echo", priceUsd: 0.75, rail: "credits", network: "stripe", payer: OTHER_KEY, tx: null, wire: "credits", creditsKey: OTHER_KEY });
    sl.recordSale({ slug: "brief", priceUsd: 6, rail: "card", network: "stripe", payer: null, tx: "pi_outside", wire: "stripe-checkout", buyerEmail: "someone@else.test" });
    sl.recordSale({ slug: "brief", priceUsd: 7, rail: "card", network: "stripe", payer: null, tx: "pi_noemail", wire: "stripe-checkout" });
    const c2 = card();
    ok(c2.allTimeCount === c1.allTimeCount + 2 && near(c2.allTimeUsd, c1.allTimeUsd + 13) && ext().sales === e0.sales + 3, "an unlisted key, another email and no email stay outside sales; the two checkouts are card payments (control)");
    // an own key on a rail it does not name (a wallet payer that happens to match) is untouched
    sl.recordSale({ slug: "echo", priceUsd: 0.01, rail: "usdc", network: "base", payer: "0x" + "1".repeat(40), tx: "0xownkeyonusdc", wire: "x402", creditsKey: OWN_KEY });
    ok(rowsOf("SELECT internal FROM sales WHERE tx = '0xownkeyonusdc'")[0]?.internal === 0, "the credits key is read only on the credits rails");
    const blob = JSON.stringify(rowsOf("SELECT * FROM sales"));
    ok(!/example\.test|else\.test/i.test(blob) && !blob.includes(digest(OWN_EMAIL)), "no email, and no email digest, is stored in the ledger");
  }

  // ---- the backfill: rows booked before the key or email was listed ----
  {
    // Rows from before: the earlier unset section's OWN_KEY call and pi_before1;
    // LATE_KEY rows written as outside (as a build without the list would
    // have), plus a credits row booked before the ledger kept the key (no
    // credits_key): it names no key, so it is never matched (control).
    const w = new Database(DB);
    const ins = w.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire, credits_key) VALUES (?,?,?,?,?,?,?,0,?,?)");
    ins.run(Date.now() - 5000, "echo", 1, "credits", "stripe", null, null, "credits", LATE_KEY);
    ins.run(Date.now() - 4000, "echo", 1.5, "credits", "stripe", null, null, "credits", null);
    ins.run(Date.now() - 3000, "credits:starter", 5, "card-prepaid", "stripe", null, "pi_lateload", "stripe-checkout", LATE_KEY);
    w.close();
    const c0 = card(), e0 = ext();
    const prev = await sl.markOwnSalesInternal(sl.ownMarkRequestOf({ paymentIds: ["pi_before1"] }));
    ok(prev.confirm === false && prev.changed === 0 && prev.matched.length === 4 && card().allTimeCount === c0.allTimeCount, `a preview lists the four own rows and changes nothing (${JSON.stringify(prev.matched.map((m) => [m.rail, m.idTail]))})`);
    ok(prev.matched.every((m) => m.idTail.length <= 4) && !JSON.stringify(prev).includes(LATE_KEY) && !JSON.stringify(prev).includes("pi_before1"), "the preview names each row by a four-character tail only");
    const strPrev = await sl.markOwnSalesInternal(sl.ownMarkRequestOf({ paymentIds: ["pi_before1"], confirm: "true" }));
    ok(strPrev.changed === 0 && card().allTimeCount === c0.allTimeCount, "confirm as the string \"true\" is still a preview");
    const done = await sl.markOwnSalesInternal(sl.ownMarkRequestOf({ paymentIds: ["pi_before1"], confirm: true }));
    const c1 = card();
    // marked: OWN_KEY credits $0.50, pi_before1 $2, LATE_KEY credits $1 (the external call totals) and LATE_KEY's pack load $5 (cardSales: card + card-prepaid, with pi_before1)
    ok(done.changed === 4 && c1.allTimeCount === c0.allTimeCount - 2 && near(c1.allTimeUsd, +(c0.allTimeUsd - 7).toFixed(2)) && ext().sales === e0.sales - 3, `confirmed: the four rows are internal and leave cardSales and the external totals (${c0.allTimeCount} -> ${c1.allTimeCount}, ${e0.sales} -> ${ext().sales})`);
    const outside = rowsOf("SELECT internal FROM sales WHERE tx IN ('pi_outside','pi_noemail') OR (rail = 'credits' AND (credits_key = ? OR credits_key IS NULL))", OTHER_KEY);
    ok(outside.length === 4 && outside.every((x) => x.internal === 0), "an unlisted key's call, a keyless credits row and unnamed card rows stay outside sales");
    const again = await sl.markOwnSalesInternal({ paymentIds: ["pi_before1"], confirm: true });
    ok(again.changed === 0 && again.matched.length === 0, "a second run finds nothing left to mark");
    // Control: paymentIds name card rows only. A pack load (card-prepaid) on a
    // key that is not ours, named by its own pi_ id, stays outside: a credits
    // purchase is ours only through OWN_CREDITS_KEY_IDS, never by a named id.
    {
      const w2 = new Database(DB);
      w2.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, wire, credits_key) VALUES (?,?,?,?,?,?,?,0,?,?)")
        .run(Date.now() - 1000, "credits:starter", 5, "card-prepaid", "stripe", null, "pi_otherload", "stripe-checkout", OTHER_KEY);
      w2.close();
      const named = await sl.markOwnSalesInternal(sl.ownMarkRequestOf({ paymentIds: ["pi_otherload"], confirm: true }));
      const row = rowsOf("SELECT internal FROM sales WHERE tx = 'pi_otherload'");
      ok(named.changed === 0 && named.matched.length === 0 && row.length === 1 && row[0].internal === 0, `a card-prepaid row named by its pi_ id stays outside (changed ${named.changed}, matched ${named.matched.length})`);
    }
    let r1 = null, r2 = null, r3 = null;
    try { await sl.markOwnSalesInternal({ paymentIds: ["0xnotstripe"] }); } catch (e) { r1 = e.statusCode; }
    try { await sl.markOwnSalesInternal({ paymentIds: "pi_x" }); } catch (e) { r2 = e.statusCode; }
    try { await sl.markOwnSalesInternal({ paymentIds: Array.from({ length: 51 }, (_, i) => `pi_${i}`) }); } catch (e) { r3 = e.statusCode; }
    ok(r1 === 400 && r2 === 400 && r3 === 400, "a non-Stripe id, a non-list or more than 50 ids is refused with a 400");
    // a card row is matched only by an id named in the body, never by a key; the body never names keys
    const none = await sl.markOwnSalesInternal({ paymentIds: [], keyIds: [] });
    ok(none.matched.length === 0 && /nothing to match/.test(none.note || ""), "with no key configured and no id named, nothing is matched");
    ok(sl.ownMarkRequestOf({ keyIds: [OTHER_KEY], paymentIds: [] }).keyIds === undefined, "the request body cannot name key ids");
  }

  // ---- the operator route ----
  {
    const app = express();
    const dropped = [];
    const TOKEN = "t".repeat(32);
    registerOperatorMarketplace(app, { REFERRAL_BOOK: null, REFERRAL_GATE: null, REFERRAL_LEGS: null, REFERRAL_ROUTES: { refused: [] }, dropSurface: (p) => dropped.push(p), operatorAuthed: (req) => req.get("x-operator-token") === TOKEN, operatorHeavyLimited: () => false, operatorNotFound: (_req, res) => res.status(404).end() });
    const srv = app.listen(0, "127.0.0.1");
    await new Promise((r) => srv.once("listening", r));
    const url = `http://127.0.0.1:${srv.address().port}/__operator/sales/mark-own`;
    const post = (body, token) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-operator-token": token } : {}) }, body: JSON.stringify(body) });
    try {
      sl.recordSale({ slug: "brief", priceUsd: 9, rail: "card", network: "stripe", payer: null, tx: "pi_routebuy", wire: "stripe-checkout" });
      const before = card().allTimeCount;
      const anon = await post({ paymentIds: ["pi_routebuy"], confirm: true });
      ok(anon.status === 404 && card().allTimeCount === before, "without the operator token the route answers 404 and marks nothing");
      const pv = await post({ paymentIds: ["pi_routebuy"] }, TOKEN);
      const pj = await pv.json();
      ok(pv.status === 200 && pj.confirm === false && pj.matched.length === 1 && card().allTimeCount === before && dropped.length === 0 && /no-store/.test(pv.headers.get("cache-control") || ""), "with the token: a preview by default, private and uncached, and no cache is dropped");
      const cf = await (await post({ paymentIds: ["pi_routebuy"], confirm: true }, TOKEN)).json();
      ok(cf.changed === 1 && card().allTimeCount === before - 1 && ["revenue:", "sales:", "proof:"].every((p) => dropped.includes(p)), `confirmed: the row is marked and the cached revenue, sales and proof figures are dropped (${dropped})`);
      const badr = await post({ paymentIds: ["nope"] }, TOKEN);
      ok(badr.status === 400, "an unusable id answers 400");
    } finally { srv.close(); }
  }

  // ---- the settlement event carries ownWallet for our own credits key ----
  {
    const src = serverSource();
    ok(/ownWallet: isOwnWallet\(payer\) \|\| \(rail === "credits" && isOwnCreditsKey\(payer\)\)/.test(src), "payment_settled marks a credits call on our own key ownWallet");
    ok(/onSale: \(\{[^}]*email \}\) => \{\s*recordSale\(\{[^}]*buyerEmail: email \}\)/.test(src) && /onInvoicePaid: \(\{[^}]*email \}\) => \{\s*recordSale\(\{[^}]*buyerEmail: email \}\)/.test(src), "both card sale hooks hand the buyer email to recordSale for the comparison");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
