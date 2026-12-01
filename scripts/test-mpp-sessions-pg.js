#!/usr/bin/env node
// MPP session payments with their state on a REAL Postgres (the state database's records table, one transaction and one advisory lock per update):
// scripts/test-mpp-sessions.js, every scenario, run again on that store,
// with the restart scenario reading the channel back through a new store
// instance. Requires STATE_DATABASE_URL (under CI a missing one fails).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { requireTestPg } from "./lib/test-pg.js";

const { url, schema } = requireTestPg({ label: "test-mpp-sessions-pg" });
const env = { ...process.env, STATE_DATABASE_URL: url, STATE_DB_SCHEMA: schema, OFFLINE_STORES_KEEP: "STATE_DATABASE_URL", MPP_SESSION_SUITE_STORE: "pg" };
delete env.REDIS_URL;
delete env.MPP_SESSION_STORE;
const r = spawnSync(process.execPath, [fileURLToPath(new URL("./test-mpp-sessions.js", import.meta.url))], { env, stdio: "inherit" });
process.exit(r.status === 0 ? 0 : 1);
