#!/usr/bin/env node
// The MCP Registry entry is published again whenever the connector's tools
// change: mcp/server.json records them (scripts/mcp-registry-tools.js, kept
// current by mcp/test.js), and a push that changes that record without a new
// version fails the markers job (scripts/mcp-registry-bump.js).
//
//   node scripts/test-mcp-registry-bump.js
//
// Offline: temp git repositories for each verdict, the workflow as parsed,
// and the committed server.json.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";
import { bumpVerdict } from "./mcp-registry-bump.js";
import { canonical, recordOf, PUBLISHER_META } from "./mcp-registry-tools.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "mcp-registry-bump.js");

const doc = (version, record) => ({ name: "tools.agent402/agent402", version, packages: [{ identifier: "agent402-mcp", version }], ...(record ? { _meta: { [PUBLISHER_META]: record } } : {}) });
const A = { tools: ["catalog.call", "catalog.find"], toolsDigest: "sha256:aaa" };
const B = { tools: ["catalog.call", "catalog.find", "web.thing"], toolsDigest: "sha256:bbb" };

// 1) The verdicts.
ok(bumpVerdict(doc("1.0.0"), doc("1.0.0", A)).ok, "a base with no record yet passes (the record is introduced)");
ok(bumpVerdict(doc("1.0.0", A), doc("1.0.0", A)).ok, "an unchanged record passes without a bump");
ok(bumpVerdict(doc("1.0.0", A), doc("1.1.0", B)).ok, "a changed record with a new version passes");
ok(!bumpVerdict(doc("1.0.0", A), doc("1.0.0", B)).ok, "a changed record with the same version fails");
ok(!bumpVerdict(doc("1.0.0", A), doc("1.0.0", { ...A, toolsDigest: "sha256:ccc" })).ok, "a changed digest alone, same version, fails");
ok(!bumpVerdict(doc("1.0.0", A), doc("1.0.0")).ok, "dropping the record fails");
ok(!bumpVerdict(doc("1.0.0", A), { ...doc("1.0.0", B), version: "1.1.0" }).ok, "a version moved in one field only does not count as a bump");

// 2) The script over real commits.
{
  const repo = mkdtempSync(join(tmpdir(), "a402-registry-bump-"));
  const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
  git("init", "-q");
  mkdirSync(join(repo, "mcp"));
  const commit = (d, msg) => { writeFileSync(join(repo, "mcp", "server.json"), `${JSON.stringify(d, null, 2)}\n`); git("add", "mcp/server.json"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };
  const run = (b, h) => spawnSync(process.execPath, [SCRIPT, b, h], { cwd: repo, encoding: "utf8" });
  const c0 = commit(doc("1.0.0"), "no record");
  const c1 = commit(doc("1.0.0", A), "record");
  const c2 = commit(doc("1.0.0", B), "record changed, no bump");
  const c3 = commit(doc("1.1.0", B), "bump");
  let r = run(c0, c1); ok(r.status === 0, `introducing the record passes (exit ${r.status})`);
  r = run(c1, c2); ok(r.status === 1 && /::error::.*version did not/.test(r.stderr), `a changed record without a bump fails with an error line (exit ${r.status})`);
  r = run(c1, c3); ok(r.status === 0 && /changed with the version/.test(r.stdout), `the same change with a bump passes (exit ${r.status})`);
  r = run(c3, c3); ok(r.status === 0, "an unchanged range passes");
  r = run("0".repeat(40), c3); ok(r.status === 2, `an unreadable base commit is exit 2, never a pass (exit ${r.status})`);
  rmSync(repo, { recursive: true, force: true });
}

// 3) The markers job runs it over the push range, before any job that publishes.
{
  const jobs = load(expandedDeployWorkflow()).jobs || {};
  const steps = jobs.markers?.steps || [];
  const step = steps.find((s) => /node scripts\/mcp-registry-bump\.js "\$BASE" "\$AFTER"/.test(String(s.run || "")));
  ok(!!step && !step["continue-on-error"] && !step.if, "the markers job runs the bump check unconditionally");
  ok(step && step.env?.BEFORE === "${{ github.event.before }}" && step.env?.AFTER === "${{ github.event.after }}", "the check reads the push range");
  ok(String(steps[0]?.with?.["fetch-depth"]) === "0", "the markers job checks out full history, so the base commit is there");
  ok(/BASE="\$AFTER~1"/.test(String(step?.run || "")), "a push with no readable base compares the head with its parent");
  const needs = (j) => [].concat(jobs[j]?.needs || []);
  ok(needs("publish").includes("markers") || needs("publish").some((n) => needs(n).includes("markers")), "the publish job waits on the markers job");
}

// 4) The committed server.json carries a record within the registry's size for publisher metadata.
{
  const srv = JSON.parse(readFileSync(join(ROOT, "mcp", "server.json"), "utf8"));
  const rec = recordOf(srv);
  ok(rec && Array.isArray(rec.tools) && rec.tools.length > 0 && /^sha256:[0-9a-f]{64}$/.test(rec.toolsDigest || ""), "mcp/server.json records the described tools and their digest");
  ok(Buffer.byteLength(JSON.stringify(srv._meta[PUBLISHER_META])) < 4096, "the publisher-provided metadata stays under 4 KB");
  ok(canonical({ b: 1, a: [{ d: 1, c: 2 }] }) === canonical({ a: [{ c: 2, d: 1 }], b: 1 }), "the digest input is key-order blind");
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
