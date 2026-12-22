// room-types-batch: the room-types pack over several room pages of one
// property in one call, on its own route so the one-page pack keeps its fixed
// list price and every eligibility that goes with one.
//
//   POST /api/room-types-batch { "urls": ["https://…/oceanfront/", …], "question": "…" }
//
// `urls` lists 1 to MULTI.MAX_PAGES room pages of ONE site (one registrable
// domain, siteOf in src/page-status.js; a list that mixes sites is the
// caller's 400, naming the field). Each page is read by the same pack steps a
// one-page call runs (runPack in skill-runner.js), one page at a time, always
// in polite mode (src/tools/polite-hosts.js: reads of one host a few seconds
// apart, robots.txt before every read), and once the site refuses a read
// (401, 403, 429, a bot check) no further page of it is requested: the rest
// are answered not_reached. The run stops starting pages when less than
// MULTI.PAGE_RESERVE_MS of its MULTI.TOTAL_MS budget is left. The pack's own
// route answers a body with `urls` with a 400 naming this route.
//
// RUNS AS A JOB: a slow route (src/evm-validity.js run budget), so a paid call
// sends Prefer: respond-async (src/async-jobs.js) and an x402 upto payment settles only on
// the job's final 200. It is an expensive composite (src/composite-spend-
// guard.js): EVM only, the per-buyer composite block, the drain refusal.
//
// PRICE: PER ROOM PAGE READ. The catalog's per-request quote (`quote`, read
// from the body before payment: src/payments.js acceptsForItem, server.js
// quotedPriceUsd) is the pages listed times the pack's price (PACK_PRICES,
// scripts/pack-prices.js), a CEILING; the charge is the pages read times that
// price, so the call never leaves anything owed back:
//   - x402 `upto`: settled for the pages read, capped by the quote (the run
//     names the amount with setActualCharge, src/actual-charge.js, the path
//     the metered routes settle actual usage on);
//   - prepaid credits: debited the same amount;
//   - any payment whose amount is final before the run (x402 `exact` on any
//     network, a Circle Gateway batched payment, any MPP credential: Tempo
//     push or pull, card) is never taken: server.js applies
//     multiPagePaymentRefusal before every payment gate and the async front,
//     drops the payment headers unread and answers the route's own 402 with
//     its `upto` accepts only and the error multi_page_needs_upto_or_credits.
//   - no page read: the run answers an error and nothing settles.
// It is never settled first (not on the settle-first list: an upto payment
// cannot settle before its run). Its unsettled runs count toward the wallet's
// settle breaker (countsUnsettledRuns), and a wallet holding
// SETTLE_FIRST_UNSETTLED_MAX of them is refused further runs, uncharged, until
// one settles (refusesUnsettledWallet, server.js).
//
// SHARED PHOTOS. A row whose photo answer came from an image file that another
// listed room page also uses names those pages in photoSharedWith (photoKeys,
// src/tools/room-rows.js: the same address, or the same file name less its
// size suffix), so a buyer can hold that answer for a person to check.
import { siteOf, BLOCKED_REASONS } from "../page-status.js";
import { photoKeys } from "./room-rows.js";
import { EVIDENCE_SCALE } from "../evidence-scale.js";
import { setActualCharge, chargesActualSpend } from "../actual-charge.js";
import { paymentHeaderOf, paymentSchemeOf } from "../payer.js";
import { carriesPaymentAttempt } from "../payment-attempt.js";
import { reportProgress } from "../job-progress.js";
import { notChargedHere } from "../not-charged.js";

/** The most room pages one call may list. */
export const ROOM_TYPES_MAX_PAGES = 25;
/** The 402 error a `urls` call answers when its payment does not pay only for pages read. */
export const MULTI_PAGE_PAYMENT_ERROR = "multi_page_needs_upto_or_credits";
// The first agent402-mcp release that signs x402 upto (mcp/x402-schemes.js):
// an older one answers "No network/scheme registered" on this route's 402.
export const UPTO_MCP_MIN_VERSION = "0.23.0";
// The first agent402-mcp release whose sponsored permit the upto payment
// contract accepts (each payment's own amount, mcp/x402-schemes.js): an older
// one pays these routes only from a wallet that approved Permit2 itself.
export const UPTO_SPONSORED_MCP_MIN_VERSION = "0.23.3";
/** What an upto payment asks of the wallet, said the same on every route that takes only upto. */
export const UPTO_PERMIT2_SENTENCE = `An upto payment moves USDC through the Permit2 contract. Where this 402 offers to sponsor the approval (eip2612GasSponsoring), a wallet that has not approved Permit2 pays with a sponsored approval from agent402-mcp ${UPTO_SPONSORED_MCP_MIN_VERSION} on; versions before it can only pay from a wallet that approved Permit2.`;
export const MULTI_PAGE_HINT = `A call that lists several room pages (urls) is paid with x402 upto or a prepaid credits key, for the pages it reads: sign one of the upto accepts in this 402 (PAYMENT-REQUIRED; its amount is a ceiling) or send a credits key. An exact payment, or any payment that is final before the run, is not taken here. The agent402-mcp package signs upto from version ${UPTO_MCP_MIN_VERSION}: an older one cannot pay this route, so update it. ${UPTO_PERMIT2_SENTENCE} The one-page pack (skill-room-types, "url") takes an exact payment, and there a blocked page answers an error that x402 does not settle.`;

// Mutable only through the test seam, so the offline suite can drive the
// budget paths in milliseconds; the run reads it at call time.
export const MULTI = {
  MAX_PAGES: ROOM_TYPES_MAX_PAGES,
  TOTAL_MS: 220_000,       // inside the route's 240 s run budget (src/evm-validity.js)
  PAGE_RESERVE_MS: 30_000, // a page is started only with this much of the budget left
};
let now = () => Date.now();
export const __test = { setNow(fn) { now = typeof fn === "function" ? fn : () => Date.now(); } };

/** The status words a listed page can end with: page-images' pageStatus
 *  (src/page-status.js), or robots_disallowed, not_reached (never requested)
 *  and error (read, and no answer could be built from it). */
export const MULTI_PAGE_STATUSES = Object.freeze(["ok", "blocked", "rate_limited", "server_error", "not_found", "http_error", "timeout", "dns", "unreachable", "robots_disallowed", "not_reached", "error"]);
const STOP_ON = new Set(["blocked", "rate_limited"]);

const bad = (message, statusCode = 400, fields = {}) => Object.assign(new Error(message), { statusCode, ...fields });
const usd6 = (n) => Math.round(n * 1e6) / 1e6;

/** The listed pages, or null when the body sends none (a one-page call). Throws
 *  the caller's 400, naming the field, on anything else. Pure. */
export function urlsInput(body) {
  const v = body?.urls;
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length < 1 || v.length > MULTI.MAX_PAGES) throw bad(`"urls" must be a list of 1 to ${MULTI.MAX_PAGES} room page URLs of one site`);
  if (body.url !== undefined && body.url !== null && body.url !== "") throw bad('Send "url" for one room page or "urls" for several, not both');
  const out = [];
  for (const raw of v) {
    if (typeof raw !== "string" || raw.length > 2048) throw bad('"urls" must hold URL strings (at most 2048 characters each)');
    let u;
    try { u = new URL(raw.trim()); } catch { throw bad(`"urls" holds "${raw.slice(0, 120)}", which is not a URL`); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw bad(`"urls" holds "${raw.slice(0, 120)}": only http and https pages are read`);
    if (out.includes(u.href)) throw bad(`"urls" lists ${u.href} twice: each page is quoted once, so list it once`);
    out.push(u.href);
  }
  const sites = [...new Set(out.map((h) => siteOf(new URL(h).hostname)))];
  if (sites.length > 1) throw bad(`"urls" mixes sites (${sites.slice(0, 4).join(", ")}): one call reads the room pages of one property's own site, so send one call per site`);
  return out;
}

/** Room pages a body quotes: its `urls` when they are a list the run takes,
 *  else 1 (a one-page call, or a body the run refuses, uncharged, with a 400). */
export function pagesQuoted(body) {
  try { const u = urlsInput(body); return u ? u.length : 1; } catch { return 1; }
}

/** True when the body lists room pages (`urls`), whatever their shape. */
export const listsPages = (body) => !!body && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "urls") && body.urls !== undefined && body.urls !== null;

/** How this request pays: "upto", "credits", "final" (a payment whose amount
 *  is fixed before the run), or null (no payment: free mode, tests). */
export function multiPaymentKindOf(req) {
  if (chargesActualSpend(req)) return "upto";
  if (req?.creditsSettled === true) return "credits";
  if (paymentHeaderOf(req) || req?.mppTempoCredential || carriesPaymentAttempt(req)) return "final";
  return null;
}

/**
 * Before any payment gate: null when the request is served as sent (no `urls`,
 * or an x402 header whose scheme is upto, or a credits key: the gates verify
 * either as always), else { refused } (refused: a payment was presented and
 * is dropped unread; false: none was, and the 402 still offers upto only).
 */
export function multiPagePaymentRefusal(req, body, { always = false } = {}) {
  if (!always && !listsPages(body)) return null;
  if (paymentHeaderOf(req)) return paymentSchemeOf(req) === "upto" ? null : { refused: true };
  if (/^Bearer a402_/.test(String(req?.headers?.authorization || ""))) return null;
  return { refused: carriesPaymentAttempt(req) };
}

/** A failed page's status from the pack's refusal: page-images' pageStatus,
 *  robots.txt, else error. */
function statusOfFailure(err) {
  const steps = Array.isArray(err?.failedSteps) ? err.failedSteps : [];
  const page = steps.find((s) => s.slug === "page-images") || steps[0] || null;
  if (page?.robotsDisallowed === true || err?.robotsDisallowed === true) return "robots_disallowed";
  const ps = page?.pageStatus || err?.pageStatus;
  return typeof ps === "string" && MULTI_PAGE_STATUSES.includes(ps) && ps !== "ok" ? ps : "error";
}
/** Why a blocked page was refused (src/page-status.js BLOCKED_REASONS), from the pack's refusal. */
function blockedReasonOfFailure(err) {
  const page = (Array.isArray(err?.failedSteps) ? err.failedSteps : []).find((s) => s.slug === "page-images");
  if (page?.robotsDisallowed === true || err?.robotsDisallowed === true) return "robots_txt";
  const r = page?.blockedReason || err?.blockedReason;
  return BLOCKED_REASONS.includes(r) ? r : null;
}
const failureText = (err) => String(err?.failedSteps?.find((s) => s.slug === "page-images")?.error || err?.message || "the page could not be read").slice(0, 300);

/** Photos each read page shows, by page URL (from its page-images step). */
function photosOfPage(out) {
  const step = Array.isArray(out?.steps) ? out.steps.find((s) => s.slug === "page-images" && s.ok) : null;
  const images = Array.isArray(step?.result?.images) ? step.result.images : [];
  return images.map((i) => i?.url).filter((u) => typeof u === "string");
}

/** photoSharedWith across the run: the other listed pages that use the same
 *  image file as a row's photo answer. Mutates the rows. */
export function markSharedAcrossPages(pages) {
  const keyed = pages.filter((p) => p.pageStatus === "ok").map((p) => ({ url: p.url, keys: (p.photos || []).map(photoKeys) }));
  const same = (a, b) => a.address === b.address || (a.file && a.file === b.file);
  let marked = 0;
  for (const p of pages) {
    for (const row of p.rows || []) {
      const image = row?.photoAnswer?.image;
      if (typeof image !== "string" || !image) continue;
      const k = photoKeys(image);
      const others = keyed.filter((o) => o.url !== p.url && o.keys.some((x) => same(x, k))).map((o) => o.url);
      if (!others.length) continue;
      const own = Array.isArray(row.photoSharedRooms) && row.photoSharedRooms.length ? [row.sourcePage] : [];
      row.photoShared = true;
      row.photoSharedWith = [...new Set([...own, ...others])];
      marked++;
    }
  }
  return marked;
}

/**
 * Run the listed pages. `runOne(args)` is one page's pack run (runPack's
 * envelope, or a throw carrying failedSteps); `perPageUsd` the pack's price.
 */
export async function runRoomTypesMulti(input, req, { runOne, perPageUsd }) {
  const urls = urlsInput(input);
  const kind = multiPaymentKindOf(req);
  // Refused before every payment gate in server.js (multiPagePaymentRefusal);
  // refused here too, before any read, for a caller that reaches the run
  // another way. A 4xx settles nothing.
  if (kind === "final") throw bad(MULTI_PAGE_HINT, 402, { code: MULTI_PAGE_PAYMENT_ERROR });
  if (kind && req?.asyncJobLoopback !== true) throw bad(`A call that lists several room pages (urls) runs as a job: send it with the header Prefer: respond-async, then collect the answer from the job link (GET /api/jobs/{id}); an x402 upto payment settles only when the result is ready.${notChargedHere()}`);
  const n = urls.length;
  const startedAt = now();
  const { urls: _u, url: _one, ...shared } = input;
  const args = { ...shared, polite: true };
  const pages = [];
  let stoppedBy = null;
  for (let i = 0; i < n; i++) {
    const url = urls[i];
    if (stoppedBy) { pages.push({ url, pageStatus: "not_reached", reason: stoppedBy }); continue; }
    if (now() - startedAt > MULTI.TOTAL_MS - MULTI.PAGE_RESERVE_MS) { stoppedBy = "time-budget"; pages.push({ url, pageStatus: "not_reached", reason: stoppedBy }); continue; }
    reportProgress({ stage: "room pages", done: i, total: n }, req);
    let out = null, err = null;
    try { out = await runOne({ ...args, url }); } catch (e) { err = e; }
    if (out) {
      const { pack: _p, args: _a, steps: _s, summary, credit: _c, ...fields } = out;
      pages.push({ url, pageStatus: "ok", ...fields, stepsSummary: summary, photos: photosOfPage(out) });
      continue;
    }
    const pageStatus = statusOfFailure(err);
    const blockedReason = pageStatus === "blocked" || pageStatus === "robots_disallowed" ? blockedReasonOfFailure(err) : null;
    // A bot check keeps the HTTP status the site answered it with.
    const upStatus = (Array.isArray(err?.failedSteps) ? err.failedSteps : []).find((s) => s.slug === "page-images")?.upstreamStatus ?? err?.upstreamStatus;
    pages.push({ url, pageStatus, ...(blockedReason ? { blockedReason } : {}), ...(blockedReason === "bot_check" && Number.isInteger(upStatus) ? { upstreamStatus: upStatus } : {}), error: failureText(err) });
    // Stop on a block: no further page of this site is requested.
    if (STOP_ON.has(pageStatus)) stoppedBy = `site-${pageStatus === "blocked" ? "blocked" : "rate-limited"}`;
  }
  const read = pages.filter((p) => p.pageStatus === "ok").length;
  const byStatus = {};
  for (const p of pages) byStatus[p.pageStatus] = (byStatus[p.pageStatus] || 0) + 1;
  if (!read) {
    const clientOnly = pages.every((p) => ["robots_disallowed", "not_found", "http_error", "dns"].includes(p.pageStatus));
    throw bad(`No listed room page could be read (${Object.entries(byStatus).map(([k, v]) => `${v} ${k}`).join(", ")}), so there is nothing to return.${notChargedHere()}`, clientOnly ? 422 : 502,
      { pageStatuses: pages.map((p) => ({ url: p.url, pageStatus: p.pageStatus, ...(p.blockedReason ? { blockedReason: p.blockedReason } : {}) })) });
  }
  const sharedMarked = markSharedAcrossPages(pages);
  for (const p of pages) delete p.photos;
  reportProgress({ stage: "finishing", done: n, total: n }, req);

  // The quote the gate held (stashed on the request) is the ceiling; the
  // charge is the pages read, never more than it.
  const quotedUsd = Number.isFinite(req?.__meteredQuoteUsd) && req.__meteredQuoteUsd > 0 ? req.__meteredQuoteUsd : usd6(n * perPageUsd);
  const readUsd = Math.min(quotedUsd, usd6(read * perPageUsd));
  const answer = {
    pages: pages.map(({ url, pageStatus, ...rest }) => ({ url, pageStatus, ...rest })),
    rows: pages.flatMap((p) => p.rows || []),
    pageStatuses: pages.map((p) => ({ url: p.url, pageStatus: p.pageStatus })),
    summary: { pagesListed: n, pagesRead: read, pagesSkipped: n - read, pagesCharged: kind ? read : 0, byStatus, photosSharedAcrossPages: sharedMarked, ...(stoppedBy ? { stoppedBy } : {}) },
    pricing: { perPageUsd, pagesQuoted: n, quotedUsd, pagesRead: read, chargedUsd: kind ? readUsd : 0, payment: kind || "none", rule: PRICING_RULE },
    // A list answer that stopped short says so in fields (src/partial-answer.js).
    partial: { returned: read, matched: n, complete: read === n, truncated: read < n },
    // Each row's evidence words, on the one scale the extraction packs share.
    evidenceScale: EVIDENCE_SCALE,
    polite: true,
    elapsedMs: now() - startedAt,
    untrustedContent: true,
  };
  // Fewer pages read than quoted: the run names the lower amount (upto: the
  // settlement override; credits: the debit).
  return read < n ? setActualCharge(answer, readUsd, req, { credits: true }) : answer;
}

const PRICING_RULE = "Priced per room page read. The 402 quotes the room pages listed in urls times the page price as a ceiling; an x402 upto payment settles the pages read times that price, and a prepaid credits key is debited the same. A page that was blocked, failed or not reached adds nothing, and nothing is owed back. With no page read the call answers an error, and an x402 upto payment does not settle.";

/** The refusal (429, uncharged) for a wallet the settle breaker's plan names
 *  for its runs that did not settle (per wallet or per authorization), or
 *  null. Read by server.js before the batch's handler starts. */
export function unsettledWalletRefusal(plan, slug = ROOM_TYPES_BATCH_SLUG) {
  const reason = plan?.due?.reason;
  if (reason !== "unsettled-runs" && reason !== "authorization") return null;
  return Object.assign(new Error(`This wallet has ${slug} runs that did not settle, so no further run starts until one of its payments settles; this call was refused before it ran.`), { statusCode: 429, retryAfter: 60, code: "unsettled_runs" });
}
export const ROOM_TYPES_BATCH_SLUG = "room-types-batch";
/** The route is listed only on a server that asks for x402 upto
 *  (X402_UPTO_NETWORKS): it takes no exact payment, so with no upto accept
 *  its 402 would offer nothing a buyer can sign (an empty accepts list, which
 *  the x402 schema refuses). Read when the catalog is built. */
export function roomTypesBatchListed(env = process.env) {
  return String(env.X402_UPTO_NETWORKS ?? "").trim() !== "";
}
export const ROOM_TYPES_BATCH_ROUTE = "POST /api/room-types-batch";
/** The sentence the one-page pack's description ends with. */
export const ROOM_TYPES_BATCH_POINTER = `For several room pages of one site in one call, use ${ROOM_TYPES_BATCH_ROUTE.replace("POST ", "")} (${ROOM_TYPES_BATCH_SLUG}).`;

/** The multi-page route's definition (registered beside the pack in
 *  skill-runner.js buildSkillTools): its own slug, so the pack keeps its fixed
 *  list price and every eligibility that goes with one. */
export function roomTypesBatchDef({ perPageUsd, packDef, runOne }) {
  const usd = (pages) => usd6(pages * perPageUsd);
  const label = (n) => `$${n.toFixed(3).replace(/(?<!0)0+$/, "").replace(/\.$/, "")}`;
  const { url: exampleUrl, question: exampleQuestion } = packDef.discovery.input || {};
  const example = { urls: [exampleUrl], ...(exampleQuestion ? { question: exampleQuestion } : {}) };
  const { url: _u, ...packProps } = packDef.discovery.inputSchema.properties || {};
  return {
    route: ROOM_TYPES_BATCH_ROUTE,
    name: "Room types, several pages (batch)",
    slug: ROOM_TYPES_BATCH_SLUG,
    category: "web",
    price: label(perPageUsd),
    modelBacked: true,
    // An expensive composite (src/composite-spend-guard.js): long-running,
    // EVM only; said here too, so the definition is whole before the catalog reads it.
    longRunning: true,
    upstreamHosts: ["openrouter.ai"],
    quote: (body) => usd(pagesQuoted(body)),
    quoteBasis: (body) => ({ pages: pagesQuoted(body) }),
    quoteMinUsd: usd(1),
    quoteMaxUsd: usd(MULTI.MAX_PAGES),
    quoteFormula: `${label(perPageUsd)} per room page read, 1 to ${MULTI.MAX_PAGES} pages listed`,
    fromInput: example,
    // Upto accepts are offered on this long-running route (src/payments.js
    // lists them first for a route that settles what its run spent).
    chargesActualSpend: true,
    // No card offer: a card payment is final before the run.
    cardOffer: false,
    // Read by server.js before every payment gate and the async front.
    paymentRefusal: (req, body) => multiPagePaymentRefusal(req, body, { always: true }),
    uptoOnly: true, // published as x402Schemes on /api/pricing
    paymentRefusalError: MULTI_PAGE_PAYMENT_ERROR,
    paymentRefusalHint: MULTI_PAGE_HINT,
    // Its unsettled runs count toward the wallet's settle breaker, and a wallet
    // holding SETTLE_FIRST_UNSETTLED_MAX of them is refused further runs,
    // uncharged, until one settles (server.js): settle first, which would ask
    // for an exact payment, never applies to it.
    countsUnsettledRuns: true,
    refusesUnsettledWallet: true,
    description: `The multi-page form of the room types skill pack (skill-room-types): one row per room or unit type for each of up to ${MULTI.MAX_PAGES} room pages of one property's site (one registrable domain), with each page's pageStatus and a summary; photoSharedWith names the other listed pages that use a row's photo (the photo question is model-backed). Priced per room page read (${label(perPageUsd)} a page; the 402 quotes the pages listed as a ceiling), paid with x402 upto or prepaid credits only, so a blocked, failed or unreached page adds nothing; an exact payment is not taken here (the one-page pack takes one). Runs as a job: send Prefer: respond-async. Pages are read one at a time in polite mode, robots.txt honored, and no further page is requested once the site refuses one; with no page read the call answers an error and an x402 upto payment does not settle.`,
    tags: ["hotel", "rooms", "rental", "amenities", "units", "batch", "pages"],
    discovery: {
      bodyType: "json",
      input: example,
      inputSchema: {
        properties: {
          urls: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MULTI.MAX_PAGES, description: `Room pages of one site (1 to ${MULTI.MAX_PAGES}, one registrable domain); the 402 quotes each page listed, and only pages read are charged` },
          ...packProps,
        },
        required: ["urls"],
      },
      output: {
        example: {
          pages: [{ url: exampleUrl, pageStatus: "ok", rows: packDef.discovery.output?.example?.rows || [] }],
          rows: packDef.discovery.output?.example?.rows || [],
          pageStatuses: [{ url: exampleUrl, pageStatus: "ok" }],
          summary: { pagesListed: 1, pagesRead: 1, pagesSkipped: 0, pagesCharged: 1, byStatus: { ok: 1 }, photosSharedAcrossPages: 0 },
          pricing: { perPageUsd, pagesQuoted: 1, quotedUsd: usd(1), pagesRead: 1, chargedUsd: usd(1), payment: "upto", rule: PRICING_RULE },
          partial: { returned: 1, matched: 1, complete: true, truncated: false },
          evidenceScale: EVIDENCE_SCALE,
          polite: true,
          untrustedContent: true,
        },
      },
    },
    handler: async (input, req) => {
      if (!listsPages(input)) throw bad(`Send "urls": a list of room pages of one site (one page alone: skill-room-types takes "url").${notChargedHere()}`);
      return runRoomTypesMulti(input, req, { runOne: (args) => runOne(args, req), perPageUsd });
    },
  };
}
