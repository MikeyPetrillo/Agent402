// A response-cache hit says when its data was read (src/cache.js, src/read-time.js),
// over a REAL Redis.
//
// With Redis on, a cacheable live route (weather-current, fx-rate, ...) answers a
// repeat from the response cache. The hit must carry the ORIGINAL read time in
// `fetchedAt` (never the time it was served), `cached: true` and an `Age`
// header counted from that read; the first answer (a miss) carries its read
// time and no Age. Control: a deterministic route is never kept and answers no
// read time.
//
//   node scripts/test-live-read-time-redis.js          (starts its own redis-server)
//   REDIS_URL=redis://127.0.0.1:6379 node scripts/test-live-read-time-redis.js
//                                    (used only where no redis-server binary is installed)
// Deliberately does not skip: with neither the binary nor REDIS_URL it fails.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { spawn, execFileSync } from "node:child_process";
import { connect } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

let redisChild = null, redisDir = null, srv = null;
async function cleanup() {
  if (srv) { try { await srv.stop(); } catch { /* gone */ } }
  if (redisChild) { try { redisChild.kill("SIGKILL"); } catch { /* gone */ } }
  if (redisDir) { try { rmSync(redisDir, { recursive: true, force: true }); } catch { /* gone */ } }
}

const candidates = ["/opt/homebrew/bin/redis-server", "/usr/local/bin/redis-server", "/usr/bin/redis-server"];
let bin = candidates.find((p) => existsSync(p));
if (!bin) { try { bin = execFileSync("which", ["redis-server"], { encoding: "utf8" }).trim(); } catch { bin = ""; } }
let REDIS_URL = bin ? "" : process.env.REDIS_URL || "";
function redisPing() {
  return new Promise((resolve) => {
    const s = REDIS_URL.startsWith("unix://") ? connect(REDIS_URL.slice("unix://".length)) : connect(Number(new URL(REDIS_URL).port || 6379), new URL(REDIS_URL).hostname);
    let buf = "";
    s.setTimeout(500, () => { s.destroy(); resolve(false); });
    s.on("error", () => resolve(false));
    s.on("connect", () => s.write("PING\r\n"));
    s.on("data", (d) => { buf += d; if (buf.includes("PONG")) { s.end(); resolve(true); } });
  });
}
if (!REDIS_URL) {
  if (!bin) { console.error("FAIL: no REDIS_URL and no redis-server binary. This test needs a real redis; it deliberately does not skip."); process.exit(1); }
  redisDir = mkdtempSync(join(tmpdir(), "read-time-redis-"));
  const sock = join(redisDir, "redis.sock");
  redisChild = spawn(bin, ["--port", "0", "--unixsocket", sock, "--unixsocketperm", "700", "--save", "", "--appendonly", "no", "--dir", redisDir], { stdio: "ignore" });
  REDIS_URL = `unix://${sock}`;
}
if (!(await waitUntil(() => redisPing(), { deadlineMs: 60_000, stepMs: 100 }))) { console.error("FAIL: redis did not answer"); await cleanup(); process.exit(1); }

try {
  srv = await bootServer({
    stores: "live-read-time-redis",
    args: ["--import", "./scripts/lib/guard-dns-offline.js", "--import", "./scripts/lib/read-time-stub-preload.js"],
    env: {
      FREE_MODE: "true", REDIS_URL, SHARED_LIMITS_PREFIX: `rt-${randomUUID().slice(0, 8)}:`,
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", TREASURY_YIELD_REFRESH: "off",
      // The Open-Meteo read cache off, so a repeat is answered by the response cache alone.
      OPEN_METEO_READ_CACHE: "off",
      AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
    },
  });
  const get = async (path) => {
    const r = await fetch(`${srv.url}${path}`);
    return { status: r.status, age: r.headers.get("age"), xcache: r.headers.get("x-cache"), body: await r.json().catch(() => null) };
  };
  // A place no earlier run keyed (the Redis may be shared with other suites).
  const lat = (10 + Math.random() * 40).toFixed(4);
  const path = `/api/weather-current?lat=${lat}&lon=139.69`;
  const first = await get(path);
  ok(first.status === 200 && first.xcache === "miss", `the first call is a miss (${first.status} ${first.xcache})`);
  ok(typeof first.body?.fetchedAt === "string" && !("cached" in (first.body || {})) && first.age === null, `the miss answers its read time and no Age (${first.body?.fetchedAt})`);
  // The write is made when the first response finishes: wait for the hit.
  let hit = null;
  await waitUntil(async () => {
    if (Date.now() <= Date.parse(first.body?.fetchedAt) + 1) return false;
    const r = await get(path);
    if (r.xcache === "hit") { hit = r; return true; }
    return false;
  }, { deadlineMs: 20_000, stepMs: 50 });
  ok(hit !== null, "a repeat of the same call is a response-cache hit");
  ok(hit?.body?.fetchedAt === first.body?.fetchedAt, `the hit carries the ORIGINAL read time (${hit?.body?.fetchedAt} vs ${first.body?.fetchedAt})`);
  ok(hit?.body?.cached === true, "the hit says cached: true");
  const maxAge = Math.floor((Date.now() - Date.parse(first.body?.fetchedAt)) / 1000);
  ok(hit?.age !== null && /^\d+$/.test(hit?.age ?? "") && Number(hit.age) <= maxAge, `the hit carries an Age header counted from the read (${hit?.age}, at most ${maxAge})`);
  ok(hit?.body?.current?.temperature === first.body?.current?.temperature, "the hit's data is the kept answer");

  const u1 = await get("/api/uuid");
  ok(u1.status === 200 && u1.age === null && !("fetchedAt" in (u1.body || {})), "control: a deterministic route answers no read time and no Age");
} catch (e) {
  ok(false, `threw: ${e.stack || e.message}`);
} finally {
  await cleanup();
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
