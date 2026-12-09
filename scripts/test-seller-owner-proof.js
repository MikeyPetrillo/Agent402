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
//  - the answer is never cached and varies on the proof header.
//
//   node scripts/test-seller-owner-proof.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";

const { createOwnerProof, createOwnerDetailRoute, digestOf, OWNER_PROOF_PATH, OWNER_DETAIL_PATH, presentedSecret } = await import("../src/seller-owner-proof.js");
const { readOriginMarker } = await import("../src/x402-index.js");
const { createLimiter } = await import("../src/rate-limit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const A = "https://a.example", B = "https://b.example", GONE = "https://moved.example";
const SECRET_A = "a-owner-secret-0123456789abcdefghijklmnop";
const SECRET_B = "b-owner-secret-0123456789abcdefghijklmnop";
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
reads.length = 0;
ok((await proof.verify("https://unlisted.example", SECRET_A)).reason === "not-indexed" && reads.length === 0, "a seller the index does not hold is never read");
ok((await proof.verify(A, "")).reason === "malformed" && reads.length === 0, "no secret: refused, nothing read");
reads.length = 0;
for (let i = 0; i < 5; i++) await proof.verify(A, SECRET_A);
ok(reads.length === 0, "a proven verdict is kept: repeated calls read nothing");
await Promise.all([proof.verify(B, "c-owner-secret-0123456789abcdefghijklmnop"), proof.verify(B, "c-owner-secret-0123456789abcdefghijklmnop")]);
ok(reads.length === 1, `two calls at once with one secret make one read (${reads.length})`);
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
} finally { server.close(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
