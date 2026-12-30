#!/usr/bin/env node
// Wallet isolation matrix: every store keyed to a wallet, a credits key or a
// bearer link, driven through its real routes on ONE paid-mode boot on port 0
// (scripts/lib/paid-wires-rig.js: a stub facilitator that verifies and
// settles, a card processor stub of this suite's own; nothing leaves this
// machine and every store is the run's own).
//
// Two synthetic EVM wallets, A and B, and C, a wallet that never wrote
// anything. A writes; then B tries A's record by the same id, by a guessed or
// substituted id, and through every list it can call. B must get neither the
// record nor anything about it (its existence, size or times) beyond what an
// unknown id gives: each probe of A's record is compared, byte for byte once
// the ids that differ are masked, with the same probe of C's (unknown) record.
//
// STORES (below) is the table: one row per store, the route checked and how.
// A row's `by` is "routes" when this suite drives it here, or the suite that
// covers what cannot run on this boot (a browser, a real signature, a chain),
// named with the reason. The guard at the end fails when a module that reads a
// payer (identityPayerOf, resolveRouteIdentity, payerFromRequest, payerOf,
// payerFromPaymentResponse, paymentIdentifierOf, paymentNonceIdentityOf,
// nonEvmPayerFromRequest) or a credits key or grant key id, or a route with an
// id in its path (a literal, an array or a named constant), appears that the
// table does not list, so a new wallet-keyed store is added here in the change
// that makes it.
//
// Bulk retrieval: each wallet-keyed list states the most records one paid call
// reads (CAPS, printed at the end); a limit past it is refused or clamped as
// stated, and the cap is asserted on the route.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import "./lib/file-mode.js";
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests isolation, not them
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { serverSource } from "./lib/server-source.js";
import { secretFor, ownerDigest } from "../src/price-webhooks.js";

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { createSiweMessage } = await import("viem/siwe");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEADLINE_MS = 240_000;
const deadline = setTimeout(() => { console.error(`FAIL - the matrix did not finish in ${DEADLINE_MS / 1000} s`); process.exit(1); }, DEADLINE_MS);
deadline.unref();

// ---------------------------------------------------------------------------
// The table. `sources`: the src files whose identity or key read the row
// covers (the guard reads these). `routes`: the routes with an id or a key in
// them that the row covers.
// ---------------------------------------------------------------------------
export const STORES = [
  { store: "memory key/value", sources: ["src/server.js", "src/tools/memory.js", "src/memory-page.js"], route: "POST/GET /api/memory, POST /api/memory/incr, /api/memory/cas", by: "routes", check: "B reads, writes, increments and swaps A's key as owner=A; answers equal owner=C's (no grant), and B's own namespace never shows A's key" },
  { store: "memory recall docs", sources: ["src/tools/memory.js"], route: "POST /api/memory/remember, /recall, /forget", by: "routes", check: "B recalls and forgets A's doc id as owner=A and in its own namespace; equal to C's and to a random id" },
  { store: "memory audit log", sources: ["src/tools/memory.js"], route: "GET /api/memory/log", by: "routes", check: "B reads owner=A's log; equal to owner=C's" },
  { store: "memory grants", sources: ["src/tools/memory.js"], route: "POST /api/memory/grant, /revoke, GET /api/memory/grants", by: "routes", check: "B's grant list equals C's; B's revoke of A's grantee equals a revoke of a stranger and leaves A's grant working" },
  { store: "my-usage (sales ledger by payer)", sources: ["src/tools/usage-kit.js", "src/sales-ledger.js"], route: "POST /api/my-usage", by: "routes", check: "B's report holds none of A's settlements or address" },
  { store: "receipts (payables by payer)", sources: ["src/tools/usage-kit.js"], route: "POST /api/receipts", by: "routes", check: "B's rows hold none of A's" },
  { store: "audit report", sources: ["src/tools/audit-report-kit.js"], route: "POST /api/audit-report", by: "routes", check: "B's report holds none of A's (also scripts/test-audit-report-paid.js)" },
  { store: "attestations", sources: ["src/tools/attest-kit.js"], route: "POST /api/attest", by: "routes", check: "B naming A's settlement equals B naming a random one" },
  { store: "feedback", sources: ["src/tools/feedback-kit.js"], route: "POST /api/feedback, GET /api/feedback/summary", by: "routes", check: "B rating A's rated settlement equals B rating a random one; the summary names no payer" },
  { store: "spend statement (wallet proof)", sources: ["src/spend-statement.js", "src/spend-statement-names.js"], route: "GET /api/spend-statement", by: "routes", check: "B's proof naming A equals B's proof naming C (refused alike); B's own statement holds none of A's" },
  { store: "wallet sessions", sources: ["src/wallet-sign-in.js"], route: "X-Wallet-Session on /api/my-usage, /api/memory", by: "routes", check: "a token altered to name A, and A's own token on B's payment, read nothing of A's" },
  { store: "price webhooks", sources: ["src/tools/price-webhook-kit.js", "src/price-webhooks.js"], route: "POST /api/price-webhook, /api/price-webhook/unsubscribe", by: "routes", check: "B registering A's URL gets its own id; B's removal of A's id equals a random id's; A's renewal finds its own" },
  { store: "coin alerts", sources: ["src/coin-alerts.js", "src/tools/coin-alert-kit.js"], route: "POST /api/coin-alert/cancel", by: "routes", check: "A's real alert id with B's secret answers byte for byte as an unknown id, and A's own secret removes it; a guessed id or secret equals an unknown id (the registrant and store engine are price-webhooks', driven above; a registration reads a price, scripts/test-coin-alerts.js)" },
  { store: "policy alerts", sources: ["src/policy-alerts.js", "src/tools/policy-alert-kit.js"], route: "POST /api/policy-alert/cancel", by: "routes", check: "a guessed id or secret equals an unknown id (registration reads the site, scripts/test-policy-alerts.js)" },
  { store: "credits keys", sources: ["src/credits.js", "src/credits-spend.js", "src/credits-account.js"], route: "GET /api/credits/balance, /api/credits/spend, POST /api/credits/revoke, GET /api/credits/claim", by: "routes", check: "a substituted key answers as an unknown key; key B reads only B; a second claim never shows the key again" },
  { store: "credits top-up purchases", sources: ["src/credits-purchase-route.js"], route: "GET /api/credits/purchases/:id", by: "scripts/test-credits-purchase-chain.js", check: "another key's read of a purchase id answers byte for byte as an id nothing was paid under; with the route closed it answers as an unknown path (scripts/test-credits-purchase.js); the route is not served unless CREDITS_MPP_PURCHASE is on, which this boot leaves off" },
  { store: "credits-paid registrations", sources: ["src/tools/price-webhook-kit.js"], route: "POST /api/price-webhook (credits)", by: "routes", check: "key B registering key A's URL gets its own id" },
  { store: "credits on identity routes", sources: ["src/server.js"], route: "POST /api/memory (credits)", by: "routes", check: "a credits key names no namespace: refused, nothing of A's" },
  { store: "form inbox", sources: ["src/form-inbox.js", "src/form-inbox-routes.js", "src/tools/form-inbox-kit.js"], route: "GET /api/form-inbox/:id, /:id/submissions, POST /:id/delete, /:id/submissions/:sid/delete", by: "routes", check: "key B's read key on A's inbox id equals an unknown id" },
  { store: "request board (a poster's own requests and read token)", sources: ["src/request-board-routes.js"], route: "POST /api/board/requests, GET /api/board/mine, DELETE /api/board/requests/:id, POST /api/board/requests/:id/answers, DELETE /api/board/offers/:id", by: "scripts/test-request-board.js", check: "a poster reads all of its own requests while another poster, an unknown read token and no proof read none; another poster's or an unknown token's delete of the request removes nothing; only its own seller deletes an offer" },
  { store: "MCP OAuth grants", sources: ["src/mcp-oauth.js", "src/mcp-oauth-page.js", "src/claude-directory.js"], route: "POST /mcp/credits, /mcp/claude, /oauth/revoke", by: "routes", check: "a guessed access token equals an unknown one; grants per key (consent flow with mail) in scripts/test-mcp-oauth.js" },
  { store: "credits jobs (private links)", sources: ["src/credits-jobs.js"], route: "GET /credits/jobs/:id, /:id/file", by: "routes", check: "a guessed id equals an unknown id (a run's link, scripts/test-mcp-credits-connector.js)" },
  { store: "async jobs", sources: ["src/async-jobs.js"], route: "GET /api/jobs/:id", by: "routes", check: "a guessed id equals an unknown id (bearer links, scripts/test-async-jobs.js)" },
  { store: "streamed receipts", sources: ["src/server.js"], route: "GET /api/receipt/:key", by: "routes", check: "a guessed key equals an unknown key" },
  { store: "refund status", sources: ["src/server/site-pages.js", "src/refund-ledger.js"], route: "GET /api/refunds?tx=", by: "routes", check: "B reading A's settlement names no payer and equals a random settlement's answer" },
  { store: "card reports", sources: ["src/human-checkout.js"], route: "GET /api/r/:sessionId, POST /api/r/:sessionId/public, GET /api/m/:reportId", by: "routes", check: "a guessed id equals an unknown id" },
  { store: "MPP monitors", sources: ["src/mpp-subscriptions.js"], route: "GET/POST /api/mpp/monitors/:subId, POST /:subId/cancel", by: "scripts/test-mpp-subscriptions.js", check: "a wrong manage token on a real subscription answers what an unknown id does (status and cancel); needs the subscription engine, which this boot does not start" },
  { store: "card monitors (manage links)", sources: ["src/monitor-manage-link.js", "src/stripe-subscriptions.js"], route: "/monitors/manage, /monitors/manage-link, /monitors/manage/fresh", by: "scripts/test-monitor-manage-link.js", check: "signed links; an unknown email is answered as a known one" },
  { store: "MPP session channels", sources: ["src/mpp-sessions.js", "src/server/rail-reports.js"], route: "GET /api/mpp/session/:channelId", by: "routes", check: "a guessed channel id equals an unknown one (a channel's totals are on chain)" },
  { store: "MCP tasks", sources: ["src/mcp-tasks.js"], route: "tasks/get on /mcp", by: "scripts/test-task-store-isolation.js", check: "a task is read by its holder; another caller's id answers as unknown" },
  { store: "browser sessions", sources: ["src/tools/browser-session-kit.js"], route: "POST /api/browser-session", by: "scripts/test-browser-session.js", check: "another owner's session id answers 404 with a random id's text; a session needs a browser, which this boot does not start" },
  { store: "model answer cache", sources: ["src/gateway-cache-scope.js"], route: "/v1 routes", by: "scripts/test-gateway-cache-scope.js, scripts/test-gateway-cache-paid-path.js", check: "an entry is stored under the payer a real EIP-3009 signature proves; this rig's payments carry no real signature, so nothing is cached here" },
  { store: "in-process dispatch caller", sources: ["src/dispatch-caller.js"], route: "route-execute and decide-execute steps", by: "scripts/test-price-webhooks-paid.js", check: "a step's registrant is the paying request's" },
  { store: "shared answers", sources: ["src/answer-share.js"], route: "GET /answers/:id", by: "routes", check: "a guessed id equals an unknown id (a share is public by its owner's choice)" },
  { store: "lightning refund claims", sources: ["src/lightning-refunds.js"], route: "GET/POST /api/lightning/refund-claim", by: "scripts/test-lightning-wallet-isolation.js", check: "off unless every Lightning switch is set" },
  // Keyed by the caller for a count or a bound only: no route answers a caller
  // with what another caller's key holds.
  { store: "per-caller limits (blocking reads)", sources: ["src/blocking-domains.js"], route: "none: a limiter key", by: "no reader", check: "the key bounds a caller's own concurrent reads; nothing it keys is answered to a caller" },
  { store: "child-safety events", sources: ["src/child-safety-events.js"], route: "/__operator/child-safety-events.json", by: "scripts/test-operator-routes-refuse.js", check: "operator only; refused without the token" },
  { store: "settle-failure breaker", sources: ["src/gateway-settle-breaker.js"], route: "none: counts per payer", by: "no reader", check: "per-payer counts; a status word only, never a payer" },
  { store: "sponsored first calls", sources: ["src/sponsored-listing.js"], route: "none: redemption records", by: "no reader", check: "one record per (tool, payer); no route reads a record back" },
  { store: "decide and route-execute spend guards", sources: ["src/tools/decide-kit.js", "src/tools/route-execute.js", "src/tools/flights-kit.js", "src/tools/seller-payability-kit.js"], route: "none: per-payer budgets", by: "no reader", check: "a caller's own budget; an answer never names another caller's" },
  { store: "skill pack fixtures, public reports", sources: [], route: "GET /reports/public/:publicId, /api/reports/public/:publicId", by: "routes", check: "a guessed public id equals an unknown one" },
  { store: "stored answers (idempotency)", sources: ["src/idempotency.js"], route: "every catalog route (Idempotency-Key, payment-identifier, the payment's nonce)", by: "scripts/test-idempotency.js", check: "a stored answer is bound to the exact credential that paid (the x402 header, a credits key's digest or a connector grant and its key id), the route and the body; the same key from another credential is a new call, and a settle-first resend credit rides the same binding" },
  { store: "parked video jobs", sources: ["src/tools/llm-images-fast-kit.js"], route: "POST /v1/video routes", by: "scripts/test-images-fast-kit.js", check: "another EVM payer sending the same prompt never picks up the parked job; the payer's own retry collects it" },
  { store: "cheaper retry tokens", sources: ["src/cheaper-retry.js"], route: "X-Agent402-Retry-Token on a regenerated clip", by: "scripts/test-cheaper-retry.js", check: "a token paid from another wallet is priced at list and its discounted settle is refused" },
  { store: "returning wallet quotes", sources: ["src/returning-wallet.js"], route: "X-Agent402-Wallet with its proof", by: "scripts/test-returning-wallet.js", check: "a payment signed from another wallet is priced at list and refused before the settle" },
  { store: "first-call allowance grants", sources: ["src/first-call-allowance.js"], route: "none: per-payer, per-address and per-nonce counts", by: "no reader", check: "a grant is keyed on the payment's own signed nonce; counts bound a caller's own allowance and no route answers one (scripts/test-first-call-allowance.js)" },
  { store: "owed unread shares", sources: ["src/unread-share.js", "src/tools/crawl-large-kit.js"], route: "none: refund ledger rows", by: "scripts/test-unread-share.js", check: "booked to the settlement's own payer, never an address the request names; read back only as the refund status row above (scripts/test-crawl-large.js)" },
  { store: "upstream user ids", sources: ["src/tools/llm-gateway-kit.js"], route: "none: a keyed digest sent upstream", by: "scripts/test-upstream-buyer-identity.js", check: "a keyed HMAC of the payer or grant key id; never answered to a caller" },
  { store: "connector account limits", sources: ["src/mcp-http.js", "src/mcp-loopback.js"], route: "none: a limiter key and in-process grant handles", by: "scripts/test-mcp-account-limits.js", check: "two accounts behind one address never share a bucket; a grant handle is read only off the connector's own loopback" },
  { store: "traffic classes", sources: ["src/traffic-classifier.js"], route: "/__operator/traffic.json", by: "scripts/test-operator-routes-refuse.js", check: "salted payer digests in aggregate counts; operator only, refused without the token (scripts/test-traffic-classifier.js)" },
  { store: "rail coverage terms", sources: ["src/rail-cover.js"], route: "none: the in-flight coverage check", by: "no reader", check: "the verified payer's own balance read for its own payment; nothing it reads is answered to another caller" },
  { store: "outbound purchases' payment ids", sources: ["src/x402-buyer.js", "src/payment-identifier-buyer.js"], route: "none: our own buyer's payloads", by: "no reader", check: "the id our router attaches to its own purchase; keys no buyer of ours" },
];

// Routes with an id or a slug in their path that hold no one's record: pages,
// static files, catalog entries and operator routes (token-authed elsewhere).
export const PUBLIC_PARAM_ROUTES = new Set([
  // A listing's badge picture, by an id from src/listed-places.json and no other (src/listed-badges.js).
  "/listed/badge/:id.svg",
  // A sealed day of the receipt log, by its UTC date: the day and its root, the same for every caller (src/receipt-log-page.js).
  "${RECEIPT_LOG_LIST_PATH}/:day",
  "/answers/:id/card.svg", "/answers/:id/card.png", "/api/market/:chain/panel", "/fonts/:file", "/fixtures/:file", "/js/:file", "/media/:file",
  "/ref/:slug", "/reports/sample/:product", "/api/reports/sample/:product", "/integrations/:slug", "/learn/:slug", "/api/wholesale/v1/:family",
  "/og/:id.svg", "/og/:id.png", "/reports/insider/:ticker", "/reports/fund/:manager", "/reports/dossier/:ticker", "/__operator/tweet-images/:id",
  "/tools/category/:cat", "/tools/:slug", "/tools/:slug/index.md", "/tools/:slug/card.png", "/guides/:slug", "/skills/:slug", "/skills/:slug/fixture",
  "/api/skill-packs/:slug/fixture", "/api/skill-packs/:slug/prompt", "/api/skill-packs/:slug/schema", "/docs/:slug", "/blog/:slug", "/badges/:style.svg", "/docs/adapters/:slug",
  "/sponsored/go/:id", "/forms/:id", "/r/:sessionId", "/m/:reportId", "/reports/public/:publicId", "/aws/:slug",
]);
const TABLE_ROUTES = [
  // The request board (src/request-board-routes.js): a request deleted by its poster, answered by a listed seller, and a seller's own offer deleted (scripts/test-request-board.js).
  "${BOARD_REQUESTS_PATH}/:id", "${BOARD_REQUESTS_PATH}/:id/answers", "${BOARD_OFFERS_PATH}/:id",
  "/answers/:id", "${CREDITS_JOB_PATH}/:id", "${CREDITS_JOB_PATH}/:id/file", "${CREDITS_PURCHASE_PATH}/:id", "${RECEIPT_FETCH_PATH}/:key", "/api/r/:sessionId/public", "/api/r/:sessionId",
  "/api/m/:reportId", "/api/mpp/monitors/:subId", "/api/mpp/monitors/:subId/cancel", "/api/jobs/:id", "/api/form-inbox/:id", "/api/form-inbox/:id/submissions",
  "/api/form-inbox/:id/submissions/:sid/delete", "/api/form-inbox/:id/delete", "/api/reports/public/:publicId", "/api/mpp/session/:channelId",
  "${FREE_TOOLS_PATH}/:page", "${PLAYGROUND_TOOL_PATH}/:slug",
];
// Two of those are catalog pages, listed with the public set's reason.
const PAGE_TEMPLATES = new Set(["${FREE_TOOLS_PATH}/:page", "${PLAYGROUND_TOOL_PATH}/:slug"]);

// The most records one paid call reads from each wallet-keyed list, as the
// route states it (filled from the route's own answer and printed).
const CAPS = {};

let pass = 0, rig = null, stripe = null;
const dir = mkdtempSync(join(tmpdir(), "a402-isolation-"));
const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };
const fail = async (m) => {
  console.error(`FAIL - ${m}`);
  for (const l of (rig?.log() || "").split("\n").filter(Boolean).slice(-25)) console.error("  server:", l.slice(0, 300));
  await rig?.stop().catch(() => {}); stripe?.close(); cleanup(); process.exit(1);
};
const ok = async (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else await fail(m); };

// ---------------------------------------------------------------------------
// The guard (no boot): every identity reader and id route is in the table.
// ---------------------------------------------------------------------------
const walk = (d, out = []) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p, out); else if (p.endsWith(".js")) out.push(p); } return out; };
const SRC = walk(join(ROOT, "src")).filter((p) => !p.includes(`${join("src", "generated")}`));
const listedSources = new Set(STORES.flatMap((s) => s.sources));
const readers = [];
const idRoutes = [];
const ROUTE_RE = /app\.(?:get|post|put|delete|patch|all)\(\s*(["'`])([^"'`]*:[A-Za-z]+[^"'`]*)\1/g;
// A registration whose path is an array or a named constant: each element is
// a quoted path or a constant, resolved below from the constants src declares
// (a string or template value, or an import alias of one).
const ROUTE_LIST_RE = /app\.(?:get|post|put|delete|patch|all)\(\s*(\[[^\]]*\]|[A-Z][A-Z0-9_]*)\s*,/g;
const CONST_RE = /\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*(?:(["'`])([^"'`\n]*)\2|(\/))/g;
const ALIAS_RE = /\b([A-Z][A-Z0-9_]*)\s+as\s+([A-Z][A-Z0-9_]*)\b/g;
// Every reader of a payer, a wallet session, a credits key or a connector
// grant's key id off a request. Read on code lines only: a comment that names
// a reader is not a read.
export const PAYER_READER_RE = /\b(?:identityPayerOf|resolveRouteIdentity|payerFromRequest|payerFromPaymentResponse|paymentIdentifierOf|paymentNonceIdentityOf|nonEvmPayerFromRequest|payerOf)\s*\(|\breq\.creditsKeyId\b|\bmcpCreditsGrant\b|\bgrant\??\.keyId\b/;
const READER_MODULES = new Set(["src/payer.js", "src/non-evm-payer.js"]); // the readers themselves
const codeOf = (text) => text.split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).join("\n");
const consts = new Map(); // NAME -> Set of values ("regex" for a pattern)
const aliases = [];
const lists = [];
for (const p of SRC) {
  const text = readFileSync(p, "utf8");
  const rel = relative(ROOT, p).split("\\").join("/");
  for (const m of text.matchAll(CONST_RE)) { if (!consts.has(m[1])) consts.set(m[1], new Set()); consts.get(m[1]).add(m[4] ? "regex" : m[3]); }
  for (const m of text.matchAll(ALIAS_RE)) aliases.push([m[1], m[2]]);
  for (const m of text.matchAll(ROUTE_LIST_RE)) lists.push({ rel, list: m[1] });
  for (const m of text.matchAll(ROUTE_RE)) idRoutes.push({ rel, path: m[2] });
  if (READER_MODULES.has(rel)) continue;
  if (PAYER_READER_RE.test(codeOf(text))) readers.push(rel);
}
for (const [from, to] of aliases) if (consts.has(from) && !consts.has(to)) consts.set(to, consts.get(from));
const unresolved = [];
let constRoutes = 0;
for (const { rel, list } of lists) {
  for (const el of list.replace(/^\[|\]$/g, "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const q = /^(["'`])(.*)\1$/.exec(el);
    const values = q ? [q[2]] : consts.has(el) ? [...consts.get(el)] : null;
    if (!values) { unresolved.push(`${rel} ${el}`); continue; }
    if (!q) constRoutes++;
    for (const v of values) if (v !== "regex" && /:[A-Za-z]/.test(v)) idRoutes.push({ rel, path: v });
  }
}
{
  await ok(constRoutes >= 40 && unresolved.length === 0, `every route registered by an array or a named constant resolves to its path (${constRoutes} constants${unresolved.length ? `; unresolved: ${unresolved.join(", ")}` : ""})`);
  const missing = readers.filter((r) => !listedSources.has(r));
  await ok(readers.length >= 30 && missing.length === 0, `every module that reads a payer, a wallet session, a credits key or a grant's key id is in the table (${readers.length} modules${missing.length ? `; not listed: ${missing.join(", ")}` : ""})`);
  const unlisted = idRoutes.filter((r) => !PUBLIC_PARAM_ROUTES.has(r.path) && !TABLE_ROUTES.includes(r.path));
  await ok(idRoutes.length >= 30 && unlisted.length === 0, `every route with an id in its path is a table row or a listed public page (${idRoutes.length} routes${unlisted.length ? `; not listed: ${unlisted.map((r) => `${r.rel} ${r.path}`).join(", ")}` : ""})`);
  const stale = [...PUBLIC_PARAM_ROUTES, ...TABLE_ROUTES].filter((p) => !idRoutes.some((r) => r.path === p) && !PAGE_TEMPLATES.has(p));
  await ok(stale.length === 0, `no listed route is gone from src (${stale.join(", ") || "none"})`);
  const ghost = [...listedSources].filter((s) => { try { statSync(join(ROOT, s)); return false; } catch { return true; } });
  await ok(ghost.length === 0, `every source the table names exists (${ghost.join(", ") || "all"})`);
  const named = [...new Set(STORES.flatMap((s) => `${s.by} ${s.check}`.match(/scripts\/test-[a-z0-9-]+\.js/g) || []))];
  const absent = named.filter((f) => { try { statSync(join(ROOT, f)); return false; } catch { return true; } });
  await ok(named.length >= 10 && absent.length === 0, `every suite a row names exists (${named.length} suites${absent.length ? `; missing: ${absent.join(", ")}` : ""})`);
}

// ---------------------------------------------------------------------------
// The card processor stub: paid checkout sessions, for credits keys.
// ---------------------------------------------------------------------------
const PACK = "credits-5";
const sessions = new Map();
stripe = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const send = (s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  req.resume();
  req.on("end", () => {
    let m = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m && sessions.has(m[1])) return send(200, sessions.get(m[1]));
    m = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9_]+)$/.exec(u.pathname);
    if (m) return send(200, { id: m[1], object: "payment_intent", status: "succeeded", latest_charge: { id: `ch_${m[1]}`, object: "charge", amount: 500, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${m[1]}` } } } });
    send(404, { error: { type: "invalid_request_error", message: `stub: ${req.method} ${u.pathname}` } });
  });
});
await new Promise((r) => stripe.listen(0, "127.0.0.1", r));
const paidSession = (email) => { const id = `cs_test_${randomBytes(8).toString("hex")}`; sessions.set(id, { id, object: "checkout.session", mode: "payment", payment_status: "paid", status: "complete", payment_intent: `pi_${id}`, customer_details: { email }, metadata: { credits_pack: PACK } }); return id; };

// Two real coin alerts, A's and B's, planted in the store before the boot (a
// registration reads a price from the market source, which this boot never
// reaches; with no source key the poller never runs, so nothing reads them).
const WEBHOOK_KEY = "isolation-matrix-signing-key";
const ALERT_A = `ca_${randomBytes(16).toString("hex")}`, ALERT_B = `ca_${randomBytes(16).toString("hex")}`;
{
  const t = Date.now(), sub = (who) => ({ url: `https://8.8.8.8/alerts/${randomBytes(4).toString("hex")}`, host: "8.8.8.8", coin: "bitcoin", level: 1_000_000, above: false, at: t, exp: t + 30 * 864e5, owner: ownerDigest(WEBHOOK_KEY, who) });
  const body = { v: 2, subs: { [ALERT_A]: sub(`payer:0x${"a".repeat(40)}`), [ALERT_B]: sub(`payer:0x${"b".repeat(40)}`) }, prices: null, sets: {}, queue: [] };
  writeFileSync(join(dir, "coin-alerts.json"), JSON.stringify(body), { mode: 0o600 });
}

const pemB64 = (k) => Buffer.from(k.export({ format: "pem", type: "pkcs8" })).toString("base64");
const RK = generateKeyPairSync("ed25519");
rig = await bootPaidWires({
  label: "isolation-matrix",
  env: {
    RECEIPT_SIGNING_KEY: pemB64(RK.privateKey), RECEIPT_SIGNING_KEY_ID: "iso-test", RECEIPT_STORE_DB: join(dir, "receipts.db"),
    SIWE_SESSION_SECRET: randomBytes(32).toString("hex"),
    PRICE_WEBHOOK_SIGNING_KEY: WEBHOOK_KEY, COINGECKO_API_KEY: "", PRICE_WEBHOOKS_FILE: join(dir, "price-webhooks.json"), PRICE_WEBHOOK_DELIVERIES: "off",
    COIN_ALERTS_FILE: join(dir, "coin-alerts.json"), POLICY_ALERTS_FILE: join(dir, "policy-alerts.json"),
    STRIPE_SECRET_KEY: "sk_test_isolation", STRIPE_STUB_URL: `http://127.0.0.1:${stripe.address().port}`, STRIPE_WEBHOOK_SECRET: "",
    CREDITS_SALES: "on", CREDITS_STARTER_BALANCE: "off", CREDITS_GUARDS_JSON: process.env.CREDITS_GUARDS_JSON, CREDITS_DIR: join(dir, "credits"),
    MCP_OAUTH: "on", FORM_INBOX: "on", FORM_INBOX_KEY: randomBytes(32).toString("hex"),
  },
});

const host = new URL(rig.url).host;
const lc = (s) => String(s).toLowerCase();
let statementReads = 0;
const raw = async (method, path, { headers = {}, body } = {}) => {
  if (path.startsWith("/api/spend-statement")) statementReads++;
  const r = await fetch(`${rig.url}${path}`, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json, headers: r.headers };
};
// Mask what legitimately differs between two probes (the ids the caller
// itself sent, and per-response values), then compare.
const VOLATILE = /("(?:at|ts|time|now|generatedAt|issuedAt|requestId|nonce)"\s*:\s*)"[^"]*"/g;
const masked = (r, subs) => {
  let t = r.text;
  for (const [from, to] of subs) if (from) t = t.split(from).join(to).split(lc(from)).join(to);
  return `${r.status} ${t.replace(VOLATILE, '$1"*"')}`;
};
const same = (a, b, subsA, subsB) => masked(a, subsA) === masked(b, subsB);
const holdsNone = (r, ...needles) => needles.filter(Boolean).every((n) => !lc(r.text).includes(lc(n)) && ![...r.headers.values()].some((v) => lc(v).includes(lc(n))));
const show = (r) => `${r.status} ${r.text.slice(0, 160)}`;

const newWallet = async () => { const w = await rig.wallet("evm"); rig.fund(w, 10n ** 13n); return w; };
const pay = (w, method, path, body) => rig.pay(w, { method, path, ...(method === "POST" ? { body: body ?? {} } : {}) });
const txOf = (r) => { try { return JSON.parse(Buffer.from(r.headers.get("payment-response"), "base64").toString("utf8")).transaction; } catch { return null; } };

try {
  const A = await newWallet(), B = await newWallet(), C = await newWallet(), D = await newWallet();
  const a = lc(A.address), c = lc(C.address);
  const SECRET_VALUE = `isolation-secret-${randomBytes(6).toString("hex")}`;

  // ---- memory key/value -------------------------------------------------
  {
    const put = await pay(A, "POST", "/api/memory", { key: "plan", value: { note: SECRET_VALUE, size: "x".repeat(300) } });
    await ok(put.status === 200, `A writes a key (${show(put)})`);
    const own = await pay(A, "GET", "/api/memory?key=plan");
    await ok(own.status === 200 && own.text.includes(SECRET_VALUE), "control: A reads it back");
    const bA = await pay(B, "GET", `/api/memory?key=plan&owner=${a}`);
    const bC = await pay(B, "GET", `/api/memory?key=plan&owner=${c}`);
    await ok(bA.status === 403 && same(bA, bC, [[a, "<owner>"]], [[c, "<owner>"]]) && holdsNone(bA, SECRET_VALUE), `B reading A's key answers what C's unknown key does (${show(bA)})`);
    const bOwn = await pay(B, "GET", "/api/memory?key=plan");
    const cOwn = await pay(C, "GET", "/api/memory?key=plan");
    await ok(same(bOwn, cOwn, [[lc(B.address), "<me>"]], [[c, "<me>"]]) && holdsNone(bOwn, SECRET_VALUE, a), `B's own namespace never shows A's key (${show(bOwn)})`);
    for (const [label, path, body] of [
      ["writes", "/api/memory", { key: "plan", value: "overwrite" }],
      ["deletes", "/api/memory", { key: "plan", delete: true }],
      ["increments", "/api/memory/incr", { key: "plan", by: 1 }],
      ["swaps", "/api/memory/cas", { key: "plan", expected: null, value: "x" }],
    ]) {
      const ra = await pay(B, "POST", path, { ...body, owner: a });
      const rc = await pay(B, "POST", path, { ...body, owner: c });
      await ok(ra.status === 403 && same(ra, rc, [[a, "<owner>"]], [[c, "<owner>"]]), `B ${label} A's key: refused as for C's (${show(ra)})`);
    }
    const still = await pay(A, "GET", "/api/memory?key=plan");
    await ok(still.status === 200 && still.text.includes(SECRET_VALUE), "and A's key is unchanged");
  }

  // ---- memory recall docs and the audit log ------------------------------
  let docId = null;
  {
    const rem = await pay(A, "POST", "/api/memory/remember", { text: `the launch code is ${SECRET_VALUE}` });
    docId = rem.json?.id;
    await ok(rem.status === 200 && docId, `A remembers a doc (${show(rem)})`);
    const ra = await pay(B, "POST", "/api/memory/recall", { query: "launch code", owner: a });
    const rc = await pay(B, "POST", "/api/memory/recall", { query: "launch code", owner: c });
    await ok(ra.status === 403 && same(ra, rc, [[a, "<owner>"]], [[c, "<owner>"]]) && holdsNone(ra, SECRET_VALUE, docId), `B recalling A's docs answers as for C's (${show(ra)})`);
    const ownRecall = await pay(B, "POST", "/api/memory/recall", { query: "launch code" });
    await ok(ownRecall.status === 200 && holdsNone(ownRecall, SECRET_VALUE, docId, a), "B's own recall holds nothing of A's");
    const guessed = `${String(docId).slice(0, -2)}${String(docId).slice(-2) === "zz" ? "yy" : "zz"}`;
    const fa = await pay(B, "POST", "/api/memory/forget", { id: docId });
    const fg = await pay(B, "POST", "/api/memory/forget", { id: guessed });
    await ok(same(fa, fg, [[docId, "<id>"]], [[guessed, "<id>"]]) && fa.json?.deleted === false, `B forgetting A's doc id in its own namespace answers as a guessed id (${show(fa)})`);
    const fo = await pay(B, "POST", "/api/memory/forget", { id: docId, owner: a });
    const fc = await pay(B, "POST", "/api/memory/forget", { id: docId, owner: c });
    await ok(fo.status === 403 && same(fo, fc, [[a, "<owner>"]], [[c, "<owner>"]]), "B forgetting it as owner=A is refused as for C's");
    const la = await pay(B, "GET", `/api/memory/log?owner=${a}`);
    const lcx = await pay(B, "GET", `/api/memory/log?owner=${c}`);
    await ok(la.status === 403 && same(la, lcx, [[a, "<owner>"]], [[c, "<owner>"]]), `B reading A's audit log answers as for C's (${show(la)})`);
    const back = await pay(A, "POST", "/api/memory/recall", { query: "launch code" });
    await ok(back.status === 200 && back.text.includes(docId), "control: A recalls its doc");
  }

  // ---- memory grants -------------------------------------------------------
  {
    const g = await pay(A, "POST", "/api/memory/grant", { grantee: lc(D.address), mode: "read" });
    await ok(g.status === 200, `A grants D read (${show(g)})`);
    const dReads = await pay(D, "GET", `/api/memory?key=plan&owner=${a}`);
    await ok(dReads.status === 200 && dReads.text.includes(SECRET_VALUE), "control: D reads A's key under the grant");
    const lb = await pay(B, "GET", "/api/memory/grants");
    const lcg = await pay(C, "GET", "/api/memory/grants");
    await ok(same(lb, lcg, [[lc(B.address), "<me>"]], [[c, "<me>"]]) && holdsNone(lb, D.address, a), `B's grant list equals C's empty one (${show(lb)})`);
    const stranger = lc((await newWallet()).address);
    const rv = await pay(B, "POST", "/api/memory/revoke", { grantee: lc(D.address) });
    const rs = await pay(B, "POST", "/api/memory/revoke", { grantee: stranger });
    await ok(same(rv, rs, [[lc(D.address), "<g>"]], [[stranger, "<g>"]]) && rv.json?.revoked === false, `B revoking A's grantee answers as a stranger (${show(rv)})`);
    const rvo = await pay(B, "POST", "/api/memory/revoke", { grantee: lc(D.address), owner: a });
    await ok(rvo.json?.owner !== a, "B naming owner=A on revoke acts on B's own grants only");
    const dAgain = await pay(D, "GET", `/api/memory?key=plan&owner=${a}`);
    await ok(dAgain.status === 200, "and A's grant still works");
  }

  // ---- paid calls on the ledger, for the wallet-keyed reports ------------
  const aTx = [];
  for (let i = 0; i < 2; i++) { const r = await pay(A, "POST", "/api/hash", { text: `a${i}` }); await ok(r.status === 200 && txOf(r), "A settles a call"); aTx.push(txOf(r)); }
  const bHash = await pay(B, "POST", "/api/hash", { text: "b" });
  const bTx = txOf(bHash);
  await new Promise((r) => setTimeout(r, 500));

  for (const [label, path, body] of [["my-usage", "/api/my-usage", { days: 30 }], ["receipts", "/api/receipts", {}], ["audit report", "/api/audit-report", {}]]) {
    const own = await pay(A, "POST", path, body);
    await ok(own.status === 200 && aTx.every((t) => own.text.includes(t)), `control: A's ${label} holds A's settlements`);
    const rb = await pay(B, "POST", path, body);
    await ok(rb.status === 200 && rb.text.includes(bTx) && holdsNone(rb, a, ...aTx), `B's ${label} holds none of A's (${show(rb)})`);
    const ra = await pay(B, "POST", path, { ...body, wallet: a, payer: a, owner: a, address: a });
    await ok(ra.status >= 200 && holdsNone(ra, ...aTx), `B naming A in the body of ${label} reads nothing of A's`);
  }

  // ---- attest and feedback --------------------------------------------------
  {
    const fA = await pay(A, "POST", "/api/feedback", { tx: aTx[0], verdict: "good" });
    await ok(fA.status === 200, `control: A rates its own call (${show(fA)})`);
    const randomTx = `0x${randomBytes(32).toString("hex")}`;
    for (const [label, path, body] of [["feedback", "/api/feedback", { verdict: "good" }], ["attest", "/api/attest", {}]]) {
      const ra = await pay(B, "POST", path, { ...body, tx: aTx[0] });
      const rr = await pay(B, "POST", path, { ...body, tx: randomTx });
      await ok(ra.status === 403 && same(ra, rr, [[aTx[0], "<tx>"]], [[randomTx, "<tx>"]]), `B's ${label} on A's settlement answers as a random one (${show(ra)})`);
    }
    const sum = await pay(B, "GET", "/api/feedback/summary?days=30");
    await ok(sum.status === 200 && holdsNone(sum, a, ...aTx), "the feedback summary names no payer or settlement");
  }

  // ---- refund status ----------------------------------------------------------
  {
    const randomTx = `0x${randomBytes(32).toString("hex")}`;
    const ra = await raw("GET", `/api/refunds?tx=${aTx[1]}`);
    const rr = await raw("GET", `/api/refunds?tx=${randomTx}`);
    await ok(holdsNone(ra, a) && same(ra, rr, [[aTx[1], "<tx>"]], [[randomTx, "<tx>"]]), `the refund status of A's settled call answers as a random settlement's, naming no payer (${show(ra)})`);
  }

  // ---- spend statement (wallet proof) ---------------------------------------
  {
    const statement = async (signer, wallet) => {
      const time = Math.floor(Date.now() / 1000);
      const message = `Agent402 spend statement\nhost: ${new URL(rig.url).hostname}\nroute: GET /api/spend-statement\nwallet: ${lc(wallet)}\ntime: ${time}`;
      const sig = await signer.signMessage({ message });
      return raw("GET", "/api/spend-statement", { headers: { "X-Agent402-Statement-Wallet": wallet, "X-Agent402-Statement-Proof": `${time}.${sig}` } });
    };
    const aKey = generatePrivateKey(), bKey = generatePrivateKey();
    const aAcct = privateKeyToAccount(aKey), bAcct = privateKeyToAccount(bKey);
    // Wallets whose keys this suite holds, with paid history.
    const A2 = { wire: "evm", id: `evm:${lc(aAcct.address)}`, address: aAcct.address }, B2 = { wire: "evm", id: `evm:${lc(bAcct.address)}`, address: bAcct.address };
    rig.fund(A2, 10n ** 12n); rig.fund(B2, 10n ** 12n);
    const a2tx = txOf(await pay(A2, "POST", "/api/hash", { text: "a2" }));
    const b2tx = txOf(await pay(B2, "POST", "/api/hash", { text: "b2" }));
    await new Promise((r) => setTimeout(r, 400));
    const ownA = await statement(aAcct, aAcct.address);
    await ok(ownA.status === 200 && ownA.text.includes(a2tx), `control: A's own proof reads A's statement (${show(ownA)})`);
    const ownB = await statement(bAcct, bAcct.address);
    await ok(ownB.status === 200 && ownB.text.includes(b2tx) && holdsNone(ownB, aAcct.address, a2tx), "B's own statement holds none of A's");
    const bForA = await statement(bAcct, aAcct.address);
    const bForC = await statement(bAcct, C.address);
    await ok(bForA.status === 401 && same(bForA, bForC, [[aAcct.address, "<w>"]], [[C.address, "<w>"]]) && holdsNone(bForA, a2tx), `B's proof naming A is refused as one naming C (${show(bForA)})`);
  }

  // ---- wallet sessions -------------------------------------------------------
  {
    const signIn = async (acct) => {
      const n = (await raw("GET", "/api/wallet-session/nonce")).json;
      const message = createSiweMessage({ domain: n.domain, address: acct.address, statement: n.statement, uri: n.uri, version: "1", chainId: 8453, nonce: n.nonce, issuedAt: new Date() });
      return (await raw("POST", "/api/wallet-session", { body: { message, signature: await acct.signMessage({ message }) } })).json;
    };
    const aAcct = privateKeyToAccount(generatePrivateKey()), bAcct = privateKeyToAccount(generatePrivateKey());
    const SA = await signIn(aAcct), SB = await signIn(bAcct);
    const tokA = SA?.token || SA?.session, tokB = SB?.token || SB?.session;
    await ok(typeof tokA === "string" && typeof tokB === "string", `both wallets sign in (${JSON.stringify(SA).slice(0, 120)})`);
    const Bw = { wire: "evm", id: `evm:${lc(bAcct.address)}`, address: bAcct.address }; rig.fund(Bw, 10n ** 12n);
    const Aw = { wire: "evm", id: `evm:${lc(aAcct.address)}`, address: aAcct.address }; rig.fund(Aw, 10n ** 12n);
    const aSecret = `session-secret-${randomBytes(4).toString("hex")}`;
    await pay(Aw, "POST", "/api/memory", { key: "s", value: aSecret });
    const usage = { method: "POST", path: "/api/my-usage", body: { days: 30 } };
    const withTok = async (w, tok) => rig.send(usage, { ...(await rig.credentialFor(w, usage)), "X-Wallet-Session": tok });
    const mine = await withTok(Bw, tokB);
    await ok(mine.status === 200 && holdsNone(mine, aAcct.address), "control: B's session on B's payment reads B's own usage");
    const aTokB = await withTok(Bw, tokA);
    await ok(aTokB.status === 400 && holdsNone(aTokB, aAcct.address, aSecret), `A's session on B's payment is refused and names nothing of A's (${show(aTokB)})`);
    // A token altered to name A: refused as a token that is not one.
    const parts = tokB.split(".");
    let forged = tokB;
    try { const p = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); for (const k of Object.keys(p)) if (typeof p[k] === "string" && lc(p[k]) === lc(bAcct.address)) p[k] = lc(aAcct.address); forged = [parts[0], Buffer.from(JSON.stringify(p)).toString("base64url"), parts[2]].join("."); } catch { forged = `${parts[0]}.${Buffer.from(JSON.stringify({ address: lc(aAcct.address) })).toString("base64url")}.${parts[2]}`; }
    const fr = await withTok(Bw, forged);
    const junk = await withTok(Bw, `${parts[0]}.${Buffer.from("{}").toString("base64url")}.${parts[2]}`);
    await ok(fr.status === 401 && junk.status === 401 && holdsNone(fr, aSecret), `a token altered to name A is refused as a broken token (${show(fr)})`);
    const memRoute = { method: "GET", path: `/api/memory?key=s&owner=${lc(aAcct.address)}` };
    const memC = { method: "GET", path: `/api/memory?key=s&owner=${c}` };
    const ma = await rig.send(memRoute, { ...(await rig.credentialFor(Bw, memRoute)), "X-Wallet-Session": tokB });
    const mc = await rig.send(memC, { ...(await rig.credentialFor(Bw, memC)), "X-Wallet-Session": tokB });
    await ok(ma.status === 403 && same(ma, mc, [[lc(aAcct.address), "<owner>"]], [[c, "<owner>"]]) && holdsNone(ma, aSecret), `B's session reading A's memory answers as for C's (${show(ma)})`);
  }

  // ---- price webhooks, coin alerts, policy alerts ----------------------------
  {
    const url = `https://8.8.8.8/hooks/${randomBytes(4).toString("hex")}`;
    const ra = await pay(A, "POST", "/api/price-webhook", { url, slugs: ["hash"] });
    await ok(ra.status === 200 && /^pw_[0-9a-f]{32}$/.test(ra.json?.id || ""), `A registers a webhook (${show(ra)})`);
    await new Promise((r) => setTimeout(r, 300));
    const rb = await pay(B, "POST", "/api/price-webhook", { url, slugs: ["hash"] });
    await ok(rb.status === 200 && rb.json.id !== ra.json.id && rb.json.secret !== ra.json.secret && !rb.json.renewed, "B registering A's URL gets its own id and secret, not A's");
    const guessedId = `pw_${randomBytes(16).toString("hex")}`;
    const un = (id, secret) => raw("POST", "/api/price-webhook/unsubscribe", { body: { id, secret } });
    const ua = await un(ra.json.id, rb.json.secret);
    const ug = await un(guessedId, rb.json.secret);
    await ok(same(ua, ug, [], []) && ua.json?.removed === false, `B removing A's id with its own secret answers as a guessed id (${show(ua)})`);
    const renew = await pay(A, "POST", "/api/price-webhook", { url, slugs: ["hash"] });
    await ok(renew.status === 200 && renew.json.id === ra.json.id && renew.json.renewed === true, "and A's own registration is still there (A renews it)");
    for (const [prefix, path] of [["ca", "/api/coin-alert/cancel"], ["pa", "/api/policy-alert/cancel"]]) {
      const g1 = await raw("POST", path, { body: { id: `${prefix}_${randomBytes(16).toString("hex")}`, secret: `a402whsec_${randomBytes(32).toString("hex")}` } });
      const g2 = await raw("POST", path, { body: { id: `${prefix}_${randomBytes(16).toString("hex")}`, secret: rb.json.secret } });
      await ok(g1.status === g2.status && g1.text === g2.text && !/found|exist|unknown/i.test(g1.text), `${path}: a guessed id or secret answers one way (${show(g1)})`);
    }
    // A's real alert, cancelled with B's secret, reads exactly as an unknown
    // id does (with B's secret, and with the unknown id's own secret); B's
    // alert and A's are both still there afterwards.
    const cancel = (id, secret) => raw("POST", "/api/coin-alert/cancel", { body: { id, secret } });
    const secretA = secretFor(WEBHOOK_KEY, ALERT_A), secretB = secretFor(WEBHOOK_KEY, ALERT_B);
    const unknown = `ca_${randomBytes(16).toString("hex")}`;
    const crossed = await cancel(ALERT_A, secretB);
    const unknownB = await cancel(unknown, secretB);
    const unknownOwn = await cancel(unknown, secretFor(WEBHOOK_KEY, unknown));
    await ok(crossed.json?.removed === false && same(crossed, unknownB, [], []) && same(crossed, unknownOwn, [], []) && holdsNone(crossed, ALERT_A, "bitcoin", "8.8.8.8"),
      `A's real coin alert cancelled with B's secret answers byte for byte as an unknown id (${show(crossed)})`);
    const own = await cancel(ALERT_A, secretA);
    await ok(own.status === 200 && own.json?.removed === true, `control: A's id with A's secret removes A's alert (${show(own)})`);
    const again = await cancel(ALERT_A, secretA);
    await ok(again.json?.removed === false && same(again, unknownOwn, [], []), "and once removed, A's id reads as an unknown one");
    const ownB = await cancel(ALERT_B, secretB);
    await ok(ownB.json?.removed === true, "and B's alert was never touched (B removes its own)");
  }

  // ---- credits keys ------------------------------------------------------------
  let KA = null, KB = null;
  {
    const sa = paidSession("alice@example.com"), sb = paidSession("bob@example.com");
    const ca = await raw("GET", `/api/credits/claim?session=${sa}`);
    const cb = await raw("GET", `/api/credits/claim?session=${sb}`);
    KA = ca.json?.key; KB = cb.json?.key;
    await ok(/^a402_/.test(KA || "") && /^a402_/.test(KB || ""), `two credits keys are minted (${show(ca)})`);
    const again = await raw("GET", `/api/credits/claim?session=${sa}`);
    await ok(holdsNone(again, KA), `a second claim of A's session never shows the key again (${show(again)})`);
    const flip = (k) => `${k.slice(0, -1)}${k.endsWith("A") ? "B" : "A"}`;
    const unknown = `a402_${randomBytes(24).toString("base64url")}`.slice(0, KA.length);
    const auth = (k) => ({ authorization: `Bearer ${k}` });
    for (const [label, method, path] of [["balance", "GET", "/api/credits/balance"], ["spend", "GET", "/api/credits/spend"], ["statement", "GET", "/api/spend-statement"]]) {
      const own = await raw(method, path, { headers: auth(KB) });
      await ok(own.status === 200 && holdsNone(own, KA, "alice"), `control: key B reads its own ${label}, nothing of A's (${show(own)})`);
      const sub = await raw(method, path, { headers: auth(flip(KA)) });
      const unk = await raw(method, path, { headers: auth(unknown) });
      await ok(sub.status === 401 && same(sub, unk, [], []) && holdsNone(sub, "alice"), `a key one character from A's reads ${label} as an unknown key (${show(sub)})`);
    }
    const rvs = await raw("POST", "/api/credits/revoke", { body: { key: flip(KA) } });
    const rvu = await raw("POST", "/api/credits/revoke", { body: { key: unknown } });
    await ok(same(rvs, rvu, [], []), `revoking a substituted key answers as an unknown key (${show(rvs)})`);
    const still = await raw("GET", "/api/credits/balance", { headers: auth(KA) });
    await ok(still.status === 200, "and key A still works");

    // A credits-paid registration: key B on key A's URL is its own registrant.
    const url = `https://8.8.4.4/hooks/${randomBytes(4).toString("hex")}`;
    const pa = await raw("POST", "/api/price-webhook", { headers: auth(KA), body: { url } });
    const pb = await raw("POST", "/api/price-webhook", { headers: auth(KB), body: { url } });
    await ok(pa.status === 200 && pb.status === 200 && pa.json.id !== pb.json.id && !pb.json.renewed, `key B registering key A's URL gets its own id (${show(pb)})`);
    // A credits key names no memory namespace.
    const mem = await raw("GET", `/api/memory?key=plan&owner=${a}`, { headers: auth(KB) });
    await ok(mem.status >= 400 && holdsNone(mem, "plan\":", "isolation-secret"), `a credits key on memory reads nothing (${show(mem)})`);

    // Form inbox: key B's read key on key A's inbox answers as an unknown id.
    const spec = { name: "contact", fields: [{ name: "email", type: "email" }], allowedOrigins: ["https://site-a.agent402-isolation.dev"] };
    const ia = await raw("POST", "/api/form-inbox", { headers: auth(KA), body: spec });
    const ib = await raw("POST", "/api/form-inbox", { headers: auth(KB), body: { ...spec, allowedOrigins: ["https://site-b.agent402-isolation.dev"] } });
    await ok(ia.status === 200 && ib.status === 200 && ia.json.id && ib.json.readKey, `both keys make an inbox (${show(ia)})`);
    await new Promise((r) => setTimeout(r, 300));
    const own = await raw("GET", `/api/form-inbox/${ia.json.id}`, { headers: { authorization: `Bearer ${ia.json.readKey}` } });
    await ok(own.status === 200, `control: A's read key opens A's inbox (${show(own)})`);
    const unknownInbox = ib.json.id.replace(/.$/, (ch) => (ch === "a" ? "b" : "a"));
    for (const suffix of ["", "/submissions"]) {
      const x = await raw("GET", `/api/form-inbox/${ia.json.id}${suffix}`, { headers: { authorization: `Bearer ${ib.json.readKey}` } });
      const y = await raw("GET", `/api/form-inbox/${unknownInbox}${suffix}`, { headers: { authorization: `Bearer ${ib.json.readKey}` } });
      await ok(x.status === 404 && same(x, y, [], []), `B's read key on A's inbox${suffix} answers as an unknown id (${show(x)})`);
    }
    for (const suffix of ["/delete", "/submissions/s_0000000000000000/delete"]) {
      const x = await raw("POST", `/api/form-inbox/${ia.json.id}${suffix}`, { headers: { authorization: `Bearer ${ib.json.readKey}` } });
      const y = await raw("POST", `/api/form-inbox/${unknownInbox}${suffix}`, { headers: { authorization: `Bearer ${ib.json.readKey}` } });
      await ok(x.status >= 400 && same(x, y, [], []), `B's read key deleting A's inbox${suffix} answers as an unknown id (${show(x)})`);
    }
    const after = await raw("GET", `/api/form-inbox/${ia.json.id}`, { headers: { authorization: `Bearer ${ia.json.readKey}` } });
    await ok(after.status === 200, "and A's inbox is untouched");
  }

  // ---- bearer links: a guessed id answers as an unknown id ---------------------
  {
    const hex = (n) => randomBytes(n).toString("hex");
    const pairs = [
      ["GET", (x) => `/api/jobs/${x}`, () => `job_${hex(16)}`],
      ["GET", (x) => `/credits/jobs/${x}`, () => hex(24)],
      ["GET", (x) => `/credits/jobs/${x}/file`, () => hex(24)],
      ["GET", (x) => `/api/receipt/${x}`, () => randomBytes(16).toString("base64url")],
      ["GET", (x) => `/api/r/${x}`, () => `cs_test_${hex(12)}`],
      ["POST", (x) => `/api/r/${x}/public`, () => `cs_test_${hex(12)}`],
      ["GET", (x) => `/api/m/${x}`, () => hex(12)],
      ["GET", (x) => `/api/mpp/session/0x${x}`, () => hex(32)],
      ["GET", (x) => `/answers/${x}`, () => hex(10)],
      ["GET", (x) => `/api/reports/public/${x}`, () => hex(12)],
    ];
    for (const [method, path, id] of pairs) {
      const i1 = id(), i2 = id();
      const r1 = await raw(method, path(i1), method === "POST" ? { body: { public: true } } : {});
      const r2 = await raw(method, path(i2), method === "POST" ? { body: { public: true } } : {});
      await ok(r1.status >= 400 || /not_found/.test(r1.text) ? same(r1, r2, [[i1, "<id>"]], [[i2, "<id>"]]) : false, `${method} ${path("<id>")}: two guessed ids answer alike, as unknown (${show(r1)})`);
    }
    // A connector token: a guessed bearer answers as an unknown one.
    const MCP_H = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" };
    for (const path of ["/mcp/credits", "/mcp/claude"]) {
      const t1 = `a402at_${randomBytes(24).toString("base64url")}`, t2 = `a402at_${randomBytes(24).toString("base64url")}`;
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const r1 = await raw("POST", path, { headers: { ...MCP_H, authorization: `Bearer ${t1}` }, body });
      const r2 = await raw("POST", path, { headers: { ...MCP_H, authorization: `Bearer ${t2}` }, body });
      await ok(r1.status === 401 && same(r1, r2, [[t1, "<t>"]], [[t2, "<t>"]]), `${path}: a guessed access token answers as an unknown one (${show(r1)})`);
    }
    const o1 = await raw("POST", "/oauth/revoke", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${randomBytes(24).toString("hex")}` });
    const o2 = await raw("POST", "/oauth/revoke", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${randomBytes(24).toString("hex")}` });
    await ok(same(o1, o2, [], []), `/oauth/revoke: a guessed token answers as any other (${show(o1)})`);
  }

  // ---- bulk retrieval: the most records one paid call reads -------------------
  {
    const capOf = (r) => Number((/between 1 and (\d+)|from 1 to (\d+)/.exec(r.json?.error || "") || []).slice(1).find(Boolean));
    const u = await pay(A, "POST", "/api/my-usage", { limit: 1_000_000 });
    CAPS["my-usage recent rows"] = capOf(u);
    await ok(u.status === 400 && CAPS["my-usage recent rows"] > 0, `my-usage refuses a limit past its cap (${CAPS["my-usage recent rows"]}; ${show(u)})`);
    const okAtCap = await pay(A, "POST", "/api/my-usage", { limit: CAPS["my-usage recent rows"] });
    await ok(okAtCap.status === 200 && okAtCap.json.recent.length <= CAPS["my-usage recent rows"], "and serves at the cap");
    const rc = await pay(A, "POST", "/api/receipts", { limit: 1_000_000 });
    CAPS["receipts rows per page"] = capOf(rc);
    await ok(rc.status === 400 && CAPS["receipts rows per page"] > 0, `receipts refuses a limit past its cap (${CAPS["receipts rows per page"]})`);
    const au = await pay(A, "POST", "/api/audit-report", { limit: 1_000_000 });
    CAPS["audit report rows per page"] = au.json?.report?.limit ?? au.json?.limit ?? au.json?.clamped?.limit ?? null;
    const auCap = Number(JSON.stringify(au.json).match(/"(?:max|limit)"\s*:\s*(\d+)/)?.[1]);
    CAPS["audit report rows per page"] = CAPS["audit report rows per page"] || auCap;
    await ok(au.status === 200 && au.json.report.rows.length <= CAPS["audit report rows per page"] && /clamp|limit/i.test(au.text), `the audit report clamps a limit past its cap and says so (${CAPS["audit report rows per page"]})`);
    CAPS["memory log entries"] = 1000;
    const lg = await pay(A, "GET", "/api/memory/log?limit=1000000");
    const lg1 = await pay(A, "GET", "/api/memory/log?limit=1");
    await ok(lg.status === 200 && lg.json.entries.length > 1 && lg.json.entries.length <= CAPS["memory log entries"] && lg1.json.entries.length === 1, `the memory log reads at most its limit and its cap (${lg.json?.entries?.length} entries held, 1 read at limit 1)`);
    // Recall: more docs than the cap, then a k past it (settlement made instant for the fill).
    CAPS["memory recall docs"] = 50;
    const W = await newWallet();
    const delay = rig.st.settleDelayMs; rig.st.settleDelayMs = 0;
    for (let i = 0; i < CAPS["memory recall docs"] + 3; i++) { const r = await pay(W, "POST", "/api/memory/remember", { text: `launch note number ${i}` }); if (r.status !== 200) await fail(`remember ${i}: ${show(r)}`); }
    rig.st.settleDelayMs = delay;
    const rcl = await pay(W, "POST", "/api/memory/recall", { query: "launch note", k: 1_000_000 });
    const hits = rcl.json?.results || rcl.json?.matches || rcl.json?.docs || [];
    await ok(rcl.status === 200 && hits.length === CAPS["memory recall docs"], `memory recall over ${CAPS["memory recall docs"] + 3} docs returns its cap of ${CAPS["memory recall docs"]} (${hits.length}; keys ${Object.keys(rcl.json || {}).join(",")})`);
    CAPS["memory read keys per call"] = 1;
    CAPS["spend statement rows per page"] = CAPS["audit report rows per page"];
    // The free spend statement: a bounded number of reads per address per minute.
    let limited = null;
    for (let i = 0; i < 60 && !limited; i++) { const r = await raw("GET", "/api/spend-statement"); if (r.status === 429) limited = r; }
    const served = statementReads - 1; // every read before the refused one, this run's earlier ones included
    CAPS["spend statement reads per address per minute"] = served;
    const declared = Number(/createRateLimiter\("spend-statement", \{ perMin: (\d+)/.exec(serverSource())?.[1]);
    await ok(limited && Number(limited.headers.get("retry-after")) > 0 && served === declared, `the spend statement is limited per address: 429 with Retry-After after ${served} reads in a minute (declared ${declared})`);
  }

  // Each wallet-keyed list's stated cap is the one its kit declares.
  {
    const usage = readFileSync(join(ROOT, "src/tools/usage-kit.js"), "utf8");
    const mem = readFileSync(join(ROOT, "src/tools/memory.js"), "utf8");
    const audit = readFileSync(join(ROOT, "src/tools/audit-report-kit.js"), "utf8");
    await ok(usage.includes(`limit > ${CAPS["my-usage recent rows"]})`) && usage.includes(`limit > ${CAPS["receipts rows per page"]})`), "the usage caps the routes answer are the ones the kit declares");
    await ok(/topKOf = \(k\) => Math\.min\(Math\.max\(parseInt\(k, 10\) \|\| 5, 1\), 50\)/.test(mem) && /logLimitOf = \(limit\) => Math\.min\(Math\.max\(limit, 1\), 1000\)/.test(mem), "the memory caps are the ones the store declares");
    await ok(new RegExp(`AUDIT_MAX_LIMIT = ${CAPS["audit report rows per page"]}\\b`).test(audit), "the audit report cap is the one its kit declares");
  }
} catch (e) {
  await fail(`threw: ${e?.stack || e}`);
}

await rig.stop();
stripe.close();
cleanup();
console.log("\nstated caps (most records one paid call reads):");
for (const [k, v] of Object.entries(CAPS)) console.log(`  ${k}: ${v}`);
console.log(`\n${STORES.length} stores in the table (${STORES.filter((s) => s.by === "routes").length} driven here)`);
console.log(`${pass} passed`);
process.exit(0);
