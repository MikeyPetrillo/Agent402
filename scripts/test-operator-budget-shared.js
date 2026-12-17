#!/usr/bin/env node
// The operator wrong-credential budgets hold across replicas and restarts.
//
//   REDIS_URL=redis://127.0.0.1:6379 node scripts/test-operator-budget-shared.js
//
// Real servers (src/server.js, FREE_MODE, port 0, TRUST_PROXY_HOPS=1 so
// X-Forwarded-For names the client) against one REAL Redis, every key under a
// prefix of this run's own (src/server/operator-auth.js keeps the budgets
// through src/shared-failure-budget.js):
//   1. wrong operator tokens from one address on A, then the right token from
//      the same address on B reads 404, exactly as on A (control: the right
//      token from another address on B reads 200);
//   2. the hold reaches a public surface's operator branch on B too
//      (X-Operator-Token on /api/gateway-status reads the public view);
//   3. a correct sign-in at the form on B clears the address on A and B;
//   4. a restart: wrong tokens on A, A is stopped, a new server on the same
//      Redis refuses that address's right token (control: another address);
//   5. the sign-in form's budget of wrong tokens spent on A refuses the form
//      on B (429), and another address signs in on B;
//   6. a store that does not answer: a server whose REDIS_URL names a port
//      nothing listens on still counts on its own: past its own budget the
//      right token reads 404, and another address is served;
//   7. an actor's browser session outlives a restart on the same Redis, and a
//      rotated actor token ends it (control: a server with the same token
//      honors it); a passkey challenge taken from the store is single use:
//      one assertion sent to two servers at once signs in exactly once
//      (control: a fresh challenge from one server is accepted on the other),
//      and two concurrent takes of one challenge in this process, one wins.
// Deliberately does not skip without REDIS_URL: CI provides the service
// container (the shared-limits step of the test-unit-a2 lane).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { createServer } from "node:net";
import { bootServer } from "./lib/boot-server.js";
import { OPERATOR_ATTEMPT_PER_MIN } from "../src/operator-attempt-limits.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createSoftAuthenticator } from "./lib/soft-authenticator.js";

if (!process.env.REDIS_URL) {
  console.error("FAIL: REDIS_URL is not set. This test needs a real redis (CI provides a service container). It deliberately does not skip.");
  process.exit(1);
}
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const servers = [];
const done = (code) => { for (const s of servers) { try { s.child.kill("SIGKILL"); } catch { /* */ } } process.exit(code); };

const TOKEN = "operator-budget-shared-secret-0123456789";
const PREFIX = `ob${process.pid}${Date.now().toString(36)}`;
const AUTH_SRC = readFileSync(new URL("../src/server/operator-auth.js", import.meta.url), "utf8");
const loginMatch = /createRateLimiter\("operator-login", \{ perMin: (\d+), perHour: (\d+) \}\)/.exec(AUTH_SRC);
const LOGIN_PER_MIN = loginMatch ? Number(loginMatch[1]) : NaN;
ok(Number.isInteger(LOGIN_PER_MIN), `the sign-in form's budget is read from the source (${LOGIN_PER_MIN}/min)`);

const boot = (env = {}) => bootServer({
  stores: "operator-budget-shared",
  timeoutMs: 90_000,
  env: {
    FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, TRUST_PROXY_HOPS: "1",
    SHARED_LIMITS_PREFIX: PREFIX, SHARED_LIMITS: "on", SHARED_LIMITS_DEGRADED_HOLD_MS: "1000",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
    ...env,
  },
}).then((s) => { servers.push(s); return s; });

const xff = (ip) => ({ "x-forwarded-for": ip });
const drain = async (r) => { await r.arrayBuffer().catch(() => {}); return r; };
const op = async (base, ip, token) => (await drain(await fetch(`${base}/__operator/access-record.json`, { headers: { ...xff(ip), "x-operator-token": token } }))).status;
const form = async (base, ip, token) => drain(await fetch(`${base}/__operator/login`, { method: "POST", headers: { "content-type": "application/json", ...xff(ip) }, body: JSON.stringify({ token }) }));
const wrongs = async (base, ip, n, tag) => { for (let i = 0; i < n; i++) await op(base, ip, `${tag}-wrong-${i}`); };
// The counter writes behind a wrong token are not awaited by its answer: a
// short pause lets the last one land before another server reads the hold.
const settle = () => new Promise((r) => setTimeout(r, 300));

try {
  const [A, B] = await Promise.all([boot(), boot()]);
  ok(Boolean(A?.url && B?.url), "two servers booted on port 0 against one Redis");

  // 1. Wrong tokens on A, the right token on B.
  {
    const X = "203.0.113.31";
    ok((await op(B.url, X, TOKEN)) === 200, "control: before any wrong token the right token from the address is served on B");
    await wrongs(A.url, X, OPERATOR_ATTEMPT_PER_MIN, "x");
    await settle();
    ok((await op(A.url, X, TOKEN)) === 404, `after ${OPERATOR_ATTEMPT_PER_MIN} wrong tokens on A, A refuses the address's right token (404)`);
    ok((await op(B.url, X, TOKEN)) === 404, "and B, which saw none of them, refuses it too (404)");
    ok((await op(B.url, "198.51.100.31", TOKEN)) === 200, "control: the right token from another address is served on B");

    // 2. A public surface's operator branch on B.
    const pub = await (await fetch(`${B.url}/api/gateway-status`, { headers: { ...xff(X), "x-operator-token": TOKEN } })).json();
    const priv = await (await fetch(`${B.url}/api/gateway-status`, { headers: { ...xff("198.51.100.32"), "x-operator-token": TOKEN } })).json();
    ok(priv?.sharedLimits?.mode === "redis", "control: the operator token from another address reads the operator view on B");
    ok(!("mode" in (pub?.sharedLimits || {})), "the held address's operator token reads the public view of /api/gateway-status on B");

    // 3. A correct sign-in on B clears the address everywhere.
    const s = await form(B.url, X, TOKEN);
    ok(s.status === 200, `a correct sign-in at the form on B from the held address (${s.status})`);
    await settle();
    ok((await op(B.url, X, TOKEN)) === 200 && (await op(A.url, X, TOKEN)) === 200, "clears the address on B and on A");
  }

  // 4. A restart does not start the count again.
  let A2 = null;
  {
    const W = "203.0.113.41";
    await wrongs(A.url, W, OPERATOR_ATTEMPT_PER_MIN, "w");
    await settle();
    A.child.kill("SIGKILL");
    A2 = await boot();
    ok(Boolean(A2?.url), "a new server booted on the same Redis after the first was stopped");
    ok((await op(A2.url, W, TOKEN)) === 404, "the new server refuses the address's right token (404): the budget outlived the restart");
    ok((await op(A2.url, "198.51.100.41", TOKEN)) === 200, "control: the right token from another address is served on the new server");
    // One more wrong token there changes nothing: the address stays held.
    await op(A2.url, W, "w-after-restart");
    ok((await op(B.url, W, TOKEN)) === 404, "and B refuses it as well");
  }

  // 5. The sign-in form's budget.
  {
    const L = "203.0.113.51";
    const codes = [];
    for (let i = 0; i < LOGIN_PER_MIN; i++) codes.push((await form(A2.url, L, `l-bad-${i}`)).status);
    ok(codes.every((c) => c === 401), `${LOGIN_PER_MIN} wrong tokens at the form on the new server (${codes.join(",")})`);
    await settle();
    const held = await form(B.url, L, TOKEN);
    ok(held.status === 429 && Number(held.headers.get("retry-after")) >= 1, `the form on B refuses the address, the right token unread (${held.status}, Retry-After ${held.headers.get("retry-after")})`);
    ok((await form(B.url, "198.51.100.51", TOKEN)).status === 200, "control: another address signs in on B");
  }

  // 6. A store that does not answer: the server counts on its own.
  {
    const port = await new Promise((r) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
    const D = await boot({ REDIS_URL: `redis://127.0.0.1:${port}` });
    ok(Boolean(D?.url), "a server whose Redis does not answer booted");
    const Q = "203.0.113.61";
    ok((await op(D.url, Q, TOKEN)) === 200, "control: on it the right token is served before any wrong one");
    await wrongs(D.url, Q, OPERATOR_ATTEMPT_PER_MIN, "q");
    ok((await op(D.url, Q, TOKEN)) === 404, `past its own budget (${OPERATOR_ATTEMPT_PER_MIN} wrong tokens) it refuses the address's right token`);
    ok((await op(D.url, "198.51.100.61", TOKEN)) === 200, "and serves the right token from another address");
  }

  // 7. Actor sessions across a restart and a rotation; single-use challenges.
  {
    const ORIGIN = "https://op-shared-passkeys.example";
    const digest = (t) => createHash("sha256").update(t).digest("hex");
    const T1 = "alice-shared-token-one-0123456789", T2 = "alice-shared-token-two-0123456789";
    const actors = (t) => JSON.stringify({ alice: { sha256: digest(t), paths: ["GET /__operator/stats"], session: true } });
    const file = join(mkdtempSync(join(tmpdir(), "op-shared-passkeys-")), "operator-passkeys.json");
    const pkEnv = (t) => ({ BASE_URL: ORIGIN, OPERATOR_ACTOR_TOKENS: actors(t), OPERATOR_PASSKEY_ENROLL: "on", OPERATOR_PASSKEYS_FILE: file, X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", LATE_SETTLE_RECONCILE: "off" });
    let ipn = 0;
    const call = async (base, method, path, { cookie, body } = {}) => {
      ipn++;
      const r = await fetch(base + path, { method, redirect: "manual", headers: { ...xff(`198.18.7.${ipn}`), "sec-fetch-site": "same-origin", ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* html */ }
      return { status: r.status, json, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
    };
    const [E, F] = await Promise.all([boot(pkEnv(T1)), boot(pkEnv(T1))]);
    const alice = (await call(E.url, "POST", "/__operator/login", { body: { token: T1 } })).cookie;
    ok(/\.a\.alice$/.test(alice), "the actor signs in on one server");
    ok((await call(F.url, "GET", "/__operator/stats", { cookie: alice })).status === 200, "control: its session is honored on the other server");
    F.child.kill("SIGKILL");
    const [Fsame, Frot] = await Promise.all([boot(pkEnv(T1)), boot(pkEnv(T2))]);
    ok((await call(Fsame.url, "GET", "/__operator/stats", { cookie: alice })).status === 200, "control: a restarted server with the same actor token honors the session");
    ok((await call(Frot.url, "GET", "/__operator/stats", { cookie: alice })).status === 404, "a restarted server with the actor's token rotated does not honor the old session");
    Frot.child.kill("SIGKILL");

    const shared = (await call(E.url, "POST", "/__operator/login", { body: { token: TOKEN } })).cookie;
    const K = createSoftAuthenticator({ alg: "ES256" });
    const ro = (await call(E.url, "POST", "/__operator/passkeys/options", { cookie: shared, body: {} })).json?.publicKey;
    ok((await call(E.url, "POST", "/__operator/passkeys/register", { cookie: shared, body: { label: "shared", credential: K.create(ro, { origin: ORIGIN }) } })).status === 200, "a passkey is enrolled from the shared token's session");
    // A sign counter that stays 0 (as many authenticators keep it), so only the
    // challenge stands between one assertion and two sign-ins.
    const across = (await call(E.url, "POST", "/__operator/login", { body: { passkey: "options" } })).json?.publicKey;
    ok((await call(Fsame.url, "POST", "/__operator/login", { body: { passkey: K.get(across, { origin: ORIGIN, counter: 0 }) } })).status === 200, "control: a challenge issued on one server is accepted on the other");
    // In this process against the same Redis: a challenge another container
    // issued (none kept here) taken by two uses at once, one wins.
    process.env.SHARED_LIMITS_PREFIX = `${PREFIX}inproc`;
    const pk = await import("../src/operator-passkeys.js");
    for (let round = 0; round < 3; round++) {
      const c = await pk.issueChallenge("auth");
      pk._resetOperatorPasskeysForTests(); // forget this process's copy: only the store holds it
      const taken = await Promise.all([pk.takeChallenge(c, "auth"), pk.takeChallenge(c, "auth")]);
      ok(taken.filter(Boolean).length === 1, `two concurrent takes of one challenge from the store, one wins (round ${round + 1}: ${taken})`);
    }
    const kept = await pk.issueChallenge("auth");
    ok(await pk.takeChallenge(kept, "auth"), "control: a challenge this process issued is taken once through the store");
    for (let round = 0; round < 3; round++) {
      const o = (await call(E.url, "POST", "/__operator/login", { body: { passkey: "options" } })).json?.publicKey;
      const cred = K.get(o, { origin: ORIGIN, counter: 0 });
      const codes = await Promise.all([E, Fsame].map((S) => call(S.url, "POST", "/__operator/login", { body: { passkey: cred } }).then((r) => r.status)));
      ok(codes.filter((c) => c === 200).length === 1 && codes.filter((c) => c === 401).length === 1, `one assertion sent to two servers at once signs in exactly once (round ${round + 1}: ${codes.join(",")})`);
    }
  }
} catch (e) {
  ok(false, `unexpected error: ${e?.stack || e}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
done(fail ? 1 : 0);
