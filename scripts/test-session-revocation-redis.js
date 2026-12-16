#!/usr/bin/env node
// Operator browser sessions kept in a REAL shared store (Redis) end where
// scripts/test-session-revocation.js says they do, across replicas and a
// restart (src/server/operator-auth.js: a session is a flag keyed by a digest
// of the operator token and its id):
//   - CONTROL: a session opened on server A reads the dashboard on server B,
//     which shares the store and never saw the sign-in;
//   - a sign-out on A ends that session on B; another session still reads on B;
//   - the operator rotates the token and the service restarts with it: every
//     session opened under the old token is refused, though its flag is still
//     in the store, and the old token is refused in the header; the new token
//     opens a session (CONTROL).
//
//   REDIS_URL=redis://127.0.0.1:6379 node scripts/test-session-revocation-redis.js
//
// Under CI a missing REDIS_URL fails the test: a skipped integration test is
// not coverage. Locally it prints how to point one at the test and exits 0.
import "./lib/own-stats.js"; // a stats store of its own (scripts/lib/own-stats.js); REDIS_URL stays as the lane sets it
import { randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";

if (!process.env.REDIS_URL) {
  if (process.env.CI) { console.error("FAIL - REDIS_URL is not set under CI: this suite needs a real Redis"); process.exit(1); }
  console.log("skipped: set REDIS_URL=redis://127.0.0.1:<port> to run this suite against a local redis-server");
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const SITE = "https://agent402.example.test";
const OLD = randomBytes(16).toString("hex");
const NEW = randomBytes(16).toString("hex");
const envFor = (token) => ({
  FREE_MODE: "true", BASE_URL: SITE, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", POSTHOG_API_KEY: "",
  AGENT402_OPERATOR_TOKEN: token, REDIS_URL: process.env.REDIS_URL,
  // This run's keys only: another suite on the same Redis never reads them.
  SHARED_LIMITS_PREFIX: `oprot-${process.pid}-${randomBytes(4).toString("hex")}:`,
});
const login = async (base, token) => { const r = await fetch(`${base}/__operator/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }); return { status: r.status, cookie: (r.headers.get("set-cookie") || "").split(";")[0] }; };
const dash = async (base, h) => (await fetch(`${base}/__operator`, { headers: h })).status;

const env = envFor(OLD);
let A = await bootServer({ stores: "oprot-a", env });
let Bs = await bootServer({ stores: "oprot-b", env });
let C = null;
try {
  const S1 = await login(A.url, OLD), S2 = await login(A.url, OLD);
  ok(S1.status === 200 && S2.status === 200 && await dash(A.url, { cookie: S1.cookie }) === 200, "two sessions are opened on server A");
  ok(await dash(Bs.url, { cookie: S1.cookie }) === 200 && await dash(Bs.url, { cookie: S2.cookie }) === 200, "CONTROL: server B, sharing the store, reads both sessions it never saw opened");
  const out = await fetch(`${A.url}/__operator/logout`, { method: "POST", headers: { cookie: S1.cookie, "sec-fetch-site": "same-origin", origin: SITE }, redirect: "manual" });
  ok(out.status === 303, "the first session signs out on A");
  ok(await dash(Bs.url, { cookie: S1.cookie }) === 404, "and is refused on B, which never saw the sign-out");
  ok(await dash(Bs.url, { cookie: S2.cookie }) === 200, "CONTROL: the second session still reads on B");
  // Rotation: both replicas stop; the service restarts with the new token on the same store.
  await A.stop(); A = null;
  await Bs.stop(); Bs = null;
  C = await bootServer({ stores: "oprot-c", env: { ...envFor(NEW), SHARED_LIMITS_PREFIX: env.SHARED_LIMITS_PREFIX } });
  ok(await dash(C.url, { cookie: S2.cookie }) === 404, "after the rotation the session opened under the old token is refused, though its flag is still in the store");
  ok(await dash(C.url, { "x-operator-token": OLD }) === 404 && (await login(C.url, OLD)).status === 401, "and the old token is refused in the header and at sign-in");
  const S3 = await login(C.url, NEW);
  ok(S3.status === 200 && await dash(C.url, { cookie: S3.cookie }) === 200, "CONTROL: the new token opens a session that reads");
  // CONTROL: the old session's flag is still in the store (a server started
  // again under the OLD token reads it), so the refusal above is the rotation's.
  await C.stop(); C = null;
  C = await bootServer({ stores: "oprot-d", env });
  ok(await dash(C.url, { cookie: S2.cookie }) === 200 && await dash(C.url, { cookie: S3.cookie }) === 404, "CONTROL: under the old token again, the old session's flag is read and the new token's session is not");
} finally {
  for (const s of [A, Bs, C]) if (s) await s.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
