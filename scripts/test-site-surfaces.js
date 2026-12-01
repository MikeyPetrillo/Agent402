#!/usr/bin/env node
// Site surfaces a reader, a feed reader or a crawler meets, read from one
// FREE_MODE server on port 0 (no network: crawls and the start-up sync are off).
// Each section names the defect it holds closed.
//   node scripts/test-site-surfaces.js
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { rawGet } from "./lib/raw-get.js";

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

  // 2. Font preloads name the first screen's faces only, and each preloaded
  //    file is one a @font-face rule on the page loads.
  {
    const { body } = await text("/guides");
    const pre = [...body.matchAll(/<link rel="preload" href="(\/fonts\/[^"]+)" as="font"/g)].map((m) => m[1]);
    ok(pre.length >= 1 && pre.length <= 4, `a page preloads at most four font files (${pre.length})`);
    ok(pre.every((f) => body.includes(`url(${f})`)), "every preloaded font is one the page's own @font-face rules load");
    ok(!pre.some((f) => /geist-(600|700|800)-/.test(f)), "no heading weight is preloaded");
  }

  // 3. Last-Modified on the pages dated by their own text, equal to the
  //    sitemap's lastmod for the same URL; none on a page whose figures are
  //    read at request time, on a 404 or on a JSON answer.
  {
    const { pageLastmod } = await import("../src/page-dates.js");
    const { ownTextDay, httpDateOf } = await import("../src/last-modified.js");
    const guides = [...(await text("/guides")).body.matchAll(/href="(\/guides\/[a-z0-9-]+)"/g)].map((m) => m[1]);
    const guide = guides[0];
    ok(Boolean(guide), `a guide page is found (${guide})`);
    for (const path of [guide, "/terms", "/privacy"]) {
      const r = await get(path);
      const lm = r.headers.get("last-modified");
      const day = pageLastmod(path);
      ok(r.status === 200 && day && lm === httpDateOf(day), `${path}: Last-Modified is the sitemap's date for the page (${lm} vs ${day})`);
      const again = await rawGet(`${srv.url}${path}`, { "if-modified-since": lm || "" });
      ok(again.status === 304, `${path}: a revalidation on that date answers 304 (${again.status})`);
      const older = await rawGet(`${srv.url}${path}`, { "if-modified-since": new Date(Date.parse(lm) - 86_400_000).toUTCString() });
      ok(older.status === 200, `${path}: a copy from the day before is answered in full (${older.status})`);
    }
    for (const path of ["/", "/tools/hash", "/pricing", "/guides/no-such-guide-here", "/api/pricing"]) {
      const r = await get(path);
      ok(!r.headers.get("last-modified"), `${path}: no Last-Modified (${r.status})`);
    }
    ok(ownTextDay("/") === null && ownTextDay("/tools/hash") === null && ownTextDay("/skills/anything") === null, "the home page, tool pages and pack pages are not dated by their own text");
  }
} finally {
  await srv.stop();
}

console.log(`\ntest-site-surfaces: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
