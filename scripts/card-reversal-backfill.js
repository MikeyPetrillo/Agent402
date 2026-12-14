#!/usr/bin/env node
// Operator backfill: card refunds and disputes made before the webhook marked
// them, read from the card processor and set on the sale ledger's card rows
// (src/card-reversal-backfill.js). A dry run unless --write is given; a second
// run with --write changes nothing. Prints counts and dollars per kind and
// outcome only, never a payment id, customer or email.
//
//   STATE_DATABASE_URL=... STRIPE_SECRET_KEY=... node scripts/card-reversal-backfill.js [--write] [--limit N]
//
// Refused under CI: it reads the live card processor.
//
// Runs in the production image (the root Dockerfile, which the hosted service
// builds from): an operator shell on the service runs it in place as the node
// user (`gosu node node scripts/card-reversal-backfill.js ...`), against the service's own
// variables (scripts/test-image-runtime-scripts.js).
const args = process.argv.slice(2);
const write = args.includes("--write");
const li = args.indexOf("--limit");
const limit = li >= 0 ? Math.max(1, Math.floor(Number(args[li + 1])) || 0) : 5000;
if (process.env.CI) { console.error("card-reversal-backfill: refused under CI (it reads the live card processor)"); process.exit(2); }
if (!process.env.STRIPE_SECRET_KEY) { console.error("card-reversal-backfill: STRIPE_SECRET_KEY is not set"); process.exit(2); }
if (li >= 0 && !(limit > 0)) { console.error("card-reversal-backfill: --limit takes a positive number"); process.exit(2); }

const { newStripeClient } = await import("../src/stripe-api-version.js");
const sl = await import("../src/sales-ledger.js");
const { backfillCardReversals } = await import("../src/card-reversal-backfill.js");
const sdb = await import("../src/state-db.js");

let code = 0;
try {
  await sl.salesLedgerReady();
  const out = await backfillCardReversals({ stripe: newStripeClient(process.env.STRIPE_SECRET_KEY), write, limit });
  await sl.salesLedgerFlush();
  console.log(JSON.stringify(out, null, 2));
  if (!write) console.log("dry run: nothing written (pass --write to apply)");
} catch (e) {
  // The message is never printed: a client error can name a payment id.
  console.error(`card-reversal-backfill failed (${Number(e?.statusCode) || e?.name || "error"})`);
  code = 1;
} finally {
  await sdb.closeStateDb().catch(() => {});
}
process.exit(code);
