#!/usr/bin/env node
// GET /.well-known/x402list.txt (src/x402list-token.js): unset gives 404, set
// gives exactly the token (one line, text/plain, no-store), a value with a
// line break or over the length cap gives 404; the route is registered on the
// app itself and, like security.txt, exempt from the sanctioned-regions gate.
// Offline: the handler on a stub response, and the server's source.
//
//   node scripts/test-x402list-token.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { x402ListHandler, x402ListTokenOf, X402LIST_PATH, X402LIST_TOKEN_MAX } from "../src/x402list-token.js";
import { SANCTIONS_EXEMPT_PATHS } from "../src/sanctioned-regions.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
function serve(env) {
  const res = { statusCode: 200, headers: {}, body: null,
    set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    type(t) { this.headers["content-type"] = t; return this; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; } };
  x402ListHandler(env)({}, res);
  return res;
}
const TOKEN = "x402list-verify-3f9c2a7b";
{
  const r = serve({});
  ok(r.statusCode === 404 && r.headers["cache-control"] === "no-store", `unset: 404, no-store (${r.statusCode})`);
  ok(serve({ X402LIST_OWNERSHIP_TOKEN: "   " }).statusCode === 404, "empty after trimming: 404");
}
{
  const r = serve({ X402LIST_OWNERSHIP_TOKEN: `  ${TOKEN}  ` });
  ok(r.statusCode === 200 && r.body === `${TOKEN}\n` && r.headers["content-type"] === "text/plain" && r.headers["cache-control"] === "no-store", `set: exactly the token, one line, text/plain, no-store (${JSON.stringify(r.body)})`);
}
{
  ok(serve({ X402LIST_OWNERSHIP_TOKEN: `${TOKEN}\nsecond line` }).statusCode === 404, "a line break in the value: 404");
  ok(serve({ X402LIST_OWNERSHIP_TOKEN: `${TOKEN}\rx` }).statusCode === 404 && serve({ X402LIST_OWNERSHIP_TOKEN: `${TOKEN}\u2028x` }).statusCode === 404, "a carriage return or a line separator: 404");
  ok(serve({ X402LIST_OWNERSHIP_TOKEN: "a".repeat(X402LIST_TOKEN_MAX + 1) }).statusCode === 404 && x402ListTokenOf({ X402LIST_OWNERSHIP_TOKEN: "a".repeat(X402LIST_TOKEN_MAX) }) === "a".repeat(X402LIST_TOKEN_MAX), `over ${X402LIST_TOKEN_MAX} characters: 404; at the cap: served`);
}
{
  const src = serverSource();
  ok(/app\.get\(X402LIST_PATH, x402ListHandler\(\)\);/.test(src) && X402LIST_PATH === "/.well-known/x402list.txt", "registered on the app itself at /.well-known/x402list.txt");
  ok(SANCTIONS_EXEMPT_PATHS.has(X402LIST_PATH) && SANCTIONS_EXEMPT_PATHS.has("/.well-known/security.txt"), "exempt from the sanctioned-regions gate, as security.txt is");
  const mod = readFileSync(new URL("../src/x402list-token.js", import.meta.url), "utf8");
  ok(!/console\.|log\(/.test(mod), "the module never logs");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
