#!/usr/bin/env node
// The coding-agent setup pages under /integrations/<slug>
// (src/coding-harness-pages.js), offline:
//   - each page renders with its agent's mark notice, no style attribute and
//     every code block in the shared component;
//   - the cap defaults and the port a page states are the package's own
//     constants (openclaw/spend.js, openclaw/index.js, openclaw/provider.js);
//   - each page's config, read the way its agent reads it, reaches a running
//     agent402-model-provider proxy on the wire that agent speaks, with the
//     model the snippet names (a stub stands in for the gateway);
//   - every page is in the platform list, listed (no switch), dated from its
//     module, and linked from the integrations index, the sitemaps and
//     /llms.txt through that list.
//
//   node scripts/test-coding-harness-pages.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { pageText } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const BASE = "https://agent402.example";

const { codingHarnessPage, CODING_HARNESS_SLUGS, PROXY_DEFAULTS, PROVIDER_PACKAGE } = await import("../src/coding-harness-pages.js");
const { PLATFORM_INTEGRATIONS, listedPlatformIntegrations } = await import("../src/platform-integrations.js");
const marks = await import("../src/mark-notices.js");
const { DEFAULT_MAX_PER_CALL_USD } = await import("../openclaw/spend.js");
const { DEFAULT_DAILY_LIMIT_USD } = await import("../openclaw/index.js");
const { DEFAULT_PORT } = await import("../openclaw/provider.js");
const { startProxy } = await import("../openclaw/proxy.js");
const { routesFromCatalog } = await import("../openclaw/models.js");
const pkg = (await import("../openclaw/package.json", { with: { type: "json" } })).default;

const EXPECTED = ["claude-code", "codex-cli", "aider", "opencode"];
ok(JSON.stringify([...CODING_HARNESS_SLUGS].sort()) === JSON.stringify([...EXPECTED].sort()), `one page per documented harness (${CODING_HARNESS_SLUGS.join(", ")})`);
ok(PROVIDER_PACKAGE === pkg.name && pkg.name.startsWith("agent402-"), "the pages name the published package, whose name starts with agent402-");
ok(PROXY_DEFAULTS.perCallUsd === DEFAULT_MAX_PER_CALL_USD && PROXY_DEFAULTS.dailyUsd === DEFAULT_DAILY_LIMIT_USD && PROXY_DEFAULTS.port === DEFAULT_PORT, "the caps and port the pages state are the package's own defaults");
ok(codingHarnessPage(BASE, "openclaw") === null && codingHarnessPage(BASE, "nope") === null, "any other slug renders nothing");

const NOTICE = { "claude-code": marks.CLAUDE_CODE_MARK_NOTICE, "codex-cli": marks.CODEX_MARK_NOTICE, aider: marks.AIDER_NAME_NOTICE, opencode: marks.OPENCODE_NAME_NOTICE };
// The config keys each agent's own documentation names (the page links it).
const KEYS = {
  "claude-code": ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "~/.claude/settings.json", "/status"],
  "codex-cli": ["~/.codex/config.toml", "model_provider = \"agent402\"", "[model_providers.agent402]", "base_url =", "wire_api = \"responses\""],
  aider: ["OPENAI_API_BASE", "OPENAI_API_KEY", "--model openai/default"],
  opencode: ["\"providers\"", "\"package\": \"@opencode/ai/providers/openai-compatible\"", "\"baseURL\"", "\"model\": \"agent402/default\"", "~/.config/opencode/opencode.json"],
};
const pages = {};
for (const slug of EXPECTED) {
  const html = codingHarnessPage(BASE, slug);
  pages[slug] = html;
  const t = pageText(html);
  const p = PLATFORM_INTEGRATIONS.find((x) => x.slug === slug);
  ok(p && !p.listedWith && listedPlatformIntegrations({}).some((x) => x.slug === slug), `${slug}: in the platform list and listed`);
  ok(html.includes(`<link rel="canonical" href="${BASE}/integrations/${slug}"`) || html.includes(`${BASE}/integrations/${slug}`), `${slug}: canonical address`);
  ok(t.includes(NOTICE[slug]), `${slug}: prints its agent's notice`);
  ok(html.includes(`<title>Agent402 models in ${p.name}, paid per call`) && new RegExp(`<h1 class="(?:[^"]* )?hp-h1(?: [^"]*)?">Agent402 models in ${p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</h1>`).test(html) && !html.includes(`${p.name} with Agent402 models`), `${slug}: the title and heading lead with our own mark, the agent's name after it`);
  ok((html.match(/<[a-z][^>]*\sstyle="/gi) || []).length === 0, `${slug}: no style attribute`);
  const pres = [...html.matchAll(/<pre\b/g)].length, blocks = [...html.matchAll(/<div class="ml-code/g)].length;
  ok(pres > 0 && pres === blocks, `${slug}: every code block is the shared component (${pres} pre, ${blocks} blocks)`);
  ok(KEYS[slug].every((k) => t.includes(k)), `${slug}: names its agent's documented config keys`);
  ok(t.includes(`npx ${PROVIDER_PACKAGE} start`) && /0600/.test(t) && /small USDC balance on Base/.test(t) && /never asks for an existing key/.test(t), `${slug}: the first-run wallet: generated here, 0600, the address to fund`);
  ok(t.includes(`$${DEFAULT_MAX_PER_CALL_USD}`) && t.includes(`$${DEFAULT_DAILY_LIMIT_USD}`) && t.includes("--max-per-call") && t.includes("--daily-limit"), `${slug}: states both caps, their defaults and their flags`);
  ok(/model-backed/.test(t), `${slug}: marks the model routes model-backed`);
  ok(/not charged/.test(t), `${slug}: carries the shared failed-call sentence`);
}

// Each page's config, as its agent turns it into a request, reaches the proxy.
{
  const catalog = { data: [
    { id: "m/default", x402: { tier: "v1-chat-nano", endpoint: "/v1/nano/chat/completions", priceUsd: 0.003, meteredEndpoint: "/v1/metered/chat/completions", meteredFromUsd: 0.001, meteredResponsesEndpoint: "/v1/metered/responses", meteredMaxInputChars: 200_000, meteredDefaultModel: "m/default" } },
  ] };
  const seen = [];
  const gw = createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => {
      let b = {}; try { b = JSON.parse(raw || "{}"); } catch { /* empty */ }
      seen.push({ url: req.url, model: b.model });
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
    });
  });
  await new Promise((r) => gw.listen(0, "127.0.0.1", r));
  const proxy = await startProxy({ upstream: `http://127.0.0.1:${gw.address().port}`, creditsKey: "a402_pagetest0000000000000", routes: routesFromCatalog(catalog), port: 0 });
  const local = `http://127.0.0.1:${PROXY_DEFAULTS.port}`;
  const atProxy = (u) => u.replace(local, proxy.baseUrl);
  const t = (slug) => pageText(pages[slug]);
  const grab = (slug, re) => (re.exec(t(slug)) || [])[1];
  // What each agent sends, from the page's own values.
  const CASES = [
    { slug: "claude-code", url: `${grab("claude-code", /ANTHROPIC_BASE_URL=(\S+)/)}/v1/messages`, body: { model: "m/default", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }, want: "/v1/metered/messages", model: "m/default" },
    { slug: "codex-cli", url: `${grab("codex-cli", /base_url = "([^"]+)"/)}/responses`, body: { model: grab("codex-cli", /^model = "([^"]+)"/m) || grab("codex-cli", /model = "([^"]+)"/), input: "hi" }, want: "/v1/metered/responses", model: "m/default" },
    // Aider sends the model with its openai/ prefix removed.
    { slug: "aider", url: `${grab("aider", /OPENAI_API_BASE=(\S+)/)}/chat/completions`, body: { model: (grab("aider", /--model (\S+)/) || "").replace(/^openai\//, ""), messages: [] }, want: "/v1/metered/chat/completions", model: "m/default" },
    // OpenCode sends the key of its models map.
    { slug: "opencode", url: `${grab("opencode", /"baseURL": "([^"]+)"/)}/chat/completions`, body: { model: (grab("opencode", /"model": "agent402\/([^"]+)"/) || ""), messages: [] }, want: "/v1/metered/chat/completions", model: "m/default" },
  ];
  try {
    for (const c of CASES) {
      const n = seen.length;
      const r = await fetch(atProxy(c.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(c.body) }).catch((e) => ({ status: String(e.message) }));
      ok(c.url.startsWith(local) && r.status === 200 && seen[n]?.url === c.want && seen[n]?.model === c.model, `${c.slug}: the page's config reaches the proxy on its wire (${c.url} -> ${seen[n]?.url} model ${seen[n]?.model}; ${r.status})`);
    }
  } finally { await proxy.close(); gw.close(); }
}

// The listing surfaces read the one list.
{
  const { sitemapLearn, sitemapXml, llmsTxt } = await import("../src/seo.js");
  const { ledgerIntegrationsPage } = await import("../src/ledger-integrations.js");
  const { PAGE_SOURCES, ARTICLE_PAGES } = await import("../src/page-dates.js");
  const sm = sitemapLearn(BASE), mono = sitemapXml(BASE, {});
  const llms = llmsTxt(BASE, {});
  const index = ledgerIntegrationsPage(BASE);
  for (const slug of EXPECTED) {
    const path = `/integrations/${slug}`;
    ok(sm.includes(`<loc>${BASE}${path}</loc>`) && mono.includes(`<loc>${BASE}${path}</loc>`), `${slug}: in the learn and integrations sitemap and the monolith`);
    ok(llms.includes(`](${path})`), `${slug}: in /llms.txt (a path on its Base URL)`);
    ok(index.includes(`/integrations/${slug}"`), `${slug}: linked from the integrations index`);
    ok(JSON.stringify(PAGE_SOURCES[path]) === JSON.stringify(["src/coding-harness-pages.js"]) && ARTICLE_PAGES.includes(path), `${slug}: dated from its own module`);
  }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
