#!/usr/bin/env node
// The agent402-mcp images (Dockerfile.mcp at the root, used by directory
// health checks such as Glama, and mcp/Dockerfile) must copy every local
// file the server imports, or the image builds and then fails to start.
// Also checks the npm package's "files" list the same way.
import { fileURLToPath } from "node:url";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname, normalize } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// Local imports of mcp/index.js, followed transitively.
// Every import form counts: `import x from`, `export ... from`, a bare
// side-effect `import "./x.js"`, a dynamic `import("./x.js")` and `require`,
// with `./` or `../` paths. A local import outside mcp/ or to a file that does
// not exist fails here, since neither image nor the package could carry it.
const LOCAL_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.\.?\/[^"']+)["']/g;
const localImportsOf = (src) => [...src.matchAll(LOCAL_IMPORT)].map((m) => m[1]);
const need = new Set();
const unresolved = [];
const visit = (rel) => {
  if (need.has(rel)) return;
  if (rel.startsWith("..") || !existsSync(join(ROOT, "mcp", rel))) { unresolved.push(rel); return; }
  need.add(rel);
  const src = readFileSync(join(ROOT, "mcp", rel), "utf8");
  for (const spec of localImportsOf(src)) visit(normalize(join(dirname(rel), spec)));
};
visit("index.js");
ok(need.size >= 1, `index.js and its local imports: ${[...need].join(", ")}`);
ok(unresolved.length === 0, `every local import resolves to a file inside mcp/${unresolved.length ? ` (not: ${unresolved.join(", ")})` : ""}`);
// The scanner itself reads each import form (so a new form cannot slip past).
{
  const forms = `import a from "./a.js";\nimport "./b.js";\nexport { c } from './c.js';\nconst d = await import("./d.js");\nconst e = require("../e.js");\nimport {\n  f,\n} from "./f.js";`;
  const got = localImportsOf(forms).join(",");
  ok(got === "./a.js,./b.js,./c.js,./d.js,../e.js,./f.js", `the import scan reads every import form (${got})`);
}

for (const df of ["Dockerfile.mcp", "mcp/Dockerfile"]) {
  const text = readFileSync(join(ROOT, df), "utf8");
  const copied = new Set();
  for (const line of text.split("\n").filter((l) => /^\s*COPY\s/.test(l))) {
    for (const tok of line.trim().split(/\s+/).slice(1, -1)) if (tok.startsWith("mcp/")) copied.add(tok.slice(4));
  }
  const missing = [...need].filter((f) => !copied.has(f));
  ok(missing.length === 0, `${df} copies every file the server imports${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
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

const files = JSON.parse(readFileSync(join(ROOT, "mcp", "package.json"), "utf8")).files || [];
const notShipped = [...need].filter((f) => !files.some((e) => e === f || (e.endsWith("/") ? f.startsWith(e) : f.startsWith(`${e}/`))));
ok(notShipped.length === 0, `mcp/package.json "files" ships every imported file${notShipped.length ? ` (missing: ${notShipped.join(", ")})` : ""}`);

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
