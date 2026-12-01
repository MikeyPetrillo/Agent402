// The holds on dependency updates stay true to the tree they describe.
//   - A Dependabot ignore with a version range (it also blocks security PRs)
//     starts at the line AFTER the installed one: the next minor of a 0.x
//     package, the next major otherwise. A patch of the installed line still
//     comes in, and the change that installs a new line moves the range.
//   - Every ignored name is a dependency the root package still declares.
//   - No reason there names a Node major other than the one the images run.
//   - Each exact-version accept in scripts/socket-check.js names a version a
//     scanned lockfile still holds; one that left the tree is removed.
import { readFileSync } from "node:fs";
import { load } from "js-yaml";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.log(`FAIL - ${m}`); } };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {}), ...Object.keys(pkg.optionalDependencies || {})]);
const installed = (name) => lock.packages?.[`node_modules/${name}`]?.version ?? null;

const dependabotText = read(".github/dependabot.yml");
const dependabot = load(dependabotText);
const npmRoot = dependabot.updates.find((u) => u["package-ecosystem"] === "npm" && u.directory === "/");
const ignores = npmRoot?.ignore || [];
ok(ignores.length >= 5, `the root npm entry lists its holds (${ignores.length})`);

/** The range a version-range hold must carry for an installed version. */
function nextLine(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  if (!m) return null;
  return Number(m[1]) === 0 ? `>=0.${Number(m[2]) + 1}.0` : `>=${Number(m[1]) + 1}.0.0`;
}
ok(nextLine("0.21.2") === ">=0.22.0" && nextLine("0.22.3") === ">=0.23.0" && nextLine("8.13.1") === ">=9.0.0" && nextLine("x") === null, "the next line of 0.21.2 is >=0.22.0, of 8.13.1 is >=9.0.0");

for (const rule of ignores) {
  const name = rule["dependency-name"];
  if (name.includes("*")) {
    const re = new RegExp(`^${name.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\\/]/g, "\\$&")).join(".*")}$`);
    ok([...declared].some((d) => re.test(d)), `${name}: the root package declares a dependency it matches`);
    continue;
  }
  ok(declared.has(name) && installed(name) !== null, `${name}: still a declared, installed dependency (${installed(name)})`);
  if (rule.versions !== undefined) {
    const want = nextLine(installed(name));
    ok(Array.isArray(rule.versions) && rule.versions.length === 1 && rule.versions[0] === want, `${name}: its version hold starts at the line after the installed ${installed(name)} (${JSON.stringify(rule.versions)}, want ${want})`);
  }
}
ok(ignores.some((r) => r.versions !== undefined), "at least one hold is a version range (the rule above is exercised)");

// The Node major the images run, and no hold reasoned on another.
const images = ["Dockerfile", "Dockerfile.worker", "Dockerfile.mcp", "Dockerfile.facilitator", "mcp/Dockerfile"].map((f) => [...read(f).matchAll(/^FROM node:(\d+)/gm)].map((m) => m[1])).flat();
const majors = [...new Set(images)];
ok(majors.length === 1, `every image runs one Node major (${majors.join(", ")})`);
const comments = dependabotText.split("\n").filter((l) => /^\s*#/.test(l)).join("\n");
const named = [...comments.matchAll(/\bnode:(\d+)|\bNode (\d+)\b|node >=\s*(\d+)/gi)].map((m) => m[1] || m[2] || m[3]);
const other = named.filter((n) => n !== majors[0]);
ok(other.length === 0, `no hold is reasoned on a Node major the images do not run (${other.join(", ") || "none"})`);

// Socket accepts: an exact version must still be in a scanned tree.
{
  const src = read("scripts/socket-check.js");
  const block = /const ACCEPTED = new Map\(\[([\s\S]*?)\n\]\);/.exec(src)?.[1];
  ok(typeof block === "string", "scripts/socket-check.js carries its ACCEPTED map");
  const keys = [...(block || "").matchAll(/^\s*\["([^"]+)",/gm)].map((m) => m[1]);
  const lockfiles = [...src.matchAll(/prodTree\("([^"]+)"\)/g)].map((m) => m[1]);
  ok(lockfiles.length >= 2, `the scan reads its lockfiles (${lockfiles.join(", ")})`);
  const held = new Set();
  for (const f of lockfiles) {
    for (const [path, meta] of Object.entries(JSON.parse(read(f)).packages || {})) {
      if (!path.startsWith("node_modules/") || meta.dev) continue;
      held.add(`${path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length)}@${meta.version}`);
    }
  }
  for (const key of keys) {
    const m = /^(.+)@([^@:]+):[A-Za-z]+$/.exec(key);
    if (!m) { ok(/^[^@:][^:]*:[A-Za-z]+$/.test(key) || /^@[^:]+:[A-Za-z]+$/.test(key), `${key}: an accept without a version names a package and an alert type`); continue; }
    ok(held.has(`${m[1]}@${m[2]}`), `${key}: a scanned production tree still holds ${m[1]}@${m[2]}`);
  }
  ok(held.size > 100, `the scanned trees were read (${held.size} packages)`);
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
