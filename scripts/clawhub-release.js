// Publish ./openclaw to ClawHub from the publish job, idempotently, and ride
// out ClawHub's write rate limit. The workflow step logs in first (token and
// config path stay in that step), then runs this with VERSION in the env.
//
//   inspect  exit 0                      -> already on ClawHub, done
//   inspect  "Too many writes"           -> wait the hinted seconds, retry
//   inspect  "not found"                 -> publish
//   inspect  anything else               -> fail (never fall through to a publish)
//   publish  exit 0 / "already exists"   -> done
//   publish  "staged by failed publish"  -> warning, done (theirs to clear)
//   publish  "Too many writes"           -> wait, retry; anything else fails
//   publish  "Plugin id ... is already claimed by another package in this
//            publisher namespace"        -> fails with its own cause and remedy
//            (an earlier package under the old name holds the plugin id; it is
//            the owner's to soft-delete or transfer on ClawHub, never this job's)
//
// The "(reset in Ns)" suffix rides on every ClawHub answer, not only on rate
// limits, so only the "Too many writes" wording marks a limit. At most
// MAX_ATTEMPTS tries per call inside one BUDGET_MS across both calls.
// Imports nothing outside node and this repository: the publish job installs
// no packages.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { CLAWHUB_PACKAGE as PACKAGE, CLAWHUB_PAGE as PAGE } from "./lib/clawhub-package.js";

const env = process.env;
const scale = Number(env.CLAWHUB_TIME_SCALE) > 0 ? Number(env.CLAWHUB_TIME_SCALE) : 1;
const MAX_ATTEMPTS = 3;
const BUDGET_MS = 60000 * scale;
const MAX_WAIT_MS = 20000 * scale;
const cli = (env.CLAWHUB_CMD || "npx -y clawhub@0.23.3").split(/\s+/).filter(Boolean);
const version = env.VERSION;
const started = Date.now();

const RATE = /too many writes|too many requests|rate.?limit(ed)?/i;
const NOT_FOUND = /not found/i;
// ClawHub addresses a community package by its publisher scope: inspect of the
// bare name answers not-found even for a published version, so the scoped name
// (PACKAGE) is the one read. The publish below names ./openclaw and lands under
// the logged-in publisher's scope (package.json keeps the bare npm name).
const ID_CLAIMED = /plugin id\s+"?([^"\s]+)"?\s+is already claimed by another package/i;

function run(args) {
  const r = spawnSync(cli[0], [...cli.slice(1), ...args], { encoding: "utf8", env });
  return { code: r.status ?? 1, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
}
const sleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms)); };

// Runs args, retrying only a rate-limited answer. Returns the last result;
// `limited` is true when the attempts or the budget ran out still limited.
function call(args) {
  let r;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    r = run(args);
    if (r.code === 0 || !RATE.test(r.out)) return { ...r, limited: false };
    const hint = Number((/reset in (\d+)s/i.exec(r.out) || [])[1]);
    const base = Number.isFinite(hint) && hint > 0 ? hint * 1000 * scale : 5000 * scale;
    const wait = Math.min(MAX_WAIT_MS, base + 500 * scale);
    if (attempt === MAX_ATTEMPTS || Date.now() - started + wait > BUDGET_MS) break;
    console.log(`ClawHub rate limited (attempt ${attempt}) - waiting ${Math.ceil(wait / scale / 1000)}s`);
    sleep(wait);
  }
  return { ...r, limited: true };
}
// The step's `reason` output names a known cause for the warning step after it.
const setReason = (reason) => { try { if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `reason=${reason}\n`); } catch { /* the error line still names it */ } };
const fail = (msg, out) => { if (out) console.log(out); console.log(`::error::${msg}`); process.exit(1); };

if (!version) fail("VERSION is not set");

const ins = call(["package", "inspect", PACKAGE, "--version", version]);
if (ins.code === 0) {
  console.log(`${PACKAGE}@${version} is already on ClawHub - nothing to do`);
  process.exit(0);
}
if (ins.limited) fail("ClawHub inspect stayed rate limited; not publishing blind", ins.out);
if (!NOT_FOUND.test(ins.out)) fail("ClawHub inspect failed for a reason other than not-found", ins.out);

// --manual-override-reason: the package carries a trusted-publisher config,
// which makes a token publish a "manual" one that ClawHub refuses without a
// stated reason. OIDC publishing needs ClawHub's reusable workflow, whose
// actions are tag-pinned, and this repository requires full-SHA pinning.
const pub = call([
  "package", "publish", "./openclaw",
  "--manual-override-reason", "repository policy requires SHA-pinned actions; ClawHub's reusable OIDC workflow is tag-pinned",
  "--source-repo", env.GITHUB_REPOSITORY || "", "--source-commit", env.GITHUB_SHA || "",
  "--source-ref", env.GITHUB_REF_NAME || "", "--source-path", "openclaw",
  "--changelog", `agent402-model-provider ${version} (see the package README and CHANGELOG at https://agent402.tools/changelog)`,
]);
if (pub.code === 0) {
  console.log(pub.out);
  console.log(`published ${PACKAGE}@${version} -> ${PAGE} (hidden until ClawHub review completes)`);
} else if (pub.limited) {
  fail("ClawHub publish stayed rate limited", pub.out);
} else if (/already exists/.test(pub.out)) {
  // A version still under review is hidden from inspect, so a re-run reaches
  // publish and is refused "already exists": the no-op inspect means.
  console.log(`${PACKAGE}@${version} is already on ClawHub (hidden while under review) - nothing to do`);
} else if (/is staged by failed publish attempt/.test(pub.out)) {
  console.log(pub.out);
  console.log(`::warning::${PACKAGE}@${version} is staged on ClawHub behind a failed ClawHub scan; npm and the MCP Registry are published`);
} else if (ID_CLAIMED.test(pub.out)) {
  const id = ID_CLAIMED.exec(pub.out)[1];
  setReason("plugin-id-claimed");
  fail(`ClawHub refused the publish: plugin id "${id}" is already claimed by another package in this publisher namespace (a package published under an earlier name still holds it). Remedy: on ClawHub, soft-delete the superseded package or transfer the plugin id to agent402-model-provider, then re-run the publish job. This job never deletes packages.`, pub.out);
} else {
  fail("ClawHub publish failed", pub.out);
}
