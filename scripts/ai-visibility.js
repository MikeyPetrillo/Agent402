#!/usr/bin/env node
// How AI crawlers and agent clients see the site: an operator-run check.
//
//   node scripts/ai-visibility.js                       # https://agent402.tools
//   node scripts/ai-visibility.js --base http://localhost:3000
//   node scripts/ai-visibility.js --json                # machine-readable rows
//   node scripts/ai-visibility.js --no-agent-fetch      # skip the per-agent GETs
//
// It reads, in order, and prints one table:
//   - robots.txt: for each AI and search user-agent token, whether its group is
//     named or falls to `*`, and whether the paths agents need (the home page,
//     /llms.txt, /.well-known/x402, /api/pricing, /mcp, a tool page) are allowed;
//     the Sitemap lines it declares;
//   - the home page fetched once per token (unless --no-agent-fetch), so an edge
//     rule that answers one agent differently shows up as its status;
//   - /llms.txt and /llms-full.txt: status, type, size and the llms.txt shape
//     (an H1 first, a summary blockquote, H2 sections of markdown links);
//   - the discovery documents: /.well-known/x402, /openapi.json,
//     /.well-known/mcp/server-card.json, /.well-known/glama.json and
//     /.well-known/mcp-registry-auth; one MCP initialize on /mcp; the server's
//     entry in the public MCP Registry (production base only);
//   - the sitemap (the ones robots.txt declares, an index expanded): whether the
//     home page, the page of every priced tool (/tools/<slug>, a pack's at
//     /skills/<pack>) and every page /llms.txt links on this host are in it.
//
// Read-only: about 40 GETs and one MCP initialize, one at a time. Not a public
// tool and not in CI against production; scripts/test-ai-visibility.js runs it
// against a local stub site. Exit 1 when any row reads FAIL.
import { maxOf, pushAll } from "./lib/spread-safe.js";
import { parseRobots, robotsAllowsForToken } from "../src/tools/kit.js";
import { sitemapTexts } from "../src/tools/sitemap-scan.js";
import { MCP_REGISTRY_ENTRY_URL, MCP_REGISTRY_NAME } from "../src/org-profiles.js";
import { pathToFileURL } from "node:url";

/** User-agent tokens of AI crawlers, AI agents fetching for a user, and the
 *  search crawlers whose indexes AI answers read. Tokens only. */
export const AI_AGENTS = Object.freeze([
  "GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "Claude-User", "anthropic-ai",
  "PerplexityBot", "Perplexity-User", "Google-Extended", "Googlebot", "Bingbot", "Applebot", "Applebot-Extended",
  "CCBot", "Bytespider", "Amazonbot", "cohere-ai", "Meta-ExternalAgent", "DuckAssistBot", "MistralAI-User",
]);
/** The paths an agent needs to read us. */
export const AGENT_PATHS = Object.freeze(["/", "/llms.txt", "/.well-known/x402", "/api/pricing", "/mcp", "/tools/"]);
const PRODUCTION = "https://agent402.tools";
const LLMS_WARN_BYTES = 512 * 1024;
const TIMEOUT_MS = 15_000;

const row = (area, check, result, detail = "") => ({ area, check, result, detail: String(detail) });

/** One robots.txt read against every token: rows for the table. */
export function robotsRows(robotsText, agents = AI_AGENTS, paths = AGENT_PATHS) {
  const groups = parseRobots(String(robotsText || ""));
  const rows = [];
  for (const agent of agents) {
    const tok = agent.toLowerCase();
    const named = groups.some((g) => g.agents.some((a) => String(a).split(/[\s/]/)[0] === tok));
    const refused = paths.filter((p) => !robotsAllowsForToken(groups, agent, p).allowed);
    rows.push(row("robots.txt", agent, refused.length ? "FAIL" : "ok", `${named ? "own group" : "falls to *"}; ${refused.length ? `disallowed: ${refused.join(" ")}` : `allowed: ${paths.join(" ")}`}`));
  }
  return rows;
}

/** The llms.txt shape (llmstxt.org): an H1 first, then an optional summary
 *  blockquote, then H2 sections whose items are markdown links. */
export function llmsTxtFindings(text, base) {
  const s = String(text || "");
  const lines = s.split(/\r?\n/);
  const first = lines.find((l) => l.trim()) || "";
  const links = [...s.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  const host = (() => { try { return new URL(base).host; } catch { return ""; } })();
  const ownPages = [...new Set(links.map((l) => { try { return new URL(l, base); } catch { return null; } })
    .filter((u) => u && u.host === host && !/\.(txt|json|xml|md|png|svg|pdf)$/i.test(u.pathname) && !u.pathname.startsWith("/api/") && !u.pathname.startsWith("/.well-known/"))
    .map((u) => `${u.origin}${u.pathname}`))];
  return {
    h1: /^# \S/.test(first),
    summary: lines.some((l) => /^> \S/.test(l)),
    sections: lines.filter((l) => /^## \S/.test(l)).length,
    links: links.length,
    relativeLinks: links.filter((l) => !/^[a-z]+:/i.test(l)).length,
    ownPages,
  };
}

/** Which expected page URLs the sitemap lacks (trailing slash ignored). */
export function sitemapMissing(locs, expected) {
  const norm = (u) => String(u).replace(/\/+$/, "");
  const have = new Set([...locs].map(norm));
  return expected.filter((u) => !have.has(norm(u)));
}

async function get(fetchImpl, url, { ua = "agent402-ai-visibility/1.0", method = "GET", headers = {}, body } = {}) {
  const t0 = Date.now();
  try {
    const r = await fetchImpl(url, { method, headers: { "user-agent": ua, ...headers }, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await r.text();
    return { status: r.status, type: (r.headers.get("content-type") || "").split(";")[0].trim(), text, bytes: Buffer.byteLength(text), ms: Date.now() - t0, location: r.headers.get("location") };
  } catch (e) {
    return { status: 0, type: "", text: "", bytes: 0, ms: Date.now() - t0, error: e?.name === "TimeoutError" ? "timed out" : String(e?.message || e).slice(0, 120) };
  }
}
const json = (t) => { try { return JSON.parse(t); } catch { return null; } };
const statusText = (r) => (r.status ? `HTTP ${r.status}` : r.error || "no answer");

/** Run every check against `base`; returns the rows. */
export async function runChecks({ base = PRODUCTION, fetchImpl = globalThis.fetch, agentFetch = true, registry = null } = {}) {
  const b = String(base).replace(/\/+$/, "");
  const rows = [];

  // robots.txt
  const robots = await get(fetchImpl, `${b}/robots.txt`);
  let declared = [];
  if (robots.status !== 200) rows.push(row("robots.txt", "read", "FAIL", statusText(robots)));
  else {
    rows.push(row("robots.txt", "read", "ok", `${robots.bytes} bytes`));
    pushAll(rows, robotsRows(robots.text));
    declared = [...robots.text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1]);
    rows.push(row("robots.txt", "Sitemap lines", declared.length ? "ok" : "warn", declared.join(" ") || "none declared"));
  }

  // The home page as each agent.
  if (agentFetch) {
    for (const agent of AI_AGENTS) {
      const r = await get(fetchImpl, `${b}/`, { ua: `Mozilla/5.0 (compatible; ${agent}/1.0)` });
      rows.push(row("fetch as agent", agent, r.status === 200 ? "ok" : "FAIL", `${statusText(r)}${r.location ? ` -> ${r.location}` : ""}, ${r.ms} ms`));
    }
  }

  // llms.txt
  const llms = await get(fetchImpl, `${b}/llms.txt`);
  let llmsShape = null;
  if (llms.status !== 200) rows.push(row("llms.txt", "/llms.txt", "FAIL", statusText(llms)));
  else {
    llmsShape = llmsTxtFindings(llms.text, `${b}/`);
    const shapeOk = llmsShape.h1 && llmsShape.sections > 0 && llmsShape.links > 0;
    rows.push(row("llms.txt", "/llms.txt", shapeOk && /^text\/(plain|markdown)$/.test(llms.type) ? (llms.bytes > LLMS_WARN_BYTES ? "warn" : "ok") : "FAIL",
      `${llms.type || "no type"}, ${(llms.bytes / 1024).toFixed(1)} KB, H1 ${llmsShape.h1 ? "first" : "missing"}, summary ${llmsShape.summary ? "yes" : "no"}, ${llmsShape.sections} sections, ${llmsShape.links} links${llmsShape.relativeLinks ? ` (${llmsShape.relativeLinks} relative)` : ""}`));
  }
  const full = await get(fetchImpl, `${b}/llms-full.txt`);
  rows.push(row("llms.txt", "/llms-full.txt", full.status === 200 ? "ok" : "warn", full.status === 200 ? `${full.type}, ${(full.bytes / 1024).toFixed(1)} KB` : statusText(full)));

  // Discovery documents.
  const x402 = await get(fetchImpl, `${b}/.well-known/x402`);
  const x = json(x402.text);
  const resources = Array.isArray(x?.resources) ? x.resources.length : null;
  rows.push(row("discovery", "/.well-known/x402", x402.status === 200 && x && resources ? "ok" : "FAIL", x402.status === 200 ? (x ? `${resources ?? "no"} resources` : "not JSON") : statusText(x402)));
  const oa = await get(fetchImpl, `${b}/openapi.json`);
  const o = json(oa.text);
  rows.push(row("discovery", "/openapi.json", oa.status === 200 && o?.openapi ? "ok" : "FAIL", oa.status === 200 ? (o ? `OpenAPI ${o.openapi}, ${Object.keys(o.paths || {}).length} paths` : "not JSON") : statusText(oa)));
  const card = await get(fetchImpl, `${b}/.well-known/mcp/server-card.json`);
  const c = json(card.text);
  rows.push(row("discovery", "/.well-known/mcp/server-card.json", card.status === 200 && c ? "ok" : "FAIL", card.status === 200 ? (c ? `${c.serverInfo?.name || c.name || "unnamed"}` : "not JSON") : statusText(card)));
  const glama = await get(fetchImpl, `${b}/.well-known/glama.json`);
  rows.push(row("discovery", "/.well-known/glama.json", glama.status === 200 && json(glama.text) ? "ok" : "warn", statusText(glama)));
  const proof = await get(fetchImpl, `${b}/.well-known/mcp-registry-auth`);
  rows.push(row("discovery", "/.well-known/mcp-registry-auth", proof.status === 200 && /^v=MCPv1;/.test(proof.text.trim()) ? "ok" : "warn", proof.status === 200 ? "proof record served" : `${statusText(proof)} (served only while the registry proof is set)`));
  const init = await get(fetchImpl, `${b}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ai-visibility", version: "1" } } }),
  });
  const initBody = json(init.text.includes("data:") ? init.text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : init.text);
  const caps = initBody?.result?.capabilities;
  rows.push(row("discovery", "MCP initialize on /mcp", init.status === 200 && caps ? "ok" : "FAIL", init.status === 200 && caps ? `${initBody.result.serverInfo?.name || "?"} ${initBody.result.serverInfo?.version || ""}; capabilities ${Object.keys(caps).join(", ")}` : statusText(init)));
  const registryUrl = registry ?? (b === PRODUCTION ? MCP_REGISTRY_ENTRY_URL : null);
  if (registryUrl) {
    const reg = await get(fetchImpl, registryUrl);
    const e = json(reg.text);
    const server = e?.server || e;
    const remotes = (server?.remotes || []).map((r) => r.url);
    const listed = remotes.some((u) => String(u).replace(/\/+$/, "") === `${b}/mcp`);
    rows.push(row("discovery", `MCP Registry entry ${MCP_REGISTRY_NAME}`, reg.status === 200 && listed ? "ok" : "FAIL", reg.status === 200 ? `version ${server?.version || "?"}; remote ${listed ? `${b}/mcp` : `not ${b}/mcp (${remotes.join(" ") || "none"})`}` : statusText(reg)));
  }

  // Sitemap coverage.
  const locs = new Set();
  // The sitemaps robots.txt declares on this host, else /sitemap.xml; an index is expanded.
  const own = declared.filter((u) => { try { return new URL(u).origin === new URL(b).origin; } catch { return false; } });
  const queue = own.length ? [...new Set(own)] : [`${b}/sitemap.xml`];
  const seenMaps = new Set(queue);
  let read = 0;
  while (queue.length && read < 20) {
    const sm = await get(fetchImpl, queue.shift());
    read++;
    if (sm.status !== 200) { rows.push(row("sitemap", "read", "FAIL", statusText(sm))); continue; }
    const index = /<sitemapindex[\s>]/i.test(sm.text);
    for (const raw of sitemapTexts(sm.text, "loc", 50_000)) {
      const loc = raw.replace(/&amp;/g, "&");
      if (!index) locs.add(loc);
      else if (!seenMaps.has(loc)) { seenMaps.add(loc); queue.push(loc); }
    }
  }
  rows.push(row("sitemap", "URLs listed", locs.size ? "ok" : "FAIL", `${locs.size} URLs from ${read} sitemap file(s)`));
  if (locs.size) {
    const home = sitemapMissing(locs, [`${b}/`]);
    rows.push(row("sitemap", "home page", home.length ? "FAIL" : "ok", home.length ? "missing" : "listed"));
    const pricing = await get(fetchImpl, `${b}/api/pricing`);
    const p = json(pricing.text);
    const slugs = [...new Set((Array.isArray(p?.endpoints) ? p.endpoints : []).map((t) => t?.slug).filter((s) => typeof s === "string"))];
    if (slugs.length) {
      // A skill pack (slug skill-<pack>) has its page at /skills/<pack>.
      const missing = sitemapMissing(locs, slugs.map((s) => (s.startsWith("skill-") ? `${b}/skills/${s.slice(6)}` : `${b}/tools/${s}`)));
      rows.push(row("sitemap", "tool and pack pages", missing.length ? "warn" : "ok", `${slugs.length - missing.length} of ${slugs.length} listed${missing.length ? `; missing: ${missing.slice(0, 8).map((u) => u.slice(b.length)).join(" ")}${missing.length > 8 ? " ..." : ""}` : ""}`));
    } else rows.push(row("sitemap", "tool and pack pages", "warn", `/api/pricing ${statusText(pricing)}: no slugs read`));
    if (llmsShape?.ownPages.length) {
      const missing = sitemapMissing(locs, llmsShape.ownPages);
      rows.push(row("sitemap", "pages /llms.txt links", missing.length ? "warn" : "ok", `${llmsShape.ownPages.length - missing.length} of ${llmsShape.ownPages.length} listed${missing.length ? `; missing: ${missing.slice(0, 8).map((u) => u.slice(b.length)).join(" ")}${missing.length > 8 ? " ..." : ""}` : ""}`));
    }
  }
  return rows;
}

/** A fixed-width table, one line per row. */
export function renderTable(rows) {
  const cols = ["area", "check", "result", "detail"];
  const w = cols.map((c) => Math.min(c === "detail" ? 200 : 48, Math.max(c.length, maxOf(rows.map((r) => String(r[c]).length)))));
  const line = (r) => cols.map((c, i) => String(r[c]).slice(0, w[i]).padEnd(w[i])).join("  ").trimEnd();
  return [line({ area: "AREA", check: "CHECK", result: "RESULT", detail: "DETAIL" }), w.map((n) => "-".repeat(n)).join("  "), ...rows.map(line)].join("\n");
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--base");
  const base = at >= 0 ? args[at + 1] : PRODUCTION;
  const rows = await runChecks({ base, agentFetch: !args.includes("--no-agent-fetch") });
  if (args.includes("--json")) console.log(JSON.stringify({ base, at: new Date().toISOString(), rows }, null, 2));
  else {
    console.log(`AI visibility of ${base} (${new Date().toISOString()})\n`);
    console.log(renderTable(rows));
    const n = (k) => rows.filter((r) => r.result === k).length;
    console.log(`\n${n("ok")} ok, ${n("warn")} warn, ${n("FAIL")} FAIL`);
  }
  process.exit(rows.some((r) => r.result === "FAIL") ? 1 : 0);
}
