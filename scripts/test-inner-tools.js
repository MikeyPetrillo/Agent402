#!/usr/bin/env node
// A tool that runs another tool's handler in process cannot ship undeclared.
//
// The credits gate refuses a tool before any hold when the holder's "May not
// buy" list ticks the topic of a tool it declares it runs
// (src/credits-categories.js: the packs' steps, the bundles' legs, TOOL_RUNS).
// This suite holds src/tools to that:
//   1. every use of another tool's `.handler` goes through innerTool
//      (src/inner-tool.js); the few that wrap a tool's OWN handler are pinned;
//   2. every kit that calls innerTool names, as string literals, only tools
//      its own tools declare (read from the source, against the kits' real
//      definitions), so a new inner tool fails here until it is declared;
//   3. the net itself: under a credits call with topics ticked an inner tool
//      in a ticked topic is not run, the run is marked and one line is
//      logged; with no such call nothing is read or changed.
// The gate's half (refused before any hold, never charged) is in
// scripts/lib/credits-topics-cases.js, on both stores.
//
//   node scripts/test-inner-tools.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readdirSync, readFileSync } from "node:fs";
import { runWithTicked, innerTool, INNER_BLOCKED_CODE } from "../src/inner-tool.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const DIR = new URL("../src/tools/", import.meta.url);
const files = readdirSync(DIR).filter((f) => f.endsWith(".js")).sort();
const code = (f) => readFileSync(new URL(f, DIR), "utf8").split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l));

// ---- 1. no handler of another tool is run around the helper -------------------------
{
  // A tool's own handler, wrapped or read by its own kit: [uses, why].
  const OWN = {
    "ambiguous-date.js": [2, "wraps each of its own tools' handlers with the date-order note"],
    "cdp-kit.js": [1, "ownSqlQuery: the server's own read through the onchain-sql handler, never a buyer's call"],
    "crawl-kit.js": [2, "marks its own tools' answers as untrusted text"],
    "gov-kit.js": [4, "adds the source credit to its own geo-lookup answer"],
    "html-kit.js": [1, "the handlers of its own tools by slug, for the server's worker and the packs (which wrap them, skill-runner lookupHandler)"],
    "hyperliquid-shared.js": [1, "wraps each of its own tools' handlers with the freshness reading"],
    "provenance.js": [2, "marks the answers of the tools a kit passes it as untrusted text"],
    "skill-runner.js": [1, "the room-types pack's own handler, kept beside its batch route"],
    "solana-intel-kit.js": [2, "marks its own tools' answers as untrusted text"],
    "x-data-kit.js": [2, "marks its own tools' answers as untrusted text"],
  };
  const USE = /\.handler\b/;
  const wrong = [];
  let read = 0;
  for (const f of files) {
    const uses = code(f).filter((l) => USE.test(l) && !/typeof [\w.?]+\.handler [!=]==/.test(l));
    read += uses.length;
    const kept = OWN[f]?.[0] ?? 0;
    if (uses.length !== kept) wrong.push(`${f}: ${uses.length} use(s) of a .handler, ${kept} kept - ${uses.map((l) => l.trim().slice(0, 90)).join(" | ").slice(0, 400)}`);
  }
  ok(files.length >= 150 && read >= 10 && wrong.length === 0, `every tool that runs another tool's handler does it through innerTool (${files.length} kits read)${wrong.length ? ` - ${wrong.join(" || ")}` : ""}`);
  // A handler built for another kit's tool (make...Handler("slug"), imageTierHandler("slug")) is that tool too.
  const BUILT = /\b(?:make[A-Z]\w*Handler|imageTierHandler)\(/;
  const OWN_BUILT = {
    "llm-gateway-kit.js": [1, "v1-images runs its own tier through the images kit's shared code"],
    "coin-alert-kit.js": [1, "its own register handler, from the shared webhook code (no other tool runs)"],
    "policy-alert-kit.js": [1, "its own register handler, from the shared webhook code (no other tool runs)"],
  };
  const loose = [];
  for (const f of files) {
    const src = code(f);
    const made = new Set([...src.join("\n").matchAll(/(?:function|const) ((?:make[A-Z]\w*Handler|imageTierHandler))\b/g)].map((m) => m[1]));
    const borrowed = src.filter((l) => BUILT.test(l) && !/^\s*(?:export )?(?:async )?function /.test(l) && ![...made].some((n) => l.includes(`${n}(`)) && !/\binnerTool\(/.test(l));
    const kept = OWN_BUILT[f]?.[0] ?? 0;
    if (borrowed.length !== kept) loose.push(`${f}: ${borrowed.map((l) => l.trim().slice(0, 100)).join(" | ")}`);
  }
  ok(loose.length === 0, `a handler built for another kit's tool is run through innerTool too${loose.length ? ` - ${loose.join(" || ")}` : ""}`);
  ok(USE.test("const h = other.handler;") && USE.test("return t.handler(input);") && !USE.test("    handler: async (input) => 1,"), "control: a read and a call of another tool's handler are seen; a tool's own definition is not");
}

// ---- 2. every kit that runs inner tools declares the ones it names ------------------
{
  const tools = new Map(), fileOf = new Map();
  for (const f of files.filter((x) => !/-worker\.js$/.test(x))) {
    const mod = await import(new URL(f, DIR));
    for (const v of Object.values(mod)) if (Array.isArray(v)) for (const t of v) if (t && typeof t === "object" && typeof t.slug === "string" && typeof t.route === "string" && !tools.has(t.slug)) { tools.set(t.slug, t); fileOf.set(t.slug, f); }
  }
  const { creditsRunsOf, registerCreditsRuns, TOOL_RUNS } = await import("../src/credits-categories.js");
  const { creditsPay } = await import("../src/credits-coverage.js");
  const { SKILL_PACKS } = await import("../src/skills.js");
  const { PACK_STEPS } = await import("../src/tools/skill-runner.js");
  const { BUNDLE_LEGS } = await import("../src/tools/bundle-kit.js");
  const { PERP_SIGNAL_LEGS } = await import("../src/tools/signal-feed-kit.js");
  // As server.js registers them (pinned there by scripts/lib/credits-topics-cases.js).
  registerCreditsRuns([...SKILL_PACKS.map((p) => [`skill-${p.slug}`, p.toolSlugs || []]), ...Object.entries(BUNDLE_LEGS), ["perp-signal", PERP_SIGNAL_LEGS]]);
  // A word in a kit that is also some tool's slug and is not that tool: [file, word] with why.
  const NOT_RUN = {
    "domain-audit-kit.js": { llm: "the category key" },
    "dossier-kit.js": { llm: "the category key", research: "a tag" },
    "recall-report-kit.js": { llm: "the category key", research: "a tag" },
    "token-brief-kit.js": { llm: "the category key", moderate: "a risk level" },
    "token-risk-kit.js": { llm: "the category key" },
    "dub-kit.js": { base64: "the encoding of the audio" },
    "image-describe-kit.js": { answer: "a field name", base64: "the encoding of the picture" },
    "redact-chat-kit.js": { llm: "the category key" },
    "pdf-summarize-kit.js": { summarize: "a tag" },
    "llm-gemini-kit.js": { llm: "the category key" },
    "weather-report-kit.js": { "degree-days": "a tag" },
    "ticker-pack-kit.js": { llm: "the category key", research: "a tag" },
    "linkedin-article-kit.js": { llm: "the category key", base64: "the encoding of a picture" },
    "video-join-kit.js": { base64: "the encoding of the audio" },
    "signal-feed-kit.js": { "perp-funding-screener": "a tool named in the description", "funding-screener": "a tool named in the description" },
  };
  // Kits whose inner tool is chosen by the request or mid-run: how each is held.
  const CHOSEN_AT_RUN = {
    "batch-kit.js": "the tool its body names is read before the hold (server.js priceFor, pinned in scripts/lib/credits-topics-cases.js)",
    "decide-kit.js": "never paid from credits (it pays outside sellers); the net stops a ticked inner tool",
    "route-execute.js": "never paid from credits (it pays outside sellers); the net stops a ticked inner tool",
    "skill-runner.js": "its steps are the registered pack steps (src/pack-step-guards.js), walked pack by pack below",
  };
  const composing = files.filter((f) => code(f).some((l) => /\binnerTool\(/.test(l)));
  const wrong = [];
  let named = 0;
  for (const f of composing) {
    if (CHOSEN_AT_RUN[f]) continue;
    const outers = [...tools.values()].filter((t) => fileOf.get(t.slug) === f).map((t) => t.slug);
    const declared = new Set(outers.flatMap((s) => creditsRunsOf(s)));
    if (!declared.size) { wrong.push(`${f}: runs inner tools and none of its tools (${outers.join(", ")}) declares any`); continue; }
    const literals = new Set([...code(f).join("\n").matchAll(/["'`]([a-z0-9][a-z0-9-]{1,60})["'`]/g)].map((m) => m[1]));
    for (const s of literals) {
      if (!tools.has(s) || fileOf.get(s) === f || NOT_RUN[f]?.[s]) continue;
      named++;
      if (!declared.has(s)) wrong.push(`${f}: names the tool ${s}, which none of its tools declares (src/credits-categories.js TOOL_RUNS)`);
    }
    for (const s of declared) if (!tools.has(s)) wrong.push(`${f}: declares ${s}, which is no tool`);
  }
  ok(composing.length >= 20 && named >= 40 && wrong.length === 0, `every kit that runs inner tools declares each one it names (${composing.length} kits, ${named} inner tools)${wrong.length ? ` - ${wrong.join(" || ")}` : ""}`);
  for (const f of Object.keys(NOT_RUN)) if (!composing.includes(f)) wrong.push(f);
  ok(Object.keys(CHOSEN_AT_RUN).every((f) => composing.includes(f)) && Object.keys(NOT_RUN).every((f) => composing.includes(f)), "the two lists above name only kits that run inner tools");
  // ---- a tool that returns another tool's data through shared code ---------------------
  // No handler runs, so innerTool sees nothing: a kit that imports a function
  // of another kit whose tools are in a topic none of its own is in either
  // declares a tool of that kit, or is listed here with why it is a different
  // product. A new import of that kind fails until one of the two is done.
  const SHARED_CODE = {
    "coin-alert-kit.js": { "price-webhook-kit.js": "builds its own register handler from the shared webhook code; no other tool's data is returned" },
    "policy-alert-kit.js": { "price-webhook-kit.js": "builds its own register handler from the shared webhook code; no other tool's data is returned" },
    "companies-house-kit.js": { "enrich-kit.js": "a JSON fetch helper, pointed at its own source" },
    "company-registry-kit.js": { "enrich-kit.js": "a JSON fetch helper, pointed at its own source" },
    "licensed-media-kit.js": { "enrich-kit.js": "a JSON fetch helper and license wording, pointed at its own sources" },
    "crawl-kit.js": { "kit.js": "the robots.txt parser, a rule check and not data" },
    "crawl-large-kit.js": { "kit.js": "the robots.txt parser, a rule check and not data" },
    "domain-availability-kit.js": { "kit.js": "RDAP parsers for its own lookups, in the network topic it is sold under" },
    "crypto-markets-kit.js": { "crypto-kit.js": "the price sanity check, arithmetic over the rows it fetched itself" },
    "search.js": { "llm-gateway-kit.js": "a margin constant for the operator's own cost readout; no buyer answer" },
    "finance-kit.js": { "crypto-signals-kit.js": "indicator arithmetic over its own price history" },
    "judge-kit.js": { "llm-gateway-kit.js": "a token count for its own quote" },
    "second-opinion-kit.js": { "llm-gateway-kit.js": "cost and billing helpers for the models it asks itself; its answer is its own comparison" },
    "kit2.js": { "kit.js": "a CSV size check on its own input" },
    "parse-kit.js": { "kit.js": "the CSV parser, run on the caller's own text" },
    "site-from-data-kit.js": { "kit.js": "the CSV parser, run on the caller's own text" },
    "launch-check-kit.js": { "domain-audit-kit.js": "a certificate name check, arithmetic on a certificate its own declared tls-cert read" },
    "price-feed-kit.js": { "crypto-kit.js": "price row checks for its own feed, in the crypto topic it is sold under" },
    "stt-kit.js": { "media-kit.js": "audio measuring and transcoding of the caller's own file", "llm-gateway-kit.js": "an upstream body check" },
    "tts-kit.js": { "media-kit.js": "transcoding of the audio it made itself" },
  };
  // Reports whose data comes through code no other kit's tools own, read one by one: why each is its own product.
  const OWN_DATA = {
    "research, research-pro, research-max, market-brief, v1-chat-grounded, fund-report, fund-report-max, dossier, dossier-max, token-risk-pro": "search the web through their own pipeline, not the search tools' code, so the read above cannot see it: each declares the search tool, checked below",
    "official-site": "site search results in the web topic it is sold under",
    "climate-risk-report, ipo-report, recall-report, token-brief, domain-audit, dossier": "run their data tools' handlers and declare them",
    // contractor-report (its own fetches of the awards the federal-awards tool sells) and token-risk (the token facts
    // token-safety sells, from src/tools/token-facts.js) share no kit with those tools, so the read above cannot see
    // them: both are declared, and pinned below,
  };
  {
    const kitsWithTools = new Set(fileOf.values());
    const topicsOf = (f) => new Set([...tools.values()].filter((t) => fileOf.get(t.slug) === f).map((t) => t.category));
    const loose = [], used = new Set();
    let read = 0;
    for (const f of kitsWithTools) {
      const src = code(f).join("\n");
      const mine = topicsOf(f);
      const from = new Map();
      for (const m of src.matchAll(/^import \{([^}]+)\} from "\.\/([a-z0-9-]+\.js)";/gm)) {
        const names = m[1].split(",").map((x) => x.trim().split(" as ")[0]).filter((n) => n && !/^[A-Z0-9_]+$/.test(n) && !/^(?:bad|upstreamUserId|throwUpstreamError|fetchOpenRouter)$/.test(n));
        if (names.length) from.set(m[2], [...(from.get(m[2]) || []), ...names.slice(0, 20)]);
      }
      for (const m of src.matchAll(/await import\("\.\/([a-z0-9-]+\.js)"\)/g)) from.set(m[1], [...(from.get(m[1]) || []), "(loaded at run time)"]);
      for (const [g, names] of from) {
        if (g === f || !kitsWithTools.has(g) || ![...topicsOf(g)].some((c) => !mine.has(c))) continue;
        read++;
        const reach = (slug, seen = new Set()) => { for (const x of creditsRunsOf(slug)) if (!seen.has(x)) { seen.add(x); reach(x, seen); } return seen; };
        const declares = [...tools.values()].some((t) => fileOf.get(t.slug) === f && [...reach(t.slug)].some((x) => fileOf.get(x) === g));
        if (declares) continue;
        if (SHARED_CODE[f]?.[g]) { used.add(`${f}>${g}`); continue; }
        loose.push(`${f} imports ${names.slice(0, 4).join(", ")} from ${g}: declare the tool whose data it returns (TOOL_RUNS) or list why it is a different product`);
      }
    }
    const stale = Object.entries(SHARED_CODE).flatMap(([f, m]) => Object.keys(m).map((g) => `${f}>${g}`)).filter((k) => !used.has(k));
    ok(read >= 25 && loose.length === 0 && stale.length === 0, `a kit that uses another kit's code across topics declares that kit's tool or is listed with a reason (${read} imports read)${loose.length ? ` - ${loose.join(" || ")}` : ""}${stale.length ? ` - listed and no longer imported: ${stale.join(", ")}` : ""}`);
    ok(creditsRunsOf("fund-report").includes("edgar-13f-holdings") && creditsRunsOf("fund-report-max").includes("edgar-13f-holdings") && creditsRunsOf("insider-report").includes("edgar-insider-trades") && creditsRunsOf("filing-report").includes("edgar-filings") && creditsRunsOf("contractor-report").includes("federal-awards") && creditsRunsOf("token-risk").includes("token-safety") && creditsRunsOf("token-risk-pro").includes("token-safety") && Object.keys(OWN_DATA).length === 3 && ["research", "research-pro", "research-max", "market-brief", "v1-chat-grounded", "fund-report", "fund-report-max", "dossier", "dossier-max", "token-risk-pro"].every((x) => creditsRunsOf(x).includes("search")) && !creditsRunsOf("token-risk").includes("search"),
      "the reports that return filings data declare the filings tool whose data it is; the others are listed with why they are their own product");
  }
  {
    const { creditsSometimesOf, creditsTopicsOf } = await import("../src/credits-categories.js");
    const some = Object.fromEntries(Object.keys(TOOL_RUNS).map((s) => [s, creditsSometimesOf(s).sort().join(",")]).filter(([, v]) => v));
    const want = { "recall-report": "device-recalls,drug-recalls,food-recalls", "token-risk": "solidity-scan", "token-risk-pro": "solidity-scan", dub: "tts,tts-hd", "ticker-pack": "insider-report", "linkedin-article": "v1-images-fast", "video-join": "tts-lite" };
    // The packs: a step with a `when`, and the one pack that builds its steps from the call (stepsFor) lists its own.
    const { packRouteSlugs, packStepsOf } = await import("../src/pack-step-guards.js");
    const packs = await import("../src/tools/skill-runner.js");
    const packSome = Object.fromEntries(packRouteSlugs().map((p) => [p, [...packStepsOf(p).sometimes].sort().join(",")]).filter(([, v]) => v));
    const packWant = { "skill-trend-analysis": "correlation,forecast-holt,forecast-naive,forecast-ses,us-macro-series", "skill-location-intel": "geo-lookup,weather-alerts", "skill-room-types": "image-describe", "skill-trip-planner": "add-time,geo-distance" };
    const built = Object.entries(packs?.PACK_STEPS || {}).filter(([, c]) => typeof c?.stepsFor === "function").map(([k]) => k);
    ok(JSON.stringify(Object.fromEntries(Object.entries(packSome).sort())) === JSON.stringify(Object.fromEntries(Object.entries(packWant).sort())) && JSON.stringify(built) === '["trip-planner"]',
      `the packs' tools used only for some inputs are the reviewed ones, and the only pack that builds its steps from the call is the trip planner (${JSON.stringify(packSome)}; ${built})`);
    const topics = (s) => creditsTopicsOf(tools.get(s), null, (x) => tools.get(x)).categories || [];
    const vj = topics("video-join").find((t) => t.tool === "tts-lite"), tp = topics("ticker-pack").find((t) => t.tool);
    ok(JSON.stringify(some) === JSON.stringify(want) && vj?.optional === true && tp && !("optional" in tp) && topics("dossier").every((t) => !t.optional),
      `the tools used only for some inputs are the reviewed ones, a topic only they bring is marked optional, and one an always-used tool brings is not (${JSON.stringify(some)})`);
  }
  // ---- a tool that searches the web itself ---------------------------------------------
  {
    const asks = [...new Set(fileOf.values())].filter((f) => f !== "search.js" && f !== "llm-gateway-kit.js" && /plugins: \[\{ id: "web"|Search the web/.test(code(f).join("\n")));
    const bare = asks.filter((f) => ![...tools.values()].some((t) => fileOf.get(t.slug) === f && creditsRunsOf(t.slug).includes("search")));
    const gw = await import("../src/tools/llm-gateway-kit.js");
    const webTiers = Object.entries(gw.TIERS).filter(([, t]) => t.web).map(([k]) => k);
    ok(asks.length >= 4 && bare.length === 0 && webTiers.length >= 1 && webTiers.every((k) => creditsRunsOf(k).includes("search")),
      `a kit that searches the web itself, and a chat tier that always does, declares the search tool (${asks.join(", ")}; ${webTiers.join(", ")})${bare.length ? ` - undeclared: ${bare.join(", ")}` : ""}`);
    // A search or a page read a chat request asks for is read for that call only.
    const withTools = Object.entries(gw.TIERS).filter(([, t]) => t.serverTools).map(([k]) => k);
    const types = [...new Set(withTools.flatMap((k) => Object.keys(gw.TIERS[k].serverTools.tools)))].sort();
    const picked = (k, tools_) => gw.serverToolCatalogSlugs(k, { tools: tools_ }).join(",");
    ok(JSON.stringify(types) === '["openrouter:datetime","openrouter:web_fetch","openrouter:web_search"]' && withTools.length >= 2 && withTools.every((k) => tools.has(k)
      && picked(k, [{ type: "agent402:web_search" }]) === "search" && picked(k, [{ type: "agent402:web_fetch" }, { type: "openrouter:web_search" }]) === "extract,search"
      && picked(k, [{ type: "agent402:datetime" }, { type: "function", function: { name: "f" } }]) === "" && picked(k, undefined) === "")
      && gw.serverToolCatalogSlugs("v1-chat", { tools: [{ type: "agent402:web_search" }] }).length === 0 && tools.get("search")?.category === "web",
      `a chat call that asks for a web search or a page read uses search or extract for that call; the date tool and a call with none use nothing (${withTools.join(", ")}: ${types.join(", ")})`);
  }
  // ---- "also counts under": May not buy only, and nothing on the site moves -------------
  {
    const { ALSO_COUNTS_UNDER, creditsTopicsOf, creditsCategoryOf, creditsAlsoCountsUnder } = await import("../src/credits-categories.js");
    const { CATEGORIES } = await import("../src/pages.js");
    const bad = Object.entries(ALSO_COUNTS_UNDER).flatMap(([slug, ids]) => ids.filter((id) => !tools.has(slug) || !CATEGORIES[id] || tools.get(slug).category === id).map((id) => `${slug}>${id}`));
    const filedAsData = ["crypto-price", "crypto-market", "crypto-history", "crypto-trending", "crypto-global"];
    const t = creditsTopicsOf(tools.get("crypto-price"), CATEGORIES, (x) => tools.get(x));
    const chatLeft = [...tools.keys()].filter((x) => /^v1-chat/.test(x) && !(ALSO_COUNTS_UNDER[x] || []).includes("ai"));
    const want = { "b20-verify": "crypto", "x402-verify": "crypto", "v1-rerank": "ai", rsi: "math", "forecast-holt-winters": "math", "second-opinion": "llm", judge: "llm", decisions: "llm", "epoch-convert": "time", "date-diff": "date-time", "add-time": "date-time", "business-days": "date-time", age: "date-time", sitemap: "web", "fetch-json": "web",
      // One of each kind added in 2.29.22: the two model topics, the two date topics, and wallets, payments and chain data.
      embed: "llm", research: "ai", "time-convert": "date-time", "iso-week": "time", "onramp-link": "crypto", "x402-quote": "crypto", "wallet-balance": "wallet" };
    const missing = Object.entries(want).filter(([x, id]) => !(ALSO_COUNTS_UNDER[x] || []).includes(id)).map(([x]) => x);
    ok(chatLeft.length === 0 && missing.length === 0 && Object.keys(ALSO_COUNTS_UNDER).length >= 150, `every chat route also counts as AI, and the plain twins are listed (${Object.keys(ALSO_COUNTS_UNDER).length} tools${chatLeft.length ? `; chat left out: ${chatLeft.join(", ")}` : ""}${missing.length ? `; missing: ${missing.join(", ")}` : ""})`);
    // The net under the list reads the second topic too.
    {
      const state = {};
      let ran = 0, thrown = null;
      try { await runWithTicked({ outer: "quiet-composite", ticked: ["crypto"], state, log: () => {}, alsoOf: creditsAlsoCountsUnder }, () => innerTool({ slug: "crypto-price", category: "data", handler: () => { ran++; } })()); } catch (e) { thrown = e; }
      let free = 0;
      await runWithTicked({ outer: "quiet-composite", ticked: ["crypto"], state: {}, log: () => {}, alsoOf: creditsAlsoCountsUnder }, () => innerTool({ slug: "weather-daily", category: "data", handler: () => { free++; } })());
      ok(ran === 0 && thrown?.code === "category_blocked" && thrown.category === "crypto" && state.blocked?.inner === "crypto-price" && free === 1 && /runWithTicked\(\{ outer: item\.slug, ticked: a\.ticked, state: net, log, alsoOf: creditsAlsoCountsUnder \}/.test(readFileSync(new URL("../src/credits.js", import.meta.url), "utf8")),
        "the net stops an undeclared inner tool whose second topic is ticked, and the gate hands it that list");
    }
    ok(bad.length === 0 && filedAsData.every((x) => tools.get(x).category === "data" && ALSO_COUNTS_UNDER[x].includes("crypto")) && creditsCategoryOf(tools.get("crypto-price"), CATEGORIES).category === "data"
      && t.category === "data" && JSON.stringify(t.categories.map((c) => [c.id, c.also === true])) === '[["data",false],["crypto",true]]',
      `every tool that also counts under a second topic exists, names a real topic it is not filed under, and stays filed where it was${bad.length ? ` - ${bad.join(", ")}` : ""}`);
  }
  // ---- a second topic only ever adds a refusal -----------------------------------------
  {
    const { ALSO_COUNTS_UNDER, creditsTopicsOf, creditsRunsOf } = await import("../src/credits-categories.js");
    const { CATEGORIES } = await import("../src/pages.js");
    const defOf = (x) => tools.get(x) || null;
    // What a call bought before any second topic: its filed topic and the filed topic of every tool it runs.
    const filedOnly = (slug) => {
      const ids = new Set(), seen = new Set(), queue = [slug];
      for (let i = 0; i < queue.length; i++) {
        const x = queue[i];
        if (seen.has(x)) continue;
        seen.add(x);
        const c = defOf(x)?.category;
        if (typeof c === "string" && c) ids.add(c);
        for (const y of creditsRunsOf(x)) queue.push(y);
      }
      return ids;
    };
    const lost = [], moved = [];
    for (const [slug, def] of tools) {
      const t = creditsTopicsOf(def, CATEGORIES, defOf);
      const got = new Set((t.categories || []).map((c) => c.id));
      for (const id of filedOnly(slug)) if (!got.has(id)) lost.push(`${slug}>${id}`);
      if (typeof def.category === "string" && def.category && (t.category !== def.category || t.categories[0].id !== def.category || t.categories[0].also === true)) moved.push(slug);
    }
    const FILED = { embed: "ai", research: "llm", "time-convert": "time", "iso-week": "date-time", "onramp-link": "wallet", "x402-quote": "payments", "wallet-balance": "crypto" };
    const rows = Object.entries(FILED).filter(([x, filed]) => {
      const c = creditsTopicsOf(defOf(x), CATEGORIES, defOf).categories || [];
      return !(defOf(x)?.category === filed && c[0]?.id === filed && !c[0].also && !c[0].tool && c.some((y) => y.id === ALSO_COUNTS_UNDER[x][0] && y.also === true && !y.tool));
    }).map(([x]) => x);
    // A tool that runs one of them is bought with its second topic too.
    const dub = creditsTopicsOf(defOf("dub"), CATEGORIES, defOf).categories.find((c) => c.id === "llm");
    const pack = (creditsTopicsOf({ slug: "skill-timezone-planner", category: "skill-pack" }, CATEGORIES, defOf).categories || []).find((c) => c.id === "date-time");
    ok(tools.size >= 500 && lost.length === 0 && moved.length === 0 && rows.length === 0 && Boolean(dub) && creditsRunsOf("skill-timezone-planner").includes("time-convert") && pack?.also === true && pack.tool === "time-convert",
      `a second topic only adds a refusal: every tool is still bought with its filed topic first and the filed topic of every tool it runs, one tool of each kind named (${tools.size} tools${lost.length ? `; lost: ${lost.slice(0, 6).join(", ")}` : ""}${moved.length ? `; moved: ${moved.slice(0, 6).join(", ")}` : ""}${rows.length ? `; rows: ${rows.join(", ")}` : ""})`);
  }
  // The dynamic ones.
  // Both are built by a factory, so their definitions are read from the source: the
  // one tool in each kit that runs a plan pays outside sellers, which credits never buy
  // (src/third-party-routes.js paysThirdParty, the credits gate's own refusal).
  const src = (f) => code(f).join("\n");
  ok(/slug: "decide-execute",[\s\S]{0,1200}?paysThirdPartySeller: true/.test(src("decide-kit.js")) && /slug: tier\.slug,[\s\S]{0,1200}?paysThirdPartySeller: true/.test(src("route-execute.js")) && creditsPay({ slug: "x" }) && !creditsPay({ slug: "x", paysThirdPartySeller: true }),
    "the tools that choose inner tools mid-run are never paid from credits");
  const short = [];
  for (const [pack, cfg] of Object.entries(PACK_STEPS)) for (const st of cfg.steps || []) if (tools.has(`skill-${pack}`) && !creditsRunsOf(`skill-${pack}`).includes(st.slug)) short.push(`${pack}:${st.slug}`);
  ok(Object.keys(PACK_STEPS).length >= 60 && short.length === 0, `every pack step is a declared run of its pack${short.length ? ` - ${short.slice(0, 5).join(", ")}` : ""}`);
  ok(Object.keys(TOOL_RUNS).every((s) => tools.has(s)) && Object.values(TOOL_RUNS).every((l) => l.length && l.every((s) => tools.has(typeof s === "string" ? s : s.slug))), "the table names only tools that exist");
}

// ---- 3. the net -----------------------------------------------------------------------
{
  const time = { slug: "time-convert", category: "time", handler: (x) => `ran ${x}` };
  const hash = { slug: "hash", category: "crypto", handler: async (x) => `hashed ${x}` };
  ok(innerTool(time)("a") === "ran a" && (await innerTool(hash)("b")) === "hashed b", "with no credits call around it an inner tool runs as it always did");
  const lines = [];
  const state = {};
  let ran = 0, thrown = null;
  const viaFn = innerTool(time, () => { ran++; return "own"; });
  const out = await runWithTicked({ outer: "report", ticked: ["time"], state, log: (l) => lines.push(l) }, async () => {
    const fine = await innerTool(hash)("c");
    await new Promise((r) => setTimeout(r, 5));
    try { innerTool(time)("d"); } catch (e) { thrown = e; }
    try { viaFn("e"); } catch { /* the second stop */ }
    return fine;
  });
  ok(out === "hashed c" && thrown?.statusCode === 403 && thrown.code === INNER_BLOCKED_CODE && thrown.blockedTool === "time-convert" && thrown.category === "time" && ran === 0, `an inner tool in a ticked topic is not run, by its handler or by a function given for it; one in another topic runs (${thrown?.message})`);
  ok(state.blocked?.outer === "report" && state.blocked.inner === "time-convert" && state.blocked.category === "time" && lines.length === 1 && lines[0].startsWith("[credits] undeclared inner tool blocked: report tried to run time-convert "), `the run is marked and one line is logged with the two slugs (${lines[0]})`);
  const own = await runWithTicked({ outer: "time-convert", ticked: ["time"], state: {}, log: () => {} }, () => innerTool(time)("f"));
  const none = runWithTicked({ outer: "report", ticked: [], state: {}, log: () => {} }, () => innerTool(time)("g"));
  const nul = runWithTicked({ outer: "report", ticked: undefined, state: {}, log: () => {} }, () => innerTool(time)("h"));
  ok(own === "ran f" && none === "ran g" && nul === "ran h" && innerTool(time)("i") === "ran i", "the tool that was bought is itself never stopped, and a balance with nothing ticked runs outside the net");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
