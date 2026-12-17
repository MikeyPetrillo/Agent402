#!/usr/bin/env node
// The weekly buyer-journey check: a first-time outside buyer's path through
// production, read from public surfaces only. Everything it checks is read at
// run time from the pages and APIs the server publishes (the snippets, the
// install lines, the example tool, the prices, the search examples), never
// from this repository's own catalog. No model is in the path.
//
//   1. pages     /, /start, /pricing, /llms.txt and the tool pages the docs
//                name, in headless Chromium at 375 and 1440 px: no console
//                error, no answer of 400 or more for the page or anything it
//                loads, no sideways scroll at 375, every price a tool page
//                shows equals /api/pricing, and its same-origin links answer
//                (at most LINKS_PER_PAGE a page, LINKS_MAX a run).
//   2. snippets  the "Ask" half of /docs/scripts' wallet curl snippet, run as
//                printed: its PAYMENT-REQUIRED offer names the listed price on
//                Base; and the proof-of-work snippet /quickstart prints, run
//                as printed: a 200 with a JSON answer.
//   3. payments  the docs' example tool bought once with each stock client the
//                docs name (@x402/fetch over x402 on Base, and mppx over MPP
//                with the methods the docs' snippet holds), installed fresh by
//                `install` from the install lines the docs print: a 200, a
//                signed receipt that the public verify route accepts for this
//                request and answer, and the list price charged. Every
//                signature is capped at the list price, and the run at
//                BUYER_JOURNEY_MAX_USD (default BUYER_JOURNEY_RUN_MAX_USD): a
//                plan over it is refused whole before anything is signed.
//   4. search    QUERY_COUNT plain tasks from the docs' own examples (the
//                /api/find links they print, then /recipes' tasks): /api/find
//                answers each with a tool whose page renders.
//
//   node scripts/buyer-journey.js install <dir>   (no key in scope) the stock
//        clients, from the install lines the live docs print, into <dir>
//   BURNER_KEY=0x... POW_SECRET=... BUYER_JOURNEY_CLIENTS_DIR=<dir> node scripts/buyer-journey.js
//
// Env: TARGET_URL (default the hosted service), BURNER_KEY (unset: payments
// skipped), POW_SECRET (the heartbeat mark: our own buys book as ours),
// BUYER_JOURNEY_MAX_USD, BUYER_JOURNEY_CLIENTS_DIR, BUYER_JOURNEY_MPP_METHODS
// (overrides the docs' method list; a local run without Tempo uses "evm"),
// BUYER_JOURNEY_RESULT_FILE (the result kept for the next run).
// Prints one JSON report. Writes failed=<steps> and payment=<word> to
// GITHUB_OUTPUT. Exit: 0 every step passed (payments may be skipped), 1 a
// step failed, 2 misconfiguration.
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripTags, decodeEntities } from "./lib/html-text.js";
import { BUYER_JOURNEY_RUN_MAX_USD } from "./lib/keepalive-plan.js";
import { STEPS, savedResult } from "./lib/buyer-journey-result.js";
import { maxOf } from "./lib/spread-safe.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const HOSTED = "https://agent402.tools";
export const RUN_MAX_USD_DEFAULT = BUYER_JOURNEY_RUN_MAX_USD;
export const WIDTHS = Object.freeze([375, 1440]);
export const LINKS_PER_PAGE = 12;
export const LINKS_MAX = 60;
export const QUERY_COUNT = 5;
export const LEGS = Object.freeze(["x402", "mpp"]);
/** The packages the paying driver imports, by leg (each must be on an install line the docs print). */
export const LEG_PACKAGES = Object.freeze({ x402: ["@x402/fetch", "@x402/core", "@x402/evm", "viem"], mpp: ["mppx", "viem"] });
const USDC_DECIMALS = 6;
const BASE = "eip155:8453";

// ---- reading the published pages (pure) ------------------------------------

/** The text inside a <pre>: tags dropped with nothing in their place, entities decoded. */
export const preText = (inner) => decodeEntities(stripTags(inner, ""));

/** /docs/scripts: every snippet by its data-snippet id. */
export function snippetsOf(html) {
  return Object.fromEntries([...String(html || "").matchAll(/data-snippet="([a-z0-9-]+)"[^>]*>[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => [m[1], preText(m[2])]));
}

/** Every code block on a page, in page order. */
export const codeBlocksOf = (html) => [...String(html || "").matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => preText(m[1]));

/** The packages an install line names: [{ name, spec }], spec as printed (name@version or name). */
export function installLinesOf(text) {
  const out = [];
  for (const raw of String(text || "").split("\n")) {
    const m = /(?:^|[\s(])npm (?:install|i)\s+([^#\n)]*)/.exec(raw);
    if (!m) continue;
    const specs = m[1].split(/\s+/).filter((w) => w && !w.startsWith("-"));
    const pkgs = specs.map((spec) => ({ spec, name: spec.startsWith("@") ? `@${spec.slice(1).split("@")[0]}` : spec.split("@")[0] }))
      .filter((p) => /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(p.name));
    if (pkgs.length) out.push(pkgs);
  }
  return out;
}

/** The package names a snippet imports (bare specifiers only). */
export function importedPackagesOf(code) {
  const names = new Set();
  for (const m of String(code || "").matchAll(/\bfrom\s+["']([^"'./][^"']*)["']|\bimport\(\s*["']([^"'./][^"']*)["']\s*\)/g)) {
    const spec = m[1] || m[2];
    if (spec.startsWith("node:")) continue;
    const parts = spec.split("/");
    names.add(spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
  }
  return [...names];
}

/** The "Ask" half of the wallet curl snippet (its first block, up to the first
 *  blank line), with one line added that prints the offer it read. */
export function askCommandOf(walletCurl) {
  const first = String(walletCurl || "").split(/\n\s*\n/)[0];
  if (!/\bcurl\b/.test(first) || !/OFFER=/.test(first)) return null;
  return `${first}\nprintf '%s' "$OFFER"\n`;
}

/** The request a curl snippet makes: { url, method, body } (POST when it sends -d). */
export function curlRequestOf(snippet) {
  const s = String(snippet || "");
  const url = /\bcurl\b[^\n]*?\s(https?:\/\/[^\s"'\\]+)/.exec(s)?.[1] || null;
  const body = /\s-d\s+'([^']*)'/.exec(s)?.[1] ?? null;
  return url ? { url, method: body !== null ? "POST" : "GET", body } : null;
}

/** The proof-of-work snippet: the code block that fetches a challenge and runs a tool, and the tool it runs. */
export function powSnippetOf(blocks) {
  const code = (blocks || []).find((b) => /\/api\/pow\/challenge\?slug=/.test(b) && /\bnode -e\b/.test(b)) || null;
  return code ? { code, slug: /\/api\/pow\/challenge\?slug=([a-z0-9-]+)/.exec(code)[1] } : null;
}

/** The docs' MPP snippet: the code block that imports mppx's client, and the methods it holds, in order. */
export function mppSnippetOf(blocks) {
  const code = (blocks || []).find((b) => /from ["']mppx\/client["']/.test(b)) || null;
  if (!code) return null;
  const methods = [...code.matchAll(/\b(tempo|evm)\.charge\(/g)].map((m) => m[1]);
  return { code, methods: [...new Set(methods)] };
}

/** /recipes: each task with the tool page it links, in page order. The link
 *  may sit inside wrapper tags of the page's list style (a span), up to three. */
export function recipesOf(html) {
  return [...String(html || "").matchAll(/<h2\b[^>]*>([^<]+)<\/h2>\s*<p\b[^>]*>\s*(?:<(?!a\b)[a-z]+\b[^>]*>\s*){0,3}<a href="\/tools\/([a-z0-9-]+)"/g)].map((m) => ({ task: decodeEntities(m[1]).trim(), slug: m[2] }));
}

/** The /api/find examples a page prints (placeholders left out). */
export function findExamplesOf(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/\/api\/find\?q=([^"'<>\s)&`]+)/g)) {
    let q;
    try { q = decodeURIComponent(decodeEntities(m[1]).replace(/\+/g, " ")).trim(); } catch { continue; }
    if (q && !/[<>{}]/.test(q)) out.push(q);
  }
  return out;
}

/** The buyer queries: up to two /api/find examples the docs print, then
 *  /recipes' tasks, QUERY_COUNT in all, each once. */
export function buyerQueries(pageTexts, recipes, count = QUERY_COUNT) {
  // A task whose words another task already holds (whois after whois lookup) is the same task.
  const taken = [];
  const words = (q) => q.toLowerCase().split(/\s+/).filter(Boolean);
  const take = (q, expect = null) => {
    const w = words(q);
    if (taken.some((t) => w.every((x) => t.includes(x)) || t.every((x) => w.includes(x)))) return null;
    taken.push(w);
    return { q, expect };
  };
  const examples = pageTexts.flatMap(findExamplesOf).map((q) => take(q)).filter(Boolean).slice(0, 2);
  const tasks = recipes.map((r) => take(r.task, r.slug)).filter(Boolean);
  return [...examples, ...tasks].slice(0, count);
}

/** The prices a page's text shows as the price of a call. */
export function pricesShown(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/(?:\bPay\s+)?\$(\d+(?:\.\d+)?)(?=\s*(?:per call|a call|in USDC|USDC\b))|\bPay\s+\$(\d+(?:\.\d+)?)/g)) out.push(Number(m[1] ?? m[2]));
  return out;
}

const fixedUsd = (price) => (/^\$\d+(?:\.\d+)?$/.test(String(price || "").trim()) ? Number(String(price).trim().slice(1)) : null);
/** A catalog entry by method and path, or by slug. */
export function pricingEntry(pricing, { slug = null, method = null, path = null } = {}) {
  const rows = Array.isArray(pricing?.endpoints) ? pricing.endpoints : [];
  return rows.find((e) => (slug ? e.slug === slug : e.path === path && String(e.method).toUpperCase() === String(method).toUpperCase())) || null;
}
export const atomicOf = (usd, decimals = USDC_DECIMALS) => BigInt(Math.round(usd * 10 ** decimals));

/** What is wrong with one page as a buyer saw it: a list of short reasons. */
export function judgePage(obs, { width, priceUsd = null } = {}) {
  const bad = [];
  if (!obs || obs.error) return [`did not load (${String(obs?.error || "no reading").slice(0, 120)})`];
  if (obs.status !== 200) bad.push(`answered HTTP ${obs.status}`);
  for (const e of (obs.consoleErrors || []).slice(0, 3)) bad.push(`console error: ${String(e).slice(0, 160)}`);
  for (const r of (obs.badResponses || []).slice(0, 5)) bad.push(`loaded ${r.url} with HTTP ${r.status}`);
  for (const r of (obs.failedRequests || []).slice(0, 3)) bad.push(`could not load ${r.url} (${r.why})`);
  if (width <= 400 && Number(obs.overflow) > 0) bad.push(`${obs.overflow} px wider than ${width} px`);
  if (priceUsd !== null && width > 400) {
    const shown = pricesShown(obs.text);
    if (!shown.length) bad.push("shows no price");
    for (const p of new Set(shown)) if (Math.abs(p - priceUsd) > 1e-9) bad.push(`shows $${p} where /api/pricing lists $${priceUsd}`);
  }
  return bad;
}

/** The offer an Ask printed, read against the listed price: a list of reasons. */
export function judgeOffer(printed, { priceUsd, path }) {
  let offer;
  try { offer = JSON.parse(Buffer.from(String(printed || "").trim(), "base64").toString("utf8")); } catch { return ["printed no PAYMENT-REQUIRED offer"]; }
  const bad = [];
  if (!offer || offer.x402Version !== 2) bad.push(`offer is not x402 version 2 (${offer?.x402Version})`);
  const accepts = Array.isArray(offer?.accepts) ? offer.accepts : [];
  if (!accepts.length) bad.push("offer lists no accepts");
  const base = accepts.find((a) => a?.scheme === "exact" && a?.network === BASE);
  if (!base) bad.push("offer has no exact accept on Base");
  else if (String(base.amount) !== String(atomicOf(priceUsd))) bad.push(`Base accept asks ${base.amount} base units where the list price is ${atomicOf(priceUsd)}`);
  let resPath = null;
  try { resPath = new URL(offer?.resource?.url).pathname; } catch { /* below */ }
  if (resPath !== path) bad.push(`offer names resource ${resPath} for ${path}`);
  return bad;
}

/** The proof-of-work snippet's printed output: "<status> <body>". */
export function judgePowOutput(out) {
  const m = /^(\d{3}) ([\s\S]*)$/.exec(String(out || "").trim());
  if (!m) return [`printed no status (${String(out || "").slice(0, 80)})`];
  if (m[1] !== "200") return [`answered ${m[1]}: ${m[2].slice(0, 120)}`];
  try { const j = JSON.parse(m[2]); if (!j || typeof j !== "object" || !Object.keys(j).length) return ["answered an empty body"]; } catch { return ["answered a body that is not JSON"]; }
  return [];
}

/** The spend plan: one buy per leg at the list price, refused whole over the run cap. */
export function planPayments({ priceUsd, legs = LEGS, runMaxUsd }) {
  if (!(Number.isFinite(priceUsd) && priceUsd > 0)) return { ok: false, reason: "the example tool has no fixed list price" };
  if (!(Number.isFinite(runMaxUsd) && runMaxUsd > 0)) return { ok: false, reason: "no positive run cap" };
  const total = legs.length * priceUsd;
  if (total > runMaxUsd + 1e-9) return { ok: false, reason: "the plan is over the run cap; nothing signed" };
  return { ok: true, legs: [...legs], capUsd: priceUsd };
}

/** One paid call's reading against the list price and the verify route's verdict: a list of reasons. */
export function judgePayment(leg, out, { priceUsd, verdict }) {
  if (!out || out.error) return [`client error: ${String(out?.error || "no output").slice(0, 160)}`];
  const bad = [];
  if (out.status !== 200) bad.push(`answered HTTP ${out.status}`);
  if (!out.receipt) bad.push("no signed receipt (Agent402-Receipt)");
  else if (!verdict || verdict.valid !== true) bad.push(`receipt not accepted by the verify route (${verdict?.reason || "no verdict"})`);
  else {
    const rec = verdict.record || {};
    if (Math.abs(Number(rec.priceUsd) - priceUsd) > 1e-9) bad.push(`receipt price ${rec.priceUsd} is not the list price ${priceUsd}`);
    if (leg === "x402" && rec.rail !== "x402") bad.push(`receipt rail ${rec.rail} for an x402 payment`);
    if (leg === "mpp" && !/^mpp-/.test(String(rec.rail))) bad.push(`receipt rail ${rec.rail} for an MPP payment`);
    if (verdict.checks?.request !== true || verdict.checks?.response !== true) bad.push("receipt not bound to this request and answer");
  }
  const want = String(atomicOf(priceUsd));
  if (leg === "x402") {
    if (out.signedAtomic !== want) bad.push(`signed ${out.signedAtomic} base units where the list price is ${want}`);
    let settled = null;
    try { settled = JSON.parse(Buffer.from(String(out.paymentResponse || ""), "base64").toString("utf8")); } catch { /* below */ }
    if (!settled || settled.success !== true) bad.push("no settled PAYMENT-RESPONSE");
  } else {
    if (!out.paymentReceipt) bad.push("no Payment-Receipt");
    if (out.chargedAtomic !== null && out.chargedAtomic !== undefined && out.chargedAtomic !== want) bad.push(`charged ${out.chargedAtomic} base units where the list price is ${want}`);
  }
  return bad;
}

// ---- the run ---------------------------------------------------------------

const errText = (e) => String(e?.cause?.code || e?.message || e).slice(0, 160);

/** Runs a shell snippet in a scratch folder with nothing of ours in its env. */
export function runShell(script, { timeoutMs = 90_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bj-snippet-"));
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", script], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { if (out.length < 200_000) out += d; });
    child.stderr.on("data", (d) => { if (err.length < 20_000) err += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status) => { clearTimeout(timer); rmSync(dir, { recursive: true, force: true }); resolve({ status, out, err }); });
  });
}

/** A browser observer backed by headless Chromium (playwright). */
export async function chromiumObserver() {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  async function observe(url, width) {
    const mobile = width <= 400;
    const ctx = await browser.newContext({ viewport: { width, height: mobile ? 812 : 900 }, ...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    // A buyer whose browser sends Global Privacy Control: no counter loads.
    await ctx.addInitScript(() => { try { Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true, configurable: true }); } catch { /* read-only */ } });
    const page = await ctx.newPage();
    const consoleErrors = [], badResponses = [], failedRequests = [];
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => consoleErrors.push(String(e?.message || e)));
    page.on("response", (r) => { if (r.status() >= 400) badResponses.push({ url: r.url(), status: r.status() }); });
    page.on("requestfailed", (r) => { const why = r.failure()?.errorText || "failed"; if (!/ERR_ABORTED/.test(why)) failedRequests.push({ url: r.url(), why }); });
    try {
      const resp = await page.goto(url, { waitUntil: "load", timeout: 45_000 });
      await page.waitForTimeout(1_000);
      // Against the width asked for: a mobile viewport widens itself to fit what
      // overflows. A plain-text document (llms.txt) is shown at the browser's own
      // default width on a phone, so only an HTML page is measured.
      const seen = await page.evaluate((w) => ({
        overflow: document.contentType === "text/html" ? Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0) - w : 0,
        text: (document.body?.innerText || "").slice(0, 200_000),
        h1: (document.querySelector("h1")?.textContent || "").trim().slice(0, 200),
        links: [...document.querySelectorAll("a[href]")].map((a) => a.href),
      }), width);
      return { status: resp?.status() ?? 0, consoleErrors, badResponses, failedRequests, ...seen };
    } catch (e) {
      return { error: errText(e) };
    } finally {
      await ctx.close();
    }
  }
  return { observe, close: () => browser.close() };
}

/** One leg paid by the stock client installed in `clientsDir` (scripts/lib/buyer-journey-pay.js). */
export function payLegWith(clientsDir, { timeoutMs = 120_000 } = {}) {
  return (leg, { url, method, body, capUsd, mppMethods, key, powSecret }) => new Promise((resolve) => {
    const driver = join(clientsDir, "bj-pay.mjs");
    copyFileSync(join(HERE, "lib", "buyer-journey-pay.js"), driver);
    const env = {
      PATH: process.env.PATH, HOME: clientsDir,
      BJ_LEG: leg, BJ_URL: url, BJ_METHOD: method, BJ_BODY: body ?? "", BJ_CAP_USD: String(capUsd), BJ_MPP_METHODS: (mppMethods || []).join(","),
      BJ_GUARD: pathToFileURL(join(HERE, "lib", "buyer-guard.js")).href,
      BJ_TLS_BOOT: pathToFileURL(join(HERE, "..", "src", "tls-distrust-boot.js")).href,
      AGENT_KEY: key, POW_SECRET: powSecret || "",
    };
    const child = spawn(process.execPath, [driver], { cwd: clientsDir, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { if (err.length < 4_000) err += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", () => {
      clearTimeout(timer);
      const line = out.trim().split("\n").pop() || "";
      try { resolve(JSON.parse(line)); } catch { resolve({ error: `the client printed no result (${err.trim().split("\n").pop()?.slice(0, 160) || "no output"})` }); }
    });
  });
}

/**
 * The whole journey. Every dependency that reaches outside the process is
 * injectable, so scripts/test-buyer-journey.js runs it against a local paid
 * server with a stub browser.
 */
export async function runJourney({
  target, key = "", powSecret = "", runMaxUsd = RUN_MAX_USD_DEFAULT, mppMethods = null,
  fetchImpl = fetch, observer, shell = runShell, payLeg = null, log = () => {},
} = {}) {
  const origin = new URL(target).origin;
  const steps = Object.fromEntries(STEPS.map((s) => [s, { failures: [] }]));
  const fail = (step, why) => { steps[step].failures.push(why); log(`FAIL ${step}: ${why}`); };
  const get = async (path, { json = false } = {}) => {
    const r = await fetchImpl(new URL(path, origin).href, { signal: AbortSignal.timeout(30_000) });
    const body = json ? await r.json().catch(() => null) : await r.text();
    return { status: r.status, body };
  };
  // A page printed for the hosted service names its address; a local target is called in its place.
  const local = (text) => (origin === HOSTED ? text : String(text).split(HOSTED).join(origin));

  // What the docs publish.
  const read = {};
  for (const p of ["/docs/scripts", "/quickstart", "/how-to-pay", "/recipes", "/", "/start", "/docs", "/llms.txt"]) {
    try { const r = await get(p); read[p] = r.status === 200 ? r.body : ""; if (r.status !== 200) fail("pages", `${p} answered HTTP ${r.status}`); } catch (e) { read[p] = ""; fail("pages", `${p} unreadable (${errText(e)})`); }
  }
  let pricing = null;
  try { const r = await get("/api/pricing", { json: true }); pricing = r.status === 200 ? r.body : null; } catch { pricing = null; }
  if (!Array.isArray(pricing?.endpoints)) { fail("pages", "/api/pricing lists no endpoints"); pricing = { endpoints: [] }; }

  const scripts = snippetsOf(read["/docs/scripts"]);
  const quickBlocks = codeBlocksOf(read["/quickstart"]);
  const request = curlRequestOf(local(scripts["wallet-curl"] || ""));
  const reqPath = request ? new URL(request.url).pathname : null;
  const example = request ? pricingEntry(pricing, { method: request.method, path: reqPath }) : null;
  const exampleUsd = fixedUsd(example?.price);
  const pow = powSnippetOf(quickBlocks);
  const recipes = recipesOf(read["/recipes"]);
  const report = { target: origin, example: example?.slug || null, legs: {}, queries: [] };

  // 1. pages
  const toolSlugs = [...new Set([example?.slug, pow?.slug, ...recipes.slice(0, 2).map((r) => r.slug)].filter(Boolean))];
  const pages = ["/", "/start", "/pricing", "/llms.txt", ...toolSlugs.map((s) => `/tools/${s}`)];
  const linkSet = new Set();
  const linkFrom = new Map();
  for (const p of pages) {
    const slug = p.startsWith("/tools/") ? p.slice(7) : null;
    const priceUsd = slug ? fixedUsd(pricingEntry(pricing, { slug })?.price) : null;
    if (slug && !pricingEntry(pricing, { slug })) fail("pages", `${p}: the docs name a tool /api/pricing does not list`);
    for (const width of WIDTHS) {
      const obs = await observer.observe(`${origin}${p}`, width);
      for (const why of judgePage(obs, { width, priceUsd })) fail("pages", `${p} at ${width} px: ${why}`);
      if (width === maxOf(WIDTHS) && Array.isArray(obs?.links)) {
        let n = 0;
        for (const href of obs.links) {
          let u; try { u = new URL(href); } catch { continue; }
          if (u.origin !== origin) continue;
          u.hash = "";
          const k = u.href;
          if (k === `${origin}${p}` || linkSet.has(k)) continue;
          if (n >= LINKS_PER_PAGE || linkSet.size >= LINKS_MAX) break;
          linkSet.add(k); linkFrom.set(k, p); n++;
        }
      }
    }
  }
  for (const href of linkSet) {
    let status = 0;
    try { const r = await fetchImpl(href, { redirect: "follow", signal: AbortSignal.timeout(20_000) }); status = r.status; await r.body?.cancel?.(); } catch (e) { status = errText(e); }
    if (!(typeof status === "number" && (status < 400 || status === 402))) fail("pages", `${linkFrom.get(href)} links ${new URL(href).pathname}${new URL(href).search}, which answered ${status}`);
  }
  report.linksChecked = linkSet.size;

  // 2. snippets
  if (!request || !example) fail("snippets", "/docs/scripts prints no wallet curl snippet for a listed tool");
  else if (exampleUsd === null) fail("snippets", `the docs' example tool ${example.slug} has no fixed list price`);
  else {
    const ask = askCommandOf(local(scripts["wallet-curl"]));
    if (!ask) fail("snippets", "the wallet curl snippet has no Ask step");
    else {
      const r = await shell(ask);
      for (const why of judgeOffer(r.out, { priceUsd: exampleUsd, path: reqPath })) fail("snippets", `wallet curl Ask: ${why}`);
    }
  }
  if (!pow) fail("snippets", "/quickstart prints no proof-of-work snippet");
  else {
    const r = await shell(local(pow.code));
    for (const why of judgePowOutput(r.out || r.err)) fail("snippets", `proof-of-work snippet: ${why}`);
  }

  // 3. payments
  let payment = "skipped";
  const mpp = mppSnippetOf(codeBlocksOf(read["/how-to-pay"]));
  if (!key) report.paymentNote = "no key: nothing bought";
  else if (!payLeg) fail("payments", "the stock clients the docs name did not install");
  else {
    const plan = planPayments({ priceUsd: exampleUsd, runMaxUsd });
    if (!plan.ok) fail("payments", plan.reason);
    else if (!mpp?.methods.length && !mppMethods) fail("payments", "/how-to-pay prints no mppx snippet with a method");
    for (const leg of plan.ok && (mpp?.methods.length || mppMethods) ? plan.legs : []) {
      const out = await payLeg(leg, { url: request.url, method: request.method, body: request.body, capUsd: plan.capUsd, mppMethods: mppMethods || mpp.methods, key, powSecret });
      let verdict = null;
      if (out?.receipt) {
        try {
          const v = await fetchImpl(`${origin}/api/receipts/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ receipt: out.receipt, body: out.text, request: { method: request.method, path: reqPath, body: request.body ? JSON.parse(request.body) : undefined } }), signal: AbortSignal.timeout(20_000) });
          verdict = await v.json().catch(() => null);
        } catch (e) { verdict = { valid: false, reason: errText(e) }; }
      }
      const bad = judgePayment(leg, out, { priceUsd: exampleUsd, verdict });
      report.legs[leg] = { ok: !bad.length, status: out?.status ?? null, method: out?.method ?? null };
      for (const why of bad) fail("payments", `${leg}: ${why}`);
    }
  }
  if (key) payment = steps.payments.failures.length ? "failed" : "ok";

  // 4. search
  const queries = buyerQueries(["/", "/start", "/quickstart", "/docs", "/llms.txt"].map((p) => read[p] || ""), recipes);
  if (queries.length < QUERY_COUNT) fail("search", `the docs print ${queries.length} example tasks, fewer than ${QUERY_COUNT}`);
  for (const { q, expect } of queries) {
    let results = [];
    try { const r = await get(`/api/find?q=${encodeURIComponent(q)}`, { json: true }); results = r.status === 200 && Array.isArray(r.body?.results) ? r.body.results : []; } catch { results = []; }
    const slugs = results.map((x) => x?.slug).filter((s) => typeof s === "string" && /^[a-z0-9-]+$/.test(s));
    let renders = null;
    for (const s of slugs.slice(0, 3)) {
      const obs = await observer.observe(`${origin}/tools/${s}`, maxOf(WIDTHS));
      if (obs && !obs.error && obs.status === 200 && obs.h1) { renders = s; break; }
    }
    report.queries.push({ q, top: slugs.slice(0, 5), renders, ...(expect ? { docsTool: expect, docsToolRank: slugs.indexOf(expect) + 1 || null } : {}) });
    if (!slugs.length) fail("search", `"${q}" found no tool`);
    else if (!renders) fail("search", `"${q}": none of its top tools' pages renders`);
  }

  const failed = STEPS.filter((s) => steps[s].failures.length);
  return { ...report, steps, failed, payment };
}

// ---- install: the stock clients, from the install lines the docs print ------

/** The install plan: the packages of the first install line the docs print
 *  that holds every package the x402 leg imports, plus the mppx snippet's own
 *  install line or, when it prints none, the packages it imports. */
export function installPlan({ quickstartHtml, scriptsHtml, howToPayHtml }) {
  const lines = [...codeBlocksOf(quickstartHtml), ...Object.values(snippetsOf(scriptsHtml))].flatMap(installLinesOf);
  const x402 = lines.find((l) => LEG_PACKAGES.x402.every((p) => l.some((x) => x.name === p))) || null;
  const mpp = mppSnippetOf(codeBlocksOf(howToPayHtml));
  const mppLine = mpp ? (installLinesOf(mpp.code)[0] || importedPackagesOf(mpp.code).map((name) => ({ name, spec: name }))) : null;
  const specs = new Map();
  for (const p of [...(x402 || []), ...(mppLine || [])]) if (!specs.has(p.name)) specs.set(p.name, p.spec);
  return { x402: Boolean(x402), mpp: Boolean(mppLine?.length), specs: [...specs.values()] };
}

// A release younger than this is never installed: the packages run with the
// burner key, so a version published just before a run (a hijacked release
// is usually caught and pulled within days) waits out its cooling window.
export const INSTALL_COOL_HOURS = 72;
/** The npm arguments: no lifecycle scripts, and nothing published in the cooling window (npm's --before). */
export function installArgs(specs, { now = Date.now() } = {}) {
  const before = new Date(now - INSTALL_COOL_HOURS * 3_600_000).toISOString();
  return ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error", `--before=${before}`, ...specs];
}

async function install(dir, target) {
  const origin = new URL(target).origin;
  const page = async (p) => { const r = await fetch(`${origin}${p}`, { signal: AbortSignal.timeout(30_000) }); if (r.status !== 200) throw new Error(`${p} answered HTTP ${r.status}`); return r.text(); };
  const plan = installPlan({ quickstartHtml: await page("/quickstart"), scriptsHtml: await page("/docs/scripts"), howToPayHtml: await page("/how-to-pay") });
  if (!plan.x402) console.error("buyer-journey install: the docs print no install line with every x402 client package");
  if (!plan.mpp) console.error("buyer-journey install: the docs print no mppx snippet");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "buyer-journey-clients", private: true }));
  const code = await new Promise((resolve) => {
    // Nothing of ours in the env, and no package's lifecycle scripts run.
    const child = spawn("npm", installArgs(plan.specs), {
      cwd: dir, stdio: "inherit", env: { PATH: process.env.PATH, HOME: dir, npm_config_cache: join(dir, ".npm-cache"), npm_config_update_notifier: "false" },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    child.on("close", (c) => { clearTimeout(timer); resolve(c); });
  });
  const versions = Object.fromEntries(plan.specs.map((s) => {
    const name = s.startsWith("@") ? `@${s.slice(1).split("@")[0]}` : s.split("@")[0];
    try { return [name, JSON.parse(readFileSync(join(dir, "node_modules", name, "package.json"), "utf8")).version]; } catch { return [name, null]; }
  }));
  console.log(JSON.stringify({ installed: versions, exit: code }));
  return code === 0 && plan.x402 && plan.mpp ? 0 : 1;
}

// ---- main ------------------------------------------------------------------

export function capFrom(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return RUN_MAX_USD_DEFAULT;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : null;
}

async function main() {
  const { assertOwnPaidTarget } = await import("./lib/buyer-guard.js");
  const target = assertOwnPaidTarget(process.env.TARGET_URL || HOSTED, "buyer-journey");
  if (process.argv[2] === "install") {
    if (!process.argv[3]) { console.error("usage: buyer-journey.js install <dir>"); process.exit(2); }
    process.exit(await install(process.argv[3], target));
  }
  const runMaxUsd = capFrom(process.env.BUYER_JOURNEY_MAX_USD);
  if (runMaxUsd === null) { console.error("buyer-journey: BUYER_JOURNEY_MAX_USD must be a positive number; nothing run"); process.exit(2); }
  const key = String(process.env.BURNER_KEY || "").trim();
  const clientsDir = String(process.env.BUYER_JOURNEY_CLIENTS_DIR || "").trim();
  const payLeg = key && clientsDir && existsSync(join(clientsDir, "node_modules")) ? payLegWith(clientsDir) : null;
  const mppMethods = String(process.env.BUYER_JOURNEY_MPP_METHODS || "").trim() ? process.env.BUYER_JOURNEY_MPP_METHODS.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const observer = await chromiumObserver();
  let result;
  try {
    result = await runJourney({ target, key, powSecret: process.env.POW_SECRET || "", runMaxUsd, mppMethods, observer, payLeg, log: (l) => console.error(l) });
  } finally { await observer.close(); }
  console.log(JSON.stringify(result, null, 2));
  process.exit(writeOutputs(result));
}

/** The run's job outputs and the result kept for the next run; returns the exit code. */
export function writeOutputs(result, env = process.env, now = Date.now()) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `failed=${result.failed.join(",")}\npayment=${result.payment}\n`);
  if (env.BUYER_JOURNEY_RESULT_FILE) {
    mkdirSync(dirname(env.BUYER_JOURNEY_RESULT_FILE), { recursive: true });
    writeFileSync(env.BUYER_JOURNEY_RESULT_FILE, `${JSON.stringify(savedResult(result, now))}\n`);
  }
  return result.failed.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`buyer-journey: ${String(e?.message || e).slice(0, 300)}`); process.exit(1); });
}
