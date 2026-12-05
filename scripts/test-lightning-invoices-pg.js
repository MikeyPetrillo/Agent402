#!/usr/bin/env node
// The issued-invoice table on a real Postgres: a paid invoice pays for ONE
// run across containers.
//
//   STATE_DATABASE_URL=postgres://...?sslmode=disable node scripts/test-lightning-invoices-pg.js
//
// Two child processes (two containers) and this one claim the same payment
// hash at once, many rounds: exactly one claim wins each round. An invoice
// that was never recorded is unknown; the outcome, the country and the
// refund invoice land on the row; the read-back lists only rows that were
// never spent and are past their expiry.
import "./lib/own-stats.js";
import { requireTestPg } from "./lib/test-pg.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

// A child keeps the parent's database and schema (requireTestPg draws a new schema).
const CHILD = process.argv[2] === "--child";
const { url, schema } = CHILD ? { url: process.env.STATE_DATABASE_URL, schema: process.env.STATE_DB_SCHEMA } : requireTestPg({ label: "test-lightning-invoices-pg" });
const S = await import("../src/lightning-invoices.js");
const sdb = await import("../src/state-db.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

if (CHILD) {
  // A second container: claim each hash the parent sends on stdin.
  const store = S.createLightningInvoiceStore({ memory: false });
  await store.ready();
  process.stdin.setEncoding("utf8");
  let buf = "";
  process.stdin.on("data", async (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const h = buf.slice(0, i); buf = buf.slice(i + 1);
      if (h === "exit") { await sdb.closeStateDb(); process.exit(0); }
      const r = await store.claim(h, { surface: "mpp" }).catch(() => ({ ok: false, reason: "error" }));
      process.stdout.write(`${h} ${r.ok ? "won" : r.reason}\n`);
    }
  });
} else {
  const store = S.createLightningInvoiceStore({ memory: false });
  await store.ready();
  const env = { ...process.env, STATE_DATABASE_URL: url, STATE_DB_SCHEMA: schema };
  const kids = [0, 1].map(() => spawn(process.execPath, [fileURLToPath(import.meta.url), "--child"], { env, stdio: ["pipe", "pipe", "inherit"] }));
  const answers = kids.map((k) => { const m = new Map(); let b = ""; k.stdout.setEncoding("utf8"); k.stdout.on("data", (d) => { b += d; let i; while ((i = b.indexOf("\n")) >= 0) { const [h, v] = b.slice(0, i).split(" "); m.set(h, v); b = b.slice(i + 1); } }); return m; });
  const rec = (h, over = {}) => store.record({ paymentHash: h, network: "regtest", invoice: `lnbcrt-${h.slice(0, 8)}`, sats: 21, usdQuote: 0.01, rateUsd: 50000, rateAt: Date.now(), slug: "t", walletId: "w", createdAt: Date.now(), expiresAt: Date.now() + 600_000, ...over });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    const ROUNDS = 25;
    let exactlyOne = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const h = randomBytes(32).toString("hex");
      ok(n > 0 || (await rec(h)) === true, "a minted invoice is recorded");
      if (n > 0) await rec(h);
      for (const k of kids) k.stdin.write(`${h}\n`);
      // Every third round this container claims only after the other two have
      // answered, so one of them must win it: proof that they read the same
      // rows, not a matter of which process the scheduler runs first (this
      // one writes to their stdin and then claims, so in the racing rounds it
      // is usually ahead). The other rounds race all three at once.
      const wait = async () => { const t0 = Date.now(); while (answers.some((m) => !m.has(h)) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 10)); };
      if (n % 3 === 2) await wait();
      const mine = await store.claim(h, { surface: "mpp" });
      await wait();
      const wins = [mine.ok, ...answers.map((m) => m.get(h) === "won")].filter(Boolean).length;
      if (wins === 1) exactlyOne++;
    }
    ok(exactlyOne === ROUNDS, `three containers racing one preimage: exactly one claim wins, ${exactlyOne}/${ROUNDS} rounds`);
    const childWins = answers.reduce((n, m) => n + [...m.values()].filter((v) => v === "won").length, 0);
    ok(childWins > 0 && answers.every((m) => [...m.values()].every((v) => v === "won" || v === "consumed")), `the other containers read the same rows and win some rounds (${childWins} of ${ROUNDS})`);
    const h = randomBytes(32).toString("hex");
    ok((await rec(h)) === true && (await rec(h)) === false, "recording a payment hash twice keeps the first row");
    ok((await store.claim(randomBytes(32).toString("hex"), { surface: "mpp" })).reason === "unknown", "an invoice this server never issued is unknown");
    const c = await store.claim(h, { surface: "lnbtc", country: "DE" });
    const again = await store.claim(h, { surface: "mpp" });
    ok(c.ok && c.row.country === "DE" && c.row.surface === "lnbtc" && again.ok === false && again.reason === "consumed", "the claim records country and surface; a second claim is refused as consumed");
    await store.setOutcome(h, "served");
    ok((await store.get(h)).outcome === "served", "the outcome lands on the row");
    ok((await store.setRefundInvoice(h, "lnbcrt-refund")) === true && (await store.setRefundInvoice(h, "lnbcrt-other")) === false && (await store.setRefundInvoice(h, "lnbcrt-new", Date.now(), { replace: true })) === true, "a refund invoice is kept once, replaced only on request");
    const stale = randomBytes(32).toString("hex");
    await rec(stale, { createdAt: Date.now() - 3_600_000, expiresAt: Date.now() - 1_800_000 });
    const due = await store.unconsumedExpired(Date.now());
    ok(due.some((r) => r.paymentHash === stale) && !due.some((r) => r.paymentHash === h), "the read-back lists unspent expired invoices only");
    ok((await store.markReconciled(stale, "expired")) === true && (await store.markReconciled(stale, "expired")) === false && !(await store.unconsumedExpired(Date.now())).some((r) => r.paymentHash === stale), "a read-back closes a row once");
  } finally {
    for (const k of kids) { try { k.stdin.write("exit\n"); } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 300));
    try { await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } catch { /* best effort */ }
    await sdb.closeStateDb();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
