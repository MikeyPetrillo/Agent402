#!/usr/bin/env node
// room-types-batch: the room-types pack over several room pages of one site
// (src/tools/room-types-multi.js), offline: every pack step stubbed (no fetch,
// no model), the pages hand-written fixtures on made-up hosts.
//   1. a list that mixes sites is the caller's 400, naming "urls";
//   2. the quote is the pages listed times the page price (the def's quote and
//      the x402 accept priced from the body, src/payments.js acceptsForItem);
//   3. x402 upto settles exactly pages read x price and credits debit the
//      same: 3 of 5 pages blocked or never reached charges 2 pages, and no
//      owed row is booked anywhere (the refund ledger stays empty);
//   4. an exact payment (any payment final before the run) is refused before
//      anything runs: by the handler, and on a booted paid server before every
//      gate, with the route's 402 offering upto only (the facilitator is never
//      called), while settle first never applies to the call;
//   5. no page read: an error, and nothing is armed to settle;
//   6. a photo used on another listed page names that page in photoSharedWith;
//   7. the pack's own route is unchanged: a fixed list price with no quote,
//      every eligibility it had, the pack's answer, and "urls" refused there
//      with a 400 naming room-types-batch;
//   8. the job path: a paid batch call runs as an async job (Prefer:
//      respond-async) and is refused on its connection without it;
//   9. a wallet holding two unsettled batch runs is refused (429, uncharged)
//      until one settles; the batch is an expensive composite.
//
//   node scripts/test-room-types-multi.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { waitUntil } from "./lib/wait-until.js";

// The package claim the 402 makes holds in this tree: agent402-mcp at or past
// UPTO_MCP_MIN_VERSION registers the upto client (mcp/index.js), and the
// release before it did not (its package.json version below the minimum).
{
  const { UPTO_MCP_MIN_VERSION } = await import("../src/tools/room-types-multi.js");
  const ver = (v) => v.split(".").map(Number);
  const atLeast = (a, b) => { const [x, y] = [ver(a), ver(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };
  const pkg = JSON.parse(readFileSync(new URL("../mcp/package.json", import.meta.url), "utf8")).version;
  const index = readFileSync(new URL("../mcp/index.js", import.meta.url), "utf8");
  if (!(atLeast(pkg, UPTO_MCP_MIN_VERSION) && /@x402\/evm\/upto\/client/.test(index) && /registerUpto\(client/.test(index))) { console.error(`FAIL - agent402-mcp ${pkg} must register the upto client the 402 hint promises from ${UPTO_MCP_MIN_VERSION}`); process.exit(1); }
  console.log(`ok - agent402-mcp ${pkg} registers the upto client the 402 hint names from ${UPTO_MCP_MIN_VERSION}`);
  // The sponsored permit the hint promises from UPTO_SPONSORED_MCP_MIN_VERSION
  // is the payment's own amount (the one the payment contract accepts).
  const { UPTO_SPONSORED_MCP_MIN_VERSION } = await import("../src/tools/room-types-multi.js");
  const schemes = readFileSync(new URL("../mcp/x402-schemes.js", import.meta.url), "utf8");
  if (!(atLeast(pkg, UPTO_SPONSORED_MCP_MIN_VERSION) && /const value = BigInt\(requirements\.amount\);/.test(schemes))) { console.error(`FAIL - agent402-mcp ${pkg} must sign the sponsored permit for the payment's amount the 402 hint promises from ${UPTO_SPONSORED_MCP_MIN_VERSION}`); process.exit(1); }
  console.log(`ok - agent402-mcp ${pkg} signs the sponsored permit for the payment's amount, as the 402 hint says from ${UPTO_SPONSORED_MCP_MIN_VERSION}`);
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const fixture = (f) => readFileSync(new URL(`./fixtures/room-pages/${f}`, import.meta.url), "utf8");
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

// page-images' answer for a fixture page (visible text with # headings, each image's real address).
function pageOf(html, url) {
  // One pass over the entities, so "&amp;lt;" reads "&lt;" and is never decoded twice.
  const ENTITY = { amp: "&", "#39": "'", quot: '"', lt: "<", gt: ">" };
  const decode = (s) => s.replace(/&(amp|#39|quot|lt|gt);/g, (_, e) => ENTITY[e]);
  // Each removal runs until the text stops changing, so a removal never leaves a new tag behind.
  const noTags = (s) => { let prev; do { prev = s; s = s.replace(/<[^>]+>/g, ""); } while (s !== prev); return s; };
  // Comments are cut by position, not by a pattern: an unclosed "<!--" drops the rest.
  const stripComments = (s) => { let out = "", i = 0; for (;;) { const a = s.indexOf("<!--", i); if (a < 0) return out + s.slice(i); out += s.slice(i, a); const b = s.indexOf("-->", a + 4); if (b < 0) return out; i = b + 3; } };
  // script, style, form, select and head blocks are cut by position too: from "<tag"
  // to the end of its "</tag ...>", or to the end of the text when it never closes.
  const stripBlocks = (s) => {
    for (const tag of ["script", "style", "form", "select", "head"]) {
      let out = "", i = 0; const low = s.toLowerCase();
      for (;;) {
        let a = low.indexOf("<" + tag, i);
        while (a >= 0 && /[a-z0-9-]/.test(low[a + tag.length + 1] || "")) a = low.indexOf("<" + tag, a + 1);
        if (a < 0) { out += s.slice(i); break; }
        out += s.slice(i, a);
        const c = low.indexOf("</" + tag, a); if (c < 0) break;
        const e = low.indexOf(">", c); if (e < 0) break;
        i = e + 1;
      }
      s = out;
    }
    return s;
  };
  let body = html, prev;
  do { prev = body; body = stripBlocks(stripComments(body)); } while (body !== prev);
  const text = decode(noTags(body
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n${"#".repeat(Number(n))} ${noTags(t).trim()}\n`)
    .replace(/<\/?(?:p|div|li|ul|ol|section|details|summary|br|tr|table)\b[^>]*>/gi, "\n"))).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  const images = [...html.matchAll(/<img\b([^>]*)>/gi)].map(([, a]) => {
    const attr = (n) => new RegExp(`\\b${n}="([^"]*)"`, "i").exec(a)?.[1] ?? null;
    const src = [attr("bv-img-url"), attr("data-src"), attr("data-lazy-src"), attr("src")].find((s) => s && !/^data:/i.test(s));
    return { url: new URL(src, url).href, alt: attr("alt") ? decode(attr("alt")) : null };
  });
  const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
  return { url, finalUrl: url, title: decode(title), text, images, notReached: [], untrustedContent: true };
}

const { buildSkillTools, PACK_STEPS, __test: { runPack } } = await import("../src/tools/skill-runner.js");
const { ALL_SKILL_PACKS, PACK_PRICES } = await import("../src/skills.js");
const { MULTI, urlsInput, pagesQuoted, MULTI_PAGE_PAYMENT_ERROR } = await import("../src/tools/room-types-multi.js");
const { runAsRouteCall } = await import("../src/not-charged.js");
const { applyActualCharge } = await import("../src/actual-charge.js");
const { asyncProfileOf } = await import("../src/slow-routes.js");
const { createAsyncJobs } = await import("../src/async-jobs.js");
const { listRefunds, __resetRefunds } = await import("../src/refund-ledger.js");

const PRICE = PACK_PRICES["room-types"];
const SITE = "https://rooms.coralcrest.example";
const IMG = "https://media.coralcrest.example/rooms/";
const SHARED = `${IMG}Kitchen-sanbar-calypso-suite-8-web.jpg`;
const PAGES = {
  oceanfront: fixture("coral-crest-oceanfront.html"),
  premium: fixture("coral-crest-premium.html"),
};
// A third room page that shows the premium suite's kitchen photo too.
const SANDBAR = `<html><head><title>Sandbar Suite sleeps (4) - Coral Crest</title></head><body><h1>Sandbar Suite</h1><p>Sleeps 4. Private balcony.</p><img class="gallery" src="${SHARED}" alt="Sandbar Suite kitchen" width="1200"></body></html>`;
const pageHtml = (url) => (url.includes("oceanfront") ? PAGES.oceanfront : url.includes("premium") ? PAGES.premium : SANDBAR);

// Every step stubbed. `blocked` / `failed` name the URLs whose page-images read is refused.
const reads = [];
const stubs = { blocked: new Set(), failed: new Set(), challenged: new Set() };
const inlineHandlers = {
  "page-images": async (input) => {
    reads.push(input);
    if (stubs.blocked.has(input.url)) throw Object.assign(new Error(`The site answered HTTP 403 to ${input.url}`), { statusCode: 502, pageStatus: "blocked", upstreamStatus: 403 });
    if (stubs.challenged.has(input.url)) throw Object.assign(new Error(`The page is a bot check, so it was not read (blocked)`), { statusCode: 422, pageStatus: "blocked", upstreamStatus: 403, hint: "bot-challenge" });
    if (stubs.failed.has(input.url)) throw Object.assign(new Error(`The site answered HTTP 500 to ${input.url}`), { statusCode: 502, pageStatus: "server_error", upstreamStatus: 500 });
    return pageOf(pageHtml(input.url), input.url);
  },
  "html-meta": async () => ({ jsonLd: [] }),
  "render": async () => ({ markdown: "", expanded: { clicks: 0, panels: 0, skipped: 0, skippedReasons: {}, truncated: false } }),
  "image-describe": async (input) => ({ results: input.imageUrls.map((u) => ({ image: u, answer: /Kitchen/.test(u) ? "yes" : "can't tell", confidence: "high" })), overall: (() => { const k = input.imageUrls.find((u) => /Kitchen/.test(u)); return k ? { answer: "yes", confidence: "high", image: k } : null; })() }),
};
// The html-meta and render mappings read the network (and polite turns wait real
// seconds); stubbed here, and their real bodies checked by source below.
const steps = PACK_STEPS["room-types"].steps;
const meta = steps.find((s) => s.slug === "html-meta"), render = steps.find((s) => s.slug === "render");
const realRender = render.mapInput;
ok(/expand: true/.test(String(realRender)) && /politeTurnFor\(a\.url\)/.test(String(realRender)), "the pack's render step asks for expand: true and takes its polite turn");
meta.mapInput = async () => ({ html: "<html></html>" });
render.mapInput = async (a) => ({ url: a.url, expand: true });

// The batch route is listed only where x402 upto is offered (X402_UPTO_NETWORKS):
// it takes no exact payment, so without upto its 402 would offer nothing to sign.
const hadUpto = process.env.X402_UPTO_NETWORKS;
delete process.env.X402_UPTO_NETWORKS;
{
  const off = buildSkillTools({ getCatalog: () => ({}), inlineHandlers });
  const offPack = off.find((t) => t.slug === "skill-room-types");
  ok(!off.some((t) => t.slug === "room-types-batch") && offPack && !/room-types-batch/.test(offPack.description), "without x402 upto the batch route is not listed and the pack's description does not point to it");
  let e = null;
  try { await offPack.handler({ urls: ["https://a.example/1", "https://a.example/2"] }, null); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && !/room-types-batch/.test(e.message) && /send one page here as "url"/.test(e.message), `and a body that lists pages is refused without naming it (${e?.message})`);
}
process.env.X402_UPTO_NETWORKS = hadUpto || "eip155:8453";
const tools = buildSkillTools({ getCatalog: () => ({}), inlineHandlers });
const pack = tools.find((t) => t.slug === "skill-room-types");
const def = tools.find((t) => t.slug === "room-types-batch");
ok(Boolean(def) && /room-types-batch/.test(pack.description), "with x402 upto asked for, the batch route is listed and the pack points to it");
const call = (input, req = null) => runAsRouteCall(() => def.handler(input, req));
const callPack = (input, req = null) => runAsRouteCall(() => pack.handler(input, req));
const urls = (...names) => names.map((n) => `${SITE}/${n}/`);

// ---- 7. the pack's own route is unchanged ----
{
  reads.length = 0;
  const viaDef = await callPack({ url: `${SITE}/oceanfront/`, question: "Is there a dishwasher in this kitchen?" });
  const packIndex = new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p]));
  const direct = await runPack("room-types", { url: `${SITE}/oceanfront/`, question: "Is there a dishwasher in this kitchen?" }, { packIndex, catalog: {}, inlineHandlers });
  ok(JSON.stringify(viaDef) === JSON.stringify(direct), "a one-page call (url) answers exactly what the pack answers");
  ok(!("pages" in viaDef) && !("pricing" in viaDef) && reads.every((r) => r.polite !== true), "and adds no multi-page field, nor turns polite mode on");
  ok(pack.price === `$${PRICE.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}` && typeof pack.quote !== "function" && !("cardListPrice" in pack) && !("paymentRefusal" in pack) && !("chargesActualSpend" in pack), `the pack is a fixed list price with no per-request quote (${pack.price})`);
  const { cashcatRouteEligible } = await import("../src/cashcat-accept.js");
  const { allowanceRouteRefusal } = await import("../src/first-call-allowance.js");
  const { returningWalletRouteRefusal } = await import("../src/returning-wallet.js");
  ok(allowanceRouteRefusal(pack, { slugs: new Set([pack.slug]), maxMicro: 1e9 }) === null && allowanceRouteRefusal(def, { slugs: new Set([def.slug]), maxMicro: 1e9 }) !== null, `the pack keeps first-call allowance eligibility; the batch has none (${allowanceRouteRefusal(def, { slugs: new Set([def.slug]), maxMicro: 1e9 })})`);
  ok(typeof cashcatRouteEligible === "function" && !/priced per request/.test(String(returningWalletRouteRefusal(pack))), "and no per-request-price refusal of the flat-route offers");
  let err = null;
  try { await callPack({ urls: urls("oceanfront", "premium") }); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && /room-types-batch/.test(err.message) && /\/api\/room-types-batch/.test(pack.description), `"urls" on the pack's route is a 400 naming room-types-batch (${err?.message?.slice(0, 90)})`);
  ok(def.route === "POST /api/room-types-batch" && /multi-page form/.test(def.description) && def.price === pack.price && def.modelBacked === true && def.chargesActualSpend === true && def.cardOffer === false, "the batch is its own route, named the multi-page form, at the same page price");
}

// ---- 1. one site per call ----
{
  let err = null;
  try { await call({ urls: ["https://rooms.coralcrest.example/a/", "https://www.other-resort.example/b/"] }); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && /"urls" mixes sites/.test(err.message), `a list that mixes sites is the caller's 400 naming "urls" (${err?.statusCode}: ${err?.message})`);
  ok(urlsInput({ urls: ["https://www.coralcrest.example/a/", "https://rooms.coralcrest.example/b/", "https://coralcrest.example/c"] }).length === 3, "control: hosts under one registrable domain are one site");
  let both = null; try { urlsInput({ url: "https://a.example/", urls: ["https://a.example/x"] }); } catch (e) { both = e; }
  let many = null; try { urlsInput({ urls: Array.from({ length: MULTI.MAX_PAGES + 1 }, (_, i) => `https://a.example/${i}`) }); } catch (e) { many = e; }
  ok(both?.statusCode === 400 && many?.statusCode === 400, `"url" and "urls" together, and more than ${MULTI.MAX_PAGES} pages, are refused`);
}

// ---- 2. the quote is pages x price ----
{
  const five = { urls: urls("a", "b", "c", "d", "e") };
  const round = (n) => Math.round(n * 1e6) / 1e6;
  ok(def.quote(five) === round(5 * PRICE) && def.quote({ urls: urls("a") }) === PRICE && def.quote({ urls: urls(...Array.from({ length: 25 }, (_, i) => `p${i}`)) }) === round(25 * PRICE), `the def's quote is pages listed times ${PRICE} (5 pages: ${def.quote(five)})`);
  ok(pagesQuoted({ urls: ["https://a.example/1", "https://b.example/2"] }) === 1, "a body the run refuses quotes one page (it is answered 400, uncharged)");
  ok(def.quoteMinUsd === PRICE && def.quoteMaxUsd === round(MULTI.MAX_PAGES * PRICE) && /per room page/.test(def.quoteFormula), `range and formula say per room page (${def.quoteFormula})`);
  // The accept the 402 carries, priced from the same body.
  const { acceptsForItem } = await import("../src/payments.js");
  const accepts = acceptsForItem(def, { evmCaip2: ["eip155:8453"], svmCaip2: [], stellarCaip2: [], avmCaip2: [], walletAddress: "0x00000000000000000000000000000000000000d1", uptoCaip2: ["eip155:8453"] });
  const req = { method: "POST", body: five, query: {}, headers: {} };
  const exact = accepts.find((a) => a.scheme === "exact" && a.network === "eip155:8453");
  const upto = accepts.find((a) => a.scheme === "upto");
  const priceOf = async (a) => (typeof a.price === "function" ? a.price({ adapter: { req } }) : a.price);
  ok(await priceOf(exact) === `$${round(5 * PRICE)}` && await priceOf(upto) === `$${round(5 * PRICE)}`, `the 402's exact and upto accepts ask 5 x ${PRICE} for 5 pages (${await priceOf(exact)}, ${await priceOf(upto)})`);
  ok(req.__meteredQuoteUsd === round(5 * PRICE), "and the quote is kept on the request for the run and the books");
}

// Payment requests (x402 header shapes as the paywall leaves them; the run reads them only after it verified).
const SIGNER = "0x00000000000000000000000000000000000000aa";
const payHeader = (scheme, network = "eip155:8453") => b64({ x402Version: 2, accepted: { scheme, network }, payload: { authorization: { from: SIGNER } } });
const mkReq = ({ scheme = "exact", network, credits = false, quote, loopback = true } = {}) => {
  const headers = scheme ? { "payment-signature": payHeader(scheme, network) } : {};
  return { headers, header: (n) => headers[String(n).toLowerCase()], ...(credits ? { creditsSettled: true, creditsPriceUsd: quote } : {}), ...(quote ? { __meteredQuoteUsd: quote } : {}), ...(loopback ? { asyncJobLoopback: true } : {}) };
};
const charged = (out, req) => {
  let override = null;
  const res = { headersSent: false, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  const amount = applyActualCharge({ result: out, req, res, setOverrides: (_r, o) => { override = o; }, log: () => {} });
  return { amount, override, header: res.headers["x-charged-usd"] };
};

// ---- 3. upto and credits pay for pages read only; nothing is ever owed ----
__resetRefunds();
for (const label of ["upto", "credits"]) {
  stubs.blocked = new Set(urls("sandbar")); stubs.failed = new Set();
  reads.length = 0;
  const quote = Math.round(5 * PRICE * 1e6) / 1e6;
  const req = label === "upto" ? mkReq({ scheme: "upto", quote }) : mkReq({ scheme: null, credits: true, quote });
  const out = await call({ urls: urls("oceanfront", "premium", "sandbar", "d", "e") }, req);
  const two = Math.round(2 * PRICE * 1e6) / 1e6;
  const c = charged(out, req);
  const st = out.pageStatuses.map((p) => p.pageStatus).join(",");
  ok(st === "ok,ok,blocked,not_reached,not_reached" && out.summary.stoppedBy === "site-blocked" && !reads.some((r) => /\/(d|e)\/$/.test(r.url)), `${label}: the block stops the run; the pages after it are never requested (${st})`);
  ok(out.pricing.payment === label && out.summary.pagesRead === 2 && out.summary.pagesCharged === 2 && out.pricing.chargedUsd === two && !("owedUsd" in out.pricing) && !req.__onSettled, `${label}: 3 of 5 not read, 2 pages charged, nothing owed or armed (${JSON.stringify(out.pricing).slice(0, 160)})`);
  ok(Math.abs(c.amount - two) < 1e-9 && c.header === two.toFixed(6) && (label === "credits" ? c.override === null : c.override?.amount === `$${two.toFixed(6)}`), `${label}: settled for exactly 2 x ${PRICE} = $${two}, not the $${quote} ceiling (${JSON.stringify(c)})`);
}
ok(listRefunds().length === 0, `no owed row anywhere: the refund ledger is empty (${listRefunds().length})`);

// ---- 3b. a bot check names itself and keeps the status the site sent ----
{
  stubs.blocked = new Set(); stubs.failed = new Set(); stubs.challenged = new Set(urls("premium"));
  const req = mkReq({ scheme: "upto", quote: Math.round(2 * PRICE * 1e6) / 1e6 });
  const out = await call({ urls: urls("oceanfront", "premium") }, req);
  const pg = (out.pages || out.pageStatuses).find((p) => p.pageStatus === "blocked");
  ok(pg?.blockedReason === "bot_check" && pg.upstreamStatus === 403, `a bot check reads blockedReason bot_check with HTTP 403 kept (${JSON.stringify(pg && { b: pg.blockedReason, s: pg.upstreamStatus })})`);
  stubs.challenged = new Set(); stubs.blocked = new Set(urls("premium"));
  const plain = await call({ urls: urls("oceanfront", "premium") }, mkReq({ scheme: "upto", quote: Math.round(2 * PRICE * 1e6) / 1e6 }));
  const pp = (plain.pages || plain.pageStatuses).find((p) => p.pageStatus === "blocked");
  ok(pp?.blockedReason === "http_403" && !("upstreamStatus" in pp), `control: a plain 403 reads http_403 as before (${JSON.stringify(pp && { b: pp.blockedReason })})`);
  stubs.blocked = new Set();
}

// ---- 4. exact (final before the run) is refused before anything runs ----
{
  stubs.blocked = new Set(); stubs.failed = new Set();
  for (const [label, req] of [["exact", mkReq({ scheme: "exact", quote: 2 * PRICE })], ["exact on another network", mkReq({ scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", quote: 2 * PRICE })], ["an MPP credential", { headers: { authorization: "Payment eyJ4Ijp7fX0" }, header() { return undefined; }, mppTempoCredential: { method: "tempo" }, asyncJobLoopback: true }]]) {
    reads.length = 0;
    let err = null;
    try { await call({ urls: urls("oceanfront", "premium") }, req); } catch (e) { err = e; }
    ok(err?.statusCode === 402 && err.code === MULTI_PAGE_PAYMENT_ERROR && reads.length === 0 && !req.__onSettled && req.__actualChargeUsd === undefined, `${label}: refused ${err?.statusCode} ${err?.code} with no page read and nothing armed`);
  }
  const single = mkReq({ scheme: "exact", quote: PRICE, loopback: false });
  const one = await callPack({ url: urls("oceanfront")[0] }, single);
  ok(one.rows?.length >= 1, "control: a one-page call takes an exact payment");
}

// ---- 5. no page read: an error, nothing settles ----
{
  stubs.blocked = new Set(urls("oceanfront")); stubs.failed = new Set();
  const req = mkReq({ scheme: "upto", quote: 3 * PRICE });
  let err = null, out = null;
  try { out = await call({ urls: urls("oceanfront", "premium", "sandbar") }, req); } catch (e) { err = e; }
  ok(!out && err?.statusCode >= 400 && /No listed room page could be read/.test(err.message) && err.pageStatuses?.[0]?.pageStatus === "blocked", `no page read: answered ${err?.statusCode}, so x402 settles nothing (${err?.message?.slice(0, 120)})`);
  ok(!req.__onSettled && req.__actualChargeUsd === undefined, "and nothing is armed to book or charge");
}

// ---- 6. shared photos across pages ----
{
  stubs.blocked = new Set(); stubs.failed = new Set();
  const out = await call({ urls: urls("premium", "sandbar", "oceanfront"), question: "Is there a dishwasher in this kitchen?" });
  const premium = out.rows.find((r) => /Premium/.test(r.name));
  const ocean = out.rows.find((r) => /^Oceanfront/.test(r.name));
  ok(premium?.photoAnswer?.image === SHARED && premium.photoShared === true && premium.photoSharedWith.includes(urls("sandbar")[0]) && !premium.photoSharedWith.includes(urls("oceanfront")[0]), `the premium suite's kitchen photo is also on the Sandbar page: photoSharedWith names it (${JSON.stringify(premium?.photoSharedWith)})`);
  ok(ocean && ocean.photoShared === false && !("photoSharedWith" in ocean), "control: a photo no other listed page uses is not flagged");
  ok(out.summary.pagesRead === 3 && out.pages.every((p) => p.pageStatus === "ok") && out.summary.photosSharedAcrossPages >= 1 && !out.pages.some((p) => "photos" in p), `answer: rows per page, each page's status, a summary (${JSON.stringify(out.summary)})`);
  ok(reads.slice(-3).every((r) => r.polite === true), "every page of a multi-page run is read in polite mode");
}

// ---- 8. the job path ----
{
  const profile = asyncProfileOf(def);
  ok(profile && profile.slow === true && profile.maxSeconds === 240 && asyncProfileOf(pack) === null, `the batch is a slow route that runs as a job; the pack is not (${JSON.stringify(profile)})`);
  stubs.blocked = new Set(); stubs.failed = new Set();
  let err = null;
  try { await call({ urls: urls("oceanfront", "premium") }, mkReq({ scheme: "upto", quote: 2 * PRICE, loopback: false })); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && /Prefer: respond-async/.test(err.message), `a paid multi-page call on its own connection is the caller's 400, naming Prefer: respond-async (${err?.message?.slice(0, 100)})`);
  // createAsyncJobs: 202 at once, the replay carries the payment, the job completes with the pages.
  const store = { RUN_TIMEOUT_MS: 30_000, POLL_MS: 1000, completed: [], failed: [], atCapacity: () => false };
  store.create = async ({ slug }) => ({ taskId: "c".repeat(48), status: "working", slug, createdAt: new Date().toISOString() });
  store.complete = async (id, result, opts) => { store.completed.push({ id, result, opts }); };
  store.fail = async (id, error, message) => { store.failed.push({ id, error, message }); };
  let replay = null;
  const jobs = createAsyncJobs({
    port: 1, store, log: () => {}, asyncRouteOf: (r) => (r.path === "/api/room-types-batch" ? def : null),
    fetchImpl: async (_url, init) => {
      replay = init;
      const headers = { ...init.headers };
      const req = { headers, header: (n) => headers[String(n).toLowerCase()], asyncJobLoopback: true, __meteredQuoteUsd: 2 * PRICE };
      const out = await call(JSON.parse(init.body), req);
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const body = { urls: urls("oceanfront", "premium") };
  const req = { method: "POST", path: "/api/room-types-batch", headers: { prefer: "respond-async", "content-type": "application/json", "payment-signature": payHeader("upto") }, body, ip: "1.2.3.4", originalUrl: "/api/room-types-batch" };
  const res = { statusCode: 0, status(c) { this.statusCode = c; return this; }, set() { return this; }, json(b) { this.body = b; return this; } };
  await jobs.middleware(req, res, () => { throw new Error("served synchronously"); });
  ok(res.statusCode === 202 && /api\/jobs\//.test(res.body?.statusUrl || ""), `Prefer: respond-async answers 202 with a job link (${res.statusCode})`);
  await waitUntil(() => store.completed.length || store.failed.length);
  ok(replay?.headers?.["payment-signature"] === req.headers["payment-signature"], "the job's replay carries the buyer's payment");
  const done = store.completed[0]?.result?.body;
  ok(done?.summary?.pagesRead === 2 && done.pageStatuses.length === 2, `the job completes with each page's status and rows (${JSON.stringify(done?.summary)})`);
}

render.mapInput = realRender;

// ---- 4, served: a booted PAID server refuses a final payment before every gate ----
// Stub facilitator: /supported lists exact and upto on Base; every verify and
// settle is counted (and refused: nothing is paid in this suite).
{
  const { createServer } = await import("node:http");
  const { bootServer } = await import("./lib/boot-server.js");
  const BASE = "eip155:8453";
  const calls = { verify: 0, settle: 0 };
  const facilitator = createServer((req, res) => {
    req.on("data", () => {}); req.on("end", () => {
      const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }, { x402Version: 2, scheme: "upto", network: BASE }], extensions: [], signers: {} });
      if (/verify/.test(req.url)) calls.verify++;
      if (/settle/.test(req.url)) calls.settle++;
      return reply(500, { error: "stub facilitator: nothing is paid in this suite" });
    });
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const FAC = `http://127.0.0.1:${facilitator.address().port}`;
  let srv = null;
  const OP_TOKEN = (await import("node:crypto")).randomBytes(16).toString("hex");
  try {
    srv = await bootServer({ stores: "room-types-multi", env: {
      FREE_MODE: "", NODE_ENV: "test", STATE_DATABASE_URL: "", REDIS_URL: "", DECIDE_CONFIG: "",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base", X402_UPTO_NETWORKS: BASE,
      FACILITATOR_URL: FAC, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", PAYAI_FACILITATOR_URL: FAC,
      OPENROUTER_API_KEY: "test-key-never-called", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "",
      FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
      SOLANA_LEADERBOARD: "off", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "3600000", STATS_ALLOW_EPHEMERAL: "true",
      AGENT402_OPERATOR_TOKEN: OP_TOKEN,
    } });
    const post = async (body, headers = {}, path = "/api/room-types-batch") => {
      const r = await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...headers }, body: JSON.stringify(body) });
      const h = r.headers.get("payment-required");
      let pr = null; try { pr = h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null; } catch { pr = null; }
      let json = null; try { json = await r.json(); } catch { json = null; }
      return { status: r.status, pr, json, www: r.headers.get("www-authenticate") };
    };
    const multi = { urls: ["https://rooms.coralcrest.example/a/", "https://rooms.coralcrest.example/b/"] };
    const exactHdr = b64({ x402Version: 2, accepted: { scheme: "exact", network: BASE, amount: "134000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 300, extra: {} }, payload: { signature: "0x" + "11".repeat(65), authorization: { from: SIGNER, to: "0x000000000000000000000000000000000000dEaD", value: "134000", validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: "0x" + "22".repeat(32) } } });
    const before = { ...calls };
    const refused = await post(multi, { "payment-signature": exactHdr, prefer: "respond-async" });
    const schemes = (refused.pr?.accepts || []).map((a) => a.scheme);
    ok(refused.status === 402 && schemes.length >= 1 && schemes.every((x) => x === "upto") && refused.pr?.error === MULTI_PAGE_PAYMENT_ERROR, `exact on a urls call: the route's 402 offers its upto accepts only (${refused.status}, ${schemes.join(",")}, ${refused.pr?.error})`);
    ok(refused.json?.error === MULTI_PAGE_PAYMENT_ERROR && refused.json.paymentRefused === true && refused.json.charged === false && /skill-room-types/.test(refused.json.hint || "") && /exact payment/.test(refused.json.hint || ""), `the body names the error and the one-page call (${refused.json?.error})`);
    ok(calls.verify === before.verify && calls.settle === before.settle, `the exact payment was never verified or settled: the facilitator was not called (${JSON.stringify(calls)})`);
    const upto = Math.round(2 * PRICE * 1e6);
    ok((refused.pr?.accepts || []).every((a) => Number(a.amount) === upto), `the upto ceiling is 2 pages x ${PRICE} (${refused.pr?.accepts?.map((a) => a.amount)})`);
    const unpaid = await post(multi);
    ok(unpaid.status === 402 && (unpaid.pr?.accepts || []).every((a) => a.scheme === "upto") && unpaid.json?.paymentRefused === false, "an unpaid urls call is offered upto only too");
    // A client that cannot sign upto (agent402-mcp before UPTO_MCP_MIN_VERSION) learns from the 402 itself what to do.
    const { UPTO_MCP_MIN_VERSION } = await import("../src/tools/room-types-multi.js");
    ok(new RegExp(`agent402-mcp package signs upto from version ${UPTO_MCP_MIN_VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(unpaid.json?.hint || "") && /Permit2/.test(unpaid.json?.hint || ""), `the unpaid 402 names the first agent402-mcp that signs upto and the Permit2 approval (${unpaid.json?.hint})`);
    ok((unpaid.json?.hint || "").includes("a wallet that has not approved Permit2 pays with a sponsored approval from agent402-mcp 0.23.3 on; versions before it can only pay from a wallet that approved Permit2.") && !/approves once per network/.test(unpaid.json?.hint || ""), `the unpaid 402 says a wallet with no Permit2 approval pays from agent402-mcp 0.23.3, and earlier versions only from an approved wallet (${unpaid.json?.hint})`);
    const mpp = await post(multi, { authorization: `Payment ${Buffer.from(JSON.stringify({ challenge: { method: "tempo", id: "x" }, payload: {} })).toString("base64url")}` });
    ok(mpp.status === 402 && mpp.json?.paymentRefused === true && !/^\s*Payment\s/i.test(mpp.www || ""), "an MPP credential on a urls call is dropped unread and no MPP challenge is offered");
    // The refusal record (src/payment-refusals.js) counts each refused paid
    // attempt under the route's reason, read before the headers were dropped:
    // the exact one on the x402 rail and the MPP one; the unpaid call is none.
    {
      const { waitUntil } = await import("./lib/wait-until.js");
      let rows = [];
      await waitUntil(async () => {
        const r = await fetch(`${srv.url}/__operator/refusals.json`, { headers: { "X-Operator-Token": OP_TOKEN } });
        rows = r.ok ? ((await r.json()).rows || []) : [];
        return rows.filter((x) => x.slug === "room-types-batch").length >= 2;
      }, { deadlineMs: 10_000, stepMs: 100 }).catch(() => {});
      const mine = rows.filter((x) => x.slug === "room-types-batch");
      const x402 = mine.find((x) => x.rail === "x402"), viaMpp = mine.find((x) => x.rail === "mpp");
      ok(x402?.reason === MULTI_PAGE_PAYMENT_ERROR && x402.count === 1 && x402.network === BASE && viaMpp?.reason === MULTI_PAGE_PAYMENT_ERROR && viaMpp.count === 1 && mine.reduce((t, x) => t + x.count, 0) === 2,
        `a payment the urls call does not take is recorded as a refusal under the route's reason, the unpaid call is not (${JSON.stringify(mine.map((x) => [x.rail, x.reason, x.network, x.count]))})`);
    }
    // Control: the same exact header on a one-page call reaches the paywall's verify.
    const v0 = calls.verify;
    const single = await post({ url: "https://rooms.coralcrest.example/a/" }, { "payment-signature": exactHdr }, "/api/skill/room-types");
    const singleSchemes = (single.pr?.accepts || []).map((a) => a.scheme);
    ok(calls.verify > v0 || (single.status === 402 && singleSchemes.includes("exact")), `control: the pack's route still takes exact (verify called ${calls.verify - v0}x, accepts ${singleSchemes.join(",")})`);
  } catch (e) { fail++; console.error("FAIL - served section crashed:", e?.stack || e); }
  finally { await srv?.stop().catch(() => {}); facilitator.close(); }
}

// ---- 9. the unsettled-run bound, and the composite guard ----
{
  const { isExpensiveCompositeSlug, isLongRunningSlug } = await import("../src/composite-spend-guard.js");
  const { settleFirstSlugs } = await import("../src/settle-first-tools.js");
  ok(isExpensiveCompositeSlug("room-types-batch") && isLongRunningSlug("room-types-batch") && !isExpensiveCompositeSlug("skill-room-types"), "the batch is an expensive composite (per-buyer block, drain refusal, EVM only); the pack is not");
  ok(!settleFirstSlugs([]).has("room-types-batch") && def.countsUnsettledRuns === true && def.refusesUnsettledWallet === true, "the batch is never settled first, counts its unsettled runs, and refuses a wallet holding them");
  // The breaker's own counts, with the server's reader: two batch runs that
  // did not settle name the wallet, and the batch refuses it until one settles.
  const { EventEmitter } = await import("node:events");
  const b = await import("../src/gateway-settle-breaker.js");
  const { unsettledWalletRefusal } = await import("../src/tools/room-types-multi.js");
  b.setGatewaySettleBreakerPaidSaleReaderForTest(() => true, { loaded: () => true });
  const WALLET = "0x00000000000000000000000000000000000000b7";
  let seq = 0;
  const breq = (path = "/api/room-types-batch") => {
    const h = b64({ x402Version: 2, accepted: { scheme: "upto", network: "eip155:8453" }, payload: { permit2Authorization: { from: WALLET, nonce: String(++seq) } } });
    const res = new EventEmitter(); res.statusCode = 200; res._h = {};
    res.getHeader = (n) => res._h[String(n).toLowerCase()]; res.setHeader = (n, v) => { res._h[String(n).toLowerCase()] = v; };
    return { header: (n) => (String(n).toLowerCase() === "payment-signature" ? h : undefined), headers: { "payment-signature": h }, ip: "203.0.113.9", res, method: "POST", path };
  };
  const failedRun = (r) => { r.res.statusCode = 402; r.res.setHeader("PAYMENT-RESPONSE", b64({ success: false, errorReason: "insufficient_funds", transaction: "" })); r.res.emit("finish"); };
  const counted = (req) => req.path === "/api/room-types-batch";
  const run = async (n, path) => { for (let i = 0; i < n; i++) { const r = breq(path); try { await b.gatewaySettleBreakerCheck(r, { global: false }); } catch { /* refused at its count */ } failedRun(r); } };
  const warn = console.warn, log = console.log;
  console.warn = () => {}; console.log = () => {};
  await b._gatewaySettleBreakerReset(); b.setSettleFirstRouteReader(counted);
  await run(1);
  const afterOne = unsettledWalletRefusal(await b.gatewaySettleFirstPlan(breq()));
  await run(1);
  const afterTwo = unsettledWalletRefusal(await b.gatewaySettleFirstPlan(breq()));
  const settledReq = breq(); try { await b.gatewaySettleBreakerCheck(settledReq, { global: false }); } catch { /* counted */ } settledReq.res.statusCode = 200; settledReq.res.emit("finish");
  const afterSettle = unsettledWalletRefusal(await b.gatewaySettleFirstPlan(breq()));
  await b._gatewaySettleBreakerReset(); b.setSettleFirstRouteReader(() => false);
  await run(2, "/api/other");
  const uncounted = unsettledWalletRefusal(await b.gatewaySettleFirstPlan(breq()));
  b.setSettleFirstRouteReader(null); await b._gatewaySettleBreakerReset();
  console.warn = warn; console.log = log;
  ok(afterOne === null && afterTwo?.statusCode === 429 && afterTwo.code === "unsettled_runs" && /refused before it ran/.test(afterTwo.message), `one unsettled batch run is served; two refuse the wallet's next run, 429 and uncharged (${afterTwo?.statusCode} ${afterTwo?.code})`);
  ok(afterSettle === null, `once one of its payments settles, the wallet is served again (${afterSettle?.code || "served"})`);
  ok(uncounted === null, "control: runs on a route the reader does not count name nobody");
  const { serverSource } = await import("./lib/server-source.js");
  const src = serverSource();
  ok(/if \(tool\.refusesUnsettledWallet === true\) await refuseUnsettledWallet\(req, tool\);/.test(src) && src.indexOf("await refuseUnsettledWallet(req, tool)") < src.indexOf("req.__a402HandlerStarted = Date.now();", src.indexOf("await refuseUnsettledWallet(req, tool)") - 4000) && src.indexOf("req.__a402HandlerStarted = Date.now();", src.indexOf("await refuseUnsettledWallet(req, tool)")) - src.indexOf("await refuseUnsettledWallet(req, tool)") < 1500 && /d\?\.countsUnsettledRuns === true/.test(src), "server.js counts the batch's unsettled runs and refuses before the handler starts");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
