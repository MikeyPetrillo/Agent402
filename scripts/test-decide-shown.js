#!/usr/bin/env node
// The served checks, read on a server that shows the decide tools.
//
// Production runs the decide service and lists decide, decide.execute and
// decide.feedback; the other CI servers run without it, so a check that was
// wrong only about those tools passed every lane and failed in the deploy job,
// after the release was live. This suite boots the server the way production
// has it (the service's address and token set, the service itself a local stub
// that answers 503, so nothing leaves this machine), proves the tools are
// listed, then runs each check below against it.
//
//   node scripts/test-decide-shown.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The checks that read tools, pages or the connector from a running server. */
export const SERVED_CHECKS = [
  "test-mcp-http.js",
  "test-mcp-self-consistency.js",
  "test-bazaar-descriptions.js",
  "test-public-surface-leak.js",
  "test-title-clamp-coverage.js",
  "test-single-main-landmark.js",
  "test-heading-order.js",
  "test-wrong-method-405.js",
];

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const stub = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":"stub"}'); }); });
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const DECIDE = { DECIDE_SERVICE_URL: `http://127.0.0.1:${stub.address().port}`, DECIDE_INTERNAL_TOKEN: "decide-shown-ci-token-0123456789" };
const OPEN = { AGENT402_SHOW_ROUTER: "1", AGENT402_MCP_MAX_PER_MIN: "1000000", AGENT402_MCP_MAX_PER_HOUR: "1000000" };

const run = (script, url) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join("scripts", script)], { cwd: ROOT, env: { ...process.env, ...DECIDE, ...OPEN, TARGET_URL: url }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const keep = (d) => { out = (out + d).slice(-20_000); };
  child.stdout.on("data", keep); child.stderr.on("data", keep);
  const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
  child.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
});

let srv;
try {
  srv = await bootServer({ stores: "decide-shown", env: { ...DECIDE, ...OPEN, FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0" } });
  const r = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  const text = await r.text();
  // Without this the checks below would pass on a server that shows nothing.
  for (const name of ["decide", "decide.execute", "decide.feedback"]) ok(new RegExp(`"name":"${name.replace(".", "\\.")}(?:\\.plan)?"`).test(text), `the connector lists ${name}`);
  ok((await fetch(`${srv.url}/decide`)).status === 200, "/decide is served");
  for (const script of SERVED_CHECKS) {
    const { code, out } = await run(script, srv.url);
    ok(code === 0, `${script} passes with the decide tools shown${code === 0 ? "" : ` (exit ${code})\n${out.split("\n").filter((l) => !/^ok\b/.test(l)).slice(-25).join("\n")}`}`);
  }
} catch (e) {
  ok(false, `unexpected: ${e?.stack || e}`);
} finally {
  await srv?.stop();
  stub.closeAllConnections?.();
  await new Promise((r) => stub.close(() => r()));
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
