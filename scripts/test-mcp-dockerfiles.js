#!/usr/bin/env node
// The agent402-mcp images (Dockerfile.mcp at the root, used by directory
// health checks such as Glama, and mcp/Dockerfile) must copy every local
// file the server reads at run time, or the image builds and then fails to
// start. Every other Dockerfile in the repository that copies a published
// package's server (mcp/ or openclaw/: its whole folder or one of its entry
// files) is held to the same rule, so a new image is checked without being
// named here. Also checks each package's npm "files" list the same way.
// The graph and the COPY reading are scripts/lib/package-image-files.js,
// which scripts/test-staged-writes.js reads too.
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { localReferencesOf, packageGraph, dockerfileCopies, imageGaps, notShipped, packageEntries } from "./lib/package-image-files.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// The scanner reads every reference form (so a new form cannot slip past):
// each import form, a file named from the module's own URL, and a path joined
// onto the module's own folder.
{
  const forms = `import a from "./a.js";\nimport "./b.js";\nexport { c } from './c.js';\nconst d = await import("./d.js");\nconst e = require("../e.js");\nimport {\n  f,\n} from "./f.js";\nconst v = readFileSync(new URL("./package.json", import.meta.url));\nnew Worker(new URL("worker.js", import.meta.url));\nconst HERE = dirname(fileURLToPath(import.meta.url));\nspawn(join(HERE, "child.js"));\nconst u = new URL("https://x.test/a.js");`;
  const got = localReferencesOf(forms).join(",");
  ok(got === "./a.js,./b.js,./c.js,./d.js,../e.js,./f.js,./package.json,./worker.js,./child.js", `the reference scan reads every form and no absolute URL (${got})`);
  const entries = packageEntries({ main: "index.js", bin: { x: "cli.js" }, exports: { ".": { types: "./index.d.ts", default: "./index.js" }, "./proxy": "./proxy.js" } });
  ok(entries.join(",") === "index.js,cli.js,proxy.js", `the entries are main, bin and exports, without type files (${entries.join(",")})`);
}
// The COPY reading: each source after the flags and before the destination,
// the exec form, a whole-folder copy, and a copy from another stage left out.
{
  const df = "FROM x\nCOPY mcp/package.json mcp/package-lock.json ./\nCOPY --chown=node mcp/index.js \\\n  mcp/a.js ./\nCOPY [\"mcp/b.js\", \"./\"]\nCOPY --from=deps mcp/c.js ./\n";
  const { copied, whole } = dockerfileCopies(df, "mcp");
  ok([...copied].sort().join(",") === "a.js,b.js,index.js,package-lock.json,package.json" && !whole, `the COPY reading takes flags, continued lines and the exec form, and skips another stage (${[...copied].sort().join(",")})`);
  ok(dockerfileCopies("COPY mcp/ ./\n", "mcp").whole && dockerfileCopies("COPY ./openclaw ./\n", "openclaw").whole, "control: a whole-folder copy carries every file");
}

for (const pkgDir of ["mcp", "openclaw"]) {
  const { need, unresolved, entries, pkg } = packageGraph(ROOT, pkgDir);
  ok(need.size > entries.length, `${pkgDir}: its entries (${entries.join(", ")}) and every file they read: ${[...need].join(", ")}`);
  ok(unresolved.length === 0, `${pkgDir}: every local reference resolves to a file inside ${pkgDir}/${unresolved.length ? ` (not: ${unresolved.join(", ")})` : ""}`);
  const images = imageGaps(ROOT, pkgDir, need, entries);
  if (pkgDir === "mcp") ok(images.map((i) => i.dockerfile).sort().join(",") === "Dockerfile.mcp,mcp/Dockerfile", `the agent402-mcp images are found by what they copy (${images.map((i) => i.dockerfile).join(", ")}); the server image, which copies only the manifest, is not one`);
  for (const { dockerfile, missing } of images) ok(missing.length === 0, `${dockerfile} copies every file the ${pkgDir} server reads${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
  const gaps = notShipped(pkg, need);
  ok(gaps.length === 0, `${pkgDir}/package.json "files" ships every file the server reads${gaps.length ? ` (missing: ${gaps.join(", ")})` : ""}`);
}
// Control: an image whose COPY list misses an imported file is reported, by name.
{
  const { need, entries } = packageGraph(ROOT, "mcp");
  const text = readFileSync(join(ROOT, "Dockerfile.mcp"), "utf8").replace(/ mcp\/staged-write\.js/, "");
  const { copied } = dockerfileCopies(text, "mcp");
  const gaps = imageGaps(ROOT, "mcp", need, entries, ["short", "manifest-only"], (df) => (df === "short" ? text : "COPY mcp/package.json ./mcp/package.json\n"));
  ok(gaps.length === 1 && gaps[0].dockerfile === "short" && gaps[0].missing.join(",") === "staged-write.js" && entries.some((e) => copied.has(e)), `control: Dockerfile.mcp without staged-write.js is reported one file short, by name, and a manifest-only copy is not an image (${JSON.stringify(gaps)})`);
}

// Both images carry the same hardening: a base pinned by digest (the same
// one), an install that runs no dependency lifecycle script, and a server that
// runs as the unprivileged `node` user, set before the entrypoint.
const fromOf = (text) => (text.match(/^FROM\s+(\S+)/m) || [])[1] || "";
const bases = [];
for (const df of ["Dockerfile.mcp", "mcp/Dockerfile"]) {
  const text = readFileSync(join(ROOT, df), "utf8");
  const base = fromOf(text);
  bases.push(base);
  ok(/@sha256:[0-9a-f]{64}$/.test(base), `${df} pins its base image by digest (${base || "no FROM"})`);
  const installs = text.split("\n").filter((l) => /^\s*RUN\s.*\bnpm\s+(ci|install)\b/.test(l));
  ok(installs.length > 0 && installs.every((l) => /--ignore-scripts\b/.test(l)), `${df} installs dependencies with --ignore-scripts`);
  const user = text.search(/^USER\s+node\s*$/m), entry = text.search(/^ENTRYPOINT\s/m);
  ok(user >= 0 && entry > user, `${df} runs the server as USER node`);
}
ok(bases[0] && bases[0] === bases[1], `both images use the same pinned base (${bases.join(" vs ")})`);


// Every image says what license it is under (the package's own) and carries
// the license text; each file it copies for that exists in the build context
// and is not excluded from it.
{
  const ignored = readFileSync(join(ROOT, ".dockerignore"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const IMAGES = [
    ["Dockerfile", "package.json", ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.txt"]],
    ["Dockerfile.worker", "package.json", ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.txt"]],
    ["Dockerfile.mcp", "mcp/package.json", ["mcp/LICENSE"]],
    ["mcp/Dockerfile", "mcp/package.json", ["mcp/LICENSE"]],
    ["Dockerfile.facilitator", "facilitator/package.json", ["facilitator/LICENSE"]],
    ["tollbooth/deploy/docker/Dockerfile", "tollbooth/package.json", []], // installs the published package, which ships its LICENSE
  ];
  for (const [df, pkg, texts] of IMAGES) {
    const body = readFileSync(join(ROOT, df), "utf8");
    const license = JSON.parse(readFileSync(join(ROOT, pkg), "utf8")).license;
    ok(body.includes(`org.opencontainers.image.licenses="${license}"`) && /org\.opencontainers\.image\.vendor="Havok Holdings LLC"/.test(body), `${df} is labeled with ${pkg}'s license (${license}) and the vendor`);
    const copied = texts.filter((t) => new RegExp(`^COPY [^\\n]*(?<![\\w./-])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`, "m").test(body));
    const usable = texts.filter((t) => existsSync(join(ROOT, t)) && !ignored.some((i) => t === i || t.startsWith(`${i}/`)));
    ok(copied.length === texts.length && usable.length === texts.length, `${df} copies its license text from the build context (${texts.join(", ") || "none: the installed package ships it"})`);
  }
  ok(JSON.parse(readFileSync(join(ROOT, "tollbooth/package.json"), "utf8")).files.includes("LICENSE") || existsSync(join(ROOT, "tollbooth/LICENSE")), "the tollbooth package has a LICENSE for its image to install");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
