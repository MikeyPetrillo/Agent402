// Per-actor operator tokens (src/operator-actors.js, src/server/operator-auth.js):
// least privilege for every caller of the operator surfaces.
//
// Offline: the rule grammar and its refusals, the configuration refused
// whole on one bad entry, path matching at a segment boundary (case and a
// trailing slash read as the router reads them; dot segments never match),
// the token-to-actor match, the session binding and the status word.
// Booted, with the shared token unset-switch (accepted) and then
// OPERATOR_LEGACY_TOKEN=off: a scoped actor reads its path and is answered
// exactly as an unauthenticated caller elsewhere (the 404 bytes, the public
// view), counted as a wrong credential (fail-scope, and the guessing budget);
// a token whose digest is not configured is refused; a capability opens no
// route; a person's actor signs in at the form to a session held to its
// rules, an automation actor cannot; every read and write is kept with its
// actor; the shared token works until it is switched off and then reads like
// any wrong token, while the actors keep working.
//
//   node scripts/test-operator-actors.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";
import {
  actorAllows, actorHasFullOperatorScope, actorOfToken, normalizeOperatorPath, operatorLegacyTokenStatus, parseActorConfig, parseRule, requestPath,
  sessionBindingOf, sessionIdFor, _resetOperatorActorsForTests,
} from "../src/operator-actors.js";
import { serverSource } from "./lib/server-source.js";
import { createOperatorAuth } from "../src/server/operator-auth.js";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const digest = (t) => createHash("sha256").update(t).digest("hex");

// ---- offline: rules ----------------------------------------------------------------
{
  const r = parseRule("GET,POST /__operator/refunds/*");
  ok(r.prefix && r.path === "/__operator/refunds" && r.methods.join() === "GET,POST", "a prefix rule reads its methods and base path (control)");
  ok(parseRule("settle-via").capability === "settle-via", "a capability is a bare word");
  for (const bad of ["GET /*", "FETCH /__operator/x", "GET __operator/x", "GET /__operator/*/x", "GET /__operator/../x", "GET /__operator//x", "/__operator/x", "GET /__operator/%2e%2e"]) {
    ok(Boolean(parseRule(bad).error), `rule ${JSON.stringify(bad)} is refused`);
  }
  const cfg = parseActorConfig(JSON.stringify({
    exact: { sha256: digest("t-exact"), paths: ["GET /__operator/stats"] },
    pre: { sha256: digest("t-pre"), paths: ["POST /__operator/refunds/*"] },
    cap: { sha256: digest("t-cap"), paths: ["settle-via"] },
  }));
  ok(cfg.state === "ok" && cfg.actors.size === 3, "a well-formed configuration reads every actor (control)");
  const A = (n) => cfg.actors.get(n);
  ok(actorAllows(A("exact"), { method: "GET", path: "/__operator/stats" }), "an exact rule opens its path (control)");
  ok(actorAllows(A("exact"), { method: "HEAD", path: "/__OPERATOR/Stats/?x=1" }), "HEAD reads as GET; case, a trailing slash and the query read as the router reads them");
  ok(!actorAllows(A("exact"), { method: "POST", path: "/__operator/stats" }), "another method is refused");
  ok(!actorAllows(A("exact"), { method: "GET", path: "/__operator/stats.json" }) && !actorAllows(A("exact"), { method: "GET", path: "/__operator/stats/x" }), "an exact rule opens no sibling or child path");
  ok(actorAllows(A("pre"), { method: "POST", path: "/__operator/refunds/update" }) && actorAllows(A("pre"), { method: "POST", path: "/__operator/refunds" }), "a prefix rule opens its base and the paths below it");
  ok(!actorAllows(A("pre"), { method: "POST", path: "/__operator/refunds-admin" }) && !actorAllows(A("pre"), { method: "POST", path: "/__operator/refundsx/y" }), "a prefix rule stops at a segment boundary");
  ok(!actorAllows(A("pre"), { method: "POST", path: "/__operator/refunds/../credits/disable" }) && !actorAllows(A("pre"), { method: "POST", path: "/__operator/refunds//x" }), "a dot or empty segment never matches");
  ok(actorAllows(A("cap"), { capability: "settle-via" }) && !actorAllows(A("cap"), { method: "GET", path: "/__operator/stats" }) && !actorAllows(A("exact"), { capability: "settle-via" }), "a capability opens only itself, and a path rule no capability");
  ok(actorOfToken(cfg.actors, "t-pre")?.name === "pre" && actorOfToken(cfg.actors, "t-pre ") === null && actorOfToken(cfg.actors, "") === null && actorOfToken(cfg.actors, "x".repeat(5000)) === null, "a token matches only its own digest");
  for (const [label, raw] of [
    ["not JSON", "{"],
    ["a bad digest", JSON.stringify({ a: { sha256: "abc", paths: ["GET /x"] } })],
    ["two actors with one digest", JSON.stringify({ a: { sha256: digest("same"), paths: ["GET /x"] }, b: { sha256: digest("same"), paths: ["GET /y"] } })],
    ["a reserved name", JSON.stringify({ legacy: { sha256: digest("r"), paths: ["GET /x"] } })],
    ["an upper-case name", JSON.stringify({ Heartbeat: { sha256: digest("u"), paths: ["GET /x"] } })],
    ["no rules", JSON.stringify({ a: { sha256: digest("n"), paths: [] } })],
    ["one bad rule among good ones", JSON.stringify({ a: { sha256: digest("g"), paths: ["GET /x"] }, b: { sha256: digest("h"), paths: ["GET /*"] } })],
    ["a session flag that is not true or false", JSON.stringify({ a: { sha256: digest("s"), paths: ["GET /x"], session: "yes" } })],
  ]) {
    const c = parseActorConfig(raw);
    ok(c.state === "invalid" && c.actors.size === 0 && !/[0-9a-f]{64}/.test(c.error), `a configuration with ${label} is refused whole, its reason names no digest`);
  }
  ok(parseActorConfig("").state === "unset", "no configuration reads unset");
  ok(normalizeOperatorPath("/A/b/") === "/a/b" && normalizeOperatorPath("/") === "/", "paths normalize as the router matches them");
  ok(requestPath({ baseUrl: "/__operator", path: "/stats", originalUrl: "/__operator/stats?x=1" }) === "/__operator/stats", "inside the middleware mounted at /__operator the whole path is read");
  ok(requestPath({ baseUrl: "", path: "/api/real", originalUrl: "/api/alias" }) === "/api/real", "a request whose URL a middleware rewrote is judged on the path the router dispatches");
  const s = sessionIdFor("a".repeat(64), { kind: "actor", actor: "owner" });
  ok(sessionBindingOf(s)?.actor === "owner" && sessionBindingOf("a".repeat(64))?.kind === "legacy" && sessionBindingOf(sessionIdFor("b".repeat(64), { kind: "passkey", credential: "0123456789abcdef" }))?.kind === "passkey", "a session id names what opened it");
  ok(sessionBindingOf(`${"a".repeat(64)}.a.Owner`) === null && sessionBindingOf(`${"a".repeat(64)}.x.owner`) === null && sessionBindingOf("a".repeat(63)) === null, "a malformed session id names nothing");
  const env = (o) => ({ AGENT402_OPERATOR_TOKEN: "legacy-token", ...o });
  _resetOperatorActorsForTests();
  ok(operatorLegacyTokenStatus({ env: env({}) }).status === "in-use", "the word reads in-use while the shared token is accepted and no actor is configured");
  _resetOperatorActorsForTests();
  ok(operatorLegacyTokenStatus({ env: env({ OPERATOR_ACTOR_TOKENS: JSON.stringify({ a: { sha256: digest("w"), paths: ["GET /x"] } }) }) }).status === "attention", "attention while the shared token is accepted after actors are configured");
  _resetOperatorActorsForTests();
  ok(operatorLegacyTokenStatus({ env: env({ OPERATOR_LEGACY_TOKEN: "off" }) }).status === "off" && operatorLegacyTokenStatus({ env: {} }).status === "off", "off when the shared token is switched off or unset");
  _resetOperatorActorsForTests();
  const full = operatorLegacyTokenStatus({ full: true, env: env({ OPERATOR_ACTOR_TOKENS: "{" }) });
  ok(full.status === "in-use" && full.actorConfig === "invalid" && full.actors === 0 && "legacyLastUsedAt" in full, "the operator reading names a refused configuration");
  _resetOperatorActorsForTests();
}

// ---- offline: who holds the whole console (passkey enrollment) ----------------------------
{
  const cfg = parseActorConfig(JSON.stringify({
    owner: { sha256: digest("o"), paths: ["GET,POST,PUT,PATCH,DELETE /__operator/*"], session: true },
    scoped: { sha256: digest("s"), paths: ["GET /__operator/passkeys", "POST /__operator/passkeys/*"], session: true },
    partial: { sha256: digest("p"), paths: ["GET,POST /__operator/*"], session: true },
    robot: { sha256: digest("r"), paths: ["GET,POST,PUT,PATCH,DELETE /__operator/*"] },
    split: { sha256: digest("sp"), paths: ["GET /__operator/*", "POST,PUT,PATCH,DELETE /__operator/*"], session: true },
    "split-short": { sha256: digest("ss"), paths: ["GET /__operator/*", "POST,PUT,PATCH /__operator/*", "DELETE /__operator/passkeys/*"], session: true },
  }));
  ok(cfg.state === "ok" && actorHasFullOperatorScope(cfg.actors.get("owner")), "a person whose rules hold every method on /__operator/* holds the whole console (control)");
  ok(!actorHasFullOperatorScope(cfg.actors.get("scoped")), "a person scoped to the passkey routes does not hold the whole console");
  ok(!actorHasFullOperatorScope(cfg.actors.get("partial")), "a person missing a method on /__operator/* does not hold the whole console");
  ok(!actorHasFullOperatorScope(cfg.actors.get("robot")), "an automation actor (no session) does not hold the whole console");
  ok(actorHasFullOperatorScope(cfg.actors.get("split")), "a person whose rules together hold every method on /__operator/* (GET in one, the writes in another) holds the whole console");
  ok(!actorHasFullOperatorScope(cfg.actors.get("split-short")), "control: split rules missing DELETE on /__operator/* (held only on a path below it) do not hold the whole console");
}

// ---- offline: rotating an actor's token ends its browser sessions ---------------------------
{
  const saved = process.env.OPERATOR_ACTOR_TOKENS;
  const cfgFor = (tok) => JSON.stringify({ alice: { sha256: digest(tok), paths: ["GET /__operator/stats"], session: true }, bob: { sha256: digest("bob-token"), paths: ["GET /__operator/stats"], session: true } });
  process.env.OPERATOR_ACTOR_TOKENS = cfgFor("alice-token-one");
  _resetOperatorActorsForTests();
  const auth = createOperatorAuth({ BASE_URL: "https://op-rotate.example", OPERATOR_COOKIE: "a402_op", OPERATOR_TOKEN: "rotate-shared-token", operatorTokenOk: () => false, readCookie: () => "" });
  const alice = await auth.newOperatorSession({ kind: "actor", actor: "alice" });
  const bob = await auth.newOperatorSession({ kind: "actor", actor: "bob" });
  ok(auth.operatorSessionValid(alice) && auth.operatorSessionValid(bob), "an actor's session is valid while its token is unchanged (control)");
  process.env.OPERATOR_ACTOR_TOKENS = cfgFor("alice-token-two");
  _resetOperatorActorsForTests();
  ok(!auth.operatorSessionValid(alice), "after the actor's token is rotated its session no longer authenticates");
  ok(auth.operatorSessionValid(bob), "another actor's session is unchanged by the rotation (control)");
  if (saved === undefined) delete process.env.OPERATOR_ACTOR_TOKENS; else process.env.OPERATOR_ACTOR_TOKENS = saved;
  _resetOperatorActorsForTests();
}

// ---- the wiring the booted checks cannot reach -------------------------------------------
{
  const server = serverSource();
  ok(/settlePreferenceMiddleware\(\{ authed: \(req\) => operatorAuthed\(req, \{ capability: "settle-via" \}\) \}\)/.test(server), "a facilitator preference on a paid call asks for the settle-via capability, not a path");
  ok(/const operatorTokenOk = \(t\) => \{\n\s+if \(!OPERATOR_TOKEN \|\| typeof t !== "string" \|\| !legacyOperatorTokenAccepted\(\)\) return false;/.test(server), "the shared token is compared only while OPERATOR_LEGACY_TOKEN is not off");
  ok(/noteOperatorAccess\("write", \{[^}]*actor: operatorActorOf\(req\) \}\)/.test(server), "every operator write is kept with the actor that made it");
}

// ---- the actor table (docs/operator-actors.md) and the workflows ------------------------
const table = new Map(); // actor -> { workflow, rules }
{
  const md = readFileSync(new URL("../docs/operator-actors.md", import.meta.url), "utf8");
  for (const m of md.matchAll(/^\| ([a-z0-9-]+) \| ([a-z0-9-]+\.yml) \| ([^|]+) \|$/gm)) table.set(m[1], { workflow: m[2], rules: m[3].split(";").map((r) => r.trim()) });
  ok(table.size >= 10, `the actor table lists the workflows (${table.size})`);
  const cfg = parseActorConfig(JSON.stringify(Object.fromEntries([...table].map(([a, t]) => [a, { sha256: digest(`token-${a}`), paths: t.rules }]))));
  ok(cfg.state === "ok" && cfg.actors.size === table.size, `the table is a configuration the server accepts (${cfg.error || "ok"})`);
  const dir = new URL("../.github/workflows/", import.meta.url);
  const readers = [];
  for (const f of readdirSync(dir)) {
    if (!/\.ya?ml$/.test(f)) continue;
    const text = readFileSync(new URL(f, dir), "utf8");
    if (!text.includes("secrets.AGENT402_OPERATOR_TOKEN")) continue;
    readers.push(f);
    const row = [...table].find(([, t]) => t.workflow === f);
    const secret = row ? `OPERATOR_TOKEN_${row[0].toUpperCase().replace(/-/g, "_")}` : null;
    const uses = [...text.matchAll(/\$\{\{\s*([^}]*secrets\.AGENT402_OPERATOR_TOKEN[^}]*)\}\}/g)].map((m) => m[1].trim());
    ok(Boolean(row) && uses.length > 0 && uses.every((u) => u === `secrets.${secret} || secrets.AGENT402_OPERATOR_TOKEN`), `${f}: reads its own secret ${secret || "(no row)"} first, the shared one only as the fallback (${uses.length})`);
  }
  // A workflow whose jobs hold their own tokens and never the shared one: each of its rows names one it reads.
  const own = [...table].filter(([, t]) => !readers.includes(t.workflow));
  ok(own.map(([a]) => a).sort().join() === "ad-refund-check,ad-refund-send" && own.every(([a, t]) => { const text = readFileSync(new URL(t.workflow, dir), "utf8"); return text.includes(`${"$"}{{ secrets.OPERATOR_TOKEN_${a.toUpperCase().replace(/-/g, "_")} }}`) && !text.includes("AGENT402_OPERATOR_TOKEN"); }), `a workflow with no shared token has a row for each token it reads (${own.map(([a]) => a).join(", ")})`);
  ok(readers.length + own.length === table.size, `every workflow that reads the operator token has one row, and every row a workflow (${readers.length} workflows, ${table.size} rows)`);
}

// ---- booted ------------------------------------------------------------------------------
const SITE = "https://op-actors.example";
const LEGACY = "operator-actors-legacy-token-0123456789";
const T = { reader: "tok-reader-0123456789abcdef0123456789", writer: "tok-writer-0123456789abcdef0123456789", person: "tok-person-0123456789abcdef0123456789", settle: "tok-settle-0123456789abcdef0123456789" };
const ACTORS = JSON.stringify({
  reader: { sha256: digest(T.reader), paths: ["GET /__operator/stats", "GET /api/gateway-status"] },
  writer: { sha256: digest(T.writer), paths: ["POST /__operator/refunds/update"] },
  person: { sha256: digest(T.person), paths: ["GET /__operator", "GET /__operator/stats"], session: true },
  settle: { sha256: digest(T.settle), paths: ["settle-via"] },
});
const baseEnv = { FREE_MODE: "true", BASE_URL: SITE, AGENT402_OPERATOR_TOKEN: LEGACY, OPERATOR_ACTOR_TOKENS: ACTORS, REDIS_URL: "", TRUST_PROXY_HOPS: "1", LATE_SETTLE_RECONCILE: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off" };
let n = 0;
const fresh = () => { n++; return `10.8.${(n >> 8) & 255}.${n & 255}`; };
const caller = (srv) => async (method, path, { headers = {}, body, ip = fresh() } = {}) => {
  const r = await fetch(srv.url + path, { method, redirect: "manual", headers: { "x-forwarded-for": ip, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: r.status, text, json, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
};
const x = (t) => ({ "x-operator-token": t });

{
  const srv = await bootServer({ stores: "op-actors", env: baseEnv });
  try {
    const call = caller(srv);
    const none = await call("GET", "/__operator/wishes.json");
    ok(none.status === 404, "no credential: 404 (control)");
    const routes = new Set(((await call("GET", "/__operator/routes.json", { headers: x(LEGACY) })).json?.routes || []).map((r) => `${r.method} ${r.path}`));
    const PUBLIC_OPERATOR_VIEWS = new Set(["POST /api/status/probe", "GET /api/gateway-status"]);
    const missing = [];
    for (const [a, t] of table) for (const r of t.rules) {
      const p = parseRule(r);
      if (p.capability) continue;
      for (const m of p.methods) if (!routes.has(`${m} ${p.path}`) && !PUBLIC_OPERATOR_VIEWS.has(`${m} ${p.path}`)) missing.push(`${a}: ${m} ${p.path}`);
    }
    ok(routes.size > 50 && missing.length === 0, `every rule in the actor table names a registered route (${missing.join(", ") || "all"})`);
    ok((await call("GET", "/__operator/stats", { headers: x(T.reader) })).status === 200, "a scoped actor reads its path (X-Operator-Token)");
    ok((await call("GET", "/__operator/stats", { headers: { authorization: `Bearer ${T.reader}` } })).status === 200, "and with a Bearer on an operator route");
    const out = await call("GET", "/__operator/wishes.json", { headers: x(T.reader) });
    ok(out.status === 404 && out.text === none.text, "the same actor elsewhere is answered exactly as no credential (404, same body)");
    ok((await call("GET", "/__operator/stats", { headers: x(T.writer) })).status === 404, "another actor's rules do not open the path");
    ok((await call("GET", "/__operator/stats", { headers: x(T.settle) })).status === 404, "a capability opens no route");
    ok((await call("GET", "/__operator/stats", { headers: x("tok-unknown-0123456789abcdef0123456789") })).status === 404, "a token whose digest is not configured is refused");
    ok((await call("GET", "/__operator/stats", { headers: x(digest(T.reader)) })).status === 404, "the digest itself is not a token");
    ok((await call("GET", "/__operator/wishes.json", { headers: x(LEGACY) })).status === 200, "the shared token still opens every operator route while OPERATOR_LEGACY_TOKEN is unset");
    const gsReader = await call("GET", "/api/gateway-status", { headers: x(T.reader) });
    const gsWriter = await call("GET", "/api/gateway-status", { headers: x(T.writer) });
    ok(gsReader.json?.operatorLegacyToken?.status === "attention" && gsReader.json.operatorLegacyToken.actors === 4, "an actor whose rules list the public surface reads its operator view (operatorLegacyToken attention)");
    ok(gsWriter.status === 200 && gsWriter.json && !("operatorLegacyToken" in gsWriter.json) && !("privacyRepresentatives" in gsWriter.json), "an actor whose rules do not list it reads the public view");
    ok(Object.keys(gsWriter.json?.legend || {}).length > 0 && !("in-use" in (gsWriter.json?.legend || {})), "the public view carries no operator word");
    const w = await call("POST", "/__operator/refunds/update", { headers: x(T.writer), body: {} });
    ok(w.status !== 404, `the writer reaches its write route (${w.status})`);
    // Sessions: a person's actor signs in and is held to its rules; automation cannot sign in.
    ok((await call("POST", "/__operator/login", { body: { token: T.reader } })).status === 401, "an automation actor cannot open a browser session");
    const pl = await call("POST", "/__operator/login", { body: { token: T.person } });
    ok(pl.status === 200 && /^a402_op=[0-9a-f]{64}\.a\.person$/.test(pl.cookie), "a person's actor opens a session bound to it");
    ok((await call("GET", "/__operator", { headers: { cookie: pl.cookie } })).status === 200, "its session reads a path in its rules");
    ok((await call("GET", "/__operator/wishes.json", { headers: { cookie: pl.cookie } })).status === 404, "its session is refused outside its rules");
    ok((await call("GET", "/__operator", { headers: { cookie: pl.cookie.replace(".a.person", ".a.reader") } })).status === 404, "an edited actor suffix names no session");
    // Out of scope is a wrong credential: the guessing budget is charged.
    const ip = fresh();
    for (let i = 0; i < 10; i++) await call("GET", "/__operator/wishes.json", { headers: x(T.reader), ip });
    ok((await call("GET", "/__operator/stats", { headers: x(T.reader), ip })).status === 404, "ten out-of-scope calls from one address spend its budget: the actor's own path is then refused there too");
    ok((await call("GET", "/__operator/stats", { headers: x(T.reader) })).status === 200, "from another address the actor still reads its path (control)");
    // The access record, read with the shared token.
    const rec = (await call("GET", "/__operator/access-record.json?limit=500", { headers: x(LEGACY) })).json;
    const rows = rec?.rows || [];
    ok(rows.some((r) => r.kind === "fail-scope" && r.actor === "reader"), "an out-of-scope call is kept as fail-scope with the actor's name");
    ok(rows.some((r) => r.kind === "read" && r.actor === "reader") && rows.some((r) => r.kind === "read" && r.actor === "legacy"), "reads are kept with their actor");
    ok(rows.some((r) => r.kind === "write" && r.actor === "writer" && r.route === "POST /refunds/update"), "a write is kept with its actor and route");
    ok(rows.some((r) => r.kind === "sign-in" && r.actor === "person"), "a sign-in is kept with its actor");
    const filtered = (await call("GET", "/__operator/access-record.json?actor=writer", { headers: x(LEGACY) })).json?.rows || [];
    ok(filtered.length > 0 && filtered.every((r) => r.actor === "writer"), "the record filters by actor");
    ok(!JSON.stringify(rec).includes(T.reader) && !JSON.stringify(rec).includes(LEGACY) && !JSON.stringify(rec).includes(digest(T.reader)), "the record holds no token and no digest");
    const full = (await call("GET", "/api/gateway-status", { headers: x(LEGACY) })).json?.operatorLegacyToken;
    ok(full?.status === "attention" && typeof full.legacyLastUsedAt === "string", "the operator reading says when the shared token was last used");
  } finally { await srv.stop(); }
}

{
  const srv = await bootServer({ stores: "op-actors-off", env: { ...baseEnv, OPERATOR_LEGACY_TOKEN: "off" } });
  try {
    const call = caller(srv);
    const none = await call("GET", "/__operator/stats");
    const legacy = await call("GET", "/__operator/stats", { headers: x(LEGACY) });
    ok(legacy.status === 404 && legacy.text === none.text, "with OPERATOR_LEGACY_TOKEN=off the shared token is refused like no credential");
    ok((await call("GET", "/__operator/stats", { headers: { authorization: `Bearer ${LEGACY}` } })).status === 404, "as a Bearer too");
    ok((await call("POST", "/__operator/login", { body: { token: LEGACY } })).status === 401, "and at the sign-in form");
    ok((await call("GET", "/__operator/stats", { headers: x(T.reader) })).status === 200, "the actors keep working (control)");
    const gs = await call("GET", "/api/gateway-status", { headers: x(T.reader) });
    ok(gs.json?.operatorLegacyToken?.status === "off", "the word reads off");
    const pub = await call("GET", "/api/gateway-status", { headers: x(LEGACY) });
    ok(pub.status === 200 && !("operatorLegacyToken" in (pub.json || {})), "the shared token reads the public view only");
  } finally { await srv.stop(); }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
