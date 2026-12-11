// One caller cannot spend a registry's RDAP day for every buyer, and a heavy
// buyer is never refused while the day has room. The day
// (src/tools/rdap-registry-limits.js) is shared by whois and
// domain-availability across callers; below its contention point
// (CONTENTION_SHARES) nobody is refused for its share, and past it each caller
// key (its signed key and its client address, an IPv6 one as its /64, and
// that address's wider networks: an IPv6 /56 and /48, an IPv4 /24;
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

const { createRegistryLimits, registryContentionPoint, registryCallerReserveMax, registryLastPart, registryLastPartUnsigned, isSignedCallerKey, CONTENTION_SHARES, SIGNED_NET_PARTS, registryKeyReserveMax } = await import("../src/tools/rdap-registry-limits.js");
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
  // A signed key is judged with the address it comes from, never the wider
  // network: one address holding several keys (wallets, credits keys) takes
  // one part of the reserve, and a signed caller behind a busy neighbor in the
  // same /24 is served.
  const again = await errOf(as("203.0.113.7", () => lim.admit(H), { creditsKeyId: "k1" }));
  ok(again?.statusCode === 429, `the same address under a credits key of its own is still held to that address's part (${again?.statusCode ?? "sent"})`);
  ok(!(await errOf(as("203.0.113.8", () => lim.admit(H), { creditsKeyId: "k-neighbor" }))), "a signed caller at a neighbor address in the same /24 is served");
  // One credits key from fresh addresses is one caller.
  for (let k = 0; k < 20; k++) await as(`192.0.2.${k + 1}`, () => lim.admit(H), { creditsKeyId: "k2" });
  ok((await errOf(as("192.0.2.99", () => lim.admit(H), { creditsKeyId: "k2" })))?.statusCode === 429, "one credits key from many addresses is one caller");
  // IPv6: two addresses of one /64 are one caller; so are the /64s of its
  // /56 and the /56s of its /48 (networkGroupKeys); another /48 is not.
  for (let k = 0; k < 20; k++) await as(`2001:db8:1:1::${k + 1}`, () => lim.admit(H));
  const same64 = await errOf(as("2001:db8:1:1::ffff", () => lim.admit(H)));
  const other64 = await errOf(as("2001:db8:1:2::1", () => lim.admit(H)));
  const other56 = await errOf(as("2001:db8:1:ff00::1", () => lim.admit(H)));
  const other48 = await errOf(as("2001:db8:2:1::1", () => lim.admit(H)));
  ok(same64?.statusCode === 429 && other64?.statusCode === 429 && other56?.statusCode === 429 && !other48, `an IPv6 /64 is one caller (${same64?.statusCode}), as are the other /64s of its /56 (${other64?.statusCode}) and the other /56s of its /48 (${other56?.statusCode}); another /48 is served (${other48?.statusCode ?? "sent"})`);
}

// ---- Snare 2.28.0 (04d): one delegation spread over many addresses takes one part ----
// Past the contention point a caller's part is counted under its /64, its /56
// and its /48 (an IPv4 address: itself and its /24), so the /64s of one /56
// cannot each take a part and spend the day; every other network is served.
{
  const lim = createRegistryLimits({ paceMs: 0, dailyMax: 1000 });
  const part = registryCallerReserveMax(1000);
  let sent = 0;
  for (let k = 0; k < 800; k++) if (!(await errOf(as("2001:db8:4400:ab00::1", () => lim.admit(H))))) sent++;
  ok(sent === 800 && lim._count(H) === registryContentionPoint(1000), `below the contention point one /64 is served for every lookup (${sent})`);
  const st = {};
  for (let s = 0; s < 256; s++) {
    const ip = `2001:db8:4400:ab${s.toString(16).padStart(2, "0")}::1`;
    for (let k = 0; k < 25; k++) { const e = await errOf(as(ip, () => lim.admit(H))); const c = e ? e.statusCode : 200; st[c] = (st[c] || 0) + 1; if (e) break; }
  }
  ok(st[200] === part && st[503] === undefined && lim._count(H) === 800 + part, `the 256 /64s of one /56 take one part of the reserve between them (${JSON.stringify(st)}, day ${lim._count(H)})`);
  let s48 = 0;
  for (let i = 1; i < 256; i++) if (!(await errOf(as(`2001:db8:4400:${(i << 8).toString(16)}::1`, () => lim.admit(H))))) s48++;
  ok(s48 === 0, `the other /56s of its /48 are held to the same part (${s48} sent)`);
  const v = await errOf(as("198.51.100.9", () => lim.admit(H)));
  const w = await errOf(as("2001:db8:77:1::5", () => lim.admit(H)));
  ok(!v && !w && lim._count(H) === 800 + part + 2, `control: an IPv4 caller and another /48 are served (${v?.statusCode ?? "sent"}, ${w?.statusCode ?? "sent"})`);
  // IPv4: the addresses of one /24 share a part; the next /24 does not.
  let s24 = 0;
  for (let k = 1; k <= 40; k++) if (!(await errOf(as(`203.0.113.${k}`, () => lim.admit(H))))) s24++;
  const next24 = await errOf(as("203.0.114.1", () => lim.admit(H)));
  ok(s24 === part && !next24, `the addresses of one IPv4 /24 take one part between them (${s24}); the next /24 is served (${next24?.statusCode ?? "sent"})`);
  // A signed key from a fresh network is its own caller, and still held to its own part.
  const keyed = await errOf(as("192.0.2.200", () => lim.admit(H), { creditsKeyId: "k9" }));
  ok(!keyed, `control: a credits key from a fresh network is served (${keyed?.statusCode ?? "sent"})`);
}

// ---- Snare 2.28.0 final (LOW, regression): a signed key is judged by itself alone ----
// A neighbor in the same IPv4 /24 or IPv6 /48 spends to the contention point
// and its network's part; a credits key (or signed payer) behind that network
// that made no lookup is still served, and is held to its own part only.
{
  ok(isSignedCallerKey("payer:0xabc") && isSignedCallerKey("credits:k") && isSignedCallerKey("tempo:0xabc") && !isSignedCallerKey("ip:198.18.0.1") && !isSignedCallerKey("net:198.18.0.0/24") && !isSignedCallerKey("anonymous"), "signed keys are the payer, credits and Tempo keys; addresses, networks and the anonymous key are not");
  for (const [neighbor, buyer, label] of [["198.18.0.10", "198.18.0.200", "IPv4 /24"], ["2001:db8:4400:ab00::1", "2001:db8:4400:7700::9", "IPv6 /48"]]) {
    const lim = createRegistryLimits({ paceMs: 0, dailyMax: 1000 });
    let sent = 0;
    for (let k = 0; k < 900; k++) if (!(await errOf(as(neighbor, () => lim.admit(H))))) sent++;
    const plainNeighbor = await errOf(as(buyer, () => lim.admit(H)));
    const keyed = await errOf(as(buyer, () => lim.admit(H), { creditsKeyId: "honestbuyerkey01" }));
    const payer = await errOf(as(buyer, () => lim.admit(H), { creditsKeyId: "honestbuyerkey02" }));
    ok(sent === 820 && plainNeighbor?.statusCode === 429 && !keyed && !payer, `${label}: past a neighbor's part, an unsigned address of its network is held (${plainNeighbor?.statusCode}) and a credits key there is judged by itself and served (${keyed?.statusCode ?? "sent"}, ${payer?.statusCode ?? "sent"})`);
    // The signed key is still held to its own part, from any address.
    let mine = 0, last = null;
    for (let k = 0; k < 30; k++) { const e = await errOf(as(`192.0.2.${k + 1}`, () => lim.admit(H), { creditsKeyId: "honestbuyerkey01" })); if (!e) mine++; else { last = e; break; } }
    ok(mine === registryCallerReserveMax(1000) - 1 && last?.statusCode === 429, `${label}: the signed key is held to its own part from any address (${mine + 1} lookups, then ${last?.statusCode})`);
  }
}

// ---- Snare 2.28.1 round 2 (LOW): one signed caller never shuts its range ----
// Past the contention point, one address spends its own part with several
// wallets; another signed buyer in the same /24 (or /48) is still served,
// because a signed network holds SIGNED_NET_PARTS parts. Control: a second
// and third caller in the range fill the network's parts, and a fourth is held.
{
  ok(SIGNED_NET_PARTS === 3 && registryKeyReserveMax("signed-net:198.19.5.0/24", 1000) === 3 * registryCallerReserveMax(1000) && registryKeyReserveMax("net:198.19.5.0/24", 1000) === registryCallerReserveMax(1000) && registryKeyReserveMax("payer:0xabc", 1000) === registryCallerReserveMax(1000) && registryKeyReserveMax("signed-net:x", null) === null, "a signed network key holds three parts; every other key one part");
  for (const [addrOf, label] of [[(n) => `198.19.5.${n}`, "IPv4 /24"], [(n) => `2001:db8:9:${n.toString(16)}::5`, "IPv6 /48"]]) {
    const lim = createRegistryLimits({ paceMs: 0, dailyMax: 1000 });
    for (let k = 0; k < 800; k++) await errOf(as(`10.${k % 200}.${k % 250}.1`, () => lim.admit(H), { creditsKeyId: `filler${k}aaaaaaaaa` }));
    let first = 0;
    for (const w of ["a", "b", "c"]) for (let j = 0; j < 40; j++) { if (await errOf(as(addrOf(7), () => lim.admit(H), { creditsKeyId: `attacker${w}aaaaaaaa` }))) break; first++; }
    const neighbor = await errOf(as(addrOf(200), () => lim.admit(H), { creditsKeyId: "neighborbuyeraaa" }));
    ok(first === registryCallerReserveMax(1000) && !neighbor, `${label}: one address's wallets take its one part (${first}); a signed neighbor in the range is served (${neighbor?.statusCode ?? "sent"})`);
    // Control: more callers in the range meet the network's bound.
    let more = 0, held = null;
    for (let n = 20; n < 30 && !held; n++) for (let j = 0; j < 40; j++) { const e = await errOf(as(addrOf(n), () => lim.admit(H), { creditsKeyId: `range${n}aaaaaaaaa` })); if (e) { if (j === 0) held = e; break; } more++; }
    ok(first + 1 + more === SIGNED_NET_PARTS * registryCallerReserveMax(1000) && held?.statusCode === 429, `${label}: control: callers in the range together take ${SIGNED_NET_PARTS} parts (${first + 1 + more}), then a new one is held (${held?.statusCode})`);
  }
}

// ---- Snare 2.28.0 final (MEDIUM): ten IPv4 /24s cannot spend the day ----
// ---- Snare 2.28.1 final (MEDIUM, regression): signed calls keep their networks ----
// One operator with one IPv6 /48 sends ten payer wallets, each from its own
// /64: past the contention point they share SIGNED_NET_PARTS parts of the
// reserve (the /48 counted among signed calls), and another buyer is still served. The same
// for wallets across one IPv4 /24. A signed key behind a busy unsigned
// neighbor is still served (the test above), and wallets on other networks
// each take their own part.
{
  for (const [addrOf, label] of [[(w) => `2001:db8:7:${(w + 1).toString(16)}::5`, "IPv6 /48"], [(w) => `198.19.4.${w + 1}`, "IPv4 /24"]]) {
    const lim = createRegistryLimits({ paceMs: 0, dailyMax: 1000 });
    for (let k = 0; k < 800; k++) await errOf(as(`10.${k % 200}.${k % 250}.1`, () => lim.admit(H), { creditsKeyId: `filler${k}aaaaaaaaa` }));
    let took = 0;
    for (let w = 0; w < 10; w++) for (let j = 0; j < 40; j++) { if (await errOf(as(addrOf(w), () => lim.admit(H), { creditsKeyId: `wallet${w}aaaaaaaaaa` }))) break; took++; }
    const other = await errOf(as("192.0.2.55", () => lim.admit(H), { creditsKeyId: "otherbuyeraaaaaa" }));
    ok(took === SIGNED_NET_PARTS * registryCallerReserveMax(1000) && !other, `${label}: ten signed wallets across one network take ${SIGNED_NET_PARTS} parts between them (${took} of ${SIGNED_NET_PARTS * registryCallerReserveMax(1000)}); another buyer is served (${other?.statusCode ?? "sent"})`);
  }
  // Control: ten signed wallets on ten different /48s each take their own part.
  const lim = createRegistryLimits({ paceMs: 0, dailyMax: 1000 });
  for (let k = 0; k < 800; k++) await errOf(as(`10.${k % 200}.${k % 250}.1`, () => lim.admit(H), { creditsKeyId: `filler${k}aaaaaaaaa` }));
  let spread = 0;
  for (let w = 0; w < 3; w++) for (let j = 0; j < 40; j++) { if (await errOf(as(`2001:db8:${(w + 0x10).toString(16)}:1::5`, () => lim.admit(H), { creditsKeyId: `wallet${w}aaaaaaaaaa` }))) break; spread++; }
  ok(spread === 3 * registryCallerReserveMax(1000), `control: signed wallets on different /48s each take their own part (${spread})`);
}

// The last part of the day is held: an unsigned network that already made a
// lookup today takes none of it, unsigned newcomers take at most half of it,
// and the rest is kept for signed callers.
{
  ok(registryLastPart(1000) === 20 && registryLastPartUnsigned(1000) === 10 && registryLastPart(20) === 1 && registryLastPartUnsigned(20) === 1 && registryLastPart(null) === null, "the last part is one caller's part; unsigned newcomers take at most half of it, rounded up");
  const lim = createRegistryLimits({ paceMs: 0, dailyMax: 1000 });
  const att = {};
  for (let n = 0; n < 10; n++) {
    for (let k = 0; k < 1000; k++) { const e = await errOf(as(`198.18.${n}.10`, () => lim.admit(H))); const c = e ? e.statusCode : 200; att[c] = (att[c] || 0) + 1; if (e) break; }
  }
  ok(lim._count(H) < 1000 - registryLastPartUnsigned(1000) && att[503] === undefined, `ten IPv4 /24s, each until refused, leave the day unspent (day ${lim._count(H)} of 1000; ${JSON.stringify(att)})`);
  const v = await errOf(as("203.0.113.50", () => lim.admit(H)));
  const c = await errOf(as("203.0.113.51", () => lim.admit(H), { creditsKeyId: "victimkey0001" }));
  ok(!v && !c, `after them an unsigned newcomer (${v?.statusCode ?? "sent"}) and a credits key (${c?.statusCode ?? "sent"}) are both served`);
  // Fresh /24s, one lookup each, take only the unsigned half of the last part.
  let fresh = 0;
  for (let n = 0; n < 60; n++) if (!(await errOf(as(`198.19.${n}.10`, () => lim.admit(H))))) fresh++;
  const freshAgain = await errOf(as("198.19.0.10", () => lim.admit(H)));
  // The last part began at 980: unsigned newcomers hold 10 of its 20, the credits key above 1.
  ok(lim._count(H) === 1000 - registryLastPart(1000) + registryLastPartUnsigned(1000) + 1 && freshAgain?.statusCode === 429, `fresh /24s take only the unsigned half of the last part (${fresh} more; day ${lim._count(H)}; a repeat ${freshAgain?.statusCode})`);
  let signed = 0;
  for (let k = 0; k < 20; k++) if (!(await errOf(as("203.0.113.60", () => lim.admit(H), { creditsKeyId: `signed${k}aaaaaaaa` })))) signed++;
  const after = await errOf(as("203.0.113.61", () => lim.admit(H), { creditsKeyId: "signedlastaaaaaa" }));
  ok(signed === registryLastPart(1000) - registryLastPartUnsigned(1000) - 1 && after?.statusCode === 503, `the kept half serves signed callers (${signed}) up to the day's own limit (${after?.statusCode})`);
}

// ---- the day, pacing, our own calls, a lifted day ----
{
  const day = createRegistryLimits({ paceMs: 0, dailyMax: 10 });
  for (let k = 0; k < 10; k++) await as(`198.18.${k}.1`, () => day.admit(H));
  const past = await errOf(as("198.19.0.1", () => day.admit(H)));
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
    const w = await post("/api/whois", { domain: "example.com" }, "192.0.2.10");
    const wb = await w.json().catch(() => ({}));
    ok(w.status === 200 && wb.registered === true, `another caller's whois is served (${w.status} ${wb.registered})`);
  } finally { await srv.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
