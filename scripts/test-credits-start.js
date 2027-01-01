// scripts/test-credits-start.js
// "What do you want to get done?" after a credits purchase and on the balance
// page (src/credits-start.js, assets/js/credits-start.js). Real credits store
// and gate, real account routes, pages and browser scripts; the tools, Stripe
// and the mail are stubs. Offline. What this pins:
//   - six choices, each at its catalog price, and one whose tool is not
//     listed, not configured or not paid from credits is dropped;
//   - nothing is spent until the press; the press takes the price on the
//     button, once however often it is sent, and never a higher one;
//   - the balance's own limits, a revoked key and another account's balance
//     refuse as on any credits call; a failed run costs nothing and says why;
//   - a write from another site, or with no session, is refused;
//   - no key in an address, a log line, the page's requests or the run's answer;
//   - the count: one per button per day, sent with no cookie, nothing else kept;
//   - the purchase email links the six, and a link runs nothing;
//   - in Chromium at 360 to 1440 px, light and dark: no overflow, no finding under the
//     wrap rules, no jump when a choice opens, every control
//     named, the whole path by keyboard, results announced.
// SHOTS=<dir> also saves screenshots.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), "credits-start-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
Object.assign(process.env, { CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_OPS_COUNTS_FILE: join(TMP, "ops.json"), EMAIL_FROM: "credits@agent402.tools", ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "", COMPANY_POSTAL_ADDRESS: "PO Box 1, Test Town, NC 00000" });
delete process.env.POSTHOG_API_KEY; delete process.env.GA_MEASUREMENT_ID;
looseCreditsChecks();
const mails = [];
const netFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => { if (!/zeptomail/i.test(String(url))) return netFetch(url, init); mails.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); };
const logs = [];
for (const k of ["log", "warn", "error"]) { const was = console[k]; console[k] = (...a) => { logs.push(a.join(" ")); was(...a); }; }

const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
const { createCreditsAccount, mountCreditsAccount, accountSecretFrom, ACCOUNT_COOKIE } = await import("../src/credits-account.js");
const { creditsAccountPage } = await import("../src/credits-account-page.js");
const { creditsThanksPage } = await import("../src/credits-page.js");
const { createCreditsStart, startTemplate, startChoices, startLinks, START_IDS } = await import("../src/credits-start.js");
const { setCoverageReadiness } = await import("../src/credits-coverage.js");
const { creditsOpsSummary, flushCreditsOps, CREDITS_OPS_EVENTS, pressedEvent } = await import("../src/credits-ops-counts.js");
const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
const { createIdempotency } = await import("../src/idempotency.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createLimiter } = await import("../src/rate-limit.js");
const { salePathOf } = await import("../src/sale-path.js");
const loop = await import("../src/mcp-loopback.js");
const { waitUntil } = await import("./lib/wait-until.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const near = (a, b) => Math.abs(a - b) < 1e-9;

// ---- the catalog: the six tools, at the prices the test sets
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const runs = [], vias = [];
let failWith = null;
const def = (route, slug, price, input, out, extra = {}) => [route, { route, slug, name: slug, category: "test", price, discovery: { input }, out, ...extra }];
const CATALOG = Object.fromEntries([
  def("POST /api/transcribe", "transcribe", "$0.020", { url: "https://agent402.tools/fixtures/sample-speech.wav" }, { text: "Hi, this is the sample recording." }, { modelBacked: true }),
  def("POST /api/pdf-to-markdown", "pdf-to-markdown", "$0.003", { url: "https://agent402.tools/fixtures/sample-invoice.pdf" }, { markdown: "Sample invoice. Total 12.34 USD." }),
  def("GET /api/weather-current", "weather-current", "$0.002", { lat: 1, lon: 1 }, { current: { condition: "Partly cloudy", temperature: 22.4, feelsLike: 21.8, unit: "°C", windSpeed: 12.5, windUnit: "km/h", humidity: 55 }, attributionText: "Weather data by Open-Meteo.com (CC BY 4.0).", place: { name: "Paris", region: "Île-de-France", country: "France", credit: "Place data from GeoNames (CC BY 4.0)." } }),
  def("POST /api/extract", "extract", "$0.001", { url: "https://agent402.tools/guides/x402-in-5-minutes" }, { title: "x402 in 5 minutes", markdown: "<img src=x onerror=alert(1)> Body text." }),
  def("POST /api/image-gen", "image-gen", "$0.030", { prompt: "x" }, { image: PNG, aiGenerated: true }, { modelBacked: true }),
  def("GET /api/answer", "answer", "$0.08", { q: "x" }, { answer: "Panels are taken apart and the glass is reused.", citations: [{ url: "https://www.example.org/a" }, { url: "javascript:alert(1)" }], aiGenerated: true }, { modelBacked: true }),
]);

// ---- what is offered
const BASE = "https://agent402.tools";
{
  const c = startChoices(CATALOG, BASE);
  ok(c.map((x) => x.id).join() === START_IDS.join() && c.length === 6, `six choices (${c.map((x) => x.label).join(", ")})`);
  ok(c.find((x) => x.id === "speech").price === "$0.02" && c.find((x) => x.id === "pages").price === "$0.001", "each at its catalog price");
  const { pageText } = await import("./lib/html-text.js");
  const copied = [...startTemplate(c).matchAll(/data-name="the call">[\s\S]*?<pre>([\s\S]*?)<\/pre>/g)].map((m) => pageText(m[1].replace(/<wbr>/g, "")).replace(/\s+/g, " ").trim());
  ok(copied.length === 6 && copied.every((x, i) => x.includes("Bearer YOUR_CREDITS_KEY") && x.includes(c[i].def.route.split(" ")[1]) && !/a402_/.test(x)), "the call to copy names the route and a key placeholder");
  const without = (patch) => startChoices({ ...CATALOG, ...patch }, BASE).map((x) => x.id);
  ok(!without({ "POST /api/image-gen": undefined }).includes("images"), "a tool its switch has off is dropped");
  ok(!without({ "POST /api/image-gen": { ...CATALOG["POST /api/image-gen"], identityBound: true } }).includes("images") && !without({ "GET /api/answer": { ...CATALOG["GET /api/answer"], quote: () => 1 } }).includes("research"), "one credits do not pay, or with no fixed price, is dropped");
  setCoverageReadiness((s) => s !== "transcribe");
  ok(!startChoices(CATALOG, BASE).some((x) => x.id === "speech"), "one this server is not configured for is dropped");
  setCoverageReadiness(null);
  CATALOG["GET /api/weather-current"].price = "$0.004";
  ok(startChoices(CATALOG, BASE).find((x) => x.id === "weather").price === "$0.004" && creditsAccountPage(BASE, { start: startChoices(CATALOG, BASE) }).includes("Run it for $0.004"), "a repriced tool reprices its button");
  CATALOG["GET /api/weather-current"].price = "$0.002";
  ok(!/credits-start/.test(creditsAccountPage(BASE, { start: [] })) && !/credits-start/.test(creditsThanksPage("cs_x", BASE, { start: [] })), "nothing offered: neither page carries the section");
  const longer = (cat) => /Up to 4 minutes\.( Up to 10 minutes costs (\$[\d.]+))?/.exec(pageText(startTemplate(startChoices(cat, BASE)))) || [];
  ok(longer({ ...CATALOG, "POST /api/transcribe-pro": { slug: "transcribe-pro", price: "$0.10", route: "POST /api/transcribe-pro" } })[2] === "$0.10" && longer(CATALOG)[0] === "Up to 4 minutes.", "what a longer recording costs is said beside the field, at its live price");
  ok(/In your connected AI app/.test(creditsThanksPage("cs_x", BASE, { start: c, connector: true })) && !/In your connected AI app/.test(creditsThanksPage("cs_x", BASE, { start: c, connector: false })), "the line for an AI app shows only while the connector is on");
  ok(START_IDS.every((i) => CREDITS_OPS_EVENTS.includes(pressedEvent(i))), "every choice has its counter");
}

// ---- the server
const sessions = {};
const stripe = {
  checkout: { sessions: { retrieve: async (id) => sessions[id], create: async () => ({ id: "cs_n", url: "https://checkout.stripe.com/x" }) } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: 500, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const credits = createCredits({ stripe, baseUrl: BASE, storeDir: join(TMP, "credits"), startLinks: () => startLinks(CATALOG, BASE), log: () => {} });
const buy = async (id, email) => { sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email }, metadata: { credits_pack: "credits-5" } }; return credits.claim(id); };
let A = await buy("cs_a", "a@x.com"); const B = await buy("cs_b", "b@x.com");
ok(A.status === "minted" && CREDIT_PACKS["credits-5"].cents === 500, "a $5 balance is bought");

const app = express();
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const port = server.address().port, U = `http://127.0.0.1:${port}`;
const account = createCreditsAccount({ credits, baseUrl: U, secret: accountSecretFrom("sk_test"), sendEmail: async () => true, store: createJsonDocument({ name: "acct", file: join(TMP, "acct.json"), log: () => {} }), ipLimiter: null, emailLimiter: null, sweepEveryMs: 0 });
const start = createCreditsStart({ catalog: () => CATALOG, baseUrl: U, loopback: createMcpMppLoopback({ port }), balanceOf: async (k) => (await credits.grantAccount(k, "balance-page"))?.balanceUsd, runMs: 1_500 });
const seen = []; // every request the server got: method, address, headers, body
app.use(express.json());
app.use((req, _res, next) => { seen.push({ m: req.method, url: req.originalUrl, cookie: req.headers.cookie || "", body: JSON.stringify(req.body || {}), auth: req.headers.authorization || "" }); next(); });
app.use(loop.stripMcpMarker);
app.use("/js", express.static(join(ROOT, "assets", "js")));
app.use("/fonts", express.static(join(ROOT, "assets", "fonts")));
let shownStart = () => start.choices();
// The catalog's own categories, as the balance page offers them for the "May not buy" rule.
const { CATEGORIES } = await import("../src/pages.js");
const CATS = Object.entries(CATEGORIES).map(([id, v]) => ({ id, label: v.label }));
mountCreditsAccount(app, { express, account, credits, baseUrl: U, categories: () => CATS, salesOn: () => true, clientIp: () => "203.0.113.5", writeLimiter: null, packs: () => [{ id: "credits-5", usd: 5 }], capUsd: () => 100, start, startLimiter: createLimiter("credits-start-test", { perMin: 1000, perHour: 10000 }), log: () => {},
  page: { account: () => creditsAccountPage(U, { packs: [{ id: "credits-5", usd: 5 }], start: shownStart(), categories: CATS }), verify: () => "", notice: () => "", noticeOff: () => "" } });
app.get("/", (_q, res) => res.type("html").send(creditsThanksPage("", U, { start: [] })));
app.get("/credits/thanks", (_q, res) => res.type("html").send(creditsThanksPage("cs_a", U, { start: shownStart(), connector: true })));
app.get("/credits/thanks/claim", (_q, res) => res.json({ status: "minted", key: A.key, keyId: A.keyId, balanceUsd: 5 }));
app.get("/api/find", (req, res) => res.json(/nothing/.test(req.query.q) ? { results: [] } : { results: [{ slug: "fx-rate", name: "Exchange rate", price: "$0.001" }, { slug: "fx-timeseries", name: "Exchange rate history", price: "$0.002" }] }));
app.use(credits.gate((m, p) => { const d = CATALOG[`${m} ${p}`]; return d ? { priceUsd: Number(d.price.slice(1)), slug: d.slug, category: d.category, categoryLabel: "Test bench" } : null; }, { grantOf: loop.loopbackGrantOf, onCharge: loop.noteGrantCharge, onHold: loop.noteGrantHold, voidedOf: loop.grantCallVoided }));
app.use(createIdempotency({ isCatalogRoute: (req) => Boolean(CATALOG[`${req.method} ${req.path}`]) }));
app.use(async (req, res) => {
  const d = CATALOG[`${req.method} ${req.path}`];
  if (!d) return res.status(404).json({ error: "none" });
  if (!req.creditsSettling) return res.status(402).json({ error: "pay" });
  runs.push({ slug: d.slug, input: req.method === "GET" ? { ...req.query } : req.body }); vias.push(salePathOf(req));
  if (failWith) return res.status(failWith.status).json({ error: failWith.error });
  if (d.waitMs) await new Promise((r) => setTimeout(r, d.waitMs));
  res.json(d.out);
});

// ---- the run
const signIn = async (email) => (await account.redeem(account.signInToken(email))).sid;
let sidA = await signIn("a@x.com");
const SAME = { "sec-fetch-site": "same-origin" };
let n = 0;
const press = () => `press-${String(++n).padStart(20, "0")}`;
const keys = [A.key, B.key];
const run = async (body, { sid = sidA, headers = SAME } = {}) => {
  const r = await fetch(`${U}/credits/account/start/run`, { method: "POST", headers: { "content-type": "application/json", ...headers, ...(sid ? { cookie: `${ACCOUNT_COOKIE}=${sid}` } : {}) }, body: JSON.stringify({ key: A.keyId, press: press(), ...body }) });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
const bal = (k = A) => credits.balance(k.key).balanceUsd;
{
  const at = bal();
  const r = await run({ choice: "weather", priceUsd: 0.002 });
  ok(r.status === 200 && near(at - bal(), 0.002) && near(r.j.chargedUsd, 0.002) && near(r.j.balanceUsd, bal()), `a press runs the example and takes the price on the button (${JSON.stringify(r.j).slice(0, 160)})`);
  ok(/^Paris, Île-de-France, France: Partly cloudy, 22\.4 °C/.test(r.j.shown.text) && /Open-Meteo\.com \(CC\u00a0BY\u00a04\.0\)/.test(r.j.shown.text) && /GeoNames \(CC\u00a0BY\u00a04\.0\)/.test(r.j.shown.text) && runs.at(-1).input.place === "Paris", "the answer is worded, with its source credited");
  ok(vias.at(-1) === "http", "the sale is not booked as the connector's");
  const id = press(), before = runs.length, b1 = bal();
  const [x, y] = [await run({ choice: "pdfs", priceUsd: 0.003, press: id }), await run({ choice: "pdfs", priceUsd: 0.003, press: id })];
  ok(x.status === 200 && y.status === 200 && x.j.shown.text === y.j.shown.text && runs.length === before + 1 && near(b1 - bal(), 0.003) && near(y.j.chargedUsd, 0.003), "one press sent twice runs and is charged once");
  const b2 = bal(), up = await run({ choice: "speech", priceUsd: 0.01 });
  ok(up.status === 409 && up.j.price === "$0.02" && near(b2, bal()), `a price above the button's is not taken ("${up.j.error}")`);
  const custom = await run({ choice: "pages", priceUsd: 0.001, input: { url: "https://evil.example/" }, params: { url: "https://evil.example/" } });
  ok(custom.status === 200 && runs.at(-1).input.url === CATALOG["POST /api/extract"].discovery.input.url, "a run takes the one field and nothing else the request names");
  const own = await run({ choice: "weather", priceUsd: 0.002, value: "  Austin, TX " });
  ok(own.status === 200 && runs.at(-1).input.place === "Austin, TX" && near(own.j.chargedUsd, 0.002), "the person's own place runs, at the same price");
  const ranAt = runs.length, b4 = bal();
  const badValues = [["weather", ""], ["weather", "x".repeat(101)], ["weather", { a: 1 }], ["pages", "javascript:alert(1)"], ["pages", "example.org"], ["pages", "https://u:p@example.org/"], ["research", "y".repeat(401)], ["images", "z".repeat(1001)]];
  const refusals = [];
  for (const [choice, value] of badValues) refusals.push(await run({ choice, value, priceUsd: 1 }));
  ok(refusals.every((x) => x.status === 400 && x.j.field === true && x.j.why) && runs.length === ranAt && near(b4, bal()), `an empty, too long or malformed value is refused before anything runs (${[...new Set(refusals.map((x) => x.j.why))].join(" ")})`);
  ok((await run({ choice: "images", value: "z".repeat(1000), priceUsd: 0.03 })).j.chargedUsd === 0.03, "the longest value costs what the button says");
  ok((await run({ choice: "research", priceUsd: 0.08 })).j.shown.text.endsWith("https://www.example.org/a") && (await run({ choice: "images", priceUsd: 0.03 })).j.shown.src.startsWith("data:image/png;base64,"), "sources are web addresses only; a picture comes as a picture");
}
{
  const at = bal(), count = runs.length;
  failWith = { status: 502, error: "The source did not answer. Nothing was charged." };
  const f = await run({ choice: "pdfs", priceUsd: 0.003 });
  ok(f.status === 502 && f.j.error === "The source did not answer. Nothing was taken from your balance." && near(at, bal()), `a failed run costs nothing and says why ("${f.j.error}")`);
  failWith = null;
  CATALOG["POST /api/pdf-to-markdown"].waitMs = 3_000;
  const slow = await run({ choice: "pdfs", priceUsd: 0.003 });
  CATALOG["POST /api/pdf-to-markdown"].waitMs = 0;
  const slowAt = at;
  ok(slow.status === 504 && slow.j.error === "It did not finish in time. Nothing was taken from your balance.", `a run past its time says so ("${slow.j.error}")`);
  await waitUntil(() => credits.balance(A.key).heldUsd === 0, { deadlineMs: 15_000 }).catch(() => {});
  ok(near(slowAt, bal()), "and takes nothing, though the tool answered later");
  const b1 = bal();
  credits.setLimits(A.keyId, "a@x.com", { dailyUsd: null, perCallUsd: 0.01 });
  const lim = await run({ choice: "images", priceUsd: 0.03 });
  ok(lim.status === 402 && /per-call limit/.test(lim.j.error) && /Nothing was taken from your balance/.test(lim.j.error) && near(b1, bal()), `the balance's own per-call limit refuses it ("${lim.j.error}")`);
  credits.setLimits(A.keyId, "a@x.com", { dailyUsd: 0.001, perCallUsd: null });
  ok(/daily limit/.test((await run({ choice: "images", priceUsd: 0.03 })).j.error), "and its daily limit");
  credits.setLimits(A.keyId, "a@x.com", { dailyUsd: null, perCallUsd: null });
  // The "May not buy" rule refuses a run from the page as it does a key's call.
  await credits.setLimits(A.keyId, "a@x.com", { blockedCategories: ["test"] });
  const ranBefore = runs.length;
  const cat = await run({ choice: "images", priceUsd: 0.03 });
  ok(cat.status === 402 && cat.j.error === 'This tool is in the topic "Test bench", which the "May not buy" list on this balance blocks. Change the list on the balance page. Nothing was charged for this call. Nothing was taken from your balance.' && !/wallet/i.test(cat.j.error) && near(b1, bal()) && runs.length === ranBefore, `a category the balance may not buy refuses the run, uncharged ("${cat.j.error}")`);
  await credits.setLimits(A.keyId, "a@x.com", { blockedCategories: ["elsewhere"] });
  const catOk = await run({ choice: "weather", priceUsd: 0.002 });
  ok(catOk.status === 200 && near(b1 - bal(), 0.002), `a rule on another category leaves the run as it was (${catOk.status})`);
  await credits.setLimits(A.keyId, "a@x.com", { blockedCategories: [] });
  ok(credits.balance(A.key).limits === undefined, "and the rule clears");
  // "Ask me above": a run from the page above the amount waits for a yes, then the same run goes once.
  await credits.setLimits(A.keyId, "a@x.com", { askAboveUsd: 0.01 });
  const b2 = bal(), ranAsk = runs.length;
  const waits = await run({ choice: "images", priceUsd: 0.03 });
  const waiting = (await credits.balancesForEmail("a@x.com")).find((x) => x.keyId === A.keyId).approvals;
  ok(waits.status === 402 && waits.j.error.startsWith('This call costs up to $0.03, above the $0.01 "Ask me above" amount set on this balance, so it was not run and waits for the holder of the balance to approve it on the balance page. Once approved, send the same call again within 10 minutes.') && /Nothing was taken from your balance\.$/.test(waits.j.error) && near(b2, bal()) && runs.length === ranAsk && waiting.length === 1 && waiting[0].tool === "image-gen", `a run above the "Ask me above" amount is refused, uncharged, and waits on the balance ("${waits.j.error}")`);
  await credits.decideApproval(A.keyId, "a@x.com", waiting[0].id, true);
  const went = await run({ choice: "images", priceUsd: 0.03 });
  const second = await run({ choice: "images", priceUsd: 0.03 });
  ok(went.status === 200 && second.status === 402 && runs.length === ranAsk + 1 && near(b2 - bal(), 0.03), `approved, the same run goes once and is charged once; pressed again it is asked about again (${went.status}, ${second.status})`);
  await credits.setLimits(A.keyId, "a@x.com", { askAboveUsd: null });
  const ran = runs.length;
  const other = await run({ choice: "weather", priceUsd: 0.002, key: B.keyId });
  ok(other.status === 404 && near(bal(B), 5) && runs.length === ran, "another account's balance is never spent");
  ok((await run({ choice: "weather", priceUsd: 0.002 }, { sid: null })).status === 401 && (await run({ choice: "weather", priceUsd: 0.002 }, { headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" } })).status === 403 && runs.length === ran, "no session: 401; another site: 403; nothing ran");
  const C = await buy("cs_c", "c@x.com"); const sidC = await signIn("c@x.com");
  credits.revokeFor(C.keyId, "c@x.com");
  ok((await run({ choice: "weather", priceUsd: 0.002, key: C.keyId }, { sid: sidC })).status === 402 && runs.length === ran && count < ran, "a revoked key's balance is not spent");
}

// ---- the count
{
  const pressed = (choice, headers = SAME) => fetch(`${U}/credits/account/start/pressed`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ choice }) });
  await pressed("weather"); await pressed("weather"); await pressed("images"); await pressed("nope"); await pressed("pdfs", { "sec-fetch-site": "cross-site" });
  const c = (await creditsOpsSummary()).today;
  ok(c.pressedWeather === 2 && c.pressedImages === 1 && c.pressedPdfs === 0, "one counter per button; an unknown choice or another site counts nothing");
  await flushCreditsOps();
  const kept = JSON.parse(readFileSync(join(TMP, "ops.json"), "utf8"));
  const day = Object.keys(JSON.parse(JSON.stringify(kept.days ?? kept.body?.days ?? kept)))[0];
  ok(/^\d{4}-\d{2}-\d{2}$/.test(day) && !/[0-9a-f]{12}|@|T\d\d:/.test(JSON.stringify((kept.days ?? kept.body?.days)[day])), `kept: a day and counts, no account and no time (${JSON.stringify(kept).slice(0, 160)})`);
  ok(/counts: await creditsOpsSummary\(\)/.test(readFileSync(join(ROOT, "src/server/operator-credits.js"), "utf8")), "read on the operator's credits view");
}

// ---- the email
{
  const m = mails.find((x) => /credits key/.test(x.subject)), textBody = m.textbody || "", html = m.htmlbody || "";
  ok(START_IDS.every((i) => textBody.includes(`${BASE}/credits/account?do=${i}`) && html.includes(`href="${BASE}/credits/account?do=${i}"`)), "the purchase email links the six");
  ok((textBody.match(/https:\/\/\S+/g) || []).every((u) => !/a402_/.test(u)), "no link carries a key");
}

// ---- the pages, in a browser
// A fresh balance, as after a purchase.
A = await buy("cs_d", "d@x.com"); sidA = await signIn("d@x.com");
// What is left after a run: cut, never more than the balance holds.
{
  const { JSDOM } = await import("jsdom");
  const said = async (balanceUsd) => {
    const w = new JSDOM(`<body>${startTemplate(startChoices(CATALOG, U))}<div id="h"></div></body>`, { url: "https://agent402.tools/credits/account", runScripts: "outside-only", pretendToBeVisual: true }).window;
    w.scrollBy = () => {};
    w.fetch = async () => ({});
    w.a402CreditsRun = { keepPress() {}, showLast() {}, pressSeen() {}, pressOver() {}, showShown() {}, reveal() {}, answerOf: async () => ({ _status: 200, shown: {}, chargedUsd: 0.002, balanceUsd }) };
    w.eval(readFileSync(join(ROOT, "assets/js/credits-start.js"), "utf8"));
    w.document.getElementById("h").appendChild(w.a402CreditsStart.mount(w.document.getElementById("h"), { keyId: A.keyId }) || w.document.createElement("i"));
    const b = w.document.querySelector("#h [data-run]"), line = b.closest(".st-panel").querySelector(".st-said");
    b.closest(".st-panel").querySelector(".st-field input").value = "https://example.com";
    b.click();
    await waitUntil(() => / left\.$/.test(line.textContent), { deadlineMs: 5_000 });
    const t = line.textContent; w.close(); return t;
  };
  const [cut, plain, whole] = [await said(1.9996), await said(1.996), await said(4.35)];
  ok(/ \$1\.999 left\.$/.test(cut) && / \$1\.996 left\.$/.test(plain) && / \$4\.35 left\.$/.test(whole), `what is left is never stated above the balance ("${cut}", "${plain}", "${whole}")`);
}

const { chromium } = await import("playwright");
const browser = await chromium.launch({ args: ["--font-render-hinting=none"] });
try {
  const SHOTS = process.env.SHOTS || "";
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const openPage = async (path, width, theme, sid = sidA) => {
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: "reduce" });
    if (sid) await ctx.addCookies([{ name: ACCOUNT_COOKIE, value: sid, domain: "127.0.0.1", path: "/credits/account", httpOnly: true, sameSite: "Strict" }]);
    const page = await ctx.newPage();
    const errors = []; page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${U}${path}`);
    await page.waitForSelector(".st", { timeout: 8_000 }).catch(async (e) => { console.error("PAGE", path, errors, (await page.content()).replace(/<style[\s\S]*?<\/style>/g, "").slice(0, 200), await page.textContent("main").catch(() => "")); throw e; });
    return { ctx, page, errors };
  };
  // The "May not buy" rule in a balance's spending limits: drawn from the
  // catalog's categories, saved with the limits, and read back on a reload.
  for (const [width, theme] of [[360, "light"], [1024, "dark"]]) {
    const { ctx, page, errors } = await openPage("/credits/account", width, theme);
    const rule = page.locator("fieldset.acct-block").first();
    await rule.waitFor({ timeout: 8_000 });
    const boxes = rule.locator("input[type=checkbox]");
    ok(await rule.locator("legend").textContent() === "May not buy" && await boxes.count() === CATS.length && await rule.locator("input:checked").count() === 0, `${width} px: the rule lists every category, none ticked for a balance with no rule`);
    ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0 && await rule.evaluate((el) => [...el.querySelectorAll("label")].every((l) => l.scrollWidth <= l.clientWidth + 1 && l.getBoundingClientRect().right <= innerWidth)), `${width} px ${theme}: the list fits the page`);
    if (SHOTS) await rule.screenshot({ path: join(SHOTS, `may-not-buy-${width}-${theme}.png`) });
    await rule.getByLabel("AI and compute", { exact: true }).check();
    const section = page.locator(".acct-section", { has: rule });
    await section.getByRole("button", { name: "Save limits" }).click();
    await page.getByText("Limits saved.").waitFor({ timeout: 8_000 });
    ok(JSON.stringify(credits.balance(A.key).limits) === JSON.stringify({ dailyUsd: null, perCallUsd: null, blockedCategories: ["ai"] }), `${width} px: a ticked category is saved with the limits`);
    await page.reload();
    const again = page.locator("fieldset.acct-block").first();
    await again.waitFor({ timeout: 8_000 });
    ok(await again.locator("input:checked").count() === 1 && await again.getByLabel("AI and compute", { exact: true }).isChecked(), `${width} px: the saved rule is shown ticked on the next visit`);
    await again.getByLabel("AI and compute", { exact: true }).uncheck();
    await page.locator(".acct-section", { has: again }).getByRole("button", { name: "Save limits" }).click();
    await page.getByText("Limits saved.").waitFor({ timeout: 8_000 });
    ok(credits.balance(A.key).limits === undefined && errors.length === 0, `${width} px: unticked and saved, the balance has no rule again (${errors.join("; ")})`);
    await ctx.close();
  }
  const overflow = (page) => page.evaluate(() => ({ doc: document.documentElement.scrollWidth - innerWidth, cut: [...document.querySelectorAll(".st button, .st h2, .st h3, .st p, .st pre, .st .ml-code-head")].filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent.slice(0, 30)) }));
  for (const path of ["/credits/thanks", "/credits/account"]) for (const theme of ["light", "dark"]) for (const width of [360, 375, 390, 768, 1024, 1440]) {
    const { ctx, page, errors } = await openPage(path, width, theme);
    ok(await page.locator(".st-panel:not([hidden])").count() === 0, `${path} ${width} px ${theme}: no choice is open until one is pressed`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${path.split("/").pop()}-${width}-${theme}.png`), fullPage: path.endsWith("thanks") });
    const topOf = (id) => page.evaluate((x) => document.querySelector(`[data-choice="${x}"]`).getBoundingClientRect().top, id);
    const jumps = [];
    for (const at of ["top", "end"]) {
      for (const id of ["images", "weather", "speech", "speech", "research", "pdfs", "pdfs"]) {
        await page.evaluate((e) => { const b = document.querySelector(".st-choices").getBoundingClientRect(); window.scrollTo(0, e === "end" ? Math.min(document.body.scrollHeight, scrollY + b.top - 80) : 0); }, at);
        const was = await topOf(id);
        await page.evaluate((x) => document.querySelector(`[data-choice="${x}"]`).click(), id);
        const now = await topOf(id);
        if (Math.abs(now - was) > 1) jumps.push(`${id} ${Math.round(now - was)}px at the ${at}`);
      }
    }
    ok(jumps.length === 0, `${path} ${width} px ${theme}: opening, switching and closing keep the pressed button where it was${jumps.length ? ` (${jumps.join(", ")})` : ""}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('[data-choice="research"]');
    const o = await overflow(page);
    const rows = await page.evaluate(() => { const by = {}; document.querySelectorAll(".st-choices .btn").forEach((b) => { const t = Math.round(b.getBoundingClientRect().top); by[t] = (by[t] || 0) + 1; }); return Object.values(by); });
    ok(o.doc <= 0 && o.cut.length === 0 && new Set(rows).size === 1 && errors.length === 0, `${path} ${width} px ${theme}: nothing cut or past the edge, even rows of choices (${JSON.stringify({ ...o, rows, errors })})`);
    ok(await page.evaluate(() => document.fonts.check("16px Geist")), `${path} ${width} px ${theme}: laid out in the site's own fonts`);
    if (width === 390 || width === 1440) {
      await page.addScriptTag({ path: join(ROOT, "node_modules", "axe-core", "axe.min.js") });
      const bad = await page.evaluate(async () => (await window.axe.run(".st", { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] })).violations.map((v) => `${v.id}: ${v.nodes[0].target}`));
      ok(bad.length === 0, `${path} ${width} px ${theme}: no accessibility violation (axe, WCAG 2.2 AA)${bad.length ? `: ${bad.join("; ")}` : ""}`);
    }
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${path.split("/").pop()}-open-${width}-${theme}.png`), fullPage: path.endsWith("thanks") });
    await ctx.close();
  }
  {
    const before = runs.length, at = bal();
    const { ctx, page } = await openPage("/credits/account?do=weather", 1280, "light");
    ok(await page.isVisible("#st-weather") && !(await page.isVisible("#st-images")) && runs.length === before && near(at, bal()), "an email link opens its example and runs nothing");
    // Keyboard only: to the choice, open it, run it.
    await page.focus('[data-choice="pages"]');
    await page.keyboard.press("Enter");
    ok(await page.getAttribute('[data-choice="pages"]', "aria-expanded") === "true" && await page.getAttribute('[data-choice="weather"]', "aria-expanded") === "false" && runs.length === before, "Enter opens a choice, says so, closes the other, and spends nothing");
    for (let i = 0; i < 12 && await page.evaluate(() => document.activeElement?.getAttribute("data-run")) !== "pages"; i++) await page.keyboard.press("Tab");
    await page.focus("#st-in-pages"); await page.keyboard.press("Enter");
    ok(runs.length === before && await page.evaluate(() => document.activeElement?.getAttribute("data-run")) === "pages", "Enter in the field spends nothing and goes on to the button");
    ok(await page.evaluate(() => document.activeElement?.textContent) === "Run it for $0.001" && await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle) === "solid", "Tab reaches the button, which carries its price and a focus ring");
    CATALOG["POST /api/extract"].waitMs = 400;
    await page.keyboard.press("Enter"); await page.keyboard.press("Enter");
    await page.waitForSelector("#st-pages .st-out:not([hidden])");
    const said = await page.textContent("#st-pages .st-said");
    CATALOG["POST /api/extract"].waitMs = 0;
    ok(/^Done\. \$0\.001 charged\. \$4\.\d+ left\.$/.test(said) && runs.length === before + 1 && near(at - bal(), 0.001), `the press runs once and the charge is said ("${said}")`);
    ok(await page.getAttribute("#st-pages .st-said", "aria-live") === "polite" && await page.evaluate(() => document.activeElement?.getAttribute("data-run")) === "pages", "it is announced and the focus stays on the button");
    ok(await page.locator("#st-pages .st-out img").count() === 0 && /onerror/.test(await page.textContent("#st-pages .st-out")), "a page's markup is shown as text, never run");
    await page.waitForFunction((v) => document.querySelector(".acct-amt").textContent === v, `$${bal().toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1")}`, { timeout: 5_000 }).catch(() => {});
    const card = await page.textContent(".acct-card[data-key]");
    const calls = credits.balance(A.key).calls;
    ok((await page.textContent(".acct-amt")) === `$${bal().toFixed(3)}` && card.includes(`Spent $${(5 - bal()).toFixed(3)}`) && card.includes(calls === 1 ? "1 call" : `${calls} calls`) && !/\b1 calls\b/.test(card), `the balance card is drawn again after a run, to a fraction of a cent (${card.slice(0, 120)})`);
    // The person's own value: in the run, in both lines to copy, with a shell-safe quote.
    const count = runs.length;
    await page.fill("#st-in-pages", "not a link"); await page.click('[data-run="pages"]');
    ok(/starts with https/.test(await page.textContent("#st-err-pages")) && await page.getAttribute("#st-in-pages", "aria-invalid") === "true" && await page.evaluate(() => document.activeElement.id) === "st-in-pages" && runs.length === count, "a malformed link is said at its field, which keeps focus; nothing runs");
    await page.fill("#st-in-pages", "https://example.org/it's?a=1&b=2");
    await page.click('[data-run="pages"]'); await page.waitForSelector("#st-pages .st-out:not([hidden])");
    ok(runs.at(-1).input.url === "https://example.org/it's?a=1&b=2" && await page.textContent('[data-run="pages"]') === "Run it for $0.001", "the changed link is what runs; the price on the button is the same");
    const { execFileSync } = await import("node:child_process");
    const shell = (line) => execFileSync("sh", ["-c", line.replace(/^curl/, "printf '%s\\n'")], { encoding: "utf8" });
    ok(shell(await page.textContent("#st-pages .st-copy pre")).includes(JSON.stringify({ url: "https://example.org/it's?a=1&b=2" })) && (await page.locator("#st-pages .st-copy pre").nth(1).textContent()).endsWith("https://example.org/it's?a=1&b=2"), "the lines to copy follow the field, quoted for a shell");
    await page.click('[data-choice="research"]');
    await page.fill("#st-in-research", 'Why "$HOME" & `id`?');
    ok(new URL(shell(await page.locator("#st-research .st-copy pre").first().textContent()).trim().split("\n").at(-1)).searchParams.get("q") === 'Why "$HOME" & `id`?', "a question with shell characters copies as one safe address");
    await page.click('[data-choice="pages"]');
    failWith = { status: 502, error: "The source did not answer." };
    await page.click('[data-run="pages"]');
    await page.waitForSelector("#st-pages .st-said.bad");
    ok(await page.textContent("#st-pages .st-said") === "The source did not answer. Nothing was taken from your balance." && await page.isHidden("#st-pages .st-out"), "a failure says why and that nothing was charged");
    failWith = null;
    await page.fill("#st-q", "currency"); await page.keyboard.press("Enter");
    await page.waitForSelector(".st-hits li");
    ok(await page.getAttribute(".st-hits a", "href") === "/tools/fx-rate" && await page.textContent(".st-find .st-said") === "2 tools found.", "Find another tool lists the tool search's answers");
    await page.fill("#st-q", "nothing"); await page.keyboard.press("Enter");
    await page.waitForFunction(() => /No tool matches/.test(document.querySelector(".st-find .st-said").textContent));
    ok(await page.locator(".st-hits li").count() === 0, "and says when none matches");
    const unnamed = await page.evaluate(() => [...document.querySelectorAll(".st button, .st input, .st [role=region]")].filter((e) => !(e.getAttribute("aria-label") || e.textContent.trim() || (e.id && document.querySelector(`label[for="${e.id}"]`)))).length);
    ok(unnamed === 0, "every control and result has a name");
    await page.click('[data-choice="images"]'); await page.click('[data-run="images"]');
    await page.waitForSelector("#st-images img");
    ok(await page.getAttribute("#st-images img", "alt") === "A lighthouse at sunrise, painted in watercolor" && /AI-generated/.test((await page.textContent("#st-images .st-out")).replace(/\u2060/g, "")), "a picture has its words and its AI mark");
    if (SHOTS) { await page.click('[data-choice="pages"]'); await page.click('[data-run="pages"]'); await page.waitForSelector("#st-pages .st-out:not([hidden])"); await page.screenshot({ path: join(SHOTS, "account-after-run-1280-light.png") }); }
    await ctx.close();
  }
  {
    // The news box under the balance (src/newsletter-form.js): the script types
    // the signed-in address for the person; joining stays their own tick and press.
    Object.assign(process.env, { NEWSLETTER: "on", EMAIL_FROM: "news@example.test", RESEND_API_KEY: "unused", COMPANY_POSTAL_ADDRESS: "1 Test Road", NEWSLETTER_SECRET: "credits-start-newsletter-secret-0123" });
    const posts = () => seen.filter((r) => /newsletter/.test(r.url) && r.m === "POST").length;
    const { ctx, page, errors } = await openPage("/credits/account", 390, "light");
    ok(await page.inputValue("#nl-balance") === "d@x.com" && !(await page.isChecked('form.nl [name="agree"]')), "signed in, the news box holds the account's address and its tick is off");
    await page.click("form.nl button");
    ok(posts() === 0 && await page.evaluate(() => !document.querySelector("form.nl").checkValidity()), "pressed without the tick, nothing is sent");
    await page.fill("#nl-balance", "other@x.com");
    await page.click('[data-choice="weather"]'); await page.click('[data-run="weather"]'); await page.waitForSelector("#st-weather .st-out:not([hidden])");
    ok(await page.inputValue("#nl-balance") === "other@x.com" && !(await page.isChecked('form.nl [name="agree"]')) && posts() === 0 && errors.length === 0, "an address the person typed stays when the balance is drawn again");
    await ctx.close();
    const out = await (await browser.newContext()).newPage();
    await out.goto(`${U}/credits/account`); await out.waitForSelector("form.nl"); await out.waitForTimeout(300);
    ok(await out.inputValue("#nl-balance") === "", "signed out, the box is empty");
    await out.context().close();
    for (const k of ["NEWSLETTER", "EMAIL_FROM", "RESEND_API_KEY", "COMPANY_POSTAL_ADDRESS", "NEWSLETTER_SECRET"]) delete process.env[k];
  }
  {
    const { ctx, page } = await openPage("/credits/thanks", 390, "light");
    await page.click('[data-choice="weather"]'); await page.click('[data-run="weather"]');
    await page.waitForSelector("#st-weather .st-out:not([hidden])");
    ok(/Paris/.test(await page.textContent("#st-weather .st-out")), "right after a purchase, the first run works from the thanks page");
    await ctx.close();
    const signedOut = await openPage("/credits/thanks", 390, "light", null);
    const at = bal();
    await signedOut.page.click('[data-choice="weather"]'); await signedOut.page.click('[data-run="weather"]');
    await signedOut.page.waitForSelector("#st-weather .st-said.bad a");
    ok(await signedOut.page.getAttribute("#st-weather .st-said a", "href") === "/credits/account?do=weather" && near(at, bal()), "signed out, it links the sign-in and spends nothing");
    await signedOut.ctx.close();
  }
  {
    const counts = seen.filter((r) => r.url.endsWith("/start/pressed"));
    ok(counts.length > 0 && counts.every((r) => !r.cookie && /^\{"choice":"[a-z]+"\}$/.test(r.body)), "the count is sent with no cookie and names the button only");
    const key = new RegExp([...keys, A.key].join("|"));
    ok(!seen.some((r) => key.test(r.url) || key.test(r.body) || key.test(r.auth) || key.test(r.cookie)) && !logs.some((l) => key.test(l)), "no key in any address, request or log line");
  }
  {
    // The wrap suite's own rules (its sitemap never reaches these pages), with
    // each example closed and open: no finding at any width.
    const pages = ["/credits/thanks", "/credits/account", ...START_IDS.map((i) => `/credits/account?do=${i}`)];
    const { spawn } = await import("node:child_process");
    for (const scheme of ["light", "dark"]) {
      let out = "";
      const code = await new Promise((r) => { const c = spawn(process.execPath, [join(ROOT, "scripts/test-wrap-quality.js")], { env: { ...process.env, TARGET_URL: U, WRAP_PAGES: pages.join(","), WRAP_WIDTHS: "1440,1024,768,390,375,360", WRAP_DATA: "0", WRAP_COLOR_SCHEME: scheme, WRAP_COOKIE: `${ACCOUNT_COOKIE}=${sidA};/credits/account`, CREDITS_DIR: "" } }); c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; }); c.on("close", r); });
      if (code !== 0) console.error(out.split("\n").filter((l) => !/^ok/.test(l)).slice(-60).join("\n"));
      ok(code === 0, `the wrap rules hold on ${pages.length} layouts of both pages at six widths, ${scheme}`);
    }
    // The section stays however many calls the balance has paid for; a link still opens its example.
    for (let i = credits.balance(A.key).calls; i < 6; i++) await run({ choice: "pages", priceUsd: 0.001 });
    const ctx = await browser.newContext(); await ctx.addCookies([{ name: ACCOUNT_COOKIE, value: sidA, domain: "127.0.0.1", path: "/credits/account" }]);
    const page = await ctx.newPage(); await page.goto(`${U}/credits/account`); await page.waitForSelector(".acct-card[data-key]");
    await page.waitForSelector(".st");
    const stays = await page.isVisible("#st-q");
    await page.goto(`${U}/credits/account?do=pdfs`); await page.waitForSelector(".st");
    ok(stays && await page.isVisible("#st-pdfs"), "a balance in regular use keeps the examples and the search; a link to an example still opens it");
    await ctx.close();
  }
} finally { await browser.close(); server.closeAllConnections?.(); server.close(); }

// ---- wired into the server: the choices this boot can serve, on both pages
{
  const { bootServer } = await import("./lib/boot-server.js");
  const boot = (env) => bootServer({ stores: "credits-start", timeoutMs: 90_000, args: ["--import", "./scripts/lib/loopback-only-preload.js", "--import", "./scripts/lib/brave-answer-stub-preload.js"], env: { FREE_MODE: "", NETWORK: "base", PAYMENT_NETWORKS: "base", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", FACILITATOR_URL: "http://127.0.0.1:9", STRIPE_SECRET_KEY: "sk_test_stub", CREDITS_DIR: join(TMP, "boot"), MCP_OAUTH: "on", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "", REDIS_URL: "", BRAVE_API_KEY: "", BRAVE_ANSWERS_API_KEY: "", OPENAI_API_KEY: "", OPENROUTER_API_KEY: "", ...env } });
  const offered = (html) => [...html.matchAll(/data-choice="([a-z]+)"/g)].map((m) => m[1]).join();
  let srv = await boot({ CREDITS_SALES: "on", BRAVE_API_KEY: "k" });
  const thanks = await (await fetch(`${srv.url}/credits/thanks?session=cs_x`)).text(), acct = await (await fetch(`${srv.url}/credits/account`)).text();
  ok(offered(thanks) === "pdfs,weather,pages,research" && offered(acct) === offered(thanks), `a booted server offers what it is configured for, on both pages (${offered(acct)})`);
  const r = await fetch(`${srv.url}/credits/account/start/run`, { method: "POST", headers: { "content-type": "application/json", ...SAME }, body: "{}" });
  ok(r.status === 401, `its run needs a session (${r.status})`);
  // Whole runs on the real server: a balance in its store, a signed-in
  // session, its own gate and routes. The answer's upstream is a stub and every
  // other host is refused, so one run succeeds and one fails; offline.
  const theirs = createCredits({ stripe, baseUrl: BASE, storeDir: join(TMP, "boot"), log: () => {} });
  sessions.cs_boot = { id: "cs_boot", mode: "payment", payment_status: "paid", payment_intent: "pi_boot", customer_details: { email: "e@x.com" }, metadata: { credits_pack: "credits-5" } };
  const E = await theirs.claim("cs_boot");
  const token = createCreditsAccount({ credits: theirs, baseUrl: BASE, secret: accountSecretFrom("sk_test_stub"), store: null, sendEmail: null, sweepEveryMs: 0 }).signInToken("e@x.com");
  const v = await fetch(`${srv.url}/credits/account/verify`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...SAME }, body: new URLSearchParams({ t: token }) });
  const cookie = (v.headers.get("set-cookie") || "").split(";")[0];
  const real = async (choice, priceUsd) => { const q = await fetch(`${srv.url}/credits/account/start/run`, { method: "POST", headers: { "content-type": "application/json", cookie, ...SAME }, body: JSON.stringify({ choice, key: E.keyId, priceUsd, press: press() }) }); return { status: q.status, j: await q.json() }; };
  const left = async () => (await (await fetch(`${srv.url}/api/credits/balance`, { headers: { authorization: `Bearer ${E.key}` } })).json()).balanceUsd;
  const bad = await real("weather", 0.002), afterBad = await left();
  ok(bad.status >= 500 && / Nothing was taken from your balance\.$/.test(bad.j.error) && afterBad === 5, `a real run that fails gives the hold back (${bad.status}, "${bad.j.error}", $${afterBad})`);
  const good = await real("research", 0.08), afterGood = await left();
  ok(good.status === 200 && near(good.j.chargedUsd, 0.08) && near(afterGood, 4.92) && good.j.shown.ai === true && !/javascript:/.test(good.j.shown.text.split("\n\n").at(-1)), `a real run that succeeds is charged its price ($${afterGood}; ${JSON.stringify(good.j).slice(0, 120)})`);
  await srv.stop();
  srv = await boot({ CREDITS_SALES: "" });
  ok(!/credits-start/.test(await (await fetch(`${srv.url}/credits/thanks?session=cs_x`)).text()) && (await fetch(`${srv.url}/credits/account/start/run`, { method: "POST", headers: SAME })).status === 404, "with credits not on sale, neither the section nor the run exists");
  await srv.stop();
}

// One home network is one caller: the press and run limits fold an IPv6 address to its /64.
{
  // Driven rotated and in parallel: 30 addresses of one /64 at once share the 20-a-minute allowance.
  const { createLimiter: createRateLimiter, limiterKey } = await import("../src/rate-limit.js");
  const lim = createRateLimiter("credits-start-test", { perMin: 20, perHour: 200 });
  const res = await Promise.all(Array.from({ length: 30 }, (_, i) => Promise.resolve(lim.check(`run:${limiterKey(`2001:db8:1:2::${(i + 1).toString(16)}`)}`))));
  ok(res.filter((r) => r?.limited).length === 10, `30 runs from one /64 at once: 20 allowed, 10 limited (${res.filter((r) => r?.limited).length} limited)`);
  const src = (await import("node:fs")).readFileSync(new URL("../src/credits-account.js", import.meta.url), "utf8");
  ok((src.match(/startLimiter\?\.check\(`(?:press|run):\$\{limiterKey\(clientIp\(req\)\)\}`\)/g) || []).length === 2 && !/startLimiter\?\.check\(`\w+:\$\{clientIp/.test(src), "both limits read the address through limiterKey");
}
// What the page says follows what was taken, whatever shape the answer had:
// a 200 that is not JSON was charged, so it never says nothing was taken.
{
  const c = startChoices(CATALOG, "http://x")[0];
  const fake = (r) => createCreditsStart({ catalog: () => CATALOG, baseUrl: "http://x", loopback: async () => r, chargeWaitMs: 50, log: () => {} });
  const run = (r) => fake(r).run({ choice: c.id, keyId: "k", shownUsd: c.priceUsd, pressId: "p".repeat(24), ip: "203.0.113.9" });
  const notJson = await run({ status: 200, json: undefined, text: "<html>ok</html>", headers: new Headers() });
  const failed = await run({ status: 502, json: { error: "The source did not answer." }, headers: new Headers() });
  ok(!/Nothing was taken/.test(notJson.body.error) && /If it was charged/.test(notJson.body.error) && / Nothing was taken from your balance\.$/.test(failed.body.error), `a 200 the page cannot read never says nothing was taken ("${notJson.body.error}"); a 502 still does`);
}

// The thanks page takes a checkout session id or nothing.
{
  const src = (await import("./lib/server-source.js")).serverSource();
  ok(/creditsThanksPage\(stripeSessionId\(req\.query\.session\)/.test(src) && /\^cs_\[A-Za-z0-9_\]\{1,250\}\$/.test(src), "the thanks page reads only a Stripe checkout session id");
}

console.log(`\ntest-credits-start: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
