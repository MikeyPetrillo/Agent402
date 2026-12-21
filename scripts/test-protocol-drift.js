#!/usr/bin/env node
// The daily protocol drift read (scripts/protocol-drift.js) and its workflow,
// offline with a stubbed fetch: a release above our pin pages after 7 days
// and the same release only once, a new extension or scheme name pages, a
// newer specification version pages, an unreadable source is "not measured"
// and pages on the third run in a row, the read budget holds, and the
// workflow is scheduled, never on a push, bounded and least-privilege.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { urlMatches } from "./lib/url-host.js";
import { load } from "js-yaml";
import { run, plan, pinsOf, installedOf, compareVersions, specVersionOf, STATED_X402_VERSION, PER_HOST_READS, TOTAL_READS } from "./protocol-drift.js";
import { waitingSummary } from "./lib/lag-wait.js";
import { cronMaxGapHours } from "./lib/keepalive-plan.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const quiet = () => {};

const PINS = { "@x402/core": "2.34.0", "@x402/evm": "2.34.0", mppx: "0.22.13" };
const world = (over = {}) => ({
  specs: ["README.md", "x402-specification-v1.md", "x402-specification-v2.md", "extensions", "schemes"],
  extensions: ["bazaar.md", "payment-identifier.md"],
  schemes: ["exact", "upto"],
  release: "mppx@0.22.13",
  npm: { "@x402/core": "2.34.0", "@x402/evm": "2.34.0", mppx: "0.22.13" },
  ...over,
});
const stubOf = (w, down = new Set()) => {
  const seen = [];
  const f = async (url) => {
    seen.push(url);
    const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    for (const key of down) if (url.includes(key)) return new Response("", { status: 503 });
    if (url.endsWith("/contents/specs")) return json(w.specs.map((name) => ({ name })));
    if (url.endsWith("/contents/specs/extensions")) return json(w.extensions.map((name) => ({ name })));
    if (url.endsWith("/contents/specs/schemes")) return json(w.schemes.map((name) => ({ name })));
    if (url.includes("/advisories?")) return json((w.advisories || []).map((a) => ({ withdrawn_at: null, ...a })));
    if (url.endsWith("/releases/latest")) return json({ tag_name: w.release, body: "changes" });
    const m = /registry\.npmjs\.org\/(.+)$/.exec(url);
    const name = m && decodeURIComponent(m[1]);
    if (name && w.npm[name]) return json({ name, "dist-tags": { latest: w.npm[name], next: "9.9.9-beta.0" }, versions: {} });
    return new Response("", { status: 404 });
  };
  f.seen = seen;
  return f;
};

// ---- pure parts ------------------------------------------------------------------
{
  const pins = pinsOf({ dependencies: { "@x402/core": "^2.34.0", "@x402/stellar": "2.34.0", mppx: "0.22.13", express: "^5.0.0", "@x402/bad name": "1.0.0" } });
  ok(JSON.stringify(pins) === JSON.stringify({ "@x402/core": "2.34.0", "@x402/stellar": "2.34.0", mppx: "0.22.13" }), `the pins are the x402 SDK packages and the MPP library, ranges stripped (${JSON.stringify(pins)})`);
  const real = pinsOf(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));
  ok(Object.keys(real).some((n) => n.startsWith("@x402/")) && "mppx" in real, `our package.json yields pins for both protocols (${Object.keys(real).length})`);
  ok(compareVersions("2.35.0", "2.34.0") === 1 && compareVersions("2.34.0", "2.34.0") === 0 && compareVersions("0.22.9", "0.22.13") === -1 && compareVersions("2.35.0-beta.1", "2.35.0") === -1, "versions compare numerically, a prerelease below its release");
  ok(specVersionOf(world().specs) === 2 && specVersionOf(["x402-specification-v3.md", "x402-specification-v2.md"]) === 3 && specVersionOf(null) === 0, "the newest specification version is read from the file names");
  ok(STATED_X402_VERSION === 2, "we state x402 v2");
  const p = plan(PINS);
  ok(p.length === 5 + Object.keys(PINS).length && p.every((r) => r.url.startsWith("https://")), "one read per source and per pinned package, all https");
  ok(p.some((r) => decodeURIComponent(r.url).endsWith("affects=@x402/core@2.34.0,@x402/evm@2.34.0,mppx@0.22.13")), "one advisory read names every pin at its version");
  ok(p.some((r) => r.url === "https://registry.npmjs.org/@x402%2fcore") && p.some((r) => r.url === "https://registry.npmjs.org/mppx"), "a scoped package is read under its encoded name, as npm's own client reads it");
  const inst = installedOf(PINS, { packages: { "node_modules/mppx": { version: "0.22.14" }, "node_modules/@x402/core": { version: "not a version" } } });
  ok(JSON.stringify(inst) === JSON.stringify({ "@x402/core": "2.34.0", "@x402/evm": "2.34.0", mppx: "0.22.14" }) && decodeURIComponent(plan(PINS, inst).find((r) => r.key === "advisories").url).includes("mppx@0.22.14"), "the advisory read asks about the installed versions, the pin where none is locked");
  const hosts = new Map();
  for (const r of plan(real)) { const h = new URL(r.url).hostname; hosts.set(h, (hosts.get(h) || 0) + 1); }
  ok([...hosts.values()].every((n) => n <= PER_HOST_READS) && plan(real).length <= TOTAL_READS, `the plan for our own pins fits the budget (${JSON.stringify([...hosts])})`);
}

// ---- the paging decisions ------------------------------------------------------
{
  const f0 = stubOf(world());
  const r0 = await run({ pins: PINS, previous: null, fetchImpl: f0, now: 1, log: quiet });
  ok(r0.decision === "close" && r0.findings.length === 0, "a first run with every pin current and our version newest closes");
  ok(f0.seen.length === plan(PINS).length, "each source is read exactly once");
  const r1 = await run({ pins: PINS, previous: r0.state, fetchImpl: stubOf(world()), now: 2, log: quiet });
  ok(r1.decision === "close", "the same reads the next week do not page");
  const newRel = world({ release: "mppx@0.22.14", npm: { "@x402/core": "2.34.0", "@x402/evm": "2.34.0", mppx: "0.22.14" } });
  const D = 86_400_000;
  const day = (n, previous, w = newRel, pins = PINS) => run({ pins, previous, fetchImpl: stubOf(w), now: n * D, log: quiet });
  const r2 = await day(1, r1.state);
  ok(r2.decision === "none" && r2.findings.length === 0 && r2.waiting.some((w) => w.text === "mppx: release 0.22.14 above our pin 0.22.13") && r2.waiting.some((w) => /^mpp-library-release: mppx@0\.22\.14/.test(w.text)), `a new release waits and is named, with no issue (${r2.waiting.map((w) => w.text).join("; ")})`);
  ok(/mppx: release 0\.22\.14 above our pin 0\.22\.13 \(first read 1970-01-02\)/.test(waitingSummary(r2.waiting)), "the run summary names what waits and since when");
  // A newer release on day 4 does not restart the wait.
  const newer = world({ release: "mppx@0.22.15", npm: { "@x402/core": "2.34.0", "@x402/evm": "2.34.0", mppx: "0.22.15" } });
  const r2b = await day(5, r2.state, newer);
  const r3 = await day(8, r2b.state, newer);
  ok(r2b.decision === "none" && r3.decision === "page" && r3.findings.some((f) => /^mppx: release 0\.22\.15 above our pin 0\.22\.13$/.test(f)), `our pin still behind after 7 days pages, whatever came out meanwhile (${r3.findings.join("; ")})`);
  const r3b = await day(9, r3.state, newer);
  ok(r3b.decision === "none" && r3b.findings.length === 0, "the same release the next day does not page again, and does not close while our pin lags");
  ok((await day(10, r3b.state, newer, { ...PINS, mppx: "0.22.15" })).decision === "close", "once our pin is raised the next run closes");
  ok((await day(10, r3b.state, newer, { ...PINS, mppx: "0.22.14" })).decision === "none", "a pin raised to an older release starts its own wait");
  const blind = await run({ pins: PINS, previous: r2.state, fetchImpl: stubOf(newRel, new Set(["registry.npmjs.org/mppx", "releases/latest"])), now: 7 * D, log: quiet });
  ok((await day(8, blind.state)).decision === "page", "an unreadable day does not restart the wait");
  const lost = await day(3, null);
  ok(lost.decision === "none" && (await day(9, lost.state)).decision === "none" && (await day(10, lost.state)).decision === "page", "with no state the wait starts again: a lost cache hides a lag for one more 7 days at most");
  // A security advisory that names a pin never waits.
  const adv = world({ advisories: [{ ghsa_id: "GHSA-aaaa-bbbb-cccc" }, { ghsa_id: "GHSA-dddd-eeee-ffff", withdrawn_at: "2026-01-01T00:00:00Z" }] });
  const a1 = await day(1, r1.state, adv), a2 = await day(2, a1.state, adv);
  ok(a1.decision === "page" && a1.findings.length === 1 && /^1 published security advisory/.test(a1.findings[0]) && !a1.lines.concat(a1.findings).some((l) => /GHSA/.test(l)), `an advisory naming a pin pages the day it is read, a withdrawn one does not count, and no line names it (${a1.findings.join("; ")})`);
  ok((await day(1, null, adv)).decision === "page", "so it does on a first run");
  ok(a2.decision === "none" && (await day(3, a2.state, world())).decision === "close", "the same advisory does not page again, and the issue stays open until no pin is named");
  const ext = world({ extensions: ["bazaar.md", "payment-identifier.md", "sign-in-with-x.md"] });
  const r4 = await run({ pins: PINS, previous: r1.state, fetchImpl: stubOf(ext), now: 7, log: quiet });
  ok(r4.decision === "page" && r4.findings.length === 1 && /x402-extensions: new sign-in-with-x\.md/.test(r4.findings[0]), "a new extension name pages");
  const ext0 = await run({ pins: PINS, previous: null, fetchImpl: stubOf(ext), now: 8, log: quiet });
  ok(ext0.findings.length === 0, "with no state, extension and scheme names are a baseline");
  const sch = await run({ pins: PINS, previous: r1.state, fetchImpl: stubOf(world({ schemes: ["exact", "upto", "deferred"] })), now: 9, log: quiet });
  ok(sch.decision === "page" && /x402-schemes: new deferred/.test(sch.findings[0] || ""), "a new scheme name pages");
  const gone = await run({ pins: PINS, previous: r1.state, fetchImpl: stubOf(world({ schemes: ["exact"] })), now: 9, log: quiet });
  ok(gone.decision === "close" && gone.lines.some((l) => /1 removed \(upto\)/.test(l)), "a removed name is logged, not paged");
  const v3 = world({ specs: [...world().specs, "x402-specification-v3.md"] });
  const r5 = await run({ pins: PINS, previous: r1.state, fetchImpl: stubOf(v3), now: 10, log: quiet });
  ok(r5.decision === "page" && r5.findings.some((f) => /specification v3 published; we state v2/.test(f)), "a newer specification version pages");
  ok((await run({ pins: PINS, previous: r5.state, fetchImpl: stubOf(v3), now: 11, log: quiet })).decision === "none", "the same newer version the next week does not page again");

  // Unreadable sources: not measured, the last value kept, the third run in a row pages.
  const down = stubOf(world(), new Set(["registry.npmjs.org/mppx"]));
  const u1 = await run({ pins: PINS, previous: r1.state, fetchImpl: down, now: 12, log: quiet });
  ok(u1.decision === "none" && u1.state.sources["npm:mppx"].unread === 1 && u1.state.sources["npm:mppx"].value === "0.22.13", "one unreadable source is not measured, keeps its last value and does not page");
  const u2 = await run({ pins: PINS, previous: u1.state, fetchImpl: down, now: 13, log: quiet });
  const u3 = await run({ pins: PINS, previous: u2.state, fetchImpl: down, now: 14, log: quiet });
  ok(u2.decision === "none" && u3.decision === "page", "the third unreadable run in a row pages");
  const bad = async () => new Response("<html>rate limited</html>", { status: 200 });
  const ub = await run({ pins: PINS, previous: r1.state, fetchImpl: bad, now: 15, log: quiet });
  ok(ub.decision === "none" && Object.values(ub.state.sources).every((s) => s.unread === 1), "an answer that does not parse is not measured");
  let tokenSeen = 0;
  await run({ pins: PINS, previous: null, fetchImpl: async (url, init) => { if (init?.headers?.authorization === "Bearer t0k") { tokenSeen++; if (!urlMatches(url, "api.github.com", "/", { scheme: "https" })) tokenSeen += 100; } return stubOf(world())(url); }, token: "t0k", now: 16, log: quiet });
  ok(tokenSeen === 5, `the job token goes to the GitHub API only (${tokenSeen})`);
}

// ---- the workflow ------------------------------------------------------------------
{
  const wf = load(readFileSync(new URL("../.github/workflows/protocol-drift.yml", import.meta.url), "utf8"));
  ok(Array.isArray(wf.on?.schedule) && wf.on.schedule.length === 1 && !("push" in wf.on) && !("pull_request" in wf.on), "protocol-drift.yml runs on a schedule (and by hand), never on a push");
  ok(cronMaxGapHours(wf.on.schedule.map((c) => c.cron)) <= 24, "it runs daily, so the cache that holds the 7-day wait never sits idle for the 7 days after which GitHub drops it");
  ok(wf.jobs?.read?.steps?.some((x) => /cat out\/waiting\.md >> "\$GITHUB_STEP_SUMMARY"/.test(String(x.run || ""))), "what waits goes to the run summary");
  ok(wf.permissions?.contents === "read" && wf.permissions?.issues === "write" && Object.keys(wf.permissions).length === 2, "least privilege: contents read, issues write");
  const job = wf.jobs?.read;
  ok(job?.["timeout-minutes"] > 0 && job["timeout-minutes"] <= 15, "the job has a timeout");
  ok(job?.env?.TITLE === "Scheduled check needs review: protocol-drift", "the issue title is the fixed neutral one");
  ok(!job.steps.some((s) => /npm (ci|install)/.test(String(s.run || ""))), "no package is installed");
  const src = readFileSync(new URL("./protocol-drift.js", import.meta.url), "utf8");
  ok(!/^import .* from "(?!node:|\.\/)/m.test(src), "the script imports node built-ins and local files only");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
