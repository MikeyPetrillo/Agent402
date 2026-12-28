// What every public surface says about a credits top-up paid from a wallet,
// with the switch off and with the route selling. Off (the default), each
// one reads exactly as it did: the sentences of /terms that the route would
// change, the refund terms, the conformance cell, the OpenAPI document, the
// agent-facing documents, the answer's top-up fields and the /status row.
// Selling, each states only what the code does, and none uses a word this
// product must not. Also the status word's legend, the screen's place in the
// list of screened rails and the operator's word for it. Last, two boots of
// the real server (port 0, own stores): switched off, and switched on with
// nothing the route needs, where it must sell nothing and say what is missing.
// Offline: nothing reaches a chain, a relay or production.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serverSource } from "./lib/server-source.js";
import { bootServer } from "./lib/boot-server.js";

looseCreditsChecks();
delete process.env.CREDITS_MPP_PURCHASE;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const S = await import("../src/credits-sales.js");
const COPY = await import("../src/credits-purchase-copy.js");
const { termsPage } = await import("../src/terms.js");
const { refundClauses, refundClauseText } = await import("../src/refund-terms.js");
const { conformanceRails } = await import("../src/conformance.js");
const { PAYER_SCREEN_RAILS } = await import("../src/payer-screen-rails.js");
const { openapiSpec } = await import("../src/pages.js");
const { llmsFullTxt } = await import("../src/seo.js");
const { agentsMd } = await import("../src/front-door.js");
const { howToPayPage } = await import("../src/how-to-pay.js");
const ST = await import("../src/status.js");
const { STATUS_FIELD_WORDS, FIELD_WORD_LEGEND } = await import("../src/gateway-status-legend.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const B = "https://agent402.tools";
const FULL = { CREDITS_MPP_PURCHASE: "on", CREDITS_SALES: "on", MPP_SECRET_KEY: "s", STATE_DATABASE_URL: "postgres://x", DATABASE_URL: "postgres://x", REDIS_URL: "redis://x", TEMPO_API_KEY: "k", TEMPO_RECIPIENT_ADDRESS: "0x2222222222222222222222222222222222222222" };
/** Run `fn` with the route selling (or with `env` over that), and put the environment back. */
function selling(fn, env = {}) {
  const keep = {};
  for (const [n, v] of Object.entries({ ...FULL, ...env })) { keep[n] = process.env[n]; if (v === undefined) delete process.env[n]; else process.env[n] = v; }
  try { return fn(); } finally { for (const [n, v] of Object.entries(keep)) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } }
}
const BANNED = /\u2014|deposit|withdraw|wallet balance|your USDC|held for you|\bgift/i;
const text = (html) => String(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

ok(S.creditsApiPurchaseOn() === false && selling(() => S.creditsApiPurchaseOn()) === true && S.creditsApiPurchaseOn() === false, "setup: the route is off, sells inside the helper, and is off again after it");

// ---- the three sentences of /terms the route changes -------------------------------
{
  ok(COPY.creditsRefundRequestAside() === "" && COPY.creditsDailyLimitOutcome() === "a purchase past that is refunded in full and issues no key" && /^any unspent prepaid balance is refunded to the payment method that bought it, or, where that method can no\nlonger be credited, in the way the law requires$/.test(COPY.creditsWindDownRefundPhrase()), "switched off, each of the three sentences is the one /terms had");
  const off = text(termsPage(B));
  ok(/a purchase past that is refunded in full and issues no key/.test(off) && /any unspent prepaid balance is refunded to the payment method that bought it, or, where that method can no longer be credited, in the way the law requires/.test(off) && !/paid from a wallet|wallet-top-ups|sent by hand/.test(off), "switched off, /terms prints them and says nothing of a wallet top-up");
  const on = selling(() => ({ aside: COPY.creditsRefundRequestAside(), limit: COPY.creditsDailyLimitOutcome(), wind: COPY.creditsWindDownRefundPhrase(), page: text(termsPage(B)), para: COPY.creditsPurchaseTermsParagraph() }));
  ok(/only the part bought at checkout is refunded this way/.test(on.aside) && /stays on the key, and the key keeps working/.test(on.aside) && /href="#wallet-top-ups"/.test(on.aside), "selling, a refund request is said to return only what was bought at checkout, the wallet's part staying on a working key");
  ok(/a top-up paid from a wallet past it is refused before its payment is sent/.test(on.limit) && /refunded in full and issues no key/.test(on.limit), "selling, the daily limit says a wallet top-up past it is refused before its payment is sent");
  ok(/to the wallet address that sent it, in the stablecoin it paid with, sent by hand/.test(on.wind) && /in the way the law requires/.test(on.wind), "selling, the wind-down sentence says the unspent part of a wallet payment goes back to the wallet that sent it, by hand");
  ok(on.page.includes(text(on.aside).trim()) && on.page.includes(text(on.limit)) && on.page.includes(text(on.wind)) && on.page.includes(text(on.para).trim().slice(0, 200)), "selling, /terms prints all three and the wallet paragraph");
  ok(!/a purchase past that is refunded in full and issues no key\b(?!,)/.test(on.page.replace(on.limit, "")) && !/that bought it, or, where that method/.test(on.page), "selling, /terms no longer prints the sentences a wallet top-up would make untrue");
  ok(!BANNED.test([on.aside, on.limit, on.wind, on.para].join(" ")) && !/\bby card\b/.test(on.para.split("New York")[0]), "none of it has an em dash or a word this product must not use, and it does not say a key is bought by card alone");
}

// ---- the refund terms ----------------------------------------------------------------
{
  const offIds = refundClauses().map((c) => c.id);
  let unknown = false;
  try { refundClauseText("credits-wallet-top-up"); } catch { unknown = true; }
  ok(!offIds.includes("credits-wallet-top-up") && unknown, "switched off, the refund terms have no wallet top-up clause");
  const on = selling(() => ({ ids: refundClauses().map((c) => c.id), clause: refundClauses().find((c) => c.id === "credits-wallet-top-up"), text: refundClauseText("credits-wallet-top-up"), page: text(termsPage(B)) }));
  ok(on.ids.includes("credits-wallet-top-up") && on.ids.filter((id) => id !== "credits-wallet-top-up").join() === offIds.join(), "selling, one clause is added and the others are as they were, in order");
  ok(on.text === `${COPY.WALLET_TOPUP_FINAL_SENTENCE} ${COPY.WALLET_TOPUP_REPAY_SENTENCE}` && !BANNED.test(on.text), "the clause is the two sentences /terms states, word for word");
  ok(on.page.includes(text(on.text)), "and /terms prints the clause's text");
}

// ---- the conformance document and the list of screened rails ---------------------------
{
  const cellOf = (rails) => rails.find((r) => r.id === "credits" || r.rail === "credits" || /credits/i.test(String(r.id || r.rail || r.name || "")))?.features?.sanctionsScreening;
  const off = cellOf(conformanceRails());
  const on = selling(() => cellOf(conformanceRails()));
  ok(off && off.supported === false && /runs no screen of its own/.test(off.note || off.detail || JSON.stringify(off)), `switched off, the credits rail's screening cell is the one it had (${JSON.stringify(off).slice(0, 90)})`);
  ok(on && /paying wallet and every address that signed for it/.test(JSON.stringify(on)) && /while a list is not loaded or is out of date, no top-up is sold/.test(JSON.stringify(on)) && !/bought by card/.test(JSON.stringify(on)) && !BANNED.test(JSON.stringify(on)), "selling, the cell says a top-up's paying wallet is screened by this server and that none is sold while a list is unreadable");
  const rail = PAYER_SCREEN_RAILS["credits-wallet-top-up"];
  ok(rail && /paying wallet/.test(rail.identifier) && existsSync(join(ROOT, rail.source)) && /createPurchaseScreen/.test(readFileSync(join(ROOT, rail.source), "utf8")), "the screen is listed among the screened rails with the file that runs it");
}

// ---- the OpenAPI document ---------------------------------------------------------------
{
  const off = openapiSpec(B, {});
  ok(!off.paths?.["/api/credits/purchases"] && !off.paths?.["/api/credits/purchases/{id}"] && !/credits\/purchases/.test(JSON.stringify(off)), "switched off, the OpenAPI document does not name the route");
  const on = selling(() => openapiSpec(B, {}));
  const post = on.paths?.["/api/credits/purchases"]?.post, get = on.paths?.["/api/credits/purchases/{id}"]?.get;
  ok(post?.operationId === "topUpCreditsKey" && get?.operationId === "getCreditsTopUp", "selling, it lists the purchase and its status read");
  const codes = Object.keys(post?.responses || {});
  ok(["200", "202", "400", "401", "402", "403", "409", "413", "503"].every((c) => codes.includes(c)), `the purchase lists every answer the route gives (${codes.join(",")})`);
  ok(!codes.includes("429") && !/429/.test(JSON.stringify(post)), "and no 429: this route does not turn a buyer away for pace");
  const params = (post?.parameters || []).map((p) => `${p.in}:${p.name}:${p.required ? "required" : "optional"}`);
  ok(params.includes("header:Idempotency-Key:required") && params.some((p) => /^header:X-Api-Key:/.test(p)), `it names the Idempotency-Key as required and the key's header (${params.join(" ")})`);
  ok(!post["x-payment-info"] && !BANNED.test(JSON.stringify([post, get])) && !/bought by card/.test(JSON.stringify(post)), "it is not offered as a paid tool, and its words are clean");
  const offAgain = openapiSpec(B, {});
  ok(JSON.stringify(offAgain) === JSON.stringify(off), "and the document is as it was once the route stops selling");
}

// ---- the agent-facing documents ------------------------------------------------------------
{
  ok(COPY.creditsPurchaseAgentSentence(B) === "", "switched off, the agent sentence is empty");
  const sentence = selling(() => COPY.creditsPurchaseAgentSentence(B));
  ok(/POST https:\/\/agent402\.tools\/api\/credits\/purchases/.test(sentence) && /\/api\/credits\/purchases\/setup/.test(sentence) && /is final and is not refunded on request/.test(sentence) && /for business use/.test(sentence) && !BANNED.test(sentence), "selling, it names the route, where the request is described, and that the top-up is final");
  const docs = { "llms-full.txt": (c) => llmsFullTxt(B, c), "agents.md": (c) => agentsMd(B, c), "how-to-pay": (c) => text(howToPayPage(B, c)) };
  for (const [name, render] of Object.entries(docs)) {
    let off = null, on = null, err = null;
    try { off = render({}); on = selling(() => render({})); } catch (e) { err = String(e?.message || e); }
    ok(!err && !/credits\/purchases/.test(off) && on.includes("/api/credits/purchases") && on.includes("is final and is not refunded on request"), `${name}: silent while off, one sentence while selling${err ? ` (${err})` : ""}`);
  }
  // Credits on sale either way; only the switch differs.
  const offFields = selling(() => S.creditsTopupFields(B), { CREDITS_MPP_PURCHASE: undefined }), onFields = selling(() => S.creditsTopupFields(B));
  ok(!("topupFromWallet" in offFields) && offFields.topup === `${B}/credits` && onFields.topupFromWallet === `${B}/api/credits/purchases/setup` && Object.keys(offFields).every((k) => onFields[k] === offFields[k]), "an answer that names where to top up adds the wallet route's description only while it sells");
  ok(!("topupFromWallet" in S.creditsTopupFields(B)), "and never while credits are not on sale");
}

// ---- the /status row ---------------------------------------------------------------------------
{
  const row = ST.SWITCHED_RAIL_COMPONENTS.find((c) => c.key === "rail_credits-topup");
  ok(row && /^Real .+, proven daily by our own paid check\.$/.test(row.blurb) && /credits top-up on Tempo over MPP/.test(row.blurb), "the row follows the rail rows' wording");
  ok(row.on() === false && !ST.switchedRailKeysOn().includes("rail_credits-topup") && !ST.railComponentsNow().some((c) => c.key === "rail_credits-topup"), "switched off, /status has no such row");
  const on = selling(() => ({ on: row.on(), keys: ST.switchedRailKeysOn(), now: ST.railComponentsNow().map((c) => c.key), asset: row.asset }));
  ok(on.on === true && on.keys.includes("rail_credits-topup") && on.now.includes("rail_credits-topup"), "selling, the row is shown");
  ok(on.asset === "USDC.e, OUSD", `with no token list set it names the Tempo method's default tokens (${on.asset})`);
  const two = selling(() => row.asset, { TEMPO_CURRENCY: "usdc,pathusd,usdc" });
  ok(two === "USDC.e, pathUSD", `with a list set it names each token once, by its label, in order (${two})`);
  const canary = readFileSync(join(ROOT, "scripts/paid-canary.js"), "utf8");
  ok(/noteRail\("credits-topup"/.test(canary) && /railFail\("credits-topup"/.test(canary), "the daily canary records the leg the row reads");
}

// ---- the status word -------------------------------------------------------------------------------
{
  const words = STATUS_FIELD_WORDS.creditsPurchases?.status;
  ok(Array.isArray(words) && ["ok", "attention", "missing", "off", "unknown"].every((w) => words.includes(w)) && words.length === 5, `the word's values are listed (${(words || []).join(",")})`);
  const legend = FIELD_WORD_LEGEND.creditsPurchases || {};
  ok(typeof legend.attention === "string" && typeof legend.missing === "string" && !BANNED.test(`${legend.attention} ${legend.missing}`), "attention and missing each have a sentence");
  const server = serverSource();
  const at = server.indexOf("async function creditsPurchasesField()");
  const field = at < 0 ? "" : server.slice(at, at + 420);
  ok(/if \(creditsApiPurchaseSwitch\(\)\) return \{ creditsPurchases: \{ status: await creditsPurchasesWord\(\) \} \};/.test(field) && /if \(!_creditsPurchaseKept\) return \{\};/.test(field) && /return word === "attention" \? \{ creditsPurchases: \{ status: word \} \} : \{\};/.test(field) && /\.\.\.\(await creditsPurchasesField\(\)\),/.test(server), "the word is on the gateway status while the switch is on, and with it off only as attention for a purchase already made");
  // The route closed with records behind it: built only when the route is not, from the store's own counts, and only its GET is served.
  ok(/if \(!_creditsPurchase && _credits && stateDbEnabled\(\)\) \{/.test(server) && /keptCreditsPurchase\(\{ records: \(\) => createPurchaseStore\(\)\.countByState\(\), build: buildCreditsPurchase \}\)/.test(server) && /startPurchaseLoops\(_creditsPurchaseKept/.test(server), "with the route closed the server reads the purchase records once and, when any stand, runs the same sweeps on them");
  ok(/const service = _creditsPurchase \|\| \(name === "get" \? _creditsPurchaseKept : null\);/.test(server), "and of the three routes only the state of a purchase is served from it");
  ok(/app\.get\("\/__operator\/credits-purchases\.json"/.test(server), "the operator's view is a route of the app itself");
}

// ---- nothing in the default configuration turns it on ---------------------------------------------------
{
  const cfg = JSON.parse(readFileSync(join(ROOT, "docs/configuration.json"), "utf8"));
  const flat = JSON.stringify(cfg);
  ok(/CREDITS_MPP_PURCHASE/.test(flat), "the switch is in the configuration reference");
  for (const f of ["railway.toml", "railway.json", "Dockerfile", ".env.example"]) {
    const p = join(ROOT, f);
    if (!existsSync(p)) continue;
    ok(!/CREDITS_MPP_PURCHASE\s*[=:]\s*"?on/.test(readFileSync(p, "utf8")), `${f} does not turn the switch on`);
  }
  ok(S.creditsApiPurchaseSwitch({}) === false && S.creditsApiPurchaseSwitch({ CREDITS_MPP_PURCHASE: "true" }) === false && S.creditsApiPurchaseSwitch({ CREDITS_MPP_PURCHASE: "on" }) === true, "the switch is off unless it is exactly on");
}

// ---- the booted server: off, and on with nothing it needs -------------------------------------------------
{
  const OP = "o".repeat(40);
  const base = { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", AGENT402_OPERATOR_TOKEN: OP, REDIS_URL: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", SERVICE_WIND_DOWN: "" };
  const read = async (srv) => {
    const j = async (path, init) => { const r = await fetch(`${srv.url}${path}`, init); let b = null; try { b = await r.json(); } catch { b = null; } return { status: r.status, body: b }; };
    return {
      gw: (await j("/api/gateway-status")).body || {},
      setup: await j("/api/credits/purchases/setup"),
      post: await j("/api/credits/purchases", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": "k1" }, body: "{}" }),
      status: await j("/api/credits/purchases/cp_0123456789abcdef01234567"),
      opNo: await j("/__operator/credits-purchases.json"),
      op: await j("/__operator/credits-purchases.json", { headers: { "X-Operator-Token": OP } }),
      pricing: (await j("/api/pricing")).body || {},
      terms: await (await fetch(`${srv.url}/terms`)).text(),
    };
  };
  let off = null, on = null, err = null;
  try {
    const a = await bootServer({ env: base, unset: ["CREDITS_MPP_PURCHASE"], stores: "credits-purchase-surfaces-off" });
    try { off = await read(a); } finally { await a.stop(); }
    const b = await bootServer({ env: { ...base, CREDITS_MPP_PURCHASE: "on" }, stores: "credits-purchase-surfaces-on" });
    try { on = await read(b); } finally { await b.stop(); }
  } catch (e) { err = String(e?.message || e).slice(0, 200); }
  ok(!err && off && on, `the server boots with the switch off and with it on${err ? ` (${err})` : ""}`);
  if (off && on) {
    ok(!("creditsPurchases" in off.gw), "switched off, the gateway status has no creditsPurchases word");
    ok(off.setup.status === 404 && off.post.status === 404 && off.status.status === 404, `switched off, the three routes answer 404 (${off.setup.status} ${off.post.status} ${off.status.status})`);
    ok(off.opNo.status === 404 && off.op.status === 200 && off.op.body.switch === false && off.op.body.selling === false, `switched off, the operator's view says so, and only to the operator (${off.opNo.status} ${off.op.status})`);
    ok(!off.pricing?.credits?.purchase && !/wallet-top-ups/.test(off.terms), "switched off, /api/pricing and /terms do not name it");
    ok(on.gw.creditsPurchases?.status === "missing" && Object.keys(on.gw.creditsPurchases).join() === "status", `switched on with nothing it needs, the word reads missing and carries nothing else (${JSON.stringify(on.gw.creditsPurchases)})`);
    ok(on.setup.status === 404 && on.post.status === 404 && on.status.status === 404, `and the routes still answer 404: nothing is sold (${on.setup.status} ${on.post.status} ${on.status.status})`);
    const missing = on.op.body?.missing || [];
    ok(on.op.status === 200 && on.op.body.switch === true && on.op.body.selling === false && ["MPP_SECRET_KEY", "state database", "shared store", "Tempo method"].every((m) => missing.includes(m)), `the operator's view lists what is missing (${missing.join(", ")})`);
    ok(on.opNo.status === 404, "and it refuses a caller with no operator token");
    ok(!on.pricing?.credits?.purchase && !/wallet-top-ups/.test(on.terms), "while it does not sell, /api/pricing and /terms do not name it either");
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
