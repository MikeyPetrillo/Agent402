#!/usr/bin/env node
// Site surfaces a reader, a feed reader or a crawler meets, read from one
// FREE_MODE server on port 0 (no network: crawls and the start-up sync are off).
// Each section names the defect it holds closed.
//   node scripts/test-site-surfaces.js
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASE = "https://agent402.tools";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const srv = await bootServer({ env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", BASE_URL: BASE }, stores: "site-surfaces" });
const get = (path, init) => fetch(`${srv.url}${path}`, { redirect: "manual", ...init });
const text = async (path, init) => { const r = await get(path, init); return { r, body: await r.text() }; };

try {
  const pricing = await (await get("/api/pricing")).json();
  const tools = pricing.tools || pricing.endpoints || [];
  ok(tools.length >= 400, `the catalog is read (${tools.length} tools)`);

  // 1. Two tools never share a name: each tool page's title and H1 is its
  //    name, so a shared one publishes two pages under one heading.
  {
    const by = new Map();
    for (const t of tools) by.set(t.name, [...(by.get(t.name) || []), t.slug]);
    const shared = [...by].filter(([, slugs]) => slugs.length > 1).map(([n, slugs]) => `${n}: ${slugs.join(", ")}`);
    ok(shared.length === 0, `every tool name is its own${shared.length ? `; shared: ${shared.join("; ")}` : ""}`);
    const h1 = async (slug) => ((await text(`/tools/${slug}`)).body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1]?.replace(/<[^>]+>/g, "").trim();
    const [a, b] = [await h1("dns"), await h1("dns-lookup")];
    ok(a && b && a !== b, `/tools/dns and /tools/dns-lookup carry different headings (${a} / ${b})`);
  }
} finally {
  await srv.stop();
}

console.log(`\ntest-site-surfaces: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
