#!/usr/bin/env node
// AI agents and AI crawlers as named classes (src/ai-agents.js), and their
// per-agent daily counts on the traffic rollup (src/traffic-classifier.js):
//   - each listed token names its agent and kind, inside a browser-shaped
//     User-Agent too; a robots-only token, a token inside a longer word and an
//     ordinary browser name nothing
//   - classify: an AI agent is ai-agent or ai-crawler, a paying one is a buyer
//     first, our own probes stay ours, other indexers stay known-indexer
//   - page reads: only a served GET or HEAD of a page counts, keyed by path
//   - bounds: the agents are the listed set, paths are capped per agent and per
//     day, an odd path folds into one key, a long header is scanned in a bounded prefix
//   - the trend: per day and per agent over the window, counts only (no ip)
//   - persistence: the rollup survives a restart and a day stored before the
//     classes existed takes them without breaking
// Offline; no server.
//
//   node scripts/test-ai-traffic.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AI_AGENTS, AI_KINDS, AI_CLASS_OF_KIND, UA_SCAN_CHARS, aiAgentFor, aiClassFor } from "../src/ai-agents.js";
import { classify, createTrafficStore, indexerFor, pageReadPath, CLASSES } from "../src/traffic-classifier.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error(`FAIL: ${m}`); process.exit(1); } };

// --- the list ------------------------------------------------------------------------
ok(AI_AGENTS.length >= 20 && new Set(AI_AGENTS.map((a) => a.name.toLowerCase())).size === AI_AGENTS.length, `${AI_AGENTS.length} listed agents, each named once`);
ok(AI_AGENTS.every((a) => AI_KINDS.includes(a.kind)), "every agent has a known kind");
for (const name of ["ChatGPT-User", "OAI-SearchBot", "GPTBot", "Claude-User", "ClaudeBot", "Claude-SearchBot", "PerplexityBot", "Perplexity-User", "Applebot", "Amazonbot", "Meta-ExternalAgent", "Bytespider", "CCBot", "ExaSearchBot", "LinkupBot", "cohere-ai", "DuckAssistBot", "MistralAI-User"]) {
  ok(AI_AGENTS.some((a) => a.name === name), `${name} is listed`);
}
ok(!AI_AGENTS.some((a) => /Google-Extended|Applebot-Extended/i.test(a.name)), "robots-only tokens are not listed (no client sends them)");
{
  const misses = AI_AGENTS.filter((a) => aiAgentFor(`Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ${a.name}/1.0; +https://example.com/bot)`)?.name !== a.name);
  ok(misses.length === 0, `each token in a browser-shaped User-Agent names its own agent (${misses.map((a) => a.name).join(", ") || "all"})`);
  const lower = AI_AGENTS.filter((a) => aiAgentFor(`${a.name.toLowerCase()}/2.1`)?.name !== a.name);
  ok(lower.length === 0, "case does not matter");
}
ok(aiAgentFor("Mozilla/5.0 (compatible; Claude-SearchBot/1.0)").name === "Claude-SearchBot" && aiAgentFor("Mozilla/5.0 (compatible; ClaudeBot/1.0)").name === "ClaudeBot", "two names that share a stem are told apart");
ok(aiAgentFor("Perplexity-User/1.0").kind === "agent" && aiAgentFor("PerplexityBot/1.0").kind === "search" && aiAgentFor("GPTBot/1.2").kind === "training", "the kinds: an agent on a person's request, a search crawler, a training crawler");
ok(aiAgentFor("Applebot-Extended") === null, "a token followed by more of a word is not that token");
ok(aiAgentFor("NotGPTBot/1.0") === null && aiAgentFor("xCCBot") === null, "a token inside a longer word is not that token");
ok(aiAgentFor("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36") === null, "a browser names nothing");
ok(aiAgentFor("") === null && aiAgentFor(undefined) === null && aiAgentFor({ toString: () => "GPTBot" }) === null, "an empty or non-string header names nothing");
ok(aiAgentFor(`${"x".repeat(UA_SCAN_CHARS)} GPTBot/1.0`) === null && aiAgentFor(`${"x".repeat(UA_SCAN_CHARS - 20)} GPTBot/1.0`)?.name === "GPTBot", `only the first ${UA_SCAN_CHARS} characters are read`);
{
  // A hostile header: linear time, far under a millisecond per kilobyte.
  const hostile = "Claude-".repeat(4000) + "a".repeat(40_000);
  const t = oursMs();
  for (let i = 0; i < 200; i++) aiAgentFor(hostile);
  const ms = oursMs() - t;
  ok(ms < 200, `200 reads of a hostile 68 KB header take ${ms.toFixed(1)} ms`);
}
ok(aiClassFor("ChatGPT-User/1.0") === "ai-agent" && aiClassFor("OAI-SearchBot/1.0") === "ai-crawler" && aiClassFor("CCBot/2.0") === "ai-crawler" && aiClassFor("curl/8") === null, "the class of each kind");
ok(Object.values(AI_CLASS_OF_KIND).every((c) => CLASSES.includes(c)), "both AI classes are traffic classes");

// --- classify ----------------------------------------------------------------------------
const base = { status: 200, path: "/tools/hash", ua: "ChatGPT-User/1.0", accept: "text/html", hadPayment: false, hadPow: false, paidReceipt: false, priorPayerCount: 0, ipDistinctPaths: 1 };
ok(classify(base) === "ai-agent", "an assistant reading a page is ai-agent");
ok(classify({ ...base, ua: "Mozilla/5.0 (compatible; ClaudeBot/1.0)" }) === "ai-crawler", "a training crawler is ai-crawler");
ok(classify({ ...base, ua: "Mozilla/5.0 (Macintosh) AppleWebKit (KHTML, like Gecko) Version/13.1 Safari (Applebot/0.1)" }) === "ai-crawler" && indexerFor("Applebot/0.1").name === "search-bot", "a search crawler is ai-crawler and keeps its indexer name");
ok(classify({ ...base, ipDistinctPaths: 999 }) === "ai-agent", "a busy AI agent stays its own class, not an unnamed crawler");
ok(classify({ ...base, status: 402 }) === "ai-agent", "an AI agent reading a quote is still ai-agent");
ok(classify({ ...base, paidReceipt: true }) === "paid" && classify({ ...base, paidReceipt: true, priorPayerCount: 2 }) === "repeat-buyer", "an AI agent that pays is a buyer first");
ok(classify({ ...base, hadPow: true }) === "pow" && classify({ ...base, status: 402, hadPayment: true }) === "payment-refused", "proof of work and a refused payment keep their classes");
ok(classify({ ...base, ua: "agent402-heartbeat/1.0 GPTBot" }) === "ours", "our own probes are ours whatever else they name");
ok(classify({ ...base, ua: "Mozilla/5.0 (compatible; x402scan/1.0)" }) === "known-indexer" && classify({ ...base, ua: "Googlebot/2.1" }) === "known-indexer", "other named indexers are unchanged");
ok(classify({ ...base, ua: "Mozilla/5.0 (Macintosh) Chrome/120" }) === "human", "a browser on a page is unchanged");

// --- page reads -----------------------------------------------------------------------------
ok(pageReadPath("GET", "/tools/hash?x=1", 200) === "/tools/hash" && pageReadPath("HEAD", "/guides/x402-vs-mpp.md", 304) === "/guides/x402-vs-mpp.md", "a served GET or HEAD of a page, query dropped");
ok(pageReadPath("GET", "/llms.txt", 200) === "/llms.txt" && pageReadPath("GET", "/", 200) === "/", "text copies and the home page are pages");
ok(["/api/hash", "/v1/chat/completions", "/mcp", "/.well-known/x402", "/__operator/traffic.json", "/js/site-chrome.js", "/logo.svg", "/card.png", "/openapi.json", "/sitemap.xml"].every((p) => pageReadPath("GET", p, 200) === null), "API, model, connector, operator, well-known and asset reads are not pages");
ok(pageReadPath("POST", "/tools/hash", 200) === null && pageReadPath("GET", "/tools/nope", 404) === null && pageReadPath("GET", "/tools/hash", 500) === null, "a write or a failed read is not a page read");
ok(pageReadPath("GET", "/tools/%3Cscript%3E", 200) === "(other)" && pageReadPath("GET", `/${"a".repeat(200)}`, 200) === "(other)", "an odd or long path is counted under one key");

// --- the store -------------------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "a402-ai-traffic-"));
const t0 = Date.parse("2026-12-01T10:00:00Z");
const store = createTrafficStore({ dir, salt: "t", aiPathCap: 5, aiPagesCap: 8 });
const rec = (over) => store.record({ ip: "203.0.113.7", ua: "ChatGPT-User/1.0", path: "/tools/hash", method: "GET", status: 200, accept: "text/html", contentType: "text/html; charset=utf-8", now: t0, ...over });
rec({}); rec({}); rec({ path: "/tools/uuid" });
rec({ ua: "GPTBot/1.3", path: "/tools/hash.md", contentType: "text/markdown; charset=utf-8" });
rec({ ua: "GPTBot/1.3", path: "/api/hash", method: "POST", status: 402, contentType: "application/json" });
rec({ ua: "GPTBot/1.3", path: "/tools/gone", status: 404 });
rec({ ua: "curl/8", path: "/tools/hash" });
for (let i = 0; i < 20; i++) rec({ ua: "ClaudeBot/1.0", path: `/guides/g${i}`, ip: `198.51.100.${i}` });
rec({ ua: "ClaudeBot/1.0", path: "/tools/hash", now: t0 + 864e5 });
const r = store.aiReport({ days: 30, top: 50 });
const agent = (n) => r.agents.find((x) => x.name === n);
ok(r.window.days === 2 && r.window.to === "2026-12-02" && r.window.from === "2026-12-01", `the window covers the days held (${JSON.stringify(r.window)})`);
ok(agent("ChatGPT-User").requests === 3 && agent("ChatGPT-User").pages === 3 && agent("ChatGPT-User").kind === "agent", "per agent: requests and page reads");
ok(agent("ChatGPT-User").topPages[0].key === "/tools/hash" && agent("ChatGPT-User").topPages[0].n === 2, "and the page it read most");
ok(agent("GPTBot").markdown === 1 && agent("GPTBot").quotes === 1 && agent("GPTBot").errors === 1 && agent("GPTBot").pages === 1, "markdown copies, 402 quotes and other errors are counted apart");
ok(!r.agents.some((x) => /curl/.test(x.name)), "an unlisted client is no AI agent");
const claude = agent("ClaudeBot");
ok(claude.requests === 21 && claude.pages === 21 && claude.series.length === 2, "an agent's daily series spans the window");
const day1 = store._days.get("2026-12-01").ai;
ok(Object.keys(day1.agents.ClaudeBot.paths).length <= 6 && day1.agents.ClaudeBot.paths._other > 0, "an agent's paths are capped per day, the rest fold into _other");
ok(Object.keys(day1.pages).length <= 9 && day1.pages._other > 0, "the day's pages across agents are capped too");
ok(Object.keys(day1.agents).every((n) => AI_AGENTS.some((a) => a.name === n)), "agents are keyed only by listed names");
const d1 = r.daily.find((x) => x.day === "2026-12-01");
ok(d1.aiAgent === 3 && d1.aiCrawler === 23 && d1.byKind.training.requests === 23 && d1.byKind.agent.pages === 3, `the daily row: classes and kinds (${JSON.stringify(d1)})`);
ok(d1.aiShare > 0.9 && d1.aiShare <= 1, "and the AI share of the day's requests");
ok(!JSON.stringify(r).includes("203.0.113") && !JSON.stringify(r).includes("198.51.100"), "no address in the trend, hashed or raw");
ok(store.aiReport({ days: 1 }).window.days === 1, "the window is the number of days asked");

// --- persistence ---------------------------------------------------------------------------
ok(store.persist(t0 + 864e5) === true, "the rollup persists");
const again = createTrafficStore({ dir, salt: "t" }); again.load(t0 + 864e5);
ok(again.aiReport({ days: 30 }).agents.find((x) => x.name === "ChatGPT-User")?.pages === 3, "a fresh store reads the AI counts back");
{
  // A day stored before the AI classes existed: recording onto it adds them.
  const odir = mkdtempSync(join(tmpdir(), "a402-ai-old-"));
  const old = { day: "2026-12-01", total: 5, classes: Object.fromEntries(["ours", "repeat-buyer", "paid", "pow", "payment-refused", "known-indexer", "crawler", "challenge-only", "human", "other"].map((c) => [c, c === "known-indexer" ? 5 : 0])), byClass: {}, discovery: {}, indexers: {}, crawlers: {}, distinctIps: 1 };
  writeFileSync(join(odir, "2026-12-01.json"), JSON.stringify(old));
  const os = createTrafficStore({ dir: odir, salt: "t" }); os.load(t0);
  ok(os.record({ ip: "192.0.2.1", ua: "OAI-SearchBot/1.0", path: "/docs", method: "GET", status: 200, now: t0 }) === "ai-crawler", "a stored day from before the classes takes a new one");
  const day = os.report({ days: 1 }).days[0];
  ok(day.classes["ai-crawler"] === 1 && day.total === 6 && Number.isFinite(day.shares["ai-crawler"]), `its counts stay numbers (${JSON.stringify(day.classes)})`);
  ok(/ai-crawler=1/.test(os.summaryLine("2026-12-01")) && !/undefined|NaN/.test(os.summaryLine("2026-12-01")), "the daily summary line reads every class");
  ok(os.aiReport({ days: 5 }).daily[0].aiCrawler === 1, "the trend reads it");
}
console.log(`OK: ${pass} passed`);
