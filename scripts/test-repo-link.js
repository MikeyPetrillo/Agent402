// The public source link is the one surface that still carried a PERSON.
//
// This site publishes receiving wallet addresses on purpose: being checkable
// against the chain is the product. A wallet is only a number until something
// ties it to a person, and the repository URL was that something - it appeared
// in the footer of every page, in six Organization JSON-LD `sameAs` blocks
// (which is precisely what a search engine reads to join an entity to an
// account), on /company, /terms, /security and /why, in the connector copy
// agents read, in the discovery manifest, and in the User-Agent other
// operators see in their own logs.
//
// Moving the repository to an organisation account is the real fix and it
// happens on GitHub. What this pins is that the move stays a ONE-LINE change:
// every served surface reads src/repo-link.js, so a new page cannot quietly
// re-hardcode a spelling that the next rename would then miss.
//
//   node scripts/test-repo-link.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };

// ---------------------------------------------------------------------------
// The constant itself.
// ---------------------------------------------------------------------------
const { REPO_URL, REPO_SLUG, REPO_NAMESPACE, repoUrl } = await import("../src/repo-link.js");
ok(/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(REPO_URL), `REPO_URL is a bare repo URL (${REPO_URL})`);
ok(!REPO_URL.endsWith("/"), "no trailing slash, so repoUrl() cannot produce a double slash");
ok(REPO_SLUG === REPO_URL.replace("https://github.com/", ""), `REPO_SLUG is owner/name (${REPO_SLUG})`);
ok(REPO_NAMESPACE === `io.github.${REPO_SLUG.split("/")[0]}`, `REPO_NAMESPACE follows the owner (${REPO_NAMESPACE})`);
ok(repoUrl("issues") === `${REPO_URL}/issues`, "repoUrl joins a path");
ok(repoUrl("/issues") === `${REPO_URL}/issues`, "a leading slash on the path does not double up");
ok(repoUrl() === REPO_URL, "repoUrl() with no path is the bare URL");

// The override is the whole point: if it does not take, the rename is still a
// sweep through forty files.
const OVERRIDE = "https://github.com/some-org/Agent402";
process.env.AGENT402_REPO_URL = OVERRIDE;
const reread = await import(`../src/repo-link.js?override=${Date.now()}`);
ok(reread.REPO_URL === OVERRIDE, `AGENT402_REPO_URL overrides the default (got ${reread.REPO_URL})`);
ok(reread.REPO_SLUG === "some-org/Agent402", "the slug follows the override");
ok(reread.REPO_NAMESPACE === "io.github.some-org", "the account namespace follows the override");
// The MCP Registry name is the domain's, not the repository account's: moving
// the repository does not rename the registry entry.
{
  const profiles = await import(`../src/org-profiles.js?override=${Date.now()}`);
  const server = JSON.parse(readFileSync(join(ROOT, "mcp/server.json"), "utf8"));
  ok(profiles.MCP_REGISTRY_NAME === server.name && !profiles.MCP_REGISTRY_NAME.startsWith("io.github."), `the MCP Registry name does not follow the override (${profiles.MCP_REGISTRY_NAME})`);
}
ok(reread.repoUrl("wiki/Security-Model") === `${OVERRIDE}/wiki/Security-Model`, "paths follow the override");
delete process.env.AGENT402_REPO_URL;

// The footer's "source" link: the repository tree at the commit this server
// was built from, on every page, and absent when the build names no commit.
{
  const { runningSourceUrl } = await import("../src/repo-link.js");
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  ok(runningSourceUrl({ RAILWAY_GIT_COMMIT_SHA: SHA }) === `${REPO_URL}/tree/${SHA}` && runningSourceUrl({ GIT_COMMIT_SHA: "ABCDEF1" }) === `${REPO_URL}/tree/abcdef1`, "the running source is the repository tree at the build's commit");
  ok(runningSourceUrl({}) === null && runningSourceUrl({ RAILWAY_GIT_COMMIT_SHA: "main" }) === null && runningSourceUrl({ GIT_COMMIT_SHA: "abc/../../x" }) === null && runningSourceUrl({ GIT_COMMIT_SHA: "abc123" }) === null, "no commit, or a value that is not a commit id, links nothing");
  const keep = [process.env.RAILWAY_GIT_COMMIT_SHA, process.env.GIT_COMMIT_SHA];
  delete process.env.RAILWAY_GIT_COMMIT_SHA; delete process.env.GIT_COMMIT_SHA;
  const off = (await import(`../src/ledger-chrome.js?source=off${Date.now()}`)).ledgerFooterCompact();
  process.env.RAILWAY_GIT_COMMIT_SHA = SHA;
  const on = (await import(`../src/ledger-chrome.js?source=on${Date.now()}`)).ledgerFooterCompact();
  if (keep[0] === undefined) delete process.env.RAILWAY_GIT_COMMIT_SHA; else process.env.RAILWAY_GIT_COMMIT_SHA = keep[0];
  if (keep[1] !== undefined) process.env.GIT_COMMIT_SHA = keep[1];
  ok(on.includes(`<a href="${REPO_URL}/tree/${SHA}" rel="noopener" title="Source of this version"`) && />this version<span class="ml-ext" aria-hidden="true"> ↗<\/span><\/a>/.test(on), "a build that names its commit: the footer links the source of this version");
  ok(!/Source of this version/.test(off) && !/\/tree\//.test(off), "a build that names none: the footer carries no such link");
}

// ---------------------------------------------------------------------------
// The sweep. A served module may not spell the URL out again.
// ---------------------------------------------------------------------------
const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : p.endsWith(".js") ? [p] : [];
});

// Deliberate keeps, each with its reason stated. A file added here needs one.
const EXEMPT = new Map([
  ["src/repo-link.js", "the definition itself"],
]);

const files = walk(join(ROOT, "src")).map((p) => relative(ROOT, p));
const offenders = [];
for (const rel of files) {
  if (EXEMPT.has(rel)) continue;
  const src = readFileSync(join(ROOT, rel), "utf8");
  // Strip line comments: a comment naming the old URL is documentation, not a
  // served surface, and failing on one would train the next author to delete
  // the explanation rather than the link.
  const code = src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  if (/github\.com\/MikeyPetrillo/i.test(code)) offenders.push(rel);
}
ok(offenders.length === 0, `no served module hardcodes the repository URL (offenders: ${offenders.join(", ") || "none"})`);

// CONTROL. A sweep that has never seen a hit cannot tell "clean" from "blind".
const control = "const x = `<a href=\"https://github.com/MikeyPetrillo/Agent402\">source</a>`;";
ok(/github\.com\/MikeyPetrillo/i.test(control), "control: the sweep's own pattern matches a planted hardcoded link");

// And the reach: the surfaces that most need to follow a move must actually
// import it, or the sweep above passes while they render a stale URL from
// somewhere the pattern does not look.
const MUST_IMPORT = ["src/ledger-chrome.js", "src/ledger-home.js", "src/company.js",
  "src/terms.js", "src/security-page.js", "src/why.js", "src/discovery.js", "src/transparency.js",
  "src/seo.js"];
// (src/tools/web-kit.js read it for the User-Agent it sent; that string now
// comes from src/user-agents.js and names no repository.)
for (const rel of MUST_IMPORT) {
  const src = readFileSync(join(ROOT, rel), "utf8");
  ok(/from "\.\.?\/repo-link\.js"/.test(src), `${rel} reads the constant`);
}

console.log(`\n${pass} passed (${files.length} modules swept)`);
