// mcp-package-kit offline: a stub npm registry on an HTTP server bound to
// 127.0.0.1:0. The kit keeps reading through safeFetch (which refuses a
// loopback target by design), so a fetch shim rewrites the registry origin
// to the stub and forwards the request as-is (any other origin, GitHub's API
// included, throws: the kit reads only the registry); the size
// cap, the timeout and the body streaming inside safeFetch all run for real.
//
// Pinned: input parsing (names, specs, npx command lines) refuses before any
// egress; dist-tag and exact-version resolution; the facts and signals for a
// version with provenance, one with install scripts, a deprecated one; a
// package document over the cap falling back to the version document and
// saying so; the declared repository reported without any read of the
// hosting site; a missing package and a missing version as 404; caching.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MCP_PACKAGE_TOOLS, parsePackageInput, packageFromCommand, githubRepoOf, describePackage, __test } from "../src/tools/mcp-package-kit.js";

let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); console.log(`ok - ${m}`); };
const h = MCP_PACKAGE_TOOLS.find((t) => t.slug === "mcp-package-check").handler;
const throws = async (p, status, m, re) => {
  try { await p; } catch (e) { ok(e.statusCode === status && (!re || re.test(e.message)), `${m} (${e.statusCode} ${String(e.message).slice(0, 90)})`); return e; }
  ok(false, `${m} (did not throw)`);
};
const DAY = 86_400_000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();

// ---- fixtures ---------------------------------------------------------------
const GOOD = {
  name: "good-pkg",
  "dist-tags": { latest: "1.2.0", next: "1.3.0-beta.1" },
  time: { created: iso(400), modified: iso(3), "1.0.0": iso(400), "1.2.0": iso(3), "1.3.0-beta.1": iso(0) },
  maintainers: [{ name: "alice", email: "a@example.org" }, { name: "bob", email: "b@example.org" }],
  versions: {
    "1.0.0": { name: "good-pkg", version: "1.0.0", dist: { integrity: "sha512-old" }, maintainers: [{ name: "alice" }] },
    "1.2.0": {
      name: "good-pkg", version: "1.2.0", license: "MIT", engines: { node: ">=20" },
      bin: { "good-pkg": "index.js", "good-pkg-admin": "admin.js" },
      scripts: { build: "tsc", test: "node test.js" },
      dependencies: { a: "1", b: "2", c: "3" }, optionalDependencies: { d: "1" }, peerDependencies: { e: "1" },
      repository: { type: "git", url: "git+https://github.com/Acme/Good-Pkg.git", directory: "packages/good" },
      maintainers: [{ name: "alice", email: "a@example.org" }, { name: "bob", email: "b@example.org" }],
      dist: {
        integrity: "sha512-abc", signatures: [{ keyid: "k", sig: "s" }],
        attestations: { url: "https://registry.npmjs.org/-/npm/v1/attestations/good-pkg@1.2.0", provenance: { predicateType: "https://slsa.dev/provenance/v1" } },
      },
    },
    "1.3.0-beta.1": { name: "good-pkg", version: "1.3.0-beta.1", dist: { integrity: "sha512-beta" }, repository: "github:Acme/Good-Pkg" },
  },
};
const SCRIPTED = {
  name: "@acme/scripted",
  "dist-tags": { latest: "0.0.3" },
  time: { created: iso(1), "0.0.3": iso(1) },
  maintainers: [{ name: "mallory" }],
  versions: {
    "0.0.3": {
      name: "@acme/scripted", version: "0.0.3", bin: "cli.js",
      scripts: { postinstall: "node setup.js", prepare: "husky", preinstall: " " },
      dependencies: { x: "1" }, bundleDependencies: ["x"],
      maintainers: [{ name: "mallory" }],
      dist: { integrity: "sha512-xyz", signatures: [] },
    },
  },
};
const OLD = {
  name: "old-pkg",
  "dist-tags": { latest: "2.0.0" },
  time: { created: iso(2000), "2.0.0": iso(900) },
  maintainers: [{ name: "carol" }],
  versions: { "2.0.0": { name: "old-pkg", version: "2.0.0", deprecated: "use new-pkg instead", repository: "https://gitlab.com/carol/old-pkg", dist: {} } },
};
const LIMITED = { ...GOOD, name: "limited-pkg", versions: { "1.2.0": { ...GOOD.versions["1.2.0"], name: "limited-pkg", repository: "https://github.com/acme/limited" } }, "dist-tags": { latest: "1.2.0" } };
const RENAMED = { ...GOOD, name: "renamed-pkg", versions: { "1.2.0": { ...GOOD.versions["1.2.0"], name: "renamed-pkg", repository: "https://github.com/acme/old-name" } }, "dist-tags": { latest: "1.2.0" } };
const HIDDEN = { ...GOOD, name: "hidden-pkg", versions: { "1.2.0": { ...GOOD.versions["1.2.0"], name: "hidden-pkg", repository: "https://github.com/acme/hidden" } }, "dist-tags": { latest: "1.2.0" } };
const GONE = { ...GOOD, name: "gone-pkg", versions: { "1.2.0": { ...GOOD.versions["1.2.0"], name: "gone-pkg", repository: "https://github.com/acme/gone" } }, "dist-tags": { latest: "1.2.0" } };
const BIG_VERSION_DOC = { name: "big-pkg", version: "7.0.0", scripts: { postinstall: "x" }, maintainers: [{ name: "dave" }], dist: { integrity: "sha512-big" }, repository: "https://github.com/acme/big" };
const BIG_BODY = JSON.stringify({ name: "big-pkg", "dist-tags": { latest: "7.0.0" }, versions: { "7.0.0": BIG_VERSION_DOC }, readme: "x".repeat(__test.PACKUMENT_MAX_BYTES + 1024) });

const REGISTRY = new Map([
  ["/good-pkg", GOOD], ["/@acme%2Fscripted", SCRIPTED], ["/old-pkg", OLD], ["/limited-pkg", LIMITED], ["/renamed-pkg", RENAMED], ["/gone-pkg", GONE], ["/hidden-pkg", HIDDEN],
  ["/big-pkg/latest", BIG_VERSION_DOC], ["/big-pkg/7.0.0", BIG_VERSION_DOC],
]);
const hits = [];
const server = createServer((req, res) => {
  const path = req.url.split("?")[0];
  hits.push(`${req.headers["x-stub-origin"]}${path}`);
  if (req.headers["x-stub-origin"] === "registry") {
    if (path === "/big-pkg") { res.writeHead(200, { "content-type": "application/json" }); return res.end(BIG_BODY); }
    const doc = REGISTRY.get(path);
    if (!doc) { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "Not found" })); }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(doc));
  }
  res.writeHead(500, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "the stub serves the registry only" }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${server.address().port}`;

const realFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = (url, init = {}) => {
  fetches++;
  const u = new URL(String(url));
  const origin = u.origin === "https://registry.npmjs.org" ? "registry" : null;
  if (!origin) throw new Error(`stub: unexpected origin ${u.origin}`);
  // Forward everything but the SSRF dispatcher, which would refuse the loopback stub.
  const { dispatcher, ...rest } = init;
  return realFetch(`${STUB}${u.pathname}${u.search}`, { ...rest, headers: { ...(rest.headers || {}), "x-stub-origin": origin } });
};
const reset = () => { __test.reset(); hits.length = 0; fetches = 0; };

try {
  // ---- parsing, no egress --------------------------------------------------
  reset();
  await throws(h({}), 400, "missing package -> 400");
  await throws(h({ package: "   " }), 400, "blank package -> 400");
  await throws(h({ package: "Bad Name!" }), 400, "a name with a space -> 400");
  await throws(h({ package: "../etc" }), 400, "a path-shaped name -> 400");
  await throws(h({ package: "good-pkg", version: "^1.0.0" }), 400, "a range -> 400", /exact version or a dist-tag/);
  await throws(h({ package: "good-pkg@1.2.0", version: "1.0.0" }), 400, "version disagreeing with the spec -> 400");
  await throws(h({ package: "npx -y --yes" }), 400, "a command line with no package -> 400");
  await throws(h({ package: "x".repeat(600) }), 400, "an oversized input -> 400");
  ok(fetches === 0, "every refusal happens before any egress");

  ok(packageFromCommand("npx -y agent402-mcp@latest") === "agent402-mcp@latest", "npx -y name@tag");
  ok(packageFromCommand("npx --yes -p @scope/pkg@1.0.0 run-it --flag") === "@scope/pkg@1.0.0", "-p names the package over the command");
  ok(packageFromCommand("npx --package=@scope/pkg cmd") === "@scope/pkg", "--package= form");
  ok(packageFromCommand("npm exec -- some-pkg arg") === "some-pkg", "npm exec -- form");
  ok(packageFromCommand("npm x some-pkg") === "some-pkg", "npm x form");
  ok(packageFromCommand("node index.js") === null, "not a package runner");
  assert.deepEqual(parsePackageInput({ package: "@acme/scripted" }), { name: "@acme/scripted", version: "latest" });
  assert.deepEqual(parsePackageInput({ package: "npx -y good-pkg@next" }), { name: "good-pkg", version: "next" });
  assert.deepEqual(parsePackageInput({ package: "good-pkg@1.2.0", version: "1.2.0" }), { name: "good-pkg", version: "1.2.0" });
  assert.deepEqual(parsePackageInput({ package: "JSONStream" }), { name: "JSONStream", version: "latest" });
  ok(true, "specs, scopes, dist-tags and legacy casing parse as written");
  assert.deepEqual(githubRepoOf({ url: "git+ssh://git@github.com/Acme/Good-Pkg.git" }), { owner: "Acme", repo: "Good-Pkg" });
  assert.deepEqual(githubRepoOf("github:acme/x"), { owner: "acme", repo: "x" });
  ok(githubRepoOf("https://gitlab.com/carol/old-pkg") === null && githubRepoOf("https://github.com/acme/../x") === null, "repository parsing: GitHub only, no path tricks");

  // ---- a version with provenance and a matching repository ----------------
  reset();
  const good = await h({ package: "good-pkg" });
  ok(good.version === "1.2.0" && good.requestedVersion === "latest" && good.distTags.includes("latest"), "latest resolves through dist-tags");
  ok(good.versionAgeDays === 3 && good.packageAgeDays === 400 && good.versionCount === 3, "ages from the time map, version count from versions");
  ok(good.maintainers.count === 2 && good.maintainers.names.join() === "alice,bob", "maintainers counted and named, emails dropped");
  ok(good.provenance.attested === true && good.provenance.predicateType.includes("slsa") && good.provenance.registrySignatures === 1, "provenance attestation read from dist");
  ok(good.installScripts.present === false && good.installScripts.runOnInstall.length === 0, "build and test scripts are not install scripts");
  ok(good.dependencies.runtime === 3 && good.dependencies.optional === 1 && good.dependencies.peer === 1 && good.dependencies.bundled.length === 0, "dependency counts");
  ok(good.binaries.join() === "good-pkg,good-pkg-admin" && good.license === "MIT" && good.engines.node === ">=20", "binaries, license, engines");
  ok(good.repository.github === "Acme/Good-Pkg" && good.repository.declared === "git+https://github.com/Acme/Good-Pkg.git" && good.repository.directory === "packages/good" && Object.keys(good.repository).join() === "declared,directory,github", "the declared repository is reported as declared, with no hosting-site fields");
  ok(good.complete === true && good.partial === false && good.skippedReads.length === 0 && Object.keys(good.reads).join() === "registry" && good.sources.join() === "registry.npmjs.org", "the registry read is the whole answer -> complete");
  ok(good.signals.includes("provenance attestation present (https://slsa.dev/provenance/v1)") && good.signals.includes("no install script declared") && good.signals.includes("version 1.2.0 published 3 days ago") && !good.signals.some((x) => /GitHub/.test(x)), "signals are neutral statements of the facts, none about the hosting site");
  ok(!/\b(safe|secure|risk|trust|score)\b/i.test(JSON.stringify(good.signals)), "no verdict words in the signals");
  ok(hits.join() === "registry/good-pkg", `one registry read and nothing else (${hits.join(", ")})`);

  const again = await h({ package: "good-pkg@1.2.0" });
  ok(again.version === "1.2.0" && hits.length === 1, "the second call answers from the cache (no new reads)");
  const next = await h({ package: "npx -y good-pkg@next" });
  ok(next.version === "1.3.0-beta.1" && next.versionAgeDays === 0 && next.signals.includes("version 1.3.0-beta.1 published today") && next.distTags.join() === "next", "another dist-tag from the same cached document");
  ok(next.provenance.attested === false && next.signals.includes("no provenance attestation"), "a version without attestations says so");

  // ---- install scripts, bundled deps, a scoped name ------------------------
  reset();
  const scripted = await h({ package: "@acme/scripted" });
  ok(hits[0] === "registry/@acme%2Fscripted", "a scoped name travels with the scope separator encoded");
  ok(scripted.installScripts.present === true && scripted.installScripts.runOnInstall.join() === "postinstall" && scripted.installScripts.otherHooks.join() === "prepare", "postinstall counted, a blank preinstall ignored, prepare listed apart");
  ok(scripted.signals.includes("install script present: postinstall") && scripted.signals.some((s) => s.startsWith("prepare script declared")), "install script signals");
  ok(scripted.dependencies.bundled.join() === "x" && scripted.binaries.join() === "scripted" && scripted.maintainers.count === 1, "bundled list, a string bin named after the package, single maintainer");
  ok(scripted.signals.includes("single maintainer") && scripted.signals.includes("package first published 1 day ago, 1 version"), "maintainer and age signals");
  ok(scripted.repository.github === null && scripted.signals.includes("no repository declared in the manifest") && scripted.complete === true, "no repository: said so, still complete");

  // ---- deprecated, repository outside GitHub -------------------------------
  reset();
  const old = await h({ package: "old-pkg" });
  ok(old.deprecated === "use new-pkg instead" && old.signals[0] === "version is deprecated: use new-pkg instead", "deprecation is the first signal");
  ok(old.repository.github === null && typeof old.repository.declared === "string" && hits.length === 1, "a repository elsewhere is named as declared; one registry read");

  // ---- a declared GitHub repository is never read ---------------------------
  for (const pkg of ["limited-pkg", "renamed-pkg", "gone-pkg", "hidden-pkg"]) {
    reset();
    const r = await h({ package: pkg });
    ok(r.version === "1.2.0" && typeof r.repository.github === "string" && r.complete === true && r.partial === false && hits.join() === `registry/${pkg}`, `${pkg}: the declared repository is named and only the registry is read (${hits.join(", ")})`);
  }

  // ---- oversize package document -> version document -----------------------
  reset();
  const big = await h({ package: "big-pkg" });
  ok(hits.join() === "registry/big-pkg,registry/big-pkg/latest", `oversize document, then the version document, and nothing else (${hits.join(", ")})`);
  ok(big.version === "7.0.0" && big.reads.registry === "version document" && big.publishedAt === null && big.versionAgeDays === null && big.versionCount === null, "the version document answers without dates or a count");
  ok(big.partial === true && big.skippedReads[0].read === "package document" && /over the 6MB cap/.test(big.skippedReads[0].reason), "the oversize read is named");
  ok(big.signals.includes("publish date of 7.0.0 not read (package document over the size cap)") && big.installScripts.present === true, "the missing date is a signal; the version's own facts still read");
  const bigExact = await h({ package: "big-pkg@7.0.0" });
  ok(bigExact.version === "7.0.0" && hits.filter((x) => x === "registry/big-pkg").length === 1, "the oversize verdict is cached; an exact version reads its own document");

  // ---- missing package, missing version ------------------------------------
  reset();
  await throws(h({ package: "nope-pkg" }), 404, "unknown package -> 404", /not on the npm registry/);
  await throws(h({ package: "good-pkg@9.9.9" }), 404, "unknown version -> 404 naming the dist-tags", /dist-tags: latest, next/);
  await throws(h({ package: "big-pkg@9.9.9" }), 404, "unknown version on the fallback path -> 404");

  // ---- describePackage is pure -----------------------------------------------
  const pure = describePackage({ name: "p", requestedVersion: "latest", versionDoc: { version: "1.0.0" } });
  ok(pure.signals.length >= 5 && pure.complete === true && pure.maintainers.count === 0 && pure.sources.join() === "registry.npmjs.org", "an empty manifest still describes itself");

  console.log(`\n${n} checks passed`);
} finally {
  globalThis.fetch = realFetch;
  server.close();
}
