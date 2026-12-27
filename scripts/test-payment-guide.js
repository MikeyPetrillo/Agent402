// The `payment` block of a first-contact 402 body (src/payment-guide.js): the
// dollar price of this request, how to pay, the free path where one exists,
// and where to read more. Additive: every other body field and the
// PAYMENT-REQUIRED header are what they were without it.
//
// Part 1, pure: the block's shape, the price spelling, what a quote echoes.
// Part 2, three paid-mode boots on port 0 against a local /supported stub
// (no payment is made, nothing leaves the machine):
//   A  Base primary, Polygon beside it with a settlement premium
//   B  the same environment with the block switched off (PAYMENT_GUIDE_402=off),
//      or, with PAYMENT_GUIDE_BASE_TREE=<a checkout of the batch base>, that
//      tree's own server: every pre-existing field of A's 402 must equal B's
//   C  Polygon as the only network, so the stated price carries the premium
//   D  credits on sale, so the block and the pages that explain payment offer
//      the credits header (and A, with credits off, offers none)
// The block also names the free trial a caller has left on a proof-of-work
// tool (the X-Trial-Available header's URL; run here until it is used up).
// Checked on a flat tool, a proof-of-work tool and the metered route: the
// price equals /api/pricing and the accept it names, the metered block names
// the model the caller sent, the links answer, and nothing but the caller's
// own inputs and the total is in the block.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ownStoreEnv } from "./lib/own-stores.js";
import { paymentGuide, quoteInputs, usdText, HOW_TO_PAY_PATH, HOW_SENTENCE, PAY_HEADING } from "../src/payment-guide.js";
import { REFUND_TERMS_PATH } from "../src/refund-terms-path.js";
import { TRIAL_LIMITS_LABEL, TRIAL_PER_TOOL_HOUR, TRIAL_IP_HOUR, TRIAL_LIMITS_WORDS, CREDITS_HEADER, CREDITS_BUYER_SENTENCE, creditsBuyerNote, trialSentence, creditsNoSdkSentence } from "../src/no-wallet-paths.js";
import { waitUntil } from "./lib/wait-until.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE_TREE = process.env.PAYMENT_GUIDE_BASE_TREE ? resolve(process.env.PAYMENT_GUIDE_BASE_TREE) : "";
const ORIGIN = "https://tools.example";
const OP = "eip155:137", BASE_NET = "eip155:8453";
const PREMIUM_USD = 0.001;
// The whole block, and the most it may add to a 402 body.
const BLOCK_KEYS = ["price", "network", "how", "quote", "noWallet", "credits", "docs", "howToPay", "mcp", "refundTerms"];
// Body only (the PAYMENT-REQUIRED header never carries the block, checked
// below). 600 until the block named the trial and the credits header; the
// largest served block is a proof-of-work tool with credits on sale. The
// example answer is not linked from the block: the mirrored offer carries it
// (extensions.bazaar.info.output.example), and a link did not fit the bound
// on the body's own fields (scripts/test-bazaar-contracts.js).
const MAX_ADDED_BYTES = 850;

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const microOf = (usd) => Math.round(Number(String(usd ?? "").replace(/[^0-9.]/g, "")) * 1e6);

// ---- Part 1: pure ---------------------------------------------------------------
{
  const g = paymentGuide({ price: "$0.010", network: "base", baseUrl: `${ORIGIN}/` });
  ok(JSON.stringify(Object.keys(g)) === JSON.stringify(["price", "network", "how", "docs", "howToPay", "mcp", "refundTerms"]), `a flat tool's block: ${Object.keys(g).join(",")}`);
  ok(g.price === "$0.010" && g.network === "base" && g.how === HOW_SENTENCE, "it states the price as given, the network it is for, and one sentence on paying");
  ok(g.docs === `${ORIGIN}/llms.txt` && g.howToPay === `${ORIGIN}${HOW_TO_PAY_PATH}` && g.mcp === `${ORIGIN}/mcp`, "the three links are on the server's origin (a trailing slash folded)");
  ok(g.refundTerms === `${ORIGIN}${REFUND_TERMS_PATH}`, "the refund terms document is linked on the server's origin");
  const pow = paymentGuide({ price: "$0.001", network: "base", baseUrl: ORIGIN, powEligible: true });
  ok(pow.noWallet?.method === "proof-of-work" && pow.noWallet.price === "free" && pow.noWallet.how === `${ORIGIN}/api/pow`, "a proof-of-work tool names the free path and its documented flow");
  ok(!("noWallet" in g), "control: a tool without a free tier names no wallet-free path");
  ok(paymentGuide({ price: "see /api/pricing", network: "base", baseUrl: ORIGIN }) === null && paymentGuide({ price: "$0.01", network: "", baseUrl: ORIGIN }) === null, "no readable price or no network: no block");
  // The trial a caller has left, and the credits header.
  const trial = { url: `${ORIGIN}/api/hash?trial=1`, limits: TRIAL_LIMITS_LABEL };
  const full = paymentGuide({ price: "$0.001", network: "base", baseUrl: ORIGIN, powEligible: true, trial, credits: true });
  ok(JSON.stringify(Object.keys(full)) === JSON.stringify(BLOCK_KEYS.filter((k) => k !== "quote")), `the fullest flat block, in order: ${Object.keys(full).join(",")}`);
  ok(full.noWallet.trial.url === trial.url && full.noWallet.trial.limits === undefined && TRIAL_LIMITS_LABEL === `${TRIAL_PER_TOOL_HOUR} per tool per hour, ${TRIAL_IP_HOUR} per hour per client`, `a trial left is named with the gate's own limits (${full.noWallet.trial.limits})`);
  ok(!("trial" in pow.noWallet) && !("trial" in (paymentGuide({ price: "$0.001", network: "base", baseUrl: ORIGIN, powEligible: false, trial }).noWallet || {})), "control: no trial left, or no proof-of-work tool: no trial named");
  ok(full.credits.header === CREDITS_HEADER && CREDITS_HEADER === "Authorization: Bearer a402_<key>" && JSON.stringify(Object.keys(full.credits)) === '["header","note"]', `credits on sale: the one header (${full.credits.header})`);
  ok(full.credits.note === creditsBuyerNote(ORIGIN) && full.credits.note.includes(`buys it by card at ${ORIGIN}/credits;`) && /ask your operator/.test(full.credits.note) && /person buys the key by card in a browser/.test(CREDITS_BUYER_SENTENCE) && /asks its operator/.test(CREDITS_BUYER_SENTENCE), "and that a person buys it in a browser, so an agent asks its operator (the short note here, the full sentence on the pages)");
  ok(!("credits" in g) && !("credits" in pow), "control: credits not offered to the builder: no credits field");
  ok(full.how === HOW_SENTENCE && full.docs === g.docs && full.howToPay === g.howToPay, "the x402 sentence and the links are unchanged beside them");
  ok(usdText(0.0105) === "$0.0105" && usdText(0.002) === "$0.002" && usdText(1) === "$1" && usdText(0.0000019) === "$0.000002", "a quote is spelled to the micro-dollar with trailing zeros cut");
  ok(JSON.stringify(quoteInputs({ model: "anthropic/claude-haiku-5.5", max_tokens: 200, messages: [] }, "187")) === JSON.stringify({ model: "anthropic/claude-haiku-5.5", requestBytes: 187, maxOutputTokens: 200 }), "a quote echoes the model sent, the request size and the output cap");
  ok(JSON.stringify(quoteInputs({ model: "x".repeat(300), max_tokens: -5 }, undefined)) === "{}" && !("model" in quoteInputs({ model: "<script>" }, 0)) && !("model" in quoteInputs({ model: { a: 1 } }, 0)), "a model id that is not shaped like one, a missing size and a bad cap are left out");
  ok(quoteInputs({ max_completion_tokens: 64 }, 10).maxOutputTokens === 64 && quoteInputs({ max_output_tokens: 32 }, 10).maxOutputTokens === 32, "the output cap is read under each wire's name");
  ok(Buffer.byteLength(JSON.stringify({ payment: paymentGuide({ price: "$0.123456", network: "robinhood", baseUrl: "https://agent402.tools", powEligible: true, trial: { url: "https://agent402.tools/api/unit-convert-temperature-scale?trial=1", limits: TRIAL_LIMITS_LABEL }, credits: true, quote: quoteInputs({ model: "a".repeat(120), max_tokens: 128000 }, 4_000_000) }) })) <= MAX_ADDED_BYTES + 250, "the largest block stays small (every field at once, with a long model id and route)");
}

// ---- Part 2: the served 402 ---------------------------------------------------------
const facilitator = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    if (req.url === "/supported") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ kinds: [BASE_NET, OP].map((network) => ({ x402Version: 2, scheme: "exact", network })), extensions: [], signers: {} }));
    }
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const stub = `http://127.0.0.1:${facilitator.address().port}`;

// The metered route quotes from the upstream cost table and, without one,
// refuses to quote (every request then reads the floor). CI passes the private
// table; a run with no table in its environment boots on the placeholder table
// (docs/example-upstream-costs.json), so the metered checks below measure a
// quote, not the table's absence.
const COST_TABLE_ENV = (process.env.UPSTREAM_COSTS_JSON || process.env.UPSTREAM_COSTS_FILE)
  ? {}
  : { UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: join(ROOT, "docs", "example-upstream-costs.json"), UPSTREAM_COSTS_OPTIONAL: "" };
const children = [];
async function boot(label, extra, cwd = ROOT) {
  const env = {
    ...process.env, ...ownStoreEnv(`payment-guide-${label}`), ...COST_TABLE_ENV,
    PORT: "0", FREE_MODE: "", NODE_ENV: "test", BASE_URL: ORIGIN, TARGET_URL: "",
    NETWORK: "base", PAYMENT_NETWORKS: "base,polygon",
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD",
    FACILITATOR_URL: stub, SOLVADOR_KEY: "test-key", SOLVADOR_FACILITATOR_URL: stub, ROBINHOOD_RELAYER_KEY: "",
    NETWORK_PRICE_PREMIUMS: `${OP}=${PREMIUM_USD}`, NETWORK_PRICE_FLOORS: "",
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "",
    MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", OPENROUTER_API_KEY: "", GATEWAY_NANOPAYMENTS: "",
    FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
    MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true",
    FRONT_DOOR_402: "", PAYMENT_REQUIRED_BODY: "", FIRST_CALL_ALLOWANCE: "", PAYMENT_GUIDE_402: "",
    ...extra,
  };
  const child = spawn(process.execPath, ["src/server.js"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const port = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`${label} did not start: ${log.slice(-800)}`)), 120_000);
    const tick = setInterval(() => { const m = log.match(/listening on :(\d+)/); if (m) { clearInterval(tick); clearTimeout(t); res(Number(m[1])); } }, 100);
    child.on("exit", (c) => { clearInterval(tick); clearTimeout(t); rej(new Error(`${label} exited ${c}: ${log.slice(-800)}`)); });
  });
  const url = `http://127.0.0.1:${port}`;
  await waitUntil(async () => { try { return (await fetch(`${url}/health`)).ok; } catch { return false; /* booting */ } }, { deadlineMs: 120_000, stepMs: 250 });
  bootLogs.set(url, () => log);
  bootChildren.set(url, child);
  return url;
}
// A server reads the facilitator's /supported once as it boots and offers
// only the networks that read confirmed. Three servers boot at once here, and
// on a busy runner one of them can miss that read and come up offering fewer
// networks: its 402 then differs from its neighbor's by a whole accept, which
// is not what this suite compares. Each boot is held to the networks its
// environment names; one that came up short is stopped, its boot lines about
// the read are printed, and it is booted again alone (twice at most).
const bootLogs = new Map(), bootChildren = new Map();
const networksOf = async (url) => { try { return (await (await fetch(`${url}/api/pricing`)).json()).payment?.networks || []; } catch { return []; } };
let reboots = 0;
async function bootOffering(want, label, extra, cwd = ROOT) {
  for (let attempt = 0; ; attempt++) {
    const url = await boot(attempt ? `${label}-again${attempt}` : label, extra, cwd);
    const offered = await networksOf(url);
    if (JSON.stringify([...offered].sort()) === JSON.stringify([...want].sort())) return url;
    const lines = String(bootLogs.get(url)?.() || "").split("\n").filter((l) => /supported|facilitator|WARNING/i.test(l)).slice(0, 8);
    console.log(`# boot ${label} offered ${JSON.stringify(offered)}, wanted ${JSON.stringify(want)} (attempt ${attempt + 1}); its boot lines: ${JSON.stringify(lines.map((l) => l.slice(0, 200)))}`);
    if (attempt >= 2) return url;
    reboots++;
    try { bootChildren.get(url)?.kill("SIGTERM"); } catch { /* already gone */ }
  }
}
const METERED_BODY = { model: "anthropic/claude-haiku-5.5", messages: [{ role: "user", content: "Name three rivers." }], max_tokens: 200 };
const REQUESTS = {
  flat: { path: "/api/extract", body: { url: "https://example.com/" } },
  pow: { path: "/api/hash", body: { text: "hello" } },
  metered: { path: "/v1/metered/chat/completions", body: METERED_BODY },
  meteredEmpty: { path: "/v1/metered/chat/completions", body: {} },
  // A request large enough that its quote is above the route's list price.
  meteredLarge: { path: "/v1/metered/chat/completions", body: { model: "anthropic/claude-opus-5", messages: [{ role: "user", content: "Name three rivers." }], max_tokens: 8000 } },
};
const ask = async (url, { path, body }, headers = {}) => {
  const r = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* reported by the caller */ }
  let header = null;
  try { header = JSON.parse(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8")); } catch { /* none */ }
  return { status: r.status, text, json, header, bytes: Buffer.byteLength(text) };
};
const acceptOn = (body, network) => (body?.accepts || []).find((a) => a.network === network && a.scheme === "exact");

try {
  const [D, A, B, C] = await Promise.all([
    // Credits on sale (a placeholder card key: nothing here reaches the processor).
    bootOffering(["base", "polygon"], "credits", { CREDITS_SALES: "on", STRIPE_SECRET_KEY: "sk_test_payment_guide_placeholder" }),
    bootOffering(["base", "polygon"], "a", {}),
    BASE_TREE ? bootOffering(["base", "polygon"], "base-tree", {}, BASE_TREE) : bootOffering(["base", "polygon"], "off", { PAYMENT_GUIDE_402: "off" }),
    bootOffering(["polygon"], "c", { NETWORK: "polygon", PAYMENT_NETWORKS: "polygon" }),
  ]);
  {
    const [na, nb, nc] = await Promise.all([networksOf(A), networksOf(B), networksOf(C)]);
    ok(JSON.stringify([...na].sort()) === '["base","polygon"]' && JSON.stringify([...nb].sort()) === '["base","polygon"]' && JSON.stringify(nc) === '["polygon"]', `control: each boot offers the networks its environment names (A ${JSON.stringify(na)}, B ${JSON.stringify(nb)}, C ${JSON.stringify(nc)}; ${reboots} booted again)`);
  }
  const B_NAME = BASE_TREE ? "the batch base tree" : "the block switched off";
  const pricing = await (await fetch(`${A}/api/pricing`)).json();
  const listed = (path) => (pricing.endpoints || []).find((e) => e.path === path) || (pricing.llmGateway?.tiers || []).find((t) => t.path === path);
  ok((pricing.endpoints || []).length > 400 && JSON.stringify(pricing.payment?.premiumUsdByNetwork) === JSON.stringify({ polygon: PREMIUM_USD }), `boot A offers Base and Polygon with the premium published (${JSON.stringify(pricing.payment?.networks)})`);

  const got = {};
  for (const [name, reqSpec] of Object.entries(REQUESTS)) got[name] = { a: await ask(A, reqSpec), b: await ask(B, reqSpec) };

  // PAYMENT_GUIDE_PRINT=1 prints each block as served, for a report.
  if (process.env.PAYMENT_GUIDE_PRINT) for (const [name, { a }] of Object.entries(got)) console.log(`# ${name}: ${JSON.stringify({ payment: a.json?.payment })}`);

  // -- the block, per kind of route --
  for (const name of ["flat", "pow", "metered", "meteredEmpty"]) {
    const { a } = got[name];
    const p = a.json?.payment;
    ok(a.status === 402 && p && typeof p === "object", `${name}: the 402 carries a payment block`);
    if (!p) continue;
    ok(Object.keys(p).every((k) => BLOCK_KEYS.includes(k)) && p.how === HOW_SENTENCE, `${name}: only the documented keys (${Object.keys(p).join(",")})`);
    const base = acceptOn(a.json, BASE_NET), op = acceptOn(a.json, OP);
    ok(p.network === "base" && base && microOf(p.price) === Number(base.amount), `${name}: the price ${p.price} is the Base accept's amount (${base?.amount})`);
    ok(op && Number(op.amount) === Number(base?.amount) + microOf(PREMIUM_USD), `${name}: control, the Polygon accept asks the premium on top (${op?.amount}), so the block names its network`);
    ok(p.docs === `${ORIGIN}/llms.txt` && p.howToPay === `${ORIGIN}${HOW_TO_PAY_PATH}` && p.mcp === `${ORIGIN}/mcp`, `${name}: the links are on the public origin`);
    ok(!/credit|a402_|mpp|tempo|card/i.test(JSON.stringify(p)), `${name}: the block offers nothing this boot does not sell`);
  }
  {
    const p = got.flat.a.json?.payment || {};
    ok(p.price === listed("/api/extract")?.price, `flat: the price is /api/pricing's own string (${p.price} vs ${listed("/api/extract")?.price})`);
    ok(!("noWallet" in p) && !("quote" in p) && !got.flat.a.json.altPayment, "flat: no free path and no quote on a wallet-only flat tool");
  }
  {
    const p = got.pow.a.json?.payment || {};
    ok(p.price === listed("/api/hash")?.price && listed("/api/hash")?.computePayable === true, `proof-of-work tool: the price is /api/pricing's (${p.price})`);
    ok(p.noWallet?.method === "proof-of-work" && p.noWallet.price === "free" && p.noWallet.how === `${ORIGIN}/api/pow`, `proof-of-work tool: the block names the free path (${JSON.stringify(p.noWallet)})`);
    ok(Object.keys(got.pow.a.json)[0] === "altPayment" && typeof got.pow.a.json.altPayment.challengeUrl === "string", "proof-of-work tool: altPayment is still the first key, with its challenge link");
  }
  {
    const p = got.metered.a.json?.payment || {};
    const row = listed("/v1/metered/chat/completions");
    const range = (pricing.endpoints || []).find((e) => e.path === "/v1/metered/chat/completions")?.quoteRange || {};
    ok(p.quote?.model === METERED_BODY.model, `metered: the block names the model the caller sent (${p.quote?.model})`);
    ok(got.metered.a.json.howToCall?.body?.model !== METERED_BODY.model, "metered: control, howToCall still shows the catalog example, a different model");
    ok(p.quote?.maxOutputTokens === 200 && p.quote.requestBytes === Buffer.byteLength(JSON.stringify(METERED_BODY)), `metered: and the caller's own size and cap (${JSON.stringify(p.quote)})`);
    ok(JSON.stringify(Object.keys(p.quote || {})) === JSON.stringify(["model", "requestBytes", "maxOutputTokens"]), "metered: the quote holds the caller's inputs only: no cost, rate or markup field");
    ok(microOf(p.price) >= microOf(range.minUsd) && microOf(p.price) <= microOf(range.maxUsd), `metered: the quote ${p.price} is inside /api/pricing's range (${range.minUsd}..${range.maxUsd})`);
    // A quote above the list price: the block states this request's own
    // price, the amount its accept asks, never the route's list price.
    const big = got.meteredLarge.a.json?.payment || {};
    const bigBase = acceptOn(got.meteredLarge.a.json, BASE_NET);
    ok(Number(bigBase?.amount) > microOf(row?.price), `metered, a large request: control, its Base accept asks more than the list price (${bigBase?.amount} vs ${row?.price}; the floor here means the boot read no cost table)`);
    ok(microOf(big.price) === Number(bigBase?.amount) && big.price !== row?.price && big.quote?.maxOutputTokens === 8000, `metered, a large request: payment.price ${big.price} is the amount in the same 402's accept (${bigBase?.amount}), not the list price ${row?.price}`);
    const e = got.meteredEmpty.a.json?.payment || {};
    ok(microOf(e.price) === microOf(row?.price) && !("model" in (e.quote || {})), `metered, a body that names nothing: the floor /api/pricing lists (${e.price} vs ${row?.price}) and no model`);
  }

  // -- additive: every pre-existing field equals B's --
  for (const name of Object.keys(REQUESTS)) {
    const { a, b } = got[name];
    const { payment, ...rest } = a.json || {};
    ok(b.status === 402 && !("payment" in (b.json || {})), `${name}: control, ${B_NAME} answers the same 402 without the block`);
    ok(isDeepStrictEqual(rest, b.json), `${name}: every other body field deep-equals ${B_NAME}`);
    ok(JSON.stringify(Object.keys(rest)) === JSON.stringify(Object.keys(b.json || {})), `${name}: in the same order (${Object.keys(a.json || {}).join(",")})`);
    ok(isDeepStrictEqual(a.json?.accepts, b.json?.accepts) && JSON.stringify(a.json?.accepts) === JSON.stringify(b.json?.accepts), `${name}: accepts is byte-identical`);
    ok(a.header && isDeepStrictEqual(a.header, b.header) && !JSON.stringify(a.header).includes("howToPay"), `${name}: the PAYMENT-REQUIRED header is the same object and does not carry the block`);
    const added = a.bytes - b.bytes;
    ok(added > 0 && added <= MAX_ADDED_BYTES, `${name}: the body grew ${added} bytes (${b.bytes} -> ${a.bytes}), at most ${MAX_ADDED_BYTES}`);
  }

  // -- the trial: named while this caller has one, with the header's URL; it runs; then it is not named --
  {
    const call = (q = "") => fetch(`${A}/api/hash${q}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }) });
    const first = await call();
    const fb = await first.json();
    const headerUrl = first.headers.get("x-trial-available");
    ok(headerUrl === `${ORIGIN}/api/hash?trial=1` && fb.payment?.noWallet?.trial?.url === headerUrl && fb.payment.noWallet.trial.limits === undefined, `proof-of-work tool: the block names the trial URL the X-Trial-Available header carries, with its limits (${JSON.stringify(fb.payment?.noWallet?.trial)})`);
    ok(!("trial" in (got.flat.a.json?.payment?.noWallet || {})) && !got.flat.a.json?.payment?.noWallet, "wallet-only tool: no trial and no free path named");
    const runs = [];
    for (let i = 0; i < TRIAL_PER_TOOL_HOUR; i++) { const r = await call("?trial=1"); runs.push(`${r.status}/${r.headers.get("x-trial-accepted")}/${Boolean(r.headers.get("payment-response"))}`); await r.arrayBuffer(); }
    ok(runs.every((x) => x === "200/true/false"), `the trial URL runs the tool with no payment and no puzzle, ${TRIAL_PER_TOOL_HOUR} time(s) (${runs.join(", ")})`);
    const spent = await call("?trial=1");
    const sb = await spent.json();
    ok(spent.status === 402 && spent.headers.get("x-trial-exhausted") === "true" && spent.headers.get("x-trial-limits") === TRIAL_LIMITS_LABEL && !spent.headers.get("x-trial-available"), `past the per-tool figure the trial answers 402 and says so (${spent.status}, ${spent.headers.get("x-trial-limits")})`);
    ok(sb.payment?.noWallet?.method === "proof-of-work" && !("trial" in sb.payment.noWallet), "and that 402's block names proof-of-work and no trial");
    const wallet = await fetch(`${A}/api/extract?trial=1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(REQUESTS.flat.body) });
    ok(wallet.status === 402 && !wallet.headers.get("x-trial-accepted") && !wallet.headers.get("x-trial-available"), `control: a wallet-only tool takes no trial (${wallet.status})`);
  }

  // -- the API reference types the trial's default limits: the gate's, read with none of its variables set --
  {
    const label = execFileSync(process.execPath, ["--input-type=module", "-e", 'import("./src/no-wallet-paths.js").then((m) => console.log(m.TRIAL_LIMITS_LABEL))'],
      { cwd: ROOT, encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^TRIAL_/.test(k))) }).trim();
    const row = readFileSync(join(ROOT, "wiki", "API-Reference.md"), "utf8").split("\n").find((l) => l.startsWith("| Free trial (`?trial=1`")) || "";
    ok(row.includes(`| ${label} |`) && /Proof-of-work tools only/.test(row), `wiki/API-Reference.md lists the trial with the default limits (${label}) and its scope`);
  }

  // -- the example answer: in the mirrored offer of the same body, so the block needs no link to it --
  {
    for (const name of ["flat", "pow"]) {
      const example = got[name].a.json?.extensions?.bazaar?.info?.output?.example;
      ok(example && Object.keys(example).length > 0 && !("exampleAnswer" in (got[name].a.json?.payment || {})), `${name}: the 402 body carries the published example answer in its mirrored offer (${Object.keys(example || {}).slice(0, 4).join(", ")})`);
    }
  }

  // -- credits: offered where a key pays and one can be bought, and nowhere else --
  {
    const on = await ask(D, REQUESTS.flat);
    const c = on.json?.payment?.credits;
    ok(on.status === 402 && c?.header === CREDITS_HEADER && c.note === creditsBuyerNote(ORIGIN) && on.json.cardCredits === `${ORIGIN}/credits`, `credits on sale: a wallet-only tool's block names the one header and who buys the key, beside the body's cardCredits link (${JSON.stringify(c)}, ${on.json.cardCredits})`);
    ok(on.json.payment.how === HOW_SENTENCE && JSON.stringify(on.json.accepts) === JSON.stringify(got.flat.a.json.accepts), "and the x402 sentence and the offer are the ones a boot without credits serves");
    ok(!("credits" in (got.flat.a.json?.payment || {})) && !("credits" in (got.pow.a.json?.payment || {})), "control: credits not on sale, no credits field");
    const dPricing = await (await fetch(`${D}/api/pricing`)).json();
    const bound = (dPricing.endpoints || []).find((e) => e.identityBound === true && e.method === "POST");
    const br = bound ? await fetch(`${D}${bound.path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }) : null;
    const bb = br ? await br.json().catch(() => null) : null;
    ok(bound && br.status === 402 && bb?.payment && !("credits" in bb.payment) && !("cardCredits" in bb), `credits on sale: an identity-bound tool, which a key does not pay, names no credits header and no credits link (${bound?.path}, ${br?.status})`);
    const added = Buffer.byteLength(JSON.stringify({ payment: (await ask(D, REQUESTS.pow)).json?.payment })) - 2;
    ok(added <= MAX_ADDED_BYTES, `the largest served block (a proof-of-work tool, credits on sale) is ${added} bytes, at most ${MAX_ADDED_BYTES}`);
    // The pages that explain payment say the same, each from the same sentences.
    const md = await (await fetch(`${D}/agents.md`)).text();
    const offMd = await (await fetch(`${A}/agents.md`)).text();
    const tick = (x) => `\`${x}\``;
    ok(md.includes(creditsNoSdkSentence({ code: tick })) && md.includes(CREDITS_BUYER_SENTENCE) && md.includes(trialSentence({ code: tick })) && md.includes(TRIAL_LIMITS_WORDS), "/agents.md (the block's howToPay): the credits header, who buys the key, and the trial with its limits");
    ok(!offMd.includes(CREDITS_BUYER_SENTENCE) && !offMd.includes("Credits key") && offMd.includes(trialSentence({ code: tick })), "control: credits not on sale, /agents.md names no credits key and still names the trial");
    const full = await (await fetch(`${D}/llms-full.txt`)).text();
    ok(full.includes(creditsNoSdkSentence()) && full.includes(CREDITS_BUYER_SENTENCE) && full.includes(trialSentence({ code: tick })), "/llms-full.txt: the same three sentences");
    const text = (html) => html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    const scripts = text(await (await fetch(`${D}/docs/scripts`)).text());
    const offScripts = text(await (await fetch(`${A}/docs/scripts`)).text());
    ok(scripts.includes("no x402 client and nothing to sign") && scripts.includes(CREDITS_BUYER_SENTENCE) && scripts.includes("curl cannot sign, so this small script does:") && scripts.includes("To pay from curl alone, use a credits key."), "/docs/scripts: the credits key is the way with nothing to sign, a person buys it, and the wallet section points back to it");
    ok(!offScripts.includes(CREDITS_BUYER_SENTENCE) && !offScripts.includes("To pay from curl alone") && offScripts.includes("curl cannot sign, so this small script does:"), "control: credits not on sale, /docs/scripts offers neither and keeps the x402 steps");
    const pay = text(await (await fetch(`${D}/how-to-pay`)).text());
    const offPay = text(await (await fetch(`${A}/how-to-pay`)).text());
    ok(pay.includes(creditsNoSdkSentence()) && pay.includes(CREDITS_BUYER_SENTENCE) && pay.includes(trialSentence()), "/how-to-pay: the same, with the trial under the free tier");
    ok(!offPay.includes(CREDITS_BUYER_SENTENCE) && offPay.includes(trialSentence()), "control: credits not on sale, /how-to-pay names the trial only");
  }

  // -- a refused credential keeps its own explanation --
  {
    const r = await ask(A, REQUESTS.flat, { authorization: "Bearer a402_00000000000000000000" });
    ok(r.status !== 200 && !r.json?.payment, "a request that presented a credential gets no payment block");
  }

  // -- an x402 header: one that does not decode is first contact; one that decodes and is refused is not --
  {
    for (const name of ["payment-signature", "x-payment"]) {
      const bad = await ask(A, REQUESTS.flat, { [name]: "!!!not base64!!!" });
      ok(bad.status === 402 && bad.json?.reason === "malformed-header" && typeof bad.json?.payment === "object" && bad.json.payment.price === got.flat.a.json?.payment?.price,
        `a ${name} header that does not decode is treated as first contact: the 402 carries the payment block beside reason malformed-header (${bad.status}, ${bad.json?.reason}, ${bad.json?.payment?.price})`);
    }
    // A well-formed v2 exact payment for this route that no key signed.
    const accept = acceptOn(got.flat.a.json, BASE_NET);
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      x402Version: 2, resource: got.flat.a.header?.resource, accepted: accept,
      payload: { signature: `0x${"11".repeat(65)}`, authorization: { from: "0x000000000000000000000000000000000000bEEF", to: accept?.payTo, value: accept?.amount, validAfter: "0", validBefore: String(now + 300), nonce: `0x${"22".repeat(32)}` } },
    };
    const refused = await ask(A, REQUESTS.flat, { "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") });
    ok(!!accept && refused.status === 402 && !("payment" in (refused.json || {})), `a header that decodes and is refused gets no payment block (${refused.status}, reason ${refused.json?.reason}, keys ${Object.keys(refused.json || {}).join(",")})`);
  }

  // -- the primary network carries a premium: the stated price does too --
  {
    const r = await ask(C, REQUESTS.flat);
    const p = r.json?.payment || {};
    const op = acceptOn(r.json, OP);
    const cPricing = await (await fetch(`${C}/api/pricing`)).json();
    const list = (cPricing.endpoints || []).find((e) => e.path === "/api/extract")?.price;
    const premium = cPricing.payment?.premiumUsdByNetwork?.polygon;
    ok(p.network === "polygon" && op && microOf(p.price) === Number(op.amount), `premium chain: the price ${p.price} is the Polygon accept's amount (${op?.amount})`);
    ok(premium === PREMIUM_USD && microOf(p.price) === microOf(list) + microOf(premium), `premium chain: and equals /api/pricing's list price plus its published premium (${list} + ${premium})`);
  }

  // -- the links answer on this server --
  {
    const llms = await fetch(`${A}/llms.txt`);
    const agents = await fetch(`${A}/agents.md`);
    const agentsText = await agents.text();
    const pow = await fetch(`${A}/api/pow`);
    const mcp = await fetch(`${A}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) });
    const terms = await fetch(`${A}${REFUND_TERMS_PATH}`);
    const termsDoc = await terms.json().catch(() => null);
    ok(llms.status === 200 && agents.status === 200 && pow.status === 200 && mcp.status === 200, `the linked pages answer (${llms.status}, ${agents.status}, ${pow.status}, mcp ${mcp.status})`);
    ok(terms.status === 200 && termsDoc?.document === "agent402-refund-terms", `the refund terms link answers its document (${terms.status})`);
    ok(new RegExp(`^## ${PAY_HEADING}$`, "m").test(agentsText) && HOW_TO_PAY_PATH === `/agents.md#${PAY_HEADING.toLowerCase()}`, "and /agents.md has the Pay heading the howToPay link names");
  }
} catch (e) {
  failed++;
  console.error(`FAIL - ${e?.stack || e}`);
} finally {
  for (const c of children) c.kill("SIGTERM");
  facilitator.close();
}
console.log(`\n${failed ? "FAILED" : "OK"}: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
