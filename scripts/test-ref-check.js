#!/usr/bin/env node
// The daily referral copies check (scripts/ref-check.js) against a stubbed
// production and a stubbed referral network (facilitator and setup document),
// both on loopback at port 0 (offline):
//   - a healthy run passes inside the read budget, sends our signed marker to
//     production only, reads the slug list from its operator route with the
//     operator token (on that read alone, never to the network), and prints no
//     network host and no payTo address;
//   - the log is public: no printed line, job summary or --out file carries a
//     slug, a slug count or a read count, on a pass and on every failure
//     class (--detail, a local run, prints them);
//   - no operator token, or a refused one: slug-list fails and no /ref is read;
//   - each failure class fails alone, with a control that passes: wrong payTo,
//     price drift from the public route (fixed and quoted), the facilitator
//     missing our kind, the facilitator down, a 5xx on a /ref route, a token
//     not echoed, a pointer home, a status word not ok, no slug list, and a
//     token bound our gate would cut; a new token version is a finding only;
//   - more slugs than the budget: every run stays at 80 reads and two days'
//     windows read every slug;
//   - paging: two failing runs in a row page, a failure after a pass waits, a
//     failure with no readable previous result pages, a pass closes (also
//     through the command line with --state and --out);
//   - the check's copies of the gate's token bound and of the signed marker
//     equal the server's own;
//   - the workflow: daily schedule, never on a push, the fixed title through
//     scripts/check-issue.js, no token and no install in the check job.
//
//   node scripts/test-ref-check.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load as yamlLoad } from "js-yaml";
import {
  runCheck, decide, slugWindow, usdUnits, expectedBaseUnits, usableUrl, heartbeatToken, reportLines, sampleToken, publicResult,
  MAX_READS, LIST_PATH, REFERRAL_TOKEN_MAX_CHARS, KNOWN_TOKEN_VERSION, STATE_MAX_AGE_MS, FAILURE_CLASSES, BASE_USDC, CHECK_NAME,
} from "./ref-check.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const tmp = mkdtempSync(join(tmpdir(), "a402-ref-check-"));
process.on("exit", () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const SPLIT = "0x5b11000000000000000000000000000000000abc"; // stands in for the split contract
const POW = "test-pow-secret-for-ref-check";
const OP = "test-operator-token-for-ref-check-0123456789";

// ---- the stubbed referral network (facilitator and setup document) ----------
const net = {
  seen: [], supported: 200, health: 200, kinds: null, setupStatus: 200, tokenVersion: KNOWN_TOKEN_VERSION, router: SPLIT, extraAttribution: {},
  reset() { Object.assign(this, { seen: [], supported: 200, health: 200, kinds: null, setupStatus: 200, tokenVersion: KNOWN_TOKEN_VERSION, router: SPLIT, extraAttribution: {} }); },
};
const netServer = createServer((req, res) => {
  net.seen.push({ path: req.url, headers: req.headers });
  const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === "/fac/supported") return send(net.supported, net.supported === 200 ? { kinds: net.kinds || [{ extra: { name: "USD Coin", version: "2" }, network: "eip155:8453", scheme: "exact", x402Version: 2 }] } : { error: "down" });
  if (req.url === "/fac/health") return send(net.health, net.health === 200 ? { status: "ok" } : { error: "down" });
  if (req.url === "/.well-known/setup") return send(net.setupStatus, { version: "1", attribution: { required: true, tokenVersion: net.tokenVersion, howTo: "attach the raw token (base64url)", ...net.extraAttribution }, chains: [{ chainId: 8453, splitRouter: net.router }] });
  send(404, { error: "not found" });
});
await new Promise((r) => netServer.listen(0, "127.0.0.1", r));
const NET = `http://127.0.0.1:${netServer.address().port}`;

// ---- the stubbed production ---------------------------------------------------
const FIXED = ["dns", "weather-current", "fx-rate"];
const QUOTED = "edgar-search";
const prod = {
  seen: [], slugs: [...FIXED, QUOTED], unserved: [], payTo: SPLIT, amountFor: {}, twinAmount: "4000", refStatus: {}, dropToken: false, home: false, word: "ok", listStatus: 200,
  reset() { Object.assign(this, { seen: [], slugs: [...FIXED, QUOTED], unserved: [], payTo: SPLIT, amountFor: {}, twinAmount: "4000", refStatus: {}, dropToken: false, home: false, word: "ok", listStatus: 200 }); },
};
const LIST = { dns: "$0.001", "weather-current": "$0.002", "fx-rate": "$0.0015", "edgar-search": "$0.003" };
const prodServer = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  prod.seen.push({ path: url.pathname, headers: req.headers });
  const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/__operator/referral-routes.json") {
    if (req.headers["x-operator-token"] !== OP) return send(404, { error: "not found" });
    return send(prod.listStatus, prod.listStatus === 200 ? { slugs: prod.slugs } : { error: "x" });
  }
  if (url.pathname === "/api/pricing") {
    return send(200, { payment: { premiumUsdByNetwork: { robinhood: 0.001 } }, endpoints: prod.slugs.map((s) => ({ slug: s, method: s === QUOTED ? "GET" : "GET", path: `/api/${s}`, price: LIST[s] || "$0.001", ...(s === QUOTED ? { quoted: true, fromUsd: 0.003 } : {}) })) });
  }
  if (url.pathname === "/api/gateway-status") return send(200, { status: "ok", referralSettlement: { status: prod.word } });
  if (url.pathname === `/api/${QUOTED}`) {
    const offer = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: prod.twinAmount, payTo: "0x" + "ab".repeat(20) }] };
    return send(402, {}, { "payment-required": Buffer.from(JSON.stringify(offer)).toString("base64") });
  }
  const m = /^\/ref\/([a-z0-9-]+)$/.exec(url.pathname);
  if (m && prod.slugs.includes(m[1]) && !prod.unserved.includes(m[1])) {
    const slug = m[1];
    if (prod.refStatus[slug]) return send(prod.refStatus[slug], { error: "boom" });
    const amount = prod.amountFor[slug] ?? (slug === QUOTED ? "4000" : String(usdUnits(LIST[slug] || "$0.001")));
    return send(402, {
      x402Version: 2,
      resource: { url: `http://${req.headers.host}/ref/${slug}`, description: prod.home ? "see /api/pricing for every tool" : "A tool.", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount, payTo: prod.payTo, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2", authorizationType: "ReceiveWithAuthorization", facilitatorUrl: `${NET}/fac`, endpoint: `/ref/${slug}` } }],
      extensions: { attributionToken: prod.dropToken ? "" : String(req.headers["x-referrer-token"] || ""), setup_url: `${NET}/.well-known/setup` },
      ...(slug === QUOTED ? { emptyRequest: { note: "A request with no input runs this tool's published example.", input: { q: "tesla" } } } : {}),
    });
  }
  send(404, { error: "not found" });
});
await new Promise((r) => prodServer.listen(0, "127.0.0.1", r));
const PROD = `http://127.0.0.1:${prodServer.address().port}`;

const run = (over = {}) => runCheck({ target: PROD, pauseMs: 0, powSecret: POW, operatorToken: OP, ...over });
// A slug, a slug count or a read count anywhere in what a public run keeps.
const SLUG_NAMES = [...FIXED, QUOTED, "dns2"];
const leaks = (text, out) => {
  const hits = [];
  for (const sl of [...SLUG_NAMES, ...(out?.slugsTotal > 4 ? ["tool-0"] : [])]) if (text.includes(sl)) hits.push(sl);
  if (/\d+\s*(?:reads?|slugs?)\b|\d+ of \d+|"(?:reads|slugsTotal|slugsRead|failures)"/.test(text)) hits.push("a count");
  return hits;
};
const classes = (out) => [...new Set(out.failures.map((f) => f.class))].sort().join(",");
const fresh = () => { prod.reset(); net.reset(); };

try {
  // ---- helpers ------------------------------------------------------------------
  ok(usdUnits("$0.001") === 1000n && usdUnits("$0.0015") === 1500n && usdUnits("$1") === 1_000_000n && usdUnits("$0.0000001") === null && usdUnits("x") === null, "list prices read as USDC base units, exactly");
  ok(expectedBaseUnits({ price: "$0.001" }, { premiumUsdByNetwork: { base: 0.001 } }) === 2000n && expectedBaseUnits({ price: "$0.001" }, { minPriceUsdByNetwork: { base: 0.005 } }) === 5000n && expectedBaseUnits({ price: "$0.001" }, { premiumUsdByNetwork: { robinhood: 0.5 } }) === 1000n, "Base's premium and floor apply; another chain's do not");
  ok(usableUrl("https://a.example/x") && usableUrl("http://127.0.0.1:9/x") && !usableUrl("http://a.example/x") && !usableUrl("https://u:p@a.example/") && !usableUrl("ftp://a.example/"), "only https (or loopback http) addresses with no credentials are read");
  const tok = sampleToken();
  ok(/^[A-Za-z0-9_-]+$/.test(tok) && tok.length > 100 && tok.length < REFERRAL_TOKEN_MAX_CHARS, `the sample token is base64url of the network's shape, under the gate's bound (${tok.length})`);

  // The check's copies equal the server's own.
  // src/pow.js reads POW_SECRET once, at its first import: set it before any src/ module loads.
  process.env.POW_SECRET = POW;
  const pow = await import("../src/pow.js");
  const gate = await import("../src/referral-gate.js");
  ok(gate.REFERRAL_TOKEN_MAX_CHARS === REFERRAL_TOKEN_MAX_CHARS, `the check's token bound is the gate's (${gate.REFERRAL_TOKEN_MAX_CHARS})`);
  ok(gate.REFERRAL_NETWORK === "eip155:8453" && String(gate.REFERRAL_ASSET).toLowerCase() === BASE_USDC, "the check's network and asset are the gate's");
  const t0 = Date.UTC(2026, 11, 14, 10, 23, 30);
  ok(pow.verifyHeartbeatToken(heartbeatToken(POW, t0), t0) && !pow.verifyHeartbeatToken(heartbeatToken("other", t0), t0), "the check's marker is one the server verifies (and a marker under another secret is not)");

  // ---- a healthy run ----------------------------------------------------------------
  fresh();
  const good = await run();
  ok(good.result === "pass" && good.failures.length === 0 && good.slugsRead === 4 && good.slugsTotal === 4, `CONTROL: a healthy production and network pass (${classes(good) || "no failures"}; ${good.slugsRead} of ${good.slugsTotal} slugs)`);
  ok(good.reads === 3 + 4 + 1 + 3 && good.reads <= MAX_READS, `reads: the three lists, one per slug, the quoted slug's public route and the network's three (${good.reads})`);
  ok(good.tokenVersion === KNOWN_TOKEN_VERSION && good.findings.length === 0, "the setup document's token version is recorded; the known one is no finding");
  ok(prod.seen.every((s) => s.headers["x-heartbeat-token"]) && net.seen.length === 3 && net.seen.every((s) => !s.headers["x-heartbeat-token"] && !s.headers["x-referrer-token"]), "every read of production carries our signed marker; no read of the network carries it or the token");
  ok(prod.seen.filter((s) => s.path.startsWith("/ref/")).every((s) => typeof s.headers["x-referrer-token"] === "string" && s.headers["x-referrer-token"].length > 100), "each /ref read sends an attribution token");
  const printed = reportLines(good, "close").join("\n");
  ok(!printed.includes(NET.replace("http://", "")) && !printed.toLowerCase().includes(SPLIT) && /referral copies: pass/.test(printed), "the printed lines name no network host and no payTo address");
  ok(LIST_PATH === "/__operator/referral-routes.json", `the list is read from its operator route (${LIST_PATH})`);
  const listReads = prod.seen.filter((s) => s.path === LIST_PATH);
  ok(listReads.length === 1 && listReads[0].headers["x-operator-token"] === OP && prod.seen.filter((s) => s.headers["x-operator-token"]).length === 1 && net.seen.every((s) => !s.headers["x-operator-token"]), "the operator token goes on the list read alone, never on another read and never to the network");
  ok(leaks(printed, good).length === 0 && leaks(JSON.stringify(publicResult(good, "close")), good).length === 0, `a pass prints and keeps no slug and no count (${leaks(printed, good).join(", ") || "none"})`);
  const detailed = reportLines(good, "close", { detail: true }).join("\n");
  ok(/4 of 4 slugs/.test(detailed), "CONTROL: --detail (a local run) prints the counts the public lines leave out");
  // No operator token, or the wrong one: the list is not read, nothing under /ref is.
  for (const [label, token] of [["no operator token", ""], ["a refused operator token", "wrong-token"]]) {
    fresh();
    const out = await run({ operatorToken: token });
    ok(out.result === "fail" && classes(out).startsWith("slug-list") && !prod.seen.some((s) => s.path.startsWith("/ref/")) && (token ? prod.seen.some((s) => s.path === LIST_PATH) : !prod.seen.some((s) => s.path === LIST_PATH)), `${label}: slug-list fails and no /ref is read (${classes(out)})`);
  }

  // ---- each failure class, alone ------------------------------------------------------
  const cases = [
    ["wrong-payto", () => { prod.payTo = "0x" + "12".repeat(20); }],
    ["price-drift", () => { prod.amountFor["weather-current"] = "2001"; }],
    ["price-drift", () => { prod.twinAmount = "4500"; }],
    ["facilitator-kind", () => { net.kinds = [{ network: "eip155:8453", scheme: "exact", x402Version: 1 }, { network: "eip155:137", scheme: "exact", x402Version: 2 }]; }],
    ["facilitator-down", () => { net.supported = 503; }],
    ["facilitator-down", () => { net.health = 503; }],
    ["ref-5xx", () => { prod.refStatus["fx-rate"] = 502; }],
    ["ref-status", () => { prod.refStatus.dns = 404; }],
    ["token-dropped", () => { prod.dropToken = true; }],
    ["points-home", () => { prod.home = true; }],
    ["status-word", () => { prod.word = "attention"; }],
    ["setup-doc", () => { net.setupStatus = 503; }],
    ["token-bound", () => { net.extraAttribution = { maxTokenChars: REFERRAL_TOKEN_MAX_CHARS + 1 }; }],
  ];
  for (const [want, set] of cases) {
    fresh(); set();
    const out = await run();
    ok(out.result === "fail" && classes(out) === want, `${want}: fails with that class alone (${classes(out)}${out.failures[0] ? `: ${out.failures[0].detail}` : ""})`);
    ok(!reportLines(out).join("\n").includes(NET.replace("http://", "")), `${want}: the printed lines name no network host`);
    const lines = reportLines(out, "page").join("\n");
    ok(leaks(lines, out).length === 0 && leaks(JSON.stringify(publicResult(out, "page")), out).length === 0 && lines.includes(`FAIL ${want}`), `${want}: the printed lines and kept result name the class and no slug or count (${leaks(lines, out).join(", ") || "none"})`);
  }
  // Controls just inside each rule.
  fresh(); net.extraAttribution = { maxTokenChars: REFERRAL_TOKEN_MAX_CHARS };
  ok((await run()).result === "pass", "CONTROL: a stated token bound equal to the gate's passes");
  fresh(); net.kinds = [{ network: "eip155:8453", scheme: "exact", x402Version: 2, extra: { kind: "charge" } }];
  ok((await run()).result === "pass", "CONTROL: any exact Base kind at x402Version 2 is our kind");
  fresh(); prod.payTo = SPLIT.toUpperCase().replace("0X", "0x");
  ok((await run()).result === "pass", "CONTROL: a payTo in another letter case is the same address");
  fresh();
  ok((await run({ payTo: "0x" + "12".repeat(20) })).failures.some((f) => f.class === "wrong-payto") && (await run({ payTo: SPLIT })).result === "pass", "a configured payTo (REF_CHECK_PAY_TO) is held too, and its control passes");
  // A new token version is a finding for the log, never a failure.
  fresh(); net.tokenVersion = 5;
  const v5 = await run();
  ok(v5.result === "pass" && v5.tokenVersion === 5 && v5.findings.some((f) => /token version 5/.test(f)), `a new attribution token version is a finding, not a failure (${v5.findings.join("; ")})`);
  // No slug list: the check fails and reads no /ref route.
  fresh(); prod.listStatus = 404;
  const none = await run();
  ok(none.result === "fail" && none.failures.some((f) => f.class === "slug-list") && !prod.seen.some((s) => s.path.startsWith("/ref/")), "no slug list (the gate unmounted answers 404) fails slug-list");
  fresh(); prod.slugs = [...FIXED, QUOTED, "dns2"]; prod.unserved = ["dns2"];
  const offList = await run();
  ok(offList.failures.some((f) => f.class === "ref-status" && /dns2/.test(f.detail)), "a listed slug the gate does not serve fails");
  ok(leaks(reportLines(offList, "page").join("\n"), offList).length === 0 && /dns2/.test(reportLines(offList, "page", { detail: true }).join("\n")), "its slug is in --detail only, never in the public lines");

  // ---- the read budget ------------------------------------------------------------------
  fresh(); prod.slugs = Array.from({ length: 120 }, (_, i) => `tool-${String(i).padStart(3, "0")}`);
  const day1 = await run({ nowMs: Date.UTC(2026, 11, 14) });
  const seen1 = new Set(prod.seen.filter((s) => s.path.startsWith("/ref/")).map((s) => s.path));
  prod.seen = [];
  const day2 = await run({ nowMs: Date.UTC(2026, 11, 15) });
  const seen2 = new Set(prod.seen.filter((s) => s.path.startsWith("/ref/")).map((s) => s.path));
  ok(day1.reads <= MAX_READS && day2.reads <= MAX_READS && day1.slugsRead === MAX_READS - 6, `120 slugs: each run stays at ${MAX_READS} reads (${day1.reads}, ${day2.reads}) and reads ${day1.slugsRead}`);
  ok(new Set([...seen1, ...seen2]).size === 120, `two days' windows read every slug (${new Set([...seen1, ...seen2]).size})`);
  ok(leaks(reportLines(day1, "close").join("\n"), day1).length === 0, "120 slugs: the public lines carry no slug and no count");
  ok(slugWindow(["a", "b", "c"], 10).join() === "a,b,c" && slugWindow([], 10).length === 0 && slugWindow(["a", "b"], 3, () => 2, 0).join() === "a", "the window reads every slug that fits, by its cost");

  // ---- paging: two failing runs in a row ----------------------------------------------------
  const now = Date.UTC(2026, 11, 14);
  ok(decide("pass", null, now) === "close" && decide("pass", { result: "fail", at: now - 1000 }, now) === "close", "a pass closes");
  ok(decide("fail", { result: "fail", at: now - 86_400_000 }, now) === "page", "a failure after a failure pages");
  ok(decide("fail", { result: "pass", at: now - 86_400_000 }, now) === "wait", "a failure after a pass waits");
  ok(decide("fail", null, now) === "page" && decide("fail", { result: "x", at: now }, now) === "page" && decide("fail", { result: "pass", at: now - STATE_MAX_AGE_MS - 1 }, now) === "page" && decide("fail", { result: "pass", at: now + 60_000 }, now) === "page", "a failure with no readable, current previous result pages (fail closed)");

  // The command line, as the workflow runs it.
  const state = join(tmp, "state.json");
  const outDir = join(tmp, "out");
  // Asynchronous: the stubs answer from this process while the child runs.
  const cli = (env = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./ref-check.js", import.meta.url)), "--state", state, "--out", outDir], { env: { PATH: process.env.PATH, REF_CHECK_TARGET: PROD, POW_SECRET: "", AGENT402_OPERATOR_TOKEN: OP, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    const kill = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (status) => { clearTimeout(kill); resolve({ status, stdout }); });
  });
  fresh(); writeFileSync(state, JSON.stringify({ result: "pass", at: Date.now() - 3600_000 }));
  prod.word = "attention"; prod.refStatus.dns = 404;
  const first = await cli();
  ok(first.status === 1 && readFileSync(join(outDir, "decision.txt"), "utf8") === "wait" && JSON.parse(readFileSync(state, "utf8")).result === "fail", `the command line: a first failure after a pass waits and records the failure (exit ${first.status})`);
  const second = await cli();
  ok(second.status === 1 && readFileSync(join(outDir, "decision.txt"), "utf8") === "page" && /FAIL status-word/.test(second.stdout) && /FAIL ref-status/.test(second.stdout) && /status-word/.test(readFileSync(join(outDir, "summary.md"), "utf8")), "the second failure in a row pages, and the log and summary name the classes");
  {
    const kept = ["summary.md", "result.json", "decision.txt"].map((f) => readFileSync(join(outDir, f), "utf8")).join("\n");
    const failed = { slugsTotal: 4 };
    ok(leaks(second.stdout, failed).length === 0 && leaks(kept, failed).length === 0, `the command line's log, summary and --out files carry no slug and no count on a failing run (${[...leaks(second.stdout, failed), ...leaks(kept, failed)].join(", ") || "none"})`);
  }
  prod.word = "ok"; delete prod.refStatus.dns;
  const third = await cli();
  ok(third.status === 0 && readFileSync(join(outDir, "decision.txt"), "utf8") === "close" && JSON.parse(readFileSync(state, "utf8")).result === "pass", "a pass closes and records the pass");
  ok(!/127\.0\.0\.1:\d+\/fac|setup/.test(third.stdout) && !third.stdout.toLowerCase().includes(SPLIT), "the command line prints no network address and no payTo");

  // ---- the workflow ----------------------------------------------------------------------------
  const wfText = readFileSync(fileURLToPath(new URL("../.github/workflows/ref-check.yml", import.meta.url)), "utf8");
  const wf = yamlLoad(wfText);
  const on = wf.on || wf[true];
  ok(on && Array.isArray(on.schedule) && /^\d+ \d+ \* \* \*$/.test(on.schedule[0]?.cron || "") && !("push" in on) && !("pull_request" in on), "the workflow runs daily on a schedule (and by dispatch), never on a push");
  const checkJob = wf.jobs?.check, pageJob = wf.jobs?.page;
  ok(checkJob && pageJob && !checkJob.permissions && wf.permissions?.contents === "read" && Object.keys(wf.permissions).length === 1 && pageJob.permissions?.issues === "write", "the check job holds no issue scope; only the page job does");
  ok(!/npm (ci|install)|pip install|apt-get/.test(JSON.stringify(checkJob.steps)) && !/GH_TOKEN|github\.token/.test(JSON.stringify(checkJob.steps)), "the check job installs nothing and holds no GitHub token");
  ok(checkJob["timeout-minutes"] && pageJob["timeout-minutes"], "every job has a time bound");
  ok(wfText.includes(`TITLE="Scheduled check needs review: ${CHECK_NAME}"`) && /node scripts\/check-issue\.js --title "\$TITLE"/.test(wfText) && !/gh issue create|gh issue reopen/.test(wfText), "the issue goes through scripts/check-issue.js under the fixed title");
  ok(/node scripts\/ref-check\.js --state \.ref-check-state\.json --out "\$OUT"/.test(wfText) && /restore-keys: ref-check-state-/.test(wfText), "the check keeps the previous run's result in the Actions cache");
  {
    const steps = checkJob.steps || [];
    const runStep = steps.find((st) => /node scripts\/ref-check\.js/.test(st.run || ""));
    ok(runStep && runStep.env?.AGENT402_OPERATOR_TOKEN === "${{ secrets.OPERATOR_TOKEN_REF_CHECK || secrets.AGENT402_OPERATOR_TOKEN }}" && steps.filter((st) => JSON.stringify(st).includes("AGENT402_OPERATOR_TOKEN")).length === 1 && !JSON.stringify(checkJob.env || {}).includes("OPERATOR") && !JSON.stringify(pageJob).includes("OPERATOR"), "the operator token is on the check step alone (no job or workflow scope, not in the page job)");
    ok(!steps.some((st) => /--detail/.test(st.run || "")), "the workflow never runs the check with --detail (its log is public)");
    ok(!/upload-artifact/.test(wfText), "the workflow uploads no artifact of the run");
  }
  const titles = await import("../workers/status-probe/src/previous-issue-titles.js");
  const map = titles.PREVIOUS_TITLES || {};
  ok(Object.prototype.hasOwnProperty.call(map, CHECK_NAME), "the check is in the previous-titles list");
  ok(Object.keys(FAILURE_CLASSES).length >= 12, "every failure class is described");
} finally {
  await new Promise((r) => prodServer.close(r));
  await new Promise((r) => netServer.close(r));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
