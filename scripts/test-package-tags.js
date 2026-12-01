// Per-package version tags (scripts/package-tags.js, run by deploy.yml's
// github-release job): each published package's current version is tagged
// <name>@<version> at the commit the registry records it was published from.
//   - the plan, offline;
//   - the package list read from the workflow text equals the list the YAML
//     reader gives (scripts/lib/published-packages.js);
//   - the script end to end against a stub gh and a stub registry on port 0:
//     a tag is created at the registry's gitHead and nowhere else; a present
//     tag, an unpublished version, a version with no gitHead and a commit this
//     repository does not hold create nothing; an unreadable registry or API
//     warns and exits 0; --plan writes nothing; a repo that is not owner/repo
//     is refused;
//   - the job: the step runs in github-release (contents: write there only),
//     after the release step, with no package install.
//
//   node scripts/test-package-tags.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publishDirs, plan, tagOf } from "./package-tags.js";
import { publishedPackageDirs } from "./lib/published-packages.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const SHA = "b".repeat(40);

// --- the plan ---
ok(plan({ tagExists: true, published: true, gitHead: SHA, commitExists: true }) === "none", "a present tag: nothing");
ok(plan({ tagExists: false, published: false, gitHead: null, commitExists: false }) === "not-published", "a version the registry does not hold: nothing to tag yet");
ok(plan({ tagExists: false, published: true, gitHead: null, commitExists: false }) === "no-commit-recorded", "a version with no gitHead is not tagged");
ok(plan({ tagExists: false, published: true, gitHead: "main", commitExists: true }) === "no-commit-recorded", "a gitHead that is not a commit id is not tagged");
ok(plan({ tagExists: false, published: true, gitHead: SHA, commitExists: false }) === "commit-not-here", "a commit this repository does not hold is not tagged");
ok(plan({ tagExists: false, published: true, gitHead: SHA, commitExists: true }) === "tag", "a published version with a commit here is tagged");
ok(tagOf("agent402-mcp", "1.2.3") === "agent402-mcp@1.2.3", "the tag is <name>@<version>");

// --- the package list ---
const raw = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
const dirs = publishDirs(raw);
const viaYaml = publishedPackageDirs();
ok(dirs.length >= 10 && JSON.stringify(dirs) === JSON.stringify(viaYaml), `the script reads the publish job's package directories (${dirs.length}, the YAML reader gives ${viaYaml.length})`);
const pkgs = dirs.map((d) => JSON.parse(readFileSync(join(ROOT, d, "package.json"), "utf8")));
ok(new Set(pkgs.map((p) => tagOf(p.name, p.version))).size === pkgs.length, "every package has its own tag name");

// --- end to end ---
const dir = mkdtempSync(join(tmpdir(), "pkg-tags-test-"));
const log = join(dir, "calls.jsonl");
const stub = join(dir, "gh");
writeFileSync(join(dir, "stub.mjs"), `
import { appendFileSync } from "node:fs";
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
const st = process.env.STUB_STATE;
if (a[0] !== "api") process.exit(2);
if (a.includes("POST")) process.exit(st === "refuse-write" ? 1 : 0);
if (st === "broken") { console.error("HTTP 502"); process.exit(1); }
if (a[1].includes("/git/ref/tags/")) { if (st === "tagged") { console.log("{}"); process.exit(0); } console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
if (a[1].includes("/commits/")) { if (st === "no-commit") { console.error("gh: No commit found for SHA (HTTP 422)"); process.exit(1); } console.log("sha"); process.exit(0); }
process.exit(2);
`);
writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "stub.mjs")}" "$@"\n`);
chmodSync(stub, 0o755);

let registryMode = "published";
const reg = createServer((req, res) => {
  const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  const [, name, version] = decodeURIComponent(req.url).split("/");
  if (registryMode === "down") return send(503, { error: "unavailable" });
  if (registryMode === "absent") return send(404, { error: "version not found" });
  return send(200, { name, version, ...(registryMode === "no-head" ? {} : { gitHead: registryMode === "bad-head" ? "main; rm -rf /" : SHA }) });
});
await new Promise((r) => reg.listen(0, "127.0.0.1", r));
const REG = `http://127.0.0.1:${reg.address().port}`;

function run(state, mode, { args = [], env = {} } = {}) {
  registryMode = mode;
  writeFileSync(log, "");
  return new Promise((done) => {
    const p = spawn(process.execPath, [join(ROOT, "scripts/package-tags.js"), ...args], { env: { ...process.env, GH_CMD: stub, STUB_STATE: state, GH_REPO: "o/r", NPM_REGISTRY_URL: REG, ...env } });
    let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
    p.on("exit", (code) => {
      const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      done({ code, out, calls, writes: calls.filter((c) => c.includes("POST")) });
    });
  });
}
let r = await run("untagged", "published");
ok(r.code === 0 && r.writes.length === pkgs.length, `every published, untagged package version is tagged (${r.writes.length} of ${pkgs.length})`);
ok(r.writes.every((w) => w.includes(`sha=${SHA}`) && w[3] === "repos/o/r/git/refs"), "each tag is created at the registry's gitHead through the refs API");
ok(pkgs.every((p) => r.writes.some((w) => w.includes(`ref=refs/tags/${p.name}@${p.version}`))), "each tag is named <name>@<version> from the package's own package.json");
r = await run("tagged", "published");
ok(r.code === 0 && r.writes.length === 0, "a present tag: nothing is written");
r = await run("untagged", "absent");
ok(r.code === 0 && r.writes.length === 0 && /not-published/.test(r.out), "a version the registry does not hold is not tagged");
r = await run("untagged", "no-head");
ok(r.code === 0 && r.writes.length === 0 && /no-commit-recorded/.test(r.out), "a version with no gitHead is not tagged");
r = await run("untagged", "bad-head");
ok(r.code === 0 && r.writes.length === 0 && !r.calls.some((c) => c.join(" ").includes("rm -rf")), "a gitHead that is not a commit id reaches no command");
r = await run("no-commit", "published");
ok(r.code === 0 && r.writes.length === 0 && /commit-not-here/.test(r.out), "a commit this repository does not hold is not tagged");
r = await run("untagged", "down");
ok(r.code === 0 && r.writes.length === 0 && /::warning::/.test(r.out), "an unreadable registry warns, writes nothing and exits 0");
r = await run("broken", "published");
ok(r.code === 0 && r.writes.length === 0 && /::warning::/.test(r.out), "an unreadable tag state warns, writes nothing and exits 0");
r = await run("refuse-write", "published");
ok(r.code === 0 && /could not be created/.test(r.out) && /0 created/.test(r.out), "a refused write warns and is not counted as created");
r = await run("untagged", "published", { args: ["--plan"] });
ok(r.code === 0 && r.writes.length === 0 && /: tag at /.test(r.out), "--plan prints the plan and writes nothing");
r = await run("untagged", "published", { env: { GH_REPO: "o/r --x" } });
ok(r.code !== 0 && r.calls.length === 0, "a repo that is not owner/repo is refused before any call");
reg.close();

// --- the job ---
const m = /\n  github-release:\n([\s\S]*?)(?=\n  [a-z][\w-]*:\n|$)/.exec(raw);
const job = m ? m[1] : "";
ok(/run: node scripts\/package-tags\.js/.test(job), "the github-release job runs the package tag step");
ok(job.indexOf("node scripts/github-release.js") < job.indexOf("node scripts/package-tags.js"), "it runs after the release step");
ok(!/npm (ci|install)|setup-node/.test(job) && /permissions:\n\s+contents: write\n/.test(job), "the job installs no packages and holds contents: write only");
const src = readFileSync(join(ROOT, "scripts/package-tags.js"), "utf8");
ok([...src.matchAll(/^import .* from "([^"]+)";$/gm)].every((i) => i[1].startsWith("node:")), "the script imports nothing outside node");
ok((raw.match(/scripts\/package-tags\.js/g) || []).length === 2, "no other job runs it (one step and its comment)");

console.log(`\ntest-package-tags: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
