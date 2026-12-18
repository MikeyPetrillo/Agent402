#!/usr/bin/env node
// The catch-up for scheduled checks GitHub does not start (offline):
//   1. the table names every workflow with a schedule, and only those; each one
//      it starts takes the dispatch inputs the table sends;
//   2. a check past its window is started once, one inside it is left, a run
//      that never did the check does not count, and one that stays without a run
//      is paged;
//   3. over seven days in which GitHub starts 1 of 7 daily runs, the check still
//      runs every day;
//   4. the workflow rides other workflows' completions, and a dispatched run
//      does a schedule's work wherever the event name decides;
//   5. the status Worker pages when the catch-up itself stops.
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load as yamlLoad } from "js-yaml";
import { loadTable, lastRunMs, judgeCheck, runAll, checkName, tickedRecently } from "./scheduled-checks.js";
import { judge, catchUpVerdict, readCatchUp, CATCH_UP_TITLE, CATCH_UP_MAX_AGE_MS } from "../workers/status-probe/src/index.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = new URL("../.github/workflows/", import.meta.url);
const text = (f) => readFileSync(new URL(f, DIR), "utf8");
const on = (wf) => wf?.on ?? wf?.true;
const all = new Map(readdirSync(DIR).filter((f) => f.endsWith(".yml")).map((f) => [f, yamlLoad(text(f))]));
const scheduled = [...all].filter(([, wf]) => on(wf)?.schedule).map(([f]) => f);
const table = loadTable();
const H = 3_600_000, NOW = Date.parse("2026-12-17T12:00:00Z");

// 1. The table
const inTable = new Set(table.checks.map((c) => c.file));
const missing = scheduled.filter((f) => !inTable.has(f)), extra = [...inTable].filter((f) => !scheduled.includes(f));
ok(scheduled.length >= 40 && !missing.length && !extra.length, `every workflow with a schedule is in scripts/scheduled-checks.json, and nothing else (${scheduled.length}; missing ${missing.join(", ") || "none"}; extra ${extra.join(", ") || "none"})`);
for (const c of table.checks) {
  const w = on(all.get(c.file));
  if (!(Number(c.windowHours) > 0)) ok(false, `${checkName(c)} has a window`);
  if (c.startable === false) { if (!c.why) ok(false, `${checkName(c)} is never started and says why`); continue; }
  const takes = w && "workflow_dispatch" in w;
  const inputs = w?.workflow_dispatch?.inputs || {};
  const unknown = Object.keys(c.inputs || {}).filter((k) => !(k in inputs));
  const required = Object.entries(inputs).filter(([k, v]) => v.required && !(k in (c.inputs || {}))).map(([k]) => k);
  if (!takes || unknown.length || required.length) ok(false, `${checkName(c)} can be started as the table says (dispatch ${!!takes}, unknown ${unknown}, required ${required})`);
}
ok(Object.values(all.get("spend.yml").jobs).every((j) => !j.environment || j.environment === "spending") && table.checks.find((c) => c.file === "spend.yml").startable === false, "the workflow that waits for the spending approval is never started here");
const groupOf = (wf) => [wf, ...Object.values(wf.jobs)].map((x) => x?.concurrency?.group ?? x?.concurrency).filter((x) => typeof x === "string" && !x.includes("${{"));
for (const c of table.checks.filter((x) => x.startable !== false)) {
  const shared = groupOf(all.get(c.file)).filter((x) => scheduled.some((f) => f !== c.file && groupOf(all.get(f)).includes(x)) || table.checks.filter((o) => o.file === c.file).length > 1);
  if (shared.length && c.group !== shared[0]) ok(false, `${checkName(c)} names the concurrency group it shares (${shared[0]})`);
}
// A workflow whose steps read the event name does the schedule's work on the `scheduled` input.
const reads = scheduled.filter((f) => /event_name [!=]= 'schedule'|event\.schedule/.test(text(f)) && table.checks.some((c) => c.file === f && c.startable !== false));
for (const f of reads) {
  const entries = table.checks.filter((c) => c.file === f);
  const t = text(f);
  if (f === "bazaar-presence.yml") continue; // its schedule only decides whether a fallback run checks; every dispatch does
  const bare = t.split("\n").filter((l) => !/^\s*#/.test(l) && /event_name [!=]= 'schedule'|event\.schedule/.test(l) && !/inputs\.(scheduled|upstream_free_only|skip_upstream_free)|^\s*SCHEDULE:/.test(l));
  ok(entries.every((c) => Object.keys(c.inputs).length) && !bare.length, `${f}: every line that reads the schedule also reads the input the catch-up sends${bare.length ? `: ${bare[0].trim()}` : ""}`);
}
ok(reads.length >= 5, `found the workflows that read the event (${reads.join(", ")})`);
for (const c of table.checks.filter((x) => x.title)) {
  const rn = String(all.get(c.file)["run-name"] || "");
  const tail = /\(([^)]+)\)$/.exec(c.title)[1];
  ok(rn.startsWith(c.title.slice(0, -tail.length - 1)) && rn.includes(`'${tail}'`), `${checkName(c)} counts only runs its run-name marks (${c.title})`);
}
ok(/EVENT: \$\{\{ inputs\.scheduled && 'schedule' \|\| github\.event_name \}\}/.test(text("bazaar-mcp-listings.yml")), "the listings pass started here buys what the schedule buys, not an empty list");

// 2. One check
const daily = { file: "d.yml", windowHours: 26, inputs: {} };
const at = (h) => ({ lastMs: NOW - h * H, now: NOW, pageAfterHours: 12 });
ok(judgeCheck(daily, at(25)).action === "ok" && judgeCheck(daily, at(27)).action === "start" && judgeCheck(daily, at(39)).action === "start-and-page", "inside the window nothing; past it a start; 12 hours past it a page too");
ok(judgeCheck({ ...daily, startable: false }, at(27)).action === "page" && judgeCheck({ ...daily, startable: false }, at(25)).action === "ok", "a check never started here pages once past its window");
ok(judgeCheck(daily, { lastMs: null, now: NOW, pageAfterHours: 12 }).action === "start" && judgeCheck(daily, { lastMs: null, voided: 2, now: NOW, pageAfterHours: 12 }).action === "start-and-page", "a workflow that has never run is started at once, and paged when two starts came to nothing");
const iso = (h) => new Date(NOW - h * H).toISOString();
ok(lastRunMs(daily, [{ created_at: iso(1), conclusion: "skipped" }, { created_at: iso(2), conclusion: "cancelled" }, { created_at: iso(30), conclusion: "failure" }]) === NOW - 30 * H, "a skipped or cancelled run is not a run; a failed one is (it has its own page)");
ok(lastRunMs({ ...daily, title: "X (daily)" }, [{ created_at: iso(1), display_title: "X (by hand)" }, { created_at: iso(5), display_title: "X (daily)" }]) === NOW - 5 * H, "a run by hand of another kind does not stand for the pass");

// Against a stub gh
const stub = (runsByFile, { failStart = false } = {}) => {
  const calls = [];
  const run = (args) => {
    if (args[0] === "workflow") { calls.push(args); if (failStart) throw Object.assign(new Error("x"), { stderr: "HTTP 403" }); return ""; }
    const u = new URL(`http://x/${args[1]}`);
    const f = u.pathname.split("/")[6];
    return JSON.stringify({ workflow_runs: (runsByFile[f] || []).filter((r) => r.event === u.searchParams.get("event")) });
  };
  return { run, calls };
};
{
  const t = { pageAfterHours: 12, checks: [{ ...daily, inputs: { scheduled: "true" } }, { file: "e.yml", windowHours: 26, inputs: {} }, { file: "p.yml", windowHours: 26, startable: false, why: "w" }] };
  const s = stub({ "d.yml": [{ event: "schedule", created_at: iso(30) }], "e.yml": [{ event: "workflow_dispatch", created_at: iso(3) }], "p.yml": [{ event: "schedule", created_at: iso(30) }] });
  const lines = [];
  const r = runAll({ repo: "o/r", table: t, now: NOW, run: s.run, log: (l) => lines.push(l) });
  ok(s.calls.length === 1 && s.calls[0].join(" ") === "workflow run d.yml --repo o/r --ref main -f scheduled=true", `only the missed check is started, on main, with its inputs (${s.calls.map((c) => c.join(" ")).join("; ")})`);
  ok(r.code === 2 && r.paged.join() === "p.yml", `the one that is never started here is reported (${r.code})`);
  const g = stub({});
  runAll({ repo: "o/r", table: { ...t, checks: [{ ...daily, group: "g" }, { file: "e.yml", windowHours: 26, inputs: {}, group: "g" }] }, now: NOW, run: g.run, log: () => {} });
  ok(g.calls.length === 1 && g.calls[0][2] === "d.yml", "one check of a concurrency group is started a tick, so a waiting run is never replaced");
  const dry = stub({ "d.yml": [{ event: "schedule", created_at: iso(30) }] });
  ok(runAll({ repo: "o/r", table: { ...t, checks: [t.checks[0]] }, now: NOW, dry: true, run: dry.run, log: () => {} }).code === 0 && !dry.calls.length, "a dry run starts nothing");
  const bad = stub({ "d.yml": [{ event: "schedule", created_at: iso(30) }] }, { failStart: true });
  ok(runAll({ repo: "o/r", table: { ...t, checks: [t.checks[0]] }, now: NOW, run: bad.run, log: () => {} }).code === 1, "a refused start fails the run, so the Worker's clock keeps counting");
}

// 3. Seven days: GitHub starts the daily record once; a tick every 5.5 hours.
{
  const runs = { "listing-rank-record.yml": [{ event: "schedule", created_at: new Date(NOW).toISOString() }] };
  const t = { ...table, checks: table.checks.filter((c) => c.file === "listing-rank-record.yml") };
  let clock = NOW;
  const run = (args) => {
    if (args[0] === "workflow") { runs[args[2]].push({ event: "workflow_dispatch", created_at: new Date(clock).toISOString() }); return ""; }
    const u = new URL(`http://x/${args[1]}`);
    return JSON.stringify({ workflow_runs: runs["listing-rank-record.yml"].filter((r) => r.event === u.searchParams.get("event")) });
  };
  let paged = 0;
  for (let h = 5.5; h <= 7 * 24; h += 5.5) { clock = NOW + h * H; if (runAll({ repo: "o/r", table: t, now: clock, run, log: () => {} }).code === 2) paged++; }
  const times = runs["listing-rank-record.yml"].map((r) => Date.parse(r.created_at));
  const gap = times.slice(1).reduce((m, x, i) => Math.max(m, (x - times[i]) / H), 0);
  ok(times.length >= 6 && gap <= 32 && paged === 0, `a daily check GitHub started once in seven days still runs about daily (${times.length} runs, longest gap ${gap} h), and nothing pages`);
}

// 3b. A check that can spend money, or restart production, is started at most
// once a window, whatever became of the run it started.
{
  // Every key a scheduled workflow holds is a wallet's (or bills us) unless named here.
  const NOT_A_WALLET = new Set(["CIRCLE_FACILITATOR_API_KEY", "REFERRAL_MARK_KEY", "BAZAAR_RANK_RECORD_KEY", "AWS_MARKETPLACE_READ_KEY_ID", "AWS_MARKETPLACE_READ_KEY_SECRET"]);
  const keysOf = (t) => [...new Set([...t.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))].filter((k) => /KEY|MNEMONIC|SEED|WALLET|BURNER/.test(k) && !NOT_A_WALLET.has(k));
  const unmarked = table.checks.filter((c) => c.spends !== true && keysOf(text(c.file)).length).map((c) => `${c.file}: ${keysOf(text(c.file)).join(", ")}`);
  ok(!unmarked.length && table.checks.filter((c) => c.spends).length >= 13, `every scheduled workflow that holds a wallet key or a billed key is marked "spends"${unmarked.length ? ` (${unmarked.join("; ")})` : ""}`);
  ok(keysOf("${{ secrets.BURNER_KEY }} ${{ secrets.NEW_CANARY_MNEMONIC }}").length === 2, "control: a wallet key under a new name is read as one");
  const restarts = table.checks.filter((c) => /secrets\.RAILWAY_/.test(text(c.file)));
  ok(restarts.length >= 1 && restarts.every((c) => c.restarts === true), `every scheduled workflow that can restart production is marked "restarts" (${restarts.map((c) => c.file).join(", ")})`);

  // 48 hours of ticks every 2 hours, every run this starts ending as `end` says.
  const simulate = (check, end) => {
    const list = [{ event: "schedule", created_at: iso(check.windowHours + 1), conclusion: "success", display_title: check.title }];
    let clock = NOW, starts = 0, paged = false;
    const run = (args) => {
      if (args[0] === "workflow") { starts++; list.push({ event: "workflow_dispatch", display_title: check.title, created_at: new Date(clock).toISOString(), run_started_at: new Date(clock).toISOString(), updated_at: new Date(clock + end.minutes * 60_000).toISOString(), conclusion: end.conclusion }); return ""; }
      const e = new URL(`http://x/${args[1]}`).searchParams.get("event");
      return JSON.stringify({ workflow_runs: list.filter((r) => r.event === e) });
    };
    for (let h = 0; h < 48; h += 2) { clock = NOW + h * H; if (runAll({ repo: "o/r", table: { pageAfterHours: 12, checks: [check] }, now: clock, run, log: () => {} }).code === 2) paged = true; }
    return { starts, paged };
  };
  const wasted = [];
  for (const c of table.checks.filter((x) => (x.spends || x.restarts) && x.startable !== false))
    for (const end of [{ conclusion: "cancelled", minutes: 40 }, { conclusion: "cancelled", minutes: 1 }, { conclusion: "startup_failure", minutes: 0 }, { conclusion: "skipped", minutes: 0 }, { conclusion: "failure", minutes: 5 }]) {
      const { starts } = simulate(c, end), most = Math.floor(46 / c.windowHours) + 1;
      if (starts > most) wasted.push(`${checkName(c)} ${end.conclusion} ${starts} > ${most}`);
    }
  ok(!wasted.length, `over 48 hours a run that times out, is cancelled, fails or never starts is started at most once a window${wasted.length ? ` (${wasted.slice(0, 4).join("; ")})` : ""}`);
  const plain = { file: "n.yml", windowHours: 30, inputs: {} };
  ok(simulate(plain, { conclusion: "cancelled", minutes: 40 }).starts === 2, "a run cut at its time limit counts as a run, whatever the workflow");
  ok(simulate(plain, { conclusion: "cancelled", minutes: 1 }).starts > 10, "control: a free check whose waiting run was replaced is started again");
  ok(simulate({ ...plain, spends: true }, { conclusion: "startup_failure", minutes: 0 }).paged, "a held check that stays without a run is paged");
  const heal = table.checks.find((c) => c.file === "rail-selfheal.yml");
  ok(heal.windowHours >= 1 && simulate(heal, { conclusion: "success", minutes: 2 }).starts <= 48 / heal.windowHours, "the rail self-heal, hourly on its own schedule, is started here far less often");
}

// 3c. Runs under the name a workflow had before count until one has the new name.
for (const c of table.checks.filter((x) => x.title)) {
  ok(c.oldTitle === all.get(c.file).name, `${checkName(c)} names its runs' old title`);
  const old = [{ event: "schedule", created_at: iso(3), display_title: c.oldTitle, conclusion: "success" }];
  ok(judgeCheck(c, { lastMs: lastRunMs(c, old), now: NOW, pageAfterHours: 12 }).action === "ok", `${checkName(c)}: today's run under the old title is not bought again`);
  ok(lastRunMs(c, [...old, { event: "schedule", created_at: iso(500), display_title: c.title, conclusion: "success" }]) === NOW - 500 * H, "control: once one run has the new title, only those count");
}

// 3d. A tick soon after a full one reads nothing.
{
  ok(tickedRecently({ at: NOW - 29 * 60_000 }, NOW) && !tickedRecently({ at: NOW - 31 * 60_000 }, NOW) && !tickedRecently(null, NOW) && !tickedRecently({ at: NOW + 1 }, NOW), "a full tick in the last 30 minutes is enough; an older, missing or future one is not");
  const dir = mkdtempSync(join(tmpdir(), "ticks-")), log = join(dir, "gh.log"), state = join(dir, "s.json");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho x >> ${log}\necho '{"workflow_runs":[{"created_at":"${new Date().toISOString()}","conclusion":"success"}]}'\n`); chmodSync(join(dir, "gh"), 0o755);
  const tick = (env = {}) => { writeFileSync(log, ""); const r = spawnSync(process.execPath, [fileURLToPath(new URL("./scheduled-checks.js", import.meta.url))], { encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", SCHEDULED_CHECKS_STATE: state, ...env } }); return { code: r.status, reads: readFileSync(log, "utf8").length / 2 }; };
  const first = tick(), at = readFileSync(state, "utf8"), second = tick();
  ok(first.reads > 60 && second.code === 3 && second.reads === 0 && readFileSync(state, "utf8") === at, `the second tick makes no read and does not extend the first (${first.reads} reads, then ${second.reads}, exit ${second.code})`);
  ok(tick({ SCHEDULED_CHECKS_FORCE: "1" }).reads > 60, "control: a run by hand reads everything");
  const steps = all.get("scheduled-checks.yml").jobs["catch-up"].steps, save = steps.find((s) => /cache\/save@/.test(s.uses || ""));
  ok(/code == '0'.*code == '2'/.test(save?.if || "") && /"\$code" = "3"/.test(steps.find((s) => s.id === "checks").run) && !/"3"/.test(steps.at(-1).run), "only a full tick is kept, and one that read nothing opens and closes no issue");
}

// 4. The workflow
{
  const wf = all.get("scheduled-checks.yml");
  const names = new Map([...all].map(([f, w]) => [w.name, f]));
  const rides = on(wf).workflow_run.workflows;
  ok(rides.length >= 15 && rides.every((n) => names.has(n)), `it rides workflows that exist (${rides.filter((n) => !names.has(n)).join(", ") || "all"})`);
  const job = wf.jobs["catch-up"];
  ok(/workflow_run\.event == 'schedule'/.test(job.if) && /head_branch == 'main'/.test(job.if) && !/workflow_dispatch'/.test(job.if), "only a scheduled or push run of main sets it off, so a run it started never does");
  ok(job.permissions.actions === "write" && wf.permissions.contents === "read" && !("actions" in wf.permissions) && job.steps[0].with.ref === "main", "the right to start runs is on this job alone, which runs main's code");
  ok(!/npm (ci|install)/.test(text("scheduled-checks.yml")), "it installs nothing");
}

// 5. The Worker's clock
const word = (catchUp) => judge({ gateway: {}, probe: { catchUp } })[CATCH_UP_TITLE];
ok(word({ ageMs: CATCH_UP_MAX_AGE_MS + 1 }) === "bad" && word({ ageMs: Infinity }) === "bad" && word({ ageMs: 5.5 * H }) === "good", "no successful catch-up for 12 hours pages, none ever pages, the longest normal gap does not");
ok(word({ error: "runs read 403" }) === "quiet" && catchUpVerdict({}) === "quiet", "a list that could not be read neither pages nor closes");
{
  const real = globalThis.fetch;
  let asked = "";
  globalThis.fetch = async (u) => { asked = String(u); return Response.json({ workflow_runs: [{ created_at: iso(13) }] }); };
  const r = await readCatchUp("t", NOW);
  globalThis.fetch = async () => new Response("no", { status: 403 });
  const e = await readCatchUp("t", NOW);
  globalThis.fetch = real;
  ok(r.ageMs === 13 * H && /scheduled-checks\.yml\/runs\?branch=main&status=success&per_page=1$/.test(asked) && /403/.test(e.error), "it reads the last successful run on main, and names a refused read");
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
