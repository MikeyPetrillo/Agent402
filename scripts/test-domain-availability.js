// domain-availability against a stub RDAP world: a local HTTP server plays
// IANA's bootstrap file and two registries. The kit's fetch seam maps the
// https base URLs the bootstrap names onto the stub, so every rule runs on the
// real handler code: registered and not-registered answers, a web-page 404 as
// an outage, a registry's 429 honored, the answer cache, a name under a
// registered domain, a registry-run second level, a TLD with no RDAP service,
// redirects never followed, the bootstrap kept through a failed refresh, and
// the run's ceiling ending a hung registry.
//
//   node scripts/test-domain-availability.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { createDomainAvailability, DOMAIN_AVAILABILITY_TOOLS, CACHE_TTL_MS, rdapBaseFor, domainOf } from "../src/tools/domain-availability-kit.js";
import { KIT } from "../src/tools/kit.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { withRunCeiling } from "../src/run-ceiling.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };

// ---- the stub world ----
const hits = [];
let bootstrapStatus = 200;
const registries = {
  // registry A serves .test and .co.test
  "/a/domain/taken.test": [200, { objectClassName: "domain", ldhName: "taken.test", status: ["client transfer prohibited"], events: [{ eventAction: "registration", eventDate: "2020-01-01T00:00:00Z" }], entities: [{ roles: ["registrar"], vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", "Example Registrar"]]] }] }],
  "/a/domain/parent.test": [200, { objectClassName: "domain", ldhName: "parent.test", status: ["active"], events: [{ eventAction: "registration", eventDate: "2019-01-01T00:00:00Z" }], entities: [], notices: [{ title: "Terms of Use", description: ["Service subject to terms."], links: [{ rel: "terms-of-service", href: "https://registry.test/terms", type: "text/html" }, { href: "http://plain.test/x" }, { href: "javascript:alert(1)" }] }] }],
  // a second level the registry runs, not marked a public suffix, and a registration under it
  "/a/domain/co2.test": [200, { objectClassName: "domain", ldhName: "co2.test", status: ["active"], events: [{ eventAction: "last changed", eventDate: "2019-01-01T00:00:00Z" }] }],
  "/a/domain/b.co2.test": [200, { objectClassName: "domain", ldhName: "b.co2.test", status: ["active"], events: [{ eventAction: "registration", eventDate: "2021-01-01T00:00:00Z" }] }],
  "/a/domain/brand.co.test": [200, { objectClassName: "domain", ldhName: "brand.co.test", status: ["active"], events: [{ eventAction: "registration", eventDate: "2021-01-01T00:00:00Z" }] }],
  // a second level the registry runs: answered, but nobody's registration
  "/a/domain/co.test": [200, { objectClassName: "domain", ldhName: "co.test", status: ["server delete prohibited"], remarks: [{ title: "Public suffix", description: ["This is a public suffix"] }], events: [{ eventAction: "last changed", eventDate: "2019-01-01T00:00:00Z" }] }],
  "/a/domain/outage.test": [404, "<html>Not Found</html>", "text/html"],
  "/a/domain/bare.test": [404, "", null],
  "/a/domain/odd.test": [200, "[1,2,3]"],
};
let throttleNext = 0; // answer this many lookups on registry B with 429
let throttleAfter = "20"; // the Retry-After those 429s carry
const bTimes = []; // when each registry B lookup arrived (ms)
let hangB = false;
const srv = http.createServer((req, res) => {
  hits.push(req.url);
  if (req.url === "/iana/dns.json") {
    if (bootstrapStatus !== 200) { res.writeHead(bootstrapStatus); return res.end(); }
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ services: [[["test", "co.test"], ["https://rdap-a.test/a/"]], [["slow"], ["https://rdap-b.test/b/"]], [["plain"], ["http://rdap-c.test/c/"]]] }));
  }
  // A registry redirect to a host the bootstrap never named, which would
  // answer "registered" if it were followed.
  if (req.url === "/a/domain/hop.test") { res.writeHead(302, { location: `http://127.0.0.1:${port}/elsewhere/domain/hop.test` }); return res.end(); }
  if (req.url.startsWith("/elsewhere/")) { res.writeHead(200, { "content-type": "application/rdap+json" }); return res.end(JSON.stringify({ objectClassName: "domain", ldhName: "hop.test", events: [{ eventAction: "registration" }] })); }
  if (req.url.startsWith("/b/")) {
    bTimes.push(Date.now());
    if (hangB) return; // never answers
    if (throttleNext > 0) { throttleNext--; res.writeHead(429, { "retry-after": throttleAfter }); return res.end(); }
    res.writeHead(404, { "content-type": "application/rdap+json" });
    return res.end(JSON.stringify({ errorCode: 404, title: "Not Found" }));
  }
  const r = registries[req.url];
  if (!r) { res.writeHead(404, { "content-type": "application/rdap+json" }); return res.end(JSON.stringify({ errorCode: 404 })); }
  const [status, body, type = "application/rdap+json", extra = {}] = r;
  res.writeHead(status, { ...(type ? { "content-type": type } : {}), ...extra });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const HOSTS = new Map([["data.iana.test", "/iana"], ["rdap-a.test", ""], ["rdap-b.test", ""], ["rdap-c.test", ""]]);
// The seam: an https URL the kit asks for, served by the stub. Redirect mode
// and the abort signal pass through untouched.
const stubFetch = (url, init) => {
  const u = new URL(url);
  const prefix = HOSTS.get(u.hostname);
  if (prefix === undefined) throw new Error(`stub: unexpected host ${u.hostname}`);
  return fetch(`http://127.0.0.1:${port}${prefix}${u.pathname}${u.search}`, init);
};
let clock = Date.parse("2026-11-22T12:00:00Z");
const now = () => clock;
const make = (opts = {}) => createDomainAvailability({ fetchImpl: stubFetch, now, bootstrapUrl: "https://data.iana.test/dns.json", paceMs: 0, ...opts });

try {
  // ---- input ----
  ok(domainOf({ domain: "https://Taken.TEST/path?q=1" }) === "taken.test", "a URL is read as its host, lower-cased");
  ok(domainOf({ domain: "münchen.test" }) === "xn--mnchen-3ya.test", "an internationalized name is asked in its ASCII form");
  for (const bad of [{}, { domain: "" }, { domain: "nodot" }, { domain: "a..b.test" }, { domain: "-x.test" }, { domain: 42 }, { domain: "x".repeat(400) }]) {
    const e = await errOf(Promise.resolve().then(() => domainOf(bad)));
    ok(e?.statusCode === 400, `${JSON.stringify(bad).slice(0, 40)} is a 400 (${e?.statusCode})`);
  }
  ok(rdapBaseFor(new Map([["test", "A"], ["co.test", "B"]]), "x.co.test") === "B", "the longest listed suffix names the registry");

  // ---- registered / not registered ----
  {
    const d = make();
    hits.length = 0;
    const a = await d.check({ domain: "taken.test" });
    ok(a.registered === true && "registrar" in a && a.registrar === null && "status" in a && a.status === null, `a 200 domain object is registered; registrar and status keep their keys and read null (${JSON.stringify(a).slice(0, 120)})`);
    ok(!JSON.stringify(a).includes("Example Registrar") && !JSON.stringify(a).includes("client transfer prohibited"), "no field of the registry's record is copied into the answer");
    ok(/registrar and status read null/.test(a.note), "the note says registrar and status read null");
    ok(a.source === "RDAP" && a.checkedAt === new Date(clock).toISOString() && a.domain === "taken.test", "source, checkedAt and the domain are stated");
    ok(/can change/i.test(a.note) && /registrar/i.test(a.note), "the note says availability can change and registration happens at a registrar");
    ok(hits.includes("/iana/dns.json") && hits.includes("/a/domain/taken.test"), "the registry the bootstrap names was asked");
    const n = await d.check({ domain: "free-name.test" });
    ok(n.registered === false && n.status === null && !("registrar" in n), "an RDAP 404 is not registered, status null, with no registrar");
    const b = await d.check({ domain: "bare.test" });
    ok(b.registered === false, "a bare empty 404 is not registered");
    const o = await errOf(d.check({ domain: "outage.test" }));
    ok(o?.statusCode === 502, `a 404 web page is an outage: 502, never "not registered" (${o?.statusCode})`);
    const odd = await errOf(d.check({ domain: "odd.test" }));
    ok(odd?.statusCode === 502, `a 200 that is not an RDAP object is a 502 (${odd?.statusCode})`);
    ok(hits.filter((h) => h === "/iana/dns.json").length === 1, "the bootstrap is read once and kept");
  }

  // ---- redirects are never followed; only bootstrap hosts are asked ----
  {
    const d = make();
    hits.length = 0;
    const e = await errOf(d.check({ domain: "hop.test" }));
    ok(e?.statusCode === 502, `a registry redirect is not followed: 502 (${e?.statusCode})`);
    ok(!hits.some((h) => h.startsWith("/elsewhere")), "the redirect target was never asked");
    const p = await errOf(d.check({ domain: "x.plain" }));
    ok(p?.statusCode === 422, `an http-only bootstrap entry is no RDAP service: 422 (${p?.statusCode})`);
    ok(!hits.some((h) => h.startsWith("/c/")), "an http base URL is never asked");
    const none = await errOf(d.check({ domain: "example.nope" }));
    ok(none?.statusCode === 422 && /no RDAP service/.test(none.message), `a TLD with no RDAP service is a 422, not charged (${none?.statusCode})`);
  }

  // ---- a name under a registered domain; a registry-run second level ----
  {
    const d = make();
    const s = await d.check({ domain: "www.parent.test" });
    ok(s.registered === null && s.registeredParent === "parent.test" && /parent\.test/.test(s.note), `a name under a registered domain is registered null with the parent named (${JSON.stringify(s).slice(0, 100)})`);
    const c = await d.check({ domain: "fresh.co.test" });
    ok(c.registered === false && !("registeredParent" in c), "a name under a public-suffix second level reads not registered");
  }

  // ---- a name several labels under a registration ----
  {
    const d = make();
    for (const [name, parent] of [["a.www.parent.test", "parent.test"], ["x.y.z.parent.test", "parent.test"], ["a.brand.co.test", "brand.co.test"], ["a.b.co2.test", "b.co2.test"], ["deep.x.b.co2.test", "b.co2.test"]]) {
      const r = await d.check({ domain: name });
      ok(r.registered === null && r.registeredParent === parent, `${name} is a name under ${parent} (${r.registered}, ${r.registeredParent})`);
    }
    const free = await d.check({ domain: "a.www.unknown-free.test" });
    ok(free.registered === false && !("registeredParent" in free), "a deep name with no registration above it reads not registered");
    hits.length = 0;
    await d.check({ domain: "a.b.c.d.e.f.g.free2.test" });
    ok(hits.filter((h) => h.startsWith("/a/")).length <= 4, `a deep name asks the registry a bounded number of times (${hits.filter((h) => h.startsWith("/a/")).length})`);
  }

  // ---- the registry's notices are passed through, links only ----
  {
    const d = make();
    const r = await d.check({ domain: "www.parent.test" });
    const links = (r.registryNotices || []).flatMap((n) => n.links || []);
    ok(r.registryNotices?.[0]?.title === "Terms of Use" && links.length === 1 && links[0] === "https://registry.test/terms", `the registry's terms link is passed through, https links only (${JSON.stringify(r.registryNotices)})`);
    ok(!JSON.stringify(r.registryNotices).includes("subject to terms"), "the notice's text is not copied, only its title and links");
  }

  // ---- one registry's Retry-After is held to a bound ----
  {
    const d = make();
    throttleNext = 1; throttleAfter = "86400";
    const e = await errOf(d.check({ domain: "long.slow" }));
    throttleAfter = "20";
    ok(e?.statusCode === 503 && e.retryAfter === 300, `a Retry-After of a day is held to 300 seconds (${e?.retryAfter})`);
    clock += 301_000;
    ok((await d.check({ domain: "later.slow" })).registered === false, "after the bounded window the registry is asked again");
  }

  // ---- lookups to one registry are paced ----
  {
    const d = make({ paceMs: 60 });
    await d.check({ domain: "warm.test" }).catch(() => {}); // bootstrap
    bTimes.length = 0;
    await Promise.all(Array.from({ length: 5 }, (_, i) => d.check({ domain: `pace${i}.slow` })));
    const gaps = bTimes.slice(1).map((t, i) => t - bTimes[i]);
    ok(bTimes.length === 5 && gaps.every((g) => g >= 45), `five lookups at once reach the registry at least the pace apart (${gaps.join(", ")} ms)`);
    // A late timer does not bring the next lookup closer than the pace: the
    // loop is held past the second lookup's turn, so its timer fires late; the
    // third still leaves at least the pace after the second actually left.
    {
    const { createRegistryLimits } = await import("../src/tools/rdap-registry-limits.js");
    const lim = createRegistryLimits({ paceMs: 50, dailyMax: 0 });
    const left = [];
    const go = (i) => lim.admit("late.test").then(() => { left[i] = Date.now(); });
    const runs = [go(0), go(1), go(2)];
    await runs[0];
    const until = Date.now() + 40; await new Promise((r) => setTimeout(r, 30)); while (Date.now() < until + 30) { /* hold the loop past the second turn */ }
    await Promise.all(runs);
    const late = left[2] - left[1];
    ok(left[1] - left[0] >= 50 && late >= 48, `a late wake holds the next lookup to the pace after it (${left[1] - left[0]} then ${late} ms)`);
    // Control: with no late wake the lookups leave a pace apart, not more than a turn later.
    const lim2 = createRegistryLimits({ paceMs: 50, dailyMax: 0 });
    const t0 = Date.now(), at = [];
    await Promise.all([0, 1, 2].map((i) => lim2.admit("ontime.test").then(() => { at[i] = Date.now() - t0; })));
    ok(at[2] >= 98 && at[2] < 200, `control: on-time lookups leave a pace apart (${at.join(", ")} ms)`);
    }
    // A lookup whose turn is too far off is not sent, and says so in its own words.
    const slow = make({ paceMs: 2_000 });
    await slow.check({ domain: "warm2.test" }).catch(() => {});
    bTimes.length = 0;
    const got = await Promise.all(["p-a.slow", "p-b.slow", "p-c.slow"].map((n) => errOf(slow.check({ domain: n }))));
    const refused = got.find((e) => e && e.statusCode === 503);
    ok(refused && refused.retryAfter >= 1 && /paced/.test(refused.message) && /not sent/.test(refused.message) && !/HTTP 429|rate-limited/.test(refused.message) && bTimes.length === 2, `a lookup past the pacing queue answers its own retryable 503, never a registry 429 (${refused?.message}; ${bTimes.length} sent)`);
    ok(refused && refused.attribution === "ours", `our own pacing is attributed to us, not the registry (${refused?.attribution})`);
    // A pacing wait ends at the run's ceiling: a turn further off than the
    // ceiling is not waited for.
    const waitD = make({ paceMs: 1_500 });
    await waitD.check({ domain: "warm3.test" }).catch(() => {});
    await waitD.check({ domain: "first-turn.slow" }).catch(() => {});
    const t0 = Date.now();
    const cut = await errOf(withRunCeiling(300, () => waitD.check({ domain: "second-turn.slow" })));
    ok(cut && Date.now() - t0 < 1_000 && [503, 504].includes(cut.statusCode), `a pacing wait past the run's ceiling is not waited for (${cut?.statusCode} after ${Date.now() - t0} ms)`);
  }

  // ---- the answer cache ----
  {
    const d = make();
    await d.check({ domain: "taken.test" });
    hits.length = 0;
    const again = await d.check({ domain: "TAKEN.test" });
    ok(again.registered === true && hits.length === 0, "a repeat inside the cache window is answered without asking the registry");
    again.note = "mutated";
    ok((await d.check({ domain: "taken.test" })).note !== "mutated", "a caller cannot change a kept answer");
    clock += CACHE_TTL_MS + 1;
    await d.check({ domain: "taken.test" });
    ok(hits.includes("/a/domain/taken.test"), "after the window the registry is asked again");
  }

  // ---- a registry's 429 is honored ----
  {
    const d = make();
    throttleNext = 1;
    hits.length = 0;
    const e = await errOf(d.check({ domain: "first.slow" }));
    ok(e?.statusCode === 503 && e.retryAfter === 20, `a 429 is a retryable 503 carrying the registry's Retry-After (${e?.statusCode}, ${e?.retryAfter})`);
    const before = hits.length;
    const e2 = await errOf(d.check({ domain: "second.slow" }));
    ok(e2?.statusCode === 503 && hits.length === before, "inside the window the registry is not asked again");
    ok(e2.retryAfter >= 1 && e2.retryAfter <= 20, `the window's remaining seconds are stated (${e2?.retryAfter})`);
    const other = await d.check({ domain: "taken.test" });
    ok(other.registered === true, "another registry is unaffected");
    clock += 21_000;
    const after = await d.check({ domain: "second.slow" });
    ok(after.registered === false, "after the window the registry is asked again");
  }

  // ---- the bootstrap: unreadable at first, then kept through a failed refresh ----
  {
    bootstrapStatus = 500;
    const d = make();
    const e = await errOf(d.check({ domain: "taken.test" }));
    ok(e?.statusCode === 503, `no bootstrap yet is a retryable 503 (${e?.statusCode})`);
    hits.length = 0;
    const e2 = await errOf(d.check({ domain: "taken.test" }));
    ok(e2?.statusCode === 503 && !hits.includes("/iana/dns.json"), "a failed bootstrap read is not retried at once");
    bootstrapStatus = 200;
    clock += 11 * 60 * 1000;
    ok((await d.check({ domain: "taken.test" })).registered === true, "the bootstrap is read again after the retry pause");
    bootstrapStatus = 500;
    clock += 25 * 60 * 60 * 1000;
    ok((await d.check({ domain: "other-free.test" })).registered === false, "a failed daily refresh keeps the last map");
    bootstrapStatus = 200;
  }

  // ---- the per-registry daily ceiling ----
  {
    const d = make({ dailyMax: 2 });
    await d.check({ domain: "taken.test" }); // bootstrap + lookup 1 at registry A
    hits.length = 0;
    await d.check({ domain: "day2.test" }); // lookup 2
    const e = await errOf(d.check({ domain: "day3.test" }));
    ok(e?.statusCode === 503 && e.attribution === "ours" && e.registryDailyLimit === true && /daily limit/.test(e.message) && /not sent/.test(e.message), `a lookup past the registry's daily ceiling is our own retryable 503 (${e?.statusCode} ${e?.message})`);
    ok(!hits.includes("/a/domain/day3.test"), "the refused lookup never reached the registry");
    const untilMidnight = Math.ceil((Math.ceil(clock / 86_400_000) * 86_400_000 - clock) / 1000);
    ok(e?.retryAfter === untilMidnight, `retryAfter names the UTC day's turn (${e?.retryAfter} vs ${untilMidnight})`);
    ok((await d.check({ domain: "free-b.slow" })).registered === false, "another registry keeps its own count");
    ok((await d.check({ domain: "taken.test" })).registered === true, "a kept answer is served past the ceiling without a lookup");
    clock = (Math.floor(clock / 86_400_000) + 1) * 86_400_000 + 1000;
    ok((await d.check({ domain: "day3.test" })).registered === false, "the next UTC day the registry is asked again");
    const lifted = make({ dailyMax: null });
    await lifted.check({ domain: "taken.test" });
    for (const n of ["l1", "l2", "l3"]) await lifted.check({ domain: `${n}.test` });
    ok(true, "a lifted ceiling (null) never refuses");
    const { registryDailyMax, DEFAULT_REGISTRY_DAILY_MAX } = await import("../src/tools/rdap-registry-limits.js");
    ok(registryDailyMax({}) === DEFAULT_REGISTRY_DAILY_MAX && registryDailyMax({ RDAP_REGISTRY_DAILY_MAX: "50" }) === 50 && registryDailyMax({ RDAP_REGISTRY_DAILY_MAX: "off" }) === null && registryDailyMax({ RDAP_REGISTRY_DAILY_MAX: "-3" }) === DEFAULT_REGISTRY_DAILY_MAX, "RDAP_REGISTRY_DAILY_MAX: a positive integer, off, else the default");
  }

  // ---- the run's ceiling ends a hung registry ----
  {
    const d = make();
    await d.check({ domain: "taken.test" }); // bootstrap read
    hangB = true;
    const t0 = Date.now();
    const e = await errOf(withRunCeiling(300, () => d.check({ domain: "hung.slow" })));
    ok(e && [502, 504].includes(e.statusCode) && Date.now() - t0 < 3000, `a hung registry ends at the run's ceiling (${e?.statusCode} after ${Date.now() - t0} ms)`);
    hangB = false;
  }

  // ---- the catalog entry ----
  {
    const t = DOMAIN_AVAILABILITY_TOOLS[0];
    const whois = KIT.find((x) => x.slug === "whois");
    ok(t.slug === "domain-availability" && t.route === "POST /api/domain-availability", "route and slug");
    ok(t.price === whois.price, `priced as whois (${t.price})`);
    ok(!FREE_TIER_SLUGS.has(t.slug) && WALLET_ONLY_SLUGS.has(t.slug), "wallet-only: not in the free tier and listed wallet-only (it has egress)");
    ok(t.endsAtCeiling === true, "every wait ends at the run's ceiling (marked)");
    const ex = t.discovery.output.example;
    ok(ex.registered === true && ex.source === "RDAP" && typeof ex.checkedAt === "string" && ex.status === null && ex.registrar === null, "the published example has the answer's shape (registrar and status null)");
    ok(!/status codes|the registrar when/.test(t.description) && /registrar and status read null/.test(t.description) && /daily limit/.test(t.description), "the description no longer offers the record's fields and names the daily limit");
  }
} finally {
  srv.closeAllConnections?.();
  await new Promise((r) => srv.close(r));
}
// The description names all three answers, the null one with its field.
{
  const d = DOMAIN_AVAILABILITY_TOOLS.find((t) => t.slug === "domain-availability").description;
  ok(d.includes("registered true, false, or null for a name under a registered domain (registeredParent names it)"), "the description names registered null and registeredParent");
  // The reserved-name caveat is read before paying, not only in the answer's note.
  const { RESERVED_CAVEAT, AVAILABILITY_NOTE } = await import("../src/tools/domain-availability-kit.js");
  ok(d.includes(RESERVED_CAVEAT) && /reserves or blocks can read as not registered/.test(RESERVED_CAVEAT) && /reserves or blocks can read as not registered/.test(AVAILABILITY_NOTE) && !d.includes("`") && !d.includes("${"), "the description says a reserved or blocked name can read as not registered, as the answer's note does");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
