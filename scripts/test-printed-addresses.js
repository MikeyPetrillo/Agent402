#!/usr/bin/env node
// Addresses this server prints that a crawler requested and found dead
// (read off the edge logs, 2026-12-31), each held at its source:
//
//   1. AN ADDRESS NEVER ENDS A SENTENCE. One crawler asked for about 120 dead
//      addresses a day of the form "/api/lending-rates." (a real route and
//      the period after it). Every tool page's meta description closed with
//      "GET /api/<slug>." and a reader that takes text for addresses keeps
//      the period. No own address (an absolute URL, or a path under /api/ or
//      /v1/) is followed at once by a sentence's period on: /llms.txt,
//      /llms-full.txt, /agents.md, /SKILL.md, /tools.md, /docs.md, every
//      tool's description and field descriptions (/api/pricing: the text its
//      page, its markdown copy and the listings print), every description in
//      /openapi.json, and every tool page's description tags. An address in
//      code marks or in a link's parentheses is followed by the mark, not
//      the period, and is fine.
//   2. A PLACEHOLDER ADDRESS IS NOT A LINK. "<origin>/api/index?seller=<host>"
//      printed bare is requested as written and answers 404. In the text
//      files an address of this origin that carries a placeholder is
//      requested as a crawler would cut it, and must not answer 400, 404 or
//      410.
//   3. THE API EXPLORER LINKS TOOL PAGES BY SLUG. It built /tools/<id> from
//      the OpenAPI operationId, which for a GET tool is the slug with "Get"
//      on the end (/tools/exchange-spreadGet). Every tool link it renders is
//      a live tool's page.
//
// The changelog feed and the guides' markdown are not read here: their text
// is the changelog's and the guides' own files.
//
//   node scripts/test-printed-addresses.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// An absolute URL, or a path of ours (/api/..., /v1/...) that no host
// precedes, followed at once by a period that ends a sentence (white space or
// the end of the text after it).
const ADDRESS_THEN_PERIOD = /(?:https?:\/\/[^\s<>()`"'\]]*[A-Za-z0-9/_=&%~-]|(?<![A-Za-z0-9._~%-])\/(?:api|v1)\/[A-Za-z0-9/_?=&%~-]*[A-Za-z0-9/_=&~-])\.(?=\s|$)/g;
const hitsIn = (s) => [...String(s).matchAll(ADDRESS_THEN_PERIOD)].map((m) => `${String(s).slice(Math.max(0, m.index - 40), m.index)}[${m[0]}]`.replace(/\s+/g, " "));
/** Markdown without its fenced blocks: a sample answer is data, not our sentence. */
const prose = (md) => String(md).replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, "");

// ---- controls: the scan catches each form found, and passes each fix -------------
ok(hitsIn("$0.005 per call over x402. GET /api/lending-rates. No API key or signup.").length === 1, "control: a route that closes a sentence is caught");
ok(hitsIn("a reliability report at https://agent402.tools/api/reliability. A buyer").length === 1 && hitsIn("for people: https://www.ask402.ai.").length === 1, "control: an absolute address that closes a sentence is caught, a bare host included");
ok(hitsIn("POST /api/skill/feed-watch.\nNext line").length === 1 && hitsIn("as on /api/index?seller=.").length === 1, "control: caught at a line end, and after a query string");
ok(hitsIn("GET /api/lending-rates needs no API key or signup.").length === 0 && hitsIn("see `/api/tts`. Next").length === 0 && hitsIn("the page (https://agent402.tools/pricing). Next").length === 0 && hitsIn("[pricing](https://agent402.tools/pricing). Next").length === 0, "control: an address followed by a word, a code mark or a closing parenthesis passes");
ok(hitsIn("Source: data.sec.gov/api/xbrl/frames. Next").length === 0 && hitsIn("version 1.2. Next").length === 0 && hitsIn("https://agent402.tools/llms.txt lists them").length === 0, "control: another host's path, a number and a file name mid-sentence pass");
ok(prose("a\n```json\n{\"u\":\"https://x.test/a.\"}\n```\nb https://x.test/b. c").includes("https://x.test/b.") && !prose("a\n```json\n{\"u\":\"https://x.test/a. \"}\n```\nb").includes("x.test/a"), "control: a fenced sample is left out and the text around it is read");

const SITE = "https://agent402.tools";
const srv = await bootServer({
  stores: "printed-addresses",
  env: { FREE_MODE: "true", BASE_URL: SITE, X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" },
});
try {
  const get = async (path, init) => { const r = await fetch(`${srv.url}${path}`, { redirect: "manual", ...init }); return { status: r.status, text: await r.text() }; };

  // ---- 1. the text files --------------------------------------------------------
  const TEXT_FILES = ["/llms.txt", "/llms-full.txt", "/agents.md", "/SKILL.md", "/tools.md", "/docs.md"];
  const texts = new Map();
  for (const path of TEXT_FILES) {
    const r = await get(path);
    texts.set(path, r.text);
    const hits = hitsIn(prose(r.text));
    ok(r.status === 200 && r.text.length > 500 && hits.length === 0, `${path}: no address closes a sentence${hits.length ? ` (${hits.length}): ${hits.slice(0, 5).join(" | ")}` : ""}`);
  }

  // ---- 1. every tool's own text ---------------------------------------------------
  const pricing = JSON.parse((await get("/api/pricing")).text);
  const tools = pricing.endpoints || [];
  const stringsOf = (v, out = []) => { if (typeof v === "string") out.push(v); else if (v && typeof v === "object") for (const k of Object.keys(v)) if (!/^(example|examples|sample|output|default)$/i.test(k)) stringsOf(v[k], out); return out; };
  const toolHits = [];
  for (const t of tools) {
    const hits = [t.description, t.pageSummary, ...stringsOf(t.inputSchema), ...stringsOf(t.input)].filter((s) => typeof s === "string").flatMap(hitsIn);
    if (hits.length) toolHits.push(`${t.slug}: ${hits[0]}`);
  }
  ok(tools.length >= 400 && toolHits.length === 0, `no tool's description or field text closes a sentence on an address (${tools.length} tools)${toolHits.length ? `: ${toolHits.slice(0, 8).join(" | ")}` : ""}`);

  // ---- 1. the OpenAPI document's descriptions --------------------------------------
  {
    const doc = JSON.parse((await get("/openapi.json")).text);
    const hits = [];
    const walk = (v, path) => {
      if (typeof v === "string") { if (/(description|summary|x-guidance)$/.test(path)) for (const h of hitsIn(v)) hits.push(`${path}: ${h}`); return; }
      if (!v || typeof v !== "object") return;
      for (const k of Object.keys(v)) if (!/^(example|examples|x-example|default)$/i.test(k)) walk(v[k], `${path}/${k}`);
    };
    walk(doc, "");
    const own = hits;
    ok(Object.keys(doc.paths || {}).length >= 400 && own.length === 0, `/openapi.json: no description closes a sentence on an address${own.length ? ` (${own.length}): ${own.slice(0, 6).join(" | ")}` : ""}`);
  }

  // ---- 1. every tool page's description tags ---------------------------------------
  {
    const bad = [];
    let read = 0;
    const queue = tools.map((t) => t.slug).filter(Boolean);
    const worker = async () => {
      for (let slug = queue.pop(); slug; slug = queue.pop()) {
        const r = await get(`/tools/${slug}`);
        if (r.status !== 200) { if (r.status !== 301) bad.push(`${slug}: status ${r.status}`); continue; }
        read++;
        const tags = [...r.text.matchAll(/<meta (?:name|property)="(?:description|og:description|twitter:description)" content="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
        if (tags.length < 2) bad.push(`${slug}: ${tags.length} description tags`);
        for (const h of tags.flatMap(hitsIn)) bad.push(`${slug}: ${h}`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    ok(read >= 400 && bad.length === 0, `no tool page's description tag closes a sentence on its route (${read} pages)${bad.length ? `: ${bad.slice(0, 8).join(" | ")}` : ""}`);
    const lending = await get("/tools/lending-rates");
    ok(lending.status !== 200 || (/GET \/api\/lending-rates needs no API key or signup\./.test(lending.text) && !/\/api\/lending-rates\./.test(lending.text)), "the page the crawler read: /tools/lending-rates names its route mid-sentence, and nowhere with a period after it");
    for (const path of ["/api/lending-rates.", "/api/dex-pair.", "/api/skill/feed-watch."]) {
      const dead = await get(path);
      ok(dead.status === 404, `control: ${path} is the dead address those tags printed (got ${dead.status})`);
    }
  }

  // ---- 2. a placeholder address is not a link ---------------------------------------
  {
    const dead = [];
    let asked = 0;
    for (const path of ["/llms.txt", "/llms-full.txt", "/agents.md", "/SKILL.md"]) {
      const printed = new Set([...texts.get(path).matchAll(/https:\/\/agent402\.tools(\/[^\s`"')\]]*<[^\s`"')\]]*)/g)].map((m) => m[1]));
      for (const p of printed) {
        // As a crawler cuts it: at the placeholder, and with the placeholder kept.
        for (const asIs of [p.slice(0, p.indexOf("<")), encodeURI(p)]) {
          asked++;
          const r = await get(asIs);
          if ([400, 404, 410].includes(r.status)) dead.push(`${path} prints ${p} -> ${asIs} answers ${r.status}`);
        }
      }
    }
    // A markdown link is followed as written: one whose address stops at an
    // empty query value (/api/reputation?seller=) asked the route for nothing.
    for (const path of ["/llms.txt", "/llms-full.txt", "/agents.md", "/SKILL.md"]) {
      for (const m of texts.get(path).matchAll(/\]\(https:\/\/agent402\.tools(\/[^\s)]*=)\)/g)) {
        asked++;
        const r = await get(m[1]);
        if ([400, 404, 410].includes(r.status)) dead.push(`${path} links ${m[1]}, which answers ${r.status}`);
      }
    }
    ok(dead.length === 0, `no address printed with a placeholder or an empty query value answers 400, 404 or 410 when requested as printed (${asked} requests)${dead.length ? `: ${dead.slice(0, 6).join(" | ")}` : ""}`);
    const miss = await get(`/api/index?seller=${encodeURIComponent("<host>")}`);
    ok(miss.status === 404, `control: the address llms-full.txt printed bare, /api/index?seller=<host>, answers 404 (got ${miss.status})`);
    ok(/`GET \/api\/index\?seller=<host>`/.test(texts.get("/llms-full.txt")) && /`GET \/api\/reputation\?seller=<host>`/.test(texts.get("/llms-full.txt")), "/llms-full.txt names the seller lookups as a method and path in code marks");
    const plain = await get("/api/index");
    ok(plain.status === 200, `control: the plain /api/index answers 200 (got ${plain.status})`);
  }

  // ---- 3. the API explorer's tool links ---------------------------------------------
  {
    const openapi = (await get("/openapi.json")).text;
    const dom = new JSDOM('<!doctype html><html><body><input id="aeSearch"><span id="aeCount"></span><div id="aeCats"></div><div id="aeList"></div></body></html>', { url: `${SITE}/docs/api/explorer`, runScripts: "outside-only" });
    const w = dom.window;
    const served = { "/api/pricing": JSON.stringify(pricing), "/openapi.json": openapi };
    w.fetch = async (u) => ({ ok: Object.hasOwn(served, u), status: Object.hasOwn(served, u) ? 200 : 404, json: async () => JSON.parse(served[u]) });
    w.eval(readFileSync(new URL("../assets/js/api-explorer.js", import.meta.url), "utf8"));
    await waitUntil(() => Boolean(w.document.querySelector(".ae-try-btn")), { deadlineMs: 20_000 });
    const hrefs = [...w.document.querySelectorAll(".ae-try-btn")].map((a) => a.getAttribute("href"));
    const slugs = new Set(tools.map((t) => t.slug));
    const toolLinks = hrefs.filter((h) => h.startsWith("/tools/"));
    const wrong = toolLinks.filter((h) => !slugs.has(decodeURIComponent(h.slice("/tools/".length))));
    ok(hrefs.length >= 400 && toolLinks.length >= 100 && wrong.length === 0, `the API explorer links ${toolLinks.length} tool pages, each a live tool's (${hrefs.length} rows)${wrong.length ? `: ${wrong.slice(0, 6).join(", ")}` : ""}`);
    const getTool = tools.find((t) => t.method === "GET" && !t.computePayable);
    ok(Boolean(getTool) && toolLinks.includes(`/tools/${getTool.slug}`) && !hrefs.some((h) => /Get$/.test(h)), `a GET tool is linked by its slug, never by its operationId (${getTool?.slug})`);
    const opId = JSON.parse(openapi).paths?.[getTool?.path]?.get?.operationId;
    const guessed = await get(`/tools/${opId}`);
    ok(opId === `${getTool?.slug}Get` && guessed.status === 404, `control: that tool's operationId is ${opId}, and /tools/${opId} is the dead address the explorer printed (got ${guessed.status})`);
  }
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
