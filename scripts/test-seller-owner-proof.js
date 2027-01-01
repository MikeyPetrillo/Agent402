// A seller reads its own reputation detail free once it proves it controls its
// origin (src/seller-owner-proof.js): the origin serves, at
// /.well-known/agent402-owner, the SHA-256 digest of a secret the caller
// presents. Read with the succession check's marker reader (readOriginMarker,
// src/x402-index.js) over a stub fetch: never a live host.
//
// What this pins:
//  - a proven owner of A reads A's detail free (the tool's own answer, marked);
//  - the same secret is no proof for B, whose origin does not serve its digest;
//  - no proof, a malformed one, or a wrong secret: 403 with the steps and the
//    paid route, and the detail is never built;
//  - a marker served from another host (a redirect off the origin) is no proof;
//  - a seller the index does not hold is never read (404, no fetch);
//  - verdicts are kept briefly, so repeated calls cost the seller no reads;
//  - the marker document is kept per seller, so many secrets cost one read,
//    and reads across sellers are capped (past the cap: busy, 503), reads one
//    caller started are capped per caller network (an IPv6 caller is its
//    /48, an IPv4 caller its /24; past
//    it: 429), and a marker read that does not answer ends at its own short
//    timeout, freeing its slot;
//  - the answer is never cached and varies on the proof header.
//
//   node scripts/test-seller-owner-proof.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import express from "express";
import { randomBytes } from "node:crypto";

const { createOwnerProof, createOwnerDetailRoute, digestOf, OWNER_PROOF_PATH, OWNER_DETAIL_PATH, presentedSecret } = await import("../src/seller-owner-proof.js");
const { readOriginMarker } = await import("../src/x402-index.js");
const { createLimiter } = await import("../src/rate-limit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const A = "https://a.example", B = "https://b.example", GONE = "https://moved.example";
// Secrets are made at run time (43 base64url characters), never typed.
const newSecret = () => randomBytes(32).toString("base64url");
const SECRET_A = newSecret();
const SECRET_B = newSecret();
const SECRET_C = newSecret();
// What each stub origin serves at the owner path.
const served = {
  [`${A}${OWNER_PROOF_PATH}`]: { body: { reputationProof: digestOf(SECRET_A) }, finalUrl: `${A}${OWNER_PROOF_PATH}` },
  [`${B}${OWNER_PROOF_PATH}`]: { body: { reputationProof: [digestOf(SECRET_B)] }, finalUrl: `${B}${OWNER_PROOF_PATH}` },
  // An origin whose path redirects to another host that serves A's digest.
  [`${GONE}${OWNER_PROOF_PATH}`]: { body: { reputationProof: digestOf(SECRET_A) }, finalUrl: `https://elsewhere.example${OWNER_PROOF_PATH}` },
};
const reads = [];
const fetchImpl = async (url) => {
  reads.push(url);
  const s = served[url];
  if (!s) return { ok: false, status: 404, url, text: async () => "" };
  return { ok: true, status: 200, url: s.finalUrl, text: async () => JSON.stringify(s.body) };
};
const INDEXED = new Set([A, B, GONE]);
let clock = 1_800_000_000_000;
const proof = createOwnerProof({ readMarker: (origin, path) => readOriginMarker(origin, path, { fetchImpl }), isIndexed: (k) => INDEXED.has(k), now: () => clock });

// ---- the proof itself ----
ok(presentedSecret(SECRET_A) === SECRET_A && presentedSecret("short") === null && presentedSecret(`${"x".repeat(40)} y`) === null, "a secret is 32 to 200 safe characters");
ok((await proof.verify(A, SECRET_A)).ok === true, "the owner of A proves A");
ok((await proof.verify(B, SECRET_A)).ok === false, "A's secret is no proof for B");
ok((await proof.verify(B, SECRET_B)).ok === true, "B's own secret proves B (a list of digests is read)");
ok((await proof.verify(GONE, SECRET_A)).ok === false, "a marker served from another host is no proof");
// One host, several sellers: the marker counts only at the well-known path itself.
{
  const S = "https://shared.example", P = `${S}/a`, H = "http://plain.example";
  const at = async (key, finalUrl) => (await createOwnerProof({ readMarker: (o, p) => readOriginMarker(o, p, { fetchImpl: async () => ({ ok: true, status: 200, url: finalUrl, text: async () => JSON.stringify({ reputationProof: digestOf(SECRET_A) }) }) }), isIndexed: () => true, now: () => clock }).verify(key, SECRET_A)).ok;
  ok(await at(S, `${S}${OWNER_PROOF_PATH}`) === true && await at(P, `${P}${OWNER_PROOF_PATH}`) === true, "control: a root and a path seller each prove themselves at their own path");
  ok(await at(S, `${P}${OWNER_PROOF_PATH}`) === false && await at(S, `${P}/x.json`) === false, "a root redirected into another seller's folder is not proven by that folder");
  ok(await at(P, `${P}/b${OWNER_PROOF_PATH}`) === false && await at(P, `${S}${OWNER_PROOF_PATH}`) === false, "nor a path seller by a seller under it, or by the root");
  ok(await at(S, `${S}${OWNER_PROOF_PATH}/`) === true && await at(P, `${P}${OWNER_PROOF_PATH}/`) === true, "a trailing slash on the same path is the same file");
  ok(await at(H, `https://plain.example${OWNER_PROOF_PATH}`) === true && await at(H, `https://plain.example${OWNER_PROOF_PATH}/`) === true, "a site that moves http to https on its own host proves itself");
  ok(await at(H, `https://plain.example/a${OWNER_PROOF_PATH}`) === false && await at(H, `https://plain.example:8443${OWNER_PROOF_PATH}`) === false && await at(S, `http://shared.example${OWNER_PROOF_PATH}`) === false && await at(H, `https://other.example${OWNER_PROOF_PATH}`) === false, "that move excuses no folder, port, downgrade or other host");
}
reads.length = 0;
ok((await proof.verify("https://unlisted.example", SECRET_A)).reason === "not-indexed" && reads.length === 0, "a seller the index does not hold is never read");
ok((await proof.verify(A, "")).reason === "malformed" && reads.length === 0, "no secret: refused, nothing read");
reads.length = 0;
for (let i = 0; i < 5; i++) await proof.verify(A, SECRET_A);
ok(reads.length === 0, "a proven verdict is kept: repeated calls read nothing");
clock += 2 * 60_000; // past the refusal window, so B is read again
await Promise.all([proof.verify(B, SECRET_C), proof.verify(B, SECRET_C)]);
ok(reads.length === 1, `two calls at once with one secret make one read (${reads.length})`);
// Many secrets for one seller: the document is read once and every digest is
// checked against the kept copy (a new secret is no reason to read again).
{
  clock += 2 * 60_000;
  reads.length = 0;
  const results = await Promise.all(Array.from({ length: 30 }, () => proof.verify(B, newSecret())));
  for (let i = 0; i < 30; i++) results.push(await proof.verify(B, newSecret()));
  ok(reads.length === 1 && results.length === 60 && results.every((r) => r.ok === false && r.reason === "not-served"), `60 different secrets for one seller make one read (${reads.length})`);
  ok((await proof.verify(B, SECRET_B)).ok === true && reads.length === 1, "the kept copy still proves the secret it names, with no read");
  clock += 30_000;
  for (let i = 0; i < 10; i++) await proof.verify(B, newSecret());
  ok(reads.length === 1, `inside a minute of the last read, new secrets read nothing (${reads.length})`);
  clock += 31_000;
  await proof.verify(B, newSecret());
  ok(reads.length === 2, `a minute after the last read, an unnamed secret reads once more (${reads.length})`);
}
// Reads across sellers are capped: past MAX_READS_IN_FLIGHT a call for another
// seller is answered busy, never queued, and reads nothing.
{
  const { MAX_READS_IN_FLIGHT } = await import("../src/seller-owner-proof.js");
  const gates = []; let started = 0; let open = false;
  const slow = createOwnerProof({ readMarker: () => { started++; return open ? Promise.resolve(null) : new Promise((r) => gates.push(r)); }, isIndexed: () => true, now: () => clock });
  const held = Array.from({ length: MAX_READS_IN_FLIGHT }, (_, i) => slow.verify(`https://s${i}.example`, SECRET_A, { caller: `198.${i}.0.1` })); // a provider block each (see below)
  const over = await Promise.race([slow.verify("https://over.example", SECRET_A, { caller: "203.0.113.9" }), new Promise((r) => setTimeout(() => r({ ok: false, reason: "queued behind the reads" }), 1000))]);
  ok(over.ok === false && over.reason === "busy" && started === MAX_READS_IN_FLIGHT && slow.reading() === MAX_READS_IN_FLIGHT, `past ${MAX_READS_IN_FLIGHT} reads in flight another seller is answered busy and not read (${over.reason}, ${started} reads)`);
  open = true;
  for (const g of gates) g(null);
  await Promise.all(held);
  ok(slow.reading() === 0 && (await slow.verify("https://over.example", SECRET_A)).reason === "not-served" && started === MAX_READS_IN_FLIGHT + 1, "once the reads end, the next seller is read");
}
// One provider-sized block cannot hold the pool: a /48 or a /24 each is cheap
// to multiply, and eight of them naming sellers whose origins hang held all
// MAX_READS_IN_FLIGHT slots. The callers of one IPv6 /32 or one IPv4 /16 hold
// at most MAX_READS_PER_BLOCK together; an owner elsewhere is still read.
{
  const { MAX_READS_PER_CALLER, MAX_READS_PER_BLOCK, MAX_READS_IN_FLIGHT } = await import("../src/seller-owner-proof.js");
  ok(MAX_READS_PER_BLOCK >= MAX_READS_PER_CALLER && MAX_READS_PER_BLOCK <= MAX_READS_IN_FLIGHT / 4, `per-block cap ${MAX_READS_PER_BLOCK} (pool ${MAX_READS_IN_FLIGHT}, per caller ${MAX_READS_PER_CALLER})`);
  for (const [name, callerOf, owner] of [
    ["IPv6 /48s of one /32", (i) => `2001:db8:${(i + 1).toString(16)}:1::1`, "2001:db9:1:1::1"],
    ["IPv4 /24s of one /16", (i) => `198.51.${i}.7`, "198.52.0.7"],
  ]) {
    const gates = [], readOf = [], mine = "https://mine.example";
    let open = false;
    const pool = createOwnerProof({ readMarker: (k) => { readOf.push(k); return k === mine ? Promise.resolve({ reputationProof: digestOf(SECRET_A) }) : open ? Promise.resolve(null) : new Promise((r) => gates.push(r)); }, isIndexed: () => true, now: () => clock, readTimeoutMs: 60_000 });
    // Eight networks of the block, two hanging sellers each: all sixteen slots, before.
    const tries = [];
    for (let i = 0; i < MAX_READS_IN_FLIGHT / MAX_READS_PER_CALLER; i++) for (let j = 0; j < MAX_READS_PER_CALLER; j++) tries.push(pool.verify(`https://hang-${i}-${j}.example`, SECRET_A, { caller: callerOf(i) }));
    await new Promise((r) => setTimeout(r, 20));
    const turnedAway = (await Promise.all(tries.map((t) => Promise.race([t, new Promise((r) => setTimeout(() => r({ reason: "held" }), 30))])))).filter((v) => v.reason === "busy").length;
    ok(pool.reading() === MAX_READS_PER_BLOCK && readOf.length === MAX_READS_PER_BLOCK && turnedAway === MAX_READS_IN_FLIGHT - MAX_READS_PER_BLOCK, `${name}: ${MAX_READS_PER_BLOCK} of the block's ${MAX_READS_IN_FLIGHT} reads are in flight, the rest answered busy and not read (${pool.reading()}, ${turnedAway})`);
    const real = await Promise.race([pool.verify(mine, SECRET_A, { caller: owner }), new Promise((r) => setTimeout(() => r({ ok: false, reason: "queued" }), 1000))]);
    ok(real.ok === true, `${name}: an owner in another block is read and proven meanwhile (${real.reason || "ok"})`);
    open = true;
    for (const g of gates) g(null);
    await Promise.all(tries);
    const after = await pool.verify("https://later.example", SECRET_A, { caller: callerOf(0) });
    ok(pool.reading() === 0 && after.reason === "not-served" && readOf.includes("https://later.example"), `${name}: the block's slots are free once its reads end`);
  }
}
// One caller cannot hold the pool: reads it started are capped per caller
// (its network: an IPv6 address counts by its /48, an IPv4 address by its
// /24, so one party's many /64s are one caller), another caller is
// still read, and a read that hangs ends at the marker timeout.
{
  const { MAX_READS_PER_CALLER, MAX_READS_IN_FLIGHT, MARKER_READ_TIMEOUT_MS } = await import("../src/seller-owner-proof.js");
  ok(MAX_READS_PER_CALLER >= 1 && MAX_READS_PER_CALLER < MAX_READS_IN_FLIGHT / 4 && MARKER_READ_TIMEOUT_MS > 0 && MARKER_READ_TIMEOUT_MS <= 5_000, `per-caller cap ${MAX_READS_PER_CALLER} (pool ${MAX_READS_IN_FLIGHT}), marker read timeout ${MARKER_READ_TIMEOUT_MS} ms`);
  const gates = []; const readOf = [];
  const owner = "https://owner.example";
  const hang = createOwnerProof({ readMarker: (k) => { readOf.push(k); return k === owner ? Promise.resolve({ reputationProof: digestOf(SECRET_A) }) : new Promise((r) => gates.push(r)); }, isIndexed: () => true, now: () => clock, readTimeoutMs: 60_000 });
  const mine = Array.from({ length: MAX_READS_PER_CALLER }, (_, i) => hang.verify(`https://dead${i}.example`, SECRET_A, { caller: `2001:db8:1:1::${i + 1}` }));
  const sameNet = await Promise.race([hang.verify("https://dead-next.example", SECRET_A, { caller: "2001:db8:1:1:ffff::9" }), new Promise((r) => setTimeout(() => r({ reason: "queued" }), 1000))]);
  ok(sameNet.ok === false && sameNet.reason === "caller-busy" && !readOf.some((k) => k === "https://dead-next.example") && hang.readingFor("2001:db8:1:1::77") === MAX_READS_PER_CALLER, `a caller past ${MAX_READS_PER_CALLER} reads in flight is answered busy from any address in its /64, and nothing is read (${sameNet.reason})`);
  const sameWide = await Promise.race([hang.verify("https://dead-next2.example", SECRET_A, { caller: "2001:db8:1:7f::9" }), new Promise((r) => setTimeout(() => r({ reason: "queued" }), 1000))]);
  ok(sameWide.reason === "caller-busy" && !readOf.some((k) => k === "https://dead-next2.example") && hang.readingFor("2001:db8:1:ab::1") === MAX_READS_PER_CALLER, `another /64 of the same /48 is the same caller: answered busy, nothing read (${sameWide.reason})`);
  const v4 = [hang.verify("https://dead-v4a.example", SECRET_A, { caller: "198.51.100.7" }), hang.verify("https://dead-v4b.example", SECRET_A, { caller: "198.51.100.8" })];
  const v4Next = await Promise.race([hang.verify("https://dead-v4c.example", SECRET_A, { caller: "198.51.100.200" }), new Promise((r) => setTimeout(() => r({ reason: "queued" }), 1000))]);
  ok(v4Next.reason === "caller-busy" && !readOf.some((k) => k === "https://dead-v4c.example"), `an IPv4 caller counts by its /24 (${v4Next.reason})`);
  pushAll(mine, v4);
  const real = await hang.verify(owner, SECRET_A, { caller: "2001:db8:2:1::1" });
  ok(real.ok === true, "another caller's correct proof is still read while the first caller's reads hang");
  for (const g of gates) g(null);
  await Promise.all(mine);
  ok(hang.readingFor("2001:db8:1:1::1") === 0 && hang.reading() === 0, "a caller's slots are free once its reads end");
  const quick = createOwnerProof({ readMarker: () => new Promise(() => {}), isIndexed: () => true, now: () => clock, readTimeoutMs: 50 });
  const t0 = Date.now();
  const timedOut = await Promise.race([quick.verify("https://hangs.example", SECRET_A, { caller: "192.0.2.1" }), new Promise((r) => setTimeout(() => r({ reason: "still held" }), 2000))]);
  ok(timedOut.reason === "not-served" && quick.reading() === 0 && quick.readingFor("192.0.2.1") === 0 && Date.now() - t0 < 1500, `a marker read that never answers ends at its timeout and frees its slots (${timedOut.reason})`);
  const src = (await import("./lib/server-source.js")).serverSource();
  ok(/readOriginMarker\(origin, path, \{ timeoutMs: MARKER_READ_TIMEOUT_MS \}\)/.test(src), "the server reads owner markers with the marker timeout, not the fetcher's default");
}
clock += 11 * 60_000;
reads.length = 0;
await proof.verify(A, SECRET_A);
ok(reads.length === 1, "after the verdict's time the marker is read again");

// ---- the route ----
const built = [];
const app = express();
app.get(OWNER_DETAIL_PATH, createOwnerDetailRoute({
  ownerProof: proof, baseUrl: "https://agent402.example", limiter: createLimiter("owner-proof-test", { perMin: 1000, perHour: 1000 }),
  resolveKey: (raw) => (/^(https:\/\/)?a\.example$/.test(raw) ? A : /^(https:\/\/)?b\.example$/.test(raw) ? B : null),
  readiness: () => ({ ready: true }),
  detail: (key) => { built.push(key); return { seller: key, listed: true, reputation: { recordState: "ready" } }; },
}));
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const url = (seller) => `http://127.0.0.1:${server.address().port}${OWNER_DETAIL_PATH}?seller=${encodeURIComponent(seller)}`;
try {
  const own = await fetch(url("a.example"), { headers: { "X-Agent402-Owner-Proof": SECRET_A } });
  const ownBody = await own.json();
  ok(own.status === 200 && ownBody.seller === A && ownBody.ownerProof?.verified === true && built.join() === A, `a proven owner reads its own detail free (${own.status})`);
  ok(/no-store/.test(own.headers.get("cache-control") || "") && /x-agent402-owner-proof/i.test(own.headers.get("vary") || ""), "the answer is never cached and varies on the proof header");
  built.length = 0;
  const other = await fetch(url("b.example"), { headers: { "X-Agent402-Owner-Proof": SECRET_A } });
  const otherBody = await other.json();
  ok(other.status === 403 && built.length === 0 && /does not serve/.test(otherBody.error) && /\/api\/seller-reputation\?seller=/.test(otherBody.paidDetail), `the owner of A cannot read B free: 403 naming the paid route (${other.status})`);
  const none = await fetch(url("a.example"));
  const noneBody = await none.json();
  ok(none.status === 403 && built.length === 0 && /X-Agent402-Owner-Proof/.test(noneBody.error) && /agent402-owner/.test(noneBody.how), `no proof: 403 with the steps (${none.status})`);
  const unknown = await fetch(url("nobody.example"), { headers: { "X-Agent402-Owner-Proof": SECRET_A } });
  ok(unknown.status === 404 && built.length === 0, `a seller the index does not hold: 404 (${unknown.status})`);
  ok((await fetch(url(""))).status === 400, "no seller named: 400");
  {
    const capped = express();
    capped.get(OWNER_DETAIL_PATH, createOwnerDetailRoute({
      ownerProof: { verify: async (k, sec, { caller } = {}) => (caller ? { ok: false, reason: "caller-busy" } : { ok: false, reason: "malformed" }) }, baseUrl: "https://agent402.example",
      limiter: createLimiter("owner-proof-test-cap", { perMin: 1000, perHour: 1000 }), resolveKey: () => A, readiness: () => ({ ready: true }), detail: () => ({}),
    }));
    const s2 = await new Promise((r) => { const s = capped.listen(0, "127.0.0.1", () => r(s)); });
    try {
      const r = await fetch(`http://127.0.0.1:${s2.address().port}${OWNER_DETAIL_PATH}?seller=a.example`, { headers: { "X-Agent402-Owner-Proof": SECRET_A } });
      ok(r.status === 429 && r.headers.get("retry-after") === "5", `a caller past its own reads in flight is answered 429 with Retry-After, named by its address (${r.status})`);
    } finally { s2.close(); }
  }
} finally { server.close(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
