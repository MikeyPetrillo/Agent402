// Route selection, spend caps and the burner low-water figure for the Bazaar
// keep-alive passes. Pure functions over /api/pricing rows. The one import is
// the server's own lasting-effect list (src/lasting-effect-slugs.js, itself
// import-free), so the heartbeat can run the CLI (scripts/keepalive-plan.js)
// without an install.
//
// Three passes read this:
//   - the scheduled pass above the weekly keep-alive's per-route ceiling
//     (.github/workflows/bazaar-keepalive-tail.yml), every route priced above
//     KEEPALIVE_CEILING_USD that is not an exempt kind;
//   - the deploy job's one buy of each route whose fixed price changed
//     (scripts/keepalive-plan.js changed, from deploy.yml), same exempt kinds;
//   - the presence check's buys of a route that left the listing
//     (scripts/bazaar-presence.js), under the presence caps below;
//   - the heartbeat's burner low-water mark, one above-ceiling pass, one
//     day of MCP listings passes (MCP_PASSES_PER_DAY) and one presence
//     check's most plus a margin (burnerLowWaterUsd).
//
// Money is counted in integer micro-USD: a sum of float dollars drifts.
import { hasLastingEffect } from "../../src/lasting-effect-slugs.js";

/** The weekly keep-alive's per-route ceiling (bazaar-keepalive.yml's
 *  max_price_usd default). The scheduled tail pass buys what is above it. */
export const KEEPALIVE_CEILING_USD = 0.10;

/** "$0.010", "0.5", 0.5 -> 500000 (micro-USD); unreadable -> 0. */
export function usdMicros(price) {
  const n = typeof price === "number" ? price : Number(String(price ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0;
}

export const microsToUsd = (m) => Math.round(m) / 1e6;

/** The body a quoted route's keep-alive buy sends: the row's `fromInput` (the
 *  server publishes one only when its 402 quotes it at or under the list
 *  price), else null. The buy still holds each signature to the list price. */
export function fromInputOf(row) {
  const v = row?.fromInput;
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

/** What one keep-alive buy of a row may pay, in micro-USD: the list price,
 *  or, for a quoted route whose fromInput the server publishes with its own
 *  quote above the list price (`fromInputQuoteUsd`: a list price that is a
 *  floor no request reaches, as tts's empty text), that quote. A quote above
 *  the row's own ceiling (quoteRange.maxUsd) is not read: the list price
 *  stands. Every pass sizes, filters and caps each signature by it. */
export function buyMicros(row) {
  const list = usdMicros(row?.price);
  if (!fromInputOf(row)) return list;
  const q = usdMicros(row?.fromInputQuoteUsd);
  const ceiling = usdMicros(row?.quoteRange?.maxUsd);
  return q > list && ceiling > 0 && q <= ceiling ? q : list;
}
export const buyPriceUsd = (row) => microsToUsd(buyMicros(row));

/** True when a /api/pricing row says the route is paid from a prepaid credits
 *  key only (paymentMethods ["credits"], e.g. form-inbox): its 402 carries
 *  credits instructions and no x402 or MPP challenge, so no wallet can buy it
 *  and nothing about a wallet payment can be read from it. The one rule for
 *  every script that picks routes from the catalog. */
export const isCreditsOnlyRow = (row) => Array.isArray(row?.paymentMethods) && row.paymentMethods.length > 0 && row.paymentMethods.every((m) => m === "credits");

/** Why a route is never bought by these passes, or null. A quoted route's list
 *  price is a floor (its 402 asks what the input costs), so one is bought only
 *  with its fromInput, a body quoted inside the list price; a model-priced route's
 *  price follows the model a caller names; a route whose effect outlives the
 *  answer (the server's list, src/lasting-effect-slugs.js: it spends our own
 *  wallet, buys from an outside seller, or writes something lasting, such as
 *  the route-execute tiers, seller-payability, the flight tools, attest and
 *  the memory writers) is never bought by a scheduled pass, unless it has a
 *  cleanup rule (CLEANUP_BUYS below), which the buy holds it to.
 *  A row that carries the server's flags is read by them too. A credits-only
 *  route has no wallet payment to make. */
export function exemptKind(row) {
  if (!row || typeof row !== "object") return "unreadable";
  if (row.quoted === true && !fromInputOf(row)) return "quoted";
  if (row.pricedByModel === true) return "model-priced";
  if (typeof row.slug === "string" && /^route-execute(-|$)/.test(row.slug)) return "route-execute";
  if (hasLastingEffect(row.slug) || row.lastingEffect === true || row.spendsOwnWallet === true || row.paysThirdPartySeller === true) return "lasting-effect";
  if (isCreditsOnlyRow(row)) return "credits-only";
  return null;
}

/** The lasting-effect routes a presence buy may still make, because one paid
 *  call (or one cleanup sequence, CLEANUP_SEQUENCES above) opens and ends its
 *  effect: slug -> { requestClean(body), answerClean(json), body?, sequence? }.
 *  The buy (scripts/refresh-bazaar.js MODE=missing) sends a body only when
 *  requestClean passes it, before anything is signed, and holds the 200's
 *  body to answerClean; a rule with a `body` sends that body, never the
 *  published example (the route-execute tiers above the base one, below); a `sequence`
 *  route is bought only through its sequence. Every other lasting-effect
 *  route stays exempt.
 *    browser-session: the published example is a goto with "close": true and
 *    no sessionId, so the one paid step opens a session and ends it; the
 *    answer says session.closed.
 *    decide-execute: the route can buy from outside sellers with our wallet,
 *    but its fromInput is a free plan sketch whose every step is one of our
 *    own pure-CPU tools (DECIDE_EXECUTE_CLEANUP_SLUGS). The body is refused
 *    unless it holds only "steps" (each on that list, by slug) and "params"
 *    keyed by step number, step 1's among them: no decisionId, creditToken, replan, budget, run
 *    key or seller id. The answer must say status complete, with every step
 *    ok, first-party and on the list, and nothing paid to an outside seller.
 *    price-webhook, coin-alert, policy-alert: the body's "url" is an https
 *    documentation host (example.com), for which the server stores and sends
 *    nothing; the answer must say registered false and delivers false.
 *    testnet-fund: the body funds the published example address (this
 *    server's own receiving address) on Base Sepolia; the answer must say
 *    funded there. */
// testnet-fund drips testnet money from a faucet. Its published example funds
// this server's own receiving address on Base Sepolia, so a presence buy of
// that body moves no real value and sends nothing to anyone else; any other
// address, network or token is not bought. The answer must say funded on
// Base Sepolia.
export const TESTNET_FUND_EXAMPLE_ADDRESS = "0xaBF4FAbd7c416fB67202E5f9002389Fc75e2a9D0";
function testnetFundRequestClean(body) {
  if (!isPlainObject(body)) return false;
  if (!Object.keys(body).every((k) => k === "address" || k === "network" || k === "token")) return false;
  if (typeof body.address !== "string" || body.address.toLowerCase() !== TESTNET_FUND_EXAMPLE_ADDRESS.toLowerCase()) return false;
  if (body.network !== undefined && body.network !== "base-sepolia") return false;
  return body.token === undefined || body.token === "usdc" || body.token === "eth";
}
const testnetFundAnswerClean = (json) => isPlainObject(json) && json.funded === true && json.network === "base-sepolia";
export const DECIDE_EXECUTE_CLEANUP_SLUGS = Object.freeze(["markdown-to-html", "html-strip"]);
const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const onDecideList = (slug) => typeof slug === "string" && DECIDE_EXECUTE_CLEANUP_SLUGS.includes(slug);
function decideExecuteRequestClean(body) {
  if (!isPlainObject(body)) return false;
  if (!Object.keys(body).every((k) => k === "steps" || k === "params")) return false;
  const { steps, params } = body;
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 5 || !steps.every(onDecideList)) return false;
  // Step 1's params are required: without them the run skips it and is not complete.
  if (!isPlainObject(params) || !isPlainObject(params["1"])) return false;
  return Object.entries(params).every(([k, v]) => /^[1-5]$/.test(k) && Number(k) <= steps.length && isPlainObject(v));
}
function decideExecuteAnswerClean(json) {
  if (!isPlainObject(json) || json.status !== "complete" || !Array.isArray(json.steps) || json.steps.length < 2) return false;
  if (!json.steps.every((s) => s?.status === "ok" && s.tool?.firstParty === true && onDecideList(s.tool?.slug))) return false;
  const c = json.charges;
  return isPlainObject(c) && c.passThroughUsd === 0 && c.resaleMarginUsd === 0 && (c.uncertainUsd === undefined || c.uncertainUsd === 0);
}
// The alert registrations (price-webhook, coin-alert, policy-alert) keep a
// subscription and deliver to it later, except at a documentation host: the
// server answers that registration in full and stores and sends nothing
// (src/price-webhooks.js, isDocumentationHost and parseTarget, which this
// mirrors without importing it; scripts/test-keepalive-plan.js holds the two
// equal). Each one's published example names https://example.com/.
const DOC_HOST_RE = /^(?:example\.(?:com|org|net)|(?:[a-z0-9-]+\.)*example)$/i;
/** The host of an https URL the server would read as a documentation host, or null. */
export function documentationHostOf(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text.length > 2048) return null;
  let u;
  try { u = new URL(text); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  return DOC_HOST_RE.test(host) ? host : null;
}
/** A registration the server stores nothing for: its body names a
 *  documentation host as "url". */
const docHostRequestClean = (body) => isPlainObject(body) && documentationHostOf(body.url) !== null;
/** The answer says nothing was stored or will be sent, for a documentation host. */
const docHostAnswerClean = (json) => isPlainObject(json) && json.registered === false && json.delivers === false && documentationHostOf(json.url) !== null;
const DOC_HOST_REGISTRATION = Object.freeze({ requestClean: docHostRequestClean, answerClean: docHostAnswerClean });
/** The lasting-effect routes bought through the documentation-host rule. */
export const DOC_HOST_CLEANUP_SLUGS = Object.freeze(["price-webhook", "coin-alert", "policy-alert"]);
// ---- Cleanup sequences: lasting-effect routes bought in a run that ends clean.
// The memory writers and feedback cannot be bought alone without leaving
// something behind, so each is bought inside a fixed sequence of paid calls
// whose last calls undo the first (scripts/refresh-bazaar.js runCleanupSequence
// pays them; the order and the rules are here, pure over the `call` it is
// handed). Every step's request is held to its own rule before anything is
// signed, and its 200 to its answer rule; a sequence route is never sent alone.
//   memory (memory-incr, -cas, -remember, -forget, -grant, -revoke): every
//     write goes to the paying wallet's own namespace (no "owner", no
//     requestId: identity is the signed EIP-3009 payer, and the answer must
//     name it as owner) under one fixed keep-alive key, one fixed text and one
//     fixed throwaway grantee. incr counts the key up, cas deletes it at the
//     value incr answered; remember stores the text, forget deletes it by the
//     id remember answered; grant gives the throwaway read access for five
//     minutes, revoke removes it. Then the namespace is read: no key under the
//     keep-alive prefix, no grant at all, no document holding the keep-alive
//     text. A leftover of an earlier failed run (a write that landed while its
//     answer was lost) is removed then, by the same rules, and the run fails on
//     any step that failed. When the namespace holds nothing else, the server's
//     audit sweep removes its whole log (src/tools/memory.js auditSweepSql).
//   feedback: rates a call this same run paid for (a memory-read list of the
//     payer's own namespace, the subject), verdict "good", no reason. The
//     verdict is kept for the operator but no tally counts a verdict written by
//     one of our own wallets (src/sales-ledger.js feedbackByTool), so nothing
//     public moves.
export const KEEPALIVE_MEMORY_PREFIX = "agent402-keepalive/";
export const KEEPALIVE_MEMORY_KEY = `${KEEPALIVE_MEMORY_PREFIX}probe`;
export const KEEPALIVE_MEMORY_TEXT = "Agent402 keep-alive probe, written and forgotten in the same run.";
/** The throwaway grantee: the well-known burn address, which no key controls. */
export const KEEPALIVE_GRANTEE = "0x000000000000000000000000000000000000dead";
export const KEEPALIVE_GRANT_TTL_SECONDS = 300;
/** The most leftover documents one run removes (each a paid forget). */
export const KEEPALIVE_DOC_HEAL_MAX = 2;
export const MEMORY_CLEANUP_SLUGS = Object.freeze(["memory-incr", "memory-cas", "memory-remember", "memory-forget", "memory-grant", "memory-revoke"]);

const keysExactly = (o, keys) => isPlainObject(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const noQuery = (req) => req.query === undefined || keysExactly(req.query, []);
const noBody = (req) => req.body === undefined;
/** The answer names the paying wallet as the namespace it acted on. */
const ownAnswer = (a, ctx) => isPlainObject(a) && typeof a.owner === "string" && typeof ctx?.payer === "string" && /^0x[0-9a-f]{40}$/.test(ctx.payer) && a.owner.toLowerCase() === ctx.payer;
const counterValue = (v) => Number.isSafeInteger(v) && v >= 1;

/** Each step a cleanup sequence may pay for: the slug it buys, the request it
 *  sends (from what the run learned so far; null skips it), the request rule
 *  checked before signing, the answer rule, and what the answer teaches the
 *  run. `ctx`: { payer (lowercase 0x), count, docIds (Set), leftKeys,
 *  grantsLeft, foundDocs, healCount, subjectTx, subjectSlug }. */
export const CLEANUP_STEPS = Object.freeze({
  "memory-incr": Object.freeze({
    slug: "memory-incr",
    request: () => ({ body: { key: KEEPALIVE_MEMORY_KEY, by: 1 } }),
    requestClean: (req) => noQuery(req) && keysExactly(req.body, ["key", "by"]) && req.body.key === KEEPALIVE_MEMORY_KEY && req.body.by === 1,
    answerClean: (a, ctx) => ownAnswer(a, ctx) && a.key === KEEPALIVE_MEMORY_KEY && counterValue(a.value),
    learn: (a, ctx) => { ctx.count = a.value; },
  }),
  // Deletes the key at the value the run read (no "value": a release).
  "memory-cas": Object.freeze({
    slug: "memory-cas",
    request: (ctx) => (counterValue(ctx.count) ? { body: { key: KEEPALIVE_MEMORY_KEY, expected: ctx.count } } : null),
    requestClean: (req) => noQuery(req) && keysExactly(req.body, ["key", "expected"]) && req.body.key === KEEPALIVE_MEMORY_KEY && counterValue(req.body.expected),
    answerClean: (a, ctx) => ownAnswer(a, ctx) && a.key === KEEPALIVE_MEMORY_KEY && a.swapped === true && a.value === null,
    learn: (_a, ctx) => { ctx.count = null; },
  }),
  "memory-remember": Object.freeze({
    slug: "memory-remember",
    request: () => ({ body: { text: KEEPALIVE_MEMORY_TEXT, meta: { keepalive: true } } }),
    requestClean: (req) => noQuery(req) && keysExactly(req.body, ["text", "meta"]) && req.body.text === KEEPALIVE_MEMORY_TEXT && keysExactly(req.body.meta, ["keepalive"]) && req.body.meta.keepalive === true,
    answerClean: (a, ctx) => ownAnswer(a, ctx) && a.stored === true && typeof a.id === "string" && a.id.length > 0 && a.id.length <= 128,
    learn: (a, ctx) => { ctx.docIds.add(a.id); },
  }),
  // Forgets only a document this run stored or found holding the keep-alive text.
  "memory-forget": Object.freeze({
    slug: "memory-forget",
    request: (ctx, id) => (typeof id === "string" && ctx.docIds.has(id) ? { body: { id } } : null),
    requestClean: (req, ctx) => noQuery(req) && keysExactly(req.body, ["id"]) && typeof req.body.id === "string" && ctx.docIds.has(req.body.id),
    answerClean: (a, ctx, req) => ownAnswer(a, ctx) && a.id === req.body.id && a.deleted === true,
    learn: (a, ctx) => { ctx.docIds.delete(a.id); },
  }),
  "memory-grant": Object.freeze({
    slug: "memory-grant",
    request: () => ({ body: { grantee: KEEPALIVE_GRANTEE, mode: "read", ttlSeconds: KEEPALIVE_GRANT_TTL_SECONDS } }),
    requestClean: (req) => noQuery(req) && keysExactly(req.body, ["grantee", "mode", "ttlSeconds"]) && req.body.grantee === KEEPALIVE_GRANTEE && req.body.mode === "read" && req.body.ttlSeconds === KEEPALIVE_GRANT_TTL_SECONDS,
    answerClean: (a, ctx) => ownAnswer(a, ctx) && a.grantee === KEEPALIVE_GRANTEE && a.mode === "read" && Number.isFinite(a.expiresAt),
  }),
  "memory-revoke": Object.freeze({
    slug: "memory-revoke",
    request: () => ({ body: { grantee: KEEPALIVE_GRANTEE } }),
    requestClean: (req) => noQuery(req) && keysExactly(req.body, ["grantee"]) && req.body.grantee === KEEPALIVE_GRANTEE,
    answerClean: (a, ctx) => ownAnswer(a, ctx) && a.grantee === KEEPALIVE_GRANTEE && a.revoked === true,
  }),
  // The final reads. The list read is also the feedback sequence's subject.
  "memory-read-list": Object.freeze({
    slug: "memory-read",
    request: () => ({ query: {} }),
    requestClean: (req) => noBody(req) && keysExactly(req.query, []),
    answerClean: (a, ctx) => ownAnswer(a, ctx) && Array.isArray(a.keys) && a.keys.every((k) => isPlainObject(k) && typeof k.k === "string"),
    learn: (a, ctx) => { ctx.leftKeys = a.keys.map((k) => k.k).filter((k) => k.startsWith(KEEPALIVE_MEMORY_PREFIX)); },
  }),
  "memory-read-key": Object.freeze({
    slug: "memory-read",
    request: () => ({ query: { key: KEEPALIVE_MEMORY_KEY } }),
    requestClean: (req) => noBody(req) && keysExactly(req.query, ["key"]) && req.query.key === KEEPALIVE_MEMORY_KEY,
    answerClean: (a, ctx) => ownAnswer(a, ctx) && a.key === KEEPALIVE_MEMORY_KEY && counterValue(a.value),
    learn: (a, ctx) => { ctx.count = a.value; },
  }),
  "memory-grants": Object.freeze({
    slug: "memory-grants",
    request: () => ({ query: {} }),
    requestClean: (req) => noBody(req) && keysExactly(req.query, []),
    answerClean: (a, ctx) => ownAnswer(a, ctx) && Array.isArray(a.grants) && a.grants.every((g) => isPlainObject(g) && typeof g.grantee === "string"),
    learn: (a, ctx) => { ctx.grantsLeft = a.grants.map((g) => g.grantee.toLowerCase()); },
  }),
  "memory-recall": Object.freeze({
    slug: "memory-recall",
    request: () => ({ body: { query: KEEPALIVE_MEMORY_TEXT, k: 10 } }),
    requestClean: (req) => noQuery(req) && keysExactly(req.body, ["query", "k"]) && req.body.query === KEEPALIVE_MEMORY_TEXT && req.body.k === 10,
    answerClean: (a, ctx) => ownAnswer(a, ctx) && Array.isArray(a.results) && a.results.every((r) => isPlainObject(r) && typeof r.id === "string"),
    learn: (a, ctx) => {
      ctx.foundDocs = a.results.filter((r) => r.text === KEEPALIVE_MEMORY_TEXT).map((r) => r.id);
      for (const id of ctx.foundDocs) ctx.docIds.add(id);
    },
  }),
  // Rates the subject call this run paid for: "good", no reason.
  feedback: Object.freeze({
    slug: "feedback",
    request: (ctx) => (typeof ctx.subjectTx === "string" && ctx.subjectTx ? { body: { tx: ctx.subjectTx, verdict: "good" } } : null),
    requestClean: (req, ctx) => noQuery(req) && keysExactly(req.body, ["tx", "verdict"]) && req.body.verdict === "good" && typeof ctx.subjectTx === "string" && req.body.tx === ctx.subjectTx,
    answerClean: (a, ctx) => isPlainObject(a) && a.recorded === true && a.verdict === "good" && a.settlementTx === ctx.subjectTx && a.item === ctx.subjectSlug,
  }),
});

/** A new run context for the paying wallet (lowercase 0x address). */
export const cleanupContext = (payer) => ({ payer: typeof payer === "string" ? payer.toLowerCase() : null, count: null, docIds: new Set(), leftKeys: null, grantsLeft: null, foundDocs: null, subjectTx: null, subjectSlug: null });

/** The memory sequence. `call(stepName, ctx, arg)` pays one step and resolves
 *  { ok, answer, why, tx }: ok only for a 200 whose request and answer passed
 *  the step's rules. Returns the problems (empty = the run ended clean). */
async function memorySequence(call, ctx) {
  const problems = [];
  const step = async (name, arg) => { const r = await call(name, ctx, arg); if (!r.ok) problems.push(`${name}: ${r.why}`); return r; };
  // Each closer runs right after its opener; revoke runs whatever grant answered.
  await step("memory-incr");
  if (counterValue(ctx.count)) await step("memory-cas");
  const rem = await step("memory-remember");
  if (rem.ok) await step("memory-forget", rem.answer.id);
  await step("memory-grant");
  await step("memory-revoke");
  // The final reads, and the removal of anything a lost answer left behind.
  const list = await step("memory-read-list");
  if (list.ok && ctx.leftKeys.length) {
    if (ctx.leftKeys.some((k) => k !== KEEPALIVE_MEMORY_KEY)) problems.push(`memory-read-list: a key under ${KEEPALIVE_MEMORY_PREFIX} this run does not write is present`);
    if (ctx.leftKeys.includes(KEEPALIVE_MEMORY_KEY)) {
      const r = await step("memory-read-key");
      if (r.ok) await step("memory-cas");
    }
  }
  const grants = await step("memory-grants");
  if (grants.ok && ctx.grantsLeft.length) {
    if (ctx.grantsLeft.includes(KEEPALIVE_GRANTEE)) await step("memory-revoke");
    if (ctx.grantsLeft.some((g) => g !== KEEPALIVE_GRANTEE)) problems.push("memory-grants: a grant this run does not make is present");
  }
  const recall = await step("memory-recall");
  if (recall.ok && ctx.foundDocs.length) {
    if (ctx.foundDocs.length > KEEPALIVE_DOC_HEAL_MAX) problems.push(`memory-recall: more keep-alive documents left than one run removes (${KEEPALIVE_DOC_HEAL_MAX})`);
    for (const id of ctx.foundDocs.slice(0, KEEPALIVE_DOC_HEAL_MAX)) await step("memory-forget", id);
  }
  return problems;
}

/** The feedback sequence: one subject call of this run, then its verdict. */
async function feedbackSequence(call, ctx) {
  const problems = [];
  const subject = await call("memory-read-list", ctx);
  if (!subject.ok) return [`memory-read-list (the subject): ${subject.why}`];
  if (typeof subject.tx !== "string" || !subject.tx) return ["memory-read-list (the subject): no settlement transaction on its receipt"];
  ctx.subjectTx = subject.tx;
  ctx.subjectSlug = CLEANUP_STEPS["memory-read-list"].slug;
  const fb = await call("feedback", ctx);
  if (!fb.ok) problems.push(`feedback: ${fb.why}`);
  return problems;
}

/** The sequences, by name: the routes each one refreshes, the steps it may pay
 *  for at most (its planned spend, leftover removal included), and its run. */
export const CLEANUP_SEQUENCES = Object.freeze({
  memory: Object.freeze({
    slugs: MEMORY_CLEANUP_SLUGS,
    plannedSteps: Object.freeze(["memory-incr", "memory-cas", "memory-remember", "memory-forget", "memory-grant", "memory-revoke",
      "memory-read-list", "memory-read-key", "memory-cas", "memory-grants", "memory-revoke", "memory-recall",
      ...Array(KEEPALIVE_DOC_HEAL_MAX).fill("memory-forget")]),
    run: memorySequence,
  }),
  feedback: Object.freeze({
    slugs: Object.freeze(["feedback"]),
    plannedSteps: Object.freeze(["memory-read-list", "feedback"]),
    run: feedbackSequence,
  }),
});
/** The sequence a slug is bought through, or null. */
export const cleanupSequenceOf = (slug) => {
  for (const [name, s] of Object.entries(CLEANUP_SEQUENCES)) if (s.slugs.includes(slug)) return { name, ...s };
  return null;
};
/** The most a sequence may sign, in micro-USD, from slug -> micro-USD; null
 *  when a step's route has no readable price (the run is then not bought). */
export function sequenceMicros(seq, microsOfSlug) {
  let total = 0;
  for (const name of seq.plannedSteps) {
    const m = microsOfSlug(CLEANUP_STEPS[name].slug);
    if (!(m > 0)) return null;
    total += m;
  }
  return total;
}
/** What one buy of a catalog row may sign, in micro-USD: its sequence's
 *  planned spend for a sequence route (read from the same catalog), else its
 *  buy price (buyMicros). */
export function planMicros(row, pricing) {
  const seq = cleanupSequenceOf(row?.slug);
  if (!seq) return buyMicros(row);
  const rows = Array.isArray(pricing) ? pricing : pricing?.endpoints || pricing?.tools || [];
  const by = new Map(rows.filter((r) => r && typeof r === "object").map((r) => [r.slug, buyMicros(r)]));
  return sequenceMicros(seq, (s) => by.get(s)) ?? 0;
}

// The route-execute tiers plus, mid, max and pro, bought with a slug on our own catalog:
// the router runs that tool in process (seller "internal"), so no outside
// seller is paid and our spending wallet signs nothing. The body is refused
// unless it names only "slug" (a pure-CPU tool on DECIDE_EXECUTE_CLEANUP_SLUGS)
// and "params": no task, include, target or maxUsd, the fields that reach the
// external leg. The answer must say the internal seller ran that tool, with no
// external flag, settlement, purchase receipt or seller URL. Every tier the
// Bazaar lists is here but the base one, which the daily paid canary buys.
// Max and pro are priced above the ceiling, so the presence check buys them
// in its buy above the ceiling (aboveCeilingRoutes withCleanup), whose
// default cap (PRESENCE_ABOVE_CEILING_MAX_SPEND_USD) admits the dearest one.
export const ROUTE_EXECUTE_CLEANUP_TIERS = Object.freeze(["route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro"]);
export const ROUTE_EXECUTE_KEEPALIVE_BODY = Object.freeze({ slug: "markdown-to-html", params: Object.freeze({ markdown: "# Agent402 keep-alive" }) });
function routeExecuteRequestClean(body) {
  return keysExactly(body, ["slug", "params"]) && onDecideList(body.slug) && isPlainObject(body.params);
}
function routeExecuteAnswerClean(json) {
  const r = json?.receipt;
  if (!isPlainObject(json) || !isPlainObject(r) || !isPlainObject(json.result)) return false;
  return r.seller === "internal" && onDecideList(r.slug) && r.external === undefined && r.settleTx === undefined && r.purchaseReceipt === undefined && json.purchaseReceipt === undefined;
}
const ROUTE_EXECUTE_CLEANUP = Object.freeze({ body: ROUTE_EXECUTE_KEEPALIVE_BODY, requestClean: routeExecuteRequestClean, answerClean: routeExecuteAnswerClean });
// A sequence route's own rule: it is never sent alone (runCleanupSequence
// pays its steps, each held to CLEANUP_STEPS).
const SEQUENCE_ONLY = (name) => Object.freeze({ sequence: name, requestClean: () => false, answerClean: () => false });

export const CLEANUP_BUYS = Object.freeze({
  ...Object.fromEntries(MEMORY_CLEANUP_SLUGS.map((s) => [s, SEQUENCE_ONLY("memory")])),
  feedback: SEQUENCE_ONLY("feedback"),
  ...Object.fromEntries(ROUTE_EXECUTE_CLEANUP_TIERS.map((s) => [s, ROUTE_EXECUTE_CLEANUP])),
  "browser-session": Object.freeze({
    requestClean: (body) => Boolean(body) && typeof body === "object" && !Array.isArray(body) && body.action === "goto" && body.close === true && (body.sessionId === undefined || body.sessionId === null || body.sessionId === ""),
    answerClean: (json) => json?.session?.closed === true,
  }),
  "decide-execute": Object.freeze({
    requestClean: decideExecuteRequestClean,
    answerClean: decideExecuteAnswerClean,
  }),
  "price-webhook": DOC_HOST_REGISTRATION,
  "coin-alert": DOC_HOST_REGISTRATION,
  "policy-alert": DOC_HOST_REGISTRATION,
  "testnet-fund": Object.freeze({ requestClean: testnetFundRequestClean, answerClean: testnetFundAnswerClean }),
});
/** The cleanup rule for a slug, or null when it has none. */
export const cleanupBuyOf = (slug) => (typeof slug === "string" && Object.hasOwn(CLEANUP_BUYS, slug) ? CLEANUP_BUYS[slug] : null);

// A slug outside this shape is not bought: the plan's slug list goes into a
// workflow output and an env value, so it carries only kebab-case names.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const rowsOf = (pricing) => (Array.isArray(pricing) ? pricing : pricing?.endpoints || pricing?.tools || [])
  .filter((r) => r && typeof r === "object" && SLUG_RE.test(String(r.slug)));

/** The scheduled tail pass: every fixed-price route priced above the ceiling,
 *  exempt kinds left out, cheapest first. With `withCleanup` (the presence
 *  check's split of its two buys), a lasting-effect route or route-execute
 *  tier that has a cleanup rule (CLEANUP_BUYS) is kept too, so one priced
 *  above the ceiling is bought by the buy above the ceiling, under its caps;
 *  the tail pass and the low-water mark read the list without it. */
export function aboveCeilingRoutes(pricing, { ceilingUsd = KEEPALIVE_CEILING_USD, withCleanup = false } = {}) {
  const ceiling = usdMicros(ceilingUsd);
  const kept = (r) => !r.exempt || (withCleanup && (r.exempt === "lasting-effect" || r.exempt === "route-execute") && Boolean(cleanupBuyOf(r.slug)));
  return rowsOf(pricing)
    .filter((r) => typeof r.path === "string")
    .map((r) => ({ slug: r.slug, path: r.path, method: String(r.method || "GET").toUpperCase(), micros: buyMicros(r), exempt: exemptKind(r) }))
    .filter((r) => r.micros > ceiling && kept(r))
    .sort((a, b) => a.micros - b.micros || a.slug.localeCompare(b.slug));
}

/** Total list price of a set of routes, in micro-USD. */
export const passMicros = (routes) => routes.reduce((s, r) => s + (r.micros || 0), 0);

/** Whether a whole pass may start: its estimate must be at or under the cap.
 *  A cap that is not a positive number refuses everything. */
export function spendCapVerdict(routes, capUsd) {
  const est = passMicros(routes);
  const cap = usdMicros(capUsd);
  const ok = cap > 0 && est <= cap;
  return { ok, estUsd: microsToUsd(est), capUsd: microsToUsd(cap), reason: ok ? null : cap > 0 ? "estimate over the cap" : "no cap set" };
}

/** The signing budget one keep-alive batch gets: its planned total (the list
 *  prices of the routes it will buy) plus a margin of the larger of its dearest
 *  route and a quarter of the total. A buy that fails can still have signed
 *  (each retry signs again, and every signature counts), so a budget equal to
 *  the planned total starves the batch's last route after one retry. The
 *  estimate itself is still held to the pass's MAX_SPEND_USD (spendCapVerdict),
 *  and each signature to its route's list price. Micro-USD. */
export function batchSignCapMicros(routes) {
  const planned = passMicros(routes);
  const largest = routes.reduce((m, r) => Math.max(m, r.micros || 0), 0);
  return planned > 0 ? planned + Math.max(largest, Math.ceil(planned / 4)) : 0;
}

/** Routes in the order a keep-alive batch buys them: the stalest listing first
 *  (no settlement on record counts as the stalest), so a batch that runs out
 *  of time or budget leaves the freshest listings, never the ones about to
 *  age out. `ageMsOf(route)` is the listing's age, undefined when unknown.
 *  Stable: equal ages keep their order. */
export function stalestFirst(routes, ageMsOf) {
  const age = (r) => { const a = ageMsOf(r); return a === undefined || a === null || !Number.isFinite(a) ? Infinity : a; };
  return routes.map((r, i) => [r, i]).sort((a, b) => (age(b[0]) - age(a[0])) || (a[1] - b[1])).map(([r]) => r);
}

/** The most routes one deploy's price-change buy takes (deploy.yml passes
 *  MAX_ROUTES). Sized to the step's own time bound, not to a typical deploy:
 *  a measured pass buys a route in about 3 s, so 100 fit well inside the
 *  step's 18 minutes with retries. A repricing deploy (40 and 45 routes in the
 *  last two) is bought by the deploy itself: at 25 it was refused whole and
 *  left for a hand pass that only ever bought what the 402 Index importer had
 *  already written back, so the importer's source (the Bazaar listing) kept
 *  the old price for the rest and the index check reopened one route at a
 *  time. Only a larger change is refused; the spend cap is the money guard. */
export const PRICE_CHANGE_MAX_ROUTES = 100;

/** Whether a set of routes is within a route-count cap; a cap that is not a
 *  positive integer refuses everything. */
export function routeCountVerdict(routes, maxRoutes) {
  const max = Number(maxRoutes);
  const ok = Number.isInteger(max) && max > 0 && routes.length <= max;
  return { ok, reason: ok ? null : "over the route-count cap" };
}

/** slug -> { path, micros, exempt } of the live catalog, the snapshot the
 *  deploy job takes before it ships a build. */
export function priceSnapshot(pricing) {
  const out = {};
  for (const r of rowsOf(pricing)) {
    out[r.slug] = { path: r.path, method: String(r.method || "GET").toUpperCase(), micros: usdMicros(r.price), exempt: exemptKind(r) };
  }
  return out;
}

/** Routes whose fixed price differs between two snapshots: present in both,
 *  not an exempt kind in the new one, both prices readable. A new route is not
 *  a price change (the register pass lists it), nor is a removed one. */
export function changedPriceRoutes(before, after) {
  const out = [];
  for (const [slug, now] of Object.entries(after || {})) {
    const was = before?.[slug];
    if (!was || now.exempt || !(now.micros > 0) || !(was.micros > 0)) continue;
    if (was.micros !== now.micros) out.push({ slug, path: now.path, method: now.method, micros: now.micros, beforeMicros: was.micros });
  }
  return out.sort((a, b) => a.micros - b.micros || a.slug.localeCompare(b.slug));
}

/** The presence check's own caps (scripts/bazaar-presence.js,
 *  .github/workflows/bazaar-presence.yml), kept here so the heartbeat's
 *  low-water mark (scripts/keepalive-plan.js low-water) reads the same
 *  defaults without an install. Each is the most one check may sign for its
 *  kind of buy:
 *    PRESENCE_MAX_SPEND_USD               routes at or under the ceiling
 *                                         (repo variable BAZAAR_PRESENCE_MAX_USD);
 *    PRESENCE_ABOVE_CEILING_MAX_SPEND_USD routes above the ceiling (repo
 *                                         variable BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD),
 *                                         at most PRESENCE_ABOVE_CEILING_MAX_ROUTES a check;
 *  the MCP tool listings' cap (BAZAAR_PRESENCE_MCP_MAX_USD) has no figure of
 *  its own: unset, it is the live listings' list prices together, one buy of
 *  each. The cap above the ceiling admits the dearest route that buy is
 *  handed alone, route-execute-pro at its list price: under it, that tier
 *  would be refused on every check and leave the listing for good
 *  (scripts/test-keepalive-plan.js holds the cap to the served catalog). */
export const PRESENCE_MAX_SPEND_USD = 2;
export const PRESENCE_MAX_ROUTES = 10;
export const PRESENCE_ABOVE_CEILING_MAX_SPEND_USD = 3.3;
export const PRESENCE_ABOVE_CEILING_MAX_ROUTES = 3;

/** The daily repeat-use check's run cap (scripts/repeat-use-check.js reads
 *  this default; repo variable REPEAT_USE_CHECK_MAX_USD): the most one run
 *  signs with the burner, counted in the burner's low-water mark. */
export const REPEAT_USE_RUN_MAX_USD = 0.25;

/** The weekly buyer-journey check's run cap (scripts/buyer-journey.js reads
 *  this default; repo variable BUYER_JOURNEY_MAX_USD): the most one run signs
 *  with the burner, counted in the burner's low-water mark. */
export const BUYER_JOURNEY_RUN_MAX_USD = 0.03;

/** The scheduled MCP listings passes a day (bazaar-mcp-listings.yml's cron,
 *  held equal to it by scripts/test-mcp-listing-tools.js). The Bazaar feed has
 *  been observed to drop an MCP listing row 17 to 20 hours after its last
 *  purchase, so the pass runs more often than that; the burner low-water mark
 *  counts one day of these passes while BAZAAR_MCP_KEEPALIVE is on. */
export const MCP_PASSES_PER_DAY = 2;

/** The longest wait, in hours, the scheduled MCP pass may leave between two
 *  starts: under the feed's observed 17-hour shortest row lifetime, with room
 *  for a scheduled start GitHub delivers late. */
export const MCP_PASS_MAX_GAP_HOURS = 12;

function cronField(field, min, max) {
  const set = new Set();
  for (const part of String(field).split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`cron field not read: ${part}`);
    const step = m[2] ? Number(m[2]) : 1;
    let lo = min, hi = max;
    if (m[1] !== "*") {
      const r = m[1].split("-").map(Number);
      lo = r[0];
      hi = r.length > 1 ? r[1] : step > 1 ? max : r[0];
    }
    if (!(step >= 1) || lo < min || hi > max || lo > hi) throw new Error(`cron field out of range: ${part}`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

/** The scheduled starts of a GitHub Actions cron list (5-field, UTC) from
 *  `fromMs` for `days` days, in epoch ms, sorted. Day-of-month and day-of-week
 *  combine as cron does: either one matches when both are restricted. */
export function cronStarts(crons, { fromMs = Date.UTC(2027, 0, 1), days = 62 } = {}) {
  const out = [];
  for (const expr of [].concat(crons || [])) {
    const f = String(expr).trim().split(/\s+/);
    if (f.length !== 5) throw new Error(`cron must have 5 fields: ${expr}`);
    const [mins, hours, doms, months, dows] = [cronField(f[0], 0, 59), cronField(f[1], 0, 23), cronField(f[2], 1, 31), cronField(f[3], 1, 12), cronField(f[4].replace(/7/g, "0"), 0, 6)];
    const domR = f[2] !== "*", dowR = f[4] !== "*";
    for (let d = 0; d < days; d++) {
      const day = new Date(fromMs + d * 86_400_000);
      if (!months.has(day.getUTCMonth() + 1)) continue;
      const dom = doms.has(day.getUTCDate()), dow = dows.has(day.getUTCDay());
      if (!(domR && dowR ? dom || dow : dom && dow)) continue;
      for (const h of hours) for (const m of mins) out.push(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m));
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** The longest gap, in hours, between consecutive scheduled starts of a cron
 *  list over `days` days (Infinity with fewer than two starts). */
export function cronMaxGapHours(crons, opts = {}) {
  const t = cronStarts(crons, opts);
  if (t.length < 2) return Infinity;
  let gap = 0;
  for (let i = 1; i < t.length; i++) gap = Math.max(gap, t[i] - t[i - 1]);
  return gap / 3_600_000;
}

/** The scheduled starts of a cron list on one ordinary day (2027-01-04, a
 *  Monday), the count the low-water mark is held to. */
export const cronStartsPerDay = (crons) => cronStarts(crons, { fromMs: Date.UTC(2027, 0, 4), days: 1 }).length;

/** A cap as given (a repo variable's text), or `fallback` when it is unset or
 *  empty. Anything else is kept as given, so a cap that is not a positive
 *  number refuses (spendCapVerdict) rather than falling back. */
export const capOr = (v, fallback) => (v === undefined || v === null || String(v).trim() === "" ? fallback : v);

/** The margin over one pass: a quarter of it, never under MIN_MARGIN_USD
 *  (the rest of the burner's scheduled buying between top-ups). */
export const MARGIN_FRACTION = 0.25;
export const MIN_MARGIN_USD = 5;

/** The burner's low-water mark: one full above-ceiling pass plus the margin,
 *  rounded up to a whole dollar. Never below `floorUsd` (the repo variable the
 *  alarm read before). */
export function burnerLowWaterUsd(passUsd, { marginFraction = MARGIN_FRACTION, minMarginUsd = MIN_MARGIN_USD, floorUsd = 0 } = {}) {
  const pass = Math.max(0, Number(passUsd) || 0);
  const margin = Math.max(minMarginUsd, pass * marginFraction);
  // Round in cents first so 20.000000001 does not become 21.
  const derived = Math.ceil(Math.round((pass + margin) * 100) / 100);
  return Math.max(derived, Number(floorUsd) || 0);
}
