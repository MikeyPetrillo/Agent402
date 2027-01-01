#!/usr/bin/env node
// The hosting provider's disk snapshots, once a day (read only).
//
// /privacy says the provider takes a snapshot of the database's disk each day
// and deletes each one within a week, and that a deletion reaches the last
// backup or snapshot that still holds the record within backupKeepDays() days
// (src/backup.js). Those are settings on the provider, which nothing in the
// code sets: a new database service starts with daily, weekly and monthly
// snapshots on, and a patch leaves a manual snapshot behind. This reads the
// settings back from the provider's API and holds them to the page:
//
//   - the database disk has exactly one snapshot schedule, DAILY;
//   - the shared store's disk has none;
//   - any other disk of the project has none: a store added later, or a copy
//     of either disk in an environment other than production, is held to
//     "off";
//   - every snapshot on the database disk is one of the scheduled daily ones,
//     told by the name the provider gives them, and expires within
//     DAILY_SNAPSHOT_MAX_DAYS of when it was made ("within a week"); a snapshot
//     under any other name there (a manual one, a weekly one, one a patch left
//     behind) is a finding however short its life, since the page says daily
//     snapshots are the only ones;
//   - no snapshot on any disk lives longer than the keep days, from when it
//     was made to when it expires, and none is without an expiry.
//
// It fails closed. A missing or refused token, an unset variable, a disk that
// is not found, a read that fails or an answer in another shape is a finding
// that says so, never a pass. The log names disks by their part ("database
// disk", "shared store disk", "another disk"), never by an id or a name.
//
//   RAILWAY_TOKEN=... RAILWAY_PROJECT_ID=... SNAPSHOT_DATABASE_VOLUME=... SNAPSHOT_STORE_VOLUME=... \
//     node scripts/disk-snapshots-check.js --keep-days 14
//   node scripts/disk-snapshots-check.js --print-keep-days   # backupKeepDays(), for the workflow's limit job
//
// Exit 0: every rule held. Exit 1: a finding, or the read did not finish.
// The token only reads here, and goes to the one API host below.
import { pathToFileURL } from "node:url";

export const RAILWAY_GRAPHQL = "https://backboard.railway.com/graphql/v2";
export const READ_TIMEOUT_MS = 30_000;
/** The most disks one run reads (two reads each); more is a finding, not a longer run. */
export const MAX_DISKS = 12;
export const DATABASE_SCHEDULE = "DAILY";
/** The name the provider's API gives a snapshot its daily schedule made. Any other name is not a daily snapshot. */
export const DAILY_SNAPSHOT_NAME = "Daily Schedule";
/**
 * The most days a daily snapshot of the database disk may live, from when it
 * was made to when it expires. It is the "within a week" of the sentence in
 * src/privacy.js ("takes a snapshot of the database's disk each day and
 * deletes each one within a week"): scripts/test-disk-snapshots-check.js reads
 * that sentence from the page source and fails when the two differ.
 */
export const DAILY_SNAPSHOT_MAX_DAYS = 7;
const DAY_MS = 86_400_000;

export const PRODUCTION_ENVIRONMENT = "production";
const PROJECT_QUERY = "query($id:String!){ project(id:$id){ environments { edges { node { id name } } } volumes { edges { node { name volumeInstances { edges { node { id environmentId } } } } } } } }";
const SCHEDULES_QUERY = "query($id:String!){ volumeInstanceBackupScheduleList(volumeInstanceId:$id){ kind } }";
const BACKUPS_QUERY = "query($id:String!){ volumeInstanceBackupList(volumeInstanceId:$id){ name createdAt expiresAt } }";

const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

/** Whether a snapshot's name marks it as one the daily schedule made. Anything else, a missing name included, is not. */
export const isDailySnapshotName = (name) => typeof name === "string" && same(name, DAILY_SNAPSHOT_NAME);

/**
 * The decision, with nothing read here: { ok, findings, lines }.
 *
 * `disks`: one per disk instance the read found, { volume, production,
 * schedules, backups } where `production` says the instance is the production
 * environment's, `schedules` is the list of schedule kinds and `backups` the list of
 * { createdAt, expiresAt, daily } where `daily` is true only for a snapshot the
 * daily schedule made (isDailySnapshotName); either is null when its read did
 * not answer a list.
 * `databaseVolume` and `storeVolume`: the two disks' names as the provider
 * lists them. `keepDays`: backupKeepDays(). `error`: why the read did not
 * finish, when it did not.
 */
export function judgeSnapshots({ disks, databaseVolume, storeVolume, keepDays, error = "" } = {}) {
  const findings = [], lines = [];
  if (error) findings.push(`not measured: ${error}`);
  const keep = Number(keepDays);
  if (!Number.isInteger(keep) || keep < 1) findings.push("not measured: the keep days are not a whole number of days");
  if (!String(databaseVolume || "").trim()) findings.push("not measured: SNAPSHOT_DATABASE_VOLUME is not set");
  if (!String(storeVolume || "").trim()) findings.push("not measured: SNAPSHOT_STORE_VOLUME is not set");
  if (String(databaseVolume || "").trim() && same(databaseVolume, storeVolume)) findings.push("not measured: SNAPSHOT_DATABASE_VOLUME and SNAPSHOT_STORE_VOLUME name the same disk");
  if (findings.length) return { ok: false, findings, lines };
  if (!Array.isArray(disks)) return { ok: false, findings: ["not measured: the disks were not read"], lines };

  // The page speaks of the production stores: a disk under either name in another environment is "another disk".
  const partOf = (d) => (d?.production !== true ? "other" : same(d?.volume, databaseVolume) ? "database" : same(d?.volume, storeVolume) ? "store" : "other");
  const count = { database: 0, store: 0, other: 0 };
  for (const d of disks) {
    const part = partOf(d);
    count[part]++;
    const label = part === "database" ? "database disk" : part === "store" ? "shared store disk" : `another disk (${count.other})`;
    if (!Array.isArray(d?.schedules) || d.schedules.some((k) => typeof k !== "string" || !k)) { findings.push(`${label}: its snapshot schedules were not read`); continue; }
    if (!Array.isArray(d?.backups)) { findings.push(`${label}: its snapshots were not read`); continue; }
    const kinds = d.schedules.map((k) => k.toUpperCase()).sort();
    if (part === "database") {
      if (kinds.length !== 1 || kinds[0] !== DATABASE_SCHEDULE) findings.push(`${label}: the snapshot schedule is ${kinds.join(", ") || "off"}, and the page says ${DATABASE_SCHEDULE} only`);
    } else if (kinds.length) {
      findings.push(`${label}: a snapshot schedule is on (${kinds.join(", ")}), and the page names none for it`);
    }
    let longest = 0;
    for (const b of d.backups) {
      const made = Date.parse(b?.createdAt);
      if (!Number.isFinite(made)) { findings.push(`${label}: a snapshot's creation time was not read`); continue; }
      const day = new Date(made).toISOString().slice(0, 10);
      // The page promises daily snapshots only on the database disk: any other one is a finding, whatever its life.
      const daily = b.daily === true;
      if (part === "database" && !daily) findings.push(`${label}: the snapshot made ${day} is not one of the daily ones, and the page says daily snapshots only`);
      if (b.expiresAt === null || b.expiresAt === undefined || b.expiresAt === "") { findings.push(`${label}: the snapshot made ${day} has no expiry`); continue; }
      const ends = Date.parse(b.expiresAt);
      if (!Number.isFinite(ends)) { findings.push(`${label}: the expiry of the snapshot made ${day} was not read`); continue; }
      const life = (ends - made) / DAY_MS;
      longest = Math.max(longest, life);
      if (ends - made > keep * DAY_MS) findings.push(`${label}: the snapshot made ${day} is kept ${Math.ceil(life)} days, over the ${keep} the page says`);
      else if (part === "database" && daily && ends - made > DAILY_SNAPSHOT_MAX_DAYS * DAY_MS) findings.push(`${label}: the daily snapshot made ${day} is kept ${Math.ceil(life)} days, and the page says each is deleted within ${DAILY_SNAPSHOT_MAX_DAYS}`);
    }
    lines.push(`${label}: schedule ${kinds.join(", ") || "off"}, ${d.backups.length} snapshot(s), longest kept ${Math.ceil(longest)} day(s)`);
  }
  // The two disks the page speaks of were each read once: a check that found
  // neither would pass having measured nothing.
  if (count.database !== 1) findings.push(`not measured: ${count.database} production disks carry the database disk's name, expected 1`);
  if (count.store !== 1) findings.push(`not measured: ${count.store} production disks carry the shared store disk's name, expected 1`);
  return { ok: findings.length === 0, findings, lines };
}

/** A message safe for a public log: no id-shaped text, none of the token, one short line. */
export function quietMessage(text, token = "") {
  let t = String(text ?? "").split("\n")[0];
  if (token) t = t.split(token).join("[token]");
  return t.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "[id]").slice(0, 160);
}

/**
 * Read every disk of the project: [{ volume, production, schedules, backups }].
 * A snapshot's name is read only to say whether it is a daily one, and is not
 * handed on. Throws
 * with a short reason when the token or the project id is missing, the API
 * refuses or errors, or an answer is not the expected shape.
 */
export async function readDisks({ token, projectId, fetchImpl = fetch, url = RAILWAY_GRAPHQL } = {}) {
  if (!String(token || "").trim()) throw new Error("RAILWAY_TOKEN is not set");
  if (!String(projectId || "").trim()) throw new Error("RAILWAY_PROJECT_ID is not set");
  const gql = async (what, query, variables) => {
    let r, out;
    try {
      r = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      out = await r.json().catch(() => null);
    } catch (e) { throw new Error(`the read of ${what} did not answer (${quietMessage(e?.name || "error")})`); }
    if (r.status === 401 || r.status === 403) throw new Error(`the provider refused the token (HTTP ${r.status}) on the read of ${what}`);
    if (!r.ok) throw new Error(`the read of ${what} answered HTTP ${r.status}`);
    if (out?.errors?.length) throw new Error(`the read of ${what} was refused: ${quietMessage(out.errors[0]?.message, token)}`);
    if (!out || typeof out.data !== "object" || out.data === null) throw new Error(`the read of ${what} answered no data`);
    return out.data;
  };
  const project = await gql("the project's disks", PROJECT_QUERY, { id: projectId });
  const edges = project?.project?.volumes?.edges;
  if (!Array.isArray(edges)) throw new Error("the project's disks were not a list");
  const envs = project.project.environments?.edges;
  if (!Array.isArray(envs)) throw new Error("the project's environments were not a list");
  const production = envs.filter((e) => same(e?.node?.name, PRODUCTION_ENVIRONMENT) && typeof e.node.id === "string" && e.node.id).map((e) => e.node.id);
  if (production.length !== 1) throw new Error(`${production.length} environments are named ${PRODUCTION_ENVIRONMENT}, expected 1`);
  const instances = [];
  for (const e of edges) {
    const inner = e?.node?.volumeInstances?.edges;
    if (typeof e?.node?.name !== "string" || !Array.isArray(inner)) throw new Error("a disk of the project was not in the expected shape");
    for (const i of inner) {
      if (typeof i?.node?.id !== "string" || !i.node.id || typeof i.node.environmentId !== "string" || !i.node.environmentId) throw new Error("a disk of the project carried no id or no environment");
      instances.push({ volume: e.node.name, id: i.node.id, production: i.node.environmentId === production[0] });
    }
  }
  if (instances.length > MAX_DISKS) throw new Error(`the project has ${instances.length} disks, over the ${MAX_DISKS} one run reads`);
  const disks = [];
  for (const inst of instances) {
    const s = await gql("a disk's snapshot schedules", SCHEDULES_QUERY, { id: inst.id });
    const b = await gql("a disk's snapshots", BACKUPS_QUERY, { id: inst.id });
    const schedules = s.volumeInstanceBackupScheduleList, backups = b.volumeInstanceBackupList;
    disks.push({
      volume: inst.volume,
      production: inst.production,
      schedules: Array.isArray(schedules) ? schedules.map((x) => x?.kind) : null,
      backups: Array.isArray(backups) ? backups.map((x) => ({ createdAt: x?.createdAt, expiresAt: x?.expiresAt, daily: isDailySnapshotName(x?.name) })) : null,
    });
  }
  return disks;
}

/** Read and judge. Never throws: a read that fails is the finding. */
export async function run({ env = process.env, keepDays, fetchImpl = fetch, log = console.log } = {}) {
  let disks = null, error = "";
  try { disks = await readDisks({ token: env.RAILWAY_TOKEN, projectId: env.RAILWAY_PROJECT_ID, fetchImpl }); } catch (e) { error = quietMessage(e?.message || e, env.RAILWAY_TOKEN); }
  const out = judgeSnapshots({ disks, databaseVolume: env.SNAPSHOT_DATABASE_VOLUME, storeVolume: env.SNAPSHOT_STORE_VOLUME, keepDays, error });
  for (const l of out.lines) log(l);
  for (const f of out.findings) log(`FINDING - ${f}`);
  log(`disk-snapshots: ${out.findings.length} finding(s), ${disks ? disks.length : 0} disk(s) read; ${out.ok ? "every rule held" : "needs review"}`);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const argv = process.argv.slice(2);
  if (argv.includes("--print-keep-days")) {
    // The number the page prints. Read where the packages are installed (the
    // backup module reaches the state database's client), never beside the token.
    const { backupKeepDays } = await import("../src/backup.js");
    console.log(String(backupKeepDays()));
    process.exit(0);
  }
  const i = argv.indexOf("--keep-days");
  const given = i >= 0 ? String(argv[i + 1] ?? "") : "";
  const keepDays = /^\d{1,3}$/.test(given) ? Number(given) : NaN;
  const out = await run({ keepDays });
  process.exit(out.ok ? 0 : 1);
}
