#!/usr/bin/env node
// /.well-known/api-catalog (RFC 9727) and /.well-known/agent-skills/index.json
// (src/well-known-indexes.js), on a booted server under the hosted address and
// on a self-hosted copy: every address they name answers with the type stated,
// and each skill's digest is that of the bytes its address answers.
//
//   node scripts/test-well-known-indexes.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHash } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { AGENT_SKILLS_SCHEMA, AI_CATALOG_SPEC_VERSION, API_CATALOG_PROFILE, DISCOVERY_ALIASES, SKILL_DESCRIPTION_MAX, agentSkillsIndex, skillFrontmatter } from "../src/well-known-indexes.js";
import { registerWellKnown } from "../src/well-known-store.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

ok(JSON.stringify(skillFrontmatter("---\nname: a\ndescription: >\n  one\n  two: three\n---\nbody: x")) === JSON.stringify({ name: "a", description: "one two: three" }), "a folded description reads as one line, and the body is not read");
ok(skillFrontmatter("# no frontmatter") === null, "a file with no frontmatter reads as none");
let threw = false;
try { agentSkillsIndex([{ url: "/x", text: "plain" }]); } catch { threw = true; }
ok(threw, "a file with no name and description is never listed");
const taken = (p) => { try { registerWellKnown(p, "x", "text/plain"); return true; } catch { return false; } };
ok(["api-catalog", "agent-skills/index.json", "ai-catalog.json"].every((p) => !taken(p)) && taken("agent-skills/other.txt"), "the operator document store cannot take any of these addresses (control: it takes another)");

const quiet = { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", X402_SYNC_ON_START: "false" };
for (const [label, site] of [["hosted", "https://agent402.tools"], ["self-hosted", "https://tools.example.org"]]) {
  const srv = await bootServer({ stores: `well-known-indexes-${label}`, env: { ...quiet, BASE_URL: site } });
  try {
    const at = (href) => { const u = new URL(href, site); return u.origin === site ? `${srv.url}${u.pathname}${u.search}` : null; };
    const r = await fetch(`${srv.url}/.well-known/api-catalog`);
    const doc = await r.json();
    ok(r.status === 200 && r.headers.get("content-type") === `application/linkset+json; profile="${API_CATALOG_PROFILE}"`, `${label}: the catalog is a linkset with the RFC's profile (${r.headers.get("content-type")})`);
    const head = await fetch(`${srv.url}/.well-known/api-catalog`, { method: "HEAD" });
    ok(head.status === 200 && /rel="api-catalog"/.test(head.headers.get("link") || ""), `${label}: HEAD answers the api-catalog Link header`);
    const [own, ...apis] = doc.linkset;
    ok(own.item.length > 0 && JSON.stringify(own.item.map((i) => i.href)) === JSON.stringify(apis.map((a) => a.anchor)), `${label}: every API listed is described, and no other (${apis.map((a) => a.anchor).join(", ")})`);
    const wrong = [];
    for (const api of apis) {
      for (const rel of ["service-desc", "service-doc", "status"]) if (!api[rel]?.length) wrong.push(`${api.anchor} has no ${rel}`);
      for (const link of Object.values(api).filter(Array.isArray).flat()) {
        const got = at(link.href) && await fetch(at(link.href), { redirect: "manual" });
        await got?.arrayBuffer();
        if (got?.status !== 200 || !String(got.headers.get("content-type")).startsWith(link.type)) wrong.push(`${link.href} ${got?.status} ${got?.headers.get("content-type")}`);
      }
    }
    ok(wrong.length === 0, `${label}: every document it names is on this origin and answers 200 with the type stated (${wrong.join("; ") || "all"})`);

    const ir = await fetch(`${srv.url}/.well-known/agent-skills/index.json`);
    const index = await ir.json();
    ok(ir.status === 200 && /^application\/json/.test(ir.headers.get("content-type") || "") && index.$schema === AGENT_SKILLS_SCHEMA && index.skills.length === 1, `${label}: the skills index states its format and lists the one skill file`);
    for (const s of index.skills) {
      const f = await fetch(at(s.url));
      const bytes = Buffer.from(await f.arrayBuffer());
      const meta = skillFrontmatter(bytes.toString("utf8"));
      ok(f.status === 200 && /^text\/markdown/.test(f.headers.get("content-type") || "") && s.type === "skill-md" && s.digest === `sha256:${createHash("sha256").update(bytes).digest("hex")}`, `${label}: ${s.url} answers the bytes the digest names`);
      ok(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s.name) && s.name.length <= 64 && s.name === meta?.name && s.description === meta?.description && s.description.length <= SKILL_DESCRIPTION_MAX, `${label}: name and description are the file's own, inside the format's bounds (${s.description.length} characters)`);
    }

    // The agent catalog: every entry is a document on this origin that answers
    // 200 with the type the entry states, and the MCP and A2A entries are the
    // ones the API catalog names.
    const cr = await fetch(`${srv.url}/.well-known/ai-catalog.json`);
    const cat = await cr.json();
    ok(cr.status === 200 && /^application\/json/.test(cr.headers.get("content-type") || "") && cat.specVersion === AI_CATALOG_SPEC_VERSION, `${label}: the agent catalog answers JSON and states its format version`);
    ok(cat.host?.identifier === site && typeof cat.host.displayName === "string" && cat.host.displayName.length > 0 && typeof cat.host.description === "string" && cat.host.description.length > 20, `${label}: the catalog names its host by this origin (${cat.host?.identifier})`);
    const urls = cat.entries.map((e) => e.url);
    const bad = [];
    for (const e of cat.entries) {
      if (![e.identifier, e.displayName, e.description, e.mediaType, e.url].every((v) => typeof v === "string" && v)) bad.push(`${e.url} lacks a field`);
      const got = at(e.url) && await fetch(at(e.url), { redirect: "manual" });
      await got?.arrayBuffer();
      if (got?.status !== 200 || !String(got.headers.get("content-type")).startsWith(e.mediaType)) bad.push(`${e.url} ${got?.status} ${got?.headers.get("content-type")}`);
    }
    ok(cat.entries.length >= 4 && new Set(urls).size === urls.length && bad.length === 0, `${label}: every entry is a document on this origin that answers 200 with the type stated (${bad.join("; ") || "all"})`);
    const descs = doc.linkset.flatMap((l) => (l["service-desc"] || []).map((d) => d.href));
    ok(descs.every((h) => urls.includes(h)), `${label}: the catalog lists every service description the API catalog names (${descs.join(", ")})`);
    ok(urls.includes(`${site}/llms.txt`) && urls.includes(`${site}/openapi.json`) && urls.includes(`${site}/mcp/server-card`) && !urls.some((u) => /agent-card/.test(u)), `${label}: llms.txt, the OpenAPI document and the MCP card are listed, and no A2A card while the endpoint is off`);

    // Addresses crawlers ask for that this server holds under another name
    // (DISCOVERY_ALIASES, and the compressed sitemap): each answers one 301
    // to a document that answers 200. A format this server writes no document
    // in is left the ordinary 404, and so is a neighboring address nobody listed.
    for (const [from, to] of [...Object.entries(DISCOVERY_ALIASES), ["/sitemap.xml.gz", "/sitemap.xml"]]) {
      const hop = await fetch(`${srv.url}${from}`, { redirect: "manual" });
      await hop.arrayBuffer();
      const target = await fetch(`${srv.url}${to}`, { redirect: "manual" });
      await target.arrayBuffer();
      ok(hop.status === 301 && hop.headers.get("location") === to && target.status === 200, `${label}: ${from} answers 301 to ${to}, which answers 200 (got ${hop.status} ${hop.headers.get("location")}, then ${target.status})`);
    }
    ok(DISCOVERY_ALIASES["/.well-known/mcp.json"] === "/.well-known/mcp/server-card.json" && DISCOVERY_ALIASES["/agents.json"] === "/.well-known/ai-catalog.json" && Object.keys(DISCOVERY_ALIASES).length === 2, `${label}: the MCP address goes to the server card and the agents address to the agent catalog, and nothing else is aliased`);
    for (const p of ["/.well-known/ai-plugin.json", "/.well-known/openrpc.json", "/.well-known/mcp.yaml", "/agents.json.gz", "/sitemap.xml.zip"]) {
      const miss = await fetch(`${srv.url}${p}`, { redirect: "manual" });
      await miss.arrayBuffer();
      ok(miss.status === 404, `${label}: ${p} names no document here and stays 404 (got ${miss.status})`);
    }
  } finally { await srv.stop(); }
}

// With the A2A endpoint on, its card is an entry and it answers.
{
  const site = "https://agent402.tools";
  const srv = await bootServer({ stores: "well-known-indexes-a2a", env: { ...quiet, BASE_URL: site, A2A_ENDPOINT: "on" } });
  try {
    const cat = await (await fetch(`${srv.url}/.well-known/ai-catalog.json`)).json();
    const card = cat.entries.find((e) => e.url === `${site}/.well-known/agent-card.json`);
    const got = card && await fetch(`${srv.url}/.well-known/agent-card.json`);
    await got?.arrayBuffer();
    ok(Boolean(card) && got.status === 200 && String(got.headers.get("content-type")).startsWith(card.mediaType), "A2A on: the agent card is an entry and its address answers");
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
