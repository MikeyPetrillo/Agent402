#!/usr/bin/env node
// Turns Redis append-only persistence on for the lane that tests the Redis
// journals (src/redis-persistence.js reads it before moving a journal there).
// The CI service image starts with it off. This speaks to REDIS_URL with the
// installed client, so the step needs no container id and no redis-cli: a local
// run of the lane (scripts/ci/run-test-job.js) reaches its own Redis the same way.
import { createClient } from "redis";

const url = process.env.REDIS_URL;
if (!url) { console.error("redis-appendonly: REDIS_URL is not set"); process.exit(1); }
const c = createClient({ url, socket: { connectTimeout: 10_000, reconnectStrategy: false } });
c.on("error", () => {});
try {
  await c.connect();
  await c.sendCommand(["CONFIG", "SET", "appendonly", "yes"]);
  const got = await c.sendCommand(["CONFIG", "GET", "appendonly"]);
  // The reply is a [name, value] pair (RESP2) or a map (RESP3), by client version.
  const value = Array.isArray(got) ? got[1] : got && typeof got === "object" ? got.appendonly : undefined;
  const on = String(value) === "yes";
  console.log(`redis-appendonly: appendonly ${on ? "yes" : "NOT on"}`);
  process.exitCode = on ? 0 : 1;
} catch (e) {
  console.error(`redis-appendonly: ${e.message}`);
  process.exitCode = 1;
} finally {
  try { await c.quit(); } catch {}
}
