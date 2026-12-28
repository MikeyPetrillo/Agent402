#!/usr/bin/env node
// The one-product pages (/ai-chat, /images-and-video, /markets), read from one
// paid server on port 0 with local stubs (nothing leaves this machine):
//   1. each page renders its sentence, its tools with the catalog's prices, its
//      failure rule, its own document and a link to everything else;
//   2. the first call, copied off the page and run as printed with no payment,
//      answers 402 with the price the page shows; the paid call, copied off the
//      page, is paid and served where the upstream has a stub;
//   3. <page>/openapi.json holds the page's tools and no other, each operation
//      as /openapi-full.json states it;
//   4. the pages are in the sitemap, in /llms.txt and linked from the header.
//
//   node scripts/test-focus-pages.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { pageText } from "./lib/html-text.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const { generatePrivateKey } = await import("viem/accounts");
const { FOCUS_PRODUCTS } = await import("../src/focus-products.js");
const { FOCUS_LINKS } = await import("../src/focus-page.js");
const { displayPrice } = await import("../src/pages.js");
const { failedCallFootnote } = await import("../src/settlement-footnote.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const usdOf = (p) => Number(String(p).replace(/[^0-9.]/g, ""));
const unmarked = ({ "x-mpp-flagship": _mark, ...op } = {}) => op; // an order over the whole catalog
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  const c = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  c.stdout.on("data", (d) => { out += d; });
  c.stderr.on("data", (d) => { err += d; });
  const t = setTimeout(() => c.kill("SIGKILL"), 60_000);
  c.on("close", (code) => { clearTimeout(t); resolve({ code, out, err }); });
});

// What each page must sell, by slug: the tools named here are on the page.
const EXPECT = {
  "/ai-chat": { first: "v1-chat-metered", has: ["v1-chat-metered", "v1-chat-metered-messages", "v1-chat-nano", "v1-chat-premium"], paid: (j) => Boolean(j.choices?.[0]?.message) },
  "/images-and-video": { first: "v1-images-fast", has: ["v1-images-fast", "v1-images-edit", "v1-videos", "image-animate"], paid: (j) => Boolean(j.data?.[0]?.b64_json) },
  "/markets": { first: "perp-funding", has: ["onchain-sql", "onchain-sql-lean", "perp-funding", "stablecoin-depeg-watch", "stablecoin-peg", "crypto-market-pulse"], paid: null },
};
ok(FOCUS_PRODUCTS.map((p) => p.path).join() === Object.keys(EXPECT).join() && FOCUS_LINKS.map((l) => l.path).join() === Object.keys(EXPECT).join(), "the products, the pages' links to each other and this suite name the same three pages");

const rig = await bootPaidWires({ label: "focus-pages" });
const dir = mkdtempSync(join(tmpdir(), "focus-pages-"));
try {
  mkdirSync(join(dir, "node_modules"));
  for (const n of ["@x402", "viem"]) symlinkSync(join(ROOT, "node_modules", n), join(dir, "node_modules", n));
  symlinkSync(join(ROOT, "client"), join(dir, "node_modules", "agent402-client"));

  const get = async (p) => { const r = await fetch(rig.url + p); return { status: r.status, text: await r.text(), etag: r.headers.get("etag") }; };
  const catalog = JSON.parse((await get("/api/pricing")).text).endpoints;
  const bySlug = new Map(catalog.map((e) => [e.slug, e]));
  const full = JSON.parse((await get("/openapi-full.json")).text);
  const sitemap = (await get("/sitemap-pages.xml")).text;
  const llms = (await get("/llms.txt")).text;
  const llmsFull = (await get("/llms-full.txt")).text;
  const home = (await get("/")).text;

  for (const [path, want] of Object.entries(EXPECT)) {
    const { status, text: html } = await get(path);
    ok(status === 200, `${path}: 200`);
    const main = html.slice(html.indexOf("<main"), html.indexOf("</main"));
    const text = pageText(main);
    const copy = FOCUS_PRODUCTS.find((p) => p.path === path).copy(Object.fromEntries(catalog.map((e) => [`${e.method} ${e.path}`, e])), { mpp: true });
    ok(text.includes(copy.h1) && text.includes(copy.lede), `${path}: the sentence is on the page (${copy.lede})`);
    const description = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
    if (path === "/ai-chat") ok(/Metered requests are quoted from their own tokens/.test(description) && !/each request is quoted/i.test(html.slice(0, html.indexOf("</head>"))), `${path}: the description and card say which requests are quoted from their tokens (flat tiers are sold too)`);
    ok(description === copy.description && description.length >= 120 && description.length <= 155, `${path}: a whole meta description with the catalog's prices (${description.length}: ${description})`);

    // Every tool the page lists, with the price the catalog states.
    const rows = [...main.matchAll(/<a class="mk-card[^"]*" href="\/tools\/([a-z0-9-]+)">[\s\S]*?<span class="mk-price">([^<]+)<\/span>/g), ...main.matchAll(/<li><a href="\/tools\/([a-z0-9-]+)">[^<]*<\/a> <span class="mk-price">([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
    const listed = rows.map(([s]) => s);
    ok(want.has.every((s) => listed.includes(s)) && new Set(listed).size === listed.length, `${path}: its tools are listed once each (${listed.join(", ")})`);
    const wrong = rows.filter(([s, p]) => !bySlug.has(s) || p.replace(/^from /, "") !== displayPrice(bySlug.get(s).price));
    ok(wrong.length === 0, `${path}: every price is the catalog's (${wrong.map((r) => r.join(" ")).join(", ") || "all right"})`);
    ok(text.includes(pageText(`<p>${failedCallFootnote()}</p>`).trim()), `${path}: the failure rule is the shared one`);
    ok(main.includes(`href="${path}/openapi.json"`) && main.includes('href="/tools"') && FOCUS_LINKS.filter((l) => l.path !== path).every((l) => main.includes(`href="${l.path}"`)), `${path}: links its own document, the other two pages and every other tool`);
    if (listed.some((s) => bySlug.get(s)?.modelBacked)) ok(/model-backed/.test(text), `${path}: says a model answers`);

    // The calls, copied off the page.
    const blocks = [...main.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => m[1].replace(/<[^>]+>/g, "").replace(/&(quot|#39|lt|gt|amp);/g, (_, e) => ({ quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" })[e]));
    const curl = blocks.find((b) => b.startsWith("curl "));
    const tool = bySlug.get(want.first);
    ok(Boolean(curl) && curl.includes(tool.path), `${path}: the first call is ${tool.path}`);
    const quoted = await run("bash", ["-c", curl.replace("curl -i", "curl -s -i")]);
    const body = (() => { try { return JSON.parse(quoted.out.slice(quoted.out.indexOf("\r\n\r\n") + 4)); } catch { return null; } })();
    const amount = Number(body?.accepts?.find((a) => a.network === "eip155:8453" && a.scheme === "exact")?.amount) / 1e6;
    ok(/^HTTP\/1\.1 402/.test(quoted.out) && (tool.quoteRange ? amount >= usdOf(tool.price) && amount <= tool.quoteRange.maxUsd : amount === usdOf(tool.price)), `${path}: run as printed with no payment, it answers 402 with the price ($${amount}, listed ${tool.price})`);

    const sdk = blocks.find((b) => b.includes("agent402-client"));
    ok(Boolean(sdk) && sdk.includes(`a.call("${want.first}"`), `${path}: the paid call is the same tool`);
    if (want.paid) {
      const file = join(dir, `${path.slice(1)}.mjs`);
      writeFileSync(file, sdk.replace(/console\.log\((await a\.call\([\s\S]*\))\);\s*$/, "console.log(JSON.stringify($1));"));
      const before = rig.st.settled;
      const paid = await run(process.execPath, [file], { cwd: dir, env: { ...process.env, AGENT_KEY: generatePrivateKey() } });
      let answer = null;
      try { answer = JSON.parse(paid.out); } catch { /* read below */ }
      ok(paid.code === 0 && answer && want.paid(answer) && rig.st.settled === before + 1, `${path}: the paid call runs as printed and settles once (${paid.err.slice(0, 300) || "served"})`);
    }

    // The page's own document against the whole one.
    const doc = await get(`${path}/openapi.json`);
    const spec = doc.status === 200 ? JSON.parse(doc.text) : { paths: {}, info: {} };
    const ops = Object.entries(spec.paths).flatMap(([p, o]) => Object.keys(o).map((m) => `${m.toUpperCase()} ${p}`)).sort();
    const own = listed.map((s) => `${bySlug.get(s).method} ${bySlug.get(s).path}`).sort();
    ok(ops.length > 0 && ops.join() === own.join(), `${path}/openapi.json: the page's tools and no other (${ops.length})`);
    ok(Object.entries(spec.paths).every(([p, o]) => Object.entries(o).every(([m, op]) => JSON.stringify(op) === JSON.stringify(unmarked(full.paths[p]?.[m])))), `${path}/openapi.json: each operation is the one /openapi-full.json states`);
    ok(spec.info.description === copy.lede && spec.info["x-subset"]?.full === `${new URL(full.servers[0].url).origin}/openapi-full.json` && spec.info["x-subset"]?.operations === ops.length, `${path}/openapi.json: names the product and the whole document`);
    ok((await fetch(`${rig.url}${path}/openapi.json`, { headers: { "If-None-Match": doc.etag } })).status === 304, `${path}/openapi.json: an unchanged document answers 304`);

    ok(new RegExp(`<loc>[^<]*${path}</loc>`).test(sitemap), `${path}: in the sitemap`);
    ok(llms.includes(`](${path})`) && llmsFull.includes(`${path}/openapi.json`), `${path}: in /llms.txt, and in /llms-full.txt with its document`);
    ok(home.slice(0, home.indexOf("<main")).includes(`href="${path}"`), `${path}: linked from the header`);
    ok(new RegExp(`property="og:image" content="[^"]*/og/${path.slice(1)}\\.png`).test(html), `${path}: its own share card`);
  }
} finally {
  await rig.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
