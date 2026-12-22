// One long event-loop stall pages, and a stall names what it was running.
//
// serving-health used to degrade only on a stall COUNT per hour, so one long
// stall that froze a paid call raised nothing; and a stall with no request in
// flight (background work) could not say which job held the loop. This suite
// covers the single-stall alarm (ALERT_STALL_MS), the job name in the stall
// context for work under leased(), the bounded stall ring the operator reads
// expose, and the serving-health wiring. Offline, no server.
//
// Every check is counted and the suite fails at the end, so a run against the
// old code reports how many checks it fails instead of stopping at the first.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { serverSource } from "./lib/server-source.js";

delete process.env.STATE_DATABASE_URL; // leased() runs fn directly without a database
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`not ok - ${m}`); } };
const tryImport = async (p) => { try { return await import(p); } catch (e) { console.log(`# import ${p} failed: ${String(e?.message || e).slice(0, 120)}`); return {}; } };
const fn = (f) => typeof f === "function";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) { /* hold the loop */ } };

// --- the threshold ------------------------------------------------------------
const lag = await tryImport("../src/loop-lag.js");
ok(fn(lag.stallAlarmMsFromEnv) && lag.stallAlarmMsFromEnv(undefined) === 5000, "ALERT_STALL_MS defaults to 5000 ms");
ok(fn(lag.stallAlarmMsFromEnv) && lag.stallAlarmMsFromEnv("12000") === 12000, "ALERT_STALL_MS takes a number");
ok(fn(lag.stallAlarmMsFromEnv) && lag.stallAlarmMsFromEnv("off") === 0 && lag.stallAlarmMsFromEnv("OFF") === 0, "ALERT_STALL_MS=off disables the single-stall alarm");
ok(fn(lag.stallAlarmMsFromEnv) && lag.stallAlarmMsFromEnv("junk") === 5000, "an unreadable ALERT_STALL_MS keeps the default rather than switching the alarm off");

// --- one long stall degrades on its own -----------------------------------------
{
  const L = await tryImport("../src/loop-lag.js?single");
  L.__setProcessStartForTest?.(0); // a process long past its boot
  const now = Date.now();
  if (fn(L.recordStall)) {
    L.recordStall({ at: now - 120_000, ms: 1500, inFlight: ["GET /api/pricing 1400ms"], jobs: [] });
    ok(fn(L.longStallVerdict) && L.longStallVerdict(5000, 3600_000, now).degraded === false, "a short stall alone does not degrade");
    L.recordStall({ at: now - 60_000, ms: 21_000, gcMs: 40, inFlight: ["POST /api/web-search 20500ms", "GET /v1/models 300ms"], jobs: ["x402-index-crawl"] });
  } else ok(false, "loop-lag records a stall (recordStall)");
  const v = fn(L.longStallVerdict) ? L.longStallVerdict(5000, 3600_000, now) : {};
  ok(L.stallsInWindow?.(3600_000, now).count === 2, "two stalls in the hour: far under the per-hour count the old rule needed");
  ok(v.degraded === true, "ONE stall at or past ALERT_STALL_MS in the last hour degrades");
  ok(JSON.stringify(v.culprits?.routes) === JSON.stringify(["POST /api/web-search", "GET /v1/models"]), `the verdict names the routes in flight during the long stall, without their ages (${JSON.stringify(v.culprits)})`);
  ok(JSON.stringify(v.culprits?.jobs) === JSON.stringify(["x402-index-crawl"]), "the verdict names the background jobs of the long stall");
  ok(fn(L.longStallVerdict) && !L.longStallVerdict(5000, 3600_000, now).culprits.routes.includes("GET /api/pricing"), "a short stall's routes are not named as culprits");
  ok(fn(L.longStallVerdict) && L.longStallVerdict(0, 3600_000, now).degraded === false, "with the alarm off the long stall does not degrade");
  ok(fn(L.longStallVerdict) && L.longStallVerdict(5000, 3600_000, now + 3_700_000).degraded === false, "a long stall older than an hour no longer degrades");
}

// --- a stall that was mostly garbage collection says so, and still alarms ---------
{
  const L = await tryImport("../src/loop-lag.js?gc");
  L.__setProcessStartForTest?.(0); // a process long past its boot
  const now = Date.now();
  const gcRow = fn(L.recordStall) ? L.recordStall({ at: now - 50_000, ms: 14_600, gcMs: 9_000, inFlight: [], jobs: [] }) : {};
  ok(gcRow.mostlyGc === true, "a stall whose GC time is at least half of it is marked mostly GC");
  ok(fn(L.recordStall) && L.recordStall({ at: now - 400_000, ms: 1000, gcMs: 500 }).mostlyGc === true, "exactly half counts as mostly GC");
  ok(fn(L.recordStall) && L.recordStall({ at: now - 400_000, ms: 1000, gcMs: 499 }).mostlyGc === false, "under half does not");
  const v = fn(L.longStallVerdict) ? L.longStallVerdict(5000, 3600_000, now) : {};
  ok(v.degraded === true, "a long GC-dominated stall still degrades: it froze buyers all the same");
  ok(v.cause === "gc" && v.gcStalls === 1, `the verdict says the long stalls were mostly garbage collection (${v.cause})`);
  if (fn(L.recordStall)) L.recordStall({ at: now - 20_000, ms: 8000, gcMs: 100, inFlight: [], jobs: [] });
  ok(fn(L.longStallVerdict) && L.longStallVerdict(5000, 3600_000, now).cause === "mixed", "a GC stall beside a code stall reads mixed");
  ok(fn(L.longStallVerdict) && L.longStallVerdict(5000, 3600_000, now + 3_700_000).cause === null, "no long stall in the window: no cause");
  const L2 = await tryImport("../src/loop-lag.js?code");
  L2.__setProcessStartForTest?.(0); // a process long past its boot
  if (fn(L2.recordStall)) L2.recordStall({ at: now - 20_000, ms: 8000, gcMs: 100 });
  ok(fn(L2.longStallVerdict) && L2.longStallVerdict(5000, 3600_000, now).cause === "code", "a long stall with little GC reads code");
  ok(fn(L.recentStalls) && L.recentStalls().some((r) => r.mostlyGc === true), "the stall ring rows carry the mostly-GC flag");
  const src = readFileSync(new URL("../src/loop-lag.js", import.meta.url), "utf8");
  ok(/\(mostly garbage collection\)/.test(src.slice(src.indexOf("log(`[loop-lag]"))), "the [loop-lag] line says when a stall was mostly garbage collection");
  const srv = serverSource();
  const at = srv.indexOf("function servingHealth()");
  ok(/stallCause: counted\.cause/.test(srv.slice(at, srv.indexOf("\n}\n", at))) && /const counted = stallVerdict\(stallWarnMs\(\), 3600_000\)/.test(srv.slice(at, srv.indexOf("\n}\n", at))), "serving-health.json carries the cause of every counted stall");
  const yml = readFileSync(new URL("../.github/workflows/heartbeat.yml", import.meta.url), "utf8");
  const sAt = yml.indexOf("- name: Serving health check");
  const step = yml.slice(sAt, yml.indexOf("\n      - name:", sAt + 10));
  ok(/STALL_CAUSE=\$\(echo "\$J" \| jq -r '\.stallCause/.test(step) && /gc\) CULPRIT_NOTE="\$\{CULPRIT_NOTE\} The long stalls were mostly garbage collection\."/.test(step), "the heartbeat issue says when the long stalls were mostly garbage collection");
  ok(/mixed\) CULPRIT_NOTE="\$\{CULPRIT_NOTE\} Some of the long stalls were mostly garbage collection\."/.test(step), "...and when some of them were");
  ok(/gc-marking\) CULPRIT_NOTE="\$\{CULPRIT_NOTE\} [^"]*marking[^"]*"/.test(step), "...and when the stalls fell while a collection was marking");
  // The jobs, turns and per-cause counts of the counted stalls get a log line
  // of their own: the culprit list takes eight names, and an hour of route
  // keys crowded the jobs off it, so a "mixed" page named nothing to fix.
  ok(/stallCauses: counted\.causes/.test(srv.slice(at, srv.indexOf("\n}\n", at))), "serving-health.json carries how many counted stalls each cause word took");
  const jqOf = (name) => (step.match(new RegExp(`${name}=\\$\\(echo "\\$J" \\| jq -r '([^']*)'`)) || [])[1];
  const progs = { CULPRITS: jqOf("CULPRITS"), STALL_JOBS: jqOf("STALL_JOBS"), STALL_TURNS: jqOf("STALL_TURNS"), STALL_CAUSES: jqOf("STALL_CAUSES") };
  ok(Object.values(progs).every(Boolean), "the step reads the culprits, jobs, turns and causes, each with its own jq");
  ok(/echo "stall jobs: \$\{STALL_JOBS:-none named\} turns: \$\{STALL_TURNS:-none named\} causes: \$\{STALL_CAUSES:-none\}"/.test(step), "the step logs the jobs, turns and causes on their own line");
  const sample = {
    stallCulprits: { routes: Array.from({ length: 10 }, (_, i) => `GET /api/r${i}`), jobs: ["x402-index-crawl", "board-refresh$(id)"], turns: ["index-listings-rows"] },
    stallCauses: { gc: 3, code: 2, "gc-marking": 1 },
  };
  const run = (prog) => {
    const r = spawnSync("jq", ["-r", prog], { input: JSON.stringify(sample), encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : `jq failed (${r.error?.code || r.status})`;
  };
  if (Object.values(progs).every(Boolean)) {
    const culprits = run(progs.CULPRITS);
    ok(/^GET \/api\/r0/.test(culprits) && !/x402-index-crawl/.test(culprits), `control: ten route keys fill the culprit list and leave the jobs off it (${culprits.slice(0, 80)})`);
    const jobs = run(progs.STALL_JOBS);
    ok(jobs === "x402-index-crawl, board-refresh(id)", `the jobs line names every job, with a shell character taken out (${jobs})`);
    ok(run(progs.STALL_TURNS) === "index-listings-rows", "the turns line names the named turns");
    ok(run(progs.STALL_CAUSES) === "gc=3 code=2 gc-marking=1", `the causes line counts the stalls per cause word (${run(progs.STALL_CAUSES)})`);
    const empty = spawnSync("jq", ["-r", progs.STALL_JOBS], { input: "{}", encoding: "utf8" });
    ok(empty.status === 0 && empty.stdout.trim() === "", "an answer without culprits reads as no jobs, not an error");
  }
}

// --- every counted stall is read for names and cause, not only the long ones ------
{
  const L = await tryImport("../src/loop-lag.js?counted");
  L.__setProcessStartForTest?.(0); // a process long past its boot
  const J = await tryImport("../src/active-jobs.js");
  const now = Date.now();
  const LR = J.LONG_RUNNING_MARK || " (long-running)";
  if (fn(L.recordStall)) {
    L.recordStall({ at: now - 300_000, ms: 1200, gcMs: 30, inFlight: ["GET /api/index 900ms"], jobs: ["x402-index-crawl", `solana-leaderboard-refresh${LR}`], turns: ["index-listings-rows 950ms", "gc-marking"] });
    L.recordStall({ at: now - 200_000, ms: 1500, gcMs: 0, inFlight: [], jobs: ["mpp-index-crawl", "x402-index-crawl", `solana-leaderboard-refresh${LR}`], turns: ["index-listings-rows 1100ms", "gc-marking"] });
    L.recordStall({ at: now - 100_000, ms: 1100, gcMs: 0, inFlight: [], jobs: [`solana-leaderboard-refresh${LR}`], turns: ["gc-marking"] });
    L.recordStall({ at: now - 50_000, ms: 600, gcMs: 0, inFlight: ["GET /under-warn 500ms"], jobs: ["under-warn-job"], turns: [] });
  }
  const v = fn(L.stallVerdict) ? L.stallVerdict(1000, 3600_000, now) : {};
  const long = fn(L.longStallVerdict) ? L.longStallVerdict(5000, 3600_000, now) : {};
  ok(long.cause === null && long.culprits?.jobs?.length === 0, "control: no stall reached five seconds, so the single-stall verdict names nothing");
  ok(v.stalls === 3, `every stall of a second or more in the hour is read (${v.stalls})`);
  ok(JSON.stringify(v.culprits?.jobs) === JSON.stringify(["x402-index-crawl", "mpp-index-crawl"]), `the jobs they name, ranked by how many stalls name each (${JSON.stringify(v.culprits?.jobs)})`);
  ok(!v.culprits?.jobs?.some((j) => j.includes("solana-leaderboard-refresh")), "a job that overlaps them only because it runs for long is left out of the culprits");
  ok(JSON.stringify(v.culprits?.routes) === JSON.stringify(["GET /api/index"]) && JSON.stringify(v.culprits?.turns) === JSON.stringify(["index-listings-rows"]), `the routes and named turns, without ages or lengths (${JSON.stringify(v.culprits)})`);
  ok(!JSON.stringify(v.culprits).includes("under-warn"), "a block under LOOP_LAG_WARN_MS is not read");
  ok(v.cause === "gc-marking", `stalls that fell while a collection was marking read gc-marking, a cause word of its own (${v.cause})`);
  if (fn(L.recordStall)) L.recordStall({ at: now - 10_000, ms: 1300, gcMs: 0, inFlight: [], jobs: [], turns: [] });
  ok(fn(L.stallVerdict) && L.stallVerdict(1000, 3600_000, now).cause === "mixed" && L.stallVerdict(1000, 3600_000, now).causes?.code === 1, "with a code stall beside them the cause reads mixed, and the counts say which");
  ok(fn(L.stallCauseOf) && L.stallCauseOf({ mostlyGc: true, turns: ["gc-marking"] }) === "gc" && L.stallCauseOf({ turns: [] }) === "code", "a stall mostly paused by collection reads gc before gc-marking; one with neither reads code");
  // The long-running mark itself.
  if (fn(J.runAsJob)) {
    let release; const held = new Promise((r) => { release = r; });
    const run = J.runAsJob("long-job-test", () => held);
    const fresh = J.jobsDuring(Date.now(), Date.now());
    const later = J.jobsDuring(Date.now() + J.LONG_RUNNING_JOB_MS + 1, Date.now() + J.LONG_RUNNING_JOB_MS + 2);
    release(); await run;
    ok(fresh.includes("long-job-test") && later.includes(`long-job-test${LR}`) && !later.includes("long-job-test"), `a job that started ${J.LONG_RUNNING_JOB_MS / 60_000} minutes or more before a window is named long-running (${JSON.stringify(later)})`);
  } else ok(false, "active-jobs runs a named job");
}

// --- the ring stays bounded -----------------------------------------------------
{
  const L = await tryImport("../src/loop-lag.js?ring");
  L.__setProcessStartForTest?.(0); // a process long past its boot
  if (fn(L.recordStall)) for (let i = 0; i < 130; i++) L.recordStall({ at: Date.now() - (130 - i), ms: 1000 + i, inFlight: [], jobs: [] });
  const ring = fn(L.recentStalls) ? L.recentStalls() : [];
  ok(ring.length === 50, `the stall ring keeps the last 50 (${ring.length})`);
  ok(ring[0]?.ms === 1129 && ring[49]?.ms === 1080, "newest first, oldest dropped");
  ok(ring.every((r) => typeof r.at === "string" && "gcMs" in r && Array.isArray(r.inFlight) && Array.isArray(r.jobs) && !("atMs" in r)), "each row carries time, ms, gc ms, in-flight and jobs");
  if (ring[0]) ring[0].jobs.push("mutated");
  ok(fn(L.recentStalls) && !L.recentStalls()[0].jobs.includes("mutated"), "a reader gets copies, not the ring itself");
}

// --- a stall inside leased() names the job ---------------------------------------
{
  const L = await tryImport("../src/loop-lag.js");
  L.__setProcessStartForTest?.(0); // a process long past its boot
  const { leased } = await tryImport("../src/state-db.js");
  const lines = [];
  const stop = fn(L.startLoopLagMonitor) ? L.startLoopLagMonitor({ tickMs: 40, warnMs: 150, log: (s) => lines.push(s), statsLog: () => {} }) : () => {};
  await sleep(120);
  // A job that holds the loop in the middle of its run, and one that holds it
  // in its last synchronous stretch (it has finished before the lag timer fires).
  const mid = leased("stall-test-mid", {}, async () => { await sleep(5); busy(400); await sleep(60); });
  const tail = leased("stall-test-tail", {}, async () => { await sleep(5); busy(400); });
  await mid();
  await sleep(150);
  await tail();
  await sleep(150);
  busy(400); // no job at all
  await sleep(150);
  stop();
  const stallLines = lines.filter((l) => l.startsWith("[loop-lag]"));
  ok(stallLines.length >= 3, `three blocks, three stall lines (${stallLines.length})`);
  ok(stallLines.some((l) => / jobs: stall-test-mid\b/.test(l)), "a stall inside a leased() job names it on the [loop-lag] line");
  ok(stallLines.some((l) => / jobs: stall-test-tail\b/.test(l)), "...also when the job finished in the same stretch that held the loop");
  ok(stallLines.length >= 3 && !/ jobs: /.test(stallLines[stallLines.length - 1]), `a stall outside any job names none (${stallLines[stallLines.length - 1]})`);
  const ring = fn(L.recentStalls) ? L.recentStalls() : [];
  ok(ring.some((r) => r.jobs.includes("stall-test-mid")) && ring.some((r) => r.jobs.includes("stall-test-tail")), "the stall ring records the job names");
  const jobs = await tryImport("../src/active-jobs.js");
  ok(fn(jobs.activeJobs) && jobs.activeJobs().length === 0, "a finished job leaves the active set");
  let threw = false;
  try { await leased("stall-test-throws", {}, async () => { throw new Error("boom"); })(); } catch { threw = true; }
  ok(threw && fn(jobs.activeJobs) && jobs.activeJobs().length === 0, "a job that throws still leaves the active set, and the error reaches the caller");
}

// --- a restart's own stalls -------------------------------------------------------
{
  const L = await tryImport("../src/loop-lag.js?boot-stalls");
  if (fn(L.__setProcessStartForTest) && fn(L.recordStall)) {
    const now = Date.now(), H = 3600_000;
    L.__setProcessStartForTest(now - 20 * 60_000); // up for 20 minutes
    for (let i = 0; i < 9; i++) L.recordStall({ at: now - 18 * 60_000 - i * 5_000, ms: 6_000, jobs: ["index-load"] });
    const v = L.longStallVerdict(5000, H, now);
    ok(L.stallsInWindow(H, now).count === 0 && !v.degraded && v.longStalls === 0 && L.stallVerdict(1000, H, now).stalls === 0, "a normal restart's stalls are not in the hourly count, the long-stall verdict or the names");
    const b = L.bootStallsInWindow(H, now);
    ok(b.count === 9 && b.maxMs === 6_000, `...and are reported apart (${JSON.stringify(b)})`);
    L.recordStall({ at: now - 14 * 60_000, ms: 6_000, jobs: ["index-load"] });
    ok(L.stallsInWindow(H, now).count === 1 && L.longStallVerdict(5000, H, now).degraded, "a stall that outlasts the boot counts and alarms");
    L.recordStall({ at: now - 19 * 60_000, ms: 31_000 });
    ok(L.stallsInWindow(H, now).maxMs === 31_000, "a stall of 30 s or more counts even inside the boot");
    const M = await tryImport("../src/loop-lag.js?boot-long");
    M.__setProcessStartForTest(now - 20 * 60_000);
    for (let i = 0; i < 10; i++) M.recordStall({ at: now - 19 * 60_000 + i * 20_000, ms: 29_000 });
    ok(M.stallsInWindow(H, now).count === 10 && M.longStallVerdict(5000, H, now).degraded, "a boot whose stalls add up to 90 s or more is no normal boot: all of them count");
    const R = await tryImport("../src/loop-lag.js?boot-loop");
    R.__setProcessStartForTest(now - 60_000);
    R.recordStall({ at: now - 30_000, ms: 6_000 });
    const { createMemoryLimits } = await import("../src/shared-limits.js");
    const store = createMemoryLimits(), seen = [];
    for (let i = 0; i < R.BOOTS_PER_HOUR_MAX; i++) seen.push([await R.noteBoot(store, { now, member: `m${i}` }), R.stallsInWindow(H, now).count]);
    ok(seen.slice(0, -1).every(([r, n]) => !r && n === 0) && seen.at(-1)[0] && seen.at(-1)[1] === 1, `a process that keeps restarting has its boots' stalls counted (${JSON.stringify(seen)})`);
    ok(await R.noteBoot({ windowAdd: async () => { throw new Error("down"); } }) === true && await tryImport("../src/loop-lag.js?boot-down").then((D) => D.noteBoot({ windowAdd: async () => ({ ok: false }) })) === false, "a store that does not answer changes nothing");
  } else ok(false, "the boot's stalls are counted apart");
}

// --- serving health and the operator reads are wired ------------------------------
{
  const src = serverSource();
  const at = src.indexOf("function servingHealth()");
  const body = src.slice(at, src.indexOf("\n}\n", at));
  ok(/stallMs: stallAlarmMsFromEnv\(process\.env\.ALERT_STALL_MS\)/.test(src), "serving health reads its threshold from ALERT_STALL_MS");
  ok(/longStallVerdict\(SERVING\.stallMs/.test(body) && /reasons\.push\("stall"\)/.test(body), "serving health degrades with reason \"stall\" on the single-stall verdict");
  ok(/stallCulprits: counted\.culprits/.test(body) && /recentStalls: recentStalls\(\)/.test(body), "serving-health.json names the culprits of every counted stall and carries the stall ring");
  const perf = src.slice(src.indexOf('app.get("/__operator/perf.json"'), src.indexOf("\n});", src.indexOf('app.get("/__operator/perf.json"')));
  ok(/recentStalls: recentStalls\(\)/.test(perf) && /activeJobs: activeJobs\(\)/.test(perf), "perf.json carries the stall ring and the running jobs");
  ok(/runAsJob\("revenue-snapshot"/.test(src), "the revenue keep-warm timer (not under a lease) runs as a named job");
  ok(/runAsJob\(surfaceJobName\(key\), buildAsync\)/.test(src), "background surface rebuilds run as named jobs");
  const sd = readFileSync(new URL("../src/state-db.js", import.meta.url), "utf8");
  const wl = sd.slice(sd.indexOf("export async function withLease("), sd.indexOf("function markLeaseLost("));
  ok((wl.match(/await fn\(/g) || []).length === 0 && (wl.match(/runAsJob\(name, \(\) => fn\(/g) || []).length === 3, "every path in withLease that runs fn runs it as the named job");
}

console.log(`test-stall-alarm: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
