// One caller cannot spend a registry's RDAP day for every buyer. The day
// (src/tools/rdap-registry-limits.js) is shared by whois and
// domain-availability across callers; each caller key (its signed key and its
// client address, an IPv6 one as its /64: src/dispatch-caller.js) takes at most
// CALLER_DAY_SHARE of it and is then answered a 429, while every other caller
// is served and counted as before. whois answers a name the registry does not
// hold as a 200 (registered false), a paid answer like domain-availability's,
// not a free 404.
//
// Offline (limits, handler) and over HTTP on a FREE_MODE boot with the
// registry stubbed in process (scripts/lib/rdap-registry-stub-preload.js).
//
//   node scripts/test-rdap-caller-share.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";

const { createRegistryLimits, registryCallerDailyMax, CALLER_DAY_SHARE } = await import("../src/tools/rdap-registry-limits.js");
const { runAsCallerOf } = await import("../src/dispatch-caller.js");
const { KIT, whoisNotFoundAnswerOf } = await import("../src/tools/kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
const reqOf = (ip) => ({ ip, headers: {} });
const as = (ip, fn) => runAsCallerOf(reqOf(ip), fn);

// ---- the share ----
ok(registryCallerDailyMax(1000) === Math.floor(1000 * CALLER_DAY_SHARE) && registryCallerDailyMax(3) === 1 && registryCallerDailyMax(null) === null, "a caller's share is a tenth of the day, at least one, none when the day is lifted");

// ---- one caller cannot exhaust the day (the finding, offline) ----
{
  const lim = createRegistryLimits({ paceMs: 0, dailyMax: 20 });
  const H = "rdap.share.test";
  let admitted = 0, refused429 = 0, other = 0;
  for (let k = 0; k < 20; k++) {
    const e = await errOf(as("203.0.113.7", () => lim.admit(H)));
    if (!e) admitted++; else if (e.statusCode === 429 && e.attribution === "ours" && e.retryAfter > 0 && !e.capRefusal) refused429++; else other++;
  }
  ok(admitted === 2 && refused429 === 18 && other === 0, `one caller's 20 lookups: its share (2) is sent, the rest answer our own 429 (${admitted} sent, ${refused429} refused, ${other} other)`);
  ok(lim._count(H) === 2, `a refused lookup takes no place in the registry's day (${lim._count(H)})`);
  // Control: another caller is served and its lookup counts.
  const e = await errOf(as("198.51.100.9", () => lim.admit(H)));
  ok(!e && lim._count(H) === 3 && lim._callerCount(H, "ip:198.51.100.9") === 1, `control: another caller is served and its lookup counts in the day (${e?.statusCode ?? "sent"}, day ${lim._count(H)})`);
  // The same address under a signed key is the same caller (every key counts).
  const viaKey = await errOf(runAsCallerOf({ ip: "203.0.113.7", headers: {}, creditsKeyId: "k1" }, () => lim.admit(H)));
  ok(viaKey?.statusCode === 429, "the same address with a credits key is still held to the address's share");
  // One credits key from a fresh address is held too, once the key took its share.
  await runAsCallerOf({ ip: "192.0.2.1", headers: {}, creditsKeyId: "k2" }, () => lim.admit(H));
  await runAsCallerOf({ ip: "192.0.2.2", headers: {}, creditsKeyId: "k2" }, () => lim.admit(H));
  const keyAgain = await errOf(runAsCallerOf({ ip: "192.0.2.3", headers: {}, creditsKeyId: "k2" }, () => lim.admit(H)));
  ok(keyAgain?.statusCode === 429, "one credits key from three addresses is one caller");
  // IPv6: two addresses of one /64 are one caller; another /64 is not.
  const v6 = createRegistryLimits({ paceMs: 0, dailyMax: 20 });
  await as("2001:db8:1:1::1", () => v6.admit(H));
  await as("2001:db8:1:1::2", () => v6.admit(H));
  const same64 = await errOf(as("2001:db8:1:1::ffff", () => v6.admit(H)));
  const other64 = await errOf(as("2001:db8:1:2::1", () => v6.admit(H)));
  ok(same64?.statusCode === 429 && !other64, `an IPv6 /64 is one caller (${same64?.statusCode}); the next /64 is served (${other64?.statusCode ?? "sent"})`);
  // The day itself still ends every caller's lookups.
  const day = createRegistryLimits({ paceMs: 0, dailyMax: 10 });
  for (let k = 0; k < 10; k++) await as(`198.18.0.${k + 1}`, () => day.admit(H));
  const past = await errOf(as("198.18.1.1", () => day.admit(H)));
  ok(past?.statusCode === 503 && past.registryDailyLimit === true, `past the day a fresh caller is answered the day's 503 (${past?.statusCode})`);
  // A paced refusal (nothing sent) gives the caller's place back.
  const paced = createRegistryLimits({ paceMs: 60_000, dailyMax: 20 });
  await as("203.0.113.50", () => paced.admit(H));
  const pe = await errOf(as("203.0.113.50", () => paced.admit(H)));
  ok(pe?.statusCode === 503 && paced._callerCount(H, "ip:203.0.113.50") === 1 && paced._count(H) === 1, `a paced refusal gives back its place in the day and the share (${paced._callerCount(H, "ip:203.0.113.50")})`);
  // Our own calls outside any request are held to the day alone.
  const own = createRegistryLimits({ paceMs: 0, dailyMax: 5 });
  let ownSent = 0;
  for (let k = 0; k < 5; k++) if (!(await errOf(own.admit(H)))) ownSent++;
  ok(ownSent === 5, `a call outside any request (the in-process key) is no caller: held to the day only (${ownSent})`);
  // A lifted day (off) has no share either.
  const lifted = createRegistryLimits({ paceMs: 0, dailyMax: null });
  let liftedSent = 0;
  for (let k = 0; k < 5; k++) if (!(await errOf(as("203.0.113.9", () => lifted.admit(H))))) liftedSent++;
  ok(liftedSent === 5, "a lifted day (off) holds no caller to a share");
}

// ---- whois: a name the registry does not hold is an answer ----
{
  const tool = KIT.find((t) => t.slug === "whois");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    const json = (status, body, type = "application/rdap+json") => new Response(JSON.stringify(body), { status, headers: { "content-type": type } });
    if (u.host === "data.iana.org") return json(200, { services: [[["test"], ["https://rdap.whois.test/"]]] }, "application/json");
    if (u.host === "rdap.whois.test") return u.pathname === "/domain/taken.test" ? json(200, { objectClassName: "domain", ldhName: "taken.test" }) : json(404, { errorCode: 404 });
    if (u.host === "rdap.org") return json(404, { errorCode: 404 });
    throw new Error(`unexpected fetch ${u.host}`);
  };
  try {
    const a = await as("203.0.113.70", () => tool.handler({ domain: "free-name.test" }));
    const shape = Object.keys(whoisNotFoundAnswerOf("x.test")).join();
    ok(a.registered === false && a.ageDays === null && a.registrar === null && a.source === "RDAP" && Object.keys(a).join() === shape, `an unregistered name answers 200 registered false in the whois shape (${a.registered})`);
    ok(Object.keys(a).join() === Object.keys((await as("203.0.113.70", () => tool.handler({ domain: "taken.test" })))).join(), "the not-registered answer has the registered answer's keys");
    const under = await as("203.0.113.71", () => tool.handler({ domain: "www.free-name.test" }));
    ok(under.registered === null && /registrable domain/.test(under.note), "a longer name the registry does not hold reads null (it may be a name under a registration)");
    const noReg = await errOf(as("203.0.113.72", () => tool.handler({ domain: "name.zzunknowntld" })));
    ok(noReg?.statusCode === 404, `a TLD no registry answers for (the redirector's own 404) stays a 404 (${noReg?.statusCode})`);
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
    for (let k = 0; k < 20; k++) { const r = await post("/api/whois", { domain: `unregistered-${k}-zz.com` }, "203.0.113.7"); const b = await r.json().catch(() => ({})); att.push(r.status === 200 ? `200:${b.registered}` : String(r.status)); }
    const counts = att.reduce((m, s) => ((m[s] = (m[s] || 0) + 1), m), {});
    ok(counts["200:false"] === 2 && counts["429"] === 18, `one caller's 20 whois calls on unregistered names: its share answers 200 registered false, the rest 429 (${JSON.stringify(counts)})`);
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
