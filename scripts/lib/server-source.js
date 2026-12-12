// The source text of src/server.js (and src/x402-index.js) as one file, for the
// scripts that read it to find a route, a call order or a guard.
//
// Code moved out of src/server.js into a src/server/<name>.js module keeps its
// place in this text: server.js holds the line
//     // @inline src/server/<name>.js
// where the code was, and the module wraps the moved code, unchanged and at its
// original indentation, between the lines
//     // @inline-begin
//     // @inline-end
// serverSource() replaces each marker line with the module's lines between
// those two marks, so a script that slices server.js between two names, or
// compares two positions, reads the same text it read before the move. The
// lines that call the module (its import and its register/create call) are the
// only lines the inlined text adds.
//
// A script that reads server.js to EDIT it (a copy it then boots) reads the
// file itself; scripts/test-server-source-readers.js lists those and fails any
// other direct read.
import { pushAll } from "./spread-safe.js";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MARKER = /^[ \t]*\/\/ @inline (src\/[\w/.-]+\.js)[ \t]*$/;
const BEGIN = /^[ \t]*\/\/ @inline-begin[ \t]*$/;
const END = /^[ \t]*\/\/ @inline-end[ \t]*$/;

/** The lines of a module between its `// @inline-begin` and `// @inline-end`. */
export function inlineBody(root, rel) {
  const lines = readFileSync(join(root, rel), "utf8").split("\n");
  const b = lines.findIndex((l) => BEGIN.test(l));
  const e = lines.findIndex((l, i) => i > b && END.test(l));
  if (b < 0 || e < 0) throw new Error(`${rel}: an @inline module needs one // @inline-begin and one // @inline-end line`);
  if (lines.slice(e + 1).some((l) => BEGIN.test(l))) throw new Error(`${rel}: more than one // @inline-begin`);
  return lines.slice(b + 1, e);
}

/** A file's text with every `// @inline <module>` line replaced by that
 *  module's marked body (one level: a module body holds no marker). */
export function inlinedSource(rel, root = REPO_ROOT) {
  const out = [];
  for (const line of readFileSync(join(root, rel), "utf8").split("\n")) {
    const m = MARKER.exec(line);
    if (m) pushAll(out, inlineBody(root, m[1]));
    else out.push(line);
  }
  return out.join("\n");
}

/** src/server.js with its moved modules inlined back at their marker lines. */
export const serverSource = (root = REPO_ROOT) => inlinedSource("src/server.js", root);
/** src/x402-index.js with its moved modules inlined back at their marker lines. */
export const indexSource = (root = REPO_ROOT) => inlinedSource("src/x402-index.js", root);
/** The modules src/server.js inlines, in marker order (repo-relative paths). */
export function inlinedModules(rel = "src/server.js", root = REPO_ROOT) {
  return readFileSync(join(root, rel), "utf8").split("\n").map((l) => MARKER.exec(l)?.[1]).filter(Boolean);
}
