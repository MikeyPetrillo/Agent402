#!/usr/bin/env node
// The rollback plan, printed and never run.
//
//   node scripts/rollback-plan.js            # production (https://agent402.tools)
//   node scripts/rollback-plan.js --json     # the same plan as JSON
//
// It reads three public things and writes nothing:
//   1. the build production serves now (GET /health, meta.build);
//   2. the deploy workflow's finished runs on main (`gh run list`, read-only),
//      newest first: the newest successful one whose commit is not the build
//      now serving is the build before it;
//   3. the ads page (GET /sponsored): does a free ad run now? A build that does
//      not know free ads books a refund nobody is owed when such an ad ends,
//      so the plan warns at the top and exits 2 until none runs.
// Then it prints the previous build's commit and the exact commands that would
// put it back, by either route (docs/runbook.md "Roll back"). It runs none of
// them, holds no host credential, and reads no production setting. The
// commands that need one name it as a shell variable the operator fills.
//
// Env: TARGET_URL (default https://agent402.tools), ROLLBACK_REPO (default
// MikeyPetrillo/Agent402), ROLLBACK_BRANCH (default main).
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const HOST_API = "https://backboard.railway.app/graphql/v2";
const SHA_RE = /^[0-9a-f]{40}$/;
const BUILD_RE = /^[0-9a-f]{7,40}$/;

/** The build a /health answer names, or null. */
export function buildOf(health) {
  const b = String(health?.meta?.build ?? "");
  return BUILD_RE.test(b) ? b : null;
}

/**
 * Pick the build before the one serving.
 * runs: the deploy workflow's runs on main, newest first: [{ headSha, conclusion, status, createdAt }].
 * @returns {{ current: object|null, previous: object|null, reason?: string }}
 */
export function pickPrevious(runs, currentBuild) {
  const done = (Array.isArray(runs) ? runs : []).filter((r) => r && SHA_RE.test(String(r.headSha || "")) && r.status === "completed" && r.conclusion === "success");
  if (!currentBuild) return { current: null, previous: null, reason: "production did not name its build (GET /health, meta.build)" };
  const at = done.findIndex((r) => r.headSha.startsWith(currentBuild));
  if (at < 0) return { current: null, previous: null, reason: `no successful deploy run on this branch is for the build production serves (${currentBuild}); it may have been deployed by hand, or the run list is too short` };
  const previous = done.slice(at + 1).find((r) => !r.headSha.startsWith(currentBuild)) || null;
  return { current: done[at], previous, ...(previous ? {} : { reason: "the run list holds no successful deploy before the current one" }) };
}

/** Is a free ad among the running ones the ads page lists? true, false, or null when the page could not be read (404: ads are off, so none runs). */
export function freeAdOn(status, html) {
  if (status === 404) return false;
  if (status !== 200 || typeof html !== "string") return null;
  return /free placement for/i.test(html);
}

/** What to do about free ads before going back, as lines; none when the previous build knows them. */
export function freeAdLines({ freeAd = null, previousKnowsFreeAds = null } = {}) {
  if (previousKnowsFreeAds === true) return [];
  const why = [
    "The previous build may not know free ads: when one ends there, it books a refund nobody is owed",
    "and writes to the seller about it. So first, while the build serving now still serves:",
    "  1. set SELLER_ADS=closing on the host (no new ad is taken) and wait until /health answers again;",
    "  2. let every free ad end, or end it, running or waiting (GET /__operator/seller-ads.json);",
    "  3. run this script again.",
  ];
  const line = "!".repeat(88);
  if (freeAd === true) return [line, "STOP: A FREE AD IS RUNNING. Do not roll back yet, unless production is down.", ...why, line];
  return [freeAd === null ? "CHECK FREE ADS: the ads page could not be read, so a free ad may be running." : "CHECK FREE ADS: none runs now, but one may be waiting to start.", ...why];
}

/** The plan as lines of text. Every command is printed for a person to run. */
export function planText({ target, repo, branch, currentBuild, current, previous, reason, merges = null, freeAd = null, previousKnowsFreeAds = null }) {
  const out = [];
  out.push("Rollback plan (printed only: nothing here was run)", "");
  out.push(`Production:        ${target}`);
  out.push(`Serving now:       ${currentBuild || "unknown"}${current ? `  (${current.headSha}, deployed by the run of ${current.createdAt})` : ""}`);
  if (!previous) {
    out.push(`Previous build:    not found: ${reason}`, "", "Find it by hand: the host's deployment history, or", `  gh run list -R ${repo} --workflow deploy.yml --branch ${branch} --event push --status success --limit 20 --json headSha,createdAt`);
    return out.join("\n");
  }
  const prev = previous.headSha, cur = current.headSha;
  out.push(`Previous build:    ${prev.slice(0, 7)}  (${prev}, deployed by the run of ${previous.createdAt})`);
  out.push(`What would go:     https://github.com/${repo}/compare/${prev.slice(0, 12)}...${cur.slice(0, 12)}`, "");
  const ads = freeAdLines({ freeAd, previousKnowsFreeAds });
  for (const l of ads) out.push(l);
  if (ads.length) out.push("");
  out.push("Before either route: read .claude/rules/ops.md and .claude/rules/payments.md for what a rollback", "past each change in that range leaves behind. Never roll back the status Worker alone.", "");
  out.push("Route A: redeploy the previous build on the host (minutes; the code on main is unchanged,", "so the next merge deploys main's head again). Fill the three values from the host, then run:", "");
  out.push(`  curl -s --max-time 30 -X POST ${HOST_API} \\`);
  out.push('    -H "Authorization: Bearer $RAILWAY_API_TOKEN" -H "Content-Type: application/json" \\');
  out.push(`    --data '{"query":"mutation($e:String!,$s:String!,$c:String){ serviceInstanceDeployV2(environmentId:$e, serviceId:$s, commitSha:$c) }","variables":{"e":"'"$RAILWAY_ENVIRONMENT_ID"'","s":"'"$RAILWAY_SERVICE_ID"'","c":"${prev}"}}'`);
  out.push("", "  (the same call the deploy job makes, with the previous commit; the host's dashboard does the", "  same from the service's deployment list: the deployment of that commit, Redeploy)", "");
  out.push("  While rolled back this way, write no variable on the host and merge nothing: either one", "  deploys main's head, which is the build being rolled back.", "");
  out.push("Route B: revert on the development branch and ship it through the normal flow (tested and", "reviewed like any change; slower, and main then says what production runs):", "");
  out.push(`  git fetch origin ${branch}`);
  if (merges === null) out.push(`  git revert --no-edit ${prev}..${cur}        # add "-m 1" for a merge commit in that range`);
  else if (merges.length === 0) out.push(`  git revert --no-edit ${prev}..${cur}`);
  else out.push(merges.map((m) => `  git revert --no-edit -m 1 ${m}`).join("\n"), `  # then any plain commit left in ${prev.slice(0, 7)}..${cur.slice(0, 7)}: git revert --no-edit <sha>`);
  out.push("  git push    # then the draft pull request and scripts/merge-on-green.sh <pr>", "");
  out.push("After either route, check:", "");
  out.push(`  curl -s ${target}/health | jq -r .meta.build        # expect ${prev.slice(0, 7)} (route A) or the revert's commit (route B)`);
  out.push(`  curl -s ${target}/api/gateway-status | jq .          # every word reads as it did before the release`);
  out.push(`  gh issue list -R ${repo} --state open --search "Scheduled check needs review in:title"   # no new alarm; watch two probe runs (10 minutes)`);
  out.push(`  curl -s -o /dev/null -w '%{http_code}\\n' -X POST ${target}/api/extract -H 'Content-Type: application/json' -d '{"url":"https://example.com"}'   # expect 402`);
  return out.join("\n");
}

const gitRead = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/** Does this commit's build know free ads? null when the local clone does not hold it. */
export function knowsFreeAds(sha, { git = gitRead } = {}) {
  try { return git(["ls-tree", "--name-only", "--full-tree", sha, "src/seller-ad-free.js"]).trim() !== ""; } catch { return null; }
}

/** The merge commits in prev..cur, newest first, from the local clone; null when it does not hold both commits. */
export function mergesInRange(prev, cur, { git = gitRead } = {}) {
  try { return git(["rev-list", "--merges", "--first-parent", `${prev}..${cur}`]).split("\n").map((s) => s.trim()).filter((s) => SHA_RE.test(s)); } catch { return null; }
}

export async function rollbackPlan({ target = "https://agent402.tools", repo = "MikeyPetrillo/Agent402", branch = "main", fetchImpl = fetch, listRuns = null, merges = mergesInRange, knowsFree = knowsFreeAds } = {}) {
  const base = String(target).replace(/\/+$/, "");
  let currentBuild = null;
  try { const r = await fetchImpl(`${base}/health`, { signal: AbortSignal.timeout(15_000) }); currentBuild = buildOf(await r.json()); } catch { /* said below */ }
  const runsOf = listRuns || (() => JSON.parse(execFileSync("gh", ["run", "list", "-R", repo, "--workflow", "deploy.yml", "--branch", branch, "--event", "push", "--limit", "40", "--json", "headSha,conclusion,status,createdAt"], { encoding: "utf8" })));
  let freeAd = null;
  try { const r = await fetchImpl(`${base}/sponsored`, { signal: AbortSignal.timeout(15_000) }); freeAd = freeAdOn(r.status, await r.text()); } catch { /* said in the plan */ }
  let runs = [];
  let listError = null;
  try { runs = await runsOf(); } catch (e) { listError = String(e?.message || e).split("\n")[0].slice(0, 160); }
  const picked = listError ? { current: null, previous: null, reason: `the deploy runs could not be read (${listError})` } : pickPrevious(runs, currentBuild);
  const mergeList = picked.previous && picked.current ? merges(picked.previous.headSha, picked.current.headSha) : null;
  return { target: base, repo, branch, currentBuild, ...picked, merges: mergeList, freeAd, previousKnowsFreeAds: picked.previous ? knowsFree(picked.previous.headSha) : null };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const plan = await rollbackPlan({ target: process.env.TARGET_URL || undefined, repo: process.env.ROLLBACK_REPO || undefined, branch: process.env.ROLLBACK_BRANCH || undefined });
  if (process.argv.includes("--json")) console.log(JSON.stringify({ target: plan.target, serving: plan.currentBuild, current: plan.current?.headSha || null, previous: plan.previous?.headSha || null, reason: plan.reason || null, freeAdRunning: plan.freeAd, previousKnowsFreeAds: plan.previousKnowsFreeAds }, null, 2));
  else console.log(planText(plan));
  process.exit(!plan.previous ? 1 : plan.freeAd === true && plan.previousKnowsFreeAds !== true ? 2 : 0);
}
