// /robots.txt encodes Agent402's crawl posture: every major LLM crawler is
// *explicitly* allowed (because the catalog is FOR them), while the paths that
// are private, bearer-scoped or retired are refused to all of them.
//
// THIS TEST ASSERTS THE OUTCOME, NOT THE TEXT, and the reason is a live defect
// it would have caught. A crawler obeys the one group that names it and no
// other (RFC 9309). Each named agent used to get `User-agent: X / Allow: /`
// plus three rules, while the fourteen private disallows lived only under
// `User-agent: *` - so none of them reached a named crawler, and the
// wallet-keyed memory rows, the receipt pages and the proof-of-work challenge
// endpoint were crawlable by every search and AI bot we welcome. A rule added
// specifically to stop one of those crawls had no effect on the crawler it was
// written for. The old test looked for `Disallow: /api/memory` with a regex,
// anywhere in the file, and passed the whole time: it never worked out which
// group a named bot follows. So the checks below run the repo's OWN robots
// parser (parseRobots/robotsAllows, src/tools/kit.js - the same code our
// crawler obeys on other people's sites) over the SERVED document and ask what
// each named agent is actually allowed to fetch. A control proves the check
// can fail: the old grouping is rebuilt in memory and must come out permissive.
//
// Locked here:
//   1. Content-type is text/plain (otherwise crawlers do not trust it).
//   2. Every documented LLM crawler has its own group with an explicit Allow: /.
//   3. Googlebot, Bingbot, GPTBot and ClaudeBot are REFUSED the private paths
//      and still ALLOWED the catalog pages and the machine-readable surfaces.
//   4. An unnamed crawler gets the same refusals from the wildcard group.
//   5. Nothing listed in the sitemap is disallowed to a named crawler (the
//      failure this change could introduce, in the other direction).
//   6. The sitemap reference and the machine-readable catalogs hint survive.
//
//   node scripts/test-robots-policy.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { parseRobots, robotsAllows } from "../src/tools/kit.js";

// The origin the server is told it is served at (BASE_URL): robots.txt names
// its sitemap and crawl policy on it. The requests go to the port the server bound.
const SITE = "http://robots-policy.test";
let srv = null;

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); try { srv?.child.kill("SIGKILL"); } catch { /* gone */ } process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

try {
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  srv = await bootServer({
    stores: "robots-policy",
    env: {
      FREE_MODE: "true", BASE_URL: SITE,
      X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off",
      MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    },
  });
  const BASE = srv.url;

  const res = await fetch(`${BASE}/robots.txt`);
  ok(res.status === 200, `/robots.txt -> 200 (got ${res.status})`);
  ok((res.headers.get("content-type") || "").includes("text/plain"), `content-type is text/plain (got ${res.headers.get("content-type")})`);
  const txt = await res.text();
  const groups = parseRobots(txt);
  const allows = (ua, path) => robotsAllows(groups, ua, path).allowed;

  // Every documented LLM crawler. If one of these silently drops, the catalog
  // is invisible to that crawler - losing reach to a sizable audience.
  const LLM_BOTS = [
    "GPTBot",            // OpenAI
    "OAI-SearchBot",     // OpenAI search
    "ChatGPT-User",      // ChatGPT user-triggered
    "ClaudeBot",         // Anthropic
    "anthropic-ai",      // Anthropic
    "PerplexityBot",     // Perplexity
    "Google-Extended",   // Gemini training
    "Applebot-Extended", // Apple Intelligence
    "CCBot",             // Common Crawl (LLM training data)
    "Bytespider",        // ByteDance
    "Amazonbot",         // Amazon
    "cohere-ai",         // Cohere
    "Meta-ExternalAgent",// Meta AI
    "SmitheryBot",       // registry backlink / listing scanner
  ];
  for (const bot of LLM_BOTS) {
    const re = new RegExp(`User-agent:\\s*${bot}\\s*\\n\\s*Allow:\\s*/`, "i");
    ok(re.test(txt), `robots.txt explicitly Allows ${bot} (own group + Allow: /)`);
  }

  // ---- the outcome, per named crawler -------------------------------------
  // Private or bearer-scoped: a crawler that fetches one of these gets a 4xx,
  // which a search console reports back as a crawl error on a healthy site.
  const REFUSED = [
    ["/api/memory", "wallet-keyed rows, one owner each"],
    ["/r/x", "a paid report, the session id is the bearer"],
    ["/m/x", "a monitor report, same"],
    ["/__operator", "the operator surfaces"],
    ["/api/buy", "the checkout endpoint"],
    ["/api/convert/json-to-yaml", "a retired namespace, nothing lives there"],
  ];
  // The catalog itself: naming a crawler is a welcome, and it has to stay one.
  const ALLOWED = [
    ["/tools/hash", "a tool page"],
    ["/api/pricing", "the price list"],
    ["/openapi.json", "the OpenAPI document"],
    ["/.well-known/x402", "the x402 manifest"],
    ["/marketplace", "the seller roster"],
    ["/llms.txt", "the agent catalog"],
  ];
  const NAMED = ["Googlebot", "Bingbot", "GPTBot", "ClaudeBot"];
  for (const ua of NAMED) {
    for (const [path, why] of REFUSED) ok(!allows(ua, path), `${ua} is refused ${path} (${why})`);
    for (const [path, why] of ALLOWED) ok(allows(ua, path), `${ua} is allowed ${path} (${why})`);
  }
  // A crawler we do not name follows the wildcard group and gets the same answer.
  for (const [path] of REFUSED) ok(!allows("some-unnamed-bot/1.0", path), `an unnamed crawler is refused ${path}`);
  for (const [path] of ALLOWED) ok(allows("some-unnamed-bot/1.0", path), `an unnamed crawler is allowed ${path}`);

  // CONTROL: the check must be able to fail. Rebuild the old shape - the
  // private rules in the wildcard group only - and the same parser must call
  // it permissive for a named crawler. A green run is only believed once the
  // parser has been shown to catch the defect this test exists for.
  const oldShape = [
    "User-agent: Googlebot", "Allow: /", "Disallow: /api/market/", "",
    "User-agent: *", "Allow: /", "Disallow: /api/memory", "Disallow: /api/pow/", "Disallow: /r/", "",
  ].join("\n");
  const oldGroups = parseRobots(oldShape);
  ok(
    ["/api/memory", "/api/pow/challenge", "/r/x"].every((p) => robotsAllows(oldGroups, "Googlebot", p).allowed),
    "control: with the private rules in the wildcard group only, the parser reports Googlebot allowed (so a regression to that shape fails the checks above)",
  );
  ok(
    ["/api/memory", "/api/pow/challenge", "/r/x"].every((p) => !robotsAllows(oldGroups, "unnamed-bot", p).allowed),
    "control: the same wildcard-only document still refuses an unnamed crawler (the defect is the grouping, not the rules)",
  );

  // Priced routes are closed to crawlers (an unpaid fetch is a 402, not a
  // page); the documented machine-readable surfaces stay open by explicit
  // Allow, and the seller-scoped index view stays closed beside them.
  const PRICED = ["/api/uuid", "/api/hash", "/api/search", "/api/edgar-company-lookup", "/api/skill/financial-analysis"];
  const SURFACES = ["/api/pricing", "/api/find?q=hash", "/api/route?q=ocr", "/api/index", "/api/index?limit=1", "/api/stats", "/api/status", "/api/reliability", "/api/leaderboard", "/api/cacheable", "/api/cache-stats", "/api/rails", "/api/revenue", "/api/revenue/daily", "/api/calls/daily", "/api/mpp-index", "/api/mpp-leaderboard", "/api/solana-leaderboard", "/api/x402-economy", "/api/x402-stats", "/api/skill-packs.json", "/api/refunds/lookup?tx=0x1", "/api/refunds?tx=0x1", "/api/gateway-status", "/api/wishes"];
  const SEARCH = ["Googlebot", "Bingbot", "Applebot", "DuckDuckBot", "some-unnamed-bot/1.0"];
  const AI_AGENTS = ["GPTBot", "ClaudeBot", "PerplexityBot", "ChatGPT-User", "Claude-Web"];
  for (const ua of SEARCH) {
    for (const p of PRICED) ok(!allows(ua, p), `${ua} is refused the priced route ${p}`);
    for (const p of SURFACES) ok(allows(ua, p), `${ua} is allowed the documented surface ${p}`);
    ok(!allows(ua, "/api/index?seller=example.test") && !allows(ua, "/api/index?limit=1&seller=example.test") && !allows(ua, "/base?seller=example.test"), `${ua} is refused the seller-scoped views`);
  }
  // The free path's first step: /agents.md tells an agent to GET the
  // proof-of-work challenge, so every named AI agent may fetch it, while the
  // search engines and the unnamed crawler stay off it (JSON, not a page).
  const POW = ["/api/pow/challenge?slug=hash", "/api/pow"];
  for (const ua of [...AI_AGENTS, "Claude-User", "Perplexity-User", "OAI-SearchBot", "SmitheryBot"]) for (const p of POW) ok(allows(ua, p), `${ua} may fetch ${p}, the step agents.md names`);
  for (const ua of SEARCH) ok(!allows(ua, "/api/pow/challenge?slug=hash"), `${ua} is refused the proof-of-work challenge (not a page)`);
  // The data-only crawlers (no agent fetches under these names) keep the pages and quotes, not the challenge.
  for (const ua of ["CCBot", "Bytespider", "cohere-ai", "Meta-ExternalAgent"]) {
    ok(!allows(ua, "/api/pow/challenge?slug=hash") && allows(ua, "/api/pricing") && allows(ua, "/tools/hash"), `${ua} (a training crawler) is refused the proof-of-work challenge and keeps the pages`);
  }
  {
    const agentsMd = await (await fetch(`${BASE}/agents.md`)).text();
    const told = [...agentsMd.matchAll(/\/api\/pow\/[A-Za-z0-9_/?=.-]*/g)].map((m) => m[0]);
    ok(told.length > 0 && told.every((p) => ["GPTBot", "ClaudeBot", "Claude-User", "ChatGPT-User"].every((ua) => allows(ua, p))), `every /api/pow/ path agents.md tells an agent to fetch is open to the named AI agents (${told.join(", ")})`);
  }
  // The AI agents keep reading per-route quotes: the close is a search-engine rule.
  for (const ua of AI_AGENTS) {
    for (const p of PRICED) ok(allows(ua, p), `${ua} may still read the priced route ${p}`);
    for (const p of SURFACES) ok(allows(ua, p), `${ua} is allowed the documented surface ${p}`);
    ok(!allows(ua, "/api/index?seller=example.test") && !allows(ua, "/base?seller=example.test"), `${ua} is refused the seller-scoped views`);
  }
  ok((txt.match(/^Disallow:\s*\/api\/\s*$/mg) || []).length === SEARCH.length, "robots.txt closes /api/ in the four search-engine groups and the wildcard group only");
  // Endpoints only a page's own scripts call (the analytics consent bit, and
  // the page counter's library, config and event intake under /e/) are closed
  // in EVERY group: the crawler these were written for follows an AI group,
  // which the /api/ close never reaches. What an agent reads stays open, and
  // so does /api/stats, whose figures a page's own text waits on.
  const PAGE_SCRIPT_ONLY = ["/api/consent-region", "/e/static/array.js", "/e/array/phc_x/config.js", "/e/e/?ip=0"];
  const AGENT_READS = ["/api/pricing", "/api/stats", "/openapi.json", "/llms.txt", "/llms-full.txt", "/mcp", "/agents.md", "/.well-known/x402"];
  const EVERY_GROUP = [...new Set([...groups.flatMap((g) => g.agents || []), "some-unnamed-bot/1.0"])].filter((ua) => ua !== "*");
  ok(EVERY_GROUP.length > 20, `every crawler group is read (${EVERY_GROUP.length} names)`);
  for (const ua of EVERY_GROUP) {
    const open = PAGE_SCRIPT_ONLY.filter((p) => allows(ua, p)), shut = AGENT_READS.filter((p) => !allows(ua, p));
    ok(open.length === 0 && shut.length === 0, `${ua} is kept off the page-script endpoints and keeps what an agent reads${open.length ? ` (open: ${open.join(", ")})` : ""}${shut.length ? ` (closed: ${shut.join(", ")})` : ""}`);
  }
  {
    // Control: the same paths in the wildcard group only leave a named crawler on them.
    const wildOnly = parseRobots("User-agent: GPTBot\nAllow: /\n\nUser-agent: *\nAllow: /\nDisallow: /api/consent-region\nDisallow: /e/\n");
    ok(robotsAllows(wildOnly, "GPTBot", "/api/consent-region").allowed && robotsAllows(wildOnly, "GPTBot", "/e/static/array.js").allowed, "control: with the two lines in the wildcard group only, a named crawler is still allowed both");
    // Control: the /e/ line is a directory, so a page whose path starts with the same letter stays open.
    ok(["/examples", "/ecosystem", "/e"].every((p) => allows("GPTBot", p) && allows("Googlebot", p)), "control: /e/ closes the directory, not a page whose path begins with e");
  }
  // Longest-match control: the parser must prefer the longer Allow over the
  // shorter Disallow, or every surface check above would be vacuous.
  const lm = parseRobots("User-agent: *\nAllow: /api/pricing\nDisallow: /api/\n");
  ok(robotsAllows(lm, "x", "/api/pricing").allowed && !robotsAllows(lm, "x", "/api/other").allowed, "control: the parser applies longest match (Allow /api/pricing beats Disallow /api/)");

  // ---- nothing we ask to be indexed may be refused -------------------------
  // The failure this change could introduce in the other direction: a sitemap
  // that lists a URL robots.txt refuses is a self-inflicted crawl error.
  const sm = await (await fetch(`${BASE}/sitemap.xml`)).text();
  const locs = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  ok(locs.length > 10, `sitemap.xml lists URLs to check (got ${locs.length})`);
  const blocked = [];
  for (const loc of locs) {
    const p = new URL(loc).pathname;
    for (const ua of NAMED) if (!allows(ua, p)) blocked.push(`${ua} ${p}`);
  }
  ok(blocked.length === 0, `no sitemap URL is disallowed to a named crawler${blocked.length ? `:\n  ${blocked.slice(0, 10).join("\n  ")}` : ""}`);

  // Sitemap reference and the orientation hint.
  ok(txt.includes(`Sitemap: ${SITE}/sitemap.xml`), `robots.txt references Sitemap: ${SITE}/sitemap.xml`);
  ok(txt.includes("/llms.txt") && txt.includes("/openapi.json"), "robots.txt advertises /llms.txt + /openapi.json as machine-readable catalogs");
  ok(/^# Crawling this catalog/m.test(txt) && txt.includes(`${SITE}/crawler`), "robots.txt points crawlers at the crawl policy page");

  const signalGroups = txt.split(/^User-agent: /m).slice(1);
  ok(signalGroups.length > 20 && signalGroups.every((g) => (g.match(/^Content-Signal: search=yes, ai-input=yes, ai-train=yes$/mg) || []).length === 1), `every one of the ${signalGroups.length} crawler groups states the content signal once`);

  console.log(`\n${pass} passed (${LLM_BOTS.length} LLM bots allowed; ${NAMED.length} named crawlers checked by outcome)`);
  await srv.stop();
  process.exit(0);
} catch (e) {
  fail(e?.stack || String(e));
}
