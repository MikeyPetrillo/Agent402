#!/usr/bin/env node
// No catalog tool reads GitHub's API. GitHub's Acceptable Use Policies,
// section 6, bar reselling or exploiting "any portion of the Service, use of
// the Service, or access to the Service" without written permission, so the
// tools that read it were rebuilt: github-repo reads the Software Heritage
// archive (src/tools/swh-repo.js) and mcp-package-check reports the declared
// repository without reading the hosting site's record.
//   1. a scan of every tracked file under src/ finds no GitHub API host and no
//      /repos/ API path, except src/transparency.js, which reads this
//      project's own repository's traffic for its own page and is no tool;
//   2. no catalog definition that these kits export declares a GitHub host in
//      upstreamHosts;
//   3. the two rebuilt tools, run with fetch recorded, reach no GitHub host;
//   4. CONTROLS: the pattern catches each form it is for and passes
//      look-alikes, the excused file does name the host (so the scan reads
//      it), and a planted read in a copy of a kit is caught.
//
//   node scripts/test-no-github-api-tools.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { urlMatches } from "./lib/url-host.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const root = new URL("../", import.meta.url);

export const GITHUB_API_RE = /(?<![a-z0-9-])(?:api|uploads)\.github\.com(?![a-z0-9-])|github\.com\/repos\//i;
const EXCUSED = new Set(["src/transparency.js"]);

// ---- 4. controls ---------------------------------------------------------------
for (const s of ["https://api.github.com/repos/a/b", "API.GITHUB.COM", "uploads.github.com", "https://github.com/repos/a/b"]) ok(GITHUB_API_RE.test(s), `CONTROL: the pattern catches "${s}"`);
for (const s of ["https://github.com/expressjs/express", "api.github.community", "myapi.github.com.example", "archive.softwareheritage.org"]) ok(!GITHUB_API_RE.test(s), `CONTROL: the pattern passes "${s}"`);

// ---- 1. the source tree ----------------------------------------------------------
const files = execFileSync("git", ["ls-files", "-z", "src"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const scan = (list, read) => {
  const hits = [];
  for (const f of list) {
    if (EXCUSED.has(f) || !/\.(m?js|cjs|json)$/.test(f)) continue;
    const text = read(f);
    if (text && GITHUB_API_RE.test(text)) text.split("\n").forEach((l, i) => { if (GITHUB_API_RE.test(l)) hits.push(`${f}:${i + 1}`); });
  }
  return hits;
};
const readTracked = (f) => { try { return readFileSync(new URL(f, root), "utf8"); } catch { return ""; } };
const hits = scan(files, readTracked);
ok(files.length > 300, `the scan reads the tracked source files (${files.length})`);
ok(hits.length === 0, `no source file reads GitHub's API (${hits.slice(0, 6).join(", ") || "none"})`);
ok([...EXCUSED].every((f) => GITHUB_API_RE.test(readTracked(f))), "CONTROL: the excused file does name the host, so the scan would see one");
{
  const kit = readTracked("src/tools/enrich-kit.js");
  const planted = scan(["src/tools/enrich-kit.js"], () => `${kit}\nconst X = "https://api.github.com/repos/" + o;\n`);
  ok(planted.length === 1, "CONTROL: a read planted in a copy of a kit is caught");
}

// ---- 2. declared hosts ---------------------------------------------------------------
const { ENRICH_TOOLS } = await import("../src/tools/enrich-kit.js");
const { MCP_PACKAGE_TOOLS } = await import("../src/tools/mcp-package-kit.js");
const declared = [...ENRICH_TOOLS, ...MCP_PACKAGE_TOOLS].flatMap((t) => (t.upstreamHosts || []).map((h) => `${t.slug}:${h}`));
ok(!declared.some((d) => /github\.com$/i.test(d)), `no definition declares a GitHub host (${declared.join(", ") || "none"})`);
ok(ENRICH_TOOLS.find((t) => t.slug === "github-repo")?.upstreamHosts?.[0] === "archive.softwareheritage.org", "github-repo declares the archive host");

// ---- 3. the rebuilt tools, run --------------------------------------------------------
{
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    const u = String(url?.url ?? url);
    seen.push(new URL(u).host);
    if (urlMatches(u, "registry.npmjs.org", "/", { scheme: "https" })) {
      return new Response(JSON.stringify({ name: "pkg", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { name: "pkg", version: "1.0.0", repository: { url: "git+https://github.com/acme/pkg.git" } } }, time: { created: "2026-01-01T00:00:00Z", "1.0.0": "2026-01-01T00:00:00Z" }, maintainers: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ exception: "NotFoundExc" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  try {
    await ENRICH_TOOLS.find((t) => t.slug === "github-repo").handler({ owner: "acme", repo: "pkg" }).catch(() => null);
    const pkg = await MCP_PACKAGE_TOOLS[0].handler({ package: "pkg" }).catch((e) => ({ error: e.message }));
    ok(seen.length >= 2, `CONTROL: both tools reached the recorded fetch (${seen.join(", ")})`);
    ok(!seen.some((h) => /github\.com$/i.test(h)), "neither rebuilt tool reaches a GitHub host");
    ok(pkg?.repository?.github === "acme/pkg" && pkg.sources?.join() === "registry.npmjs.org", `mcp-package-check still reports the declared repository (${JSON.stringify(pkg?.repository || pkg)})`);
  } finally { globalThis.fetch = real; }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
