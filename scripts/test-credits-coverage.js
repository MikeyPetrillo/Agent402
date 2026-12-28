#!/usr/bin/env node
// What a credits pack covers (src/credits-coverage.js): counted from the
// catalog's list prices, named only from tools this server lists, serves and a
// credits key pays for; the "Not sure which pack?" picker on /credits (the
// server's answer for a form sent with no script equals the browser's,
// assets/js/credits.js); a balance as calls left; the packs offered under the
// balance cap; and the agent surfaces that carry the same lines.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { bootServer } from "./lib/boot-server.js";
import { ownStoreEnv } from "./lib/own-stores.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };

process.env.CREDITS_SALES = "on";
process.env.STRIPE_SECRET_KEY = "sk_test_x";
// The $100 pack is offered only while both the balance cap and the daily
// purchase limit reach it (sellablePacks); the suite sets both itself.
process.env.CREDITS_BALANCE_MAX_USD = "100";
process.env.CREDITS_DAILY_MAX_USD = "1000";
const cov = await import("../src/credits-coverage.js");
const { creditsPage } = await import("../src/credits-page.js");
const { sellablePacks, CREDIT_PACKS } = await import("../src/credits.js");

// A small catalog in the shapes the real one uses.
const def = (slug, price, extra = {}) => ({ slug, name: slug, price: `$${price}`, category: "data", route: `GET /api/${slug}`, ...extra });
const makeCatalog = (over = {}) => {
  const rows = {
    "weather-current": def("weather-current", "0.002"), "weather-forecast": def("weather-forecast", "0.001"),
    extract: def("extract", "0.001"), render: def("render", "0.003"),
    "pdf-to-markdown": def("pdf-to-markdown", "0.003"), "crypto-price": def("crypto-price", "0.001"),
    "fx-rate": def("fx-rate", "0.001"), "us-macro-series": def("us-macro-series", "0.001"),
    "image-gen": def("image-gen", "0.030"), transcribe: def("transcribe", "0.028"),
    ...over,
  };
  return Object.fromEntries(Object.entries(rows).filter(([, d]) => d).map(([, d]) => [d.route, d]));
};

// ---- derivation ----------------------------------------------------------------
{
  const cat = makeCatalog();
  const jobs = cov.coverageJobs(cat);
  ok(jobs.map((j) => `${j.id}:${j.slug}`).join() === "weather:weather-current,pages:extract,pdfs:pdf-to-markdown,crypto:crypto-price,fx:fx-rate,macro:us-macro-series,images:image-gen,speech:transcribe", `each job's lead tool represents it (${jobs.map((j) => j.slug).join(", ")})`);
  ok(cov.coverageSentence(cov.packCoverage(cat, 5)) === "about 2,500 weather checks, 5,000 page reads or 1,600 PDF conversions", `a $5 pack's lines are counted from list prices (${cov.coverageSentence(cov.packCoverage(cat, 5))})`);
  // A price change moves the text, on the same catalog object (the cache keys on the prices).
  cat["GET /api/weather-current"].price = "$0.004";
  ok(cov.coverageSentence(cov.packCoverage(cat, 5)).startsWith("about 1,200 weather checks,"), "a repriced tool changes its line at once");
  cat["GET /api/weather-current"].price = "$0.002";
  ok(cov.coverageSentence(cov.packCoverage(cat, 5)).startsWith("about 2,500 weather checks,"), "control: back at its price, back to its line");
  ok(cov.aboutCalls(2, 0.003) === 660 && cov.aboutCalls(5, 0.03) === 160 && cov.aboutCalls(2, 0.03) === 66 && cov.aboutCalls(100, 0.001) === 100000 && cov.aboutCalls(0.01, 0.003) === 3, "counts are whole calls, rounded down to two significant figures from 100 up, never up");
  // The rule's refusals, each with its control.
  const quoted = makeCatalog({ "weather-current": def("weather-current", "0.002", { quote: () => 0.002 }) });
  ok(cov.coverageJobs(quoted).find((j) => j.id === "weather")?.slug === "weather-forecast", "a tool priced per request is skipped for the next candidate");
  const bound = makeCatalog({ extract: def("extract", "0.001", { category: "memory" }) });
  ok(cov.coverageJobs(bound).find((j) => j.id === "pages")?.slug === "render", "a wallet-identity-bound tool is skipped (credits do not pay it)");
  const third = makeCatalog({ "pdf-to-markdown": def("pdf-to-markdown", "0.003", { paysThirdPartySeller: true }), pdf: null });
  ok(!cov.coverageJobs(third).some((j) => j.id === "pdfs"), "a tool that buys from an outside seller is skipped, and a job with no candidate is left out");
  const unlisted = makeCatalog({ "crypto-price": null });
  ok(!cov.coverageJobs(unlisted).some((j) => j.id === "crypto") && cov.coverageJobs(makeCatalog()).some((j) => j.id === "crypto"), "a tool the catalog does not list (switched off) takes its job off; listed, the job is back");
  cov.setCoverageReadiness((slug) => slug !== "transcribe");
  ok(!cov.coverageJobs(makeCatalog()).some((j) => j.id === "speech"), "a tool this server cannot serve (no provider key) takes its job off");
  cov.setCoverageReadiness(null);
  ok(cov.coverageJobs(makeCatalog()).some((j) => j.id === "speech"), "control: served again, the job is back");
  const html = creditsPage("https://x.test", true, unlisted);
  ok(!/value="crypto"/.test(html) && /value="fx"/.test(html), "the picker hides a job with no listed tool and keeps the rest");
  ok(!/market data/i.test(cov.COVERAGE_JOBS.map((j) => `${j.label} ${j.noun}`).join(" ")) && !/stock|equit/i.test(JSON.stringify(cov.COVERAGE_JOBS)), "no job is named market data, and none names stocks or equities");
}

// ---- the picker -----------------------------------------------------------------
{
  const cat = makeCatalog();
  const packs = Object.entries(sellablePacks()).map(([id, p]) => ({ id, label: p.label, usd: p.cents / 100 }));
  ok(packs.map((p) => p.usd).join() === "2,5,10,15,20,50,100", `the packs on offer at a $100 cap are $2 to $100 (${packs.map((p) => p.usd).join()})`);
  const r1 = cov.recommendPack(cat, packs, { jobs: ["weather"], pace: "few" });
  ok(r1.pack === "credits-2" && r1.perDay === 5 && r1.lasts === "about 6 months", `a few weather checks a day: the $2 pack, about 6 months (${r1.pack}, ${r1.lasts})`);
  const r2 = cov.recommendPack(cat, packs, { jobs: ["images", "speech"], pace: "hundreds" });
  ok(r2.pack === "credits-100" && r2.days < 30, `hundreds of images and transcriptions a day: the largest pack, which lasts under the month (${r2.pack}, ${r2.lasts})`);
  const r3 = cov.recommendPack(cat, packs, { jobs: [], pace: "dozens" });
  const mean = cov.coverageJobs(cat).reduce((a, j) => a + j.priceUsd, 0) / cov.coverageJobs(cat).length;
  const want = packs.find((p) => p.usd / (40 * mean) >= 30) || packs.at(-1);
  ok(r3.pack === want.id && r3.jobs.length === cov.coverageJobs(cat).length, `no job picked counts every job (${r3.pack})`);
  // Nothing a query string carries reaches the answer but known ids.
  const junk = cov.readPick({ jobs: ["weather", "<script>", "__proto__", ["x"]], pace: "every-second" });
  ok(junk.jobs.join() === "weather" && junk.pace === null && junk.asked, "an unknown job, an array inside, or an unknown pace is dropped");
  ok(!cov.readPick({}).asked && !cov.readPick({ jobs: "nope" }).asked, "control: no known field, no answer");
  // The browser answers as the server does, on every pick at both caps.
  const ctx = { window: {} };
  vm.runInNewContext(readFileSync(new URL("../assets/js/credits.js", import.meta.url), "utf8"), ctx);
  const browser = ctx.window.a402CreditsRecommend;
  const jobs = cov.coverageJobs(cat).map((j) => ({ id: j.id, priceUsd: j.priceUsd }));
  const ids = jobs.map((j) => j.id);
  let diff = [], combos = 0, fitsSeen = 0, shortSeen = 0, shortExample = null;
  for (const cap of [50, 100]) {
    const capped = packs.filter((p) => p.usd <= cap);
    for (let mask = 0; mask < 1 << ids.length; mask++) {
      const picked = ids.filter((_, i) => mask & (1 << i));
      for (const pace of cov.PACES) {
        combos++;
        const s = cov.recommendPack(cat, capped, { jobs: picked, pace: pace.id }), b = browser(jobs, capped, cov.PACES.map((x) => ({ id: x.id, perDay: x.perDay })), cov.LAST_AT_LEAST_DAYS, picked, pace.id);
        const sw = cov.recommendParts(s), bw = ctx.window.a402CreditsRecommendParts(b);
        if (s.pack !== b.pack || s.lasts !== b.lasts || s.perDay !== b.perDay || s.fits !== b.fits || JSON.stringify(sw) !== JSON.stringify({ lead: bw.lead, link: bw.link, tail: bw.tail })) diff.push(`${cap}:${picked.join("+")}:${pace.id}`);
        if (s.fits) fitsSeen++; else { shortSeen++; if (!shortExample && cap === 50) shortExample = s; }
      }
    }
  }
  ok(diff.length === 0 && fitsSeen > 0 && shortSeen > 0, `the browser's answer and its words equal the server's on all ${combos} picks at caps 50 and 100, both branches met (${fitsSeen} fit, ${shortSeen} short; ${diff.slice(0, 3).join(", ") || "none differ"})`);
  // When no pack lasts the days, the largest is named as the largest, never as a fit.
  {
    const dear = cat;
    const short = shortExample;
    const fit = cov.recommendPack(dear, packs, { jobs: [ids[0]], pace: cov.PACES[0].id });
    ok(fit.fits === true && /^The \$\d+ pack fits: at about \d+ calls a day it lasts /.test(cov.recommendSentence(fit)), `a pack that lasts the days fits (${cov.recommendSentence(fit)})`);
    ok(short?.fits === false && /^The largest pack, \$50, lasts [^,]+ at about \d+ calls a day; add to the balance from its balance page as it runs low\.$/.test(cov.recommendSentence(short)) && !/fits/.test(cov.recommendSentence(short)), `no pack lasts the days: the largest is named as the largest and top-ups are named (${cov.recommendSentence(short)})`);
    // Jobs asked for of which none is offered: said, never every job's answer.
    cov.setCoverageReadiness((slug) => slug !== "transcribe");
    const gone = cov.recommendPack(makeCatalog(), packs, { jobs: ["speech"], pace: "few" });
    const html = creditsPage("https://x.test", true, makeCatalog(), { query: { jobs: ["speech"], pace: "few" } });
    cov.setCoverageReadiness(null);
    ok(gone?.unoffered === true && /None of the jobs asked for is offered here now, so no pack is suggested\./.test(html) && !/class="cr-pack sel"/.test(html), "jobs asked for that are not offered here are said so in the page, with no pack marked");
  }
}

// ---- the page with no script ----------------------------------------------------------
{
  const cat = makeCatalog();
  const plain = creditsPage("https://x.test", true, cat);
  ok(/<form method="get" action="\/credits#pick" id="pick-form"/.test(plain) && /<legend>Jobs<\/legend>/.test(plain) && /<legend>Pace<\/legend>/.test(plain), "the picker is a plain GET form with its fields grouped and named");
  ok((plain.match(/<label class="cr-opt"><input type="checkbox" name="jobs"/g) || []).length === cov.coverageJobs(cat).length && /<input type="radio" name="pace" value="dozens" checked>/.test(plain), "every job is a labeled checkbox and the pace defaults to dozens a day");
  ok(/<p class="cr-result" id="pick-result" aria-live="polite"><\/p>/.test(plain) && !/class="cr-pack sel"/.test(plain), "unasked, there is no answer and no pack marked");
  const asked = creditsPage("https://x.test", true, cat, { query: { jobs: ["weather"], pace: "few" } });
  ok(/The <a href="#pack-credits-2">\$2 pack<\/a> fits: at about 5 calls a day it lasts about 6 months\./.test(asked), "a form sent with no script gets its answer in the page");
  ok(/<li class="cr-pack sel" id="pack-credits-2"[\s\S]*?class="btn btn-primary btn-sm"[^>]*data-pack-buy="credits-2"/.test(asked) && (asked.slice(asked.indexOf('<ul class="cr-packs"'), asked.indexOf("</ul>", asked.indexOf('<ul class="cr-packs"'))).match(/btn btn-primary/g) || []).length === 1, "the recommended pack is marked and its button is the one primary");
  ok(/value="weather" checked/.test(asked) && /value="few" checked/.test(asked), "the form keeps what was asked");
  const off = creditsPage("https://x.test", false, cat, { query: { jobs: ["weather"] } });
  ok(!/pick-form|cr-pack|Check your balance any time/.test(off), "sales off: no picker, no packs, no balance line");
  for (const [k, p] of Object.entries(sellablePacks())) ok(new RegExp(`id="pack-${k}"[\\s\\S]*?<p class="cr-cov">${cov.coverageSentence(cov.packCoverage(cat, p.cents / 100)).replace(/^a/, "A")}</p>`).test(plain), `the ${k} pack says what it covers`);
  ok(/<p class="cr-check" id="credits-balance-line">Check your balance any time at <a href="\/credits\/account">https:\/\/x\.test\/credits\/account<\/a>\. A tool that is free without a key is debited at its list price when your key is sent; <code>agent402-mcp<\/code> and <code>agent402-client<\/code> run those tools free and leave the key out\.<\/p>/.test(plain), "the balance line names the balance page in full and says a free tool is debited with a key");
}

// ---- the balance cap decides the packs offered ----------------------------------------------
{
  const keep = process.env.CREDITS_BALANCE_MAX_USD;
  for (const cap of ["50", "100"]) {
    process.env.CREDITS_BALANCE_MAX_USD = cap;
    const ids = Object.keys(sellablePacks());
    const page = creditsPage("https://x.test", true, makeCatalog());
    const lines = cov.packCoverageLines(makeCatalog());
    ok(ids.includes("credits-100") === (cap === "100") && page.includes('data-pack-buy="credits-100"') === (cap === "100") && lines.some((l) => l.startsWith("$100:")) === (cap === "100"), `cap ${cap}: the $100 pack is ${cap === "100" ? "listed and sold" : "neither listed nor sold"} (${ids.join(", ")})`);
  }
  if (keep === undefined) delete process.env.CREDITS_BALANCE_MAX_USD; else process.env.CREDITS_BALANCE_MAX_USD = keep;
  ok(Object.keys(CREDIT_PACKS).join() === "credits-2,credits-5,credits-10,credits-15,credits-20,credits-50,credits-100", "the pack table is $2, $5, $10, $15, $20, $50 and $100, smallest first");
}

// ---- a balance as calls left -------------------------------------------------------------
{
  const cat = makeCatalog();
  const used = cov.callsLeft(cat, 3, [{ tool: "extract", calls: 30 }, { tool: "weather-current", calls: 10 }, { tool: "gone-tool", calls: 99 }, { tool: "x", calls: 0 }]);
  ok(used.basis === "usage" && used.tools.join() === "extract,weather-current" && used.calls === 2400 && used.text === `About 2,400 calls of the tools this key has used most (${["extract", "weather-current"].map((s) => Object.values(cat).find((d) => d.slug === s).name || s).join(", ")})`, `a used key reads in calls of its own tools at their call-weighted price (${used.text})`);
  cat["GET /api/extract"].price = "$0.002";
  ok(cov.callsLeft(cat, 3, [{ tool: "extract", calls: 30 }, { tool: "weather-current", calls: 10 }]).calls === 1500, "a repriced tool moves the calls left");
  const fresh = cov.callsLeft(makeCatalog(), 3, []);
  ok(fresh.basis === "representative" && fresh.text === "About 1,500 weather checks, 3,000 page reads or 1,000 PDF conversions", `an unused key reads in the typical jobs (${fresh.text})`);
  ok(cov.callsLeft(makeCatalog(), 0, []) === null, "an empty balance has no calls-left line");
  const quotedOnly = cov.callsLeft(makeCatalog({ extract: def("extract", "0.001", { quote: () => 1 }) }), 3, { extract: { n: 5 } });
  ok(quotedOnly.basis === "representative", "a key that used only per-request-priced tools reads in the typical jobs");
}

// ---- the live server: listed tools only, no stock wording, a switch moves the jobs ----------------
const boot = (extra) => bootServer({ stores: false, timeoutMs: 120_000, env: { ...ownStoreEnv("credits-coverage"), FREE_MODE: "true", BASE_URL: "http://agent402.test", CREDITS_SALES: "on", CREDITS_BALANCE_MAX_USD: "50", CREDITS_DAILY_MAX_USD: "1000", STRIPE_SECRET_KEY: "sk_test_x", STOCK_DATA_PROVIDER: "", OPENROUTER_API_KEY: "", OPENAI_API_KEY: "", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", X402_SYNC_ON_START: "false", ...extra } });
async function surfaces(srv) {
  const B = srv.url;
  const get = (p) => fetch(`${B}${p}`).then((r) => r.text());
  const rpc = await fetch(`${B}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "payment.info", arguments: {} } }) }).then((r) => r.text());
  const body = rpc.startsWith("{") ? JSON.parse(rpc) : JSON.parse(rpc.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""));
  const info = JSON.parse(body?.result?.content?.[0]?.text || "{}");
  const pricing = JSON.parse(await get("/api/pricing"));
  const llms = await get("/llms-full.txt");
  const llmsCredits = (llms.match(/\*\*Pay with a prepaid credits key\.\*\*[^\n]*/) || [""])[0];
  return { page: await get("/credits"), info, pricing, llmsCredits };
}
let srv = null;
try {
  srv = await boot({});
  const a = await surfaces(srv);
  const listed = new Set(a.pricing.endpoints.map((e) => e.slug));
  const named = a.pricing.credits.packs.flatMap((p) => (p.coversCalls || []).map((c) => c.slug));
  ok(named.length > 0 && named.every((s) => listed.has(s)), `every tool a pack line counts is in the listed catalog (${[...new Set(named)].join(", ")})`);
  ok(!named.includes("transcribe") && !/value="speech"/.test(a.page), "with no speech provider key, speech is in no line and no picker job");
  const stockish = /\bstocks?\b|equit|\btickers?\b|\bAAPL\b|\bNASDAQ\b|\bNYSE\b/i;
  ok(!stockish.test(a.page.slice(a.page.indexOf("<main"), a.page.lastIndexOf("<footer"))) && !stockish.test(JSON.stringify(a.info.credits)) && !stockish.test(a.llmsCredits) && !stockish.test(JSON.stringify(a.pricing.credits)), "with the stock provider off, no stock wording on /credits, payment.info, llms-full.txt or the /api/pricing credits block");
  ok(a.pricing.credits.packs.map((p) => p.pack).join() === "credits-2,credits-5,credits-10,credits-15,credits-20,credits-50" && !a.page.includes('data-pack-buy="credits-100"'), "cap 50: the live server neither lists nor sells the $100 pack");
  ok((a.info.credits.packsCover || []).length === a.pricing.credits.packs.length && a.info.credits.packsCover.every((l) => a.llmsCredits.includes(l)), "payment.info and llms-full.txt carry the same pack lines");
  await srv.stop(); srv = null;
  srv = await boot({ OPENROUTER_API_KEY: "sk-or-test-x", CREDITS_BALANCE_MAX_USD: "100" });
  const b = await surfaces(srv);
  ok(/value="speech"/.test(b.page) && b.pricing.credits.packs.some((p) => /transcriptions/.test(p.covers)), "with the speech provider key set, the speech job and its line appear");
  ok(b.pricing.credits.packs.at(-1)?.pack === "credits-100" && b.page.includes('data-pack-buy="credits-100"'), "cap 100: the $100 pack is listed and sold");
  const pick = await fetch(`${srv.url}/credits?jobs=weather&jobs=pdfs&pace=hundreds`).then((r) => r.text());
  ok(/<p class="cr-result" id="pick-result" aria-live="polite">The <a href="#pack-credits-\d+">\$\d+ pack<\/a> fits: at about 300 calls a day it lasts [^<]+\.<\/p>/.test(pick), "the live /credits answers a picker query with no script");
} catch (e) {
  fail++; console.error(`FAIL - ${e?.stack || e}`);
  if (srv) console.error(srv.log().split("\n").slice(-30).join("\n"));
} finally {
  if (srv) await srv.stop().catch(() => {});
}

// A page's text with its markup left out: a scan that keeps every character
// outside a tag (no pattern replace, so no tag can re-form from what is left),
// then the entities its shell lines carry, &amp; last.
function textOutsideTags(html) {
  let out = "", inTag = false;
  for (const ch of String(html)) {
    if (inTag) { if (ch === ">") inTag = false; }
    else if (ch === "<") inTag = true;
    else out += ch;
  }
  return out;
}
const decodeText = (t) => t.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
// ---- the report example on /credits is a request its route accepts ---------------
// /v1/research runs past the sync window: a paid call needs Prefer:
// respond-async (or a long Prefer: wait), else it is refused 400
// respond_async_required before any gate (src/slow-sync-window.js). The
// page's curl line is parsed and run through that rule as the server mounts it.
{
  const { slowSyncWindowMiddleware } = await import("../src/slow-sync-window.js");
  const { asyncProfileOf, ASYNC_STATUS_PATH } = await import("../src/slow-routes.js");
  const { wantsAsync } = await import("../src/async-jobs.js");
  const text = decodeText(textOutsideTags(creditsPage("https://x.test", true, makeCatalog()))).replace(/\\\n\s*/g, " ");
  const line = text.split("\n").find((l) => /^curl -X POST .*\/v1\/research\b/.test(l.trim())) || "";
  const headers = Object.fromEntries([...line.matchAll(/-H "([^:"]+):\s*([^"]*)"/g)].map((m) => [m[1].toLowerCase(), m[2]]));
  const profile = asyncProfileOf({ slug: "research" });
  const judge = (hdrs) => {
    let status = null, passed = false;
    const mw = slowSyncWindowMiddleware({ asyncRouteOf: () => ({ slug: "research", asyncProfile: profile }), wantsAsync, carriesPaymentAttempt: (r) => !!r.headers.authorization, followsJobAnswer: () => false, windowSeconds: 20, log: () => {} });
    const res = { status(c) { status = c; return this; }, set() { return this; }, json() { return this; } };
    mw({ method: "POST", headers: { ...hdrs } }, res, () => { passed = true; });
    return { status, passed };
  };
  ok(profile?.slow === true && /^Bearer a402_/.test(headers.authorization || ""), `the page shows a paid /v1/research call, a route that runs past the sync window (${line.slice(0, 80)})`);
  const r = judge(headers);
  ok(r.passed && r.status === null && /respond-async/.test(headers.prefer || ""), `the page's report example is accepted by the route's own rule (Prefer: ${headers.prefer})`);
  const { prefer: _p, ...without } = headers;
  ok(judge(without).status === 400, "control: the same call without Prefer: respond-async is refused 400");
  ok(text.includes(`https://x.test${ASYNC_STATUS_PATH}`), "the page shows where the job's report is read");
}

console.log(`\n${fail ? "FAIL" : "PASS"} - ${pass} passed, ${fail} failed (credits coverage)`);
process.exit(fail ? 1 : 0);
