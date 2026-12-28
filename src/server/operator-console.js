// Operator console: the login and logout routes, the console page and its
// stats, the demand (wishes) and discovery-gap reads, and the two limiters the
// heavier operator routes share.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every limiter and environment read happens, in the same order as before.
// The moved lines keep their indentation, so every handler keeps its source
// text; scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import express from "express";
import { WISH_SERVED_MIN_SCORE, getWishesAggregate } from "../wish.js";
import { createServedMatches } from "../wish-served-scores.js";
import { allPayToOriginsAsync, routableSellerSummaries } from "../x402-index.js";
import { answerUsageReport, answerFloorReport, braveCallMeter } from "../tools/search.js";
import { classifyWishes, wishClassifyEnabled } from "../wish-classify.js";
import { createLimiter as createRateLimiter, limitedWithRetryAfter } from "../rate-limit.js";
import { enabledNetworks } from "../payments.js";
import { findTools } from "../find.js";
import { getDailyUpstreamCalls, getOperatorBreakdown } from "../stats.js";
import { mcpClientsSeenSinceBoot } from "../mcp-http.js";
import { operatorLoginPage, operatorPage } from "../operator.js";
import { operatorWishesPage, operatorWordingPage } from "../operator-wishes.js";
import { decideWording, wordingList } from "../demand-radar.js";
import { redactSecrets } from "../tools/redact.js";
import { noteOperatorAccess } from "../operator-access-record.js";
import { noteOperatorCredentialUse } from "../operator-sign-in-watch.js";
import { rerankEnabled, rerankMisses } from "../discovery-rerank.js";
import { unattributedMerchants } from "../settlement-proof.js";
import { x402EconomySnapshot } from "../x402-economy.js";
import { checkLateBindings } from "../bind-late.js";
import { actorOfToken, operatorActors } from "../operator-actors.js";
import { createPasskeyLogin, passkeysReady, passkeysRequired, registerOperatorPasskeys, refreshPasskeys } from "../operator-passkeys.js";

export function registerOperatorConsole(app, ctx) {
const { BASE_URL, CATALOG, NETWORK, OPERATOR_COOKIE, PAID_SLUGS, POW_SLUGS, SOR_MIN_SETTLED_TX, TOOL_PRICES, WALLET_ADDRESS, clientIp, newOperatorSession, noteOperatorAuthFailure, operatorAttemptLimiter, operatorAuthed, operatorCookieSecure, operatorLoginLimiter, operatorNotFound, operatorSessionValid, operatorTokenOk, readCookie, revokeOperatorSession } = ctx;
// Declared below the call in src/server.js; bound by bindLate() before the
// server listens, and read only by request handlers.
let wishServedScore;
// @inline-begin
// Operator session bootstrap. GET serves a minimal paste-the-token form; POST
// validates the token from the BODY (never a URL) and sets the session cookie.
// Scoped to /__operator, HttpOnly (no JS/XSS read), SameSite=Strict (no CSRF),
// Secure on HTTPS, and an 8h absolute expiry.
// F20: operator pages carry lead PII, revenue figures, and session state.
// Forbid any browser-history cache, shared proxy, or future CDN from retaining
// them. The middleware that sets this and syncs the session cookie is
// registered once, ahead of the FIRST operator route (see the
// /__operator app.use above the followups route), not here.
app.get("/__operator/login", (_req, res) => {
  res.type("html").send(operatorLoginPage(BASE_URL));
});
// A body carrying `passkey` is the passkey sign-in (src/operator-passkeys.js):
// its options, then its assertion. A token opens a session only while no
// passkey is registered: the shared token, or an actor token marked session
// (src/operator-actors.js). With a passkey registered every token sign-in is
// answered alike, right or wrong, so the form says nothing of the token.
const setSessionCookie = (req, res, sid) => {
  const attrs = `Path=/__operator; HttpOnly; SameSite=Strict; Max-Age=${8 * 3600}${operatorCookieSecure(req) ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", `${OPERATOR_COOKIE}=${sid}; ${attrs}`);
};
const passkeyLogin = createPasskeyLogin({ BASE_URL, setSessionCookie, newOperatorSession, noteOperatorAuthFailure, operatorAttemptLimiter, operatorLoginLimiter });
const loginCredentialOf = (token) => {
  if (operatorTokenOk(token)) return { kind: "legacy", label: "legacy" };
  const a = actorOfToken(operatorActors(), token);
  return a?.session ? { kind: "actor", actor: a.name, label: a.name } : null;
};
app.post("/__operator/login", async (req, res) => {
  const ip = (req.ip || req.socket.remoteAddress || "?").trim();
  // Peek, compare, then charge a wrong token only: a correct token sign-in
  // never spends the budget, and past it no credential is compared at all.
  if (limitedWithRetryAfter(res, operatorLoginLimiter.peek(ip))) return res.status(429).json({ ok: false, error: "too many attempts, slow down" });
  // A passkey request: only a refused assertion spends the budget (a correct
  // sign-in spends nothing); the options it asks first have a rate of their own.
  if (req.body && typeof req.body === "object" && Object.hasOwn(req.body, "passkey")) return passkeyLogin(req, res, ip);
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  const opened = loginCredentialOf(token);
  await passkeysReady();
  await refreshPasskeys();
  // With a passkey registered a token is answered alike, right or wrong, and
  // spends the budget alike, so neither the answer nor the count tells them apart.
  if (passkeysRequired()) { operatorLoginLimiter.check(ip); noteOperatorAuthFailure(req, "fail-login", opened?.label || null); return res.status(403).json({ ok: false, error: "sign in with a passkey", passkey: true }); }
  if (!opened) { operatorLoginLimiter.check(ip); noteOperatorAuthFailure(req, "fail-login"); return res.status(401).json({ ok: false, error: "invalid token" }); }
  noteOperatorAccess("sign-in", { ip, actor: opened.label });
  noteOperatorCredentialUse(req, { credential: opened.label, person: true, signIn: true, ip });
  // A correct root token supersedes whatever failures this IP has accumulated.
  // Without this the operator can lock themselves out with no way back: an
  // EXPIRED session cookie is indistinguishable from a guessed one, so a browser
  // still holding a stale a402_op spends the whole budget in ten page loads, and
  // a fresh cookie would then be refused before it was ever examined. Logging in
  // is a strictly stronger proof than the cookie it replaces, and it has its own
  // (tighter) limiter, so clearing here cannot be used to refill the budget.
  operatorAttemptLimiter.reset(ip);
  // Exchange the token for an opaque session id; the cookie never holds the token.
  const sid = await newOperatorSession(opened.kind === "actor" ? { kind: "actor", actor: opened.actor } : { kind: "legacy" });
  setSessionCookie(req, res, sid);
  res.json({ ok: true });
});
// The passkey list, enrollment and removal (src/operator-passkeys.js).
registerOperatorPasskeys(app, { BASE_URL, OPERATOR_COOKIE, readCookie, operatorAuthed, operatorNotFound, operatorSessionValid });
// Logout is a POST (no GET side effect) + SameSite=Strict cookie (CSRF-proof:
// a cross-site page can't attach the cookie). It revokes the session
// server-side, not just clears the cookie, on every container (the shared
// store is cleared before the redirect).
app.post("/__operator/logout", async (req, res) => {
  const sid = readCookie(req, OPERATOR_COOKIE);
  // Only a live session's sign-out is kept: POST /logout is open, and a
  // made-up cookie must not add rows to the operator access record.
  if (sid && operatorSessionValid(sid)) noteOperatorAccess("sign-out", { ip: (req.ip || req.socket.remoteAddress || "?").trim() });
  await revokeOperatorSession(sid);
  const attrs = `Path=/__operator; HttpOnly; SameSite=Strict; Max-Age=0${operatorCookieSecure(req) ? "; Secure" : ""}`;
  res.setHeader("Set-Cookie", `${OPERATOR_COOKIE}=; ${attrs}`);
  // POST-redirect-GET so the form submit lands back on the login page.
  res.redirect(303, "/__operator/login");
});
app.get("/__operator", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.type("html").send(operatorPage(BASE_URL, getOperatorBreakdown({ prices: TOOL_PRICES, walletOnlySet: PAID_SLUGS, offeredNetworks: enabledNetworks(NETWORK) })));
});
app.get("/__operator/stats", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // upstreamCalls: outbound PAID-upstream spend counted where it actually
  // leaves the process. The Brave reconciliation (2026-07-28) could not be
  // closed from inbound telemetry alone, because calls made by CI never reach
  // PostHog. This is the number to compare against a provider's own dashboard.
  // `daily` is the deploy-proof series (stats DB, UTC day buckets): the number
  // to sum over a billing month; the in-memory fields reset on every redeploy.
  // mcpClientsSeenSinceBoot: the client names MCP sessions announce at
  // initialize (caller-chosen strings, so operator-only).
  // answerFloor: the web answer's per-call usage record and its price floor
  // (src/answer-usage.js, answerFloorReport); null when it cannot be read.
  const answerFloor = await answerFloorReport().catch(() => null);
  res.json({ ...getOperatorBreakdown({ prices: TOOL_PRICES, walletOnlySet: PAID_SLUGS, offeredNetworks: enabledNetworks(NETWORK) }), mcpClientsSeenSinceBoot: mcpClientsSeenSinceBoot(), upstreamCalls: { brave: { ...braveCallMeter(), daily: getDailyUpstreamCalls("brave"), answerUsage: answerUsageReport(), answerFloor } } });
});
// The intent pass is OPT-IN (?intent=1) and never runs on a default load.
// It is a PAID third-party call per uncached row, on a request path, and the
// note beside the reconciliation route above states the rule this follows:
// operator auth bounds WHO can spend, never HOW OFTEN. So the flag bounds
// intent (you asked), the limiter bounds rate, classifyWishes bounds rows per
// run, and its cache bounds repeats. Without the flag this route is byte-for-
// byte what it was: synchronous, free, and unable to reach a third party.
const wishIntentLimiter = createRateLimiter("wish-intent", { perMin: 4, perHour: 30 });
const wantsIntent = (req) => /^(1|true|yes|on)$/i.test(String(req.query?.intent || "").trim());
const wishRerankLimiter = createRateLimiter("wish-rerank", { perMin: 2, perHour: 20 });
// Candidates come from find, injected rather than imported, so discovery-rerank
// cannot widen its own reach past what discovery already surfaces.
const rerankResolve = (q, k) => (findTools(CATALOG, q, { k, baseUrl: BASE_URL, powSlugs: POW_SLUGS }).results || []);
async function withRerank(req, agg) {
  if (!/^(1|true|yes|on)$/i.test(String(req.query?.rerank || "").trim()) || !rerankEnabled()) return agg;
  if (wishRerankLimiter.check(clientIp(req)).limited) { agg.rerankNote = "rate limited - each pass spends per uncached query"; return agg; }
  try { agg.rerankSummary = await rerankMisses(agg.clusters, rerankResolve); }
  catch { agg.rerankNote = "re-rank pass unavailable"; }
  return agg;
}
async function withIntent(req, agg) {
  if (!wantsIntent(req) || !wishClassifyEnabled()) return agg;
  if (wishIntentLimiter.check(clientIp(req)).limited) { agg.intentNote = "rate limited - each pass spends per uncached row"; return agg; }
  try { await classifyWishes(agg.clusters); } catch { agg.intentNote = "intent pass unavailable"; }
  return agg;
}
// The closest match of each row, kept between reads and bounded per read (src/wish-served-scores.js).
const servedMatches = createServedMatches({ scoreFn: (text) => wishServedScore(text), minScore: WISH_SERVED_MIN_SCORE });
app.get("/__operator/wishes", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  const agg = getWishesAggregate({ limit: 500, detailed: true });
  await servedMatches.annotate(agg);
  res.type("html").send(operatorWishesPage(BASE_URL, await withRerank(req, await withIntent(req, agg))));
});
// Token-gated DETAILED wish feed (per-cluster text/counts/verdicts) — the raw
// demand board is strategic intel, so the itemized view lives behind the
// operator token, same as the dashboard. The wish-issues bridge reads THIS
// (with AGENT402_OPERATOR_TOKEN) instead of the now-aggregate-only /api/wishes.
// What our router CANNOT see. Merchants observed settling on Base whose address
// matches no origin in our crawl — money moving at sellers we could never route
// to, and until this existed the number was unobservable rather than zero.
// Operator-only: it is a map of where demand is going, which is the same class
// of intelligence /api/sales and the analytics table were reduced for.
app.get("/__operator/discovery-gap.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  // Same bound as ledger-sync.json: this one reaches the on-chain economy
  // snapshot. CodeQL flagged only its sibling; the shape is identical.
  if (operatorHeavyLimited(req, res)) return;
  res.set("Cache-Control", "no-store, private").set("Vary", "Cookie, Authorization");
  try {
    const econ = await x402EconomySnapshot();
    const gap = unattributedMerchants({
      sellers: routableSellerSummaries(),
      // Every payTo any KNOWN origin advertises - crawled entries whether or
      // not they are routable, plus the registry-listed tools (Bazaar rows
      // carry payTo) - so "unattributed" means unknown, not merely unroutable.
      knownPayToOrigins: await allPayToOriginsAsync("eip155:8453"),
      merchants: econ?.topMerchants || [],
      ourAddresses: [WALLET_ADDRESS, process.env.X402_UPSTREAM_BUYER_ADDRESS].filter(Boolean),
      minPayments: Math.max(1, Math.min(10000, parseInt(req.query.min, 10) || SOR_MIN_SETTLED_TX)),
    });
    if (!gap) {
      // Absence of data, said plainly. Never "0 unattributed".
      return res.json({ ok: false, reason: "no-merchant-data", note: "The on-chain merchant scan returned nothing, so the size of the blind spot is UNKNOWN, not zero.", errors: econ?.errors || [] });
    }
    res.json({ ok: true, asOf: new Date().toISOString(), ...gap });
  } catch (e) {
    res.status(500).json({ ok: false, error: redactSecrets(String(e?.message || e)).slice(0, 200) });
  }
});
app.get("/__operator/wishes.json", async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store");
  // ?staleDays=N widens the window (1 to the retention days) and ?offset=N
  // pages through it, so clusters older than the default window can be read.
  const agg = getWishesAggregate({ limit: req.query?.limit, detailed: true, staleDays: req.query?.staleDays, offset: req.query?.offset });
  await servedMatches.annotate(agg);
  res.json(await withRerank(req, await withIntent(req, agg)));
});
// Which request wordings the paid demand report may show (src/demand-text.js):
// the list, and approve, hold, undo or remove for one wording, named by its
// text in the body (never a URL). Approve is refused for a wording the
// personal-details check holds back; remove is final and needs confirm.
app.get("/__operator/wishes/wording.json", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").json(wordingList());
});
app.get("/__operator/wishes/wording", (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "no-store").type("html").send(operatorWordingPage(BASE_URL, wordingList()));
});
app.post("/__operator/wishes/wording", express.json({ limit: "8kb" }), express.urlencoded({ extended: false, limit: "8kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  if (operatorHeavyLimited(req, res)) return;
  res.set("Cache-Control", "no-store");
  const page = req.is("application/x-www-form-urlencoded");
  const { status, body } = await decideWording(req.body || {});
  if (page) return res.status(status).type("html").send(operatorWordingPage(BASE_URL, wordingList(), body));
  res.status(status).json(body);
});
// Per-chain revenue-ledger sync state. A chain that is merely BEHIND produces
// no rows and no error, which is indistinguishable from a chain with no
// activity — that is how celo settlements verified on-chain went missing from
// /revenue while every health surface read "ok". `lagBlocks` is the number
// that separates the two.
// Head reads are cached briefly. Each request otherwise fires one live
// eth_blockNumber PER CHAIN against public RPCs, so refreshing this page in a
// loop hammers a dozen shared upstreams — the same unbounded-metered-call shape
// that had the self-check re-billing Brave. Operator auth bounds WHO can do
// that; it does not bound how often. Cursor positions do not move faster than
// this window anyway, so the cache costs no accuracy. (CodeQL js/missing-rate-limiting.)
// Operator diagnostics that reach OUTSIDE the process get a request-rate bound
// as well as a cache. The two are different guarantees and both are load-
// bearing: the cache bounds how often we hit an upstream, the limiter bounds
// how much work a caller can queue against this process. Auth bounds WHO, and
// that was the only bound here (CodeQL js/missing-rate-limiting on
// ledger-sync.json, alert #81).
//
// Applied to BOTH expensive operator routes rather than only the flagged one.
// The scanner found one instance; the shape is "operator route that fans out
// to a third party", and discovery-gap.json has it too.
//
// Generous on purpose: these are human-driven diagnostics, and a limit that
// locks an operator out of their own dashboard during an incident is worse
// than the abuse it prevents.
const operatorHeavyLimiter = createRateLimiter("operator-heavy", { perMin: 30, perHour: 300 });
function operatorHeavyLimited(req, res) {
  // Same derivation the MCP transport limiter uses: req.ip honours the app's
  // "trust proxy" setting, so behind Railway this is the real client rather
  // than the proxy. clientIp() does not exist in this file - referencing it
  // passed `node --check` and would have thrown on the first request, which is
  // the second time today a helper was called before it existed.
  const ip = (req.ip || req.socket?.remoteAddress || "?").trim();
  if (!operatorHeavyLimiter.check(ip).limited) return false;
  res.status(429).set("Retry-After", "60").json({
    error: "Too many diagnostic requests - this endpoint fans out to third-party RPCs. Retry in a minute.",
  });
  return true;
}
// The refund ledger's read and write get their own budget. They are local
// reads and writes, not a fan-out, and their main caller is a script, not a
// human: refund-run makes one list call plus a claim and a mark-paid per row,
// back to back. Sharing the 30/min diagnostics budget refused a mark-paid
// AFTER its refund had been sent (run 37541505396, call 31 in under a minute),
// stranding the row in `sending`. Sized for a full run (one 200-row page is
// 401 calls) with headroom, and still a bound for the auth check.
const operatorLedgerLimiter = createRateLimiter("operator-ledger", { perMin: 240, perHour: 2400 });
function operatorLedgerLimited(req, res) {
  const ip = (req.ip || req.socket?.remoteAddress || "?").trim();
  if (!operatorLedgerLimiter.check(ip).limited) return false;
  res.status(429).set("Retry-After", "60").json({ error: "Too many refund-ledger requests. Retry in a minute." });
  return true;
}
// @inline-end
return { operatorHeavyLimited, operatorLedgerLimited, bindLate(late) { ({ wishServedScore } = checkLateBindings("operatorConsole", { wishServedScore: "function" }, late)); } };
}
