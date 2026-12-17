#!/usr/bin/env node
// A connector grant revoked on one replica is refused on another at once
// (src/mcp-oauth.js: every revocation marks the grant in the shared store,
// and a grant a replica keeps is served only after that mark is read).
//
//   REDIS_URL=redis://127.0.0.1:<port> node scripts/test-grant-revocation-redis.js
//
// Two replica processes (scripts/lib/grant-replica.js) share one REAL Redis:
// the grants document under one key and the shared store. Each keeps the
// grants it has read for up to 15 seconds, as production does.
//   - both replicas serve two grants (B now keeps both);
//   - the owner disconnects grant 1 on A: B refuses its token on the very next
//     call, inside the window B would have kept it;
//   - CONTROL: B still serves grant 2 from what it keeps, with one shared-store
//     read and no document read;
//   - a credits key revoked on A ends grant 2: B refuses it at once;
//   - CONTROL: a token never on file is refused, and a third replica started
//     after the revocations refuses both and serves a live grant.
//
// Under CI a missing REDIS_URL fails the test: a skipped integration test is
// not coverage. Locally it prints how to point one at the test and exits 0.
import "./lib/own-stats.js"; // a stats store of its own; REDIS_URL stays as the lane sets it
import { randomBytes, createHash } from "node:crypto";
import { createClient } from "redis";
import { bootServer } from "./lib/boot-server.js";

if (!process.env.REDIS_URL) {
  if (process.env.CI) { console.error("FAIL - REDIS_URL is not set under CI: this suite needs a real Redis"); process.exit(1); }
  console.log("skipped: set REDIS_URL=redis://127.0.0.1:<port> to run this suite against a local redis-server");
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const digest = (s) => createHash("sha256").update(String(s)).digest("hex");
const run = `grantrev-${process.pid}-${randomBytes(4).toString("hex")}`;
const env = {
  REDIS_URL: process.env.REDIS_URL,
  GRANT_DOC_KEY: `${run}:doc`,
  GRANT_SECRET: randomBytes(32).toString("hex"),
  // This run's keys only: another suite on the same Redis never reads them.
  SHARED_LIMITS_PREFIX: run,
};
const boot = (label) => bootServer({ entry: "scripts/lib/grant-replica.js", readyPath: null, stores: label, env, timeoutMs: 60_000 });
const get = async (srv, path, token) => (await fetch(`${srv.url}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })).json();
const post = async (srv, path, b) => (await fetch(`${srv.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json();

const redis = createClient({ url: process.env.REDIS_URL });
redis.on("error", () => {});
await redis.connect();
const [A, B] = await Promise.all([boot("grantrev-a"), boot("grantrev-b")]);
let C = null;
try {
  const [t1, t2, t3] = [(await get(A, "/mint")).token, (await get(A, "/mint")).token, (await get(A, "/mint")).token];
  const exp = Date.now() + 3_600_000;
  // Grant ids as the server makes them (32 hex characters).
  const [g1, g2, g3] = [1, 2, 3].map(() => randomBytes(16).toString("hex"));
  const now = new Date().toISOString();
  await redis.set(env.GRANT_DOC_KEY, JSON.stringify({
    codes: {}, clients: {}, reqs: {},
    grants: {
      [g1]: { keyId: "111111111111", email: "one@example.com", clientName: "App one", capUsd: 5, scope: "credits", createdAt: now },
      [g2]: { keyId: "222222222222", email: "two@example.com", clientName: "App two", capUsd: 5, scope: "credits", createdAt: now },
      [g3]: { keyId: "333333333333", email: "three@example.com", clientName: "App three", capUsd: 5, scope: "credits", createdAt: now },
    },
    tokens: { [digest(t1)]: { g: g1, k: "a", exp }, [digest(t2)]: { g: g2, k: "a", exp }, [digest(t3)]: { g: g3, k: "a", exp } },
  }));
  const b1 = await get(B, "/resolve", t1), b2 = await get(B, "/resolve", t2), a1 = await get(A, "/resolve", t1);
  ok(b1.grant === g1 && b2.grant === g2 && a1.grant === g1, `CONTROL: both replicas serve both grants (B: ${b1.grant}, ${b2.grant}; A: ${a1.grant})`);
  const kept = await get(B, "/counts");
  const again = await get(B, "/resolve", t2);
  const after = await get(B, "/counts");
  ok(again.grant === g2 && after.docRead === kept.docRead && after.flagGet === kept.flagGet + 1, `CONTROL: a kept grant is served with one shared-store read and no document read (flag reads +${after.flagGet - kept.flagGet}, document reads +${after.docRead - kept.docRead}, ${again.ms.toFixed(1)} ms)`);

  const t0 = Date.now();
  const out = await post(A, "/revoke-email", { email: "one@example.com", id: g1 });
  const r1 = await get(B, "/resolve", t1);
  const took = Date.now() - t0;
  ok(out.ok === true && r1.invalid === true && !r1.grant && took < 15_000, `the owner disconnects app one on A; B refuses its token on the next call (${took} ms after, inside B's 15 s keep)`);
  ok((await get(B, "/resolve", t1)).invalid === true && (await get(A, "/resolve", t1)).invalid === true, "and keeps refusing it, as A does");
  const live = await get(B, "/resolve", t2);
  ok(live.grant === g2, `CONTROL: app two, not revoked, is still served on B (${live.grant})`);

  const k = await post(A, "/revoke-key", { keyId: "222222222222" });
  const r2 = await get(B, "/resolve", t2);
  ok(k.ended === 1 && r2.invalid === true, `a credits key revoked on A ends its app on B at once (ended ${k.ended}, B ${r2.invalid ? "refuses" : "serves"})`);

  const unknown = await get(B, "/resolve", (await get(B, "/mint")).token);
  ok(unknown.invalid === true, "CONTROL: a token never on file is refused");
  const keys = await redis.keys(`sl:${run}:mcpo-grant-out:*`);
  ok(keys.length === 2 && keys.every((x) => x.endsWith(`:${g1}`) || x.endsWith(`:${g2}`)), `the shared store holds one mark per revoked grant, under the grant id (${keys.length})`);
  const ttl = await redis.pTTL(keys[0]);
  ok(ttl > 15_000 && ttl <= 5 * 60_000, `a mark outlives every kept copy and then expires (${Math.round(ttl / 1000)} s left)`);

  C = await boot("grantrev-c");
  const c1 = await get(C, "/resolve", t1), c2 = await get(C, "/resolve", t2), c3 = await get(C, "/resolve", t3);
  ok(c1.invalid && c2.invalid && c3.grant === g3, `a replica started after the revocations refuses both and serves a live grant (${c3.grant})`);
} finally {
  await Promise.all([A, B, C].filter(Boolean).map((s) => s.stop().catch(() => {})));
  const left = await redis.keys(`*${run}*`).catch(() => []);
  if (left.length) await redis.del(left).catch(() => {});
  await redis.quit().catch(() => {});
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
