#!/usr/bin/env node
// The machine catalogs can be read in parts. /openapi.json is megabytes and
// answered the same bytes whatever ?tag= or ?category= said, so an agent with
// one task had to load the whole catalog. Now:
//   - /openapi.json?category=<key> and ?tag=<word> answer a valid OpenAPI
//     document holding only the matching operations; an unknown value is a 404
//     that lists the categories
//   - /tools.md lists one markdown catalog per category, /tools/category/<key>.md
//     lists every tool of that category with its route and catalog price, and
//     the earlier path /tools/<key>.md still answers it where no tool has the
//     key as its slug (there it is the tool's own copy: scripts/test-tool-markdown.js)
//   - size budgets: every category file within CATEGORY_MD_BUDGET_BYTES and
//     every category subset of the OpenAPI document well under the whole
// Boots FREE_MODE on a free port.
//
//   node scripts/test-agent-catalogs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { CATEGORY_MD_BUDGET_BYTES } from "../src/category-markdown.js";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
// A category subset may take at most this share of the whole document.
const SUBSET_MAX_SHARE = 0.5;

const SITE = "https://agent402.tools";
// Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
const srv = await bootServer({
  stores: "agent-catalogs",
  env: { FREE_MODE: "true", BASE_URL: SITE, X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" },
});
const BASE = srv.url;
try {
  ok(srv.port > 0, "server booted");
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const rows = pricing.endpoints || [];
  const fullText = await (await fetch(`${BASE}/openapi.json`)).text();
  const full = JSON.parse(fullText);
  const fullOpsList = Object.values(full.paths).flatMap((p) => Object.values(p));
  const fullOps = fullOpsList.length;
  const cats = [...new Set(rows.map((r) => r.category))].filter(Boolean);
  ok(cats.length > 5, `the catalog uses ${cats.length} categories`);
  const fixedIds = new Set(fullOpsList.filter((o) => !(o.tags || []).some((t) => cats.includes(t))).map((o) => o.operationId));
  ok(fixedIds.size < 20, `the document's fixed routes outside the catalog are few (${fixedIds.size})`);

  // OpenAPI subsets.
  let biggest = 0;
  const failsBefore = fail;
  for (const c of cats) {
    const r = await fetch(`${BASE}/openapi.json?category=${encodeURIComponent(c)}`);
    if (r.status !== 200) { ok(false, `?category=${c} answers 200 (got ${r.status})`); continue; }
    const text = await r.text();
    const doc = JSON.parse(text);
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p));
    const mine = ops.filter((o) => (o.tags || []).includes(c));
    const others = ops.filter((o) => !(o.tags || []).includes(c));
    const wantOps = fullOpsList.filter((o) => (o.tags || []).includes(c)).length;
    // Beside the category's own operations, only the document's fixed free
    // routes (no catalog category) may appear.
    if (!(doc.openapi === full.openapi && mine.length === wantOps && mine.length > 0 && others.every((o) => fixedIds.has(o.operationId)) && ops.length < fullOps)) {
      ok(false, `?category=${c}: an OpenAPI document of only that category's operations (${mine.length} of ${wantOps}, ${others.length} others)`);
    }
    if (doc.info?.["x-subset"]?.category !== c) ok(false, `?category=${c}: info.x-subset names the filter`);
    biggest = Math.max(biggest, text.length);
  }
  ok(fail === failsBefore, `every one of ${cats.length} category subsets holds exactly that category's operations`);
  ok(biggest > 0 && biggest <= fullText.length * SUBSET_MAX_SHARE, `every category subset is at most ${SUBSET_MAX_SHARE * 100}% of the whole document (largest ${biggest} of ${fullText.length} bytes)`);
  // A tag that is not a category: the tools that carry it, from every category.
  {
    const r = await fetch(`${BASE}/openapi.json?tag=pdf`);
    const doc = r.status === 200 ? await r.json() : null;
    const ops = doc ? Object.values(doc.paths).flatMap((p) => Object.values(p)).filter((o) => !fixedIds.has(o.operationId)) : [];
    const cats2 = new Set(ops.flatMap((o) => o.tags || []));
    ok(doc && ops.length > 1 && ops.length < 60 && ops.some((o) => /pdf/.test(o.operationId)) && doc.info?.["x-subset"]?.tag === "pdf", `?tag=pdf answers the tools tagged pdf (${ops.length} ops across ${cats2.size} categories)`);
  }
  const bad = await fetch(`${BASE}/openapi.json?category=no-such-category`);
  const badBody = bad.status === 404 ? await bad.json() : null;
  ok(bad.status === 404 && Array.isArray(badBody?.categories) && badBody.categories.length === cats.length, `an unknown category is a 404 listing the ${cats.length} categories`);
  ok((await fetch(`${BASE}/openapi.json?tag=%3Cscript%3E`)).status === 404, "a value outside the slug alphabet is a 404");
  ok((await fetch(`${BASE}/openapi.json`)).headers.get("etag") !== (await fetch(`${BASE}/openapi.json?category=${cats[0]}`)).headers.get("etag"), "a subset has its own ETag");

  // Every catalog operation says what it answers: a typed schema and one sample
  // answer, or the bytes' content types.
  {
    const untyped = [], sampleless = [];
    for (const r of rows) {
      const content = full.paths[r.path]?.[r.method.toLowerCase()]?.responses?.["200"]?.content || {};
      const json = content["application/json"];
      const bytes = Object.entries(content).some(([t, c]) => t !== "application/json" && c.schema?.format === "binary");
      if (!bytes && !Object.keys(json?.schema?.properties || {}).length) untyped.push(r.slug);
      if (!bytes && !Object.keys(json?.example || {}).length) sampleless.push(r.slug);
    }
    ok(rows.length > 400 && untyped.length === 0, `/openapi.json declares an output schema for every one of ${rows.length} tools${untyped.length ? ` (not ${untyped.slice(0, 8).join(", ")})` : ""}`);
    ok(sampleless.length === 0, `and a sample answer${sampleless.length ? ` (not ${sampleless.slice(0, 8).join(", ")})` : ""}`);
  }

  // One tool's operation alone, and the /api/find row that links it.
  {
    const r = await fetch(`${BASE}/openapi.json?tool=site-crawl`);
    const text = await r.text(), doc = JSON.parse(text);
    ok(r.status === 200 && Object.keys(doc.paths).join() === "/api/site-crawl" && doc.info?.["x-subset"]?.tool === "site-crawl" && text.length < 40_000, `?tool=site-crawl answers that one operation (${text.length} bytes)`);
    ok(JSON.stringify(doc.paths["/api/site-crawl"]) === JSON.stringify(full.paths["/api/site-crawl"]), "the same operation the whole document carries");
    ok((await fetch(`${BASE}/openapi.json?tool=no-such-tool`)).status === 404, "an unknown tool is a 404");
    const { FIND_SCHEMA_MAX_BYTES, FIND_SAMPLE_MAX_BYTES } = await import("../src/find-output.js");
    const bare = [], wide = [], unknown = [];
    let seen = 0, linked = 0;
    for (const q of ["hash text", "weather", "sec filings", "generate image", "token price", "pdf", "crawl a website", "validate an email"]) {
      for (const x of (await (await fetch(`${BASE}/api/find?k=25&q=${encodeURIComponent(q)}`)).json()).results || []) {
        seen++;
        if (!x.outputSchema && !x.outputTypes) bare.push(x.slug);
        if (JSON.stringify(x.outputSchema || "").length > FIND_SCHEMA_MAX_BYTES || JSON.stringify(x.outputExample || "").length > FIND_SAMPLE_MAX_BYTES) wide.push(x.slug);
        const [m, p] = x.route.split(" ");
        const props = full.paths[p]?.[m.toLowerCase()]?.responses?.["200"]?.content?.["application/json"]?.schema?.properties || {};
        if (Object.keys(x.outputSchema?.properties || {}).some((k) => !(k in props))) unknown.push(x.slug);
        if (x.openapi === `${SITE}/openapi.json?tool=${x.slug}`) linked++;
      }
    }
    ok(seen > 100 && bare.length === 0 && linked === seen, `every /api/find row says what the tool answers and links its full operation (${seen} rows; without: ${bare.slice(0, 5).join(", ") || "none"})`);
    ok(wide.length === 0 && unknown.length === 0, `its schema and sample stay in their budgets and name only fields /openapi.json names (${[...wide, ...unknown].slice(0, 5).join(", ") || "all"})`);
    // A tool's optional output fields are a map of name to typed schema
    // (discovery.output.optional); a list of names was read as fields "0", "1"
    // on /api/find and as nothing on /openapi.json.
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const listed = [];
    const walk = (dir) => { for (const n of readdirSync(dir)) { const f = `${dir}/${n}`; if (statSync(f).isDirectory()) walk(f); else if (f.endsWith(".js") && /\boptional:\s*\[/.test(readFileSync(f, "utf8"))) listed.push(f.slice(f.indexOf("src/"))); } };
    walk(fileURLToPath(new URL("../src", import.meta.url)));
    ok(listed.length === 0, `every declared optional output is a typed map, never a list of names (${listed.join(", ") || "all"})`);
  }

  // Markdown catalogs.
  const idx = await fetch(`${BASE}/tools.md`);
  const idxText = await idx.text();
  ok(idx.status === 200 && /markdown/.test(idx.headers.get("content-type") || ""), "/tools.md answers markdown");
  const listed = [...idxText.matchAll(/\/tools\/category\/([a-z0-9-]+)\.md\)/g)].map((m) => m[1]);
  ok(listed.length > 5 && listed.every((c) => cats.includes(c)), `/tools.md links one file per category (${listed.length})`);
  let worst = 0;
  const slugs = new Set(rows.map((x) => x.slug));
  for (const c of listed) {
    const r = await fetch(`${BASE}/tools/category/${c}.md`);
    const text = await r.text();
    if (!slugs.has(c)) {
      const legacy = await fetch(`${BASE}/tools/${c}.md`);
      if (legacy.status !== 200 || (await legacy.text()) !== text) ok(false, `the earlier path /tools/${c}.md answers the same catalog`);
    }
    worst = Math.max(worst, Buffer.byteLength(text));
    const want = rows.filter((x) => x.category === c);
    const missing = want.filter((x) => !text.includes(`(${SITE}/tools/${x.slug})`));
    const priced = want.filter((x) => typeof x.price === "string" && !x.quoteRange).every((x) => text.includes(`${x.price}`));
    if (!(r.status === 200 && missing.length === 0 && priced)) ok(false, `/tools/category/${c}.md lists every tool of the category with its price (${want.length}; missing ${missing.slice(0, 3).map((x) => x.slug).join(", ")})`);
  }
  ok(worst > 0 && worst <= CATEGORY_MD_BUDGET_BYTES, `every category file is within its ${CATEGORY_MD_BUDGET_BYTES}-byte budget (largest ${worst})`);
  ok((await fetch(`${BASE}/tools/no-such-category.md`)).status === 404 && (await fetch(`${BASE}/tools/category/no-such-category.md`)).status === 404, "an unknown category file is a 404");
  {
    // A hostile name in the slug alphabet is answered as plain text that echoes no part of it.
    const hostile = "zz-script-alert-1-onerror";
    const r = await fetch(`${BASE}/tools/${hostile}.md`);
    const body = await r.text();
    ok(r.status === 404 && /^text\/plain/.test(r.headers.get("content-type") || "") && r.headers.get("x-content-type-options") === "nosniff" && !body.includes(hostile), "an unknown category file answers plain text that does not echo the requested name");
  }
  ok((await fetch(`${BASE}/tools/hash`)).status === 200, "a tool page still answers at /tools/<slug>");
} catch (e) {
  ok(false, e.stack || e.message);
} finally {
  await srv.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
