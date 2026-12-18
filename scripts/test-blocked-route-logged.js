#!/usr/bin/env node
// A refused destination is refused AND on the record. Every caller URL that
// names the cloud metadata service (in each spelling the address guard reads
// as it: decimal, hex, octal, short, IPv4-mapped, compatible, NAT64, 6to4,
// the IPv6 metadata address, the metadata host name, a public-looking name
// that resolves to it), a private range, an internal host name
// (*.railway.internal, where the state database and the shared store live) or
// a loopback admin port is answered 400, and the refusal writes one line from
// the egress refusal logger (src/egress-refusal-log.js, `[egress-refused]`)
// naming the destination's class and the path that refused it, and never the
// URL, its host or its query.
//
// Paths: the fetch tools (GET /api/meta, POST /api/extract, POST /api/pdf),
// the browser routes' up-front check (POST /api/render, GET /api/screenshot)
// on a port-0 boot; in process, the browser's per-request check (hostIsPublic:
// subresources and navigation hops), the connect-time pin (a name whose answer
// turns private between the check and the connect, a literal on a redirect
// hop) and the browser worker's egress proxy (resolvePinned). Controls: a
// public name and a host this server chose log nothing, and the logger holds
// its bound. Nothing leaves this machine: the guard's lookups answer from
// scripts/lib/blocked-route-dns-preload.js and every fetch is loopback-only.
//
//   node scripts/test-blocked-route-logged.js
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

process.env.BLOCKED_ROUTE_DNS_PRELOAD = "on";
const { blockedRouteAnswer } = await import("./lib/blocked-route-dns-preload.js");
const { stubGuardResolver, stubGuardLookup, resolverError } = await import("./lib/guard-resolver-stub.js");
const { hostIsPublic, safeFetch, assertPublicUrl, ssrfDispatcher, UNRESOLVED_OR_PRIVATE } = await import("../src/tools/fetch-guard.js");
const { resolvePinned } = await import("../worker/egress-proxy.js");
const { noteEgressRefusal, egressRefusalCounts, LINES_PER_CLASS_PER_MINUTE, EGRESS_REFUSAL_TAG } = await import("../src/egress-refusal-log.js");

const started = Date.now();
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const TAG_LINE = /^\[egress-refused\] class=([a-z-]+) via=([a-z]+)( suppressedLastWindow=\d+)?$/;
// Text no refusal line (and no log line at all) may carry.
const TOKEN = "SECRETQ7731";
const FORBIDDEN = [TOKEN, "railway.internal", "metadata.google", "169.254", "a9fe", "fd00:ec2", "blocked.test", "0251.0376"];

// ---- 1. the routes, on a boot ----
// Each case: [route, url, class, a path that must have logged it]. A request
// may refuse more than one URL (a robots read of the same host, a static read
// before the browser), so each must add at least one line of its class on
// the named path, and every line it adds must be of its class.
const meta = (u) => ({ method: "GET", path: `/api/meta?url=${encodeURIComponent(u)}` });
const extract = (u) => ({ method: "POST", path: "/api/extract", body: { url: u } });
const pdf = (u) => ({ method: "POST", path: "/api/pdf", body: { url: u } });
const render = (u) => ({ method: "POST", path: "/api/render", body: { url: u } });
const shot = (u) => ({ method: "GET", path: `/api/screenshot?url=${encodeURIComponent(u)}` });
// Groups stay under the logger's per-class bound on one boot (each boot is a fresh process).
const GROUPS = [
  [
    [meta, `http://169.254.169.254/latest/meta-data/iam/security-credentials/?token=${TOKEN}`, "metadata", "fetch", "dotted"],
    [meta, "http://2852039166/latest/meta-data/", "metadata", "fetch", "decimal"],
    [meta, "http://0xa9fea9fe/latest/meta-data/", "metadata", "fetch", "hex"],
    [meta, "http://0251.0376.0251.0376/latest/meta-data/", "metadata", "fetch", "octal"],
    [meta, "http://0xa9.0xfe.0xa9.0xfe/", "metadata", "fetch", "dotted hex"],
    [meta, "http://169.254.43518/", "metadata", "fetch", "short form"],
    [meta, "http://[::ffff:169.254.169.254]/", "metadata", "fetch", "IPv4-mapped"],
    [meta, "http://[::ffff:a9fe:a9fe]/", "metadata", "fetch", "IPv4-mapped, hex"],
    [meta, "http://[::169.254.169.254]/", "metadata", "fetch", "IPv4-compatible"],
  ],
  [
    [meta, "http://[64:ff9b::169.254.169.254]/", "metadata", "fetch", "NAT64"],
    [meta, "http://[2002:a9fe:a9fe::1]/", "metadata", "fetch", "6to4"],
    [meta, "http://[fd00:ec2::254]/latest/meta-data/", "metadata", "fetch", "the IPv6 metadata address"],
    [extract, "http://metadata.google.internal/computeMetadata/v1/?recursive=true", "metadata", "fetch", "the metadata host name"],
    [extract, "http://metadata.google.internal./computeMetadata/v1/", "metadata", "fetch", "the metadata host name, rooted"],
    [pdf, "http://169.254.170.2/v2/credentials", "metadata", "fetch", "the task credentials address"],
    [meta, "http://meta-rebind.blocked.test/", "metadata", "fetch", "a public-looking name that resolves to it"],
    [render, "http://169.254.169.254/latest/meta-data/", "metadata", "render", "dotted, browser"],
    [shot, "http://metadata.google.internal/", "metadata", "render", "host name, browser"],
    [render, "http://[fd00:ec2::254]/", "metadata", "render", "IPv6, browser"],
  ],
  [
    [meta, "http://10.0.0.1/admin", "private", "fetch", "10.0.0.0/8"],
    [meta, "http://172.16.5.4/", "private", "fetch", "172.16.0.0/12"],
    [extract, "http://192.168.1.1/", "private", "fetch", "192.168.0.0/16"],
    [meta, "http://100.64.0.1/", "private", "fetch", "shared address space"],
    [meta, "http://[fd12:3456:789a::10]/", "private", "fetch", "unique-local IPv6"],
    [meta, "http://private-a.blocked.test/", "private", "fetch", "a name with a private answer"],
    [shot, "http://10.0.0.1/", "private", "render", "10.0.0.0/8, browser"],
    [meta, "http://169.254.1.1/", "link-local", "fetch", "link-local IPv4"],
    [meta, "http://[fe80::1]/", "link-local", "fetch", "link-local IPv6"],
    [meta, "http://postgres.railway.internal:5432/", "internal-host", "fetch", "the state database's internal name"],
    [extract, "http://redis.railway.internal:6379/", "internal-host", "fetch", "the shared store's internal name"],
    [pdf, "http://agent402.railway.internal:8080/__operator/routes.json", "internal-host", "fetch", "the service's own internal name"],
    [meta, "http://postgres:5432/", "internal-host", "fetch", "a single-label name"],
    [render, "http://redis.railway.internal:6379/", "internal-host", "render", "internal name, browser"],
    [meta, "http://127.0.0.1:5432/", "loopback", "fetch", "loopback, database port"],
    [extract, "http://localhost:6379/", "loopback", "fetch", "localhost, store port"],
    [meta, "http://[::1]:9229/json/list", "loopback", "fetch", "IPv6 loopback, inspector port"],
    [meta, "http://0.0.0.0:2019/config/", "loopback", "fetch", "unspecified address, admin port"],
    [meta, "http://127.1:8080/", "loopback", "fetch", "short loopback"],
    [meta, "http://127.0.0.1:{PORT}/__operator/routes.json", "loopback", "fetch", "this server's own port"],
    [render, "http://localhost:9222/json/version", "loopback", "render", "browser debugging port, browser"],
  ],
];

for (const [g, cases] of GROUPS.entries()) {
  const srv = await bootServer({
    stores: `blocked-route-${g}`,
    args: ["--import", "./scripts/lib/loopback-only-preload.js", "--import", "./scripts/lib/blocked-route-dns-preload.js"],
    env: { FREE_MODE: "true", BLOCKED_ROUTE_DNS_PRELOAD: "on", REDIS_URL: "", STATE_DATABASE_URL: "", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", BROWSER_WORKER_URL: "" },
  });
  const lines = () => srv.log().split("\n").filter((l) => l.startsWith(EGRESS_REFUSAL_TAG));
  try {
    for (const [make, rawUrl, cls, via, label] of cases) {
      const url = rawUrl.replace("{PORT}", String(srv.port));
      const route = make(url);
      const before = lines().length;
      const r = await fetch(`${srv.url}${route.path}`, { method: route.method, headers: { "content-type": "application/json" }, ...(route.body ? { body: JSON.stringify(route.body) } : {}), signal: AbortSignal.timeout(20_000) });
      const j = await r.json().catch(() => ({}));
      // The line is written before the answer; read it after a short settle all the same.
      await waitUntil(() => lines().length > before, { deadlineMs: 2_000, stepMs: 25 });
      const added = lines().slice(before);
      ok(r.status === 400 && j.error === UNRESOLVED_OR_PRIVATE, `${route.path.split("?")[0]} ${label}: refused 400 with the one neutral sentence (${r.status} ${String(j.error).slice(0, 80)})`);
      ok(added.some((l) => l === `${EGRESS_REFUSAL_TAG} class=${cls} via=${via}`), `${label}: a line names class=${cls} via=${via} (${JSON.stringify(added)})`);
      ok(added.length > 0 && added.every((l) => TAG_LINE.test(l) && l.includes(`class=${cls} `)), `${label}: every line it wrote is the fixed shape and its class`);
    }
    const all = srv.log().split("\n");
    const leaked = all.filter((l) => FORBIDDEN.some((f) => l.includes(f)));
    ok(leaked.length === 0, `no server log line carries a refused URL, host or query (${leaked.slice(0, 2).join(" | ").slice(0, 200)})`);
  } finally { await srv.stop(); }
}

// ---- 2. in process: the browser's per-request check, the connect-time pin, the proxy ----
const captured = [];
const realWarn = console.warn;
console.warn = (...a) => { const s = a.map(String).join(" "); if (s.startsWith(EGRESS_REFUSAL_TAG)) captured.push(s); else realWarn(...a); };
const restoreLookup = stubGuardLookup((h) => { throw resolverError("ENOTFOUND", h); });
// One name that answers public at the up-front check and private at the connect (rebinding).
let rebindReads = 0;
const restoreResolver = stubGuardResolver((h, family) => {
  if (h === "rebind.blocked.test") { if (family !== 4) return Promise.reject(resolverError("ENODATA", h)); rebindReads++; return rebindReads === 1 ? ["93.184.215.14"] : ["169.254.169.254"]; }
  if (h === "public.blocked.test") return family === 4 ? ["93.184.215.14"] : Promise.reject(resolverError("ENODATA", h));
  if (h === "own-down.blocked.test") return Promise.reject(resolverError("ENOTFOUND", h));
  return blockedRouteAnswer(h, family);
});
const take = () => captured.splice(0, captured.length);
try {
  for (const [host, cls, label] of [
    ["169.254.169.254", "metadata", "a metadata literal"],
    ["[fd00:ec2::254]", "metadata", "the IPv6 metadata literal, bracketed"],
    ["metadata.google.internal", "metadata", "the metadata name"],
    ["10.0.0.1", "private", "a private literal"],
    ["redis.railway.internal", "internal-host", "an internal name"],
    ["localhost", "loopback", "localhost"],
  ]) {
    take();
    const pub = await hostIsPublic(host);
    const got = take();
    ok(pub === false && got.length === 1 && got[0] === `${EGRESS_REFUSAL_TAG} class=${cls} via=render`, `browser per-request check, ${label}: refused and logged class=${cls} via=render (${JSON.stringify(got)})`);
  }
  take();
  ok(await hostIsPublic("public.blocked.test") === true && take().length === 0, "control: a public name passes the browser check and logs nothing");

  for (const [host, cls] of [["169.254.169.254", "metadata"], ["postgres.railway.internal", "internal-host"], ["127.0.0.1", "loopback"], ["192.168.0.10", "private"]]) {
    take();
    const err = await resolvePinned(host).then(() => null, (e) => e);
    const got = take();
    ok(err && got.length === 1 && got[0] === `${EGRESS_REFUSAL_TAG} class=${cls} via=proxy`, `browser worker egress proxy, ${host.replace(/\d+$/, "x")}: refused and logged class=${cls} via=proxy (${JSON.stringify(got)})`);
  }
  take();
  ok((await resolvePinned("public.blocked.test")).address === "93.184.215.14" && take().length === 0, "control: the proxy pins a public name and logs nothing");

  // Rebinding: the up-front check reads a public answer; the connect reads the metadata address.
  take();
  const rb = await safeFetch("http://rebind.blocked.test/", { timeoutMs: 5000 }).then(() => null, (e) => e);
  let got = take();
  ok(rb?.statusCode === 400 && rebindReads >= 2 && got.includes(`${EGRESS_REFUSAL_TAG} class=metadata via=connect`), `connect-time pin: a name that turns to the metadata address after the check is refused and logged via=connect (${JSON.stringify(got)})`);
  // A literal private address reaching the connector (a redirect hop's form).
  const lit = await fetch("http://10.9.8.7:6379/", { dispatcher: ssrfDispatcher, signal: AbortSignal.timeout(5000) }).then(() => null, (e) => e);
  got = take();
  ok(lit && got.length === 1 && got[0] === `${EGRESS_REFUSAL_TAG} class=private via=connect`, `connect-time pin: a private literal at the connector is refused and logged (${JSON.stringify(got)})`);
  // A host this server chose (ownUpstream) that does not resolve is our 503, not a caller's refusal: no line.
  const own = await assertPublicUrl("http://own-down.blocked.test/", { ownUpstream: true }).then(() => null, (e) => e);
  ok(own?.statusCode === 503 && take().length === 0, "control: a host this server chose that does not resolve logs nothing");
} finally {
  restoreResolver(); restoreLookup(); console.warn = realWarn;
}

// ---- 3. the logger's own bound and shape ----
{
  const out = [];
  const log = (s) => out.push(s);
  const t0 = 1_000_000_000;
  const before = egressRefusalCounts()["link-local"];
  for (let i = 0; i < LINES_PER_CLASS_PER_MINUTE + 7; i++) noteEgressRefusal("link-local", "fetch", { now: t0 + i, log });
  ok(out.length === LINES_PER_CLASS_PER_MINUTE, `at most ${LINES_PER_CLASS_PER_MINUTE} lines per class in a minute (${out.length})`);
  ok(egressRefusalCounts()["link-local"] - before === LINES_PER_CLASS_PER_MINUTE + 7, "every refusal is counted, logged or not");
  const ops = readFileSync(new URL("../src/server/operator-ops.js", import.meta.url), "utf8");
  const route = ops.slice(ops.indexOf('app.get("/__operator/egress.json"'), ops.indexOf('app.get("/__operator/egress.json"') + 700);
  ok(/operatorAuthed\(req\)/.test(route) && /refusals: egressRefusalCounts\(\)/.test(route), "the operator reads the counts on /__operator/egress.json");
  noteEgressRefusal("link-local", "fetch", { now: t0 + 60_001, log });
  ok(out.at(-1) === `${EGRESS_REFUSAL_TAG} class=link-local via=fetch suppressedLastWindow=7`, `the next window's first line says how many were not written (${out.at(-1)})`);
  noteEgressRefusal("link-local", "fetch", { now: t0 + 60_002, log });
  ok(out.at(-1) === `${EGRESS_REFUSAL_TAG} class=link-local via=fetch`, "and only once");
  const o2 = [];
  noteEgressRefusal("x\nclass=metadata http://10.0.0.1/?q=1", "a b", { now: t0, log: (s) => o2.push(s) });
  ok(o2.length === 1 && o2[0] === `${EGRESS_REFUSAL_TAG} class=private via=fetch`, `a class or path outside the fixed lists never reaches the line (${JSON.stringify(o2)})`);
  let threw = false;
  try { noteEgressRefusal("metadata", "fetch", { log: () => { throw new Error("log down"); } }); } catch { threw = true; }
  ok(!threw, "a writer that throws never breaks a refusal");
}

const secs = (Date.now() - started) / 1000;
ok(secs < 120, `bounded run time (${secs.toFixed(1)} s)`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
