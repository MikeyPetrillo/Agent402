// /.well-known/glama.json is the connector manifest Glama (the MCP listing
// portal) reads when crawling agent402. It carries the maintainer contact
// used to verify ownership. We expose it from src/server.js (the
// `/.well-known/glama.json` route) with an env
// override (GLAMA_MAINTAINER_EMAIL) so forks can claim their own listing
// without code changes.
//
// This test boots the server twice — once with the env override set to a
// fixture value, once without — and verifies:
//
//   1. With GLAMA_MAINTAINER_EMAIL set, the manifest carries that exact
//      value. A regression in the env-read path (typo'd var name, missing
//      destructure) would surface as the default email instead.
//   2. Without the override, the manifest carries the default. Pins the
//      fallback so a removed fallback doesn't silently break self-hosters who
//      don't set the env.
//   3. The Glama JSON schema URL is the right one — Glama's crawler uses
//      $schema to validate; a wrong URL breaks the listing.
//   4. Content-type is application/json.
//
// Each boot binds port 0 and reads its port back from the child's own
// listening line (bootServer), so a port another process holds is never read.
//
//   node scripts/test-glama-manifest.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
const procs = [];
const fail = (m) => { console.error("FAIL:", m); for (const p of procs) { try { p.kill("SIGKILL"); } catch {} } process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

const boot = async (env, unset = []) => {
  const srv = await bootServer({ stores: false, readyPath: null, unset, env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", ...env } });
  procs.push(srv.child);
  return srv;
};

const waitUp = (srv) => waitUntil(async () => { try { return (await fetch(`${srv.url}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

try {
  // Case 1: env override set to a fixture value.
  const FIXTURE = "fixture-maintainer@example.test";
  const withEnv = await boot({ GLAMA_MAINTAINER_EMAIL: FIXTURE });
  ok(await waitUp(withEnv), `server up on :${withEnv.port} inside the 120 s deadline with GLAMA_MAINTAINER_EMAIL set`);
  const overrideRes = await fetch(`${withEnv.url}/.well-known/glama.json`);
  ok(overrideRes.status === 200, `with env: /.well-known/glama.json → 200 (got ${overrideRes.status})`);
  ok((overrideRes.headers.get("content-type") || "").includes("application/json"), "with env: content-type is application/json");
  const overrideManifest = await overrideRes.json();
  ok(
    overrideManifest.$schema === "https://glama.ai/mcp/schemas/connector.json",
    `with env: $schema is the Glama connector schema (got ${overrideManifest.$schema})`
  );
  ok(
    Array.isArray(overrideManifest.maintainers) && overrideManifest.maintainers.length > 0,
    `with env: maintainers is a non-empty array (got ${JSON.stringify(overrideManifest.maintainers)})`
  );
  ok(
    overrideManifest.maintainers[0]?.email === FIXTURE,
    `with env: maintainers[0].email === '${FIXTURE}' (got ${overrideManifest.maintainers[0]?.email})`
  );

  // Case 2: no env override — default fallback must hold.
  // Wipe the env var explicitly in case the parent process inherits it.
  const without = await boot({}, ["GLAMA_MAINTAINER_EMAIL"]);
  ok(await waitUp(without), `server up on :${without.port} inside the 120 s deadline without GLAMA_MAINTAINER_EMAIL`);
  const defaultManifest = await (await fetch(`${without.url}/.well-known/glama.json`)).json();
  ok(
    defaultManifest.maintainers[0]?.email === "help@agent402.tools",
    `without env: maintainers[0].email falls back to 'help@agent402.tools' (got ${defaultManifest.maintainers[0]?.email})`
  );

  console.log(`\n${pass} passed`);
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  process.exit(0);
} catch (e) {
  fail(e.message);
}
