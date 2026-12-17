// One replica of the connector sign-in for scripts/test-grant-revocation-redis.js:
// its own process, its own Redis client and its own kept grants (the access
// cache), sharing with the other replicas only what production shares: the
// grants document (a JSON body under one Redis key, written by
// compare-and-swap, as the state database row is) and the shared store
// (src/shared-limits.js on Redis).
//
//   REDIS_URL=... GRANT_DOC_KEY=... GRANT_SECRET=... SHARED_LIMITS_PREFIX=... node scripts/lib/grant-replica.js
//
// Answers on 127.0.0.1, port 0, and prints "listening on :<port>":
//   GET  /resolve        resolveBearer for the request's Authorization header
//   GET  /mint           a token this server's tag accepts (not yet on file)
//   POST /revoke-email   { email, id }: the owner disconnects an app
//   POST /revoke-key     { keyId }: a credits key revoked ends its grants
//   GET  /counts         the shared-store flag reads and document reads so far
import "./own-stats.js";
import "./credits-guards-table.js";
import { createServer } from "node:http";
import { createClient } from "redis";
import { createMcpOAuth } from "../../src/mcp-oauth.js";
import { createRedisLimits } from "../../src/shared-limits.js";
import { SKIP_UPDATE } from "../../src/json-document.js";

const KEY = process.env.GRANT_DOC_KEY;
const client = createClient({ url: process.env.REDIS_URL });
client.on("error", () => {});
await client.connect();
const counts = { flagGet: 0, docRead: 0 };
const docStore = {
  async read() {
    counts.docRead++;
    const raw = await client.get(KEY);
    return { ok: true, exists: raw != null, body: raw ? JSON.parse(raw) : {} };
  },
  async update(fn) {
    for (let i = 0; i < 20; i++) {
      const c = client.duplicate();
      await c.connect();
      try {
        await c.watch(KEY);
        const raw = await c.get(KEY);
        const out = fn(raw ? JSON.parse(raw) : {});
        if (out === SKIP_UPDATE || !out || typeof out !== "object") { await c.unwatch(); return { ok: true }; }
        const r = await c.multi().set(KEY, JSON.stringify(out)).exec();
        if (r) return { ok: true };
      } finally { await c.quit().catch(() => {}); }
    }
    return { ok: false };
  },
};
const redisLimits = createRedisLimits(async () => client);
const limits = { ...redisLimits, flagGet: (...a) => { counts.flagGet++; return redisLimits.flagGet(...a); } };
const oa = createMcpOAuth({
  credits: { balancesForEmail: async () => [], grantSpentToday: async () => 0 },
  store: docStore, clientStore: docStore, requestStore: docStore,
  secret: process.env.GRANT_SECRET, baseUrl: "https://agent402.example.test",
  limits, sendEmail: async () => true, log: () => {},
});
const body = (req) => new Promise((r) => { let s = ""; req.on("data", (d) => { s += d; }); req.on("end", () => { try { r(JSON.parse(s || "{}")); } catch { r({}); } }); });
const server = createServer(async (req, res) => {
  const send = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  try {
    if (req.url === "/resolve") {
      const t0 = performance.now();
      const r = await oa.resolveBearer({ headers: req.headers, ip: "127.0.0.1" }, "/mcp");
      return send({ grant: r?.grant?.id || null, invalid: Boolean(r?.invalid), unavailable: Boolean(r?.unavailable), ms: performance.now() - t0 });
    }
    if (req.url === "/mint") return send({ token: oa._mintAccessForTest() });
    if (req.url === "/revoke-email") { const b = await body(req); return send({ ok: await oa.revokeForEmail(b.email, b.id) }); }
    if (req.url === "/revoke-key") { const b = await body(req); return send({ ended: await oa.revokeForKey(b.keyId) }); }
    if (req.url === "/counts") return send({ ...counts });
    res.writeHead(404).end();
  } catch (e) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: String(e?.message || e) })); }
});
server.listen(0, "127.0.0.1", () => console.log(`listening on :${server.address().port}`));
const stop = async () => { server.close(); await client.quit().catch(() => {}); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
