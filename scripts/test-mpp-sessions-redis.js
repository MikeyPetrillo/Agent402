#!/usr/bin/env node
// MPP session payments with their state on a REAL Redis (one string per key, compare-and-set in one script):
// scripts/test-mpp-sessions.js, every scenario, run again on that store,
// with the restart scenario reading the channel back through a new store
// instance. Requires REDIS_URL (under CI a missing one fails).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const url = String(process.env.REDIS_URL || "").trim();
if (!url) {
  if (process.env.CI) { console.error("FAIL - REDIS_URL is required under CI (a skipped integration test is not coverage)"); process.exit(1); }
  console.log("SKIP - test-mpp-sessions-redis: no REDIS_URL");
  process.exit(0);
}
const env = { ...process.env, REDIS_URL: url, OFFLINE_STORES_KEEP: "REDIS_URL", MPP_SESSION_SUITE_STORE: "redis" };
delete env.STATE_DATABASE_URL;
delete env.MPP_SESSION_STORE;
const r = spawnSync(process.execPath, [fileURLToPath(new URL("./test-mpp-sessions.js", import.meta.url))], { env, stdio: "inherit" });
process.exit(r.status === 0 ? 0 : 1);
