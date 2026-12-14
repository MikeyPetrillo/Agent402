#!/usr/bin/env node
// No shipped text links a retired address (src/retired-tools.js): a retired
// tool's page or route, a retired skill pack's page or route, or a retired
// docs page, in the page modules, the docs wiki, the listing copy, the
// package READMEs and the plugins. Such a link sends a reader to a 410 (or a
// 301 hop) from our own page; the retired address answers for the outside
// world, never for our own links. The changelogs name retirements on purpose
// and are not read.
//
// Also: a retired docs page is not a wiki page again (it would be served and
// listed while its slug is in RETIRED_DOCS).
//
//   node scripts/test-retired-hrefs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { RETIRED_TOOLS, RETIRED_PACKS, RETIRED_DOCS } from "../src/retired-tools.js";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TREES = ["src", "wiki", "docs", "plugins", "mcp", "client", "tollbooth", "adapters", "openclaw", "README.md"];
// History, the registry itself and generated records name retired addresses on purpose.
const NOT_READ = [/^src\/changelog\.js$/, /^CHANGELOG\.md$/, /^src\/retired-tools\.js$/, /^src\/generated\//, /(^|\/)node_modules\//, /(^|\/)CHANGELOG\.md$/, /(^|\/)test[^/]*\.m?js$/, /(^|\/)package(-lock)?\.json$/];

/** The retired addresses, each with the reason it is named. */
export function retiredAddresses() {
  const out = [];
  for (const [slug, e] of Object.entries(RETIRED_TOOLS)) {
    out.push([`/tools/${slug}`, `retired tool ${slug}`], [`/api/${slug}`, `retired tool ${slug}`]);
    if (e.route) out.push([e.route, `retired tool ${slug}`]);
  }
  for (const slug of Object.keys(RETIRED_PACKS)) out.push([`/skills/${slug}`, `retired pack ${slug}`], [`/api/skill/${slug}`, `retired pack ${slug}`], [`/tools/skill-${slug}`, `retired pack ${slug}`]);
  for (const slug of Object.keys(RETIRED_DOCS)) out.push([`/docs/${slug}`, `retired doc ${slug}`], [`[[${slug}]]`, `retired doc ${slug}`], [`|${slug}]]`, `retired doc ${slug}`]);
  return out;
}

/** Each place `text` names a retired address whole: the next character does
 *  not continue a slug or a path (so /api/market/base is not /api/market). */
export function retiredLinksIn(text, addresses = retiredAddresses()) {
  const hits = [];
  for (const [addr, why] of addresses) {
    const wiki = addr.endsWith("]]");
    for (let i = text.indexOf(addr); i >= 0; i = text.indexOf(addr, i + 1)) {
      const next = text[i + addr.length] || "";
      const prev = text[i - 1] || "";
      if (!wiki && /[A-Za-z0-9_\-/]/.test(next)) continue;
      // A path inside a longer path (/v1/x/tools/slug) is not this address.
      if (!wiki && /[A-Za-z0-9_\-]/.test(prev)) continue;
      hits.push({ at: i, addr, why });
    }
  }
  return hits;
}

const files = execFileSync("git", ["ls-files", "--", ...TREES], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter((f) => f && /\.(m?js|md|html|json|txt|ya?ml)$/.test(f) && !NOT_READ.some((re) => re.test(f)));
ok(files.length > 300, `the shipped trees are read (${files.length} files)`);

const found = [];
for (const f of files) {
  const text = readFileSync(`${ROOT}${f}`, "utf8");
  for (const h of retiredLinksIn(text)) found.push(`${f}:${text.slice(0, h.at).split("\n").length} ${h.addr} (${h.why})`);
}
ok(found.length === 0, `no shipped text links a retired address (${found.slice(0, 10).join("; ") || "none"})`);

for (const slug of Object.keys(RETIRED_DOCS)) ok(!existsSync(`${ROOT}wiki/${slug}.md`), `retired doc ${slug} is not a wiki page again`);

// The matcher: a retired address is found whole, and its neighbors are not.
const [toolSlug] = Object.keys(RETIRED_TOOLS);
const [packSlug] = Object.keys(RETIRED_PACKS);
const [docSlug] = Object.keys(RETIRED_DOCS);
ok(retiredLinksIn(`<a href="/tools/${toolSlug}">x</a>`).length === 1 && retiredLinksIn(`see /api/${toolSlug}?q=1`).length === 1 && retiredLinksIn(`[x](/tools/${toolSlug}#y)`).length === 1, "a retired tool's page or route is found, with a query or a fragment after it");
ok(retiredLinksIn(`href="/skills/${packSlug}"`).length === 1 && retiredLinksIn(`[[${docSlug}]]`).length === 1 && retiredLinksIn(`[[the page|${docSlug}]]`).length === 1 && retiredLinksIn(`(/docs/${docSlug})`).length === 1, "a retired pack and a retired doc, by path or wiki link, are found");
ok(retiredLinksIn(`/tools/${toolSlug}-pro /tools/${toolSlug}x /api/${toolSlug}/sub /v2/api/${toolSlug}`).length === 0, "control: a longer slug, a sub-path and a path inside another are not the retired address");
ok(retiredLinksIn(`<a href="/tools/hash">hash</a> /docs/Paying-with-x402 [[Paying-with-x402]]`).length === 0, "control: live addresses are not flagged");

console.log(`${fail ? "FAIL" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
