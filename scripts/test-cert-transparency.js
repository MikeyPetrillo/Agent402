// Offline regression test for cert-transparency's hedged crt.sh + certspotter
// lookup. crt.sh is chronically slow (8-9s even when healthy) and frequently
// down; a live probe hitting that used to time out or 502. The handler now
// HEDGES: it fires crt.sh, and if crt.sh hasn't answered within ~1.5s it also
// fires certspotter and returns whichever CT log succeeds first — so the endpoint
// is always fast and never depends on one flaky upstream. This pins that by
// stubbing globalThis.fetch (the handler passes ssrfDispatcher, but the call is
// the global fetch) — no network, deterministic.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { NETWORK_TOOLS2, CERTSPOTTER_HOURLY_MAX, takeCertspotterRead, resetCertspotterReads, CERT_LOG_WINDOW_MS, setCertLogTimingForTests, certLogTimeoutMessage, CERT_LOG_UNFINISHED_MESSAGE, CRT_MAX_READS, CRT_MINUTE_MAX, CRT_BUSY_DEFAULT_MS, resetCrtReads, crtBusyNow, takeCrtRepeatRead, noteCrtBusy, retryAfterMs } from "../src/tools/network-kit2.js";
import { isUpstreamErrorShape } from "./lib/upstream-outage.js";
import { HANDLER_BUDGET_MS } from "../src/upstream-deadline.js";
import { CRTSH_ATTRIBUTION, CYMRU_ATTRIBUTION, withoutAnswerOnlyFields } from "../src/data-attribution.js";
import { isHost } from "./lib/url-host.js";

const tool = NETWORK_TOOLS2.find((t) => t.slug === "cert-transparency");
const realFetch = globalThis.fetch;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };

const jsonRes = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const errRes = (status, headers = {}) => ({ ok: false, status, headers: new Headers(headers), text: async () => "upstream error" });

const CRT_ROWS = [
  { id: 1, serial_number: "AA", issuer_name: "Let's Encrypt", common_name: "a.example.com",
    name_value: "a.example.com\nb.example.com", not_before: "2026-01-01", not_after: "2026-04-01" },
];
const CS_ROWS = [
  { id: "9", cert_sha256: "deadbeef", dns_names: ["a.example.com", "c.example.com"],
    issuer: { name: "C=US, O=Let's Encrypt, CN=R3" }, not_before: "2026-01-01", not_after: "2999-01-01" },
];

let lastInit = null;
const stub = (handler) => { resetCrtReads(); globalThis.fetch = (url, init) => { if (String(url).includes("certspotter")) lastInit = init; return handler(String(url)); }; };
const restore = () => { globalThis.fetch = realFetch; };
const never = () => new Promise(() => {}); // pending forever — simulates a hung crt.sh

const KEY = "test-certspotter-key";
// The pause between crt.sh reads runs on a short clock in the unscaled cases
// (the scaled section below sets its own); the reads it spaces are the same.
const restoreQuickPause = setCertLogTimingForTests({ pauseMs: 5 });
try {
  // The hedge cases below run with a Cert Spotter key set.
  process.env.CERTSPOTTER_API_KEY = KEY;
  // 1. crt.sh answers fast → served from crt.sh, certspotter never fired.
  let csHit = false;
  stub((url) => {
    if (isHost(url, "crt.sh")) return Promise.resolve(jsonRes(CRT_ROWS));
    if (url.includes("certspotter")) { csHit = true; return Promise.resolve(jsonRes(CS_ROWS)); }
    return Promise.reject(new Error("unexpected host"));
  });
  let t0 = Date.now();
  let r = await tool.handler({ domain: "example.com" });
  ok(r.source === "crt.sh", "crt.sh fast → source=crt.sh");
  ok(!csHit, "crt.sh fast → certspotter NOT fired (no wasted hedge)");
  ok(Date.now() - t0 < 500, "crt.sh fast → returns quickly (no hedge delay)");
  ok(r.subdomains.includes("a.example.com") && r.subdomains.includes("b.example.com"), "crt.sh SANs → subdomains");
  ok(r.credit === CRTSH_ATTRIBUTION, "a crt.sh answer carries crt.sh's credit");

  // 2. crt.sh HANGS → hedge fires certspotter after ~1.5s and returns fast via it.
  //    This is the core fix: a slow crt.sh no longer stalls the endpoint.
  stub((url) => {
    if (isHost(url, "crt.sh")) return never();
    if (url.includes("certspotter")) return Promise.resolve(jsonRes(CS_ROWS));
    return Promise.reject(new Error("unexpected host"));
  });
  t0 = Date.now();
  r = await tool.handler({ domain: "example.com" });
  const elapsed = Date.now() - t0;
  ok(r.source === "certspotter", "crt.sh hangs → hedge falls to certspotter");
  // Lower bound 1400, not 1500: setTimeout + Date.now() rounding can land a
  // hair under the nominal 1.5s hedge delay (a CI run measured 1499ms and
  // failed the exact bound). The assertion's point is "waited ~the hedge
  // delay instead of answering immediately or stalling to crt.sh's 10s".
  ok(elapsed >= 1400 && elapsed < 4000, "crt.sh hangs → returns ~hedge-delay, not the 10s crt.sh timeout (" + elapsed + "ms)");
  ok(r.subdomains.some((d) => d === "c.example.com"), "certspotter dns_names → subdomains");
  ok(!("credit" in r), "a certspotter answer carries no crt.sh credit");
  ok(lastInit?.headers?.Authorization === `Bearer ${KEY}`, "the certspotter leg is read under the deployment's key (Bearer)");

  // 3. crt.sh fails FAST (502) → certspotter serves immediately (no hedge wait).
  stub((url) => isHost(url, "crt.sh") ? Promise.resolve(errRes(502)) : Promise.resolve(jsonRes(CS_ROWS)));
  t0 = Date.now();
  r = await tool.handler({ domain: "example.com" });
  ok(r.source === "certspotter", "crt.sh fast-fail → source=certspotter");
  ok(Date.now() - t0 < 1500, "crt.sh fast-fail → certspotter served without waiting the full hedge delay");

  // 4. Both sources down → clean 502 (not a hang, not a 500).
  stub(() => Promise.resolve(errRes(503)));
  let threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw && threw.statusCode === 502, "both sources down → 502 (was: " + (threw && threw.statusCode) + ")");

  // 4b. Both logs rate-limit this server (429) → 502, an upstream failure,
  //     not a 422 that blames the caller's domain.
  stub(() => Promise.resolve(errRes(429)));
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw && threw.statusCode === 502, "both sources rate-limited (429) → 502 (was: " + (threw && threw.statusCode) + ")");

  // 5. certspotter honors includeExpired=false (drops an expired cert).
  stub((url) => isHost(url, "crt.sh") ? Promise.resolve(errRes(502))
    : Promise.resolve(jsonRes([{ id: "x", cert_sha256: "old", dns_names: ["old.example.com"], not_after: "2000-01-01" }])));
  r = await tool.handler({ domain: "example.com" });
  ok(r.count === 0, "certspotter drops expired cert when includeExpired=false");

  // 5b. NO key: the certspotter leg never runs. A hung crt.sh is waited for
  //     (no hedge), a failed crt.sh is the answer's 502.
  delete process.env.CERTSPOTTER_API_KEY;
  csHit = false;
  stub((url) => {
    if (isHost(url, "crt.sh")) return Promise.resolve(errRes(502));
    if (url.includes("certspotter")) { csHit = true; return Promise.resolve(jsonRes(CS_ROWS)); }
    return Promise.reject(new Error("unexpected host"));
  });
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502 && !csHit, `no key: crt.sh failing is a 502 and certspotter is never asked (${threw?.statusCode}, asked=${csHit})`);
  let crtCalls = 0;
  stub((url) => {
    if (isHost(url, "crt.sh")) return Promise.resolve(++crtCalls === 1 ? errRes(404) : jsonRes(CRT_ROWS));
    if (url.includes("certspotter")) { csHit = true; return Promise.resolve(jsonRes(CS_ROWS)); }
    return Promise.reject(new Error("unexpected host"));
  });
  r = await tool.handler({ domain: "example.com" });
  ok(r.source === "crt.sh" && crtCalls === 2 && !csHit, `no key: a fast crt.sh failure is asked once more (${crtCalls} reads)`);
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) { crtCalls++; return Promise.resolve(errRes(502)); } csHit = true; return Promise.resolve(jsonRes(CS_ROWS)); });
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(CRT_MAX_READS === 5 && threw?.statusCode === 502 && /crt\.sh returned HTTP 502/.test(threw.message) && crtCalls === CRT_MAX_READS && !csHit, `no key: a failing log is asked at most ${CRT_MAX_READS} times, then its own failure is the 502 (${crtCalls} reads, ${threw?.message})`);
  // A rate limit is never asked again.
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) { crtCalls++; return Promise.resolve(errRes(429)); } csHit = true; return Promise.resolve(jsonRes(CS_ROWS)); });
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502 && /HTTP 429/.test(threw.message) && crtCalls === 1, `no key: a 429 is a 502 after one read, never asked again (${crtCalls} reads)`);
  // A client error (not the front end's mislabelled 404) is the caller's, after one read.
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) { crtCalls++; return Promise.resolve(errRes(400)); } return Promise.reject(new Error("unexpected host")); });
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 422 && crtCalls === 1, `no key: a 400 from the log is a 422 after one read (${threw?.statusCode}, ${crtCalls} reads)`);
  stub((url) => {
    if (isHost(url, "crt.sh")) return new Promise((res) => setTimeout(() => res(jsonRes(CRT_ROWS)), 1700));
    if (url.includes("certspotter")) { csHit = true; return Promise.resolve(jsonRes(CS_ROWS)); }
    return Promise.reject(new Error("unexpected host"));
  });
  r = await tool.handler({ domain: "example.com" });
  ok(r.source === "crt.sh" && !csHit && r.credit === CRTSH_ATTRIBUTION, "no key: a slow crt.sh is waited for past the hedge delay and answers with its credit");
  process.env.CERTSPOTTER_API_KEY = "   ";
  try { await tool.handler({ domain: "example.com" }); } catch { /* crt.sh answers */ }
  ok(!csHit, "a blank key is no key");

  // 5c. The hour's reads: at most CERTSPOTTER_HOURLY_MAX, then crt.sh alone.
  process.env.CERTSPOTTER_API_KEY = KEY;
  resetCertspotterReads();
  const t = Date.parse("2026-11-23T00:00:00Z");
  let taken = 0;
  for (let i = 0; i < CERTSPOTTER_HOURLY_MAX + 5; i++) if (takeCertspotterRead(t + i)) taken++;
  ok(CERTSPOTTER_HOURLY_MAX === 100 && taken === 100, `the limiter grants 100 reads in an hour (${taken})`);
  ok(takeCertspotterRead(t + 3_600_000 + 1), "a read an hour after the first is granted again");
  resetCertspotterReads();
  for (let i = 0; i < CERTSPOTTER_HOURLY_MAX; i++) takeCertspotterRead();
  csHit = false;
  stub((url) => {
    if (isHost(url, "crt.sh")) return Promise.resolve(errRes(502));
    if (url.includes("certspotter")) { csHit = true; return Promise.resolve(jsonRes(CS_ROWS)); }
    return Promise.reject(new Error("unexpected host"));
  });
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502 && !csHit && /crt\.sh returned HTTP 502/.test(threw.message), `hour's reads spent: certspotter not asked, crt.sh's own error answers (${threw?.message})`);
  resetCertspotterReads();

  // 6. Missing domain → 400 before any fetch (client error, no upstream call).
  let fetched = false;
  stub(() => { fetched = true; return Promise.resolve(jsonRes([])); });
  let bad400 = null;
  try { await tool.handler({}); } catch (e) { bad400 = e; }
  ok(bad400 && bad400.statusCode === 400 && !fetched, "missing domain → 400, no upstream call");
} finally {
  restore();
  delete process.env.CERTSPOTTER_API_KEY;
}

// Credits ride answers and /openapi.json's example, never the description or
// the 402 sample.
{
  const asn = NETWORK_TOOLS2.find((t) => t.slug === "asn-info");
  ok(tool.discovery.output.example.credit === CRTSH_ATTRIBUTION && asn.discovery.output.example.credit === CYMRU_ATTRIBUTION, "the published examples carry the credits");
  ok(!("credit" in withoutAnswerOnlyFields(tool.discovery.output.example)) && !("credit" in withoutAnswerOnlyFields(asn.discovery.output.example)), "the 402 sample is read without them");
  ok(!tool.description.includes("crt.sh") && !asn.description.includes("Team Cymru"), "the descriptions carry no credit");
  const { setCymruLookups } = await import("../src/tools/network-kit2.js");
  setCymruLookups({ primary: async (n) => (n.includes("origin") ? [["15169 | 8.8.8.0/24 | US | arin | 1992-12-01"]] : [["15169 | US | arin | 2000-03-30 | GOOGLE, US"]]) });
  try {
    const a = await asn.handler({ ip: "8.8.8.8" });
    ok(a.asn === "AS15169" && a.credit === CYMRU_ATTRIBUTION, "an asn-info answer carries Team Cymru's credit");
  } finally { setCymruLookups(null); }
}

// The description must match the hedge: it answered from either CT search
// while saying "(via crt.sh)" (2026-10-02). It now names no single source and
// points at the `source` field, which the published example documents.
// A 200 that is not a list (a degraded front end's error object) is an
// upstream failure, never a false "no certificates"; an empty list stays a
// real answer.
try {
  delete process.env.CERTSPOTTER_API_KEY;
  let crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) { crtCalls++; return Promise.resolve(jsonRes({ error: "database busy" })); } return Promise.reject(new Error("unexpected host")); });
  let threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502, `crt.sh answering an object, not a list, is a 502, not an empty answer (${threw?.statusCode ?? "answered"})`);
  ok(crtCalls === CRT_MAX_READS, `that failure is asked again like any failure (${crtCalls} reads)`);
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) { crtCalls++; return Promise.resolve(jsonRes([])); } return Promise.reject(new Error("unexpected host")); });
  const empty = await tool.handler({ domain: "example.com" });
  ok(empty.count === 0 && Array.isArray(empty.subdomains) && empty.subdomains.length === 0 && empty.source === "crt.sh", "a real empty list is still a valid answer");
  ok(crtCalls === 2, `an empty list is asked once more, then two empty lists are the answer (${crtCalls} reads)`);
  // A degraded log answering [] for a domain with certificates: the second read's rows serve.
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve(jsonRes(++crtCalls === 1 ? [] : CRT_ROWS)); return Promise.reject(new Error("unexpected host")); });
  const recovered = await tool.handler({ domain: "example.com" });
  ok(recovered.count === 1 && recovered.subdomains.some((name) => name === "a.example.com") && crtCalls === 2, `an empty list then rows serves the rows (${crtCalls} reads, ${recovered.count} certs)`);
  // An empty list then failures is the unfinished list's 502, never "no certificates".
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve(++crtCalls === 1 ? jsonRes([]) : errRes(502)); return Promise.reject(new Error("unexpected host")); });
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502 && threw.message === CERT_LOG_UNFINISHED_MESSAGE && crtCalls === CRT_MAX_READS, `an empty list then failures answers the unfinished list's 502 after ${CRT_MAX_READS} reads (${threw?.message ?? "answered"}, ${crtCalls} reads)`);
  // CI run 49733117538: the log answered the call 404, an empty list and 502
  // while it answered the sweep's own read beside the call with 3 rows. The
  // call asks again in its window, so the rows that follow serve.
  for (const [label, seq] of [["404, [], 502, rows", [errRes(404), jsonRes([]), errRes(502), jsonRes(CRT_ROWS)]], ["404, 502, 502, 502, rows", [errRes(404), errRes(502), errRes(502), errRes(502), jsonRes(CRT_ROWS)]], ["[], 502, rows", [jsonRes([]), errRes(502), jsonRes(CRT_ROWS)]]]) {
    crtCalls = 0;
    stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve(seq[Math.min(crtCalls++, seq.length - 1)]); return Promise.reject(new Error("unexpected host")); });
    let served = null; threw = null;
    try { served = await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
    ok(served?.count === 1 && served.source === "crt.sh" && crtCalls === seq.length, `a log answering ${label}: the rows serve (${served ? `count ${served.count}` : threw?.message}, ${crtCalls} reads)`);
  }
  // Control: rows on the first read are one read.
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) { crtCalls++; return Promise.resolve(jsonRes(CRT_ROWS)); } return Promise.reject(new Error("unexpected host")); });
  const once = await tool.handler({ domain: "example.com" });
  ok(once.count === 1 && crtCalls === 1, `control: rows on the first read are served after one read (${crtCalls})`);
  // Control: rows one read past the read limit are never fetched; the call answers 502.
  crtCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve(++crtCalls > CRT_MAX_READS ? jsonRes(CRT_ROWS) : errRes(502)); return Promise.reject(new Error("unexpected host")); });
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502 && crtCalls === CRT_MAX_READS, `control: the reads stop at ${CRT_MAX_READS} (${crtCalls} reads)`);
  // With the key: an empty crt.sh list is checked against the second log.
  process.env.CERTSPOTTER_API_KEY = KEY;
  resetCertspotterReads();
  let csCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve(jsonRes([])); csCalls++; return Promise.resolve(jsonRes(CS_ROWS)); });
  const confirmed = await tool.handler({ domain: "example.com" });
  ok(confirmed.source === "certspotter" && confirmed.count === 1 && csCalls === 1, `key held: an empty crt.sh list the second log has rows for serves its rows (${confirmed.source}, ${csCalls} reads)`);
  csCalls = 0;
  stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve(jsonRes([])); csCalls++; return Promise.resolve(jsonRes([])); });
  const bothEmpty = await tool.handler({ domain: "example.com" });
  ok(bothEmpty.source === "crt.sh" && bothEmpty.count === 0 && csCalls === 1, `key held: both logs empty answers crt.sh's empty list (${bothEmpty.source}, ${csCalls} reads)`);
  for (let i = 0; i < CERTSPOTTER_HOURLY_MAX; i++) takeCertspotterRead();
  csCalls = 0;
  const spent = await tool.handler({ domain: "example.com" });
  ok(spent.source === "crt.sh" && spent.count === 0 && csCalls === 0, `key held, hour's reads spent: the empty list stands, the second log is not asked (${csCalls})`);
  delete process.env.CERTSPOTTER_API_KEY;
  process.env.CERTSPOTTER_API_KEY = KEY;
  resetCertspotterReads();
  stub((url) => isHost(url, "crt.sh") ? Promise.resolve(errRes(502)) : Promise.resolve(jsonRes({ message: "rate limited" })));
  threw = null;
  try { await tool.handler({ domain: "example.com" }); } catch (e) { threw = e; }
  ok(threw?.statusCode === 502, `certspotter answering an object while crt.sh fails is a 502, not an empty answer (${threw?.statusCode ?? "answered"})`);
} finally { restore(); restoreQuickPause(); }

// A slow log is waited for. Every read of a call shares one window
// (CERT_LOG_WINDOW_MS); the cases run on a clock scaled to a tenth, so the
// stub's 900 ms, 1200 ms and 1900 ms stand for answers at 9 s, 12 s and one
// second past the window. The stub ends a read when its signal aborts, as
// fetch does.
{
  const SCALE = 10, win = CERT_LOG_WINDOW_MS / SCALE;
  const restoreTiming = setCertLogTimingForTests({ windowMs: win, retryWithinMs: 300, hedgeMs: 150, pauseMs: 500 / SCALE, minRoomMs: 1000 / SCALE });
  const slow = (ms, res) => (url, init) => new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(res()), ms);
    init?.signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })); }, { once: true });
  });
  const slowStub = (crt, cs = null) => { resetCrtReads(); globalThis.fetch = (url, init) => (isHost(String(url), "crt.sh") ? crt(url, init) : cs ? cs(url, init) : Promise.reject(new Error("unexpected host"))); };
  const timed = async () => { const t0 = Date.now(); try { const r = await tool.handler({ domain: "example.com" }); return { r, ms: Date.now() - t0 }; } catch (e) { return { e, ms: Date.now() - t0 }; } };
  try {
    delete process.env.CERTSPOTTER_API_KEY;
    ok(CERT_LOG_WINDOW_MS === 18_000 && CERT_LOG_WINDOW_MS < HANDLER_BUDGET_MS, `the call's window (${CERT_LOG_WINDOW_MS} ms) is inside the 20 s budget the keyless data kits answer in`);
    slowStub(slow(9000 / SCALE, () => jsonRes(CRT_ROWS)));
    const at9 = await timed();
    ok(at9.r?.source === "crt.sh" && at9.r.count === 1 && at9.ms >= 850, `a log that answers at 9 s is served (${at9.r ? "served" : at9.e?.statusCode} at ${at9.ms * SCALE} ms scaled)`);
    slowStub(slow(12000 / SCALE, () => jsonRes(CRT_ROWS)));
    const at12 = await timed();
    ok(at12.r?.source === "crt.sh" && at12.r.count === 1 && at12.r.credit === CRTSH_ATTRIBUTION && at12.ms >= 1150, `a log that answers at 12 s is served, with its credit (${at12.r ? "served" : `${at12.e?.statusCode} ${at12.e?.message}`} at ${at12.ms * SCALE} ms scaled)`);
    let reads = 0;
    slowStub((url, init) => { reads++; return slow((CERT_LOG_WINDOW_MS + 1000) / SCALE, () => jsonRes(CRT_ROWS))(url, init); });
    const past = await timed();
    ok(past.e?.statusCode === 502 && past.ms >= win - 50 && past.ms < win + 90 && reads === 1, `a log that answers one second past the window is a 502 at the window, after one read (${past.e?.statusCode ?? "served"} at ${past.ms * SCALE} ms scaled, ${reads} read)`);
    ok(past.e?.message === certLogTimeoutMessage(win) && /within 1\.8 s;/.test(past.e.message), `its message names the wait that passed (${past.e?.message})`);
    ok(certLogTimeoutMessage(CERT_LOG_WINDOW_MS) === "The upstream cert transparency log did not respond within 18 s; try again later" && isUpstreamErrorShape(502, { error: certLogTimeoutMessage(CERT_LOG_WINDOW_MS) }) && isUpstreamErrorShape(502, { error: certLogTimeoutMessage(CERT_LOG_WINDOW_MS, 2) }),
      "the unscaled message names 18 s, derived from the window, in the shape the sweeps read as an upstream deadline");
    // The one retry of a fast failure waits for the rest of the window.
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(errRes(404)) : slow(12000 / SCALE, () => jsonRes(CRT_ROWS))(url, init)));
    const retried = await timed();
    ok(retried.r?.count === 1 && reads === 2, `a fast failure, then a log that answers at 12 s: the second read is waited for and served (${retried.r ? "served" : retried.e?.statusCode}, ${reads} reads)`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(errRes(404)) : slow(30000 / SCALE, () => jsonRes(CRT_ROWS))(url, init)));
    const bounded = await timed();
    ok(bounded.e?.statusCode === 502 && bounded.ms < win + 90 && reads === 2, `a fast failure, then a log that never answers in time: one window for both reads, never two (${bounded.e?.statusCode ?? "served"} at ${bounded.ms * SCALE} ms scaled)`);
    // A slow failure is asked again in what is left of the window; when that
    // read cannot finish either, the log's own failure is the answer's.
    reads = 0;
    slowStub((url, init) => { reads++; return slow(9000 / SCALE, () => errRes(502))(url, init); });
    const slowFail = await timed();
    ok(slowFail.e?.statusCode === 502 && reads === 2 && slowFail.ms < win + 90 && /crt\.sh returned HTTP 502/.test(slowFail.e.message), `a slow failure, then a read the window ends: the log's own 502 at the window (${reads} reads, ${slowFail.e?.message})`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? slow(9000 / SCALE, () => errRes(502))(url, init) : slow(4000 / SCALE, () => jsonRes(CRT_ROWS))(url, init)));
    const slowFailRows = await timed();
    ok(slowFailRows.r?.count === 1 && reads === 2, `a slow failure, then rows at 13.5 s: asked again and the rows serve (${slowFailRows.r ? `count ${slowFailRows.r.count}` : slowFailRows.e?.message}, ${reads} reads)`);
    // A slow EMPTY list is never sold as "no certificates": it is asked once
    // more in what is left of the window, and stands only as two quick ones.
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? slow(6000 / SCALE, () => jsonRes([]))(url, init) : Promise.resolve(jsonRes(CRT_ROWS))));
    const slowThenRows = await timed();
    ok(slowThenRows.r?.count === 1 && reads === 2, `a slow empty list, then rows: asked again and the rows serve (${slowThenRows.r ? `count ${slowThenRows.r.count}` : slowThenRows.e?.message}, ${reads} reads)`);
    reads = 0;
    slowStub((url, init) => { reads++; return slow(6000 / SCALE, () => jsonRes([]))(url, init); });
    const slowTwice = await timed();
    ok(slowTwice.e?.statusCode === 502 && slowTwice.e.message === CERT_LOG_UNFINISHED_MESSAGE && reads === 3 && slowTwice.ms < win + 90 && isUpstreamErrorShape(502, { error: slowTwice.e.message }),
      `a slow empty list twice: a 502 saying the list may be unfinished, in the upstream-error shape (${slowTwice.e?.statusCode ?? `served count ${slowTwice.r?.count}`} ${slowTwice.e?.message ?? ""}, ${reads} reads)`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(jsonRes([])) : slow(6000 / SCALE, () => jsonRes([]))(url, init)));
    const fastThenSlow = await timed();
    ok(fastThenSlow.e?.message === CERT_LOG_UNFINISHED_MESSAGE && reads >= 3 && fastThenSlow.ms < win + 90, `a quick empty list, then a slow one: the unfinished list's 502 (${fastThenSlow.e?.message ?? `served count ${fastThenSlow.r?.count}`})`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? slow(17500 / SCALE, () => jsonRes([]))(url, init) : slow(6000 / SCALE, () => jsonRes(CRT_ROWS))(url, init)));
    const noRoom = await timed();
    ok(noRoom.e?.statusCode === 502 && noRoom.e.message === CERT_LOG_UNFINISHED_MESSAGE && noRoom.ms < win + 90 && reads === 1, `a slow empty list with no room left for a second read: the unfinished list's 502, no read started past the room, never "no certificates" (${noRoom.e?.message ?? `served count ${noRoom.r?.count}`} at ${noRoom.ms * SCALE} ms scaled)`);
    reads = 0;
    slowStub(() => { reads++; return Promise.resolve(jsonRes([])); });
    const fastTwice = await timed();
    ok(fastTwice.r?.count === 0 && fastTwice.r.subdomains.length === 0 && reads === 2, `two quick empty lists stay a 200 with count 0 (${fastTwice.r ? `count ${fastTwice.r.count}` : fastTwice.e?.message}, ${reads} reads)`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(errRes(404)) : slow(6000 / SCALE, () => jsonRes([]))(url, init)));
    const failThenSlowEmpty = await timed();
    ok(failThenSlowEmpty.e?.message === CERT_LOG_UNFINISHED_MESSAGE, `a quick failure, then a slow empty list: the unfinished list's 502 (${failThenSlowEmpty.e?.message ?? `served count ${failThenSlowEmpty.r?.count}`})`);
    // A quick failure then a quick empty list is one empty read: asked once
    // more, and the empty answer stands only on two quick empty lists.
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(errRes(404)) : reads === 2 ? Promise.resolve(jsonRes([])) : Promise.resolve(jsonRes(CRT_ROWS))));
    const failEmptyRows = await timed();
    ok(failEmptyRows.r?.count === 1 && reads === 3, `a quick failure, then a quick empty list, then rows: asked a third time and the rows serve (${failEmptyRows.r ? `count ${failEmptyRows.r.count}` : failEmptyRows.e?.message}, ${reads} reads)`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(errRes(404)) : Promise.resolve(jsonRes([]))));
    const failEmptyEmpty = await timed();
    ok(failEmptyEmpty.r?.count === 0 && reads === 3, `control: a quick failure, then two quick empty lists, is a 200 with count 0 (${failEmptyEmpty.r ? `count ${failEmptyEmpty.r.count}` : failEmptyEmpty.e?.message}, ${reads} reads)`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(errRes(404)) : reads === 2 ? Promise.resolve(jsonRes([])) : Promise.resolve(errRes(502))));
    const failEmptyFail = await timed();
    ok(failEmptyFail.e?.message === CERT_LOG_UNFINISHED_MESSAGE && reads === CRT_MAX_READS, `a quick failure, a quick empty list, then a failure: the unfinished list's 502, never "no certificates" (${failEmptyFail.e?.message ?? `served count ${failEmptyFail.r?.count}`})`);
    reads = 0;
    slowStub((url, init) => (++reads === 1 ? Promise.resolve(errRes(404)) : reads === 2 ? Promise.resolve(jsonRes([])) : slow(6000 / SCALE, () => jsonRes([]))(url, init)));
    const failEmptySlow = await timed();
    ok(failEmptySlow.e?.message === CERT_LOG_UNFINISHED_MESSAGE && reads >= 3 && failEmptySlow.ms < win + 90, `a quick failure, a quick empty list, then a slow one: the unfinished list's 502 (${failEmptySlow.e?.message ?? `served count ${failEmptySlow.r?.count}`})`);
    // The reads are spaced: each pause doubles (50, 100, 200, 400 ms scaled from 0.5, 1, 2, 4 s).
    const at = [];
    slowStub(() => { at.push(Date.now()); return Promise.resolve(errRes(502)); });
    await timed();
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    ok(at.length === CRT_MAX_READS && gaps.every((g, i) => g >= (50 << i) - 5 && g < (50 << i) + 60), `failing reads are spaced by doubling pauses, never a burst (${gaps.join(", ")} ms)`);
    // With the key: a slow empty crt.sh list stands only when the second log confirms it.
    process.env.CERTSPOTTER_API_KEY = KEY;
    resetCertspotterReads();
    slowStub(slow(6000 / SCALE, () => jsonRes([])), () => Promise.resolve(errRes(503)));
    const keySlowEmpty = await timed();
    ok(keySlowEmpty.e?.message === CERT_LOG_UNFINISHED_MESSAGE, `key held, a slow empty crt.sh list while the second log fails: the unfinished list's 502 (${keySlowEmpty.e?.message ?? `served count ${keySlowEmpty.r?.count}`})`);
    resetCertspotterReads();
    slowStub(slow(6000 / SCALE, () => jsonRes([])), () => Promise.resolve(jsonRes([])));
    const keyConfirmed = await timed();
    ok(keyConfirmed.r?.count === 0, `key held, a slow empty crt.sh list the second log confirms empty: count 0 (${keyConfirmed.r ? keyConfirmed.r.source : keyConfirmed.e?.message})`);
    delete process.env.CERTSPOTTER_API_KEY;
    resetCertspotterReads();
    // With the key: both logs silent is one window too, and says "logs".
    process.env.CERTSPOTTER_API_KEY = KEY;
    resetCertspotterReads();
    slowStub(slow(60000 / SCALE, () => jsonRes(CRT_ROWS)), slow(60000 / SCALE, () => jsonRes(CS_ROWS)));
    const both = await timed();
    ok(both.e?.statusCode === 502 && both.e.message === certLogTimeoutMessage(win, 2) && both.ms < win + 90, `key held, both logs silent: a 502 at the window naming it (${both.e?.message} at ${both.ms * SCALE} ms scaled)`);
    slowStub(slow(12000 / SCALE, () => jsonRes(CRT_ROWS)), () => Promise.resolve(errRes(503)));
    const keyed = await timed();
    ok(keyed.r?.source === "crt.sh", `key held, second log failing: crt.sh answering at 12 s is served (${keyed.r?.source ?? keyed.e?.statusCode})`);
  } finally { restoreTiming(); restore(); delete process.env.CERTSPOTTER_API_KEY; resetCertspotterReads(); }
}

// The crt.sh reads are paced across calls: a call's first read and its first
// repeat read always go, uncounted; the reads after those share CRT_MINUTE_MAX
// in any rolling minute with every other call, and the log saying it is busy
// (Retry-After, a 429, a 503) ends the call's reads and holds every call's
// repeat reads, the first repeat read included, until it passes.
{
  delete process.env.CERTSPOTTER_API_KEY;
  const restorePause = setCertLogTimingForTests({ pauseMs: 5 });
  let reads = 0;
  try {
    // The limiter alone, on a fixed clock.
    resetCrtReads();
    const t0 = Date.parse("2026-12-16T00:00:00Z");
    let taken = 0;
    for (let i = 1; i < 10; i++) if (takeCrtRepeatRead(t0 + i)) taken++;
    ok(CRT_MINUTE_MAX === 5 && taken === CRT_MINUTE_MAX, `${taken} shared repeat reads fill the minute's ${CRT_MINUTE_MAX}`);
    ok(!takeCrtRepeatRead(t0 + 30), "past the minute's reads no shared repeat read is granted");
    ok(takeCrtRepeatRead(t0 + 60_000 + 25), "a minute after the reads, a repeat read is granted again");
    resetCrtReads();
    noteCrtBusy(null, t0);
    ok(crtBusyNow(t0 + CRT_BUSY_DEFAULT_MS - 1) && !crtBusyNow(t0 + CRT_BUSY_DEFAULT_MS), `busy with no Retry-After: busy for ${CRT_BUSY_DEFAULT_MS} ms`);
    ok(!takeCrtRepeatRead(t0 + CRT_BUSY_DEFAULT_MS - 1) && takeCrtRepeatRead(t0 + CRT_BUSY_DEFAULT_MS), `busy with no Retry-After: no repeat read for ${CRT_BUSY_DEFAULT_MS} ms, then one`);
    resetCrtReads();
    noteCrtBusy(retryAfterMs("7", t0), t0);
    ok(!takeCrtRepeatRead(t0 + 6999) && takeCrtRepeatRead(t0 + 7000), "Retry-After in seconds is the wait");
    ok(retryAfterMs(new Date(t0 + 12_000).toUTCString(), t0) === 12_000 && retryAfterMs("soon", t0) === null && retryAfterMs(undefined, t0) === null, "Retry-After as an HTTP date is read; an unreadable one is none");
    resetCrtReads();

    // Two calls whose reads fail fast, side by side: each makes its own two
    // reads, and the reads past those share CRT_MINUTE_MAX between them.
    stub((url) => { if (isHost(url, "crt.sh")) { reads++; return Promise.resolve(errRes(502)); } return Promise.reject(new Error("unexpected host")); });
    const both = await Promise.allSettled([tool.handler({ domain: "example.com" }), tool.handler({ domain: "example.org" })]);
    ok(reads === 2 * 2 + CRT_MINUTE_MAX && reads < 2 * CRT_MAX_READS && both.every((p) => p.status === "rejected" && p.reason?.statusCode === 502 && /crt\.sh returned HTTP 502/.test(p.reason.message)),
      `two calls failing fast send their own two reads each and share ${CRT_MINUTE_MAX} more, each its own 502 (${reads} reads, under ${2 * CRT_MAX_READS})`);
    // A third call in the same minute: its first read and its one repeat read
    // go, and no shared read follows them.
    reads = 0;
    let third = null;
    try { await tool.handler({ domain: "example.net" }); } catch (e) { third = e; }
    ok(reads === 2 && third?.statusCode === 502, `a call after the minute's shared reads are spent still asks again once, and only once (${reads})`);
    // Five failing calls (a failing call is not charged) then another
    // caller's quick failure: its one repeat read still goes and serves its rows.
    resetCrtReads();
    let victimReads = 0;
    reads = 0;
    stub((url) => {
      if (!isHost(url, "crt.sh")) return Promise.reject(new Error("unexpected host"));
      if (decodeURIComponent(url).includes("victim.example")) return Promise.resolve(++victimReads === 1 ? errRes(502) : jsonRes(CRT_ROWS));
      reads++; return Promise.resolve(errRes(502));
    });
    await Promise.allSettled(Array.from({ length: 5 }, (_, i) => tool.handler({ domain: `attacker${i}.example` })));
    ok(reads === 5 * 2 + CRT_MINUTE_MAX, `five failing calls make their own two reads each and spend the minute's shared ${CRT_MINUTE_MAX} (${reads} reads)`);
    let victim = null;
    try { victim = await tool.handler({ domain: "victim.example" }); } catch { /* the failure below */ }
    ok(victim?.count === 1 && victimReads === 2, `after them, another caller's quick failure still gets its one repeat read and serves its rows (${victimReads} reads)`);
    // The control for the shared cap: a victim whose second read fails too
    // stops there, its third read refused by the spent minute.
    victimReads = 0;
    globalThis.fetch = (url) => { if (isHost(String(url), "crt.sh")) { victimReads++; return Promise.resolve(errRes(502)); } return Promise.reject(new Error("unexpected host")); };
    try { await tool.handler({ domain: "victim.example" }); } catch { /* 502 */ }
    ok(victimReads === 2, `control: past its own repeat read, the spent minute refuses the victim a third (${victimReads} reads)`);
    // Control: a lone call still asks again, up to CRT_MAX_READS.
    reads = 0;
    stub((url) => { if (isHost(url, "crt.sh")) { reads++; return Promise.resolve(errRes(502)); } return Promise.reject(new Error("unexpected host")); });
    try { await tool.handler({ domain: "example.com" }); } catch { /* 502 */ }
    ok(reads === CRT_MAX_READS, `control: a lone call still asks again, ${reads} reads`);
    reads = 0;
    stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve(++reads === 1 ? errRes(502) : jsonRes(CRT_ROWS)); return Promise.reject(new Error("unexpected host")); });
    const lone = await tool.handler({ domain: "example.com" });
    ok(lone.count === 1 && reads === 2, `control: a lone call's second read serves its rows (${reads} reads)`);

    // A 503 with Retry-After ends the reads, and repeat reads stay off until it passes.
    reads = 0;
    let sent = 0;
    stub((url) => { if (isHost(url, "crt.sh")) { reads++; return Promise.resolve(++sent === 1 ? errRes(503, { "Retry-After": "1" }) : errRes(502)); } return Promise.reject(new Error("unexpected host")); });
    let busy = null;
    try { await tool.handler({ domain: "example.com" }); } catch (e) { busy = e; }
    ok(reads === 1 && busy?.statusCode === 502 && /crt\.sh returned HTTP 503/.test(busy.message), `a 503 with Retry-After ends the call's reads after one (${reads} reads, ${busy?.message})`);
    reads = 0;
    try { await tool.handler({ domain: "example.com" }); } catch { /* 502 */ }
    ok(reads === 1, `inside its Retry-After, the next call reads once and does not ask again, not even its own one repeat read (${reads} reads)`);
    await new Promise((r) => setTimeout(r, 1050));
    reads = 0;
    try { await tool.handler({ domain: "example.com" }); } catch { /* 502 */ }
    // The reads above were each call's own (none counted), so it asks again
    // up to CRT_MAX_READS.
    ok(reads === CRT_MAX_READS, `after its Retry-After, a call asks again, its own repeat read and the shared ones (${reads} reads)`);
    // A 503 with no Retry-After ends the reads too.
    reads = 0;
    stub((url) => { if (isHost(url, "crt.sh")) { reads++; return Promise.resolve(errRes(503)); } return Promise.reject(new Error("unexpected host")); });
    try { await tool.handler({ domain: "example.com" }); } catch { /* 502 */ }
    ok(reads === 1, `a 503 with no Retry-After ends the reads (${reads})`);
    // Retry-After of any value on a failure ends the call's reads, even one that asks no wait.
    reads = 0;
    stub((url) => { if (isHost(url, "crt.sh")) { reads++; return Promise.resolve(errRes(502, { "Retry-After": "0" })); } return Promise.reject(new Error("unexpected host")); });
    try { await tool.handler({ domain: "example.com" }); } catch { /* 502 */ }
    ok(reads === 1, `a failure carrying Retry-After: 0 ends the call's reads (${reads})`);
    // Retry-After on an empty list ends the reads too: the unfinished list's 502.
    reads = 0;
    stub((url) => { if (isHost(url, "crt.sh")) { reads++; return Promise.resolve({ ...jsonRes([]), headers: new Headers({ "Retry-After": "30" }) }); } return Promise.reject(new Error("unexpected host")); });
    let emptyBusy = null;
    try { await tool.handler({ domain: "example.com" }); } catch (e) { emptyBusy = e; }
    ok(reads === 1 && emptyBusy?.message === CERT_LOG_UNFINISHED_MESSAGE, `an empty list carrying Retry-After ends the reads, never "no certificates" (${reads} reads, ${emptyBusy?.message ?? "answered"})`);
    // Rows carrying Retry-After still serve.
    stub((url) => { if (isHost(url, "crt.sh")) return Promise.resolve({ ...jsonRes(CRT_ROWS), headers: new Headers({ "Retry-After": "30" }) }); return Promise.reject(new Error("unexpected host")); });
    const rowsBusy = await tool.handler({ domain: "example.com" });
    ok(rowsBusy.count === 1, "rows carrying Retry-After serve");
  } finally { restore(); restorePause(); resetCrtReads(); }
}

// A log's list is read up to a byte cap, never buffered whole: one past it is
// that log failing. The second log answers; alone, the call is a 502 after one read.
{
  const { CERT_LOG_MAX_BYTES } = await import("../src/tools/network-kit2.js");
  const MB = 1024 * 1024;
  const piece = new Uint8Array(MB).fill(32);
  let sent = 0, reads = 0;
  const endless = () => { reads++; let n = 0; return new Response(new ReadableStream({ pull(c) { if (n++ >= 80) return c.close(); sent += MB; c.enqueue(piece); } }), { status: 200 }); };
  const keyWas = process.env.CERTSPOTTER_API_KEY;
  try {
    delete process.env.CERTSPOTTER_API_KEY;
    stub((url) => (isHost(url, "crt.sh") ? Promise.resolve(endless()) : Promise.reject(new Error("unexpected host"))));
    let err = null;
    try { await tool.handler({ domain: "example.com" }); } catch (e) { err = e; }
    ok(err?.statusCode === 502 && /too large to read/.test(err.message) && reads === 1 && sent <= CERT_LOG_MAX_BYTES + 4 * MB, `an 80 MB list is cut at the cap: ${err?.statusCode}, ${Math.round(sent / MB)} MB read in ${reads} read(s)`);
  } finally { restore(); if (keyWas !== undefined) process.env.CERTSPOTTER_API_KEY = keyWas; }
}

// A long list is parsed off the event loop (src/json-work.js): 30 MB held it
// 156 to 226 ms. The answer is the one the same rows give in place.
{
  const { gapMeter, bound } = await import("./lib/ours-clock.js");
  const { jsonWork, jsonWorkState } = await import("../src/json-work.js");
  const row = (i) => ({ id: i, issuer_ca_id: 1, common_name: `host${i}.example.com`, name_value: `host${i}.example.com\nwww.host${i}.example.com`, not_before: "2026-01-01T00:00:00", not_after: "2026-12-31T00:00:00", issuer_name: "C=US, O=Example, CN=R3", serial_number: (1e6 + (i >> 1)).toString(16) });
  const bodyOf = (n) => Buffer.from(JSON.stringify(Array.from({ length: n }, (_, i) => row(i))));
  const long = bodyOf(200_000), maxMs = bound(40, 2.5).ms, short = bodyOf(400);
  await jsonWork("certs", { chunks: [new Uint8Array(Buffer.from("[]"))], limit: 1 }); // the thread is up before the timing
  // Sent in 64 KB pieces, as a connection delivers it: a Response made from one
  // buffer copies all of it in one turn, which is this test's work and not the read's.
  const streamed = (bytes) => { let at = 0; return new Response(new ReadableStream({ pull(c) { if (at >= bytes.length) return c.close(); c.enqueue(new Uint8Array(bytes.subarray(at, at += 65_536))); } }), { status: 200 }); };
  const ask = async (bytes) => { stub((url) => (isHost(url, "crt.sh") ? Promise.resolve(streamed(bytes)) : Promise.reject(new Error("unexpected host")))); try { return await tool.handler({ domain: "example.com", limit: 60 }); } finally { restore(); } };
  const keyWas = process.env.CERTSPOTTER_API_KEY;
  delete process.env.CERTSPOTTER_API_KEY;
  try {
    const before = jsonWorkState().done;
    const g = gapMeter(2, { lessCollector: true });
    const a = await ask(long);
    await new Promise((r) => setTimeout(r, 10));
    const { worstLessCollector: worst } = g.stop();
    const b = await ask(short);
    ok(long.length > 25 * 1024 * 1024 && jsonWorkState().done === before + 1 && worst < maxMs, `a ${Math.round(long.length / 1048576)} MB list is read with no long turn (${worst.toFixed(0)} ms, bound ${maxMs.toFixed(0)})`);
    ok(a.count === 60 && a.truncated === true && JSON.stringify(a.certs) === JSON.stringify(b.certs) && JSON.stringify(a.subdomains) === JSON.stringify(b.subdomains), "and answers the same certificates, one per serial, as a short list of the same rows");
    for (const [bytes, want] of [[Buffer.concat([Buffer.from("{}"), Buffer.alloc(2 << 20, 32)]), /other than a list/], [Buffer.alloc(2 << 20, 120), /non-JSON/]]) {
      let e = null; try { await ask(bytes); } catch (x) { e = x; }
      ok(e?.statusCode === 502 && want.test(e.message), `a long answer that is no list is still a 502 (${e?.message})`);
    }
  } finally { if (keyWas !== undefined) process.env.CERTSPOTTER_API_KEY = keyWas; }
}

ok(!/via crt\.sh|via certspotter/i.test(tool.description), "description does not attribute every answer to one CT search");
ok(/`source`/.test(tool.description) && "source" in tool.discovery.output.example, "description and example document the `source` field");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
