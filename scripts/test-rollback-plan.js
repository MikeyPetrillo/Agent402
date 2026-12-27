#!/usr/bin/env node
// scripts/rollback-plan.js prints the previous deployed commit and the exact
// commands that would put it back, and runs none of them. Offline: the health
// read and the run list are stubs, and the script's own source is read for
// anything that could change production.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { buildOf, freeAdOn, knowsFreeAds, mergesInRange, pickPrevious, planText, rollbackPlan, HOST_API } from "./rollback-plan.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sha = (c) => c.repeat(40);
const run = (c, at, extra = {}) => ({ headSha: sha(c), conclusion: "success", status: "completed", createdAt: at, ...extra });
const RUNS = [run("c", "2026-12-25T07:00:00Z"), run("b", "2026-12-24T01:00:00Z"), run("a", "2026-12-22T05:00:00Z")];

ok(buildOf({ ok: true, meta: { build: "ccccccc" } }) === "ccccccc" && buildOf({ meta: { build: "unknown" } }) === null && buildOf({}) === null && buildOf({ meta: { build: "ccc; rm -rf" } }) === null, "the serving build is read from /health and must be a commit's hex");

// --- picking the previous build ---------------------------------------------------
{
  const p = pickPrevious(RUNS, "ccccccc");
  ok(p.current?.headSha === sha("c") && p.previous?.headSha === sha("b"), "the build before the one serving is the next successful deploy down the list");
  const failed = pickPrevious([run("c", "t3"), run("b", "t2", { conclusion: "failure" }), run("e", "t2", { status: "in_progress", conclusion: null }), run("a", "t1")], "ccccccc");
  ok(failed.previous?.headSha === sha("a"), "a failed or unfinished run is never the build to go back to");
  const rerun = pickPrevious([run("c", "t4"), run("c", "t3"), run("b", "t2")], "ccccccc");
  ok(rerun.previous?.headSha === sha("b"), "a second run of the serving commit is not its own previous build");
  const newer = pickPrevious([run("d", "t5", { status: "in_progress", conclusion: null }), run("c", "t4"), run("b", "t2")], "ccccccc");
  ok(newer.current?.headSha === sha("c") && newer.previous?.headSha === sha("b"), "a deploy still running above the serving build changes nothing");
  ok(pickPrevious(RUNS, null).previous === null && /did not name its build/.test(pickPrevious(RUNS, null).reason), "production naming no build: no guess, the reason is said");
  ok(pickPrevious(RUNS, "fffffff").previous === null && /no successful deploy run/.test(pickPrevious(RUNS, "fffffff").reason), "a serving build no run deployed: no guess");
  ok(pickPrevious([run("c", "t")], "ccccccc").previous === null && pickPrevious([{ headSha: "not-a-sha", conclusion: "success", status: "completed" }], "ccccccc").previous === null, "nothing before the current one, or a row that is not a commit: none");
}

// --- the plan's text ---------------------------------------------------------------
{
  const plan = await rollbackPlan({ target: "https://example.test/", repo: "owner/repo", fetchImpl: async () => Response.json({ ok: true, meta: { build: "ccccccc" } }), listRuns: async () => RUNS, merges: () => [sha("c")] });
  const text = planText(plan);
  ok(plan.previous?.headSha === sha("b") && text.includes(`Previous build:    bbbbbbb  (${sha("b")}`) && text.includes("Serving now:       ccccccc"), "the plan names the serving build and the previous one in full");
  ok(text.startsWith("Rollback plan (printed only: nothing here was run)"), "its first line says nothing was run");
  ok(text.includes(`curl -s --max-time 30 -X POST ${HOST_API}`) && text.includes(`"c":"${sha("b")}"`) && text.includes("serviceInstanceDeployV2(environmentId:$e, serviceId:$s, commitSha:$c)") && text.includes("Bearer $RAILWAY_API_TOKEN") && text.includes("$RAILWAY_ENVIRONMENT_ID") && text.includes("$RAILWAY_SERVICE_ID"), "route A is the deploy job's own call with the previous commit, its credential and ids left as variables to fill");
  ok(text.includes(`git revert --no-edit -m 1 ${sha("c")}`) && text.includes("scripts/merge-on-green.sh"), "route B reverts the merge and ships through the normal flow");
  ok(text.includes("https://example.test/health | jq -r .meta.build") && text.includes("expect bbbbbbb") && text.includes("/api/gateway-status") && text.includes("expect 402") && text.includes("Scheduled check needs review in:title"), "the checks after are listed: the build, the status words, the alarm issues, the paywall");
  ok(/Never roll back the status Worker alone/.test(text) && /write no variable on the host and merge nothing/.test(text), "it says what undoes or breaks a rollback");
  ok(planText({ ...plan, merges: [] }).includes(`git revert --no-edit ${sha("b")}..${sha("c")}`) && planText({ ...plan, merges: null }).includes('add "-m 1" for a merge commit'), "a range with no merge reverts as a range; an unread range says how to handle a merge");
  ok(!/[\u2014\u2013]/.test(text), "no long dash in the text");
  const none = await rollbackPlan({ fetchImpl: async () => { throw new Error("down"); }, listRuns: async () => RUNS });
  ok(none.previous === null && /Previous build:    not found/.test(planText(none)) && /gh run list/.test(planText(none)), "production unreachable: no previous build is claimed, and the plan says how to find it by hand");
  const noList = await rollbackPlan({ fetchImpl: async () => Response.json({ meta: { build: "ccccccc" } }), listRuns: async () => { throw new Error("gh: not logged in\nmore"); } });
  ok(noList.previous === null && /could not be read \(gh: not logged in\)/.test(noList.reason), "an unreadable run list: none claimed, the first line of the reason kept");
}
ok(mergesInRange(sha("a"), sha("b"), { git: () => { throw new Error("bad object"); } }) === null && mergesInRange("x", "y", { git: () => `${sha("d")}\n\nnot-a-sha\n` }).join() === sha("d"), "the merge list is read from the local clone, or unknown when it does not hold the commits");

// --- a free ad runs: the build before may not know it ------------------------------------
{
  const planWith = (page, knows) => rollbackPlan({ target: "https://example.test", listRuns: async () => RUNS, merges: () => [], knowsFree: () => knows,
    fetchImpl: async (u) => (String(u).endsWith("/health") ? Response.json({ meta: { build: "ccccccc" } }) : page()) });
  const html = (s) => () => new Response(s, { status: 200 });
  const running = planText(await planWith(html("<p>Ad: free placement for shop.example</p>"), false));
  ok(/STOP: A FREE AD IS RUNNING/.test(running) && /SELLER_ADS=closing/.test(running) && running.indexOf("STOP:") < running.indexOf("Route A"), "a free ad running: the plan says stop, and what to do first, above either route");
  const none = planText(await planWith(html("<p>no ads</p>"), false));
  ok(!/STOP:/.test(none) && /CHECK FREE ADS: none runs now/.test(none) && /SELLER_ADS=closing/.test(none), "none running: the step is still named, since one may be waiting");
  ok(/could not be read/.test(planText(await planWith(() => { throw new Error("down"); }, null))), "the ads page unreadable: never read as no free ad");
  ok(!/FREE AD/.test(planText(await planWith(html("free placement for shop.example"), true))), "a previous build that knows free ads needs no step");
  ok(freeAdOn(404, "") === false && freeAdOn(503, "") === null && freeAdOn(200, "Free placement for x") === true, "ads off is none, an error is unknown");
  ok(knowsFreeAds(sha("a"), { git: () => "src/seller-ad-free.js\n" }) === true && knowsFreeAds(sha("a"), { git: () => "" }) === false && knowsFreeAds(sha("a"), { git: () => { throw new Error("bad object"); } }) === null, "whether a build knows free ads is read from its files, or unknown");
  ok(/free placement for/.test(readFileSync(new URL("../src/search-page.js", import.meta.url), "utf8")), "the words it looks for are the words the ad card prints");
}

// --- it runs nothing -----------------------------------------------------------------
{
  const src = readFileSync(new URL("./rollback-plan.js", import.meta.url), "utf8");
  const calls = [...src.matchAll(/execFileSync\(\s*"([a-z]+)",\s*(\[[^\]]*\]|args)/g)].map((m) => `${m[1]} ${m[2]}`);
  ok(calls.length === 2 && calls.some((c) => c.startsWith('gh ["run", "list"')) && calls.some((c) => c === "git args"), `it starts two programs only: gh run list and a git read (${calls.length})`);
  ok(!/method:\s*"(POST|PUT|PATCH|DELETE)"/.test(src) && !/writeFile|appendFile|spawn\(|exec\(/.test(src) && !/process\.env\.RAILWAY/.test(src), "it sends no write, writes no file and reads no host credential");
  ok(/\["rev-list", "--merges", "--first-parent"/.test(src), "its one git call is a read (rev-list)");
  const runbook = readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8");
  ok(/node scripts\/rollback-plan\.js/.test(runbook) && /Last exercised:/.test(runbook) && /## Roll back/.test(runbook) && /`SELLER_ADS=closing`/.test(runbook), "the runbook's rollback drill names the command and has a last-exercised line");
}
console.log(`\ntest-rollback-plan: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
