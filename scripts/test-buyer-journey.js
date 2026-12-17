#!/usr/bin/env node
// The weekly buyer-journey check (scripts/buyer-journey.js,
// .github/workflows/buyer-journey.yml), offline:
//   1. what it reads off the published pages, from pages a local paid server
//      renders (the wallet curl snippet, the proof-of-work snippet, the mppx
//      snippet and its methods, the install lines, /recipes, the search tasks);
//   2. the judges: each failure class a buyer would meet fails, and a healthy
//      reading passes;
//   3. the whole journey against that server, with a stub browser that reads
//      the served pages and the real paying driver running the stock clients:
//      a healthy run passes and pays each leg once at the list price with a
//      receipt the verify route accepts; an unfunded wallet, a plan over the
//      cap (nothing signed), a broken snippet and a search that renders no
//      page each fail their step;
//   4. the paging rule: a failed payment pages at once, another step pages on
//      its second run in a row, a healthy run closes, an unread result pages;
//   5. the workflow: weekly and dispatch only, main only, time bounds, the key
//      on one step, the keep-alive group, the cap variable, the fixed issue text.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { pageText } from "./lib/html-text.js";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import {
  snippetsOf, codeBlocksOf, askCommandOf, curlRequestOf, powSnippetOf, mppSnippetOf, recipesOf, buyerQueries, installPlan,
  installLinesOf, importedPackagesOf, pricesShown, judgePage, judgeOffer, judgePowOutput, planPayments, judgePayment,
  runJourney, runShell, payLegWith, writeOutputs, capFrom, RUN_MAX_USD_DEFAULT, QUERY_COUNT, installArgs, INSTALL_COOL_HOURS,
} from "./buyer-journey.js";
import { readResult, previousResult, pageDecision, savedResult, STEPS } from "./lib/buyer-journey-result.js";
import { BUYER_JOURNEY_RUN_MAX_USD } from "./lib/keepalive-plan.js";
import { TITLE_RE } from "./lib/monitor-issue-text.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- 4. the paging rule (pure) --------------------------------------------------
{
  const r = (failed, payment) => readResult({ failed, payment });
  const now = Date.parse("2026-12-16T17:07:00Z");
  const week = 7 * 24 * 3600 * 1000;
  const prev = (failed, payment = "ok", at = now - week) => previousResult({ v: 1, at, failed, payment }, { now });
  ok(pageDecision({ current: r("", "ok"), previous: prev(["pages"]) }) === "close", "control: a healthy run closes, whatever the previous run read");
  ok(pageDecision({ current: r("", "skipped"), previous: null }) === "close", "control: a run with payments skipped and nothing failed closes");
  ok(pageDecision({ current: r("payments", "failed"), previous: prev([]) }) === "page", "a failed payment pages on its first run");
  ok(pageDecision({ current: r("payments", "failed"), previous: null }) === "page", "a failed payment pages with no previous result");
  for (const step of STEPS.filter((s) => s !== "payments")) {
    ok(pageDecision({ current: r(step, "ok"), previous: prev([]) }) === "warn", `${step} failing on one run only warns`);
    ok(pageDecision({ current: r(step, "ok"), previous: prev([step]) }) === "page", `${step} failing on two runs in a row pages`);
  }
  ok(pageDecision({ current: r("pages", "ok"), previous: prev(["search"]) }) === "warn", "two different steps on two runs each warn");
  ok(pageDecision({ current: r("pages", "ok"), previous: null }) === "page", "a failed step with no readable previous result pages (fail closed)");
  ok(prev(["pages"], "ok", now - 16 * 24 * 3600 * 1000) === null && prev(["pages"], "ok", now + 60_000) === null, "a previous result older than two weeks, or from the future, is not read");
  ok(pageDecision({ current: null, previous: prev([]) }) === "page", "an unread result pages");
  for (const [failed, payment] of [["pages", "maybe"], ["payments", "ok"], ["", "failed"], ["pages,pages", "ok"], ["web", "ok"], ["pages;rm", "ok"], [undefined, undefined]]) {
    ok(readResult({ failed, payment }) === null, `a result ${JSON.stringify([failed, payment])} is not one this check writes`);
  }
  ok(JSON.stringify(readResult({ failed: "search,pages", payment: "skipped" })) === JSON.stringify({ failed: ["pages", "search"], payment: "skipped" }), "a result reads back in step order");
  ok(previousResult({ v: 1, at: now - week, failed: "pages", payment: "ok" }, { now }) === null && previousResult(null, { now }) === null, "a saved result of another shape is not read");

  // The decision script, as the page job runs it (no install).
  const dir = mkdtempSync(join(tmpdir(), "bj-page-"));
  const decide = (failed, payment, previousState) => {
    const file = join(dir, "prev.json");
    if (previousState) writeFileSync(file, JSON.stringify(previousState)); else rmSync(file, { force: true });
    const out = join(dir, "out.txt");
    writeFileSync(out, "");
    const res = spawnSync(process.execPath, [join(ROOT, "scripts/buyer-journey-page.js")], { env: { PATH: process.env.PATH, RESULT_FAILED: failed, RESULT_PAYMENT: payment, PREVIOUS_FILE: file, GITHUB_OUTPUT: out, BUYER_JOURNEY_NOW: String(now) }, encoding: "utf8" });
    return { code: res.status, decision: /decision=(\w+)/.exec(readFileSync(out, "utf8"))?.[1] };
  };
  const saved = (failed) => savedResult({ failed, payment: "ok" }, now - week);
  ok(decide("", "ok", saved(["search"])).decision === "close", "page script: a healthy run closes");
  ok(decide("payments", "failed", saved([])).decision === "page", "page script: a failed payment pages");
  ok(decide("search", "ok", saved([])).decision === "warn" && decide("search", "ok", saved(["search"])).decision === "page", "page script: a failed search warns once and pages the second run in a row");
  ok(decide("search", "ok", null).decision === "page", "page script: no previous result pages a failed step");
  ok(decide("", "", saved([])).decision === "page" && decide("pages", "garbage", saved(["pages"])).decision === "page", "page script: an unread result pages");
  // The saved result the journey writes is the one the page script reads back.
  const keep = join(dir, "kept", "r.json");
  const code = writeOutputs({ failed: ["search"], payment: "ok" }, { BUYER_JOURNEY_RESULT_FILE: keep, GITHUB_OUTPUT: join(dir, "gho.txt") }, now - week);
  ok(code === 1 && /failed=search\npayment=ok/.test(readFileSync(join(dir, "gho.txt"), "utf8")), "the journey writes its steps and payment word as job outputs, and exits 1 on a failed step");
  ok(decide("search", "ok", JSON.parse(readFileSync(keep, "utf8"))).decision === "page", "the result the journey keeps is read back by the next run's decision");
  ok(writeOutputs({ failed: [], payment: "skipped" }, {}) === 0, "a run with no failed step exits 0");
  rmSync(dir, { recursive: true, force: true });
}

// ---- 2. the judges (pure) ---------------------------------------------------------
{
  const good = { status: 200, consoleErrors: [], badResponses: [], failedRequests: [], overflow: 0, text: "Hash FREE with proof-of-work or $0.001 in USDC 402 $0.001 USDC Pay $0.001 per call", links: [] };
  ok(judgePage(good, { width: 375, priceUsd: 0.001 }).length === 0 && judgePage(good, { width: 1440, priceUsd: 0.001 }).length === 0, "control: a healthy page passes at both widths");
  const cases = [
    ["a console error", { consoleErrors: ["Uncaught TypeError: x is undefined"] }, 1440, /console error/],
    ["a 404 stylesheet", { badResponses: [{ url: "https://x/css/site.css", status: 404 }] }, 1440, /HTTP 404/],
    ["a 500 page", { status: 500 }, 1440, /HTTP 500/],
    ["a failed script", { failedRequests: [{ url: "https://x/js/a.js", why: "net::ERR_CONNECTION_RESET" }] }, 1440, /could not load/],
    ["sideways scroll at 375", { overflow: 37 }, 375, /37 px wider than 375/],
    ["a tool page showing another price", { text: "Pay $0.002 per call" }, 1440, /shows \$0\.002 where \/api\/pricing lists \$0\.001/],
    ["a tool page showing no price", { text: "Hash" }, 1440, /shows no price/],
    ["a page that did not load", { error: "net::ERR_NAME_NOT_RESOLVED" }, 1440, /did not load/],
  ];
  for (const [what, patch, width, re] of cases) ok(judgePage({ ...good, ...patch }, { width, priceUsd: 0.001 }).some((w) => re.test(w)), `${what} fails the page`);
  ok(judgePage({ ...good, overflow: 37 }, { width: 1440, priceUsd: 0.001 }).length === 0, "control: overflow is read at the phone width only");
  ok(pricesShown("($1 placeholders) maxAmountPerPayment: \"$0.004\" $0.004 per call").join() === "0.004", "a dollar figure that is not a call's price is not read as one");

  const offer = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const fine = { x402Version: 2, resource: { url: "https://h/api/sql-guard" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "4000" }] };
  ok(judgeOffer(offer(fine), { priceUsd: 0.004, path: "/api/sql-guard" }).length === 0, "control: an offer at the list price on Base passes");
  ok(judgeOffer("", { priceUsd: 0.004, path: "/api/sql-guard" }).some((w) => /no PAYMENT-REQUIRED/.test(w)), "an Ask that printed no offer fails");
  ok(judgeOffer(offer({ ...fine, accepts: [{ ...fine.accepts[0], amount: "5000" }] }), { priceUsd: 0.004, path: "/api/sql-guard" }).some((w) => /asks 5000/.test(w)), "an offer above the list price fails");
  ok(judgeOffer(offer({ ...fine, accepts: [{ ...fine.accepts[0], network: "solana:x" }] }), { priceUsd: 0.004, path: "/api/sql-guard" }).some((w) => /no exact accept on Base/.test(w)), "an offer with no Base accept fails");
  ok(judgePowOutput('200 {"hex":"ab"}').length === 0 && judgePowOutput('402 {"error":"x"}').length === 1 && judgePowOutput("boom").length === 1 && judgePowOutput("200 nope").length === 1, "the proof-of-work output passes only as a 200 with a JSON body");

  ok(planPayments({ priceUsd: 0.004, runMaxUsd: 0.03 }).ok && planPayments({ priceUsd: 0.004, runMaxUsd: 0.03 }).capUsd === 0.004, "control: two buys at the list price fit the default cap, each signed at the list price");
  ok(!planPayments({ priceUsd: 0.02, runMaxUsd: 0.03 }).ok && /over the run cap/.test(planPayments({ priceUsd: 0.02, runMaxUsd: 0.03 }).reason), "a plan over the run cap is refused whole");
  ok(!planPayments({ priceUsd: null, runMaxUsd: 0.03 }).ok && !planPayments({ priceUsd: 0.004, runMaxUsd: 0 }).ok, "no fixed price, or no positive cap, is refused");
  ok(capFrom("") === RUN_MAX_USD_DEFAULT && capFrom(undefined) === RUN_MAX_USD_DEFAULT && capFrom("0.05") === 0.05 && capFrom("0") === null && capFrom("abc") === null && capFrom("-1") === null, "the run cap is the repo variable, the default when empty, and refused when not a positive number");
  ok(RUN_MAX_USD_DEFAULT === BUYER_JOURNEY_RUN_MAX_USD && RUN_MAX_USD_DEFAULT <= 0.03, "the default run cap is the one the burner's low-water mark counts, at most $0.03");

  const verdict = { valid: true, record: { priceUsd: "0.004", rail: "x402" }, checks: { signature: true, request: true, response: true } };
  const paid = { status: 200, text: "{}", receipt: "r", paymentResponse: Buffer.from(JSON.stringify({ success: true })).toString("base64"), signedAtomic: "4000" };
  ok(judgePayment("x402", paid, { priceUsd: 0.004, verdict }).length === 0, "control: a settled x402 call with a bound receipt at the list price passes");
  ok(judgePayment("x402", { ...paid, signedAtomic: "5000" }, { priceUsd: 0.004, verdict }).some((w) => /signed 5000/.test(w)), "a signature above the list price fails");
  ok(judgePayment("x402", { ...paid, receipt: null }, { priceUsd: 0.004, verdict: null }).some((w) => /no signed receipt/.test(w)), "a paid answer with no receipt fails");
  ok(judgePayment("x402", paid, { priceUsd: 0.004, verdict: { valid: false, reason: "bad_signature" } }).some((w) => /bad_signature/.test(w)), "a receipt the verify route refuses fails");
  ok(judgePayment("x402", paid, { priceUsd: 0.004, verdict: { ...verdict, record: { ...verdict.record, priceUsd: "0.005" } } }).some((w) => /receipt price/.test(w)), "a receipt naming another price fails");
  ok(judgePayment("x402", paid, { priceUsd: 0.004, verdict: { ...verdict, checks: { signature: true } } }).some((w) => /not bound/.test(w)), "a receipt not checked against this request and answer fails");
  ok(judgePayment("mpp", { status: 200, text: "{}", receipt: "r", paymentReceipt: "p", chargedAtomic: "4000" }, { priceUsd: 0.004, verdict: { ...verdict, record: { priceUsd: "0.004", rail: "mpp-tempo" } } }).length === 0, "control: an MPP call with a Payment-Receipt and a bound receipt passes");
  ok(judgePayment("mpp", { status: 402, text: "{}" }, { priceUsd: 0.004, verdict: null }).length >= 2 && judgePayment("mpp", { error: "boom" }, { priceUsd: 0.004 }).some((w) => /client error/.test(w)), "an unpaid or failed MPP call fails");

  ok(JSON.stringify(installLinesOf("npm install agent402-client @x402/fetch@2.3.0 viem   # in one folder").at(0)) === JSON.stringify([{ spec: "agent402-client", name: "agent402-client" }, { spec: "@x402/fetch@2.3.0", name: "@x402/fetch" }, { spec: "viem", name: "viem" }]), "an install line reads as its packages, a pinned version kept as printed");
  ok(importedPackagesOf('import { Mppx } from "mppx/client";\nimport { x } from "viem/accounts";\nimport { a } from "./a.js";\nimport fs from "node:fs";').join() === "mppx,viem", "a snippet's imports read as its packages");
}

// ---- 1 and 3. the published pages and the journey, against a local paid server ------
const KP = generateKeyPairSync("ed25519");
const rig = await bootPaidWires({ label: "buyer-journey", env: { RECEIPT_SIGNING_KEY: Buffer.from(KP.privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64"), RECEIPT_SIGNING_KEY_ID: "r1-buyer-journey", RECEIPT_RETIRED_KEYS: "" } });
// The stock clients as an install lays them out (this repository's copies stand in for the registry).
const clients = mkdtempSync(join(tmpdir(), "bj-clients-"));
mkdirSync(join(clients, "node_modules"));
for (const dep of ["@x402", "viem", "mppx"]) symlinkSync(join(ROOT, "node_modules", dep), join(clients, "node_modules", dep), "dir");
try {
  const page = async (p) => (await fetch(`${rig.url}${p}`)).text();
  const scriptsHtml = await page("/docs/scripts"), quickHtml = await page("/quickstart"), payHtml = await page("/how-to-pay"), recipesHtml = await page("/recipes");
  const s = snippetsOf(scriptsHtml);
  ok(["wallet-curl", "wallet-node", "wallet-sign"].every((k) => s[k]), `/docs/scripts' snippets read by id (${Object.keys(s).join(", ")})`);
  const req = curlRequestOf(s["wallet-curl"]);
  ok(req && req.url === `${rig.url}/api/sql-guard` && req.method === "POST" && JSON.parse(req.body).sql, `the wallet curl snippet names its request (${JSON.stringify(req)})`);
  const ask = askCommandOf(s["wallet-curl"]);
  ok(ask && /OFFER=\$\(curl/.test(ask) && !/PAYMENT-SIGNATURE/.test(ask) && /printf '%s' "\$OFFER"/.test(ask), "the Ask half is the snippet's first block, printed as is, plus one line that prints the offer");
  const pow = powSnippetOf(codeBlocksOf(quickHtml));
  ok(pow?.slug === "hash" && /node -e/.test(pow.code), `/quickstart's proof-of-work snippet and its tool (${pow?.slug})`);
  const mpp = mppSnippetOf(codeBlocksOf(payHtml));
  ok(mpp && mpp.methods.length >= 1 && mpp.methods.every((m) => ["tempo", "evm"].includes(m)), `/how-to-pay's mppx snippet and its methods (${mpp?.methods})`);
  const plan = installPlan({ quickstartHtml: quickHtml, scriptsHtml, howToPayHtml: payHtml });
  ok(plan.x402 && plan.mpp && ["@x402/fetch", "@x402/core", "@x402/evm", "viem", "mppx"].every((p) => plan.specs.includes(p)), `the install plan is the packages the docs print (${plan.specs.join(" ")})`);
  // The packages run with the burner key: nothing published inside the cooling window is installed.
  const at = Date.parse("2026-12-16T09:00:00Z");
  const args = installArgs(plan.specs, { now: at });
  const cutoff = args.find((a) => a.startsWith("--before="));
  ok(INSTALL_COOL_HOURS >= 72 && cutoff === `--before=${new Date(at - INSTALL_COOL_HOURS * 3_600_000).toISOString()}` && args.includes("--ignore-scripts") && args[0] === "install", `the install asks npm for nothing newer than ${INSTALL_COOL_HOURS} hours and runs no lifecycle script (${cutoff})`);
  ok(plan.specs.every((p) => args.includes(p)) && args.indexOf(cutoff) < args.indexOf(plan.specs[0]), "control: every package the docs print is still installed");
  ok(/spawn\("npm", installArgs\(plan\.specs\)/.test(readFileSync(new URL("./buyer-journey.js", import.meta.url), "utf8")), "the run's install uses those arguments");
  const recipes = recipesOf(recipesHtml);
  ok(recipes.length >= 3 && recipes.every((r) => r.task && /^[a-z0-9-]+$/.test(r.slug)), `/recipes' tasks and the tool page each links (${recipes.length})`);
  const qs = buyerQueries(["/", "/start", "/quickstart", "/docs", "/llms.txt"].map(() => ""), recipes);
  ok(qs.length === Math.min(QUERY_COUNT, recipes.length) && qs[0].expect === recipes[0].slug, "with no /api/find example printed, the queries are /recipes' tasks");
  const withExamples = buyerQueries(['<a href="/api/find?q=whois+lookup">', "curl /api/find?q=whois", "see /api/find?q=weather and /api/find?q=&lt;task&gt;"], recipes);
  ok(withExamples.map((x) => x.q).slice(0, 2).join("|") === "whois lookup|weather" && withExamples.length === QUERY_COUNT, "the docs' /api/find examples come first, a placeholder and a task another holds left out");

  // A stub browser: the served page, read as text, with its links.
  const stubObserver = ({ status = null, extraText = "" } = {}) => ({
    observe: async (url) => {
      const r = await fetch(url);
      const html = await r.text();
      const links = [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)].map((m) => { try { return new URL(m[1].replace(/&amp;/g, "&"), url).href; } catch { return null; } }).filter(Boolean);
      return { status: status ?? r.status, consoleErrors: [], badResponses: [], failedRequests: [], overflow: 0, text: pageText(html) + extraText, h1: /<h1\b/.test(html) ? "h1" : "", links };
    },
  });
  const key = generatePrivateKey();
  const addr = privateKeyToAccount(key).address.toLowerCase();
  const payLeg = payLegWith(clients);
  const journey = (o = {}) => runJourney({ target: rig.url, key, observer: stubObserver(), payLeg, mppMethods: ["evm"], ...o });

  const before = rig.st.settled;
  const healthy = await journey();
  const allFailures = Object.entries(healthy.steps).flatMap(([k, v]) => v.failures.map((f) => `${k}: ${f}`));
  ok(healthy.failed.length === 0 && healthy.payment === "ok", `control: a healthy journey passes every step (${allFailures.slice(0, 6).join(" | ") || "none"})`);
  ok(healthy.example === "sql-guard" && healthy.legs.x402?.ok && healthy.legs.mpp?.ok, `each stock client bought the docs' example once (${JSON.stringify(healthy.legs)})`);
  ok(rig.st.settled - before === 2, `two settlements, one per leg (${rig.st.settled - before})`);
  ok(healthy.linksChecked > 0 && healthy.queries.length === Math.min(QUERY_COUNT, recipes.length) && healthy.queries.every((q) => q.renders), `links were checked (${healthy.linksChecked}) and every query found a tool whose page renders`);

  // An unfunded wallet: the payment step fails (money pages at once).
  const poorKey = generatePrivateKey();
  rig.fund({ id: `evm:${privateKeyToAccount(poorKey).address.toLowerCase()}` }, 0);
  const poor = await journey({ key: poorKey });
  ok(poor.payment === "failed" && poor.failed.includes("payments") && !poor.failed.includes("snippets"), `an unfunded wallet fails the payment step (${poor.steps.payments.failures[0]})`);
  ok(pageDecision({ current: readResult({ failed: poor.failed.join(","), payment: poor.payment }), previous: null }) === "page", "and that run pages");

  // A plan over the cap: refused whole, nothing signed or settled.
  const attempts = rig.st.settleAttempts;
  const capped = await journey({ runMaxUsd: 0.004 });
  ok(capped.payment === "failed" && /over the run cap/.test(capped.steps.payments.failures[0] || "") && rig.st.settleAttempts === attempts && Object.keys(capped.legs).length === 0, "a plan over the run cap is refused whole: no leg runs, nothing reaches settlement");

  // No key: nothing bought, the step is skipped, not failed.
  const settledNow = rig.st.settled;
  const nokey = await journey({ key: "" });
  ok(nokey.payment === "skipped" && !nokey.failed.includes("payments") && rig.st.settled === settledNow, "with no key the payment step is skipped and nothing is bought");
  // A key but no installed clients: the payment step fails.
  const noclients = await journey({ payLeg: null });
  ok(noclients.payment === "failed" && /did not install/.test(noclients.steps.payments.failures[0] || ""), "a key with no installed stock clients fails the payment step");

  // A snippet that prints no offer, and one whose tool answers an error.
  const broken = await journey({ key: "", shell: async (script) => (/OFFER=/.test(script) ? { status: 0, out: "" } : { status: 0, out: '402 {"error":"payment required"}' }) });
  ok(broken.failed.includes("snippets") && broken.steps.snippets.failures.length === 2, `a snippet that prints no offer and one whose tool refuses each fail (${broken.steps.snippets.failures.join(" | ")})`);
  const shellRun = await runShell("printf 'x'; echo $AGENT_KEY $BURNER_KEY");
  ok(shellRun.out.trim() === "x", "a snippet runs with nothing of ours in its env");

  // Tool pages that do not render: the page and search steps fail.
  const notFound = await journey({ key: "", observer: stubObserver({ status: 404 }) });
  ok(notFound.failed.includes("search") && notFound.failed.includes("pages") && !notFound.failed.includes("snippets"), "pages that answer 404 fail the page step, and a search whose tools' pages do not render fails the search step");
  // A tool page showing another price than /api/pricing.
  const wrongPrice = await journey({ key: "", observer: stubObserver({ extraText: " Pay $9.99 per call" }) });
  ok(wrongPrice.failed.includes("pages") && wrongPrice.steps.pages.failures.some((f) => /shows \$9\.99/.test(f)), "a tool page showing a price /api/pricing does not list fails the page step");
} finally {
  await rig.stop();
  rmSync(clients, { recursive: true, force: true });
}

// ---- 5. the workflow ------------------------------------------------------------------
{
  const text = readFileSync(join(ROOT, ".github/workflows/buyer-journey.yml"), "utf8");
  const wf = load(text);
  const on = wf.on || wf[true];
  ok(Object.keys(on).sort().join() === "schedule,workflow_dispatch" && on.schedule.length === 1 && /^\d+ \d+ \* \* [0-6]$/.test(on.schedule[0].cron), `weekly cron and dispatch only, never on a push (${JSON.stringify(on.schedule)})`);
  ok(JSON.stringify(wf.permissions) === JSON.stringify({ contents: "read" }), "the workflow's token reads contents only");
  for (const [name, job] of Object.entries(wf.jobs)) ok(Number.isInteger(job["timeout-minutes"]) && job["timeout-minutes"] <= 40, `${name} has a time bound (${job["timeout-minutes"]})`);
  const j = wf.jobs.journey;
  ok(/github\.ref == 'refs\/heads\/main'/.test(j.if) && /github\.ref == 'refs\/heads\/main'/.test(wf.jobs.busy.if), "only a run on main walks the journey");
  ok(JSON.stringify(j.permissions) === JSON.stringify({ contents: "read" }) && !/GH_TOKEN|github\.token/.test(JSON.stringify(j)), "the job that installs packages holds no GitHub token");
  ok(/'bazaar-keepalive'/.test(String(j.concurrency?.group)) && /needs\.busy\.outputs\.busy == 'false'/.test(String(j.concurrency?.group)), "the buying job joins the keep-alive group only while the burner is free");
  const keyed = j.steps.filter((st) => /secrets\./.test(JSON.stringify(st.env || {})));
  ok(keyed.length === 1 && /^node scripts\/buyer-journey\.js$/m.test(keyed[0].run) && !/install/.test(keyed[0].run), "the key is on the journey step only, never an install step");
  ok(/needs\.busy\.outputs\.busy == 'false' && secrets\.BURNER_KEY/.test(keyed[0].env.BURNER_KEY), "the key is passed only while the burner is free");
  ok(keyed[0].env.BUYER_JOURNEY_MAX_USD === "${{ vars.BUYER_JOURNEY_MAX_USD }}", "the run cap reads the repo variable");
  ok(j.steps.every((st) => !/checkout/.test(String(st.uses)) || (st.with?.ref === "main" && st.with?.["persist-credentials"] === false)), "the checkout is main's, without stored credentials");
  const inst = j.steps.find((st) => /buyer-journey\.js install/.test(String(st.run || "")));
  ok(inst && !/secrets\./.test(JSON.stringify(inst)) && inst["continue-on-error"] === true, "the stock clients install with no secret in scope");
  const pg = wf.jobs.page;
  ok(pg.permissions?.issues === "write" && !pg.steps.some((st) => /npm (ci|install)|buyer-journey\.js(?!.*page)/.test(String(st.run || ""))), "the page job writes issues and installs nothing");
  const titles = [...text.matchAll(/^\s*TITLE="([^"]+)"/gm)].map((m) => m[1]);
  ok(titles.length === 1 && titles[0] === "Scheduled check needs review: buyer-journey" && TITLE_RE.test(titles[0]), "one issue under the fixed neutral title");
  ok(/node scripts\/check-issue\.js --title "\$TITLE"/.test(text) && !/gh issue create/.test(text), "the issue is filed through the one opener");
  ok(/buyer-journey-page\.js/.test(text) && /RESULT_FAILED: \$\{\{ needs\.journey\.outputs\.failed \}\}/.test(text), "the decision reads the journey's outputs");
  const lane = readFileSync(join(ROOT, "scripts/ci/lanes/test-paid2.sh"), "utf8");
  ok(/^t node scripts\/test-buyer-journey\.js$/m.test(lane), "this suite runs in a CI lane");
}

console.log(`\n${pass} passed, ${fail} failed`);
assert.equal(fail, 0);
process.exit(0);
