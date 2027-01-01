#!/usr/bin/env node
// Docs-vs-catalog truth gate. Requires a booted server:
//   FREE_MODE=true PORT=3000 node src/server.js
//   TARGET_URL=http://127.0.0.1:3000 node scripts/test-docs-truth.js
//
// WHY: the single most repeated defect in this repo is a FACT COPIED BY HAND
// into prose and then left behind when the code moved. One audit found, across
// the wiki and README alone: twelve wrong prices in one table, ~20 routes and
// slugs that 404, twelve skill packs that do not exist, and a price ceiling
// claim that was 75x under the real maximum. Nothing compared any of it to the
// catalog, so it all rotted silently and shipped to a public wiki.
//
// This test compares the DOCS to the SERVED CATALOG:
//   1. every /api/... route mentioned in docs exists (no dead routes)
//   2. every price stated next to a route matches that route's real price
//   3. every /tools/<slug> and /skills/<slug> link resolves to a real entry
//   4. no doc states an exact catalog count (those must stay evergreen)
//   5. no doc says the hosted connector's first payment ask is JSON-RPC
//      error -32042: it is an isError tool result with the challenges in
//      _meta (src/mcp-http.js translateMppResponse); only the tasks path
//      answers -32042. test-mcp-mpp.js reads the served ask and holds the
//      connector docs to it.
//
// It is deliberately conservative: it only judges a price when the doc puts one
// adjacent to a specific route, because that is the pattern that misleads a
// buyer. Prose ranges are left to humans.
const TARGET = (process.env.TARGET_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Routes a server lists only when their service is configured: the decide
// service needs its own deployment and database, so a CI boot without it
// does not serve them though production does (POST /api/decide etc.).
// The token brief is served only while its data source switch is on
// (RUGCHECK_TOOLS, src/rugcheck-switch.js), which a CI boot leaves off; the
// docs name it with that condition.
// The credits top-up paid from a wallet is served only with CREDITS_MPP_PURCHASE
// on (src/credits-purchase-route.js); its configuration line says so.
// The receipt log's list and proof routes are served only with RECEIPT_LOG on
// (src/receipt-log-switch.js), never in FREE_MODE; the package READMEs name
// them as what "a server that runs a receipt log" answers.
const CONFIG_GATED_ROUTES = new Set(["/api/form-inbox", "/api/credits/purchases", "/api/decide", "/api/decide/execute", "/api/decide/feedback", "/v1/token-brief", "/api/receipt-log", "/api/receipt-log/proof"]);


const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`ok - ${msg}`); }
  else { failed++; console.error(`FAIL - ${msg}`); }
};

const pricing = await (await fetch(`${TARGET}/api/pricing`)).json();
const packs = await (await fetch(`${TARGET}/api/skill-packs.json`)).json();
// /llms.txt quotes a price beside ~40 routes in prose. Those numbers were
// hand-typed until 2026-09-10 and eleven were stale; they are derived from the
// catalog now, and this pins that every "`METHOD /api/slug` ($x)" in the served
// text equals the live price for that slug (an unknown slug prints no number).
{
  const llms = await (await fetch(`${TARGET}/llms-full.txt`)).text();
  const bySlug = Object.fromEntries((pricing.endpoints || []).map((e) => [e.slug, String(e.price || "")]));
  const re = /`(?:GET|POST) \/api\/([a-z0-9-]+)` \((\$[0-9.]+)\)/g;
  let m, seen = 0, stale = 0;
  while ((m = re.exec(llms))) {
    seen++;
    const live = bySlug[m[1]];
    if (!live || Number(live.replace("$", "")) !== Number(m[2].replace("$", ""))) { stale++; console.log(`STALE llms.txt price: ${m[1]} says ${m[2]}, catalog says ${live || "(no such slug)"}`); }
  }
  console.log(`llms.txt: ${seen} route prices checked, ${stale} stale`);
  if (seen < 20 || stale) { console.error(`FAIL: llms.txt route prices (${seen} seen, ${stale} stale)`); process.exit(1); }
  // "most tools $a to $b" is one constant the prose reads; it must still
  // describe most of the served catalog's flat prices.
  const { TYPICAL_PRICE_RANGE, typicalPriceShare } = await import("../src/typical-price-range.js");
  const share = typicalPriceShare((pricing.endpoints || []).map((e) => e.price));
  ok(share > 0.5, `the "most tools ${TYPICAL_PRICE_RANGE.text}" band covers ${(share * 100).toFixed(0)}% of the served catalog's priced tools`);
  ok(llms.includes(`most tools ${TYPICAL_PRICE_RANGE.text}`), "llms-full.txt quotes that band");
}
const routeByPath = new Map();   // "/api/x" -> { price, method }
const priceBySlug = new Map();
for (const e of pricing.endpoints || []) {
  // fromServed: for a route quoted per request whose list price is a floor no
  // served request pays (tts, tts-hd), the quote of its smallest real body,
  // which /api/pricing publishes beside the floor and a "from $X" states.
  const listUsd = Number(String(e.price).replace("$", ""));
  routeByPath.set(e.path, { price: e.price, method: e.method, fromServed: e.quoted === true && Number.isFinite(e.fromInputQuoteUsd) && e.fromInputQuoteUsd > listUsd ? e.fromInputQuoteUsd : null });
  priceBySlug.set(e.slug, e.price);
}
const packSlugs = new Set((packs.packs || []).map((p) => p.slug));
// Whether this server has an active stock data provider (it lists
// stock-history then; stock-quote is never listed). A pack that runs a stock
// step only with a provider is priced two ways in the docs: "$a (with a stock
// data provider: $b)", and the price this server serves must be the one for
// its own state.
const stockOn = priceBySlug.has("stock-history");
const DUAL_PRICE_RE = /\$(\d+\.\d+) \(with a stock data provider: \$(\d+\.\d+)\)/;
let dualSeen = 0;
ok(routeByPath.size > 400, `catalog loaded from the server (${routeByPath.size} routes)`);

/** Docs we hold to this standard. Excludes release notes and changelogs, which
 *  are point-in-time records and are SUPPOSED to preserve old numbers. */
function docFiles() {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== "releases" && name !== "node_modules" && name !== "internal") walk(p); continue; }
      if (name.endsWith(".md")) out.push(p);
    }
  };
  walk(join(ROOT, "wiki"));
  walk(join(ROOT, "docs"));
  for (const f of ["README.md", "llms-install.md", "mcp/README.md", "client/README.md", "tollbooth/README.md", "tollbooth/REFERENCE.md"]) {
    const p = join(ROOT, f);
    if (existsSync(p)) out.push(p);
  }
  return out.filter((p) => !/CHANGELOG|ecosystem-listings|submission/i.test(p));
}

const files = docFiles();
ok(files.length > 10, `documentation files under test (${files.length})`);

// Routes that are real but deliberately absent from the paid catalog (free
// surfaces, operator-only, or protocol paths served outside CATALOG).
// True when the path match at `index` is the path of an absolute URL whose host is
// not this site (agent402.tools or a subdomain of it).
function onOtherHost(line, index) {
  const host = (line.slice(0, index).match(/https?:\/\/([a-z0-9.-]+)$/i) || [])[1];
  return Boolean(host) && !/(^|\.)agent402\.tools$/i.test(host);
}
ok(onOtherHost("[![x](https://vet402.com/api/badge/host/agent402.tools.svg)]", "[![x](https://vet402.com".length), "control: a path on another host is not one of our routes");
ok(!onOtherHost("see https://agent402.tools/api/nope", "see https://agent402.tools".length) && !onOtherHost("call `/api/nope`", "call `".length), "control: a path on our host, or a bare path, is still checked");

const KNOWN_NON_CATALOG = new Set([
  // The card processor's webhook, mounted with STRIPE_SECRET_KEY set (src/server.js).
  "/api/stripe/webhook",
  // --- /v1, added when the route scan was widened past /api on 2026-08-24 ---
  // Free and informational, not priced catalog entries (same class as the /api
  // surfaces below).
  "/v1/models",
  // Prose referring to a BASE URL a caller points an SDK at, not a route:
  // "point the Anthropic SDK at https://agent402.tools/v1 (or /v1/pro,
  // /v1/premium)".
  "/v1/", "/v1/pro", "/v1/premium", "/v1/nano", "/v1/auto", "/v1/grounded",
  // Same class: the base URL an SDK is pointed at to reach the metered wires
  // ("point your SDK's base URL at /v1/metered"). It also answers a free
  // gateway index JSON of its own; the priced routes under it are checked.
  "/v1/metered",
  // Real and PRICED, but env-gated on OPENROUTER_TTS_ENABLED, so a FREE_MODE
  // catalog does not carry it and this gate would call it dead. Its price is
  // therefore NOT checked here; it is checked on prod, where the route exists.
  "/v1/audio/speech",
  // Same class: the judgment routes are listed only when TYPESAFE_API_KEY (or
  // an OpenAI/Decision-1 backend) is configured, which a CI boot never has.
  "/v1/judge", "/v1/decisions",
  "/api/pricing", "/api/find", "/api/index", "/api/route", "/api/stats", "/api/wishes",
  "/api/sales", "/api/revenue", "/api/revenue/daily", "/api/revenue/mpp", "/api/calls/daily",
  "/api/reliability", "/api/rails", "/api/status", "/api/status/probe", "/api/leaderboard", "/api/analytics",
  // Free seller reputation (src/seller-reputation.js), outside CATALOG.
  "/api/reputation", "/api/reputation/recheck",
  // Free router benchmarks (src/router-benchmarks.js), outside CATALOG.
  "/api/router-benchmarks",
  // Free removal of a price webhook (src/price-webhooks.js UNSUBSCRIBE_PATH), outside CATALOG.
  "/api/price-webhook/unsubscribe",
  // Free removal of a coin price alert (src/coin-alerts.js CANCEL_PATH).
  "/api/coin-alert/cancel",
  // Free removal of a policy change alert (src/policy-alerts.js POLICY_ALERT_CANCEL_PATH).
  "/api/policy-alert/cancel",
  // Free signed-receipt check (src/receipt-signing.js RECEIPT_VERIFY_PATH), outside CATALOG.
  "/api/receipts/verify",
  "/api/cacheable", "/api/cache-stats", "/api/pow", "/api/pow/challenge", "/api/skill-packs.json",
  "/api/index/register", "/api/index/check", "/api/index/validate", "/api/index/owner-choice", "/api/x402-economy", "/api/gateway-status", "/api/selfcheck",
  "/api/wish", "/api/route/execute", "/api/skill-packs",
  "/api/health", "/api/route/external-debug", "/api/market",
  "/api/mpp-index", "/api/mpp-leaderboard", "/api/mpp-index/register",
  // Free refund-ledger lookup by settlement tx (app.get/post in server.js), quoted by /docs#why.
  "/api/refunds", "/api/refunds/lookup",
  // The Lightning refund claim (src/lightning-refunds.js): served only while a
  // Lightning wire is switched on, which a CI boot leaves off; the wiki names
  // it with that condition.
  "/api/lightning/refund-claim",
  // The Onramp link (src/onramp-session.js): registered only while its three
  // CDP_ONRAMP_* settings are set, which a CI boot leaves unset; the
  // configuration reference names it with that condition.
  "/api/onramp-session",
  // Card front door (Stripe): served outside CATALOG, mounted with STRIPE_SECRET_KEY.
  "/api/buy", "/api/subscribe", "/api/credits/checkout", "/api/credits/claim", "/api/credits/balance",
  // Revoke a presented credits key (one answer for every key), mounted with the credits store.
  "/api/credits/revoke",
]);

// A walkthrough's approval step ("4. User approves the ~$0.010 USDC payment")
// states the price of the call its block makes, with no route on its own line,
// so no check above reads it: one was left at ten times the price when the
// route's own line two rows up was repriced. The price it states, or null.
function approvalPrice(line) {
  const m = /\bapprov\w*\s+(?:the\s+)?~?\$(\d+\.\d+)/i.exec(line);
  return m ? m[1] : null;
}
ok(approvalPrice("4. User approves the ~$0.010 USDC payment") === "0.010" && approvalPrice("Approve $0.02 to continue") === "0.02" && approvalPrice("costs $0.010") === null, "control: an approval step's price is read, other prices are not");

let deadRoutes = 0, priceMismatches = 0, badSlugLinks = 0, exactCounts = 0, wrongFirstAsk = 0, approvalsJudged = 0;
for (const file of files) {
  const rel = relative(ROOT, file);
  const text = readFileSync(file, "utf8");
  // The catalog routes named so far in the current block (lines between two
  // blank lines): an approval step is judged against the block's one route.
  let blockRoutes = new Set();

  // 1 + 2. Routes, and a price only where the line is unambiguous.
  //
  // Line-scoped on purpose. A 60-char window after the route bled into the NEXT
  // markdown table row and reported a tier cap as that route's price - a gate
  // that cries wolf gets switched off, so it only judges a price when the line
  // contains exactly one catalog route and exactly one price.
  for (const rawLine of text.split("\n")) {
    // Source-tree paths and GitHub links are not site routes.
    const line = rawLine;
    const isSourceRef = /src\/tools\/|github\.com|blob\/main/.test(line);
    const routesOnLine = [];
    // `/api/` AND `/v1/`. This matched only /api/ until 2026-08-24, and every
    // outcome-priced report lives under /v1/ - so the eleven-row report price
    // table in the README, and the same prices restated across the wiki, were
    // invisible to the one gate that exists to catch a price copied by hand and
    // left behind. They went a day stale through a repricing with this green.
    for (const m of line.matchAll(/`?(\/(?:api|v1)\/[a-zA-Z0-9/_.-]+?)`?(?=[\s,)|`"'\]]|$)/g)) {
      let path = m[1].replace(/[.,;:]+$/, "");
      // A path on another site (a badge or record service's own /api/ URL) is not ours.
      if (onOtherHost(line, m.index)) continue;
      if (path.startsWith("/api/skill/")) continue;
      if (path.includes("{") || path.includes("<") || path.includes(":")) continue;
      if (KNOWN_NON_CATALOG.has(path) || path.startsWith("/api/memory")) continue;
      // "/docs/api/explorer" contains "/api/explorer" but is not that route.
      if (line.includes("/docs" + path)) continue;
      routesOnLine.push(path);
    }
    for (const path of routesOnLine) {
      if (!routeByPath.has(path) && !CONFIG_GATED_ROUTES.has(path)) {
        // An illustrative snippet defining a NEW tool is not a dead reference.
        if (/route:\s*"|example|e\.g\.|your own|placeholder/i.test(line)) continue;
        if (isSourceRef) continue;
        deadRoutes++;
        if (deadRoutes <= 12) console.error(`  dead route: ${rel} -> ${path}`);
      }
    }
    const pricesOnLine = [...line.matchAll(/\$(\d+\.\d+)/g)].map((m) => m[1]);

    if (!line.trim()) blockRoutes = new Set();
    for (const r of routesOnLine) if (routeByPath.has(r)) blockRoutes.add(r);
    const approved = routesOnLine.length === 0 ? approvalPrice(line) : null;
    if (approved !== null && blockRoutes.size === 1) {
      approvalsJudged++;
      const [route] = blockRoutes;
      const real = String(routeByPath.get(route).price).replace("$", "");
      if (Number(approved) !== Number(real)) {
        priceMismatches++;
        if (priceMismatches <= 12) console.error(`  price: ${rel} -> the approval step for ${route} says $${approved}, catalog says $${real}`);
      }
    }

    // Pack price tables key on a /skills/<slug> LINK, not a route and not a
    // backticked slug, so neither check above looked at them - found when a
    // reprice left three wiki rows stale and this gate stayed green.
    const dual = line.match(DUAL_PRICE_RE);
    if (pricesOnLine.length === 1 || (pricesOnLine.length === 2 && dual)) {
      const packs = [...line.matchAll(/\/skills\/([a-z0-9-]+)/g)].map((m) => m[1]).filter((sl) => priceBySlug.has(`skill-${sl}`));
      if (dual) dualSeen++;
      if (new Set(packs).size === 1) {
        const real = String(priceBySlug.get(`skill-${packs[0]}`)).replace("$", "");
        const stated = dual ? (stockOn ? dual[2] : dual[1]) : pricesOnLine[0];
        if (Number(stated) !== Number(real)) {
          priceMismatches++;
          if (priceMismatches <= 12) console.error(`  price: ${rel} -> pack ${packs[0]} says $${stated}${dual ? ` for a server ${stockOn ? "with" : "without"} a stock data provider` : ""}, catalog says $${real}`);
        }
      }
    }

    // Slug-keyed price tables. The catalog table that carried TWELVE wrong
    // prices states them next to `slug` in backticks, not next to a /api/ route,
    // so a route-only check never looked at the worst file in the repo.
    if (routesOnLine.length === 0 && pricesOnLine.length === 1) {
      const slugs = [...line.matchAll(/`([a-z0-9][a-z0-9-]{2,})`/g)].map((m) => m[1]).filter((sl) => priceBySlug.has(sl));
      if (slugs.length === 1) {
        const real = String(priceBySlug.get(slugs[0])).replace("$", "");
        if (Number(pricesOnLine[0]) !== Number(real)) {
          priceMismatches++;
          if (priceMismatches <= 12) console.error(`  price: ${rel} -> \`${slugs[0]}\` says $${pricesOnLine[0]}, catalog says $${real}`);
        }
      }
    }

    // N routes and N prices on one row are PAIRED IN ORDER. The one-and-one
    // rule below is the safe case; a row like
    //   | `POST /v1/dossier` · `/v1/dossier/max` | $0.85 · $1.10 | ... |
    // has two of each and was skipped as ambiguous, which is most of the README
    // report table. It went a day stale through a repricing with this gate
    // green, and restoring the stale figures still passed. Pairing positionally
    // is what a reader does with that row, so it is what the check should do.
    // Only when the counts match and every route is a real one, so a sentence
    // that happens to mention two routes and two unrelated figures is untouched.
    const pairable = routesOnLine.length > 1
      && routesOnLine.length === pricesOnLine.length
      && routesOnLine.every((r) => routeByPath.has(r));
    if (pairable) {
      for (let i = 0; i < routesOnLine.length; i++) {
        const real = String(routeByPath.get(routesOnLine[i]).price).replace("$", "");
        if (Number(pricesOnLine[i]) !== Number(real)) {
          priceMismatches++;
          if (priceMismatches <= 12) console.error(`  price: ${rel} -> ${routesOnLine[i]} says $${pricesOnLine[i]}, catalog says $${real}`);
        }
      }
    }

    if (routesOnLine.length === 1 && pricesOnLine.length === 1 && routeByPath.has(routesOnLine[0])) {
      // "from $X" beside such a route is the least a served request pays, never its list floor.
      const row = routeByPath.get(routesOnLine[0]);
      const real = row.fromServed !== null && /\bfrom \$/.test(line) ? String(row.fromServed) : String(row.price).replace("$", "");
      if (Number(pricesOnLine[0]) !== Number(real)) {
        priceMismatches++;
        if (priceMismatches <= 12) console.error(`  price: ${rel} -> ${routesOnLine[0]} says $${pricesOnLine[0]}, catalog says $${real}`);
      }
    }

    // 5. -32042 is the tasks path's ask only; a first ask is a tool result.
    if (line.includes("32042") && (!/task/i.test(line) || /(?:paid )?call answers JSON-RPC error `?-32042/.test(line))) {
      wrongFirstAsk++;
      if (wrongFirstAsk <= 8) console.error(`  first ask: ${rel} -> "${line.trim().slice(0, 140)}"`);
    }
  }

  // 3. /tools/<slug> and /skills/<slug> links must resolve.
  // Only SITE links, never repo paths: "src/tools/x402-kit.js" is a module, not
  // a tool page, and matching it reported four phantom dead links.
  for (const m of text.matchAll(/(?:agent402\.tools|\]\(|^|\s)(\/tools\/([a-z0-9-]+))/gm)) {
    const slug = m[2];
    const at = m.index ?? 0;
    const ctx = text.slice(Math.max(0, at - 30), at + 40);
    if (/src\/tools|github\.com|blob\/main|\.js/.test(ctx)) continue;
    if (slug === "category" || priceBySlug.has(slug)) continue;
    badSlugLinks++;
    if (badSlugLinks <= 12) console.error(`  dead tool link: ${rel} -> /tools/${slug}`);
  }
  for (const m of text.matchAll(/\/skills\/([a-z0-9-]+)/g)) {
    if (packSlugs.has(m[1])) continue;
    // A repository path (blob/main/skills/<dir>/...) is a file, not a pack page.
    if (/github\.com\/[^\s)]*\/(?:blob|tree)\/main$/.test(text.slice(Math.max(0, (m.index ?? 0) - 80), m.index ?? 0))) continue;
    // A folder on the reader's machine or in a checkout (~/.claude/skills/<name>,
    // ~/.openclaw/skills/<name>, ./skills/<dir>) is where a skill file goes, not a pack page.
    if (/(?:\.claude|\.openclaw|\.)$/.test(text.slice(Math.max(0, (m.index ?? 0) - 10), m.index ?? 0))) continue;
    badSlugLinks++;
    if (badSlugLinks <= 12) console.error(`  dead pack link: ${rel} -> /skills/${m[1]}`);
  }

  // 4. Exact catalog counts must not appear in docs - they rot on every commit
  //    that adds a tool. The house rule is evergreen ("500+", "100+").
  const total = routeByPath.size;
  for (const bad of [String(total), String((packs.packs || []).length)]) {
    const re = new RegExp(`(?<![\\d.+])${bad}(?!\\+)(?![\\d.])\\s*(tools|endpoints|skill packs|packs)`, "gi");
    for (const m of text.matchAll(re)) {
      exactCounts++;
      if (exactCounts <= 8) console.error(`  exact count: ${rel} -> "${m[0].trim()}" (use an evergreen form)`);
    }
  }
}

ok(dualSeen > 0, `the docs' two-state pack prices are read against this server's state (${dualSeen} lines, stock data provider ${stockOn ? "on" : "off"})`);
ok(deadRoutes === 0, `no documentation references a route the server does not serve (${deadRoutes} found)`);
ok(approvalsJudged >= 3, `walkthrough approval steps are read against their block's route (${approvalsJudged} judged)`);
ok(priceMismatches === 0, `every price stated beside a route, or in a walkthrough's approval step, matches the catalog (${priceMismatches} mismatched)`);
ok(badSlugLinks === 0, `every /tools and /skills link resolves to a real entry (${badSlugLinks} dead)`);
ok(exactCounts === 0, `no doc hard-codes an exact catalog count (${exactCounts} found)`);
ok(wrongFirstAsk === 0, `no doc says the connector's first payment ask is JSON-RPC -32042 (${wrongFirstAsk} found; it is a tool result, -32042 is the tasks path)`);

// The /v1 section (moved from the README to the wiki's LLM-Gateway page, which
// the README links) names every /v1 route the served catalog lists, so
// a new wire or route (the Gemini wire, transcription, image edits) is in the
// table a reader scans. A brace form (`/v1/{nano,pro}/messages`) names each.
{
  const gatewayPage = readFileSync(join(ROOT, "wiki", "LLM-Gateway.md"), "utf8");
  const readme = gatewayPage.slice(gatewayPage.indexOf("\n## LLM gateway (`/v1`)"));
  ok(gatewayPage.includes("\n## LLM gateway (`/v1`)") && readFileSync(join(ROOT, "README.md"), "utf8").includes("https://github.com/MikeyPetrillo/Agent402/wiki/LLM-Gateway#"), "the /v1 section is on the wiki's LLM-Gateway page and the README links it");
  const named = new Set();
  for (const m of readme.matchAll(/`(?:(?:POST|GET) )?(\/v1[^`\s]*)`/g)) {
    let forms = [m[1]];
    for (let b; forms.some((x) => /\{[^}]+\}/.test(x));) forms = forms.flatMap((x) => (b = /\{([^}]+)\}/.exec(x)) ? b[1].split(",").map((v) => x.replace(b[0], v.trim())) : [x]);
    for (const f of forms) named.add(f);
  }
  const v1 = (pricing.endpoints || []).map((e) => e.route || e.path).filter((r) => /^\/v1\//.test(r || ""));
  const unnamed = v1.filter((r) => !named.has(r));
  ok(v1.length >= 20 && unnamed.length === 0, `the /v1 section the README links names every served /v1 route (${v1.length} served${unnamed.length ? `; missing ${unnamed.join(", ")}` : ""})`);
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
