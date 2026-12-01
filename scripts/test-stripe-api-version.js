#!/usr/bin/env node
// Every server-side Stripe client sends the API version pinned in
// src/stripe-api-version.js, never the SDK's built-in default, so a stripe-node
// bump cannot move the API version behind our back.
//   1. No module under src/ constructs a Stripe client (under any local name
//      it imports the SDK as) except the pin module.
//   2. A client from newStripeClient() reports the pinned version, and the
//      pin is not the installed SDK's default only by accident: when the two
//      differ the client still carries the pin.
//   3. Caller options pass through, and a caller cannot override the pin.
//   4. The pin is the release whose changelog was last read against every
//      call we make, inside the installed SDK's release train and never
//      ahead of the SDK's own version; and the version goes out on the wire
//      of every resource family the server calls.
//   5. The Shared Payment Token read sends the preview version the installed
//      mppx sends for the same tokens.
// Offline: no key, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let fail = 0;
const ok = (c, m) => { if (c) console.log(`  ok  ${m}`); else { fail++; console.log(`  FAIL ${m}`); } };

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(m?js|cjs)$/.test(name)) out.push(p);
  }
  return out;
}

const PIN_MODULE = "src/stripe-api-version.js";
const offenders = [];
for (const f of walk(join(ROOT, "src"))) {
  const rel = relative(ROOT, f);
  if (rel === PIN_MODULE) continue;
  const src = readFileSync(f, "utf8");
  // Every local name the SDK's default export is bound to (a type-only
  // JSDoc reference builds nothing and is not read).
  const names = new Set(["Stripe"]);
  for (const m of src.matchAll(/import\s+(\w+)\s*(?:,\s*\{[^}]*\})?\s*from\s*["']stripe["']/g)) names.add(m[1]);
  for (const m of src.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*["']stripe["']\s*\)/g)) names.add(m[1]);
  for (const n of names) if (new RegExp(`\\bnew\\s+${n}\\s*\\(`).test(src)) offenders.push(`${rel} (new ${n})`);
  if (/await\s+import\(\s*["']stripe["']\s*\)/.test(src)) offenders.push(`${rel} (loads the SDK at run time)`);
}
ok(offenders.length === 0, `no src/ module builds a Stripe client outside ${PIN_MODULE}${offenders.length ? `: ${offenders.join(", ")}` : ""}`);

const { STRIPE_API_VERSION, newStripeClient } = await import("../src/stripe-api-version.js");
const { default: Stripe } = await import("stripe");
ok(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/.test(STRIPE_API_VERSION), `the pin is a dated Stripe API version (${STRIPE_API_VERSION})`);

const client = newStripeClient("sk_test_offline");
ok(client.getApiField("version") === STRIPE_API_VERSION, "a client from newStripeClient sends the pinned version");
const sdkDefault = new Stripe("sk_test_offline").getApiField("version");
console.log(`  (installed SDK default: ${sdkDefault}; pin: ${STRIPE_API_VERSION})`);

const withOpts = newStripeClient("sk_test_offline", { maxNetworkRetries: 3, apiVersion: "2020-08-27" });
ok(withOpts.getApiField("version") === STRIPE_API_VERSION, "a caller's apiVersion cannot override the pin");
ok(withOpts.getMaxNetworkRetries() === 3, "other caller options pass through");

// The release last audited call by call (docs.stripe.com/changelog/endive).
// Moving the pin is an edit of both lines after reading the releases between.
const REVIEWED = "2026-11-18.endive";
ok(STRIPE_API_VERSION === REVIEWED, `the pin is the release whose changelog was last read (${REVIEWED})`);
const [pinDate, pinTrain] = STRIPE_API_VERSION.split(".");
const [sdkDate, sdkTrain] = sdkDefault.split(".");
ok(pinTrain === sdkTrain, `the pin is in the installed SDK's release train (${sdkTrain})`);
ok(pinDate <= sdkDate, "the pin is not ahead of the installed SDK's own version");

// On the wire: one call per resource family the server uses, through a
// client whose transport is a local function.
{
  const seen = [];
  const fetchFn = async (url, init) => {
    const h = new Headers(init.headers);
    seen.push({ path: new URL(url).pathname, version: h.get("stripe-version") });
    return new Response(JSON.stringify({ id: "x", object: "stub", data: [], has_more: false }), { status: 200, headers: { "content-type": "application/json", "request-id": "req_stub" } });
  };
  const wire = newStripeClient("sk_test_offline", { httpClient: Stripe.createFetchHttpClient(fetchFn), maxNetworkRetries: 0 });
  await wire.checkout.sessions.create({ mode: "payment" });
  await wire.checkout.sessions.retrieve("cs_x");
  await wire.paymentIntents.create({ amount: 100, currency: "usd" });
  await wire.paymentIntents.retrieve("pi_x");
  await wire.paymentIntents.search({ query: "metadata['k']:'v'" });
  await wire.refunds.create({ payment_intent: "pi_x" });
  await wire.refunds.retrieve("re_x");
  await wire.refunds.list({ payment_intent: "pi_x" });
  await wire.subscriptions.retrieve("sub_x");
  await wire.invoices.createPreview({ subscription: "sub_x" });
  await wire.billingPortal.sessions.create({ customer: "cus_x" });
  const off = seen.filter((r) => r.version !== STRIPE_API_VERSION);
  ok(seen.length === 11 && off.length === 0, `every request carries Stripe-Version ${STRIPE_API_VERSION} (${seen.length} calls${off.length ? `; off: ${off.map((r) => `${r.path}=${r.version}`).join(", ")}` : ""})`);
}

// The Shared Payment Token read (a plain fetch beside the SDK) sends the
// preview version mppx's own stripe method sends: the token was granted for
// that version's shape, and the charge mppx then makes is on it too.
{
  const mppxEntry = fileURLToPath(import.meta.resolve("mppx"));
  const constants = join(mppxEntry.slice(0, mppxEntry.lastIndexOf(`${join("mppx", "dist")}`)), "mppx", "dist", "stripe", "internal", "constants.js");
  let mppxVersion = null;
  try { mppxVersion = /stripePreviewVersion\s*=\s*['"]([^'"]+)['"]/.exec(readFileSync(constants, "utf8"))?.[1] || null; } catch { /* reported below */ }
  ok(/^\d{4}-\d{2}-\d{2}\.preview$/.test(String(mppxVersion)), `the installed mppx names its Shared Payment Token version (${mppxVersion})`);
  const { checkGrantedToken } = await import("../src/mpp-stripe.js");
  let sent = null;
  await checkGrantedToken("spt_1", 100, { secretKey: "sk_test_offline", fetchImpl: async (_url, init) => { sent = init.headers["Stripe-Version"]; return new Response("{}", { status: 200 }); } });
  ok(sent === mppxVersion, `the token read sends the version mppx charges the token on (${sent})`);
  ok(sent !== STRIPE_API_VERSION, "the token read is on the preview version, apart from the pin");
}

if (fail) { console.log(`\n${fail} failure(s)`); process.exit(1); }
console.log("\nall Stripe API version checks passed");
