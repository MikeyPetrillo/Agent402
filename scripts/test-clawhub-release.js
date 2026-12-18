// scripts/clawhub-release.js against a fake `clawhub` executable: already
// published, not found then published, rate limited then ok, rate limited past
// the budget, and an unrelated error. Offline; time is scaled down.
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const script = fileURLToPath(new URL("./clawhub-release.js", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// plan: [exitCode, output] per call, in order (the last repeats); each call is
// logged to calls.txt as its first two arguments.
function scenario(plan, { scale = "0.02", output = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "clawhub-"));
  const bin = join(dir, "clawhub");
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan));
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs"); const d = ${JSON.stringify(dir)};
const log = d + "/calls.txt"; const n = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).length : 0;
fs.appendFileSync(log, process.argv.slice(2, 4).join(" ") + "\\n");
fs.appendFileSync(d + "/args.txt", JSON.stringify(process.argv.slice(2)) + "\\n");
const plan = JSON.parse(fs.readFileSync(d + "/plan.json", "utf8"));
const [code, out] = plan[Math.min(n, plan.length - 1)];
(code ? process.stderr : process.stdout).write(out + "\\n"); process.exit(code);
`);
  chmodSync(bin, 0o755);
  const r = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, CLAWHUB_CMD: bin, VERSION: "1.2.3", CLAWHUB_TIME_SCALE: scale, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc", GITHUB_REF_NAME: "main", GITHUB_OUTPUT: output },
  });
  const calls = existsSync(join(dir, "calls.txt")) ? readFileSync(join(dir, "calls.txt"), "utf8").split("\n").filter(Boolean) : [];
  const args = existsSync(join(dir, "args.txt")) ? readFileSync(join(dir, "args.txt"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { code: r.status, out: r.stdout + r.stderr, calls, args };
}
const LIMIT = [1, "Too many writes in a short period of time (reset in 5s)"];
const NF = [1, "Error: Version not found (reset in 35s)"];
const INS = "package inspect", PUB = "package publish";

let r = scenario([[0, "ok"]]);
ok(r.code === 0 && r.calls.join("|") === INS && /already on ClawHub/.test(r.out), "already published: one inspect, no publish");

r = scenario([NF, [0, "done"]]);
ok(r.code === 0 && r.calls.join("|") === `${INS}|${PUB}`, "not found then published");
// ClawHub addresses a community package by its publisher scope: the bare name
// reads not-found even for a published version, so inspect names the scoped
// package (the same name the outside listings check reads), and the printed
// page is the scoped listing.
{
  const { CLAWHUB_PACKAGE } = await import("./outside-listings-check.js");
  ok(CLAWHUB_PACKAGE === "@mikeypetrillo/agent402-model-provider" && r.args[0][2] === CLAWHUB_PACKAGE && r.args[0][4] === "1.2.3", `inspect names the publisher-scoped package and the version (${JSON.stringify(r.args[0])})`);
  ok(r.args[1][2] === "./openclaw" && !r.args[1].includes("agent402-model-provider"), "publish names the package directory, which ClawHub files under the logged-in publisher's scope");
  ok(/published @mikeypetrillo\/agent402-model-provider@1\.2\.3 -> https:\/\/clawhub\.ai\/mikeypetrillo\/plugins\/agent402 /.test(r.out) && !/clawhub\.ai\/plugins\//.test(r.out), "the publish line names the scoped package and its real ClawHub page");
}

r = scenario([[1, "Package not found or not visible to this account. (reset in 33s)"], [0, "done"]]);
ok(r.code === 0 && r.calls[1] === PUB, "package not found also publishes");

r = scenario([LIMIT, NF, LIMIT, [0, "done"]]);
ok(r.code === 0 && r.calls.join("|") === `${INS}|${INS}|${PUB}|${PUB}`, "rate limited inspect and publish are each retried");

r = scenario([LIMIT, [0, "ok"]]);
ok(r.code === 0 && r.calls.join("|") === `${INS}|${INS}`, "rate limited inspect then ok never publishes");

r = scenario([LIMIT]);
ok(r.code === 1 && r.calls.length === 3 && r.calls.every((c) => c === INS), "inspect rate limited past the attempts fails without publishing");

r = scenario([NF, LIMIT]);
ok(r.code === 1 && r.calls.filter((c) => c === PUB).length === 3, "publish rate limited past the attempts fails");

const SLOW = [1, "Too many writes in a short period of time (reset in 55s)"];
// At 0.1 the budget is 6 s and each wait 2 s, so the fake CLI's own start-up
// time on a loaded host cannot decide which retry the budget stops.
r = scenario([SLOW, SLOW, NF, SLOW], { scale: "0.1" });
ok(r.code === 1 && r.calls.join("|") === `${INS}|${INS}|${INS}|${PUB}`, "waits are capped and the total budget stops further retries");

r = scenario([[1, "Error: network unreachable"]]);
ok(r.code === 1 && r.calls.join("|") === INS, "other inspect error fails and never publishes");

r = scenario([NF, [1, "Error: boom"]]);
ok(r.code === 1 && r.calls.length === 2, "other publish error fails");

r = scenario([NF, [1, "version 1.2.3 already exists"]]);
ok(r.code === 0, "publish 'already exists' is a no-op");

r = scenario([NF, [1, "is staged by failed publish attempt"]]);
ok(r.code === 0 && /::warning::/.test(r.out), "staged version warns and passes");

// A renamed package: the old one still holds the plugin id. The failure names
// the cause and the remedy, sets the step's reason, and runs no other command.
{
  const outFile = join(mkdtempSync(join(tmpdir(), "clawhub-out-")), "out.txt");
  writeFileSync(outFile, "");
  r = scenario([NF, [1, 'Error: Plugin id "agent402" is already claimed by another package in this publisher namespace (reset in 30s)']], { output: outFile });
  ok(r.code === 1 && r.calls.join("|") === `${INS}|${PUB}`, "a claimed plugin id fails after one publish, with no retry and no other command");
  ok(/::error::ClawHub refused the publish: plugin id "agent402" is already claimed/.test(r.out) && /soft-delete the superseded package or transfer/.test(r.out) && !/::error::ClawHub publish failed/.test(r.out), "the claimed-id failure names the id, the cause and the remedy, not the generic failure");
  ok(readFileSync(outFile, "utf8").trim() === "reason=plugin-id-claimed", "the step output names the reason for the warning step");
  r = scenario([NF, [1, "Error: boom"]], { output: outFile });
  ok(readFileSync(outFile, "utf8").trim() === "reason=plugin-id-claimed", "a generic failure sets no reason");
  const wf = readFileSync(fileURLToPath(new URL("../.github/workflows/deploy.yml", import.meta.url)), "utf8");
  ok(/REASON: \$\{\{ steps\.clawhub\.outputs\.reason \}\}/.test(wf) && /"\$REASON" = "plugin-id-claimed"/.test(wf), "deploy.yml's warning step reads the reason through env");
  ok(!/clawhub[^\n]*\b(package\s+)?(delete|remove|transfer)\b/i.test(wf.split("\n").filter((l) => !/^\s*#|echo /.test(l)).join("\n")), "deploy.yml runs no ClawHub delete, remove or transfer command");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
