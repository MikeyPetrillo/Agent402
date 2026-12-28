#!/usr/bin/env node
// What a wallet's payment and a credits key's debit buy on every way a paid A2A
// call can fail, on the real server with every store in Postgres, the database's
// own failure and a killed process included (scripts/lib/a2a-money-paths.js).
//   STATE_DATABASE_URL=postgres://... node scripts/test-a2a-money-paths-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests paid calls, not them
import "./lib/credits-guards-table.js"; // a random private credits table (see the file)
import { ownStoreEnv } from "./lib/own-stores.js";
import { requireTestPg } from "./lib/test-pg.js";
import { runMoneyPaths } from "./lib/a2a-money-paths.js";
const { schema, url } = requireTestPg({ label: "test-a2a-money-paths-pg" });
// This process issues the key: its own files (locks, counts) stay out of the checkout.
const { STATE_DATABASE_URL: _off, ...own } = ownStoreEnv("a2a-money-issuer");
Object.assign(process.env, own);
const sdb = await import("../src/state-db.js");
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const pack = "credits-5";
const stripe = {
  checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "a@x.com" }, metadata: { credits_pack: pack } }) } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const credits = createCredits({ stripe, baseUrl: "https://agent402.tools", log: () => {} });
const key = (await credits.claim("cs_one")).key;
const refunds = async () => { try { return (await sdb.stateQuery(`SELECT evidence, status, network, note FROM ${schema}.refunds`)).rows; } catch { return []; } };
await runMoneyPaths({ ok, refunds, credits: { key, balanceMicro: async () => Math.round(Number((await credits.balance(key)).balanceUsd) * 1e6) }, pg: { STATE_DATABASE_URL: url, STATE_DB_SCHEMA: schema } });
await sdb.__dropStateSchema(); await sdb.closeStateDb();
console.log(`${pass} passed, ${fail} failed (${schema})`);
process.exit(fail ? 1 : 0);
