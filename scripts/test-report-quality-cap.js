#!/usr/bin/env node
// The report-quality run's spend cap and its weekly schedule (offline; no
// report is asked for and nothing is spent).
//
//   - the cap (scripts/lib/report-quality-cap.js): a report whose ceiling
//     would take the run past it is not asked for; a report with no known
//     price is not asked for; no cap runs everything, as before;
//   - every graded report's tier holds its upstream spend at or under its
//     list price, so the list price is the bound;
//   - each weekly group in spend.yml fits the workflow's default cap;
//   - the weekly schedule starts report-quality only when the repository
//     variable REPORT_QUALITY_WEEKLY is "on", and never the listing pass; the
//     listing pass's own schedule never starts report-quality.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { maxOf } from "../src/spread-safe.js";
import { ceilingOf, planUnderCap, readCap } from "./lib/report-quality-cap.js";
import { RESEARCH_TIERS } from "../src/tools/research-deep-kit.js";
import { REPORT_TIERS } from "../src/report-tiers.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- the cap's value ---------------------------------------------------------------
ok(readCap(undefined) === null && readCap("") === null && readCap("  ") === null, "no cap given: none");
ok(readCap("3") === 3 && readCap("3.00") === 3 && readCap(" 0.5 ") === 0.5 && readCap("25") === 25, "a USD amount above 0 and at most 25 is the cap");
ok([readCap("0"), readCap("-1"), readCap("abc"), readCap("26"), readCap("1e3"), readCap("3;rm"), readCap("$3")].every((v) => v instanceof Error), "zero, a negative, a word, more than 25 or anything else set stops the run");

// --- the plan ------------------------------------------------------------------------
const exp = (prices) => (slug) => prices[slug] || {};
{
  const subjects = [{ slug: "a" }, { slug: "b" }, { slug: "c" }, { slug: "d" }];
  const prices = { a: { price: 0.6, cap: 0.2 }, b: { price: 0.85, cap: 0.3 }, c: { price: 1.1, cap: 0.4 }, d: {} };
  const all = planUnderCap(subjects, exp(prices), null);
  ok(all.run.length === 4 && all.capped.length === 0, "no cap: every report runs, as before");
  const p = planUnderCap(subjects, exp(prices), 2.55);
  ok(p.run.map((s) => s.slug).join() === "a,b,c" && p.boundUsd === 2.55 && p.capped.length === 1 && p.capped[0].slug === "d" && /no list price/.test(p.capped[0].why), `a cap equal to the sum runs it all (float cents held), a report with no price is left out (${JSON.stringify(p.capped)})`);
  const tight = planUnderCap(subjects, exp(prices), 1.5);
  ok(tight.run.map((s) => s.slug).join() === "a,b" && tight.boundUsd === 1.45 && tight.capped.some((c) => c.slug === "c" && /past the cap of \$1\.50/.test(c.why)), "a report that would take the run past the cap is not asked for");
  const skip = planUnderCap([{ slug: "c" }, { slug: "a" }], exp(prices), 1);
  ok(skip.run.map((s) => s.slug).join() === "a" && skip.capped[0].slug === "c", "a later report that still fits is asked for");
  ok(ceilingOf({ price: 0.6, cap: 0.9 }) === 0.9 && ceilingOf({ price: 0.6, cap: 0.2 }) === 0.6 && ceilingOf({ price: 0.6 }) === 0.6 && ceilingOf({}) === null && ceilingOf({ price: 0 }) === null, "a report's ceiling is its list price, or its tier's upstream cap when that is higher");
}

// --- the real tiers and the workflow's groups ----------------------------------------
const tierOf = (slug) => RESEARCH_TIERS[slug] || REPORT_TIERS[slug] || null;
const expectationsFor = (slug) => { const t = tierOf(slug); return t ? { cap: Number(t.maxUpstreamUsd), price: Number(String(t.price ?? "0").replace("$", "")) } : {}; };
const wfText = readFileSync(new URL("../.github/workflows/spend.yml", import.meta.url), "utf8");
const wf = load(wfText);
const pick = wf.jobs["report-quality"].steps.find((s) => s.id === "pick").run;
const groups = [...pick.matchAll(/^\s*\d\) S="([a-z0-9,-]+)" ;;$/gm)].map((m) => m[1].split(","));
const grade = wf.jobs["report-quality"].steps.find((s) => s.id === "grade");
const defaultCap = readCap((String(grade.env.REPORT_QUALITY_MAX_USD).match(/\|\| '([0-9.]+)'/) || [])[1]);
ok(groups.length === 4 && groups.flat().length === 10 && new Set(groups.flat()).size === 10, `the workflow rotates four groups covering ten reports (${groups.map((g) => g.length).join("+")})`);
ok(groups.flat().every((slug) => { const e = expectationsFor(slug); return e.price > 0 && Number.isFinite(e.cap) && e.cap > 0 && e.cap <= e.price; }), "every graded report has a list price and a tier whose upstream cap is at or under it: the list price bounds what it can cost");
ok(typeof defaultCap === "number" && defaultCap <= 5, `the workflow's default cap is a number, at most 5 (${defaultCap})`);
const bounds = groups.map((g) => planUnderCap(g.map((slug) => ({ slug })), expectationsFor, defaultCap));
ok(bounds.every((b) => b.capped.length === 0) && maxOf(bounds.map((b) => b.boundUsd)) <= defaultCap, `each weekly group fits the default cap by its list prices (bounds ${bounds.map((b) => b.boundUsd.toFixed(2)).join(", ")}; cap ${defaultCap?.toFixed(2)})`);
ok(wfText.includes(`the largest weekly group's list prices sum to ${maxOf(bounds.map((b) => b.boundUsd)).toFixed(2)}`), "the workflow's comment states the largest group's bound as the code computes it");

// --- the schedule's gate ---------------------------------------------------------------
{
  const crons = (wf.on?.schedule || wf.true?.schedule || []).map((s) => s.cron);
  const RQ = "17 5 * * 1", LP = "53 3 * * 3";
  ok(crons.length === 3 && crons.includes(RQ) && crons.includes(LP), `three schedules: the listing pass's, report-quality's and decide-golden's (${crons.join(" | ")})`);
  const rq = String(wf.jobs["report-quality"].if), rqPage = String(wf.jobs["report-quality-page"].if);
  const sched = `(github.event_name == 'schedule' && github.event.schedule == '${RQ}' && vars.REPORT_QUALITY_WEEKLY == 'on')`;
  ok(rq === `inputs.job == 'report-quality' || ${sched}`, "report-quality starts on its dispatch, or on its own schedule only while REPORT_QUALITY_WEEKLY is on");
  ok(rqPage.includes(sched) && rqPage.includes("needs.report-quality.outputs.started == 'true'"), "its issue job follows the same gate and still needs the run to have started");
  ok(wf.jobs["report-quality"].environment === "spending", "the run still waits for the spending approval");
  const lp = String(wf.jobs["listing-pass"].if), lpReport = String(wf.jobs["listing-pass-report"].if);
  ok(lp === `inputs.job == 'listing-pass' || (github.event_name == 'schedule' && github.event.schedule == '${LP}')` && lpReport.includes(`github.event.schedule == '${LP}'`) && !/github\.event_name == 'schedule'\)?\s*$/.test(lp), "the listing pass and its report start on their own schedule only, never on report-quality's");
  const others = Object.entries(wf.jobs).filter(([name, j]) => !["report-quality", "report-quality-page", "listing-pass", "listing-pass-report", "decide-golden", "decide-golden-page"].includes(name) && /schedule/.test(String(j.if || "")) );
  const ungated = Object.entries(wf.jobs).filter(([, j]) => !j.if).map(([n]) => n);
  ok(others.length === 0 && ungated.length === 0, `no other job starts on a schedule, and every job has a gate (${[...others.map(([n]) => n), ...ungated].join(", ") || "none"})`);
}

// --- the audit script uses the cap -----------------------------------------------------
{
  const src = readFileSync(new URL("./report-quality-audit.mjs", import.meta.url), "utf8");
  ok(/const CAP = readCap\(arg\("--max-usd"\) \?\? process\.env\.REPORT_QUALITY_MAX_USD\);/.test(src) && /if \(CAP instanceof Error\) \{[^}]*process\.exit\(2\)/.test(src), "the audit reads its cap from --max-usd or REPORT_QUALITY_MAX_USD and stops on a bad one before any call");
  ok(/const plan = planUnderCap\(selected, expectationsFor, CAP\);\nconst subjects = plan\.run;/.test(src) && src.indexOf("planUnderCap(selected") < src.indexOf("await fetch("), "it asks only for the reports the plan allows, decided before the first call");
  ok(/r\.verdict === "capped"\);/.test(src) && /process\.exit\(thin\.length \|\| broken\.length \? 1 : 0\)/.test(src), "a capped report fails the run, so it never reads as graded");
}
console.log(`\ntest-report-quality-cap: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
