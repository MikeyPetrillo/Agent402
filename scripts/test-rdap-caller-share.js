// One caller cannot spend a registry's RDAP day for every buyer, and a heavy
// buyer is never refused while the day has room. The day
// (src/tools/rdap-registry-limits.js) is shared by whois and
// domain-availability across callers; below its contention point
// (CONTENTION_SHARES) nobody is refused for its share, and past it each caller
// key (its signed key and its client address, an IPv6 one as its /64:
// src/dispatch-caller.js) takes at most its part of the reserve left and is
// then answered a 429, while every other caller is served and counted. whois
// still answers a name the registry does not hold as its uncharged 404.
//
// Offline (limits, handler) and over HTTP on a FREE_MODE boot with the
// registry stubbed in process (scripts/lib/rdap-registry-stub-preload.js).
//
//   node scripts/test-rdap-caller-share.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";

const { createRegistryLimits, registryContentionPoint, registryCallerReserveMax, CONTENTION_SHARES } = await import("../src/tools/rdap-registry-limits.js");
const { runAsCallerOf } = await import("../src/dispatch-caller.js");
const { KIT } = await import("../src/tools/kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
const as = (ip, fn, extra = {}) => runAsCallerOf({ ip, headers: {}, ...extra }, fn);
const H = "rdap.share.test";

// ---- the thresholds ----
ok(CONTENTION_SHARES.contentionAt === 0.8 && registryContentionPoint(1000) === 800 && registryCallerReserveMax(1000) === 20 && registryCallerReserveMax(20) === 1 && registryCallerReserveMax(null) === null, "contention at 80% of the day; past it a caller gets a tenth of the reserve, at least one; none when the day is lifted");

// ---- a heavy buyer is served while the day has room ----
{
  const lim = createRegistryLimits({ paceMs: 0, dailyMax: 100 });
  let sent = 0;
  for (let k = 0; k < 80; k++) if (!(await errOf(as("203.0.113.7", () => lim.admit(H))))) sent++;
  ok(sent === 80, `one heavy buyer is served for every lookup up to the contention point, far past a tenth of the day (${sent} of 80)`);
  // Past it, the same caller gets its part of the reserve, then 429.
  let more = 0, e429 = null;
  for (let k = 0; k < 5; k++) { const e = await errOf(as("203.0.113.7", () => lim.admit(H))); if (!e) more++; else e429 = e; }
  ok(more === registryCallerReserveMax(100) && e429?.statusCode === 429 && e429.attribution === "ours" && e429.retryAfter > 0 && !e429.capRefusal, `past the contention point it gets its part of the reserve (${more}), then our own 429 (${e429?.statusCode})`);
  // A second caller is still served after the heavy one reached the threshold.
  const e2 = await errOf(as("198.51.100.9", () => lim.admit(H)));
  ok(!e2 && lim._count(H) === 80 + registryCallerReserveMax(100) + 1, `control: a second caller is served after the heavy one reached the threshold, and its lookup counts (${e2?.statusCode ?? "sent"}, day ${lim._count(H)})`);
}

// ---- one caller cannot exhaust the day (Snare's scenario, distinct callers) ----
{
  const lim = createRegistryLimits({ paceMs: 0, dailyMax: 1000 });
  let sent = 0, refused = 0;
  for (let k = 0; k < 1000; k++) { const e = await errOf(as("203.0.113.7", () => lim.admit(H))); if (!e) sent++; else if (e.statusCode === 429) refused++; }
  ok(sent === 820 && refused === 180, `one caller's 1000 lookups: 800 to the contention point plus its part (20), 180 refused (${sent}, ${refused})`);
  const v = await errOf(as("198.51.100.9", () => lim.admit(H)));
  const w = await errOf(as("198.51.100.10", () => lim.admit(H)));
  ok(!v && !w && lim._count(H) === 822, `other callers are served (${v?.statusCode ?? "sent"}, ${w?.statusCode ?? "sent"}); the day has room left (${lim._count(H)})`);
  // Every key counts: the attacker's address under a credits key is still held.
  ok((await errOf(as("203.0.113.7", () => lim.admit(H), { creditsKeyId: "k1" })))?.statusCode === 429, "the same address with a credits key is still held to its part");
  // One credits key from fresh addresses is one caller.
  for (let k = 0; k < 20; k++) await as(`192.0.2.${k + 1}`, () => lim.admit(H), { creditsKeyId: "k2" });
  ok((await errOf(as("192.0.2.99", () => lim.admit(H), { creditsKeyId: "k2" })))?.statusCode === 429, "one credits key from many addresses is one caller");
  // IPv6: two addresses of one /64 are one caller; another /64 is not.
  for (let k = 0; k < 20; k++) await as(`2001:db8:1:1::${k + 1}`, () => lim.admit(H));
  const same64 = await errOf(as("2001:db8:1:1::ffff", () => lim.admit(H)));
  const other64 = await errOf(as("2001:db8:1:2::1", () => lim.admit(H)));
  ok(same64?.statusCode === 429 && !other64, `an IPv6 /64 is one caller (${same64?.statusCode}); the next /64 is served (${other64?.statusCode ?? "sent"})`);
}

// ---- the day, pacing, our own calls, a lifted day ----
{
  const day = createRegistryLimits({ paceMs: 0, dailyMax: 10 });
  for (let k = 0; k < 10; k++) await as(`198.18.0.${k + 1}`, () => day.admit(H));
  const past = await errOf(as("198.18.1.1", () => day.admit(H)));
  ok(past?.statusCode === 503 && past.registryDailyLimit === true, `past the day a fresh caller is answered the day's 503 (${past?.statusCode})`);
  const pl = createRegistryLimits({ paceMs: 50_000, dailyMax: 5 });
  await as("203.0.113.40", () => pl.admit("a.test"));
  const pe = await errOf(as("203.0.113.40", () => pl.admit("a.test")));
  ok(pe?.statusCode === 503 && pl._count("a.test") === 1, `a paced refusal gives back its place in the day (${pl._count("a.test")})`);
  const own = createRegistryLimits({ paceMs: 0, dailyMax: 5 });
  let ownSent = 0;
  for (let k = 0; k < 5; k++) if (!(await errOf(own.admit(H)))) ownSent++;
  ok(ownSent === 5, `a call outside any request (the in-process key) is no caller: held to the day only (${ownSent})`);
  const lifted = createRegistryLimits({ paceMs: 0, dailyMax: null });
  let liftedSent = 0;
  for (let k = 0; k < 50; k++) if (!(await errOf(as("203.0.113.9", () => lifted.admit(H))))) liftedSent++;
  ok(liftedSent === 50, "a lifted day (off) holds no caller to a share");
}

// ---- whois: a name the registry does not hold is still its uncharged 404 ----
{
  const tool = KIT.find((t) => t.slug === "whois");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    const json = (status, body, type = "application/rdap+json") => new Response(JSON.stringify(body), { status, headers: { "content-type": type } });
    if (u.host === "data.iana.org") return json(200, { services: [[["test"], ["https://rdap.whois.test/"]]] }, "application/json");
    if (u.host === "rdap.whois.test") return json(404, { errorCode: 404 });
    throw new Error(`unexpected fetch ${u.host}`);
  };
  try {
    const e = await errOf(as("203.0.113.70", () => tool.handler({ domain: "free-name.test" })));
    ok(e?.statusCode === 404, `an unregistered name is still whois's 404 (${e?.statusCode})`);
  } finally { globalThis.fetch = realFetch; }
}

// ---- over HTTP: the finding's scenario (scaled day) ----
{
  const srv = await bootServer({
    stores: "rdap-caller-share",
    args: ["--import", "./scripts/lib/rdap-registry-stub-preload.js"],
    env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "true", RDAP_REGISTRY_DAILY_MAX: "20", X402_SYNC_ON_START: "false", X402_PAYWALL_PROBES_PER_CYCLE: "0" },
  });
  try {
    const post = (path, body, ip) => fetch(srv.url + path, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });
    const att = [];
    for (let k = 0; k < 20; k++) { const r = await post("/api/whois", { domain: `unregistered-${k}-zz.com` }, "203.0.113.7"); await r.text(); att.push(String(r.status)); }
    const counts = att.reduce((m, s) => ((m[s] = (m[s] || 0) + 1), m), {});
    ok(counts["404"] === 17 && counts["429"] === 3, `one caller's 20 whois calls on unregistered names (day scaled to 20): 16 to the contention point plus its part answer 404, the rest 429 (${JSON.stringify(counts)})`);
    const v = await post("/api/domain-availability", { domain: "victim-new-brand.com" }, "198.51.100.9");
    const vb = await v.json().catch(() => ({}));
    ok(v.status === 200 && vb.registered === false, `another caller's domain-availability on the same registry is served (${v.status} ${vb.registered})`);
    const w = await post("/api/whois", { domain: "example.com" }, "198.51.100.10");
    const wb = await w.json().catch(() => ({}));
    ok(w.status === 200 && wb.registered === true, `another caller's whois is served (${w.status} ${wb.registered})`);
  } finally { await srv.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
