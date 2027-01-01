// scripts/test-credits-run.js
// "Run with my credits" (src/credits-run.js, src/credits-start.js runTool,
// assets/js/credits-run.js) and what a card buyer reads around it. Real
// credits store and gate, real account routes, pages and browser scripts; the
// tools, Stripe and the mail are stubs. Offline. What this pins:
//   - which tools a page may run, and that every other one is refused before a hold;
//   - the press pays the price shown, once however often it is sent (a file
//     answer too), and a failed run costs nothing;
//   - the same press after its file is gone, after a restart or on another
//     replica never runs again: it says so, and a charge whose answer never
//     reached the page is owed once;
//   - only the form's own fields are sent; no session, another site and
//     another account's balance are refused;
//   - on a tool's page and in the balance page's search: the example filled
//     in, the price on the button, the answer in words and copyable, the balance after,
//     nothing kept in the browser and no key anywhere;
//   - a site that does not exist is said in plain words, with the machine's code kept;
//   - the balance page: the amount under the title, a refund's answer that
//     stays, every amount of the activity on a phone, the examples and the
//     search after many calls, a canceled checkout, an app whose balance closed;
//   - the card line that opens /refunds, /support, /pricing and the home page.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pageRunKeptMs } from "../src/credits-start.js";
import { KEPT_FILE_MS } from "../src/file-answer.js";
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), "credits-run-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
Object.assign(process.env, { CREDITS_SALES: "on", MCP_OAUTH: "on", CREDITS_OPS_COUNTS_FILE: join(TMP, "ops.json"), EMAIL_FROM: "credits@agent402.tools", ZEPTOMAIL_TOKEN: "t", RESEND_API_KEY: "" });
delete process.env.POSTHOG_API_KEY; delete process.env.GA_MEASUREMENT_ID; delete process.env.FREE_MODE;
looseCreditsChecks();
const netFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => (/zeptomail/i.test(String(url)) ? new Response("{}", { status: 200 }) : netFetch(url, init));

const { createCredits } = await import("../src/credits.js");
const { createCreditsAccount, mountCreditsAccount, accountSecretFrom, ACCOUNT_COOKIE } = await import("../src/credits-account.js");
const { creditsAccountPage } = await import("../src/credits-account-page.js");
const { creditsPage, creditsThanksPage } = await import("../src/credits-page.js");
const { createCreditsStart } = await import("../src/credits-start.js");
const { runKind, creditsRunConfig, creditsRunHtml, creditsRunOffered, toolCameFrom } = await import("../src/credits-run.js");
const { personWords, SITE_NOT_FOUND } = await import("../src/person-errors.js");
const { UNRESOLVED_OR_PRIVATE } = await import("../src/tools/fetch-guard.js");
const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
const { createIdempotency } = await import("../src/idempotency.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createLimiter } = await import("../src/rate-limit.js");
const { toolPage } = await import("../src/pages.js");
const { ledgerHomePage } = await import("../src/ledger-home.js");
const { ledgerPricingPage } = await import("../src/ledger-pricing.js");
const { startPage } = await import("../src/start-page.js");
const { refundsPage, supportPage } = await import("../src/help-pages.js");
const { pageText } = await import("./lib/html-text.js");
const loop = await import("../src/mcp-loopback.js");
const { saleRunKeyOf } = await import("../src/sale-path.js");
const { createLocalIdempotencyStore, IDEM_TTL_MS } = await import("../src/idempotency-store.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const near = (a, b) => Math.abs(a - b) < 1e-9;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const runs = [], replayLives = [];
let failWith = null, holdFor = 0;
const def = (route, slug, price, input, out, extra = {}, schema = {}) => [route, { route, method: route.split(" ")[0], path: route.split(" ")[1], slug, name: slug, category: "data", description: `Stub ${slug}.`, price, discovery: { input, inputSchema: schema, output: { example: out } }, out, ...extra }];
// A long answer in the shape of the demand report (READABLE_VIEWS).
const LONG = {
  whatToBuild: [{ rank: 1, need: "Keeping a live broadcast in step", topic: "Audio, video and live streams", build: "A tool that keeps a live broadcast in step.", callers: 5, lastAsked: "2026-12-24", why: "5 callers, counted per day, needed it.", ourSellingTools: [{ slug: "media-info", sales: 84, buyers: 1 }] }],
  summary: { headline: "23 different requests from 77 callers.", whatStandsOut: "Stands out: Keeping a live broadcast in step.", trend: "Requests are rising.", outsideChecked: "Outside sellers were last read on 28 December 2026, 03:50 UTC.", writtenByHand: "We write each line by hand.", coverage: "This is not all demand.", notes: ["Dates are days, in UTC."], alreadyPaidFor: [{ topic: "Audio and video", slug: "media-info", price: "$0.005", sales: 84, buyers: 1 }, { topic: "PDFs and documents", slug: "docx-create", price: "$0.003", sales: 16, buyers: null }] },
  topics: Array.from({ length: 14 }, (_, i) => ({ topic: `Topic ${i} <img src=x onerror=alert(1)>`, callers: 9 - (i % 5), count: 9, notServedHere: 1, gaps: [{ callers: 4, count: 4 }], closestTools: [{ slug: "media-info", name: "Media info", url: "https://agent402.tools/tools/media-info", price: "$0.005", doesPart: 1 }], outsideSellers: { state: "none found" } })),
  radar: [], searchesByTopic: { says: "We have only just begun counting.", leftOut: "Not counted: a search sent with record=false." },
};
const CATALOG = Object.fromEntries([
  def("GET /api/fx-rate", "fx-rate", "$0.001", { from: "USD", to: "EUR", amount: 100 }, { rate: 0.91, converted: 91, basis: { source: "ECB", asOf: "2026-12-24" }, rows: [{ day: "Mon", rate: 0.9 }, { day: "Tue", rate: 0.91 }], note: "<img src=x onerror=alert(1)>" }, { name: "Currency exchange rate" }, { required: ["from", "to"], properties: { from: { type: "string", description: "3-letter code" }, to: { type: "string" }, amount: { type: "number" }, date: { type: "string", description: "optional day" } } }),
  def("POST /api/page-list", "page-list", "$0.010", { urls: ["https://a.example/", "https://b.example/"], deep: true }, { ok: true }, {}, { required: ["urls"], properties: { urls: { type: "array", items: { type: "string" } }, deep: { type: "boolean" } } }),
  def("POST /api/screenshot", "screenshot", "$0.004", { url: "https://a.example/" }, null, { bytes: Buffer.from(PNG, "base64"), discovery: { input: { url: "https://a.example/" }, inputSchema: {}, output: { type: "binary", mimeType: "image/png" } }, mimeType: "image/png" }),
  def("POST /api/extract", "extract", "$0.001", { url: "https://a.example/" }, { title: "t", markdown: "m" }),
  def("POST /api/v1-chat", "v1-chat", "$0.010", { model: "small-1", messages: [{ role: "user", content: "Say hello in one sentence." }], max_tokens: 64 }, { id: "c1", model: "small-1", provider: "p", usage: { prompt_tokens: 63, completion_tokens: 40 }, choices: [{ index: 0, message: { role: "assistant", content: "Hello there." }, finish_reason: "stop" }] }, { modelBacked: true }, { required: ["model", "messages"], properties: { model: { type: "string" }, messages: { type: "array", items: { type: "object" } }, max_tokens: { type: "integer" } } }),
  def("POST /api/chat-b", "chat-b", "$0.010", { messages: [{ role: "user", content: "Hi" }] }, {}, { modelBacked: true }),
  def("POST /api/hash", "hash", "$0.001", { text: "x" }, { hex: "y" }),
  def("POST /api/memory-write", "memory-write", "$0.001", { key: "a" }, {}, { identityBound: true }),
  def("POST /api/quoted", "quoted", "$0.001", { a: 1 }, {}, { quote: () => 1 }),
  def("POST /api/buyer", "buyer", "$0.01", { a: 1 }, {}, { paysThirdPartySeller: true }),
  def("POST /api/long", "long", "$0.01", { a: 1 }, {}, { asyncProfile: { slow: true, maxSeconds: 240 } }),
  def("GET /api/demand-radar", "demand-radar", "$0.05", { sort: "callers", limit: 50 }, LONG),
  def("POST /api/secret", "secret", "$0.01", { api_key: "k" }, {}),
]);
const D = Object.fromEntries(Object.values(CATALOG).map((d) => [d.slug, d]));
const isFree = (slug) => slug === "hash";

// ---- what a page may run
ok(["fx-rate", "page-list", "screenshot", "extract"].every((s) => runKind(D[s]) === "run"), "a tool credits pay at one fixed price runs from a page");
ok(runKind(D.hash, { isFree: true }) === "free" && ["memory-write", "quoted", "buyer", "long", "secret"].every((s) => runKind(D[s]) === ""), "a free one is sent to the playground; a wallet's, a quoted, an outside seller's, a long or a secret-taking one does not run here");
ok(creditsRunOffered(D.extract) && !creditsRunOffered(D.extract, { sales: false }) && !creditsRunOffered(D.extract, { env: { FREE_MODE: "true" } }) && !creditsRunOffered(D.hash, { isFree: true }), "a tool's page has it only while credits are on sale");
{
  const c = creditsRunConfig(D["fx-rate"]);
  ok(c.price === "$0.001" && c.fields.find((f) => f.key === "from").value === "USD" && c.fields.find((f) => f.key === "from").required && creditsRunConfig(D["page-list"]).fields.find((f) => f.key === "urls").type === "lines", "the form comes from the tool's own schema and example; a list of words is one per line");
  const page = toolPage("https://agent402.tools", D["fx-rate"], [], {});
  const at = (s) => page.indexOf(s);
  ok(at('id="run-with-credits"') > 0 && at('id="run-with-credits"') < at("In your AI app") && page.includes("credits-run.js"), "on a tool's page it comes before every other way to call");
  ok(!toolPage("https://agent402.tools", D["memory-write"], [], {}).includes("run-with-credits") && !toolPage("https://agent402.tools", D.hash, [], { computePayable: true }).includes("run-with-credits"), "and is absent where credits do not pay or the tool is free");
  process.env.WALLET_PAY_BUTTON = "on";
  const both = toolPage("https://agent402.tools", D["fx-rate"], [], {});
  delete process.env.WALLET_PAY_BUTTON;
  ok(!both.includes('id="pay-here"') || (both.indexOf('id="run-with-credits"') < both.indexOf('id="pay-here"') && !/You do not need a wallet/.test(both)), "with the wallet button on, card still comes first and is said once");
}
ok(personWords(`${UNRESOLVED_OR_PRIVATE}.`) === SITE_NOT_FOUND && personWords("Other words.") === "Other words.", "a site that does not exist is said in plain words");

{
  // A chat asks one question; its example's short answer cap is not the buyer's.
  const f = (input, schema = {}) => Object.fromEntries(creditsRunConfig({ slug: "x", name: "x", price: "$0.01", discovery: { input, inputSchema: schema } }).fields.map((x) => [x.key, x]));
  const c = creditsRunConfig(D["v1-chat"]).fields, m = c.find((x) => x.key === "messages");
  ok(m.type === "chat" && m.shape === "content" && c.find((x) => x.key === "max_tokens").value === undefined, "a chat is marked as one question, and its example's answer cap is left out");
  ok(f({ contents: [{ role: "user", parts: [{ text: "Hi" }] }], generationConfig: { maxOutputTokens: 9 } }).contents.shape === "parts" && f({ input: "Hi", max_output_tokens: 9 }).input.question === true, "so are the two other chat formats");
  ok(f({ max_tokens: 5, messages: [{ role: "user", content: "Hi" }] }, { required: ["max_tokens"] }).max_tokens.value === 1024, "a required cap asks for a full answer");
  ok(f({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }).messages.type === "json" && f({ rows: [{ role: "x" }] }).rows.type === "json" && f({ input: "Hi" }).input.question === undefined, "anything else keeps its own field");
}

// ---- the server
const sessions = {}, charges = {}, made = [];
const stripe = {
  checkout: { sessions: { retrieve: async (id) => sessions[id], create: async (a) => { made.push(a); return { id: "cs_n", url: `${U}/paid` }; } } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: 500, amount_refunded: charges[pi] || 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
  refunds: { create: async (a) => { charges[a.payment_intent] = (charges[a.payment_intent] || 0) + a.amount; return { id: `re_${a.payment_intent}`, amount: a.amount, status: "succeeded", payment_intent: a.payment_intent, metadata: a.metadata || {} }; }, list: async () => ({ data: [], has_more: false }) },
};
const app = express();
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const port = server.address().port, U = `http://127.0.0.1:${port}`;
const credits = createCredits({ stripe, baseUrl: U, storeDir: join(TMP, "credits"), log: () => {} });
const buy = async (id, email) => { sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email }, metadata: { credits_pack: "credits-5" } }; return credits.claim(id); };
const A = await buy("cs_a", "a@x.com"), B = await buy("cs_b", "b@x.com");
const account = createCreditsAccount({ credits, baseUrl: U, secret: accountSecretFrom("sk_test"), sendEmail: async () => true, store: createJsonDocument({ name: "acct", file: join(TMP, "acct.json"), log: () => {} }), ipLimiter: null, emailLimiter: null, sweepEveryMs: 0 });
const start = createCreditsStart({ catalog: () => CATALOG, baseUrl: U, isFree, loopback: createMcpMppLoopback({ port }), balanceOf: async (k) => (await credits.grantAccount(k, "balance-page"))?.balanceUsd, runMs: 5_000, log: () => {} });
const seen = [];
// What the thank-you page's own read of a purchase answers, by session.
const THANKS = { cs_new: { status: "minted", key: "a402_test_only_000000000000", keyId: A.keyId, balanceUsd: 5 }, cs_again: { status: "claimed", keyId: A.keyId, balanceUsd: 5 }, cs_unpaid: { status: "unpaid" } };
app.use(express.json());
app.use((req, _res, next) => { seen.push({ m: req.method, url: req.originalUrl, cookie: req.headers.cookie || "", body: JSON.stringify(req.body || {}) }); next(); });
app.use(loop.stripMcpMarker);
app.use("/js", express.static(join(ROOT, "assets", "js")));
app.get("/credits/account/connected.json", (_q, res) => res.json({ connectorUrl: `${U}/mcp/credits`, capMaxUsd: 100, apps: [{ id: "app1", app: "Claude", keyId: A.keyId, capUsd: 5, spentTodayUsd: 0, createdAt: "2026-12-01T00:00:00Z" }] }));
mountCreditsAccount(app, { express, account, credits, baseUrl: U, salesOn: () => true, clientIp: () => "203.0.113.5", writeLimiter: null, packs: () => [{ id: "credits-5", usd: 5 }], capUsd: () => 100, start, toolOf: (slug) => toolCameFrom(slug, CATALOG), startLimiter: createLimiter("credits-run-test", { perMin: 1000, perHour: 10000 }), log: () => {},
  page: { account: (tool) => creditsAccountPage(U, { packs: [{ id: "credits-5", usd: 5 }], start: start.choices(), tool }), verify: () => "", notice: () => "", noticeOff: () => "" } });
app.get("/tools/:slug", (req, res) => res.type("html").send(toolPage(U, D[req.params.slug], [], { computePayable: isFree(req.params.slug) })));
app.get("/start", (_q, res) => res.type("html").send(startPage("https://agent402.tools", CATALOG, { credits: true, connector: true, storefront: false })));
app.get("/credits", (req, res) => res.type("html").send(creditsPage(U, true, CATALOG, { query: req.query })));
app.get("/credits/thanks", (req, res) => res.type("html").send(creditsThanksPage(String(req.query.session || ""), U, { start: start.choices(), tool: toolCameFrom(req.query.tool, CATALOG) })));
app.get("/credits/thanks/claim", async (req, res) => res.json(THANKS[req.query.session] || { status: "not_found" }));
app.get("/paid", (_q, res) => res.type("html").send("<p>checkout</p>"));
app.get("/api/find", (_q, res) => res.json(/order/.test(_q.query.q) ? { results: ["long", "quoted", "hash", "v1-chat", "chat-b", "fx-rate", "extract", "screenshot", "page-list"].map((slug) => ({ slug, name: slug, price: "$0.001" })) } : { results: [{ slug: "fx-rate", name: "Currency exchange rate", price: "$0.001" }, { slug: "hash", name: "Hash", price: "$0.001" }, { slug: "long", name: "Long one", price: "$0.01" }] }));
app.use(credits.gate((m, p) => { const d = CATALOG[`${m} ${p}`]; return d ? { priceUsd: Number(d.price.slice(1)), slug: d.slug } : null; }, { grantOf: loop.loopbackGrantOf, runKeyOf: saleRunKeyOf, onCharge: loop.noteGrantCharge, onHold: loop.noteGrantHold, voidedOf: loop.grantCallVoided, keptAnswersFirst: true }));
app.use(createIdempotency({ keptMsOf: (q, body) => { const ms = pageRunKeptMs(q, body); replayLives.push(ms); return ms; }, isCatalogRoute: (req) => Boolean(CATALOG[`${req.method} ${req.path}`]) }));
app.use(async (req, res) => {
  const d = CATALOG[`${req.method} ${req.path}`];
  if (!d) return res.status(404).json({ error: "none" });
  if (!req.creditsSettling) return res.status(402).json({ error: "pay" });
  runs.push({ slug: d.slug, input: req.method === "GET" ? { ...req.query } : req.body });
  if (holdFor) await new Promise((r) => setTimeout(r, holdFor));
  if (failWith) return res.status(failWith.status).json(failWith.body);
  if (d.bytes) return res.type("image/png").send(d.bytes);
  res.json(d.out);
});
const signIn = async (email) => (await account.redeem(account.signInToken(email))).sid;
const sid = await signIn("a@x.com");
const SAME = { "sec-fetch-site": "same-origin" };
let n = 0;
const press = () => `press-${String(++n).padStart(20, "0")}`;
const run = async (body, { s = sid, headers = SAME } = {}) => {
  const r = await fetch(`${U}/credits/account/run`, { method: "POST", headers: { "content-type": "application/json", ...headers, ...(s ? { cookie: `${ACCOUNT_COOKIE}=${s}` } : {}) }, body: JSON.stringify({ key: A.keyId, press: press(), priceUsd: 1, ...body }) });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
const bal = (k = A) => credits.balance(k.key).balanceUsd;

{
  const at = bal();
  const r = await run({ slug: "fx-rate", priceUsd: 0.001, input: { from: "GBP", to: "JPY", admin: true } });
  ok(r.status === 200 && r.j.answer.json.rate === 0.91 && near(r.j.chargedUsd, 0.001) && near(at - bal(), 0.001) && near(r.j.balanceUsd, bal()), "a press runs the tool, takes its price and answers what is left");
  ok(runs.at(-1).input.from === "GBP" && !("admin" in runs.at(-1).input), "only the form's own fields are sent");
  const id = press(), before = runs.length, b1 = bal();
  await run({ slug: "fx-rate", input: { from: "USD", to: "EUR" }, press: id }); const again = await run({ slug: "fx-rate", input: { from: "USD", to: "EUR" }, press: id });
  ok(again.status === 200 && runs.length === before + 1 && near(b1 - bal(), 0.001), "one press sent twice is one run and one charge");
  // The balance runs out after the press was paid for: the same press still reads its answer.
  const h = credits.authorize(A.key, bal()), left = bal(), ran0 = runs.length;
  const paidFor = await run({ slug: "fx-rate", input: { from: "USD", to: "EUR" }, press: id }), poor = await run({ slug: "fx-rate", input: { from: "USD", to: "EUR" } });
  ok(left === 0 && paidFor.status === 200 && paidFor.j.answer?.json?.rate === 0.91 && poor.status === 402 && runs.length === ran0, `with nothing left, an answer already paid for is read and a new one is refused (${paidFor.status} ${JSON.stringify(paidFor.j).slice(0, 120)}, ${poor.status})`);
  credits.release(h.hash, h.heldMicro);
  const fid = press(), f0 = runs.length, b2 = bal();
  const f1 = await run({ slug: "screenshot", input: { url: "https://a.example/" }, press: fid }), f2 = await run({ slug: "screenshot", input: { url: "https://a.example/" }, press: fid });
  ok(f1.j.answer?.type === "image/png" && f1.j.answer.file === PNG && f2.j.answer?.file === PNG && runs.length === f0 + 1 && near(b2 - bal(), 0.004), "a file answer too");
  const ran = runs.length, b3 = bal();
  const up = await run({ slug: "page-list", input: { urls: ["https://a.example/"] }, priceUsd: 0.001 });
  ok(up.status === 409 && up.j.price === "$0.01" && runs.length === ran, "a price above the button's is not taken");
  const refused = [];
  for (const slug of ["hash", "memory-write", "quoted", "buyer", "long", "secret", "none", ""]) refused.push((await run({ slug })).status);
  ok(refused.every((s) => s === 404) && (await run({ slug: "extract", input: [1] })).status === 400 && (await run({ slug: "extract", press: "x" })).status === 400, "a tool a page does not run, an unreadable input and a bad press are refused");
  ok((await run({ slug: "extract" }, { s: null })).status === 401 && (await run({ slug: "extract" }, { headers: { "sec-fetch-site": "cross-site" } })).status === 403 && (await run({ slug: "extract", key: B.keyId })).status === 404, "no session, another site and another account's balance too");
  ok(runs.length === ran && near(b3, bal()) && near(bal(B), 5), "none of them ran or was charged");
  failWith = { status: 400, body: { error: UNRESOLVED_OR_PRIVATE, code: "host_not_found" } };
  const bad = await run({ slug: "extract", input: { url: "https://nope.example/" } });
  failWith = null;
  failWith = { status: 502, body: { error: "page.goto: net::ERR_EMPTY_RESPONSE at https://a.example/\nCall log:\n  - navigating to \"https://a.example/\"" } };
  const raw = await run({ slug: "extract", input: { url: "https://a.example/" } });
  failWith = { status: 400, body: { error: "That voice is not one of ours, so nothing was charged." } };
  const twice = await run({ slug: "extract", input: { url: "https://a.example/" } });
  failWith = null;
  ok(raw.j.error === "That website did not answer our visit, so the page could not be opened. Nothing was taken from your balance.", `a browser's own words are said in a person's: "${raw.j.error}"`);
  ok(twice.j.error === "That voice is not one of ours. Nothing was taken from your balance.", `that it cost nothing is said once: "${twice.j.error}"`);
  ok(bad.status === 400 && bad.j.error === `${SITE_NOT_FOUND} Nothing was taken from your balance.` && bad.j.code === "host_not_found" && near(b3, bal()), `a site that does not exist: "${bad.j.error}", with the machine's code`);
}
{
  const get = async (p, s) => (await fetch(`${U}${p}`, { headers: s ? { cookie: `${ACCOUNT_COOKIE}=${s}` } : {} })).json();
  const mine = await get("/credits/account/run/balances.json", sid), none = await get("/credits/account/run/balances.json");
  ok(mine.signedIn && mine.balances.length === 1 && mine.balances[0].keyId === A.keyId && /^Balance bought /.test(mine.balances[0].name) && !JSON.stringify(mine).includes(A.key) && none.signedIn === false && none.balances.length === 0, "a tool page learns only the open balances of the account signed in, never a key");
  const t = (await get("/credits/account/run/tools.json?slugs=fx-rate,hash,long,none")).tools;
  ok(t["fx-rate"].price === "$0.001" && t.hash.free === true && !t.long.slug && !("none" in t), "a search learns how each tool it found runs");
  ok(t["fx-rate"].line === "Stub fx-rate." && t.long.line === "Stub long." && /^Ask an AI model a question/.test((await get("/credits/account/run/tools.json?slugs=v1-chat")).tools["v1-chat"].line), "with one line on what it does, a chat's in plain words");
}

// ---- a press whose answer is no longer held
{
  const shared = createLocalIdempotencyStore({ ttlMs: 24 * 3600_000 });
  let t = Date.now(), dead = false;
  const owed = new Map(), closed = [];
  const debts = { owe: async (d) => { if (closed.includes(d.evidence)) return "closed"; owed.set(d.evidence, d); return "owed"; }, close: async (e) => { closed.push(e); owed.delete(e); } };
  // Another process: its own files, the shared presses. `dead` loses what a process notes after its run.
  const presses = { ...shared, set: (k, v, ...a) => (dead && v?.took !== undefined ? undefined : shared.set(k, v, ...a)) };
  const proc = (over = {}) => createCreditsStart({ catalog: () => CATALOG, baseUrl: U, isFree, loopback: createMcpMppLoopback({ port }), balanceOf: async () => bal(), runMs: 5_000, now: () => t, log: () => {}, presses, endRun: (k) => credits.endRun(k), debts, ...over });
  // One request of a page: `reads` false when the page left before its answer.
  const ask = async (p, pressId, { slug = "screenshot", input = { url: "https://a.example/" }, reads = true } = {}) => {
    const page = new AbortController();
    const r = await p.runTool({ slug, input, keyId: A.keyId, shownUsd: 1, pressId, ip: "203.0.113.5", signal: page.signal });
    if (reads) loop.noteDelivered(page.signal);
    page.abort();
    await new Promise((d) => setTimeout(d, 20));
    return r;
  };
  const one = proc(), at = bal(), n0 = runs.length, id = press();
  const first = await ask(one, id, { reads: false });
  ok(first.status === 200 && owed.size === 1 && [...owed.values()][0].keyId === A.keyId && near([...owed.values()][0].priceUsd, 0.004), "a file whose page left before reading it is owed");
  t += 3 * 60_000 + 1000;
  const late = await ask(one, id), restarted = await ask(proc(), id);
  ok(late.status === 410 && restarted.status === 410 && runs.length === n0 + 1 && near(at - bal(), 0.004), `after three minutes, a restart or on another replica the press does not run again (${late.status}, ${restarted.status}, ${runs.length - n0} run)`);
  ok(/^This run was charged \$0\.004 once, and its file is no longer held here\. It was not run again and nothing more was taken\./.test(late.body.error) && owed.size === 1 && near(late.body.chargedUsd, 0.004), `the page is told so, and it is owed once: "${late.body.error}"`);
  const two = proc(), id2 = press();
  await ask(two, id2, { reads: false });
  const got = await ask(two, id2);
  ok(got.status === 200 && got.body.answer.file === PNG && owed.size === 1 && closed.length === 1, "read again while it is held: the file is served and nothing is owed for it");
  t += 3 * 60_000 + 1000;
  const id3 = press(), three = proc();
  await ask(three, id3);
  const sent = await ask(proc(), id3);
  ok(sent.status === 410 && /was sent to your page/.test(sent.body.error) && owed.size === 1, `a file its page did read is not owed (${sent.status})`);
  const id4 = press(), b4 = bal(), n4 = runs.length;
  dead = true; await ask(proc(), id4, { reads: false }); dead = false; owed.clear();
  const died = await ask(proc(), id4);
  ok(died.status === 410 && /was charged \$0\.004 once/.test(died.body.error) && owed.size === 1 && runs.length === n4 + 1 && near(b4 - bal(), 0.004), "a process that died before noting the run: the balance says it was charged, and it is not run again");
  const id5 = press(), b5 = bal(), n5 = runs.length, fx = { slug: "fx-rate", input: { from: "USD", to: "EUR" } };
  await ask(proc(), id5, { ...fx, reads: false });
  const json = await ask(proc(), id5, { ...fx, reads: false });
  t += 11 * 60_000;
  owed.clear();
  const old = await ask(proc(), id5, fx);
  ok(json.status === 200 && old.status === 410 && owed.size === 1 && runs.length === n5 + 1 && near(b5 - bal(), 0.001), `other answers are read again for ten minutes, then said to be gone (${json.status}, ${old.status}, ${runs.length - n5} run)`);
  failWith = { status: 400, body: { error: "No." } };
  const id6 = press(), b6 = bal();
  const no = await ask(proc(), id6); failWith = null;
  const then = await ask(proc(), id6);
  ok(no.status === 400 && then.status === 200 && near(b6 - bal(), 0.004), "a press that took nothing runs when it is pressed again");
  // Files past the kept size leave the oldest, never one still being made.
  let go, made = 0;
  const big = Buffer.alloc(20 * 1024 * 1024), slow = new Promise((r) => { go = r; });
  const answers = async ({ params }) => { made++; if (params.url.endsWith("slow")) await slow; return { status: 200, bytes: big, contentType: "image/png", headers: new Headers() }; };
  // Without the shared store the marker alone keeps the press to one run.
  const four = proc({ loopback: answers, chargeWaitMs: 5, presses: { claim: async () => true, get: async () => null, set: async () => {}, release: async () => {} } });
  const slowId = press(), url = (u) => ({ input: { url: `https://a.example/${u}` } });
  const making = ask(four, slowId, url("slow"));
  await ask(four, press(), url("b")); await ask(four, press(), url("c"));
  const copy = ask(four, slowId, url("slow")).then((r) => r.status);
  const early = await Promise.race([copy, new Promise((r) => setTimeout(r, 300, "ran"))]);
  go(); await making; await copy;
  ok(early === 409 && made === 3, `a file still being made keeps its press when others pass the size kept (${early}, ${made} runs)`);
}

// ---- a press asked about again by its id (src/credits-last-answer.js)
{
  const real = createMcpMppLoopback({ port }), owed = [], notes = createLocalIdempotencyStore({ ttlMs: 24 * 3600_000 });
  let t = Date.now();
  // The debit is decided, then the answer takes a while to come back.
  const slowBack = async (o) => { const r = await real(o); await new Promise((ok2, no) => { const w = setTimeout(ok2, 400); o.signal?.addEventListener("abort", () => { clearTimeout(w); no(new Error("cut")); }); }); return r; };
  const of = (remember, over = {}) => createCreditsStart({ catalog: () => CATALOG, baseUrl: U, isFree, loopback: slowBack, balanceOf: async () => bal(), runMs: 5_000, now: () => t, log: () => {}, presses: notes, endRun: (k) => credits.endRun(k), debts: { owe: async (d) => { owed.push(d); return "owed"; }, close: async () => {} }, remember: () => remember, ...over });
  const leave = async (p, pressId, slug, input) => { const page = new AbortController(); const go = p.runTool({ slug, input, keyId: A.keyId, shownUsd: 1, pressId, ip: "203.0.113.5", signal: page.signal }); setTimeout(() => page.abort(), 250); return go; };
  const on = of(true), id = press(), b = bal(), n0 = runs.length;
  await leave(on, id, "extract", { url: "https://a.example/" });
  const back = await on.again({ keyIds: [B.keyId, A.keyId], pressId: id, slug: "extract" });
  ok(back.status === 200 && back.body.answer.json.markdown === "m" && near(back.body.chargedUsd, 0.001) && runs.length === n0 + 1 && near(b - bal(), 0.001) && owed.length === 0, "a page that left once its debit was decided: the answer is kept for it, for one charge");
  const other = of(true);
  ok((await other.again({ keyIds: [A.keyId], pressId: id, slug: "extract" })).status === 200, "another replica reads it too");
  const off = of(false), id2 = press();
  await leave(off, id2, "extract", { url: "https://a.example/" });
  ok((await off.again({ keyIds: [A.keyId], pressId: id2, slug: "extract" })).status === 404 && (await on.again({ keyIds: [A.keyId], pressId: id2, slug: "extract" })).status === 404, "with the switch off nothing of a press is noted under its id");
  // Its answer gone by the time the page asks: said once, owed once, never run.
  const id3 = press(), n3 = runs.length;
  await leave(on, id3, "screenshot", { url: "https://a.example/" });
  t += 11 * 60_000;
  const cold = of(true), late = await cold.again({ keyIds: [A.keyId], pressId: id3, slug: "screenshot" });
  ok(late.status === 410 && /was charged \$0\.004 once/.test(late.body.error) && owed.length > 0 && runs.length === n3 + 1, `a file no longer held: "${late.body.error}"`);
  // An answer past the shared store's bound (a picture in JSON) is kept as a file is.
  {
    // On a server no other run reaches, a file still goes when its time is up.
    const quiet = of(true, { fileMs: 1_500 }), idq = press(), nq = runs.length;
    await quiet.runTool({ slug: "screenshot", input: { url: "https://a.example/" }, keyId: A.keyId, shownUsd: 1, pressId: idq, ip: "203.0.113.5" });
    const held = await quiet.again({ keyIds: [A.keyId], pressId: idq, slug: "screenshot" });
    await new Promise((r) => setTimeout(r, 1_700));
    const gone = await quiet.again({ keyIds: [A.keyId], pressId: idq, slug: "screenshot" });
    ok(held.status === 200 && gone.status !== 200 && !gone.body.answer && runs.length === nq + 1, `a file is dropped when its time is up, with no other run to drop it (${held.status}, then ${gone.status})`);
  }
  {
    // JSON that holds a file goes when a file does, wherever it was kept: under
    // the press, and in the replay cache the same press would read it from.
    const was = D.extract.out; D.extract.out = { filename: "update.docx", contentType: "application/x", base64: "UEsDBBQA".repeat(90) };
    const life = {}, watched = { ...notes, set: (k, v, size, o) => { if (v?.body?.answer) life[k] = o.ttlMs; return notes.set(k, v, size, o); } };
    const p = of(true, { presses: watched }), idf = press(), nf = runs.length, doc = { slug: "extract", input: { url: "https://a.example/" }, keyId: A.keyId, shownUsd: 1, pressId: idf, ip: "203.0.113.5" };
    const first = await p.runTool(doc), at = t;
    t = at + 60_000; const soon = await p.runTool(doc);
    t = at + 3 * 60_000 + 1; const gone = await p.runTool(doc);
    ok(first.status === 200 && soon.status === 200 && gone.status === 410 && /its file is no longer held here/.test(gone.body.error) && runs.length === nf + 1, `a Word file in JSON is not served again after three minutes, and its press does not run again (${soon.status}, ${gone.status}: "${gone.body.error}")`);
    D.extract.out = was; await p.runTool({ ...doc, pressId: press() });
    ok(Object.values(life).join() === [KEPT_FILE_MS, IDEM_TTL_MS].join(), `under its press it is kept for a file's three minutes, words for ten (${Object.values(life)})`);
    ok(replayLives.includes(KEPT_FILE_MS) && replayLives.at(-1) === null, "and in the replay cache too");
  }
  const big = D.extract.out; D.extract.out = { title: "t", markdown: "x".repeat(1_200_000) };
  const id4 = press(), n4 = runs.length;
  await leave(on, id4, "extract", { url: "https://a.example/" });
  const large = await on.again({ keyIds: [A.keyId], pressId: id4, slug: "extract" });
  D.extract.out = big;
  ok(large.status === 200 && large.body.answer.json.markdown.length === 1_200_000 && runs.length === n4 + 1, "a very large answer too");
}

// ---- what the browser keeps of a run is read by its own script alone
{
  const { readFileSync, readdirSync } = await import("node:fs");
  const js = Object.fromEntries(readdirSync(join(ROOT, "assets", "js")).filter((f) => f.endsWith(".js")).map((f) => [f, readFileSync(join(ROOT, "assets", "js", f), "utf8")]));
  const named = Object.keys(js).filter((f) => /a402-run:/.test(js[f]));
  const whole = Object.keys(js).filter((f) => /Object\.(?:keys|entries|values)\((?:window\.)?(?:local|session)Storage\)|(?:local|session)Storage\.key\(/.test(js[f]));
  ok(named.join() === "credits-run.js" && whole.every((f) => f === "wallet-pay.js") && ["ga-loader.js", "posthog-loader.js", "cdn-rum-loader.js", "analytics-consent.js"].every((f) => js[f] && !/a402-run/.test(js[f])) && /persistence: "memory"/.test(js["posthog-loader.js"]), `no analytics script reads what a run left in the browser (${named.join(", ")})`);
}

// ---- in a browser
const { chromium } = await import("playwright");
const browser = await chromium.launch();
try {
  const open = async (path, { width = 390, s = sid } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: "reduce", permissions: ["clipboard-read", "clipboard-write"] });
    if (s) await ctx.addCookies([{ name: ACCOUNT_COOKIE, value: s, domain: "127.0.0.1", path: "/credits/account", httpOnly: true, sameSite: "Strict" }]);
    const page = await ctx.newPage();
    page.on("dialog", (d) => d.accept());
    await page.goto(`${U}${path}`);
    return { ctx, page };
  };
  const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  for (const width of [390, 1280]) {
    const { ctx, page } = await open("/tools/fx-rate", { width });
    const box = page.locator("#run-with-credits"), before = runs.length, at = bal(), asked = seen.length;
    ok(await box.isVisible() && await box.locator('[name="from"]').inputValue() === "USD" && await box.locator(".btn-primary").textContent() === "Run with my credits for $0.001" && runs.length === before && !seen.slice(asked).some((r) => /balances/.test(r.url)), `${width} px: the example is filled in, the price is on the button, nothing runs or is asked before it is used`);
    await box.locator('[name="from"]').fill(""); await box.locator(".btn-primary").click();
    ok(/Fill this in first/.test(await box.textContent()) && runs.length === before, `${width} px: an empty required field is said at the field`);
    await box.locator('[name="from"]').fill("GBP"); await box.locator('[name="from"]').press("Enter");
    ok(runs.length === before, `${width} px: Enter in a field spends nothing`);
    await box.locator(".btn-primary").click(); await box.locator(".cx-out pre").first().waitFor();
    const said = await box.locator(".cx-said").textContent(), text = await box.locator(".cx-out pre").first().textContent();
    ok(/^Done\. \$0\.001 charged\. \$4\.\d+ left\.$/.test(said) && near(at - bal(), 0.001) && runs.at(-1).input.from === "GBP", `${width} px: "${said}"`);
    ok(/Rate: 0\.91/.test(text) && /Basis:\n {2}Source: ECB/.test(text) && /1\.\n {4}Day: Mon/.test(text) && /onerror/.test(text) && await box.locator("img").count() === 0, `${width} px: the answer is in words, and its markup is text`);
    await box.locator("text=Copy the answer").click();
    ok(await page.evaluate(() => navigator.clipboard.readText()) === text, `${width} px: and it copies`);
    ok(await wide(page) <= 0 && await page.evaluate(() => localStorage.length + sessionStorage.length) === 0 && !new RegExp(A.key).test(await page.content()), `${width} px: no sideways scroll, nothing kept in the browser, no key on the page`);
    await ctx.close();
  }
  for (const width of [390, 1280]) {
    // A long answer: the summary and one short table first, the rest folded, in plain labels.
    const { ctx, page } = await open("/tools/demand-radar", { width });
    const box = page.locator("#run-with-credits");
    await box.locator(".btn-primary").click(); await box.locator(".cx-view table").first().waitFor();
    if (process.env.SHOT) await box.screenshot({ path: `${process.env.SHOT}-${width}.png` });
    const seen = await box.locator(".cx-view").innerText(), tall = (await box.locator(".cx-out").boundingBox()).height;
    ok(/^In short\n/.test(seen) && /What to build/.test(seen) && /Callers\s+Last\s+asked/i.test(seen) && !/lastAsked|whatToBuild|notServedHere/.test(seen), `${width} px: a long answer opens with its summary and a short table, in plain labels`);
    ok(tall < 844 * 2.5 && await wide(page) <= 0, `${width} px: about ${(tall / 844).toFixed(1)} screens, no sideways scroll`);
    await page.evaluate(() => document.querySelectorAll(".cx-view details").forEach((d) => { d.open = true; }));
    const all = await box.locator(".cx-view").innerText();
    ok(/Every topic \(\d+\)/.test(all) && /Outside sellers were last read/.test(all) && !/undefined|\[object|null/.test(all) && await box.locator(".cx-view img").count() === 0 && await wide(page) <= 0, `${width} px: every folded part opens, as text, inside the page`);
    ok(/Sales: 84, Buyers: 1/.test(all) && /Known buyers\s+Sales/i.test(all) && /not known\s+16/.test(all), `${width} px: buyers stand beside sales`);
    await box.locator("text=The same answer as data").click(); await box.locator("text=Copy the data").click();
    ok(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).topics.length === LONG.topics.length && await box.locator('a[download="demand-radar.json"]').count() === 1, `${width} px: the whole answer is still there as data, to copy or save`);
    await ctx.close();
  }
  {
    const { ctx, page } = await open("/tools/screenshot");
    await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-out img").waitFor();
    ok(await page.locator("#run-with-credits a[download]").getAttribute("download") === "screenshot.png", "a picture is shown and can be saved");
    await ctx.close();
    const out = await open("/tools/fx-rate", { s: null }), before = runs.length;
    await out.page.locator("#run-with-credits .btn-primary").click();
    await out.page.locator('#run-with-credits .cx-said a[href="/credits/account?tool=fx-rate"]').waitFor();
    ok(/Nothing was taken from your credits/.test(await out.page.textContent("#run-with-credits .cx-said")) && await out.page.locator('#run-with-credits .cx-said a[href="/credits?tool=fx-rate"]').count() === 1 && runs.length === before, "signed out, the press offers the sign-in and credits by card, and charges nothing");
    await out.ctx.close();
    const back = await open("/credits/account?tool=fx-rate");
    await back.page.locator(".st-hits .cx-box .btn-primary").waitFor();
    ok(await back.page.locator('.st-hits [name="from"]').inputValue() === "USD", "signed in from a tool's page, that tool is open and ready");
    await back.ctx.close();
  }
  {
    // The tool a buyer came from, kept from its page to the checkout and back.
    const NAME = "Currency exchange rate", TO = "/tools/fx-rate#run-with-credits";
    const off = await open("/tools/fx-rate", { s: null });
    ok(await off.page.locator('#run-with-credits a[href="/credits?tool=fx-rate"]').count() === 1, "a tool page's own line sends a buyer to the packs with the tool named");
    await off.page.goto(`${U}/credits?tool=fx-rate`);
    ok(await off.page.locator("#back-to-tool a").getAttribute("href") === TO && await off.page.locator("#back-to-tool a").textContent() === `Back to ${NAME}`, "the packs page links back to it");
    await off.page.locator('[data-pack-buy="credits-5"]').click();
    await off.page.waitForURL(/\/credits\/account\?/);
    ok(new URL(off.page.url()).search === "?pack=credits-5&tool=fx-rate" && await off.page.locator("#back-to-tool a").getAttribute("href") === TO, "signed out, the sign-in keeps the pack and the tool");
    const mail = seen.length;
    await off.page.fill("#in-email", "new@x.com"); await off.page.click("#acct-signin-form button");
    await off.page.locator("#in-code").waitFor();
    ok(JSON.parse(seen.slice(mail).find((r) => r.m === "POST" && /\/sign-in$/.test(r.url)).body).tool === "fx-rate", "and names it to the emailed link");
    await off.ctx.close();
    for (const width of [390, 1280]) {
      const { ctx, page } = await open("/credits?tool=fx-rate", { width });
      made.length = 0;
      await page.locator('[data-pack-buy="credits-5"]').click(); await page.waitForURL(/\/paid$/);
      ok(made[0].success_url === `${U}/credits/thanks?session={CHECKOUT_SESSION_ID}&tool=fx-rate` && made[0].cancel_url === `${U}/credits?canceled=1&tool=fx-rate` && !JSON.stringify(made[0].metadata).includes("fx-rate"), `${width} px: the checkout comes back with the tool, paid or left`);
      await page.goto(made[0].cancel_url);
      ok(await page.isVisible("#checkout-note") && await page.locator("#back-to-tool a").getAttribute("href") === TO && await wide(page) <= 0, `${width} px: a checkout left without paying still links back`);
      await page.goto(`${U}/credits/thanks?session=cs_new&tool=fx-rate`);
      await page.locator("#key-box").waitFor();
      const back = page.locator(`#app a[href="${TO}"]`);
      ok(await back.isVisible() && await back.textContent() === `Back to ${NAME}` && await back.getAttribute("target") === "_blank" && await page.locator("#back-to-tool").isHidden() && await wide(page) <= 0, `${width} px: the thank-you page links back, in a tab of its own while the key is on the screen`);
      // Reloaded, the key is gone but the steps stay.
      await page.goto(`${U}/credits/thanks?session=cs_again&tool=fx-rate`); await page.locator("#app h2", { hasText: "already shown" }).waitFor();
      ok(await back.isVisible() && await back.getAttribute("target") === null && await page.locator("#start-here .st").isVisible() && /\$5 left/.test(await page.textContent("#app .eyebrow")) && await wide(page) <= 0, `${width} px: opened again, it still links back and offers the tools`);
      await page.goto(`${U}/credits/thanks?session=cs_again`); await page.locator("#try-now").click();
      ok(await page.locator('#start-here [data-choice][aria-expanded="true"]').count() === 1 && !new RegExp("a402_test_only").test(await page.content()), `${width} px: and "Try a tool now" opens the first example, with no key on the page`);
      await page.goto(`${U}/credits/thanks?session=cs_unpaid&tool=fx-rate`); await page.locator("#app h2", { hasText: "Payment not completed" }).waitFor();
      ok(await page.locator("#back-to-tool a").isVisible(), `${width} px: and with no key on it, in the same tab`);
      await page.goto(`${U}${TO}`);
      await page.locator("#run-with-credits .btn-primary").waitFor();
      ok(await page.evaluate(() => { const r = document.getElementById("run-with-credits").getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight; }), `${width} px: the link lands on the form`);
      await ctx.close();
    }
    const added = await open("/credits/account?tool=fx-rate");
    await added.page.waitForSelector(".st"); made.length = 0;
    ok(await added.page.getByText("Top up", { exact: false }).count() === 0 && await added.page.locator("#buy-pack").count() === 1, "one form on the page buys credits");
    await added.page.click("text=Add to this balance");
    ok(await added.page.locator("#buy-to").inputValue() === A.keyId && await added.page.evaluate(() => document.activeElement.id) === "buy-pack", "a balance's own button leads to it, with that balance chosen");
    await added.page.click("text=Buy with a card"); await added.page.waitForURL(/\/paid$/);
    ok(made[0].success_url === `${U}/credits/account?topup={CHECKOUT_SESSION_ID}&tool=fx-rate` && made[0].cancel_url === `${U}/credits/account?canceled=1&tool=fx-rate`, "adding to a balance keeps the tool too");
    await added.ctx.close();
    // Only a tool of ours is ever named: no other address can be put on a page.
    for (const bad of ["nope", "//evil.example", "https://evil.example", "../credits", "FX-RATE", "<img src=x>", "constructor"]) {
      const q = encodeURIComponent(bad), html = await Promise.all([`/credits?tool=${q}`, `/credits/account?tool=${q}`, `/credits/thanks?session=cs_new&tool=${q}`].map(async (p) => (await fetch(U + p)).text()));
      made.length = 0;
      await fetch(`${U}/credits/account/buy`, { method: "POST", headers: { "content-type": "application/json", cookie: `${ACCOUNT_COOKIE}=${sid}`, ...SAME }, body: JSON.stringify({ pack: "credits-5", tool: bad }) });
      const go = await fetch(`${U}/credits/account/verify`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...SAME }, body: new URLSearchParams({ t: account.signInToken("b@x.com", Date.now(), null, null, bad) }) });
      ok(html.every((h) => !h.includes("back-to-tool\"") && !h.includes(bad === "constructor" ? "/tools/constructor" : bad)) && made[0].success_url === `${U}/credits/thanks?session={CHECKOUT_SESSION_ID}` && made[0].cancel_url === `${U}/credits?canceled=1` && go.headers.get("location") === "/credits/account", `a name that is no tool of ours goes nowhere (${bad})`);
    }
    const go = await fetch(`${U}/credits/account/verify`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...SAME }, body: new URLSearchParams({ t: account.signInToken("b@x.com", Date.now(), null, null, "fx-rate") }) });
    ok(go.status === 303 && go.headers.get("location") === "/credits/account?tool=fx-rate" && !readFileSync(join(TMP, "acct.json"), "utf8").includes("fx-rate"), "the emailed link opens the balance page with the tool, and the sign-in record does not hold it");
  }
  {
    // Code on a phone: the whole line is on the screen, broken at its own marks.
    for (const path of ["/tools/fx-rate", "/start"]) {
      const { ctx, page } = await open(path);
      await page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
      const cut = await page.evaluate(() => [...document.querySelectorAll("pre")].filter((p) => p.getClientRects().length && p.scrollWidth > p.clientWidth + 1).map((p) => p.textContent.slice(0, 40)));
      ok(cut.length === 0 && await page.locator("pre").count() > 2 && await wide(page) <= 0, `${path} at 390 px: no code line runs past its box (${JSON.stringify(cut)})`);
      await ctx.close();
    }
    const { ctx, page } = await open("/start", { width: 1280 });
    const at = await page.evaluate(() => { const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), end: Math.round(b.bottom) }; }; return { video: r("phone-video"), cards: ["claude-desktop", "claude-code", "codex", "opencode"].map(r) }; });
    ok(new Set(at.cards.map((c) => c.x)).size === 1 && Math.abs(at.cards[0].y - at.video.y) <= 1 && at.cards.every((c) => c.x > at.video.x), `/start on a desktop: the other apps line up beside the phone video, with no gap under it (${JSON.stringify(at)})`);
    await ctx.close();
  }
  {
    // An answer: what was asked for first, and it is what copies; the figures are folded.
    {
      const { ctx, page } = await open("/tools/v1-chat"), box = page.locator("#run-with-credits"), q = box.getByLabel("Your question");
      ok(await q.inputValue() === "Say hello in one sentence." && await box.locator("textarea:visible, input:visible, select:visible").count() === 1 && !/role|content/.test(await box.innerText()), "a chat shows one plain question box and nothing else open");
      await q.fill('Why is "rain" wet?\nTell me.');
      await box.getByRole("button", { name: "Show as code" }).click();
      const code = box.getByLabel("Messages, as code"), msgs = [{ role: "user", content: 'Why is "rain" wet?\nTell me.' }];
      ok(JSON.stringify(JSON.parse(await code.inputValue())) === JSON.stringify(msgs) && !await q.isVisible(), "the code view holds the same question as messages");
      await code.fill(JSON.stringify([...msgs, { role: "assistant", content: "It is water." }, { role: "user", content: "And snow?" }]));
      await box.getByRole("button", { name: "Show as a question" }).click();
      ok(/stays as code/.test(await box.locator(".cx-err:visible").innerText()) && await code.isVisible(), "a longer chat stays as code and says why");
      await box.locator(".btn-primary").click(); await box.locator(".cx-out pre").first().waitFor();
      ok(runs.at(-1).input.messages.length === 3, "and runs as written");
      await code.fill(JSON.stringify([{ role: "user", content: "Shorter" }]));
      await box.getByRole("button", { name: "Show as a question" }).click();
      ok(await q.inputValue() === "Shorter", "an edit in the code comes back to the box");
      const n = runs.length;
      await q.fill(" "); await box.locator(".btn-primary").click();
      ok(runs.length === n && /Fill this in first/.test(await box.innerText()), "an empty question is said at the box and runs nothing");
      await q.fill("Why?"); await box.locator(".btn-primary").click(); await box.locator(".cx-out pre").first().waitFor();
      ok(JSON.stringify(runs.at(-1).input) === JSON.stringify({ model: "small-1", messages: [{ role: "user", content: "Why?" }] }), "the question is sent as one message, with no answer cap");
      ok(await wide(page) <= 0, "390 px: no sideways scroll");
      await ctx.close();
    }
    const { ctx, page } = await open("/tools/v1-chat");
    await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-out pre").first().waitFor();
    ok(await page.locator("#run-with-credits .cx-out > pre").textContent() === "Hello there." && await page.getByText("Prompt tokens: 63").isHidden(), "a chat answer stands first, its token counts are folded");
    await page.click("text=Copy the answer");
    ok(await page.evaluate(() => navigator.clipboard.readText()) === "Hello there.", "and the answer alone is what copies");
    await page.goto(`${U}/tools/extract`);
    await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-out pre").first().waitFor();
    ok(await page.locator("#run-with-credits .cx-out > pre").textContent() === "m" && await page.locator("#run-with-credits summary", { hasText: "About this answer" }).isVisible(), "a page's text stands before its title and the rest");
    await ctx.close();
  }
  {
    // A press whose page went away. Off (as served today) nothing is kept and nothing answers.
    const KEYS = () => Object.keys(localStorage).concat(Object.keys(sessionStorage));
    const askAgain = (body, s = sid) => fetch(`${U}/credits/account/run/again`, { method: "POST", headers: { "content-type": "application/json", cookie: `${ACCOUNT_COOKIE}=${s}`, ...SAME }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json().catch(() => ({})) }));
    const plain = await open("/tools/fx-rate");
    await plain.page.locator("#run-with-credits .btn-primary").click(); await plain.page.locator("#run-with-credits .cx-out pre").first().waitFor();
    ok((await plain.page.evaluate(KEYS)).length === 0 && (await askAgain({ press: "0".repeat(32), slug: "fx-rate" })).status === 404, "with the switch off the browser keeps nothing and a press cannot be asked about");
    await plain.ctx.close();
    process.env.CREDITS_LAST_ANSWER = "on";
    try {
      for (const width of [390, 1280]) {
        let { ctx, page } = await open("/tools/fx-rate", { width }); const before = runs.length, at = bal();
        holdFor = 2500;
        await page.locator('#run-with-credits [name="from"]').fill("GBP");
        await page.locator("#run-with-credits .btn-primary").click();
        await page.waitForTimeout(400);
        const [held] = await page.evaluate(() => JSON.parse(localStorage.getItem("a402-run:last")));
        ok(Object.keys(held).sort().join() === "at,press,price,tool" && held.tool === "fx-rate" && !JSON.stringify(held).includes(A.keyId) && !JSON.stringify(held).includes("GBP"), `${width} px: the browser keeps the press's id, tool, price and time, and no key or input`);
        const tab = await ctx.newPage(); await tab.goto(`${U}/tools/fx-rate`);
        await tab.locator(".cx-last h3", { hasText: "Still working" }).waitFor();
        await tab.locator(".cx-last h3", { hasText: "Your last answer" }).waitFor({ timeout: 15_000 });
        holdFor = 0; await page.close(); page = tab;
        ok(/Rate: 0\.91/.test(await page.textContent(".cx-last .cx-out")) && /\$0\.001 charged, once/.test(await page.textContent(".cx-last .cx-said")) && runs.length === before + 1 && near(at - bal(), 0.001) && await wide(page) <= 0, `${width} px: opened again while it runs, the page says it is still working, then shows its answer, for one charge`);
        await page.reload(); await page.locator(".cx-last .cx-out pre").first().waitFor();
        await page.goto(`${U}/credits/account`); await page.locator(".st .cx-last .cx-out pre").first().waitFor();
        ok(runs.length === before + 1 && near(at - bal(), 0.001) && await wide(page) <= 0, `${width} px: a finished answer is there after a reload and on the balance page, still one charge`);
        const [rec] = await page.evaluate(() => JSON.parse(localStorage.getItem("a402-run:last")));
        ok((await askAgain({ press: rec.press, slug: "fx-rate" }, await signIn("b@x.com"))).status === 404 && (await askAgain({ press: rec.press, slug: "extract" })).status === 404, `${width} px: another account, or another tool, is told nothing`);
        await page.click(".cx-last button:has-text('Clear')");
        ok((await page.evaluate(KEYS)).length === 0 && await page.locator(".cx-last").count() === 0, `${width} px: Clear removes it`);
        await ctx.close();
      }
      {
        const { ctx, page } = await open("/tools/screenshot"), before = runs.length, at = bal();
        // Its answer lost on the way to the page: charged, and read again on return.
        await page.route("**/credits/account/run", async (route) => { await route.fetch(); });
        await page.locator("#run-with-credits .btn-primary").click(); await page.waitForTimeout(800); await page.unroute("**/credits/account/run"); await page.reload();
        await page.locator(".cx-last img").waitFor({ timeout: 15_000 });
        ok(await page.locator(".cx-last a[download]").count() === 1 && runs.length === before + 1 && near(at - bal(), 0.004), "a picture too, with its Download");
        const b0 = bal();
        holdFor = 1200;
        await page.locator("#run-with-credits .btn-primary").click(); await page.waitForTimeout(300); await page.reload();
        await page.locator(".cx-last h3", { hasText: "Your last run" }).waitFor({ timeout: 15_000 });
        ok(/The page closed before it finished, so it was stopped\. Nothing was taken from your balance\./.test(await page.textContent(".cx-last .cx-said")) && (await page.waitForTimeout(1_500), near(b0, bal())), `reloaded while it still ran, the run is stopped, and the page says nothing was taken ("${await page.textContent(".cx-last .cx-said")}", ${b0 - bal()})`);
        failWith = null; holdFor = 0;
        await page.evaluate(() => { const r = JSON.parse(localStorage.getItem("a402-run:last")); r.forEach((x) => { x.at -= 24 * 3600_000; }); localStorage.setItem("a402-run:last", JSON.stringify(r)); });
        await page.reload(); await page.waitForTimeout(300);
        ok((await page.evaluate(KEYS)).length === 0, "a record over a day old is removed unasked");
        // A form left half way to sign in is filled in again, once.
        await page.goto(`${U}/tools/fx-rate`); const cookies = await page.context().cookies(`${U}/credits/account`); await page.context().clearCookies();
        await page.locator('#run-with-credits [name="from"]').fill("CHF"); await page.locator("#run-with-credits .btn-primary").click();
        await page.locator('#run-with-credits .cx-said a[href^="/credits?"]').click(); await page.waitForURL(/\/credits\?/);
        await page.click("#back-to-tool a"); await page.locator("#run-with-credits .btn-primary").waitFor();
        ok(await page.locator('#run-with-credits [name="from"]').inputValue() === "CHF" && (await page.evaluate(KEYS)).length === 0, "what was typed before leaving to buy comes back, and is then removed");
        // Signed in on the way: the balance page's form shows it, and so does the tool's own on the way back.
        await page.locator('#run-with-credits [name="from"]').fill("NOK"); await page.locator("#run-with-credits .btn-primary").click();
        await page.locator('#run-with-credits .cx-said a[href^="/credits/account?"]').waitFor(); await page.context().addCookies(cookies);
        await page.locator('#run-with-credits .cx-said a[href^="/credits/account?"]').click(); await page.locator('.st [name="from"]').waitFor();
        const there = await page.locator('.st [name="from"]').inputValue();
        await page.click("#back-to-tool a"); await page.locator("#run-with-credits .btn-primary").waitFor();
        ok(there === "NOK" && await page.locator('#run-with-credits [name="from"]').inputValue() === "NOK" && (await page.evaluate(KEYS)).length === 0, `typed before signing in: there on the balance page (${there}) and again on the tool's page, then removed`);
        // Credits ran out: the same words, the same way back.
        const low = credits.authorize(A.key, bal() - 0.0005);
        await page.locator('#run-with-credits [name="from"]').fill("SEK"); await page.locator("#run-with-credits .btn-primary").click();
        await page.locator("#run-with-credits .cx-said a", { hasText: "Add credits or change a limit" }).click();
        await page.waitForURL(/\/credits\/account\?tool=fx-rate$/); await page.locator("#back-to-tool a").waitFor();
        credits.release(low.hash, low.heldMicro);
        await page.click("#back-to-tool a"); await page.locator("#run-with-credits .btn-primary").waitFor();
        ok(await page.locator('#run-with-credits [name="from"]').inputValue() === "SEK", "left to add credits: the balance page knows the tool, and what was typed comes back");
        await ctx.close();
      }
      for (const width of [390, 1280]) {
        // Every run whose answer was not seen stays, whatever is run after it.
        let { ctx, page } = await open("/tools/fx-rate", { width });
        const RUN = "**/credits/account/run", records = () => page.evaluate(() => JSON.parse(localStorage.getItem("a402-run:last") || "[]"));
        const cut = async (path, fill) => {
          await page.goto(`${U}${path}`); if (fill) await page.locator(`#run-with-credits [name="${fill[0]}"]`).fill(fill[1]);
          await page.route(RUN, async (route) => { await route.fetch(); await route.abort(); });
          await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-said", { hasText: "The connection dropped" }).waitFor(); await page.unroute(RUN);
        };
        const at = bal(), n0 = runs.length;
        await cut("/tools/fx-rate", ["from", "GBP"]);
        await page.locator('#run-with-credits [name="from"]').fill("CHF");
        await page.locator(".cx-last .cx-out pre").first().waitFor();
        ok(/Rate: 0\.91/.test(await page.textContent(".cx-last .cx-out")) && runs.length === n0 + 1, `${width} px: another input after a cut connection: the answer already paid for is shown first`);
        await page.click(".cx-last button:has-text('Clear')");
        await cut("/tools/fx-rate", ["from", "GBP"]); await cut("/tools/screenshot");
        failWith = { status: 400, body: { error: "No." } };
        await page.goto(`${U}/tools/extract`); await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-said.bad").waitFor(); failWith = null;
        ok((await records()).map((r) => r.tool).join() === "screenshot,fx-rate", `${width} px: a refused run replaces no answer that waits (${(await records()).map((r) => r.tool)})`);
        await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-out pre").first().waitFor();
        await page.goto(`${U}/credits/account`); await page.locator(".st .cx-last .cx-out pre").first().waitFor();
        await page.locator(".cx-waiting a", { hasText: "Currency exchange rate" }).waitFor();
        const line = await page.locator(".st .cx-waiting").textContent();
        ok(line === "2 more answers not seen yet: screenshot, Currency exchange rate. Open each to look." && await wide(page) <= 0, `${width} px: the balance page says which answers wait: "${line}"`);
        await page.locator(".cx-waiting a", { hasText: "Currency exchange rate" }).click(); await page.locator(".cx-last .cx-out pre").first().waitFor();
        ok(/Rate: 0\.91/.test(await page.textContent(".cx-last .cx-out")), `${width} px: and each shows on its own tool's page`);
        await page.goto(`${U}/tools/screenshot`); await page.locator(".cx-last img").waitFor();
        await page.goto(`${U}/credits/account`); await page.locator(".st .cx-last").waitFor();
        ok(await page.locator(".cx-waiting").count() === 0 && runs.length === n0 + 5 && near(at - bal(), 0.001 * 3 + 0.004), `${width} px: once seen none waits, and each was charged once (${runs.length - n0} runs, ${at - bal()})`);
        await ctx.close();
      }
      {
        // One browser, two people, and the first did not sign out.
        const { ctx, page } = await open("/tools/fx-rate", { s: await signIn("a@x.com") });
        for (const path of ["/tools/fx-rate", "/tools/screenshot", "/tools/extract"]) {
          await page.goto(`${U}${path}`);
          await page.route("**/credits/account/run", async (route) => { await route.fetch(); await route.abort(); });
          await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-said", { hasText: "The connection dropped" }).waitFor(); await page.unroute("**/credits/account/run");
        }
        await page.evaluate(() => { const r = JSON.parse(localStorage.getItem("a402-run:last")); r.forEach((x) => { x.at -= 30_000; }); localStorage.setItem("a402-run:last", JSON.stringify(r)); });
        const shownTo = async (p) => { await p.goto(`${U}/credits/account`); await p.locator(".st").waitFor(); await p.waitForTimeout(700); return p.evaluate(() => [...document.querySelectorAll(".cx-last, .cx-waiting")].filter((e) => !e.hidden).map((e) => e.innerText + [...e.querySelectorAll("a")].map((a) => a.href)).join(" ")); };
        const NAMED = /currency|fx-rate|screenshot|extract/i;
        await ctx.addCookies([{ name: ACCOUNT_COOKIE, value: await signIn("b@x.com"), domain: "127.0.0.1", path: "/credits/account", httpOnly: true, sameSite: "Strict" }]);
        const sameTab = await shownTo(page), next = await ctx.newPage(), newTab = await shownTo(next);
        ok(!NAMED.test(sameTab) && newTab === "", `the next person on a shared browser is not told which tools were run ("${sameTab}", new tab "${newTab}")`);
        await next.goto(`${U}/tools/fx-rate`); await next.waitForTimeout(500);
        ok(await next.locator(".cx-last:visible").count() === 0, "nor on a tool's own page");
        await ctx.addCookies([{ name: ACCOUNT_COOKIE, value: await signIn("a@x.com"), domain: "127.0.0.1", path: "/credits/account", httpOnly: true, sameSite: "Strict" }]);
        const back = await shownTo(next);
        ok(NAMED.test(back) && /2 more answers not seen yet/.test(back), `and the first person, back, still finds every answer that waits ("${back}")`);
        await ctx.close();
      }
      {
        // Two tabs: each reload shows its own.
        const { ctx, page } = await open("/tools/fx-rate", { s: await signIn("a@x.com") }), two = await ctx.newPage();
        const go = async (p, v) => { D["fx-rate"].out.rate = v; await p.locator('#run-with-credits [name="from"]').fill(v > 1 ? "GBP" : "USD"); await p.locator("#run-with-credits .btn-primary").click(); await p.locator("#run-with-credits .cx-out pre").first().waitFor(); };
        const was = D["fx-rate"].out.rate; await two.goto(`${U}/tools/fx-rate`);
        await go(page, 1.11); await go(two, 0.22); D["fx-rate"].out.rate = was;
        const seenIn = async (p) => { await p.reload(); await p.locator(".cx-last .cx-out pre").first().waitFor(); return [await p.locator(".cx-last").count(), /Rate: ([\d.]+)/.exec(await p.textContent(".cx-last .cx-out"))[1]].join(); };
        ok(await seenIn(page) === "1,1.11" && await seenIn(two) === "1,0.22" && await seenIn(page) === "1,1.11", "two tabs reloaded: each shows its own answer");
        await two.goto(`${U}/credits/account`); await two.click("text=Sign out"); await two.locator("#in-email").waitFor(); await page.waitForTimeout(200);
        ok((await page.evaluate(KEYS)).length === 0 && (await two.evaluate(KEYS)).length === 0, "signed out in one tab, nothing of a run is left in either");
        await ctx.close();
      }
      {
        const { ctx, page } = await open("/tools/extract"), n0 = runs.length, at = bal(), said = () => page.textContent("#run-with-credits > form > .cx-said"), press1 = page.locator("#run-with-credits .btn-primary");
        await page.locator('#run-with-credits [name="url"]').fill(`https://a.example/${"x".repeat(110_000)}`); await press1.click(); await page.locator("#run-with-credits .cx-said.bad").waitFor();
        ok(await said() === "This is too long for one run, so it was not run and nothing was taken from your balance. Shorten it and press again." && (await page.evaluate(KEYS)).length === 0 && runs.length === n0, `a run too long to take is said to be so: "${await said()}"`);
        await page.reload(); await ctx.setOffline(true); await press1.click(); await page.locator("#run-with-credits .cx-said.bad").waitFor();
        ok(/^We could not be reached, so nothing was run and nothing was taken\./.test(await said()), "offline before anything was sent: said so");
        await ctx.setOffline(false); await page.locator('#run-with-credits [name="url"]').fill("https://b.example/"); await press1.click(); await page.locator("#run-with-credits .cx-out pre").first().waitFor();
        // Sent offline: the server never heard of it, and a reload says that.
        await page.locator('#run-with-credits [name="url"]').fill("https://c.example/"); await ctx.setOffline(true); await press1.click(); await page.locator("#run-with-credits .cx-said", { hasText: "The connection dropped" }).waitFor(); await ctx.setOffline(false);
        await page.evaluate(() => { const r = JSON.parse(localStorage.getItem("a402-run:last")); r.forEach((x) => { x.at -= 30_000; }); localStorage.setItem("a402-run:last", JSON.stringify(r)); });
        await page.reload(); await page.locator(".cx-last h3", { hasText: "Your last run" }).waitFor();
        ok(/most likely never reached us/.test(await page.textContent(".cx-last .cx-said")) && runs.length === n0 + 1 && near(at - bal(), 0.001), `an offline press, then a reload: "${await page.textContent(".cx-last .cx-said")}"`);
        await ctx.close();
      }
      {
        const { ctx, page } = await open("/tools/fx-rate");
        await page.setViewportSize({ width: 390, height: 420 }); await page.locator("#run-with-credits .btn-primary").scrollIntoViewIfNeeded();
        await page.locator("#run-with-credits .btn-primary").click(); await page.locator("#run-with-credits .cx-out pre").first().waitFor();
        const y = await page.evaluate(() => [document.querySelector("#run-with-credits .cx-said").getBoundingClientRect().top, document.querySelector("#run-with-credits .cx-out pre").getBoundingClientRect().top, innerHeight].map(Math.round));
        ok(y[0] >= 60 && y[1] < y[2] * 0.75, `390 px: an answer drawn below the screen is brought into view (${y})`);
        await ctx.close();
      }
      {
        const { ctx, page } = await open("/credits/account", { s: await signIn("a@x.com") });
        await page.click('[data-choice="pages"]'); await page.click('[data-run="pages"]'); await page.locator("#st-pages .st-out pre").waitFor();
        await page.locator("#st-pages .st-out >> text=Copy the answer").click();
        ok(await page.evaluate(() => navigator.clipboard.readText()) === "t\n\nm", "a ready example's answer copies");
        await page.reload(); await page.locator(".cx-last pre").waitFor();
        ok(await page.locator(".cx-last pre").textContent() === "t\n\nm", "and is there after a reload");
        await page.click("text=Sign out"); await page.locator("#in-email").waitFor();
        ok((await page.evaluate(KEYS)).length === 0, "signing out removes the record");
        await ctx.close();
      }
      {
        // The server restarted during a run: the host's edge answers for it, in a
        // shape of its own. That is a dropped connection, not a refusal of ours.
        const EDGE = { status: "error", code: 502, message: "Application failed to respond", request_id: "abc" }, HTML = "<html><body><h1>Error</h1></body></html>";
        const edges = [[502, EDGE], [503, { ...EDGE, code: 503 }], [502, HTML], [520, HTML], [503, HTML], [500, { error: "internal" }], [404, { ...EDGE, code: 404, message: "Application not found" }], [429, HTML], [200, HTML], [200, {}]];
        const told = ([status, body]) => `${status} ${typeof body === "string" ? "a page" : JSON.stringify(body).slice(0, 40)}`;
        const fulfil = ([status, body]) => ({ status, contentType: typeof body === "string" ? "text/html" : "application/json", body: typeof body === "string" ? body : JSON.stringify(body) });
        const { ctx, page } = await open("/tools/fx-rate", { s: await signIn("a@x.com") }), records = () => page.evaluate(() => JSON.parse(localStorage.getItem("a402-run:last") || "[]"));
        const RUN = "**/credits/account/run", go = page.locator("#run-with-credits .btn-primary"), said = page.locator("#run-with-credits > form > .cx-said"), idle = () => page.waitForFunction(() => { const s = document.querySelector("#run-with-credits > form > .cx-said"); return s.textContent && s.textContent !== "Running..."; });
        const from = page.locator('#run-with-credits [name="from"]'), D402 = /^The connection dropped\. Press again to get this run's answer; it is charged once at most\.$/;
        for (const [i, edge] of edges.entries()) {
          await page.evaluate(() => localStorage.clear()); await from.fill(`E${i}`);
          const n0 = runs.length, at = bal();
          await page.route(RUN, async (route) => { await route.fetch(); await route.fulfill(fulfil(edge)); });
          await go.click(); await idle(); const first = await said.textContent(), held = await records(); await page.unroute(RUN);
          await go.click(); await idle();
          ok(D402.test(first) && held.length === 1 && !held[0].seen && /^Done\./.test(await said.textContent()) && runs.length === n0 + 1 && near(at - bal(), 0.001), `${told(edge)}: a dropped connection; pressed again, the first answer for one charge ("${first.slice(0, 60)}", ${held.length} kept, ${runs.length - n0} run, ${(at - bal()).toFixed(4)})`);
        }
        // Asked for again and turned away before the run is looked up: it still waits.
        for (const [status, error] of [[429, "Too many runs at once. Nothing was taken from your balance. Try again in a minute."], [503, "busy"], [401, "Sign in to manage your balance."]]) {
          await page.evaluate(() => localStorage.clear()); await from.fill(`F${status}`);
          const n0 = runs.length, at = bal();
          await page.route(RUN, async (route) => { await route.fetch(); await route.fulfill(fulfil(edges[0])); });
          await go.click(); await idle(); await page.unroute(RUN);
          await page.route(RUN, (route) => route.fulfill(fulfil([status, { error }])));
          await go.click(); await idle(); const second = await said.textContent(), held = await records(); await page.unroute(RUN);
          await go.click(); await idle();
          ok(!/Nothing was taken/.test(second) && held.length === 1 && /^Done\./.test(await said.textContent()) && runs.length === n0 + 1 && near(at - bal(), 0.001), `a lost run asked for again and answered ${status}: its press is kept, one charge ("${second}", ${held.length} kept, ${runs.length - n0} run)`);
        }
        // Our own worded refusal ends the press, whatever its status.
        for (const [status, error] of [[400, "No. Nothing was taken from your balance."], [502, "The tool could not finish this run. Nothing was taken from your balance."]]) {
          await page.evaluate(() => localStorage.clear()); await from.fill(`G${status}`);
          await page.route(RUN, (route) => route.fulfill(fulfil([status, { error }]))); await go.click(); await idle();
          ok(await said.textContent() === error && (await records()).length === 0, `our own ${status} is said as it is and ends the press`);
          await page.unroute(RUN);
        }
        // Looking at a run again: an answer of the edge's does not remove its record.
        await page.evaluate(() => localStorage.clear()); await from.fill("H"); await go.click(); await idle();
        await page.waitForFunction(() => JSON.parse(localStorage.getItem("a402-run:last"))[0].seen === 1);
        await page.route("**/credits/account/run/again", (route) => route.fulfill(fulfil(edges[0])));
        await page.reload(); await page.waitForTimeout(500); const kept1 = (await records()).length; await page.unroute("**/credits/account/run/again");
        await page.reload(); await page.locator(".cx-last .cx-out pre").first().waitFor({ timeout: 8_000 }).catch(() => {});
        ok(kept1 === 1 && await page.locator(".cx-last .cx-out pre").count() > 0, `an edge answer to a look at a finished run keeps it (${kept1})`);
        // A ready example on the balance page.
        await page.goto(`${U}/credits/account`); await page.evaluate(() => localStorage.clear()); await page.click('[data-choice="pages"]');
        const START = "**/credits/account/start/run", st = page.locator("#st-pages .st-said"), stIdle = () => page.waitForFunction(() => { const s = document.querySelector("#st-pages .st-said"); return s.textContent && s.textContent !== "Running..."; });
        for (const edge of [edges[0], edges[2], edges[4], edges[8]]) {
          const n0 = runs.length, at = bal();
          await page.evaluate(() => localStorage.clear());
          await page.route(START, async (route) => { await route.fetch(); await route.fulfill(fulfil(edge)); });
          await page.click('[data-run="pages"]'); await stIdle(); const first = await st.textContent(), held = await records(); await page.unroute(START);
          await page.click('[data-run="pages"]'); await stIdle();
          ok(D402.test(first) && held.length === 1 && /^Done\./.test(await st.textContent()) && runs.length === n0 + 1 && at - bal() < 0.0015, `a ready example, ${told(edge)}: one charge ("${first.slice(0, 60)}", ${held.length} kept, ${runs.length - n0} run)`);
        }
        // The same answer to a refund, a checkout, a top-up and a purchase just made.
        const card = page.locator(".acct-card .acct-msg.bad").first(), REFUND = "**/credits/account/refund";
        await page.route(REFUND, (route) => route.fulfill(fulfil(edges[0]))); await page.click("text=Refund the unspent balance"); await card.waitFor();
        ok(/^The connection dropped, so we cannot say here whether the refund was made\. Reload/.test(await card.textContent()), `a refund whose answer was lost says so ("${await card.textContent()}")`);
        await page.unroute(REFUND); await page.route(REFUND, (route) => route.fulfill(fulfil([409, { status: "in_flight", message: "A call or a top-up on this balance is still being completed; ask again when it ends. Nothing moved." }]))); await page.click("text=Refund the unspent balance");
        await page.waitForFunction(() => /ask again when it ends/.test(document.body.innerText), null, { timeout: 4_000 }).catch(() => {});
        ok(/ask again when it ends\. Nothing moved/.test(await card.textContent()), `and one we did not make says why ("${await card.textContent()}")`);
        await page.unroute(REFUND);
        await page.route("**/api/credits/claim?*", (route) => route.fulfill(fulfil(edges[2]))); await page.goto(`${U}/credits/account?topup=cs_x`);
        await page.locator(".acct-msg.bad", { hasText: "has not been confirmed yet" }).waitFor({ timeout: 4_000 }).catch(() => {});
        ok(await page.locator(".acct-msg.bad", { hasText: "has not been confirmed yet. Reload in a moment." }).count() === 1, "a top-up whose answer was lost is not left as being added");
        for (const edge of [edges[0], edges[2], [500, { status: "error", error: "Could not claim the key right now." }]]) {
          let times = 0;
          await page.route("**/credits/thanks/claim?*", (route) => (++times === 1 ? route.fulfill(fulfil(edge)) : route.continue()));
          await page.goto(`${U}/credits/thanks?session=cs_new`); await page.waitForFunction(() => !/Issuing|Loading/.test(document.querySelector("#app h2, #app h1")?.textContent || "Loading"));
          const first = await page.textContent("#app"); await page.locator("#key-box").waitFor({ timeout: 8_000 }).catch(() => {});
          ok(!/not found/i.test(first) && await page.locator("#key-box").count() === 1, `a purchase whose first read was answered ${told(edge)} is read again and shows its key ("${first.trim().slice(0, 60)}")`);
          await page.unroute("**/credits/thanks/claim?*");
        }
        for (const [script, api, answer, shows, wrong] of [
          ["monitor-thanks", "**/api/monitors/confirm?*", { status: "active", target: "a.example", label: "monitor" }, /subscribed/, /not found/i],
          ["report-view", "**/api/r/*", { status: "error", error: "This report could not be made." }, /could not be made/, /couldn't complete/i],
        ]) for (const edge of [edges[0], edges[2], [500, { status: "error", error: "Please retry in a moment." }]]) {
          let times = 0; const saw = [];
          await page.route("**/stub", (route) => route.fulfill({ contentType: "text/html", body: `<div id="app" data-session="cs_x">Loading</div><script src="/js/${script}.js"></script>` }));
          await page.route(api, async (route) => { saw.push(await page.textContent("#app").catch(() => "")); return route.fulfill(fulfil(++times === 1 ? edge : [200, answer])); });
          await page.goto(`${U}/stub`); await page.waitForFunction((s) => new RegExp(s).test(document.getElementById("app").textContent), shows.source, { timeout: 8_000 }).catch(() => {});
          ok(times === 2 && !saw.some((t) => wrong.test(t)) && shows.test(await page.textContent("#app")), `${script}.js: a first read answered ${told(edge)} is read again (${times} reads)`);
          await page.unroute(api); await page.unroute("**/stub");
        }
        await ctx.close();
      }
    } finally { delete process.env.CREDITS_LAST_ANSWER; holdFor = 0; failWith = null; }
  }
  for (let i = credits.balance(A.key).calls; i < 7; i++) await run({ slug: "extract" });
  for (const width of [390, 1280]) {
    const { ctx, page } = await open("/credits/account", { width });
    await page.waitForSelector(".st"); await page.waitForSelector(".acct-activity");
    const top = await page.evaluate(() => ({ now: document.querySelector(".acct-now-amt").getBoundingClientRect(), h1: document.querySelector("h1").getBoundingClientRect(), text: document.querySelector(".acct-now-amt").textContent }));
    ok(top.now.top - top.h1.bottom < 60 && top.now.top < 400 && Number(top.text.slice(1)) === Math.floor(bal() * 1e4 + 1e-3) / 1e4, `${width} px: what is left (${top.text}) stands right under the title`);
    ok(credits.balance(A.key).calls >= 7 && await page.isVisible("#st-q"), `${width} px: the examples and the search stay after many calls`);
    const cut = await page.evaluate(() => { const w = document.querySelector(".acct-activity").closest(".tablewrap"), r = w.getBoundingClientRect(); return [w.scrollWidth - w.clientWidth, [...w.querySelectorAll("tbody td:last-child")].filter((c) => c.getBoundingClientRect().right > r.right + 1 || !c.textContent).length]; });
    ok(cut[0] <= 1 && cut[1] === 0, `${width} px: every amount of the activity is on the screen (${cut})`);
    await page.fill("#st-q", "currency"); await page.press("#st-q", "Enter");
    await page.locator(".st-hit button").first().click();
    const at = bal();
    await page.locator(".cx-box .btn-primary").click(); await page.locator(".cx-out pre").first().waitFor();
    await page.waitForFunction((v) => Number(document.querySelector(".acct-now-amt").textContent.slice(1)) < v, at, { timeout: 5_000 }).catch(() => {});
    ok(near(at - bal(), 0.001) && Number((await page.textContent(".acct-now-amt")).slice(1)) < at && await wide(page) <= 0, `${width} px: a tool the search found runs in place and the amount on top follows`);
    ok((await page.locator("#buy-to option").first().textContent()).includes(`(${await page.textContent(".acct-amt")} left)`), `${width} px: and so does the amount in the buy form`);
    ok(await page.locator('.acct-activity a[href="/tools/fx-rate"]').first().textContent() === "Currency exchange rate" && !/fx-rate/.test(await page.locator(".acct-activity").innerText()), `${width} px: the activity names the tool, not its slug`);
    ok(await page.locator('.st-hits a[href="/playground?slug=hash"]').count() === 1 && /does not run from this page/.test(await page.textContent(".st-hits")) && !/connected AI app: ask it/.test(await page.textContent(".st-hits")), `${width} px: a free one opens in the playground, one that cannot run here says so`);
    ok(await page.locator(".st-hits > li:has(.st-hit)").evaluateAll((l) => l.every((x) => x.querySelector(":scope > p").textContent.length > 5)) && !/\$/.test(await page.locator(".st-hits > li", { has: page.locator('a[href^="/playground"]') }).textContent()), `${width} px: each says what it does in one line, and a free one shows no price`);
    await page.fill("#st-q", "order"); await page.press("#st-q", "Enter");
    await page.locator('.st-hits a[href="/tools/extract"]').waitFor();
    ok((await page.locator(".st-hit > a:first-child").allTextContents()).join().replace(/\u2060/g, "") === "v1-chat,fx-rate,extract,screenshot,page-list" && await page.textContent(".st-find .st-said") === "5 tools found." && await page.locator('.st-hits a[href="/ai-chat"]').count() === 1, `${width} px: the tools that run here come first, one chat for all, five at most (${await page.locator(".st-hit > a:first-child").allTextContents()})`);
    await ctx.close();
  }
  {
    const { ctx, page } = await open("/credits/account", { width: 1280, s: null });
    await page.waitForSelector("#acct-signin-form");
    const gap = await page.evaluate(() => { const a = document.getElementById("app"); return a.getBoundingClientRect().bottom - [...a.querySelectorAll("*")].reduce((m, e) => Math.max(m, e.getBoundingClientRect().bottom), 0); });
    ok(gap < 60, `1280 px: the sign-in page holds no blank block under its form (${Math.round(gap)} px)`);
    await ctx.close();
  }
  {
    const { ctx, page } = await open("/credits/account?canceled=1");
    await page.waitForSelector("[data-app]");
    ok(/Your card was not\s+charged/.test(await page.textContent("#checkout-note")), "back from a canceled top-up, the page says nothing was charged");
    ok(await page.textContent("[data-app] .acct-state") === "Connected", "an app on an open balance is connected");
    await page.click("text=Refund the unspent balance");
    await page.waitForFunction(() => /refunded/.test(document.querySelector(".acct-note:not(#checkout-note)")?.textContent || ""));
    await page.waitForTimeout(3_000);
    const seenNow = await page.evaluate(() => { const r = document.querySelector(".acct-note:not(#checkout-note)").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
    ok(seenNow && await page.textContent(".acct-now-amt") === "$0.00", "a refund's answer is still on the screen three seconds later, under the amount");
    ok(await page.textContent("[data-app] .acct-state") === "Not paying" && /refunded and is closed/.test(await page.textContent("[data-app]")), "and the app that paid from it no longer reads Connected");
    await ctx.close();
  }
} finally { await browser.close(); server.closeAllConnections?.(); server.close(); }
ok(!seen.some((r) => r.url.includes(A.key) || r.body.includes(A.key) || r.cookie.includes(A.key)), "no key in any address or request");

// ---- the pages around it
{
  ok(/cancel_url: returnTo\?\.cancel \|\| `\$\{baseUrl\}\/credits\/account\?canceled=1`/.test(readFileSync(join(ROOT, "src/credits.js"), "utf8")), "a top-up left at checkout comes back marked canceled");
  ok(/Your card was not charged\./.test(pageText(creditsPage(U, true, CATALOG, { query: { canceled: "1" } }))) && !creditsPage(U, true, CATALOG, {}).includes("checkout-note"), "/credits says so after a canceled checkout, and only then");
  const docs = { governs: "The terms of service govern.", clauses: [{ id: "a", section: "On chain", text: "A clause." }] };
  const main = (h) => pageText(h.slice(h.indexOf("<main"))).replace(/\s+/g, " ");
  const refunds = main(refundsPage(U, docs)), support = main(supportPage(U));
  ok(/Bought credits by card\?\s+Sign in to your balance page\s+and press\s+Refund the unspent balance\s*\./.test(refunds) && refunds.indexOf("Bought credits by card?") < refunds.indexOf("The terms of service govern"), "/refunds opens with the card buyer's line, the terms after it");
  ok(support.indexOf("Bought credits by card?") > 0 && support.indexOf("Bought credits by card?") < support.indexOf("Is the service up?"), "/support too");
  const pricing = ledgerPricingPage(U, CATALOG, { credits: true }), off = ledgerPricingPage(U, CATALOG, { credits: false });
  ok(pricing.indexOf('id="pricing-card"') > 0 && pricing.indexOf('id="pricing-card"') < pricing.indexOf("PROOF-OF-WORK") && !off.includes('id="pricing-card"'), "/pricing shows the card panel first, only while credits are on sale");
  const home = main(ledgerHomePage(U, { ...CATALOG, x: { ...D.extract, slug: "demand-radar", price: "$0.25" } }, {}, { credits: true }));
  const line = home.indexOf("Tools your AI assistant can use, paid by card");
  ok(line > 0 && line < home.search(/x402|MPP|chain/), "the home page says what it is in plain words before any payment word");
  ok(/The demand report shows what agents ask for\./.test(home), "and names the demand report to builders");
}
// ---- the name a file is saved under
{
  // The page's own function, run as the browser runs it.
  const js = readFileSync(new URL("../assets/js/credits-run.js", import.meta.url), "utf8");
  const from = js.indexOf("  var UNSEEN = "), to = js.indexOf("  function words(");
  const fileName = from > 0 && to > from ? new Function(`${js.slice(from, to)}\nreturn fileName;`)() : () => null;
  const say = (n) => fileName({ filename: n });
  const marks = [0x00, 0x1f, 0x7f, 0x85, 0xad, 0x34f, 0x61c, 0x115f, 0x180e, 0x200b, 0x200d, 0x200e, 0x202e, 0x2060, 0x2066, 0x2069, 0x3164, 0xfe0f, 0xfeff, 0xffa0, 0xe0041];
  const kept = marks.filter((c) => say(`rep${String.fromCodePoint(c)}ort.pdf`) !== "report.pdf");
  ok(kept.length === 0, `an invisible mark is taken out of a file's name (${kept.map((c) => c.toString(16)).join(", ") || "none left"})`);
  ok(say(`invoice${String.fromCodePoint(0x202e)}fdp.exe`) === "invoicefdp.exe", "a mark that turns the text around cannot hide what kind of file it is");
  ok(say("Q3 r\u00e9sum\u00e9 (final).docx") === "Q3 r\u00e9sum\u00e9 (final).docx" && say("\u58f2\u4e0a.xlsx") === "\u58f2\u4e0a.xlsx", "control: letters of any language, spaces and signs stay");
  ok(say("a/b.pdf") === "" && say(`${String.fromCodePoint(0x200b)}.env`) === "" && say(String.fromCodePoint(0x200b)) === "" && say(7) === "", "a path, a hidden file, a name with nothing left and a name that is no text are not used");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
