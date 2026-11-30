// Preload for scripts/split-equivalence.js: records, from inside a booted
// server, what a behavior-preserving move of code out of src/server.js must
// leave unchanged.
//
//   node --import <this file> src/server.js     (with an IPC channel)
//
// 1. Every Express registration in order (app.use / get / post / put / delete /
//    patch / all / options / head): the method, the path argument and, for each
//    function argument, its name and a digest of its source text. A handler
//    moved verbatim into another module keeps its source text, so its digest.
// 2. The order in which the tree's own modules (under <root>/src) EVALUATE: a
//    load hook puts one statement on the first line of each such module, ahead
//    of its own text and on the same line, so no line number moves.
//
// The parent asks with the message "dump" and gets { routes, evalOrder }.
// Nothing here changes what the server answers.
import { createHash } from "node:crypto";
import { createRequire, registerHooks } from "node:module";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const SRC_URL = pathToFileURL(join(ROOT, "src") + sep).href;
const evalOrder = [];
globalThis.__splitEqEvalOrder = evalOrder;

registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (!url.startsWith(SRC_URL) || r.format !== "module" || r.source == null) return r;
    let text = typeof r.source === "string" ? r.source : Buffer.from(r.source).toString("utf8");
    const mark = `globalThis.__splitEqEvalOrder?.push(${JSON.stringify(url.slice(SRC_URL.length - "src/".length))});`;
    if (text.startsWith("#!")) {
      const nl = text.indexOf("\n");
      text = nl < 0 ? text : text.slice(0, nl + 1) + mark + text.slice(nl + 1);
    } else text = mark + text;
    return { ...r, source: text };
  },
});

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 20);
const describePath = (p) => {
  if (typeof p === "string") return p;
  if (p instanceof RegExp) return `re:${p.source}/${p.flags}`;
  if (Array.isArray(p)) return `[${p.map(describePath).join(",")}]`;
  return null;
};
// A dynamic import of a sibling module is the one text a move must change: a
// handler moved one directory down reaches src/x.js as "../x.js", not "./x.js".
// The digest reads both spellings as one, so that rewrite keeps the digest and
// any other change to the text does not.
const MOVED_IMPORT = /\bimport\("\.\.\/(?=[\w-]+\.js"\))/g;
const describeFn = (f) => ({ name: f.name || "", len: f.length, src: sha(Function.prototype.toString.call(f).replace(MOVED_IMPORT, 'import("./')) });

const routes = [];
const appIds = new WeakMap();
let nextApp = 0;
const express = createRequire(join(ROOT, "package.json"))("express");
const METHODS = ["use", "get", "post", "put", "delete", "patch", "all", "options", "head"];
for (const m of METHODS) {
  const orig = express.application[m];
  if (typeof orig !== "function") continue;
  express.application[m] = function (...args) {
    // app.get(name) with one string is the settings getter, not a route.
    if (m === "get" && args.length === 1 && typeof args[0] === "string") return orig.apply(this, args);
    if (!appIds.has(this)) appIds.set(this, nextApp++);
    const flat = args.flat(Infinity);
    const path = describePath(args[0]);
    const fns = flat.filter((a) => typeof a === "function").map(describeFn);
    routes.push({ app: appIds.get(this), method: m, path: path ?? "(none)", fns });
    return orig.apply(this, args);
  };
}

process.on("message", (msg) => {
  if (msg === "dump" && typeof process.send === "function") process.send({ routes, evalOrder });
});
