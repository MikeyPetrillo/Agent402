#!/usr/bin/env node
// The weekly outside graders read (scripts/outside-graders.js) and its
// workflow, offline with a stubbed fetch: a new warn or fail pages, an
// unchanged answer does not, a dropped score pages, an unreadable grader is
// "not measured" and pages only on the third run in a row, a first read is a
// baseline, the per-host and per-run read budget is respected, and the
// workflow is scheduled, never on a push, bounded and least-privilege.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { run, parseGraders, itemsFromJson, itemsFromText, itemsOf, letterScore, PER_HOST_READS, TOTAL_READS } from "./outside-graders.js";
import { createBudget, boundedGet } from "./lib/weekly-read.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const quiet = () => {};

// A stub fetch serving fixed bodies by URL, counting every request it sees.
const stub = (routes) => {
  const seen = [];
  const f = async (url) => {
    seen.push(url);
    const r = routes[url];
    if (r === undefined) return new Response("nope", { status: 404 });
    if (r instanceof Error) throw r;
    if (typeof r === "number") return new Response("", { status: r });
    const body = typeof r === "string" ? r : JSON.stringify(r);
    return new Response(body, { status: 200, headers: { "content-type": typeof r === "string" ? "text/html" : "application/json" } });
  };
  f.seen = seen;
  return f;
};
const G1 = "https://grader-one.example/api/report?host=ours";
const G2 = "https://grader-two.example/listing/ours";
const RAW = JSON.stringify([{ label: "g1", url: G1, select: "report" }, { label: "g2", url: G2 }]);
const g1Body = (checks, score = 92) => ({ report: { score, checks: checks.map(([id, status]) => ({ id, status })) } });
const g2Page = (rows) => `<html><head><style>.x{}</style><script>var FAIL=1</script></head><body><table>${rows.map(([n, v]) => `<tr><td>${n}</td><td>${v}</td></tr>`).join("")}</table><p>Trust score: 80</p></body></html>`;

// ---- parsing -----------------------------------------------------------------
{
  ok(parseGraders("").graders.length === 0 && parseGraders(undefined).graders.length === 0, "an unset list reads as no graders");
  ok(parseGraders("{nope").error && parseGraders("{}").error, "a list that is not a JSON array is an error");
  ok(parseGraders(JSON.stringify([{ label: "g1", url: "http://x.example/" }])).error, "a plain http address is refused");
  ok(parseGraders(JSON.stringify([{ label: "g1", url: G1 }, { label: "g1", url: G2 }])).error, "a repeated label is refused");
  ok(parseGraders(JSON.stringify([{ label: "Bad Label", url: G1 }])).error, "a malformed label is refused");
  ok(parseGraders(RAW).graders.length === 2, "a good list parses");
  const items = itemsFromJson(g1Body([["eip712", "PASS"], ["output-decl", "warn"]]), "report");
  ok(items[".checks[eip712].status"]?.v === 0 && items[".checks[output-decl].status"]?.v === 1 && items[".score"]?.s === 92, `JSON items are keyed by the check's name, not its index (${Object.keys(items).join(", ")})`);
  const map = itemsFromJson({ checks: { a: "FAIL", b: "ok" }, grade: "B+", valid: false });
  ok(map[".checks.a"]?.v === 2 && map[".checks.b"]?.v === 0 && map[".grade"]?.s === letterScore("B+") && map[".valid"]?.v === 2, "a map of verdicts, a letter grade and a false validity flag are read");
  ok(letterScore("A") > letterScore("A-") && letterScore("A-") > letterScore("B+") && letterScore("Q") === null, "letter grades order A above A- above B+");
  const t = itemsFromText(g2Page([["Payment header", "PASS"], ["Output schema", "WARN"]]));
  ok(t["text:Payment header"]?.v === 0 && t["text:Output schema"]?.v === 1, `page rows read as label and level (${Object.keys(t).join(", ")})`);
  ok(!Object.keys(t).some((k) => /var/.test(k)), "script text is not read as a verdict");
  ok(Object.values(t).some((v) => v.s === 80), "a labeled score on a page is read");
  ok(Object.keys(itemsFromText("<p>we pass the salt and fail to warn</p>")).length === 0, "lower-case prose is not a verdict");
  ok(itemsOf({ text: '{"checks":{"x":"fail"}}', contentType: "text/plain" })[".checks.x"]?.v === 2, "a JSON body served as text is read as JSON");
}

// ---- budget -------------------------------------------------------------------
{
  const b = createBudget({ perHost: 2, total: 3 });
  ok(b.take("https://a.example/1") && b.take("https://a.example/2") && !b.take("https://a.example/3"), "a host gets at most its per-host reads");
  ok(b.take("https://b.example/1") && !b.take("https://c.example/1"), "the run stops at its total");
  const f = stub({ "https://a.example/x": { ok: 1 } });
  const bb = createBudget({ perHost: 1, total: 5 });
  const r1 = await boundedGet("https://a.example/x", { budget: bb, fetchImpl: f });
  const r2 = await boundedGet("https://a.example/x", { budget: bb, fetchImpl: f });
  ok(r1.ok && !r2.ok && r2.reason === "budget" && f.seen.length === 1, "a read the budget refuses is never sent");
  const big = await boundedGet("https://a.example/x", { fetchImpl: async () => new Response("x".repeat(5000)), maxBytes: 1000 });
  ok(!big.ok && big.reason === "too-large", "an answer over the byte cap is not read");
  const moved = await boundedGet("https://a.example/x", { fetchImpl: async () => new Response("", { status: 301, headers: { location: "https://elsewhere.example/" } }) });
  ok(!moved.ok && moved.reason === "http-301", "a redirect is not followed");
  const down = await boundedGet("https://a.example/x", { fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  ok(!down.ok && down.reason === "network", "a network failure is a reason, never a throw");
  // A list of many graders on one host: no more than PER_HOST_READS requests reach it, and no more than TOTAL_READS in all.
  const many = JSON.stringify(Array.from({ length: 15 }, (_, i) => ({ label: `m${i}`, url: `https://same-host.example/r/${i}` })));
  const f2 = stub(Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`https://same-host.example/r/${i}`, { checks: { a: "pass" } }])));
  const res = await run({ raw: many, previous: null, fetchImpl: f2, log: quiet });
  ok(f2.seen.length === PER_HOST_READS, `fifteen graders on one host send ${PER_HOST_READS} requests (sent ${f2.seen.length})`);
  ok(res.decision === "none", "graders the budget left unread do not close the issue and do not page on the first run");
  ok(TOTAL_READS <= 20 && PER_HOST_READS <= 2, "the budget stays strict");
}

// ---- the paging decisions ------------------------------------------------------
{
  const day = 7 * 24 * 3600_000;
  const base = stub({ [G1]: g1Body([["eip712", "pass"], ["output-decl", "warn"]]), [G2]: g2Page([["Payment header", "PASS"]]) });
  const r0 = await run({ raw: RAW, previous: null, fetchImpl: base, now: 1, log: quiet });
  ok(r0.decision === "none" && r0.findings.length === 0 && r0.baseline.length === 2, "a first read is a baseline: an existing warn does not page");
  const r1 = await run({ raw: RAW, previous: r0.state, fetchImpl: base, now: 1 + day, log: quiet });
  ok(r1.decision === "none" && r1.findings.length === 0, "an unchanged answer does not page (and a known warn keeps the issue from closing)");
  const newWarn = stub({ [G1]: g1Body([["eip712", "pass"], ["output-decl", "warn"]]), [G2]: g2Page([["Payment header", "PASS"], ["Discovery", "CAUTION"]]) });
  const r2 = await run({ raw: RAW, previous: r1.state, fetchImpl: newWarn, now: 1 + 2 * day, log: quiet });
  ok(r2.decision === "page" && r2.findings.length === 1 && r2.findings[0].kind === "new warn", `a new warn pages (${JSON.stringify(r2.findings)})`);
  const r3 = await run({ raw: RAW, previous: r2.state, fetchImpl: newWarn, now: 1 + 3 * day, log: quiet });
  ok(r3.decision === "none", "the same warn the next week does not page again");
  const worse = stub({ [G1]: g1Body([["eip712", "fail"], ["output-decl", "warn"]]), [G2]: g2Page([["Payment header", "PASS"], ["Discovery", "CAUTION"]]) });
  const r4 = await run({ raw: RAW, previous: r3.state, fetchImpl: worse, now: 1 + 4 * day, log: quiet });
  ok(r4.decision === "page" && r4.findings.some((f) => f.kind === "pass to fail"), "a check that went from pass to fail pages");
  const drop = stub({ [G1]: g1Body([["eip712", "fail"], ["output-decl", "warn"]], 70), [G2]: g2Page([["Payment header", "PASS"], ["Discovery", "CAUTION"]]) });
  const r5 = await run({ raw: RAW, previous: r4.state, fetchImpl: drop, now: 1 + 5 * day, log: quiet });
  ok(r5.decision === "page" && r5.findings.length === 1 && /^score 92 to 70$/.test(r5.findings[0].kind), "a score that dropped pages");
  const rise = stub({ [G1]: g1Body([["eip712", "fail"], ["output-decl", "warn"]], 99), [G2]: g2Page([["Payment header", "PASS"], ["Discovery", "CAUTION"]]) });
  ok((await run({ raw: RAW, previous: r5.state, fetchImpl: rise, now: 1 + 6 * day, log: quiet })).decision === "none", "a score that rose does not page");
  const clean = stub({ [G1]: g1Body([["eip712", "pass"], ["output-decl", "pass"]], 99), [G2]: g2Page([["Payment header", "PASS"]]) });
  ok((await run({ raw: RAW, previous: r5.state, fetchImpl: clean, now: 1 + 6 * day, log: quiet })).decision === "close", "every grader measured with nothing at warn or fail closes");

  // Unreadable: not measured, the items carried forward, the third run in a row pages.
  const g2down = stub({ [G1]: g1Body([["eip712", "pass"], ["output-decl", "pass"]], 99), [G2]: 503 });
  const u1 = await run({ raw: RAW, previous: r1.state, fetchImpl: g2down, now: 10, log: quiet });
  ok(u1.decision === "none" && u1.unread === 1 && u1.state.graders.g2.unread === 1, "one unreadable run is not measured and does not page");
  ok(Object.keys(u1.state.graders.g2.items).length > 0, "an unreadable grader keeps its last items for the next comparison");
  const u2 = await run({ raw: RAW, previous: u1.state, fetchImpl: g2down, now: 11, log: quiet });
  ok(u2.decision === "none" && u2.state.graders.g2.unread === 2, "two in a row do not page");
  const u3 = await run({ raw: RAW, previous: u2.state, fetchImpl: g2down, now: 12, log: quiet });
  ok(u3.decision === "page" && u3.findings.length === 0, "the third unreadable run in a row pages");
  const back = await run({ raw: RAW, previous: u3.state, fetchImpl: stub({ [G1]: g1Body([["eip712", "pass"], ["output-decl", "pass"]], 99), [G2]: g2Page([["Payment header", "PASS"]]) }), now: 13, log: quiet });
  ok(back.state.graders.g2.unread === 0 && back.decision === "close", "a grader read again resets its count and compares with its last items (no baseline reset)");
  const empty = stub({ [G1]: g1Body([["eip712", "pass"]]), [G2]: "<html><body>Maintenance</body></html>" });
  const e1 = await run({ raw: RAW, previous: r1.state, fetchImpl: empty, now: 14, log: quiet });
  ok(e1.state.graders.g2.unread === 1 && e1.decision === "none", "an answer with no verdict items is not measured, not a clean read");

  // A grader whose address changed starts a new baseline.
  const moved = JSON.stringify([{ label: "g1", url: G1, select: "report" }, { label: "g2", url: "https://grader-two.example/v2/ours" }]);
  const mv = await run({ raw: moved, previous: r1.state, fetchImpl: stub({ [G1]: g1Body([["eip712", "pass"], ["output-decl", "warn"]]), "https://grader-two.example/v2/ours": g2Page([["New check", "FAIL"]]) }), now: 15, log: quiet });
  ok(mv.decision === "none" && mv.baseline.includes("g2"), "a changed address is a baseline, not a page");

  // A broken list pages; an unset one reads nothing.
  const f0 = stub({});
  ok((await run({ raw: "[not json", previous: null, fetchImpl: f0, log: quiet })).decision === "page" && f0.seen.length === 0, "an unparseable grader list pages and reads nothing");
  ok((await run({ raw: "", previous: null, fetchImpl: f0, log: quiet })).decision === "unchecked" && f0.seen.length === 0, "an unset grader list reads nothing and pages nothing");
  // No grader address or label reaches the decision file; the state holds no address.
  ok(!JSON.stringify(r5.state).includes("grader-one.example"), "the kept state holds no grader address");
}

// ---- the command line: writes the decision and the state -------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "outside-graders-"));
  try {
    const r = spawnSync(process.execPath, ["scripts/outside-graders.js", "--state", join(dir, "s/state.json"), "--out", join(dir, "out")], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, OUTSIDE_GRADERS_JSON: "[broken" }, encoding: "utf8", timeout: 30_000 });
    ok(r.status === 0 && readFileSync(join(dir, "out/decision.txt"), "utf8").trim() === "page", `the command writes its decision (status ${r.status}, ${String(r.stderr).slice(0, 200)})`);
    const r2 = spawnSync(process.execPath, ["scripts/outside-graders.js", "--state", join(dir, "s2/state.json"), "--out", join(dir, "out2")], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, OUTSIDE_GRADERS_JSON: "" }, encoding: "utf8", timeout: 30_000 });
    ok(r2.status === 0 && readFileSync(join(dir, "out2/decision.txt"), "utf8").trim() === "unchecked" && !existsSync(join(dir, "s2/state.json")), "unset: decision unchecked, no state written");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- the workflow ------------------------------------------------------------------
{
  const text = readFileSync(new URL("../.github/workflows/outside-graders.yml", import.meta.url), "utf8");
  const wf = load(text);
  ok(Array.isArray(wf.on?.schedule) && wf.on.schedule.length === 1 && !("push" in wf.on) && !("pull_request" in wf.on), "outside-graders.yml runs on a schedule (and by hand), never on a push");
  ok(wf.permissions?.contents === "read" && wf.permissions?.issues === "write" && Object.keys(wf.permissions).length === 2, "least privilege: contents read, issues write");
  const job = wf.jobs?.read;
  ok(job?.["timeout-minutes"] > 0 && job["timeout-minutes"] <= 15, "the job has a timeout");
  ok(job?.env?.TITLE === "Scheduled check needs review: outside-graders", "the issue title is the fixed neutral one");
  ok(!job.steps.some((s) => /npm (ci|install)/.test(String(s.run || ""))), "no package is installed: the script imports only node built-ins");
  const readStep = job.steps.find((s) => s.id === "read");
  ok(readStep?.env?.OUTSIDE_GRADERS_JSON === "${{ secrets.OUTSIDE_GRADERS_JSON }}" && job.steps.filter((s) => JSON.stringify(s).includes("OUTSIDE_GRADERS_JSON")).length === 1, "the grader list reaches the read step only");
  ok(!/GH_TOKEN/.test(JSON.stringify(readStep)), "the read step holds no GitHub token");
  {
    // The last step, run as the runner runs it: only a run that read nothing fails.
    const last = job.steps.at(-1), dir = mkdtempSync(join(tmpdir(), "outside-graders-last-"));
    const said = (word) => { mkdirSync(join(dir, "out"), { recursive: true }); writeFileSync(join(dir, "out/decision.txt"), `${word}\n`); return spawnSync("bash", ["-e", "-c", last.run], { cwd: dir, env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary") }, encoding: "utf8", timeout: 30_000 }); };
    try {
      const un = said("unchecked");
      ok(un.status === 1 && /Not checked/.test(un.stdout) && /Not checked/.test(readFileSync(join(dir, "summary"), "utf8")) && ["none", "page", "close"].every((w) => said(w).status === 0) && /always\(\)/.test(last.if), "a run that read nothing ends as failed, titled Not checked; every other decision ends as before");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const src = readFileSync(new URL("./outside-graders.js", import.meta.url), "utf8");
  ok(!/^import .* from "(?!node:|\.\/)/m.test(src) && !/^import .* from "(?!node:)/m.test(readFileSync(new URL("./lib/weekly-read.js", import.meta.url), "utf8")), "the script and its helper import node built-ins and local files only");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
