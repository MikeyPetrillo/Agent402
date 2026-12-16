// The heartbeat's dependency alert age check: scripts/dependabot-alert-check.js
// run as the workflow runs it, against a stub GitHub API on port 0, and the
// heartbeat.yml step's own shell run with gh stubbed (nothing reaches GitHub).
//
// Pages on an open critical alert older than 48 h or an open high one older
// than 168 h; not on a younger one, an acknowledged GHSA id or alert number
// (DEPENDABOT_ALERT_ACK), a fixed or dismissed alert, or a medium or low one
// the answer holds; reads every cursor page; a refused or missing read is
// "unreadable", its own issue, never a pass. The issue is public: the fixed
// text through scripts/check-issue.js (no alert number, GHSA id, package,
// severity, age or count), opened once and never commented on while open;
// numbers, ids and ages go to the job log only. Never advisory text, a package
// name, a manifest path or the token anywhere.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import http from "node:http";
import { readFile, mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { load as yamlLoad } from "js-yaml";
import { classify, parseAck } from "./dependabot-alert-check.js";
import { TITLE_RE, OPEN_BODY_RE, STILL_BODY_RE, CLOSE_BODY_RE } from "./lib/monitor-issue-text.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "dependabot-alert-check.js");
const TOKEN = "github_pat_STUBTOKEN0123456789";
const SECRET_TEXT = "Prototype pollution in the parser";
const PKG = "left-padder-zz";
const MANIFEST = "services/private-manifest/package-lock.json";

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.error(`FAIL - ${name}: ${e?.stack || e}`); }
}

const hoursAgo = (h) => new Date(Date.now() - h * 3.6e6).toISOString();
const alert = (number, id, severity, h, state = "open") => ({
  number, state, created_at: hoursAgo(h),
  dependency: { package: { ecosystem: "npm", name: PKG }, manifest_path: MANIFEST, scope: "runtime" },
  security_advisory: { ghsa_id: id, severity, summary: SECRET_TEXT, description: SECRET_TEXT },
  security_vulnerability: { package: { ecosystem: "npm", name: PKG }, severity, vulnerable_version_range: "< 9.9.9" },
});
const CRIT = "GHSA-2222-3333-4444";
const CRIT2 = "GHSA-5555-6666-7777";
const HIGH = "GHSA-8888-9999-cccc";
const MED = "GHSA-ffff-gggg-hhhh";

// scenario: { status, pages: [[...], ...], foreignNext }
let scenario = { status: 200, pages: [[]] };
const seen = [];
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  seen.push({ path: u.pathname, state: u.searchParams.get("state"), severity: u.searchParams.get("severity"), page: u.searchParams.get("page"), auth: req.headers.authorization || "" });
  // The first page is under /repos/; GitHub's next links point at /repositories/<id>/ on the same origin.
  if (u.pathname !== "/repos/o/r/dependabot/alerts" && u.pathname !== "/repositories/42/dependabot/alerts") { res.writeHead(404); return res.end("{}"); }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end(JSON.stringify({ message: "Bad credentials" })); }
  if (scenario.status !== 200) { res.writeHead(scenario.status); return res.end(JSON.stringify({ message: SECRET_TEXT })); }
  const cursor = u.searchParams.get("after");
  const page = cursor ? Number(Buffer.from(cursor, "base64url").toString()) : 1;
  const rows = scenario.pages[page - 1] || [];
  const headers = { "content-type": "application/json" };
  if (page < scenario.pages.length) {
    const after = Buffer.from(String(page + 1)).toString("base64url");
    // GitHub writes the list value as critical%2Chigh; rawComma sends a bare comma, which must not split the entry.
    const sev = scenario.rawComma ? "critical,high" : "critical%2Chigh";
    const next = scenario.foreignNext ? "http://192.0.2.1/next" : `http://127.0.0.1:${server.address().port}/repositories/42/dependabot/alerts?state=open&severity=${sev}&per_page=100&after=${after}`;
    headers.link = `<${next}>; rel="next", <http://127.0.0.1/first>; rel="first"`;
  }
  res.writeHead(200, headers);
  res.end(JSON.stringify(rows));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const API = `http://127.0.0.1:${server.address().port}`;

const dir = await mkdtemp(path.join(tmpdir(), "dep-alerts-"));

function collect(child) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const runNode = (args, env) => collect(spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] }));
const runBash = (stepText, env) => collect(spawn("bash", ["-eo", "pipefail", "-c", stepText], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] }));

const baseEnv = (extra = {}) => {
  const env = {
    ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_API_URL: API, DEPENDABOT_READ_TOKEN: TOKEN,
    DEPENDABOT_ALERT_ACK: "", DEPENDABOT_ALERT_MAX_HOURS: "", DEPENDABOT_HIGH_ALERT_MAX_HOURS: "", ...extra,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return env;
};

async function script(sc, extra = {}) {
  scenario = sc;
  return runNode([SCRIPT], baseEnv(extra));
}

const noLeak = (r) => {
  for (const text of [r.stdout, r.stderr]) {
    assert.ok(!text.includes(TOKEN), "the token is never printed");
    assert.ok(!text.includes(SECRET_TEXT), "advisory text is never printed");
    assert.ok(!text.includes(PKG), "the package name is never printed");
    assert.ok(!text.includes(MANIFEST), "the manifest path is never printed");
  }
};
// What reaches the public issue: fixed text, no number, id, age or count.
const publicText = (text) => {
  assert.ok(OPEN_BODY_RE.test(text) || STILL_BODY_RE.test(text) || CLOSE_BODY_RE.test(text), `the fixed issue text: ${text}`);
  assert.ok(!/GHSA-/i.test(text), `no GHSA id in the public issue: ${text}`);
  assert.ok(!/critical|high\b/i.test(text), `no severity in the public issue: ${text}`);
  const rest = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/g, "").replace(/Run: \S*/g, "");
  assert.ok(!/\d/.test(rest), `no number, age or count in the public issue: ${text}`);
};

// classify, offline
await check("classify: limits per severity, acked by GHSA id or alert number, other states and severities ignored", () => {
  const now = Date.now();
  const rows = [alert(1, CRIT, "critical", 49), alert(2, CRIT2, "critical", 47), alert(3, HIGH, "high", 169), alert(4, MED, "medium", 900), alert(5, CRIT, "critical", 900, "fixed"), alert(6, CRIT, "critical", 900, "dismissed")];
  let r = classify(rows, { now });
  assert.deepEqual(r.stale.map((x) => x.number), [3, 1], "the high past 168 h and the critical past 48 h, oldest first");
  assert.equal(r.open, 3, "only open critical and high rows count");
  assert.equal(r.critical, 2);
  r = classify(rows, { now, ack: parseAck(` ${CRIT.toLowerCase()} , #3`) });
  assert.deepEqual(r.stale, [], "a GHSA id and an alert number with # both acknowledge");
  assert.equal(r.acked, 2, "the GHSA id and the alert number each acknowledge their own open alert");
  r = classify(rows, { now, criticalMaxHours: 10, highMaxHours: 1000 });
  assert.deepEqual(r.stale.map((x) => x.number), [1, 2], "the limits are the caller's");
  // control: an alert whose severity sits only on the advisory still counts
  const advOnly = { ...alert(7, CRIT, "critical", 60), security_vulnerability: {} };
  assert.equal(classify([advOnly], { now }).stale.length, 1, "severity read from the advisory when the vulnerability has none");
  // an unparseable created_at is treated as old, never as young
  assert.equal(classify([{ ...alert(8, CRIT, "critical", 1), created_at: "nope" }], { now }).stale.length, 1, "an unknown age pages");
});

await check("an open critical alert older than 48 h pages with its number, id and age in the log", async () => {
  const r = await script({ status: 200, pages: [[alert(158, CRIT, "critical", 70)]] });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /1 past the limit/);
  assert.match(r.stdout, new RegExp(`#158 ${CRIT} 70 h \\(limit 48 h\\)`), "the number, id and age go to the job log");
  noLeak(r);
  const last = seen.at(-1);
  assert.equal(last.state, "open", "the read asks for state=open");
  assert.equal(last.severity, "critical,high", "the read asks for critical and high");
  assert.equal(last.page, null, "no page= parameter (the alerts list pages by cursor)");
  assert.equal(last.auth, `Bearer ${TOKEN}`, "the read carries the read token");
});

await check("control: an open critical alert younger than 48 h and a high one younger than 168 h do not page", async () => {
  const r = await script({ status: 200, pages: [[alert(1, CRIT, "critical", 40), alert(2, HIGH, "high", 150)]] });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /clear \(2 open critical or high, 1 critical, 0 acknowledged, 0 past the limit; limits 48 h critical, 168 h high\)/);
  noLeak(r);
});

await check("an open high alert older than 168 h pages", async () => {
  const r = await script({ status: 200, pages: [[alert(9, HIGH, "high", 200)]] });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, new RegExp(`#9 ${HIGH} 200 h \\(limit 168 h\\)`));
});

await check("the repo variables set the limits; a bad value falls back to the default", async () => {
  let r = await script({ status: 200, pages: [[alert(1, CRIT, "critical", 30)]] }, { DEPENDABOT_ALERT_MAX_HOURS: "24" });
  assert.equal(r.code, 1, r.stdout);
  r = await script({ status: 200, pages: [[alert(2, HIGH, "high", 30)]] }, { DEPENDABOT_HIGH_ALERT_MAX_HOURS: "24" });
  assert.equal(r.code, 1, r.stdout);
  r = await script({ status: 200, pages: [[alert(1, CRIT, "critical", 30)]] }, { DEPENDABOT_ALERT_MAX_HOURS: "-5" });
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /limits 48 h critical/);
});

await check("an acknowledged id or number does not page (case and spaces ignored), others still do", async () => {
  let r = await script({ status: 200, pages: [[alert(158, CRIT, "critical", 70)]] }, { DEPENDABOT_ALERT_ACK: ` ${CRIT.toLowerCase()} , GHSA-xxxx-xxxx-xxxx` });
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /1 acknowledged/);
  r = await script({ status: 200, pages: [[alert(158, CRIT, "critical", 70)]] }, { DEPENDABOT_ALERT_ACK: "158" });
  assert.equal(r.code, 0, r.stdout);
  r = await script({ status: 200, pages: [[alert(158, CRIT, "critical", 70), alert(159, CRIT2, "critical", 90)]] }, { DEPENDABOT_ALERT_ACK: CRIT });
  assert.equal(r.code, 1);
  assert.ok(r.stdout.includes(CRIT2) && !r.stdout.includes(`${CRIT} `), "only the unacknowledged alert is logged");
  noLeak(r);
});

await check("a fixed, dismissed or medium alert in the answer is ignored", async () => {
  const r = await script({ status: 200, pages: [[alert(1, CRIT, "critical", 500, "fixed"), alert(2, CRIT, "critical", 500, "dismissed"), alert(3, MED, "medium", 500), alert(4, HIGH, "high", 1)]] });
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /1 open critical or high/);
});

await check("every cursor page is read: a stale alert on page 2 pages", async () => {
  const before = seen.length;
  const r = await script({ status: 200, pages: [[alert(1, HIGH, "high", 2)], [alert(2, CRIT2, "critical", 60)]] });
  assert.equal(r.code, 1, r.stdout);
  assert.ok(r.stdout.includes(CRIT2));
  noLeak(r);
  assert.equal(seen.length - before, 2, "two pages were read");
  assert.equal(seen.at(-1).path, "/repositories/42/dependabot/alerts", "the next link was followed");
});

await check("a bare comma inside the next link does not split it", async () => {
  const r = await script({ status: 200, pages: [[alert(1, HIGH, "high", 2)], [alert(2, CRIT2, "critical", 60)]], rawComma: true });
  assert.equal(r.code, 1, r.stdout);
  assert.ok(r.stdout.includes(CRIT2));
});

await check("a next page on another origin is unreadable, the token is not sent there", async () => {
  const r = await script({ status: 200, pages: [[alert(1, HIGH, "high", 2)], [alert(2, CRIT2, "critical", 60)]], foreignNext: true });
  assert.equal(r.code, 2, r.stdout);
  assert.match(r.stdout, /UNREADABLE \(next page on another origin\)/);
});

for (const status of [401, 403, 404, 500, 503]) {
  await check(`HTTP ${status} is unreadable, never a pass (403: a token without Dependabot alerts read)`, async () => {
    const r = await script({ status, pages: [[]] });
    assert.equal(r.code, 2, r.stdout);
    assert.match(r.stdout, new RegExp(`UNREADABLE \\(http ${status}\\)`));
    noLeak(r);
  });
}

await check("a wrong token reads 401: unreadable", async () => {
  const r = await script({ status: 200, pages: [[alert(1, CRIT, "critical", 70)]] }, { DEPENDABOT_READ_TOKEN: "wrong" });
  assert.equal(r.code, 2);
  assert.match(r.stdout, /http 401/);
});

await check("a missing token is unreadable, never a skip", async () => {
  const r = await script({ status: 200, pages: [[]] }, { DEPENDABOT_READ_TOKEN: undefined });
  assert.equal(r.code, 2);
  assert.match(r.stdout, /UNREADABLE \(token missing\)/);
});

await check("an unreachable API is unreadable", async () => {
  const r = await script({ status: 200, pages: [[]] }, { GITHUB_API_URL: "http://127.0.0.1:9" });
  assert.equal(r.code, 2);
  assert.match(r.stdout, /UNREADABLE \(network error\)/);
});

// The heartbeat.yml step, run as written with gh stubbed.
const wf = yamlLoad(await readFile(path.join(ROOT, ".github/workflows/heartbeat.yml"), "utf8"));
const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []);
const step = steps.find((s) => String(s.name || "").startsWith("Dependency alert age check"));
const TITLE = "Scheduled check needs review: dependency-alert";
const TITLE2 = "Scheduled check needs review: dependency-alert-read";

await check("heartbeat.yml wires the step: token from the secret, ack and limits from repo variables, never fails the run", async () => {
  assert.ok(step, "heartbeat.yml has the Dependency alert age check step");
  assert.equal(step.env?.DEPENDABOT_READ_TOKEN, "${{ secrets.ADVISORY_READ_TOKEN }}");
  assert.equal(step.env?.DEPENDABOT_ALERT_ACK, "${{ vars.DEPENDABOT_ALERT_ACK }}");
  assert.equal(step.env?.DEPENDABOT_ALERT_MAX_HOURS, "${{ vars.DEPENDABOT_ALERT_MAX_HOURS }}");
  assert.equal(step.env?.DEPENDABOT_HIGH_ALERT_MAX_HOURS, "${{ vars.DEPENDABOT_HIGH_ALERT_MAX_HOURS }}");
  assert.equal(step["if"], "always()");
  assert.equal(step["continue-on-error"], true);
  assert.match(step.run, /node scripts\/dependabot-alert-check\.js/);
  assert.ok(!/\$\{\{/.test(step.run), "no expression is interpolated into the shell");
  assert.ok(TITLE_RE.test(TITLE) && TITLE_RE.test(TITLE2), "both titles are the neutral shape");
  assert.ok(step.run.includes(`TITLE="${TITLE}"`) && step.run.includes(`TITLE2="${TITLE2}"`));
  // the token reaches only this script: no other step passes it under this name
  assert.equal(steps.filter((s) => s.env?.DEPENDABOT_READ_TOKEN).length, 1);
});

await writeFile(path.join(dir, "gh"), `#!/usr/bin/env bash
{ printf 'CALL'; for a in "$@"; do printf ' [%s]' "$a"; done; echo; } >> "${dir}/gh.log"
if [ "$1 $2" = "issue list" ]; then
  case "$*" in
    *"--state open"*"dependency-alert-read"*) cat "${dir}/open2" 2>/dev/null;;
    *"--state open"*"dependency-alert"*) cat "${dir}/open1" 2>/dev/null;;
    *) echo "[]";;
  esac
fi
exit 0
`);
await chmod(path.join(dir, "gh"), 0o755);

async function runStep(sc, { open1 = "", open2 = "", env = {} } = {}) {
  scenario = sc;
  await writeFile(path.join(dir, "open1"), open1);
  await writeFile(path.join(dir, "open2"), open2);
  await rm(path.join(dir, "gh.log"), { force: true });
  const r = await runBash(step.run, baseEnv({
    PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GH_TOKEN: "x",
    GITHUB_SERVER_URL: "https://github.example", GITHUB_RUN_ID: "7", ...env,
  }));
  r.log = await readFile(path.join(dir, "gh.log"), "utf8").catch(() => "");
  return r;
}
const calls = (log, verb) => log.split("\n").filter((l) => l.startsWith(`CALL [issue] [${verb}]`));
// Every body and comment the step posts, as the stub logged them.
const posted = (log) => log.split("\n").filter((l) => l.startsWith("CALL")).flatMap((l) => { const m = l.match(/\[--(?:comment|body)\] \[([^\]]*)\]/); return m ? [m[1]] : []; });

await check("step: stale and no issue open -> one issue created through check-issue.js with the fixed text; ids and ages in the log only", async () => {
  const r = await runStep({ status: 200, pages: [[alert(158, CRIT, "critical", 70), alert(2, HIGH, "high", 2)]] });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const created = calls(r.log, "create");
  assert.equal(created.length, 1, r.log);
  assert.ok(created[0].includes(`[${TITLE}]`));
  assert.ok(!r.log.includes(CRIT) && !r.log.includes("158") && !r.log.includes(PKG), "no id, number or package reaches the issue");
  assert.match(r.stdout, new RegExp(`#158 ${CRIT} 70 h`), "the job log names the number, id and age");
  assert.ok(posted(r.log).length >= 1, r.log);
  for (const t of posted(r.log)) publicText(t);
  assert.equal(calls(r.log, "close").length, 0);
  assert.ok(!r.log.includes(TOKEN) && !r.log.includes(SECRET_TEXT) && !r.stdout.includes(TOKEN));
});

await check("step: stale with the issue open -> no comment, no second issue; an open unreadable issue closes", async () => {
  const r = await runStep({ status: 200, pages: [[alert(158, CRIT, "critical", 70), alert(159, CRIT2, "critical", 90)]] }, { open1: "41", open2: "42" });
  assert.equal(calls(r.log, "create").length, 0, r.log);
  assert.equal(calls(r.log, "comment").length, 0, `a repeat run posts nothing: ${r.log}`);
  for (const t of posted(r.log)) publicText(t);
  const closed = calls(r.log, "close");
  assert.equal(closed.length, 1);
  assert.ok(closed[0].includes("[42]"));
});

await check("step: clear -> both open issues close with the fixed text, nothing created", async () => {
  const r = await runStep({ status: 200, pages: [[alert(1, CRIT, "critical", 1)]] }, { open1: "41", open2: "42" });
  assert.equal(calls(r.log, "create").length, 0, r.log);
  const closed = calls(r.log, "close").join("\n");
  assert.ok(closed.includes("[41]") && closed.includes("[42]"), r.log);
  for (const t of posted(r.log)) publicText(t);
});

await check("step: clear with nothing open -> no issue writes", async () => {
  const r = await runStep({ status: 200, pages: [[]] });
  assert.equal(r.log.split("\n").filter((l) => l.startsWith("CALL") && !l.includes("[list]")).length, 0, r.log);
});

await check("step: 403 (a token without the permission) -> the unreadable issue opens, the alert issue is left as it was", async () => {
  const r = await runStep({ status: 403, pages: [[]] }, { open1: "41" });
  const created = calls(r.log, "create");
  assert.equal(created.length, 1, r.log);
  assert.ok(created[0].includes(`[${TITLE2}]`));
  assert.equal(calls(r.log, "close").length, 0, "a blind read never closes the alert issue");
  assert.match(r.stdout, /UNREADABLE/);
  assert.ok(!r.log.includes(SECRET_TEXT) && !r.log.includes("http 403"), "the read error stays in the job log");
  for (const t of posted(r.log)) publicText(t);
});

await check("step: missing token -> fixed-text unreadable issue, the reason in the log only", async () => {
  const r = await runStep({ status: 200, pages: [[]] }, { env: { DEPENDABOT_READ_TOKEN: "" } });
  const created = calls(r.log, "create");
  assert.equal(created.length, 1, r.log);
  assert.ok(created[0].includes(`[${TITLE2}]`));
  assert.match(r.stdout, /token missing/);
  assert.ok(!r.log.includes("token missing"));
  for (const t of posted(r.log)) publicText(t);
});

await check("step: unreadable with its issue already open -> no comment, nothing created", async () => {
  const r = await runStep({ status: 503, pages: [[]] }, { open2: "42" });
  assert.equal(calls(r.log, "comment").length, 0, r.log);
  assert.equal(calls(r.log, "create").length, 0, r.log);
});

await check("step: an acknowledged stale alert does not open an issue", async () => {
  const r = await runStep({ status: 200, pages: [[alert(158, CRIT, "critical", 70)]] }, { env: { DEPENDABOT_ALERT_ACK: CRIT } });
  assert.equal(calls(r.log, "create").length, 0, r.log);
});

server.close();
await rm(dir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
