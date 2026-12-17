// /health is the shape Railway, heartbeat.yml, and operator probes pin to.
// Each documented flag is a published contract — a UI tile, a canary preflight,
// a memory-page lookup. The memory entry `project_yahoo_relay_envvar_flap.md`
// captured exactly this failure mode: an env var silently went missing and
// A health flag that vanishes silently is the failure this pins; downstream consumers
// (paid-canary preflight) had to learn to defend against.
//
// This test boots a FREE_MODE server and locks the published flag contract:
// every documented key is present, each value is the documented shape (boolean
// for flags, boolean for checks), and `ok` is true in FREE_MODE. A future
// rename, a missing `typeof` coercion, or an environment refactor that drops a
// flag entirely will fail loudly here instead of silently.
//
//   node scripts/test-health-flags.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
import { bootServer } from "./lib/boot-server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The detailed flags are operator-gated now (A402-11); boot with a known token
// so this test can still verify the full flag contract, and separately assert
// the public response hides it.
const TOKEN = "healthtest-operator-token";

let pass = 0;
const fail = (m) => { console.error("FAIL:", m); proc.kill("SIGKILL"); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// On port 0, the port read back from the child's own listening line
// (bootServer): a fixed port is answered by whatever else already holds it.
const srv = await bootServer({ stores: false, readyPath: null, env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", AGENT402_OPERATOR_TOKEN: TOKEN } });
const proc = srv.child;
const BASE = srv.url;

try {
  await waitUntil(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, { deadlineMs: 120_000, stepMs: 500 });

  // Public (unauthenticated) /health is a generic liveness result only — the
  // internal wiring (flags/checks/meta) is not disclosed (security audit A402-11).
  const pub = await fetch(`${BASE}/health`);
  ok(pub.status === 200, `public /health → 200 (got ${pub.status})`);
  const pubBody = await pub.json();
  ok(pubBody.ok === true, "public body.ok is true");
  ok(!("flags" in pubBody) && !("checks" in pubBody), "public /health hides flags+checks (meta stays public)");

  // The full diagnostics require the operator token.
  const res = await fetch(`${BASE}/health`, { headers: { "X-Operator-Token": TOKEN } });
  ok(res.ok, `authed /health returns 200 in FREE_MODE (got ${res.status})`);
  const body = await res.json();

  // Top-level shape (authed).
  ok(body.ok === true, `body.ok is true in FREE_MODE (got ${JSON.stringify(body.ok)})`);
  ok(typeof body.checks === "object" && body.checks !== null, "body.checks is an object");
  ok(typeof body.flags === "object" && body.flags !== null, "body.flags is an object");

  // Required checks — `wallet` is the deal-breaker for paid mode but must still
  // exist in FREE_MODE (set to true). `db` reflects the stats-DB readability.
  for (const key of ["db", "wallet"]) {
    ok(key in body.checks, `body.checks.${key} is present`);
    ok(typeof body.checks[key] === "boolean", `body.checks.${key} is boolean (got ${typeof body.checks[key]})`);
  }

  // Required flags, every key in the `flags` object of
  // server.js's /health handler. A future env
  // refactor that quietly drops one (the yahoo-relay flap pattern) will fail
  // this exact list. Add new flags here when they're added to the server.
  const REQUIRED_FLAGS = [
    "leadsDb",
    "operatorToken",
    "posthog",
    "statsPersistent",
    "memoryPersistent",
    "llmGateway",
  ];
  for (const key of REQUIRED_FLAGS) {
    ok(key in body.flags, `body.flags.${key} is present`);
    ok(typeof body.flags[key] === "boolean", `body.flags.${key} is boolean (got ${typeof body.flags[key]})`);
  }

  // 503 contract: when ok=false the response code must reflect it. We can't
  // force a failure here without breaking FREE_MODE, but assert the inverse
  // (ok=true → 200) covers half the contract. A future refactor that splits
  // status from body would break the heartbeat probe.
  ok(res.status === 200, "ok=true correlates with HTTP 200 (heartbeat probe contract)");

  console.log(`\n${pass} passed`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.message);
}
