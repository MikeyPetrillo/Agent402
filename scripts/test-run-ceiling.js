#!/usr/bin/env node
// A run's ceiling (src/run-ceiling.js): every tool definition marked
// `endsAtCeiling` must END its upstream work at the ceiling and START none
// after it. This guard drives each marked tool's published example against
// stand-ins it controls (the address guard's name lookups, global fetch, the
// TLS connect and the reverse lookup), under a short ceiling, and fails when
//   - a handler is still running well after its ceiling,
//   - an upstream request, connection or lookup starts after the ceiling,
//   - a request in flight is not aborted at the ceiling, or
//   - a handler turns a read the ceiling cut into an answer.
// A tool that gains another kind of upstream wait fails here until that wait
// observes the ceiling, or the tool leaves the list.
//
//   node scripts/test-run-ceiling.js
//
// Nothing leaves this process: every upstream is a stand-in.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import dnsPromises from "node:dns/promises";
import { stubGuardResolver, offlineGuardAnswer } from "./lib/guard-resolver-stub.js";

process.env.UPSTREAM_COSTS_FILE = fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url)); // example rates, never ours
const { withRunCeiling, ceilingLeftMs } = await import("../src/run-ceiling.js");
const kits = await Promise.all(["kit.js", "gov-kit.js", "data-kit.js", "weather-kit.js", "weather-probability-kit.js", "weather-plan-kit.js", "weather-energy-kit.js", "weather-hazard-kit.js", "weather-report-kit.js", "macro-kit.js", "network-kit.js", "bundle-kit.js"].map((f) => import(`../src/tools/${f}`)));
const MARKED = kits.flatMap((m) => Object.values(m).filter(Array.isArray).flat()).filter((d) => d && d.endsAtCeiling === true && typeof d.handler === "function");

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the stand-ins --------------------------------------------------------------
const world = { dnsMs: 0, upstream: "stall", t0: 0, starts: [], aborts: [] };
const note = (kind, what) => { const e = { kind, what, at: Date.now() - world.t0, endedAt: null }; world.starts.push(e); return e; };
stubGuardResolver((host, family) => {
  world.lookups = (world.lookups || 0) + 1;
  // A lookup that answers in the ceiling's last millisecond (it holds the turn until then).
  if (host === "edge-name.example") { while (ceilingLeftMs() > 1) { /* spin */ } note("lookup", host).endedAt = Date.now() - world.t0; return Promise.resolve(offlineGuardAnswer(host, family)); }
  const e = note("lookup", host);
  return new Promise((res, rej) => setTimeout(() => { e.endedAt = Date.now() - world.t0; try { Promise.resolve(offlineGuardAnswer(host, family)).then(res, rej); } catch (err) { rej(err); } }, world.dnsMs));
});
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  let host = "?"; try { host = new URL(String(input?.url ?? input)).host; } catch { /* kept as ? */ }
  const e = note("fetch", host);
  if (world.upstream === "500") { e.endedAt = e.at; return Promise.resolve(new Response("upstream error", { status: 500, headers: { "content-type": "text/plain" } })); }
  if (world.upstream === "ok") { e.endedAt = e.at; return Promise.resolve(new Response(JSON.stringify({ services: [[["com"], ["https://rdap.registry.example/"]]] }), { status: 200, headers: { "content-type": "application/json" } })); }
  return new Promise((_res, rej) => {
    const signal = init.signal;
    const end = () => { e.endedAt = Date.now() - world.t0; rej(signal.reason ?? Object.assign(new Error("This operation was aborted"), { name: "AbortError" })); };
    if (!signal) return; // no signal: it never ends, and the guard says so
    if (signal.aborted) return end();
    signal.addEventListener("abort", end, { once: true });
  });
};
const realConnect = tls.connect;
tls.connect = (opts) => {
  const e = note("tls", String(opts?.host));
  const socket = new EventEmitter();
  socket.destroy = () => { if (e.endedAt === null) { e.endedAt = Date.now() - world.t0; setImmediate(() => socket.emit("close")); } };
  socket.end = socket.destroy;
  return socket; // never connects: it ends only when it is destroyed
};
const R = dnsPromises.Resolver.prototype;
const realReverse = R.reverse, realResolve = R.resolve, realCancel = R.cancel;
const pendingReverse = new WeakMap();
// A query on a Resolver instance (ip-info's reverse lookup, dns's record
// lookup) never answers here: it ends only when that instance is canceled.
const stalledQuery = (kind) => function stubQuery(what) {
  const e = note(kind, String(what));
  return new Promise((_res, rej) => { pendingReverse.set(this, () => { e.endedAt = Date.now() - world.t0; rej(Object.assign(new Error("cancelled"), { code: "ECANCELLED" })); }); });
};
R.reverse = stalledQuery("reverse");
R.resolve = stalledQuery("resolve");
R.cancel = function stubCancel() { const end = pendingReverse.get(this); if (end) { pendingReverse.delete(this); end(); } };

/** Run one handler under a ceiling; what it started, when each ended, how it came back. */
async function drive(def, input, { ceilingMs, dnsMs, upstream }) {
  Object.assign(world, { dnsMs, upstream, t0: Date.now(), starts: [] });
  const started = world.starts;
  let out;
  // A handler that never comes back is a failure of its own, named (the race's timer keeps the process up).
  try { out = await Promise.race([withRunCeiling(ceilingMs, () => def.handler(structuredClone(input))).then((value) => ({ value })), wait(4000).then(() => ({ hung: true }))]); }
  catch (err) { out = { error: err }; }
  const endedMs = Date.now() - world.t0;
  await wait(120); // anything that starts late shows up here
  return { endedMs, out, started, late: started.filter((e) => e.at > ceilingMs + 25), unended: started.filter((e) => e.kind !== "lookup" && e.endedAt === null), overran: started.filter((e) => e.kind !== "lookup" && e.endedAt !== null && e.endedAt > ceilingMs + 150) };
}
const describe = (r) => `ended ${r.endedMs} ms; ${r.started.map((e) => `${e.kind} ${e.what}@${e.at}${e.endedAt === null ? " NOT ENDED" : `-${e.endedAt}`}`).join(", ") || "nothing started"}; ${r.out.hung ? "NEVER CAME BACK" : r.out.error ? `error ${r.out.error.statusCode ?? r.out.error.message}` : `VALUE ${JSON.stringify(r.out.value).slice(0, 80)}`}`;

try {
  ok(MARKED.length === 61 && ceilingLeftMs() === Infinity, `61 tool definitions declare that their upstream work ends at a run's ceiling (${MARKED.length}), and this suite itself runs with none`);

  // 1. A slow name lookup (longer than the ceiling) and an upstream that never answers.
  const CEILING = 300;
  const slowDns = [];
  for (const def of MARKED) {
    const r = await drive(def, def.discovery?.input || {}, { ceilingMs: CEILING, dnsMs: 700, upstream: "stall" });
    const bad = r.endedMs > CEILING + 250 || r.late.length || r.unended.length || r.overran.length || !r.out.error;
    if (bad) slowDns.push(`${def.slug}: ${describe(r)}`);
  }
  ok(slowDns.length === 0, `with name lookups slower than the ceiling and an upstream that never answers, every marked tool ends at its ceiling, starts nothing after it and returns no answer (${slowDns.join(" | ") || "36 of 36"})`);

  // 2. Fast lookups, the upstream never answers: the request in flight is aborted AT the ceiling.
  const stalled = [];
  let requests = 0;
  for (const def of MARKED) {
    const r = await drive(def, def.discovery?.input || {}, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
    requests += r.started.filter((e) => e.kind !== "lookup").length;
    const bad = r.endedMs > CEILING + 250 || r.late.length || r.unended.length || r.overran.length || !r.out.error;
    if (bad) stalled.push(`${def.slug}: ${describe(r)}`);
  }
  ok(stalled.length === 0 && requests >= 30, `with an upstream that never answers, every marked tool's request in flight is ended at the ceiling (none left running, none started after it, no answer returned) (${stalled.join(" | ") || `36 of 36, ${requests} upstream calls ended`})`);

  // 3. The upstream answers 500 at once: retries stop at the ceiling.
  const retried = [];
  for (const def of MARKED) {
    const r = await drive(def, def.discovery?.input || {}, { ceilingMs: 200, dnsMs: 0, upstream: "500" });
    const late = r.started.filter((e) => e.at > 200 + 25);
    if (late.length || r.endedMs > 200 + 450) retried.push(`${def.slug}: ${describe(r)}`);
  }
  ok(retried.length === 0, `with an upstream that answers 500, no retry starts after the ceiling (${retried.join(" | ") || "36 of 36"})`);

  // 4. tls-cert on a literal address (no lookup): the connection itself is ended at the ceiling, as a 504.
  const tlsDef = MARKED.find((d) => d.slug === "tls-cert");
  const tlsRun = await drive(tlsDef, { host: "93.184.216.34" }, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
  const conn = tlsRun.started.find((e) => e.kind === "tls");
  ok(conn && conn.endedAt !== null && conn.endedAt >= CEILING - 20 && conn.endedAt <= CEILING + 150 && tlsRun.out.error?.statusCode === 504 && tlsRun.out.error.ceilingCut === true && tlsRun.endedMs <= CEILING + 250, `tls-cert's connection is destroyed at the ceiling and the run reads 504, where its own idle timeout is 10 s (${describe(tlsRun)})`);

  // 5. ip-info: the reverse lookup is canceled at the ceiling, and that is a 504, never "no PTR record".
  const ipRun = await drive(MARKED.find((d) => d.slug === "ip-info"), { ip: "8.8.8.8" }, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
  // The PTR read goes through the shared record lookup (src/tools/dns-resolve.js),
  // which asks for the address's reverse name: every such query is ended.
  const rev = ipRun.started.filter((e) => e.kind === "reverse" || (e.kind === "resolve" && /\.in-addr\.arpa$/.test(String(e.what))));
  ok(rev.length >= 1 && rev.every((e) => e.endedAt !== null && e.endedAt <= CEILING + 150) && ipRun.out.error?.statusCode === 504, `ip-info's reverse lookup is canceled at the ceiling and the run reads 504 (${describe(ipRun)})`);

  // 5b. dns: the record lookup is canceled at the ceiling, and that is a 504, never "no records".
  const dnsRun = await drive(MARKED.find((d) => d.slug === "dns"), { name: "example.com", type: "A" }, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
  const q = dnsRun.started.find((e) => e.kind === "resolve");
  ok(q && q.endedAt !== null && q.endedAt <= CEILING + 150 && dnsRun.out.error?.statusCode === 504 && dnsRun.out.error.ceilingCut === true, `dns's record lookup is canceled at the ceiling and the run reads 504 (${describe(dnsRun)})`);
  Object.assign(world, { dnsMs: 0, upstream: "stall", t0: Date.now(), starts: [] });
  const lateDns = await withRunCeiling(40, async () => { await wait(80); return MARKED.find((d) => d.slug === "dns").handler({ name: "example.com" }); }).then(() => null, (e) => e);
  ok(lateDns?.statusCode === 504 && lateDns.ceilingCut === true && !world.starts.some((e) => e.kind === "resolve"), `a dns lookup asked for after the ceiling starts no query (${lateDns?.statusCode}; ${world.starts.length} started)`);

  // 6. A read the ceiling cut is never an answer: the handlers that turn a failed read into a result.
  const asAnswer = [];
  for (const [slug, input] of [["http-check", { url: "http://93.184.216.34/" }], ["robots-check", { url: "http://93.184.216.34/page" }], ["ip-info", { ip: "8.8.8.8" }]]) {
    const r = await drive(MARKED.find((d) => d.slug === slug), input, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
    if (!(r.out.error?.statusCode === 504)) asAnswer.push(`${slug}: ${describe(r)}`);
  }
  ok(asAnswer.length === 0, `http-check, robots-check and ip-info answer 504 when the ceiling ended their read: never "down", "no robots.txt" or "no PTR record" (${asAnswer.join(" | ") || "3 of 3"})`);

  // 7. With NO ceiling the same handlers keep their own behavior (http-check's own answer for an aborted read is untouched).
  {
    Object.assign(world, { dnsMs: 0, upstream: "500", t0: Date.now(), starts: [] });
    const robots = await MARKED.find((d) => d.slug === "robots-check").handler({ url: "http://93.184.216.34/page" });
    ok(robots?.allowed === true && /No readable robots\.txt/.test(robots.note || ""), "with no ceiling a failed robots.txt read is still the direct route's own answer");
  }

  // 7b. A timer set to what the ceiling had left can fire a millisecond before the ceiling by the
  //     wall clock. A read it ended there was ended by the ceiling: one millisecond short of it the
  //     ceiling reads as passed, so the read is a 504 and never a "down" answer.
  {
    const { ceilingPassed, assertBeforeCeiling } = await import("../src/run-ceiling.js");
    const atLastMs = await withRunCeiling(60, async () => {
      while (ceilingLeftMs() > 1) await new Promise((r) => setImmediate(r));
      const left = ceilingLeftMs();
      let refused = null;
      try { assertBeforeCeiling(); } catch (e) { refused = e; }
      return { left, passed: ceilingPassed(), refused };
    });
    const early = await withRunCeiling(5000, async () => ({ passed: ceilingPassed(), left: ceilingLeftMs() }));
    ok(atLastMs.passed === true && atLastMs.refused?.statusCode === 504 && early.passed === false, `in its last millisecond the ceiling reads as passed and nothing starts (left ${atLastMs.left} ms: passed ${atLastMs.passed}, start ${atLastMs.refused?.statusCode || "allowed"}); with seconds left it has not (${early.passed})`);
  }

  // 8. Once the ceiling has passed NOTHING starts: not a guarded fetch, not a retry, not a connection.
  {
    const { safeFetch, retryTransient } = await import("../src/tools/fetch-guard.js");
    Object.assign(world, { dnsMs: 0, upstream: "stall", t0: Date.now(), starts: [] });
    const lateFetch = await withRunCeiling(40, async () => { await wait(80); return safeFetch("http://93.184.216.34/late"); }).then(() => null, (e) => e);
    // (A name, so the address guard would look it up: past the ceiling no lookup starts either.)
    const lookupsBefore = world.lookups || 0;
    const lateName = await withRunCeiling(40, async () => { await wait(80); return safeFetch("http://late-name.example/x"); }).then(() => null, (e) => e);
    ok(lateName?.statusCode === 504 && lateName.ceilingCut === true && (world.lookups || 0) === lookupsBefore, `a guarded fetch of a NAME asked for after the ceiling starts no lookup (${lateName?.statusCode}; ${(world.lookups || 0) - lookupsBefore} lookups)`);
    const lateTls = await withRunCeiling(40, async () => { await wait(80); return MARKED.find((d) => d.slug === "tls-cert").handler({ host: "93.184.216.34" }); }).then(() => null, (e) => e);
    ok(lateFetch?.statusCode === 504 && lateFetch.ceilingCut === true && lateTls?.statusCode === 504 && world.starts.length === 0, `a guarded fetch and a TLS connection asked for after the ceiling are refused before anything is opened (${world.starts.length} started; ${lateFetch?.statusCode}, ${lateTls?.statusCode})`);
    // The ceiling passes WHILE the name is looked up: the lookup answers, and no request follows it.
    Object.assign(world, { dnsMs: 0, upstream: "stall", t0: Date.now(), starts: [] });
    const edge = await withRunCeiling(40, () => safeFetch("http://edge-name.example/x")).then(() => null, (e) => e);
    const edgeStarts = world.starts.filter((x) => x.kind !== "lookup").length;
    ok(edge?.statusCode === 504 && edge.ceilingCut === true && world.starts.some((x) => x.kind === "lookup") && edgeStarts === 0, `a guarded fetch whose name lookup answers as the ceiling passes starts no request (${edge?.statusCode}; ${edgeStarts} requests started)`);
    let calls = 0;
    const failing = () => { calls++; return Promise.reject(Object.assign(new Error("upstream 502"), { statusCode: 502 })); };
    const t0 = Date.now();
    const retried = await withRunCeiling(100, () => retryTransient(failing, { retries: 3, backoffMs: 150 })).then(() => null, (e) => e);
    const noWaitMs = Date.now() - t0;
    let free = 0;
    await retryTransient(() => { free++; return Promise.reject(Object.assign(new Error("upstream 502"), { statusCode: 502 })); }, { retries: 2, backoffMs: 10 }).catch(() => null);
    ok(retried?.statusCode === 502 && calls === 1 && noWaitMs < 100 && free === 3, `a retry whose wait would end after the ceiling is not waited for at all (it comes back at once, where the wait is 150 ms); with no ceiling every retry is made (${calls} call in ${noWaitMs} ms under the ceiling, ${free} with none)`);
    // A wait that fit before the ceiling but ended after it (this process was busy): checked again, no retry.
    let busyCalls = 0;
    const busyRetry = withRunCeiling(200, () => retryTransient(() => { busyCalls++; return Promise.reject(Object.assign(new Error("upstream 502"), { statusCode: 502 })); }, { retries: 3, backoffMs: 50 })).then(() => null, (e) => e);
    setTimeout(() => { const until = Date.now() + 260; while (Date.now() < until) { /* hold the loop past the ceiling */ } }, 10);
    const busyErr = await busyRetry;
    ok(busyErr?.statusCode === 502 && busyCalls === 1, `a retry whose wait ended after the ceiling, because the process was busy, is not made (${busyCalls} call)`);
    // A kit's own second attempt is not made either: the error is the read's own, not a second read refused at the door.
    // (earthquakes waits on a read calls share, so its 504 is the wait's; its one request is ended when its last caller leaves.)
    const quake = await drive(MARKED.find((d) => d.slug === "earthquakes"), MARKED.find((d) => d.slug === "earthquakes").discovery.input, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
    const holiday = await drive(MARKED.find((d) => d.slug === "public-holidays"), MARKED.find((d) => d.slug === "public-holidays").discovery.input, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
    ok(quake.out.error?.statusCode === 504 && quake.unended.length === 0 && holiday.out.error?.statusCode === 504 && holiday.out.error.ceilingCut !== true && quake.started.filter((e) => e.kind === "fetch").length === 1, `a kit's read loop stops at the ceiling with the error of the read that was cut, and asks for no second attempt (${describe(quake)})`);
  }

  // 9. whois: a registry-list refresh the ceiling cut is not remembered as a failed refresh.
  {
    const whois = MARKED.find((d) => d.slug === "whois");
    const cut = await drive(whois, { domain: "example.com" }, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
    ok(cut.started.some((e) => e.what === "data.iana.org") && cut.started.filter((e) => e.kind === "fetch").length === 1, "a whois run cut during the registry-list refresh starts no further read");
    // With a list already held and gone stale (a day on): the cut refresh must not start the ten-minute back-off.
    Object.assign(world, { dnsMs: 0, upstream: "ok", t0: Date.now(), starts: [] });
    await whois.handler({ domain: "example.com" }).catch(() => null); // the list is loaded
    const realNow = Date.now;
    Date.now = () => realNow() + 25 * 3600_000;
    try {
      const staleCut = await drive(whois, { domain: "example.com" }, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
      Object.assign(world, { dnsMs: 0, upstream: "ok", t0: Date.now(), starts: [] });
      await whois.handler({ domain: "example.com" }).catch(() => null);
      const asked = world.starts.filter((e) => e.kind === "fetch" && e.what === "data.iana.org").length;
      ok(staleCut.started.some((e) => e.what === "data.iana.org") && asked === 1, `the next run asks for the list again instead of backing off for ten minutes (${asked} request after the cut)`);
    } finally { Date.now = realNow; }
  }

  // 9. The handlers that wait on a timer of their own, and the worker pools: each ends at the
  //    ceiling with its 504, starts nothing past it, and a run with no ceiling is untouched.
  {
    const env = { OPENAI_API_KEY: "sk-test-not-used", OPENROUTER_API_KEY: "or-test-not-used" };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    const bySlug = async (file) => Object.values(await import(`../src/tools/${file}`)).filter(Array.isArray).flat().filter((d) => d && typeof d.handler === "function");
    const defs = [...await bySlug("llm-gateway-kit.js"), ...await bySlug("moderate-kit.js"), ...await bySlug("embed-kit.js"), ...await bySlug("llm-kit.js")];
    const cases = [["v1-rerank", { query: "cats", documents: ["a", "b"], cache: false }], ["v1-embeddings", { input: "cats", cache: false }], ["moderate", { text: "hello" }], ["embed", { text: "hello" }], ["llm", { messages: [{ role: "user", content: "hi" }], prompt: "hi" }]];
    const bad = [];
    for (const [slug, input] of cases) {
      const def = defs.find((d) => d.slug === slug) || defs.find((d) => d.slug?.startsWith(slug));
      if (!def) { bad.push(`${slug}: no such tool`); continue; }
      const r = await drive(def, input, { ceilingMs: CEILING, dnsMs: 0, upstream: "stall" });
      const calls = r.started.filter((e) => e.kind === "fetch");
      if (r.endedMs > CEILING + 250 || r.out.error?.statusCode !== 504 || !calls.length || calls.some((e) => e.endedAt === null || e.endedAt > CEILING + 150)) bad.push(`${slug}: ${describe(r)} ${r.out.error?.message || ""}`);
    }
    ok(bad.length === 0, `rerank, embeddings, moderation, embed and the LLM proxy end their upstream call at the ceiling, as a 504 (${bad.join(" | ") || `${cases.length} of ${cases.length}`})`);

    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "run-ceiling-"));
    const deaf = join(dir, "deaf-worker.mjs");
    writeFileSync(deaf, 'import { parentPort } from "node:worker_threads"; parentPort.on("message", () => {});');
    const [office, image, html] = await Promise.all(["office-pool.js", "image-pool.js", "html-pool.js"].map((f) => import(`../src/tools/${f}`)));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const pools = [["office", office.__setOfficeWorkerForTest, () => office.runOfficeOp("xlsx", {}), office.officePoolState], ["image", image.__setImageWorkerForTest, () => image.runImageOffThread({ op: "resize", buffer: png }), image.imagePoolState], ["html", html.__setHtmlWorkerForTest, () => html.runHtml("x", {}), html.htmlPoolState]];
    const wrong = [];
    for (const [name, setWorker, start, state] of pools) {
      setWorker(deaf);
      const t0 = Date.now();
      // Three at once over two workers: two run, one waits.
      const ends = await withRunCeiling(250, () => Promise.all([0, 1, 2].map(() => start().then(() => "answered", (e) => `${e.statusCode}${e.ceilingCut ? "c" : ""}@${Date.now() - t0}`))));
      const late = await withRunCeiling(20, async () => { await wait(60); return start().then(() => "answered", (e) => e.statusCode); });
      const s = state();
      setWorker(null);
      if (!ends.every((e) => /^504c@/.test(e) && Number(e.split("@")[1]) < 700) || late !== 504 || s.busy !== 0 || (s.waiting ?? s.queued) !== 0) wrong.push(`${name}: ${ends.join(",")} late ${late} ${JSON.stringify(s)}`);
    }
    rmSync(dir, { recursive: true, force: true });
    ok(wrong.length === 0, `a job in the office, image and HTML pools ends at the ceiling, running or waiting, and its place and thread are freed (${wrong.join(" | ") || "3 of 3"})`);
    const { CRAWL_TOOLS } = await import("../src/tools/crawl-kit.js");
    const crawl = CRAWL_TOOLS.find((d) => d.slug === "site-crawl");
    const stalling = globalThis.fetch;
    let pageStarts = [];
    globalThis.fetch = async (u, o) => { pageStarts.push(Date.now() - world.t0); await new Promise((res, rej) => { const tm = setTimeout(res, 300); o?.signal?.addEventListener("abort", () => { clearTimeout(tm); rej(o.signal.reason); }); }); return new Response(/robots/.test(String(u)) ? "User-agent: *\nAllow: /" : `<html><title>p</title><body><p>hello page</p>${Array.from({ length: 15 }, (_, i) => `<a href="/p${i}">x</a>`).join("")}</body></html>`, { headers: { "content-type": "text/html" } }); };
    world.dnsMs = 0; world.t0 = Date.now();
    const got = await withRunCeiling(3000, () => crawl.handler({ url: "http://93.184.216.34/", limit: 20 })).then((r) => r, (e) => e);
    const took = Date.now() - world.t0;
    globalThis.fetch = stalling;
    ok(took < 3000 && got.pages?.length >= 1 && got.truncated === true && pageStarts.every((at) => at < 3000), `site-crawl answers inside the ceiling with the pages read by then (${took} ms, ${got.pages?.length ?? got.message} pages)`);
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }

  // 10. Every other fixed timer in the kits: an upstream call's AbortSignal.timeout is held to the ceiling.
  {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../src/tools/", import.meta.url);
    // file -> how many are not capped there, and why none outlasts a window.
    const KEPT = {
      "llm-gateway-kit.js": [3, "the direct attempt and speech take the payment window's timeout; the balance read is not a paid route's"],
      "openai-upstream.js": [2, "both take postOpenAi's timeout, capped there"],
      "decide-kit.js": [1, "the planner's timeout is taken from the payment's budget"],
      "stt-kit.js": [1, "its timeout is taken from the payment window"],
    };
    const open = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".js"))) {
      const n = readFileSync(new URL(f, dir), "utf8").split("\n").filter((l) => !/^\s*(?:\/\/|\*)/.test(l)).reduce((a, l) => a + (l.match(/AbortSignal\.timeout\((?!capByCeiling\()/g) || []).length, 0);
      if (n !== (KEPT[f]?.[0] || 0)) open.push(`${f}: ${n}`);
    }
    ok(open.length === 0, `every other upstream timer in src/tools is capped by the run's ceiling: wrap it in capByCeiling, or add it to KEPT with the reason (${open.join(", ") || "none open"})`);
  }
} finally {
  globalThis.fetch = realFetch;
  tls.connect = realConnect;
  R.reverse = realReverse;
  R.resolve = realResolve;
  R.cancel = realCancel;
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
