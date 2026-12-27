#!/usr/bin/env node
// Every payment rail is reported on or off (src/rail-summary.js), at boot and
// on /api/rails.
//   1. Offline: each rail turns on with exactly the settings its own module
//      asks for; an off rail names what is missing; FREE_MODE turns every rail
//      off; no line carries a value.
//   2. The table (src/rail-switches.js) names only variables the
//      configuration reference lists, and every rail has a rule.
//   3. A booted paid server prints the summary before its listening line and
//      answers /api/rails with `notOffered`: the public view carries the rail
//      and the fixed words, the operator's view adds what is missing.
//   node scripts/test-rail-summary.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { railSummary, railSummaryLines, railsNotOffered } from "../src/rail-summary.js";
import { RAIL_SWITCHES, RAIL_NOT_OFFERED } from "../src/rail-switches.js";
import { bootPaidServer } from "./lib/paid-boot.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));
const SECRET = "s3cr3t-value-that-must-never-print-0123456789abcdef";
const KEY = `0x${"11".repeat(32)}`;

// 1. the rules
{
  const bare = byId(railSummary({}));
  ok(RAIL_SWITCHES.every((r) => bare[r.id]) && Object.keys(bare).length === RAIL_SWITCHES.length, `every rail in the table is in the summary (${Object.keys(bare).length})`);
  ok(!bare.x402.on && bare.x402.needs.includes("WALLET_ADDRESS"), "x402 is off without a receiving address and says so");
  ok(bare.pow.on, "control: a rail with nothing to set reads on outside FREE_MODE");
  for (const id of ["bnb", "gateway-batched", "batch-settlement", "mpp", "tempo", "mpp-sessions", "lightning-mpp", "lightning-lnbtc", "lightning-l402", "cards", "credits"]) ok(!bare[id].on && bare[id].needs.length > 0, `${id} is off on a bare server and names what turns it on (${bare[id].needs.join(", ")})`);
  ok(bare.bnb.needs[0] === "BNB_RAIL=on" && bare["gateway-batched"].needs[0] === "GATEWAY_NANOPAYMENTS=on" && bare["batch-settlement"].needs[0] === "X402_BATCH_SETTLEMENT_NETWORKS" && bare["mpp-sessions"].needs[0] === "TEMPO_SESSION_OPERATOR_KEY" && bare["lightning-mpp"].needs[0] === "MPP_LIGHTNING=on", "the four rails with no trace before each name their own switch first");

  const paid = { WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base-sepolia" };
  ok(byId(railSummary(paid)).x402.on, "x402 is on with an address on the testnet (its public facilitator needs no key)");
  ok(!byId(railSummary({ ...paid, NETWORK: "base" })).x402.on && byId(railSummary({ ...paid, NETWORK: "base", FACILITATOR_URL: "https://facilitator.example" })).x402.on, "on mainnet it needs a facilitator: the key pair or FACILITATOR_URL");
  const full = byId(railSummary({
    ...paid, BNB_RAIL: "on", BNB_PAYMENT_TOKENS: "usd1", GATEWAY_NANOPAYMENTS: "on", X402_BATCH_SETTLEMENT_NETWORKS: "eip155:8453", REDIS_URL: "redis://127.0.0.1:1",
    MPP_SECRET_KEY: SECRET, TEMPO_API_KEY: SECRET, TEMPO_SESSION_OPERATOR_KEY: KEY, STATE_DATABASE_URL: "postgres://127.0.0.1:1/x",
    MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_WALLET_URL: "http://wallet.internal:8080", LIGHTNING_WALLET_SECRET: SECRET, LIGHTNING_NETWORK: "mainnet",
    STRIPE_SECRET_KEY: SECRET, STRIPE_WEBHOOK_SECRET: SECRET,
  }));
  const stillOff = Object.values(full).filter((r) => !r.on).map((r) => r.id);
  ok(JSON.stringify(stillOff) === JSON.stringify(["credits"]), `with each rail's settings present every rail reads on but credits, which has its own switch (${stillOff.join(", ")})`);
  ok(byId(railSummary({ ...paid, BNB_RAIL: "on" })).bnb.needs.join() === "BNB_PAYMENT_TOKENS", "a switch that is on with a setting missing names that setting");
  ok(byId(railSummary({ ...paid, X402_BATCH_SETTLEMENT_NETWORKS: "eip155:8453" }))["batch-settlement"].needs.join() === "REDIS_URL", "payment channels asked for without a store name the store");

  const everything = { ...paid, MPP_SECRET_KEY: SECRET, TEMPO_API_KEY: SECRET, TEMPO_SESSION_OPERATOR_KEY: KEY, LIGHTNING_WALLET_SECRET: SECRET, STRIPE_SECRET_KEY: SECRET, CDP_API_KEY_SECRET: SECRET, REDIS_URL: `redis://:${SECRET}@127.0.0.1:1` };
  const printed = [railSummaryLines(everything).join("\n"), JSON.stringify(railsNotOffered(everything, { operator: true })), JSON.stringify(railSummary(everything))].join("\n");
  ok(!printed.includes(SECRET) && !printed.includes(KEY) && !printed.includes(paid.WALLET_ADDRESS), "no line, row or answer carries a value: names of settings only");

  // Prepaid credits: each missing setting is named, the limits table and the mail provider included.
  const creditsLine = (env) => railSummaryLines({ ...paid, ...env }).find((l) => /Prepaid credits/.test(l));
  const table = readFileSync(new URL("../docs/example-credits-guards.json", import.meta.url), "utf8");
  ok(/CREDITS_SALES=on, .*STRIPE_SECRET_KEY.*CREDITS_GUARDS_FILE/.test(creditsLine({})), `credits name their switch, the card key and the limits table (${creditsLine({})})`);
  const noTable = creditsLine({ CREDITS_SALES: "on", STRIPE_SECRET_KEY: SECRET });
  ok(["STRIPE_WEBHOOK_SECRET", "CREDITS_GUARDS_FILE", "EMAIL_FROM", "RESEND_API_KEY"].every((n) => noTable.includes(n)) && !/CREDITS_SALES=on/.test(noTable), `every missing credits setting is named at once (${noTable})`);
  const mail = { EMAIL_FROM: "a@example.org", RESEND_API_KEY: SECRET };
  const sold = { CREDITS_SALES: "on", STRIPE_SECRET_KEY: SECRET, STRIPE_WEBHOOK_SECRET: SECRET, ...mail };
  ok(/off \(.*own values/.test(creditsLine({ ...sold, CREDITS_GUARDS_JSON: table })), `the documented example table, unedited, opens no sale (${creditsLine({ ...sold, CREDITS_GUARDS_JSON: table })})`);
  const edited = JSON.stringify(JSON.parse(table), (k, v) => (typeof v === "number" && /Ms$/.test(k) ? 60000 : typeof v === "string" && v.startsWith("example-") ? v.slice(8) : v));
  ok(/: on$/.test(creditsLine({ ...sold, CREDITS_GUARDS_JSON: edited })), `with an edited table, the webhook secret and a mail provider they are on (${creditsLine({ ...sold, CREDITS_GUARDS_JSON: edited })})`);

  // A key without the webhook secret: a copy holds the card checkout, the hosted service never does.
  const { cardCheckoutHeld, cardSetupNeeds, creditsSetupNeeds } = await import("../src/card-setup.js");
  const { cardCheckoutOffered } = await import("../src/human-checkout.js");
  const { creditsSalesEnabled } = await import("../src/credits-sales.js");
  const copy = { ...paid, BASE_URL: "https://tools.example.com", STRIPE_SECRET_KEY: SECRET }, hosted = { ...copy, BASE_URL: "https://agent402.tools" };
  // The two switches read the process settings.
  const under = (env, f) => { const keep = { ...process.env }; for (const k of Object.keys(process.env)) if (/^(?:STRIPE|CREDITS|EMAIL_FROM|RESEND|ZEPTOMAIL|BASE_URL|TEST_RENDER)/.test(k)) delete process.env[k]; Object.assign(process.env, env); try { return f(); } finally { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); } };
  const cards = (env) => railSummaryLines(env).find((l) => l.includes("STRIPE_WEBHOOK_SECRET")) || "";
  ok(cardCheckoutHeld(copy) && !under(copy, cardCheckoutOffered) && cardSetupNeeds(copy).join() === "STRIPE_WEBHOOK_SECRET" && /off/.test(cards(copy)), `a copy with no webhook secret offers no card checkout and says why (${cards(copy)})`);
  ok(under({ ...copy, STRIPE_WEBHOOK_SECRET: SECRET }, cardCheckoutOffered) && under({ ...copy, STRIPE_WEBHOOK_SECRET_NEXT: SECRET }, cardCheckoutOffered), "with either webhook secret it does");
  ok(!cardCheckoutHeld(hosted) && under(hosted, cardCheckoutOffered) && !cardSetupNeeds(hosted).length && !creditsSetupNeeds(hosted).length, "the hosted service is never held by it");
  ok(under({ ...hosted, CREDITS_SALES: "on", CREDITS_GUARDS_JSON: table }, creditsSalesEnabled) && !under({ ...copy, CREDITS_SALES: "on", STRIPE_WEBHOOK_SECRET: SECRET, ...mail, CREDITS_GUARDS_JSON: table }, creditsSalesEnabled) && under({ ...copy, CREDITS_SALES: "on", STRIPE_WEBHOOK_SECRET: SECRET, ...mail, CREDITS_GUARDS_JSON: edited }, creditsSalesEnabled), "hosted credit sales read their switch and table as before; a copy needs every setting");

  const free = railSummary({ ...paid, FREE_MODE: "true", MPP_SECRET_KEY: SECRET });
  ok(free.every((r) => !r.on), "FREE_MODE=true turns every rail off, whatever else is set");
  const freeLines = railSummaryLines({ FREE_MODE: "true" });
  ok(/^\[rails\] payment rails: 0 on, \d+ off \(FREE_MODE=true/.test(freeLines[0]) && freeLines.slice(1).every((l) => /unset FREE_MODE/.test(l)), "its lines say so and tell the operator to unset FREE_MODE");
  const lines = railSummaryLines(paid);
  ok(lines.length === RAIL_SWITCHES.length + 1 && /^\[rails\] payment rails: 2 on, 11 off$/.test(lines[0]), `the summary is one heading and one line per rail (${lines[0]})`);
  ok(lines.slice(1).every((l) => /: on$|: off \(set .+ to turn it on\)$/.test(l)), "each line reads on, or off (set X to turn it on)");

  const pub = railsNotOffered(paid), op = railsNotOffered(paid, { operator: true });
  ok(pub.length === 7 && pub.every((r) => r.status === RAIL_NOT_OFFERED && Object.keys(r).join() === "rail,name,status"), "the public form of an off rail is the rail, its name and the fixed words");
  ok(op.length === 11 && op.every((r) => Array.isArray(r.needs) && r.needs.length > 0), "the operator's form adds what is missing");
  ok(!pub.some((r) => r.rail === "bnb") && op.some((r) => r.rail === "bnb") && !/bnb|BNB|eip155:56/.test(JSON.stringify(pub)), "BNB Chain, which no public answer names while off, is in the operator's form only");
  ok(!/lightning|lnbtc|l402/i.test(JSON.stringify(pub)) && op.filter((r) => r.rail.startsWith("lightning-")).length === 3, "nor is Lightning, whose three forms the operator's form lists");
  ok(RAIL_NOT_OFFERED === "not offered on this server", "the fixed words are the ones the pages use");
}

// 2. the table against the configuration reference
{
  const vars = JSON.parse(readFileSync(new URL("../docs/configuration.json", import.meta.url), "utf8")).vars;
  const missing = RAIL_SWITCHES.flatMap((r) => [...r.variables, ...r.also]).filter((n) => typeof vars[n] !== "string");
  ok(missing.length === 0, `every variable the rail table names has a line in docs/configuration.json (${missing.join(", ") || "all"})`);
  const thin = ["BNB_RAIL", "X402_BATCH_SETTLEMENT_NETWORKS", "TEMPO_SESSION_OPERATOR_KEY", "MPP_LIGHTNING", "GATEWAY_NANOPAYMENTS", "TEMPO_RELAY"].filter((n) => String(vars[n] || "").length < 40);
  ok(thin.length === 0, `the switches say what they do there, not only their name (${thin.join(", ") || "all"})`);
  ok(RAIL_SWITCHES.every((r) => r.variables.length > 0 && r.name && r.setup && r.wiki), "every rail has a name, a switch, a note and a page");
}

// 3. a booted paid server
{
  const TOKEN = "operator-token-for-this-test-0123456789abcdef";
  const srv = await bootPaidServer({ label: "rail-summary", env: { AGENT402_OPERATOR_TOKEN: TOKEN } });
  try {
    const log = srv.log();
    const at = log.indexOf("[rails] payment rails:"), listening = log.indexOf("Agent402 listening on");
    ok(at >= 0 && at < listening, "the server prints the rail summary ahead of its listening line");
    ok(/\[rails\] {3}x402 per-call payments: offered on 1 network: base$/m.test(log) && /\[rails\] {3}BNB Chain: off \(set BNB_RAIL=on, BNB_PAYMENT_TOKENS to turn it on\)/.test(log) && /\[rails\] {3}MPP sessions: off \(set TEMPO_SESSION_OPERATOR_KEY/.test(log), "it reads offered, with its network, for x402 and off, with the switch named, for BNB Chain and MPP sessions");
    const pub = await (await fetch(`${srv.url}/api/rails`)).json();
    ok(Array.isArray(pub.rails) && Array.isArray(pub.notOffered) && pub.notOffered.length === 7, `/api/rails keeps its fields and adds notOffered (${pub.notOffered?.length})`);
    ok(pub.notOffered.every((r) => r.status === "not offered on this server" && !("needs" in r)) && !/BNB_RAIL|MPP_SECRET_KEY|TEMPO_SESSION_OPERATOR_KEY|STRIPE_SECRET_KEY/.test(JSON.stringify(pub)), "the public answer names no setting");
    ok(["batch-settlement", "mpp-sessions", "mpp", "gateway-batched"].every((id) => pub.notOffered.some((r) => r.rail === id)) && !/bnb|lightning|lnbtc/i.test(JSON.stringify(pub.notOffered)), "the batched option, payment channels and MPP sessions are each listed as not offered; BNB Chain and Lightning, which no public answer names while off, are not");
    const opRes = await fetch(`${srv.url}/api/rails`, { headers: { "X-Operator-Token": TOKEN } });
    const op = await opRes.json();
    ok(op.notOffered?.length === 11 && op.notOffered.find((r) => r.rail === "bnb")?.needs?.[0] === "BNB_RAIL=on" && op.notOffered.every((r) => r.needs?.length > 0), "the operator's view adds the settings each rail needs, BNB Chain included");
    ok(/no-store/.test(opRes.headers.get("cache-control") || "") && /X-Operator-Token/i.test(opRes.headers.get("vary") || ""), "...and is never stored and is keyed on the operator header");
    const wrong = await (await fetch(`${srv.url}/api/rails`, { headers: { "X-Operator-Token": "not-the-token" } })).json();
    ok(wrong.notOffered?.every((r) => !("needs" in r)), "a wrong token reads the public view");
  } finally { await srv.stop(); }
}

// The boot summary says what is offered, not only which switches are set: a
// first-use trial set MPP and the batched option on a testnet, read both as
// "on", and found neither in the 402.
{
  const env = { WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base-sepolia", MPP_SECRET_KEY: "s".repeat(32), GATEWAY_NANOPAYMENTS: "on" };
  const bare = railSummaryLines(env);
  ok(bare.some((l) => /MPP on the same 402: on$/.test(l)), "control: with no live facts the summary can only read the switches");
  const offers = {
    x402: { offered: true, detail: "on 1 network: base-sepolia" },
    mpp: { offered: false, why: "no MPP method has a network here" },
    "gateway-batched": { offered: false, why: "this server does not accept eip155:8453" },
  };
  const lines = railSummaryLines(env, { offers });
  ok(/^\[rails\] payment rails: 2 on, 2 set but not offered, \d+ off$/.test(lines[0]), `the heading counts what is set but not offered (${lines[0]})`);
  ok(lines.some((l) => l === "[rails]   x402 per-call payments: offered on 1 network: base-sepolia"), "an offered rail says on how many networks, and which");
  ok(lines.some((l) => l === "[rails]   MPP on the same 402: set, but not offered: no MPP method has a network here"), "a switch that is on with nothing offered says so, with the reason");
  ok(lines.some((l) => /Circle Gateway batched option: set, but not offered: this server does not accept/.test(l)), "the batched option does the same");
  ok(lines.some((l) => /Proof-of-work free tier: on$/.test(l)) && lines.some((l) => /Tempo settlement \(MPP\): off \(set TEMPO_API_KEY/.test(l)), "a rail with no live fact reads as before, and a rail that is off still names its settings");
  const off = railSummaryLines({ ...env, MPP_SECRET_KEY: "" }, { offers });
  ok(off.some((l) => /MPP on the same 402: off \(set MPP_SECRET_KEY/.test(l)), "a live fact never turns an unset rail on");
}

// Booted with MPP and the batched option switched on: the log says what each
// really offers. (The testnet case, where MPP has no network, is the unit
// case above: the stub facilitator here confirms Base mainnet alone.)
{
  const srv = await bootPaidServer({ label: "rail-summary-offers", env: { MPP_SECRET_KEY: "s".repeat(32), GATEWAY_NANOPAYMENTS: "on" } });
  try {
    const log = srv.log();
    ok(/\[rails\] {3}x402 per-call payments: offered on 1 network: base$/m.test(log), "x402 prints as offered on its one network");
    ok(/\[rails\] {3}MPP on the same 402: offered with 1 method: evm on 1 network \(Base\)$/m.test(log), "MPP prints its method and network");
    ok(/\[rails\] {3}Circle Gateway batched option: set, but not offered: /m.test(log), "the batched option, which no Gateway confirmed here, prints as set but not offered");
    const r = await fetch(`${srv.url}/api/hash`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }) });
    const body = await r.json();
    ok(r.status === 402 && /Payment/.test(r.headers.get("www-authenticate") || "") && body.accepts.length === 1, "and the 402 carries what the summary said: one x402 accept and an MPP challenge, no batched option");
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
