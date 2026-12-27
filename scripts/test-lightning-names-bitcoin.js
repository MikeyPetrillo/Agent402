#!/usr/bin/env node
// Lightning is bitcoin, and every text that names Lightning says so:
//
//   node scripts/test-lightning-names-bitcoin.js     (offline, test wallet, port 0)
//
// A reader who does not know that Lightning pays in bitcoin learns it at the
// first mention. On a booted server with every Lightning wire on, each page in
// the sitemap and each agent surface (llms.txt, llms-full.txt, openapi.json,
// /.well-known/x402, /api/pricing, /api/rails, the conformance document, the
// connector's server.describe and payment.info), and each markdown file in the
// README, wiki/, docs/ and the package READMEs, that names Lightning also
// names bitcoin, within NEAR characters of its first Lightning mention. A JSON
// document is data, not read top to bottom: it only has to name bitcoin.
// The changelog pages (/changelog, /changelog/archive) are the dated record of
// what shipped, worded as it shipped, and are not read here. LEGAL_DATED lists
// the legal pages whose Lightning sentence waits for its next "last updated"
// date (scripts/test-legal-dates.js: main already holds today's row, and a
// text changes only under a later date); the list may only shrink, and an
// entry that already passes fails here so it is taken off.
// In the markdown, a heading or a wiki link that names sats names bitcoin in
// the same heading or link (satsLines).
// Controls: the same rule fails a made-up text that names Lightning alone or
// names bitcoin only far below it, and passes one that names both together.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootPaidServer } from "./lib/paid-boot.js";
import { stripScripts, stripTags, decodeEntities } from "./lib/html-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

/** How far (in characters, either side) the first Lightning mention may sit from a bitcoin mention. */
const NEAR = 160;
const LN = /\bLightning\b/;
const BTC = /bitcoin/i;

/** Null when the text passes; otherwise why it fails. `near: false` asks only that bitcoin is named. */
export function bitcoinVerdict(text, { near = true } = {}) {
  const t = String(text).replace(/\s+/g, " ");
  const m = LN.exec(t);
  if (!m) return null;
  if (!BTC.test(t)) return "names Lightning and never names bitcoin";
  if (!near) return null;
  const around = t.slice(Math.max(0, m.index - NEAR), m.index + m[0].length + NEAR);
  if (!BTC.test(around)) return `first Lightning mention is not near bitcoin: "...${t.slice(Math.max(0, m.index - 60), m.index + 60)}..."`;
  return null;
}

// ---- controls on the rule itself.
ok(bitcoinVerdict("Pay over Lightning.") !== null, "control: Lightning alone fails");
ok(bitcoinVerdict(`Pay over Lightning. ${"x ".repeat(400)} It is bitcoin.`) !== null, "control: bitcoin only far below the first Lightning mention fails");
ok(bitcoinVerdict("Pay in bitcoin over Lightning. Later, Lightning again.") === null, "control: bitcoin beside the first mention passes");
ok(bitcoinVerdict("Paid in USDC.") === null, "control: a text that names no Lightning passes");
ok(bitcoinVerdict(`{"chain":"Lightning",${" ".repeat(400)}"asset":"bitcoin"}`, { near: false }) === null && bitcoinVerdict(`{"chain":"Lightning"}`, { near: false }) !== null, "control: a JSON document passes when it names bitcoin anywhere, and fails when it never does");

/** Lines of a markdown text where a heading or a wiki link names sats and not
 *  bitcoin: a reader who jumps to a heading or follows a link reads that line
 *  alone, so it names the coin itself. */
export function satsLines(text) {
  const out = [];
  let fenced = false;
  for (const line of String(text).split("\n")) {
    // A fenced code block is a sample, not a heading.
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const parts = [];
    if (/^#{1,6}\s/.test(line)) parts.push(line);
    for (const m of line.matchAll(/\[\[([^\]]*)\]\]/g)) parts.push(m[1]);
    for (const part of parts) if (/\bsats?\b/i.test(part) && !BTC.test(part)) out.push(part.trim().slice(0, 120));
  }
  return out;
}
ok(satsLines("## Paying in sats (`lnbtc`)\nsee [[Lightning (sats)\\|Lightning]]").length === 2, "control: a heading and a wiki link that name sats alone fail");
ok(satsLines("```\n# {\"sats\":1}\n```").length === 0, "control: a line in a fenced code block is not a heading");
ok(satsLines("## Paying in bitcoin (`lnbtc`)\nsee [[Lightning (bitcoin)|Lightning]], paid in sats").length === 0, "control: bitcoin in the heading and the link, sats in body text, passes");

// /refunds prints src/refund-terms.js, which the /terms pin hashes with it.
// Empty since /terms, /privacy and /refunds name bitcoin (dated 2026-12-10).
const LEGAL_DATED = new Set([]);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pageText = (html) => decodeEntities(stripTags(stripScripts(html)));

// ---- markdown on disk.
const mdFiles = ["README.md", "mcp/README.md", "client/README.md", "tollbooth/README.md", "tollbooth/REFERENCE.md", "openclaw/README.md"].filter((f) => existsSync(join(ROOT, f)));
for (const dir of ["wiki", "docs"]) for (const f of readdirSync(join(ROOT, dir))) if (/\.md$/.test(f)) mdFiles.push(`${dir}/${f}`);
let mdNaming = 0;
for (const f of mdFiles) {
  const text = readFileSync(join(ROOT, f), "utf8");
  const sats = satsLines(text);
  ok(sats.length === 0, `${f}: ${sats.length ? `a heading or wiki link names sats without bitcoin: ${sats.join(" | ")}` : "every heading and wiki link that names sats names bitcoin"}`);
  if (!LN.test(text)) continue;
  mdNaming++;
  const v = bitcoinVerdict(text);
  ok(v === null, `${f}: ${v || "names bitcoin with Lightning"}`);
}
ok(mdNaming > 0, `control: markdown files that name Lightning were read (${mdNaming})`);

// ---- a booted server with every wire on.
const SEED = randomBytes(6).toString("hex");
const ON = { MPP_SECRET_KEY: randomBytes(16).toString("hex"), MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000" };
const srv = await bootPaidServer({ label: "ln-bitcoin", env: ON });
try {
  const sitemap = await (await fetch(`${srv.url}/sitemap.xml`)).text();
  const paths = [...new Set([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname))]
    .filter((p) => !p.startsWith("/tools/") && !p.startsWith("/api/") && !/^\/changelog(\/|$)/.test(p));
  ok(paths.includes("/how-to-pay") && paths.includes("/docs/Lightning"), `control: the sitemap lists /how-to-pay and /docs/Lightning (${paths.length} pages)`);
  let naming = 0;
  const check = (label, text, opts) => {
    if (!LN.test(text)) return;
    naming++;
    const v = bitcoinVerdict(text, opts);
    ok(v === null, `${label}: ${v || "names bitcoin with Lightning"}`);
  };
  for (const p of paths) {
    const r = await fetch(`${srv.url}${p}`);
    if (r.status !== 200 || !/html/.test(r.headers.get("content-type") || "")) { await r.arrayBuffer(); continue; }
    const text = pageText(await r.text());
    if (LEGAL_DATED.has(p)) { ok(LN.test(text) && bitcoinVerdict(text) !== null, `${p}: still waits for its dated change (take it off LEGAL_DATED once it passes)`); continue; }
    check(p, text);
  }
  for (const p of ["/llms.txt", "/llms-full.txt", "/openapi.json", "/.well-known/x402", "/api/pricing", "/api/rails", "/.well-known/agent402-conformance.json"]) {
    const r = await fetch(`${srv.url}${p}`);
    ok(r.status === 200, `control: ${p} answers 200`);
    check(p, await r.text(), { near: !/json/.test(r.headers.get("content-type") || "") });
  }
  for (const name of ["server.describe", "payment.info"]) {
    const r = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });
    const t = await r.text();
    ok(r.status === 200 && t.length > 200, `control: the connector answers ${name}`);
    check(`mcp ${name}`, t.replace(/\\n/g, " "));
  }
  ok(naming >= 5, `control: the on boot names Lightning on served surfaces (${naming})`);
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
