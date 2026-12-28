#!/usr/bin/env node
// A paid A2A task and the message that paid for it last the 30 minutes they are
// promised, on the real server with its tasks in memory (scripts/lib/a2a-retention.js).
//
//   node scripts/test-a2a-retention.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests paid calls, not them
import { join } from "node:path";
import { ownStoreEnv } from "./lib/own-stores.js";
import { runRetention } from "./lib/a2a-retention.js";
const own = ownStoreEnv("a2a-keep-issuer");
const CREDITS_DIR = join(own.AGENT402_DATA_DIR, "credits");
Object.assign(process.env, own, { CREDITS_DIR });
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const pack = "credits-5";
const stripe = {
  checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "a@x.com" }, metadata: { credits_pack: pack } }) } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const credits = createCredits({ stripe, baseUrl: "https://agent402.tools", log: () => {} });
const keys = [(await credits.claim("cs_one")).key, (await credits.claim("cs_two")).key];
await runRetention({ ok, keys, env: { CREDITS_DIR } });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
