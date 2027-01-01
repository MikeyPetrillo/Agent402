#!/usr/bin/env node
// The daily read of the hosting provider's disk snapshot settings
// (scripts/disk-snapshots-check.js) and its workflow, offline with a stubbed
// fetch: the settings /privacy states pass; a schedule on the shared store's
// disk, a database schedule that is not DAILY alone, a snapshot kept past
// backupKeepDays() or with no expiry, a daily snapshot of the database disk kept
// past the page's "within a week", a snapshot there under any other name (a
// weekly, manual or pre-patch one), a disk with no rule that has a schedule,
// and every way the read can fail (no token, a refused token, an API error, a
// timeout, another shape, a disk not found, an unset variable) are findings.
// The token goes to the provider's API host only and is never printed, the
// log names no disk and no id, and the workflow keeps the token away from the
// install and from the job that writes issues.
//
//   node scripts/test-disk-snapshots-check.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { judgeSnapshots, readDisks, run, quietMessage, isDailySnapshotName, RAILWAY_GRAPHQL, MAX_DISKS, DATABASE_SCHEDULE, DAILY_SNAPSHOT_NAME, DAILY_SNAPSHOT_MAX_DAYS } from "./disk-snapshots-check.js";
import { backupKeepDays } from "../src/backup.js";
import { cronMaxGapHours } from "./lib/keepalive-plan.js";

// The environment the deploy secrets live in (scripts/test-deploy-secrets-environment.js holds every reader to it).
const PROTECTED_ENVIRONMENT = "agent402 / production";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const KEEP = backupKeepDays();
const DAY = 86_400_000, T0 = Date.parse("2026-12-20T03:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
// What the read hands the decision: times, and whether the snapshot's name marked it a daily one.
const snap = (madeDaysAfter, keptDays, daily = true) => ({ createdAt: iso(T0 + madeDaysAfter * DAY), expiresAt: keptDays === null ? null : iso(T0 + (madeDaysAfter + keptDays) * DAY), daily });
// What the provider's API answers: a name and the two times.
const DAILY = "Daily Schedule";
const row = (name, madeDaysAfter, keptDays) => { const { createdAt, expiresAt } = snap(madeDaysAfter, keptDays); return name === undefined ? { createdAt, expiresAt } : { name, createdAt, expiresAt }; };
const DB = "db-disk-example", STORE = "store-disk-example";
const clean = () => [
  { volume: DB, production: true, schedules: ["DAILY"], backups: [snap(0, 6), snap(1, 6), snap(2, 6)] },
  { volume: STORE, production: true, schedules: [], backups: [] },
];
const judge = (disks, over = {}) => judgeSnapshots({ disks, databaseVolume: DB, storeVolume: STORE, keepDays: KEEP, ...over });
const has = (out, re) => out.ok === false && out.findings.some((f) => re.test(f));

// ---- the decision ------------------------------------------------------------------
{
  ok(KEEP === 14 && DATABASE_SCHEDULE === "DAILY", `the limit is the number /privacy prints, backupKeepDays() (${KEEP})`);
  const out = judge(clean());
  ok(out.ok === true && out.findings.length === 0 && out.lines.length === 2, `the settings the page states pass (${out.findings.join("; ") || "no finding"})`);
  ok(judge([...clean(), { volume: "app-disk-example", production: true, schedules: [], backups: [] }]).ok === true, "a third disk with no schedule and no snapshot passes");
  ok(judge([...clean(), { volume: DB, production: false, schedules: [], backups: [] }]).ok === true, "a copy of the database disk in another environment with no schedule passes");
  ok(has(judge([...clean(), { volume: DB, production: false, schedules: ["DAILY"], backups: [] }]), /^another disk \(1\): a snapshot schedule is on \(DAILY\)/), "and with a schedule it is a finding: only the production database disk has the daily rule");
  ok(has(judge(clean().map((d) => ({ ...d, production: false }))), /0 production disks carry the database disk's name/), "the two disks found only outside production are not measured");

  const store = clean(); store[1].schedules = ["DAILY"];
  ok(has(judge(store), /^shared store disk: a snapshot schedule is on \(DAILY\)/), "a schedule on the shared store's disk is a finding");

  const weekly = clean(); weekly[0].schedules = ["WEEKLY"];
  ok(has(judge(weekly), /^database disk: the snapshot schedule is WEEKLY, and the page says DAILY only/), "a database disk on WEEKLY is a finding");
  const both = clean(); both[0].schedules = ["DAILY", "WEEKLY"];
  ok(has(judge(both), /^database disk: the snapshot schedule is DAILY, WEEKLY/), "DAILY with WEEKLY beside it is a finding");
  const twice = clean(); twice[0].schedules = ["DAILY", "DAILY"];
  ok(judge(twice).ok === false, "two DAILY schedules are not exactly one");
  const off = clean(); off[0].schedules = [];
  ok(has(judge(off), /^database disk: the snapshot schedule is off/), "a database disk with no schedule is a finding: the page says there is a daily one");
  const lower = clean(); lower[0].schedules = ["daily"];
  ok(judge(lower).ok === true, "control: the kind is read whatever its case");

  const long = clean(); long[0].backups.push(snap(3, KEEP + 1));
  ok(has(judge(long), new RegExp(`^database disk: the snapshot made 2026-12-23 is kept ${KEEP + 1} days, over the ${KEEP} the page says`)), `a snapshot kept ${KEEP + 1} days is a finding`);
  const edge = clean(); edge[1].backups.push(snap(3, KEEP, false));
  ok(judge(edge).ok === true, `control: a snapshot kept exactly ${KEEP} days passes, on a disk the page promises no daily life for`);
  const over = clean(); over[1].backups.push({ createdAt: iso(T0), expiresAt: iso(T0 + KEEP * DAY + 1000), daily: false });
  ok(has(judge(over), /^shared store disk: the snapshot made 2026-12-20 is kept 15 days/), "one second past the limit is a finding");

  // The page: "takes a snapshot of the database's disk each day and deletes each one within a week".
  const WEEK = DAILY_SNAPSHOT_MAX_DAYS;
  const real = clean(); real[0].backups = [{ createdAt: "2026-12-31T05:24:11.000Z", expiresAt: "2027-01-06T05:24:11.000Z", daily: true }];
  ok(judge(real).ok === true, "a daily snapshot that expires 6 days after it was made passes (the provider's rows today)");
  const week = clean(); week[0].backups.push(snap(3, WEEK));
  ok(judge(week).ok === true, `control: a daily snapshot kept exactly ${WEEK} days passes`);
  const eight = clean(); eight[0].backups.push(snap(3, WEEK + 1));
  const eightOut = judge(eight);
  ok(has(eightOut, new RegExp(`^database disk: the daily snapshot made 2026-12-23 is kept ${WEEK + 1} days, and the page says each is deleted within ${WEEK}$`)) && eightOut.findings.length === 1, `a daily snapshot kept ${WEEK + 1} days is a finding, inside the ${KEEP} keep days or not`);
  const second = clean(); second[0].backups.push({ createdAt: iso(T0), expiresAt: iso(T0 + WEEK * DAY + 1000), daily: true });
  ok(judge(second).ok === false, "one second past the week is a finding");
  const notDaily = clean(); notDaily[0].backups.push(snap(3, 2, false));
  const notDailyOut = judge(notDaily);
  ok(has(notDailyOut, /^database disk: the snapshot made 2026-12-23 is not one of the daily ones, and the page says daily snapshots only$/) && notDailyOut.findings.length === 1, "a snapshot on the database disk that is not a daily one is a finding, however short its life");
  const unmarked = clean(); unmarked[0].backups.push({ createdAt: iso(T0), expiresAt: iso(T0 + DAY) });
  ok(has(judge(unmarked), /is not one of the daily ones/) && has(judge(clean().map((d, i) => (i ? d : { ...d, backups: [{ ...snap(0, 6), daily: "true" }] }))), /is not one of the daily ones/), "a snapshot the read did not mark daily (no mark, or a mark that is not true) is not a daily one");
  const longOther = clean(); longOther[0].backups.push(snap(3, KEEP + 1, false));
  ok(has(judge(longOther), /is not one of the daily ones/) && has(judge(longOther), new RegExp(`is kept ${KEEP + 1} days, over the ${KEEP} the page says`)), "one that is also kept past the keep days carries both findings");
  const storeShort = clean(); storeShort[1].backups.push(snap(0, 10, true));
  ok(judge(storeShort).ok === true, "control: the week is the database disk's rule; another disk's snapshots are held to the keep days and to having no schedule");

  // The name: only the provider's own name for a scheduled daily snapshot marks one.
  ok(DAILY_SNAPSHOT_NAME === DAILY && isDailySnapshotName(DAILY) && isDailySnapshotName(" daily schedule "), "the daily name is the one the provider's API answers, read whatever its case");
  for (const name of ["Weekly Schedule", "Monthly Schedule", "Pre-Security-Patch Backup", "manual", "Daily", "Daily Schedule 2", "Daily Schedule (copy)", "", null, undefined, 7, {}, ["Daily Schedule"]]) ok(isDailySnapshotName(name) === false, `the name ${JSON.stringify(name) ?? "undefined"} is not a daily snapshot's`);

  // The 7 and the page's sentence are one promise: read the sentence from the page source.
  const page = readFileSync(new URL("../src/privacy.js", import.meta.url), "utf8");
  const said = /takes a snapshot of the database's disk each day and deletes each one within (a week|\d+ days)\./.exec(page);
  const saidDays = !said ? NaN : said[1] === "a week" ? 7 : Number(said[1].split(" ")[0]);
  ok(said !== null && page.split("deletes each one within").length === 2, "the privacy page's sentence on the daily snapshots is found once in src/privacy.js");
  ok(saidDays === DAILY_SNAPSHOT_MAX_DAYS, `the page says each daily snapshot is deleted within ${said ? said[1] : "(not found)"}, and the check holds them to ${DAILY_SNAPSHOT_MAX_DAYS} days`);
  const onStore = clean(); onStore[1].backups.push(snap(0, 27));
  ok(has(judge(onStore), /^shared store disk: the snapshot made 2026-12-20 is kept 27 days/), "a long-lived snapshot on the shared store's disk is a finding with its schedule off");
  const longStore = clean(); longStore[1].backups.push(snap(3, KEEP + 1, false));
  ok(judge(longStore).ok === false && judge(longStore, { keepDays: KEEP + 1 }).ok === true, "control: the limit is the one handed in, not a number of its own");

  const never = clean(); never[0].backups.push(snap(3, null));
  ok(has(judge(never), /^database disk: the snapshot made 2026-12-23 has no expiry/), "a snapshot with a null expiry is a finding");
  const noKey = clean(); noKey[0].backups.push({ createdAt: iso(T0) });
  ok(has(judge(noKey), /has no expiry/), "a snapshot with no expiry field is a finding");
  const badEnd = clean(); badEnd[0].backups.push({ createdAt: iso(T0), expiresAt: "soon" });
  ok(has(judge(badEnd), /the expiry of the snapshot made 2026-12-20 was not read/), "an expiry that is not a time is a finding");
  const badMade = clean(); badMade[0].backups.push({ createdAt: null, expiresAt: iso(T0) });
  ok(has(judge(badMade), /a snapshot's creation time was not read/), "a snapshot with no creation time is a finding");

  const other = [...clean(), { volume: "new-store-example", production: true, schedules: ["MONTHLY"], backups: [] }];
  ok(has(judge(other), /^another disk \(1\): a snapshot schedule is on \(MONTHLY\)/), "a disk with no rule here is held to no schedule, so a store added later cannot snapshot unseen");
  const otherLong = [...clean(), { volume: "new-store-example", production: true, schedules: [], backups: [snap(0, 30)] }];
  ok(has(judge(otherLong), /^another disk \(1\): the snapshot made 2026-12-20 is kept 30 days/), "and to the same limit on a snapshot's life");

  // Fail closed.
  ok(has(judge(null, { error: "RAILWAY_TOKEN is not set" }), /^not measured: RAILWAY_TOKEN is not set$/), "a read that did not finish is a finding that says why");
  ok(has(judge(clean(), { error: "the read answered HTTP 500" }), /^not measured: the read answered HTTP 500$/), "even beside disks that read clean");
  ok(has(judge(null), /^not measured: the disks were not read$/), "no disks and no reason is a finding");
  ok(has(judge([]), /0 production disks carry the database disk's name/) && has(judge([]), /0 production disks carry the shared store disk's name/), "an empty project is a finding: nothing was measured");
  ok(has(judge([clean()[0]]), /0 production disks carry the shared store disk's name, expected 1/), "the shared store's disk not found is a finding");
  ok(has(judge([clean()[1]]), /0 production disks carry the database disk's name, expected 1/), "the database disk not found is a finding");
  ok(has(judge([...clean(), clean()[0]]), /2 production disks carry the database disk's name/), "two disks under the database's name are a finding");
  ok(has(judge(clean(), { databaseVolume: "" }), /SNAPSHOT_DATABASE_VOLUME is not set/) && has(judge(clean(), { storeVolume: " " }), /SNAPSHOT_STORE_VOLUME is not set/), "an unset disk name is a finding");
  ok(has(judge(clean(), { storeVolume: DB }), /name the same disk/), "one name for both disks is a finding");
  for (const k of [undefined, NaN, 0, -1, 1.5, "x"]) ok(has(judge(clean(), { keepDays: k }), /the keep days are not a whole number of days/), `keep days of ${String(k)} are a finding`);
  const noSched = clean(); noSched[0].schedules = null;
  ok(has(judge(noSched), /^database disk: its snapshot schedules were not read/), "schedules that are not a list are a finding");
  const oddSched = clean(); oddSched[1].schedules = [undefined];
  ok(has(judge(oddSched), /^shared store disk: its snapshot schedules were not read/), "a schedule with no kind is a finding, never read as none");
  const noBackups = clean(); noBackups[1].backups = null;
  ok(has(judge(noBackups), /^shared store disk: its snapshots were not read/), "snapshots that are not a list are a finding");
  const text = JSON.stringify([judge(long), judge(other), judge(clean()), judge([clean()[0]])]);
  ok(!text.includes(DB) && !text.includes(STORE) && !text.includes("new-store-example"), "no finding or line names a disk");
}

// ---- the read ----------------------------------------------------------------------
const TOKEN = "tok-example-0123456789abcdef", PROJECT = "11111111-2222-4333-8444-555555555555";
const INST = { db: "aaaaaaaa-0000-4000-8000-000000000001", store: "aaaaaaaa-0000-4000-8000-000000000002" };
const world = (over = {}) => ({
  volumes: [{ name: DB, instances: [INST.db] }, { name: STORE, instances: [INST.store] }],
  schedules: { [INST.db]: [{ kind: "DAILY" }], [INST.store]: [] },
  backups: { [INST.db]: [row(DAILY, 0, 6)], [INST.store]: [] },
  ...over,
});
const stubOf = (w, { status = 200, errors = null, hang = false, raw } = {}) => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, auth: opts.headers?.Authorization, method: opts.method, query: body.query, variables: body.variables });
    if (hang) { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
    if (raw !== undefined) return { ok: true, status: 200, json: async () => raw };
    if (status !== 200) return { ok: false, status, json: async () => ({ errors: [{ message: "Not Authorized" }] }) };
    if (errors) return { ok: true, status: 200, json: async () => ({ errors }) };
    const id = body.variables.id;
    let data;
    if (/project\(id/.test(body.query)) data = { project: { environments: { edges: (w.environments || [["env-production-example", "production"], ["env-other-example", "staging"]]).map(([id, name]) => ({ node: { id, name } })) }, volumes: { edges: w.volumes.map((v) => ({ node: { name: v.name, volumeInstances: { edges: v.instances.map((i) => ({ node: { id: i, environmentId: (w.elsewhere || []).includes(i) ? "env-other-example" : "env-production-example" } })) } } })) } } };
    else if (/volumeInstanceBackupScheduleList/.test(body.query)) data = { volumeInstanceBackupScheduleList: w.schedules[id] };
    else if (/volumeInstanceBackupList/.test(body.query)) data = { volumeInstanceBackupList: w.backups[id] };
    return { ok: true, status: 200, json: async () => ({ data }) };
  };
  return { fetchImpl, calls };
};
const ENV = { RAILWAY_TOKEN: TOKEN, RAILWAY_PROJECT_ID: PROJECT, SNAPSHOT_DATABASE_VOLUME: DB, SNAPSHOT_STORE_VOLUME: STORE };
const runWith = async (stub, env = ENV, keepDays = KEEP) => { const logged = []; const out = await run({ env, keepDays, fetchImpl: stub.fetchImpl, log: (l) => logged.push(l) }); return { out, logged: logged.join("\n") }; };

{
  const s = stubOf(world());
  const { out, logged } = await runWith(s);
  ok(out.ok === true && s.calls.length === 5, `a clean project passes in one project read and two reads a disk (${s.calls.length} reads; ${out.findings.join("; ") || "no finding"})`);
  ok(s.calls.every((c) => c.url === RAILWAY_GRAPHQL && c.method === "POST" && c.auth === `Bearer ${TOKEN}`) && new URL(RAILWAY_GRAPHQL).hostname === "backboard.railway.com", "the token goes to the provider's API host only");
  ok(s.calls.every((c) => /^query\(/.test(c.query) && !/mutation/i.test(c.query)), "every request is a query: nothing is changed");
  ok(s.calls[0].variables.id === PROJECT && s.calls.slice(1).every((c) => Object.values(INST).includes(c.variables.id)), "the project by its id, then each of its disks");
  ok(!logged.includes(TOKEN) && !logged.includes(PROJECT) && !logged.includes(DB) && !logged.includes(STORE) && !Object.values(INST).some((i) => logged.includes(i)), "the log carries no token, id or disk name");
  ok(/database disk: schedule DAILY, 1 snapshot\(s\), longest kept 6 day\(s\)/.test(logged) && /shared store disk: schedule off, 0 snapshot\(s\)/.test(logged) && /2 disk\(s\) read; every rule held/.test(logged), "the log says what was measured");

  const disks = await readDisks({ token: TOKEN, projectId: PROJECT, fetchImpl: stubOf(world()).fetchImpl });
  ok(disks.length === 2 && disks.every((d) => d.production === true) && disks[0].schedules.join() === "DAILY" && disks[0].backups.length === 1 && disks[0].backups[0].daily === true && !("name" in disks[0].backups[0]) && !("id" in disks[0]), "the read hands on kinds, times and whether each snapshot is a daily one, no snapshot name and no id");
}
{
  const cases = [
    ["a schedule on the shared store's disk", world({ schedules: { [INST.db]: [{ kind: "DAILY" }], [INST.store]: [{ kind: "DAILY" }, { kind: "WEEKLY" }] } }), /shared store disk: a snapshot schedule is on \(DAILY, WEEKLY\)/],
    ["a database disk on WEEKLY", world({ schedules: { [INST.db]: [{ kind: "WEEKLY" }], [INST.store]: [] } }), /database disk: the snapshot schedule is WEEKLY/],
    ["a snapshot kept 30 days", world({ backups: { [INST.db]: [row("before a patch", 0, 30)], [INST.store]: [] } }), /database disk: the snapshot made 2026-12-20 is kept 30 days/],
    ["a snapshot with no expiry", world({ backups: { [INST.db]: [row("locked", 0, null)], [INST.store]: [] } }), /database disk: the snapshot made 2026-12-20 has no expiry/],
    ["a daily snapshot kept 8 days", world({ backups: { [INST.db]: [row(DAILY, 0, 6), row(DAILY, 1, 8)], [INST.store]: [] } }), /^database disk: the daily snapshot made 2026-12-21 is kept 8 days, and the page says each is deleted within 7$/],
    ["a weekly snapshot on the database disk", world({ backups: { [INST.db]: [row(DAILY, 0, 6), row("Weekly Schedule", 1, 6)], [INST.store]: [] } }), /^database disk: the snapshot made 2026-12-21 is not one of the daily ones/],
    ["a pre-patch snapshot on the database disk", world({ backups: { [INST.db]: [row(DAILY, 0, 6), row("Pre-Security-Patch Backup", 2, 6)], [INST.store]: [] } }), /^database disk: the snapshot made 2026-12-22 is not one of the daily ones/],
    ["a snapshot under an unknown name", world({ backups: { [INST.db]: [row("before a patch", 3, 1)], [INST.store]: [] } }), /^database disk: the snapshot made 2026-12-23 is not one of the daily ones/],
    ["a snapshot with no name", world({ backups: { [INST.db]: [row(undefined, 4, 1)], [INST.store]: [] } }), /^database disk: the snapshot made 2026-12-24 is not one of the daily ones/],
    ["schedules answered as null", world({ schedules: { [INST.db]: null, [INST.store]: [] } }), /database disk: its snapshot schedules were not read/],
    ["snapshots answered as null", world({ backups: { [INST.db]: [], [INST.store]: null } }), /shared store disk: its snapshots were not read/],
    ["two production disks under the database's name", world({ volumes: [{ name: DB, instances: [INST.db, "aaaaaaaa-0000-4000-8000-000000000003"] }, { name: STORE, instances: [INST.store] }], schedules: { [INST.db]: [{ kind: "DAILY" }], [INST.store]: [], "aaaaaaaa-0000-4000-8000-000000000003": [] }, backups: { [INST.db]: [], [INST.store]: [], "aaaaaaaa-0000-4000-8000-000000000003": [] } }), /2 production disks carry the database disk's name/],
  ];
  for (const [name, w, re] of cases) {
    const { out, logged } = await runWith(stubOf(w));
    ok(has(out, re) && /needs review/.test(logged) && !/before a patch|locked|Weekly Schedule|Pre-Security-Patch|Daily Schedule/.test(logged), `through the read: ${name} is a finding`);
  }
}
{
  // Fail closed: every way the read can fail is a finding, and nothing is sent without a token.
  const none = stubOf(world());
  const a = await runWith(none, { ...ENV, RAILWAY_TOKEN: "" });
  ok(has(a.out, /^not measured: RAILWAY_TOKEN is not set$/) && none.calls.length === 0, "no token: a finding that says so, and no request is made");
  const b = await runWith(stubOf(world()), { ...ENV, RAILWAY_PROJECT_ID: "" });
  ok(has(b.out, /^not measured: RAILWAY_PROJECT_ID is not set$/), "no project id: a finding that says so");
  for (const status of [401, 403]) {
    const r = await runWith(stubOf(world(), { status }));
    ok(has(r.out, new RegExp(`^not measured: the provider refused the token \\(HTTP ${status}\\)`)), `a token refused with ${status}: a finding that says so`);
  }
  const refused = await runWith(stubOf(world(), { errors: [{ message: `Not Authorized for project ${PROJECT} with ${TOKEN}` }] }));
  ok(has(refused.out, /^not measured: the read of the project's disks was refused: Not Authorized for project \[id\] with \[token\]$/) && !refused.logged.includes(PROJECT) && !refused.logged.includes(TOKEN), "an API error is a finding, with its id and the token taken out of the line");
  ok(has((await runWith(stubOf(world(), { status: 500 }))).out, /^not measured: the read of the project's disks answered HTTP 500$/), "an HTTP 500 is a finding");
  ok(has((await runWith(stubOf(world(), { hang: true }))).out, /^not measured: the read of the project's disks did not answer \(TimeoutError\)$/), "a read that times out is a finding");
  ok(has((await runWith(stubOf(world(), { raw: null }))).out, /answered no data/) && has((await runWith(stubOf(world(), { raw: { data: null } }))).out, /answered no data/), "an answer with no data is a finding");
  ok(has((await runWith(stubOf(world(), { raw: { data: { project: null } } }))).out, /the project's disks were not a list/), "a project that is not found is a finding");
  ok(has((await runWith(stubOf(world(), { raw: { data: { project: { environments: { edges: [{ node: { id: "e", name: "production" } }] }, volumes: { edges: [{ node: { name: DB } }] } } } } }))).out, /not in the expected shape/), "a disk in another shape is a finding");
  const THIRD = "aaaaaaaa-0000-4000-8000-000000000003";
  const copy = (sched) => world({ volumes: [{ name: DB, instances: [INST.db, THIRD] }, { name: STORE, instances: [INST.store] }], elsewhere: [THIRD], schedules: { [INST.db]: [{ kind: "DAILY" }], [INST.store]: [], [THIRD]: sched }, backups: { [INST.db]: [], [INST.store]: [], [THIRD]: [] } });
  ok((await runWith(stubOf(copy([])))).out.ok === true && has((await runWith(stubOf(copy([{ kind: "WEEKLY" }])))).out, /^another disk \(1\): a snapshot schedule is on \(WEEKLY\)/), "through the read: a copy of the database disk in another environment is held to no schedule, and is not the production disk");
  ok(has((await runWith(stubOf(world({ environments: [["e1", "staging"]] })))).out, /0 environments are named production, expected 1/) && has((await runWith(stubOf(world(), { raw: { data: { project: { volumes: { edges: [] } } } } }))).out, /the project's environments were not a list/), "no production environment in the answer is a finding");
  const many = world({ volumes: [{ name: DB, instances: Array.from({ length: MAX_DISKS + 1 }, (_, i) => `aaaaaaaa-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`) }] });
  const m = stubOf(many), mr = await runWith(m);
  ok(has(mr.out, new RegExp(`the project has ${MAX_DISKS + 1} disks, over the ${MAX_DISKS} one run reads`)) && m.calls.length === 1, "more disks than one run reads is a finding, and the run stays bounded");
  // A failure on a later read (one disk's snapshots) fails the whole run.
  let n = 0; const base = stubOf(world());
  const late = { fetchImpl: async (u, o) => (++n === 3 ? { ok: false, status: 502, json: async () => null } : base.fetchImpl(u, o)) };
  ok(has((await runWith(late)).out, /^not measured: the read of a disk's snapshots answered HTTP 502$/), "a failed read of one disk's snapshots is a finding, even with the schedules read");
  ok(has((await runWith(stubOf(world()), ENV, NaN)).out, /the keep days are not a whole number of days/), "keep days that were not handed in are a finding");
  ok(quietMessage(`x ${PROJECT} ${TOKEN}\nsecond line`, TOKEN) === "x [id] [token]" && quietMessage("y".repeat(500)).length === 160, "a message for the log is one short line without ids or the token");
}

// ---- the workflow ------------------------------------------------------------------
{
  const text = readFileSync(new URL("../.github/workflows/disk-snapshots.yml", import.meta.url), "utf8");
  const wf = load(text), on = wf.on ?? wf.true;
  ok(Array.isArray(on?.schedule) && on.schedule.length === 1 && cronMaxGapHours(on.schedule.map((c) => c.cron)) <= 24 && !("push" in on) && !("pull_request" in on), "disk-snapshots.yml runs daily (and by hand), never on a push");
  ok(wf.permissions?.contents === "read" && Object.keys(wf.permissions).length === 1, "the workflow level holds contents read only");
  const { limit, read, page } = wf.jobs;
  const runs = (job) => job.steps.map((s) => String(s.run || "")).join("\n");
  const installs = (job) => /npm (ci|install|rebuild)/.test(runs(job));
  for (const [name, job] of Object.entries(wf.jobs)) ok(job["timeout-minutes"] > 0 && job["timeout-minutes"] <= 15, `${name} has a timeout`);

  ok(installs(limit) && !/secrets\.|github\.token/.test(JSON.stringify(limit)) && !limit.environment && !limit.permissions, "the limit job installs, and holds no secret, no token and no environment");
  ok(/node scripts\/disk-snapshots-check\.js --print-keep-days/.test(runs(limit)) && limit.outputs?.keep_days === "${{ steps.keep.outputs.keep_days }}", "it reads the keep days from the script, which reads backupKeepDays()");

  const readStep = read.steps.find((s) => /disk-snapshots-check\.js --keep-days/.test(String(s.run || "")));
  const readers = Object.entries(wf.jobs).filter(([, job]) => /secrets\./.test(JSON.stringify(job))).map(([n]) => n);
  ok(read.environment === PROTECTED_ENVIRONMENT && readers.join() === "read" && !/secrets\./.test(JSON.stringify({ ...wf, jobs: null })), "the provider token is read by the read job alone, under the production environment");
  ok(!installs(read) && !read.permissions && !/github\.token|GH_TOKEN|GITHUB_TOKEN/.test(JSON.stringify(read)), "the read job installs nothing and holds no GitHub token");
  ok(readStep && readStep.env.RAILWAY_TOKEN === "${{ secrets.RAILWAY_TOKEN }}" && !read.env && read.steps.filter((s) => /secrets\./.test(JSON.stringify(s))).length === 1, "the token is at step scope, on the one step that reads");
  ok(readStep.env.RAILWAY_PROJECT_ID === "${{ vars.RAILWAY_PROJECT_ID }}" && readStep.env.SNAPSHOT_DATABASE_VOLUME === "${{ vars.SNAPSHOT_DATABASE_VOLUME }}" && readStep.env.SNAPSHOT_STORE_VOLUME === "${{ vars.SNAPSHOT_STORE_VOLUME }}" && !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text), "the project and the disks come from repository variables: no id is in the file");
  ok(readStep.env.KEEP_DAYS === "${{ needs.limit.outputs.keep_days }}" && /--keep-days "\$KEEP_DAYS"/.test(readStep.run) && [read.needs].flat().includes("limit"), "the limit handed to the read is the limit job's");
  ok(["RAILWAY_TOKEN", "RAILWAY_PROJECT_ID", "SNAPSHOT_DATABASE_VOLUME", "SNAPSHOT_STORE_VOLUME"].every((v) => readStep.run.includes(`echo "::add-mask::$${v}"`)), "the token, the project id and the disk names are masked in the log");
  ok(!/\$\{\{\s*inputs\./.test(runs(read)) && /FORCE_FAIL/.test(readStep.run), "the dispatch input reaches the step through its env");

  ok(page.if === "always()" && [page.needs].flat().includes("read") && page.permissions?.issues === "write" && page.permissions?.contents === "read" && Object.keys(page.permissions).length === 2 && !installs(page) && !page.environment && !/secrets\./.test(JSON.stringify(page)), "the page job always runs, may write issues, installs nothing and holds no provider token");
  const pageRun = runs(page);
  ok(/TITLE="Scheduled check needs review: disk-snapshots"/.test(pageRun) && /case "\$READ_RESULT" in success\) RESULT=0 ;; \*\) RESULT=1 ;; esac/.test(pageRun) && /node scripts\/check-issue\.js --title "\$TITLE" --trust-owner/.test(pageRun) && /gh issue close/.test(pageRun), "any read result but success files the fixed-title issue (a skipped or cancelled read too), and success closes it");

  const src = readFileSync(new URL("./disk-snapshots-check.js", import.meta.url), "utf8");
  ok(!/^import .* from "(?!node:)/m.test(src) && /await import\("\.\.\/src\/backup\.js"\)/.test(src), "the script imports node built-ins only, and reaches backupKeepDays() only when asked to print it");
  ok(!/console\.(log|error)\([^)]*(token|RAILWAY_TOKEN)\b/i.test(src.replace(/\/\/.*$/gm, "")), "the script never prints the token");

  const table = JSON.parse(readFileSync(new URL("./scheduled-checks.json", import.meta.url), "utf8"));
  const row = table.checks.find((c) => c.file === "disk-snapshots.yml");
  ok(row && row.windowHours >= 25 && row.windowHours <= 36 && row.restarts === true && JSON.stringify(row.inputs) === "{}", "the catch-up starts it when GitHub does not, at most once a window (its token could restart production)");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
