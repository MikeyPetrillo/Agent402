// Test preload for scripts/test-error-pages.js (loaded with `node --import`).
// It makes two of the server's own GET routes fail on request, so the generic
// error handler's answers can be read on a real boot. No file under src/ knows
// about it and production never loads it.
//
// A request carrying the header named by PAGE_THROW_HEADER whose value is this
// run's own token (PAGE_THROW_TOKEN, never a default) fails in the route named
// by PAGE_THROW_PATHS before the route's handler runs:
//   value "<token>"        the handler throws (a synchronous fault)
//   value "<token>:async"  the handler rejects (an awaited call that failed)
//   value "<token>:cached" the handler sets a public cache, then fails
// The error it throws reads like a real fault: this tree's absolute path, a
// file under node_modules, a data store's address and a stack.
import express from "express";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKEN = String(process.env.PAGE_THROW_TOKEN || "");
const PATHS = new Set(String(process.env.PAGE_THROW_PATHS || "").split(",").map((s) => s.trim()).filter(Boolean));
export const PAGE_THROW_HEADER = "x-page-throw";

function fault() {
  const e = new Error(`ENOENT: no such file or directory, open '${join(ROOT, "data", "state.json")}' while reading ${["postgres", "//app:page-throw-pw@db.internal"].join(":")}:5432 (STATE_DATABASE_URL)`);
  e.stack = `Error: ${e.message}\n    at handler (${join(ROOT, "src", "server.js")}:1234:5)\n    at ${join(ROOT, "node_modules", "express", "lib", "router.js")}:44:11`;
  return e;
}

if (TOKEN.length >= 16 && PATHS.size) {
  const realGet = express.application.get;
  express.application.get = function get(path, ...handlers) {
    // app.get("setting") reads a setting: one argument, left alone.
    if (handlers.length === 0 || typeof path !== "string" || !PATHS.has(path)) return realGet.call(this, path, ...handlers);
    const gate = (req, res, next) => {
      const v = String(req.headers[PAGE_THROW_HEADER] || "");
      if (v === TOKEN) throw fault();
      if (v === `${TOKEN}:async`) return Promise.reject(fault());
      if (v === `${TOKEN}:cached`) { res.set("Cache-Control", "public, max-age=3600"); throw fault(); }
      return next();
    };
    return realGet.call(this, path, gate, ...handlers);
  };
}
