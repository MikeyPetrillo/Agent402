// Link agent identity as a perk (src/link-identity.js), never a gate:
//   - off (LINK_IDENTITY_PERK unset): no header is read or moved, a token
//     earns nothing, and the allowance claims exactly as before;
//   - on: a PrivateToken Authorization is taken off the request before any
//     gate (headers and rawHeaders), any other Authorization is left alone,
//     and two Authorization fields are held as malformed;
//   - a token is checked with Link's own verifier against a stand-in issuer
//     that signs with real keys (the SDK's LinkFixture): a genuine token is
//     verified, a corrupted one rejected, a verifier that throws or hangs is
//     "unavailable" inside the bound, and each is judged once per request;
//   - on the first-call allowance, on REAL Redis: a verified token claims
//     under its own per-address count when the ordinary one is spent, its
//     digest (never the token) is kept for the long TTL, the same token a
//     second time and a rejected or unverifiable token fall back to the
//     ordinary count, the attested count has its own cap and falls back too,
//     a released attested claim gives its count back and keeps the spent
//     mark, and a caller without a token is refused or granted exactly as
//     with the switch off.
// Requires REDIS_URL for the allowance half (under CI a missing one fails).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { randomBytes, createHash } from "node:crypto";

const REDIS = String(process.env.REDIS_URL || "").trim();
if (!REDIS) {
  const msg = "test-link-identity: no REDIS_URL; start a local Redis and export REDIS_URL=redis://127.0.0.1:26379";
  if (process.env.CI) { console.error(`FAIL - ${msg} (a missing Redis is a failure under CI)`); process.exit(1); }
  console.log(`SKIP - ${msg}`);
  process.exit(0);
}
const PREFIX = `lid${process.pid}${Date.now().toString(36)}`;
Object.assign(process.env, {
  SHARED_LIMITS_PREFIX: PREFIX, FIRST_CALL_ALLOWANCE: "on", FIRST_CALL_ALLOWANCE_SLUGS: "hash",
  FIRST_CALL_ALLOWANCE_DAILY_USD: "1", FIRST_CALL_ALLOWANCE_IP_PER_DAY: "1", STATE_DATABASE_URL: "",
});
delete process.env.LINK_IDENTITY_PERK;
delete process.env.LINK_IDENTITY_IP_PER_DAY;
const L = await import("../src/link-identity.js");
const m = await import("../src/first-call-allowance.js");
const { LinkFixture } = await import("@stripe/agent-identity/testing");
const { LinkVerifier } = await import("@stripe/agent-identity");
const { createClient } = await import("redis");

let pass = 0, failed = 0;
const ok = (c, msg) => { if (c) { pass++; console.log(`ok - ${msg}`); } else { failed++; console.error(`FAIL - ${msg}`); } };
const on = () => { process.env.LINK_IDENTITY_PERK = "on"; };
const off = () => { delete process.env.LINK_IDENTITY_PERK; };

const fx = await LinkFixture.create();
const verifier = new LinkVerifier({ origin: "https://agent402.test", fetchImpl: fx.fetchImpl(), issuerOptions: { issuer: fx.issuer } });
const linkVerify = (v) => verifier.verifyAttestation(v);
const mint = async (o) => (await fx.mint(o)).authorization;

// One token in many spellings Link's parser accepts: the scheme's case,
// spaces and a tab after it, a bare value, TOKEN=, spaces around =, added
// auth-params before and after.
const respellings = (tok) => {
  const inner = /token="([^"]+)"/.exec(tok)[1];
  return [tok, `privatetoken token="${inner}"`, `PrivateToken  token="${inner}"`, `PrivateToken\ttoken="${inner}"`, `PrivateToken token=${inner}`,
    `PrivateToken TOKEN="${inner}"`, `PrivateToken token = "${inner}"`, `PrivateToken a=1, token="${inner}"`, `PrivateToken token="${inner}", b=2`, `PRIVATETOKEN x1=1, x2=2, token=${inner}`];
};
const reqWith = (auth, extra = {}) => {
  const values = auth == null ? [] : (Array.isArray(auth) ? auth : [auth]);
  const headers = { ...extra };
  if (values.length) headers.authorization = values[0];
  const rawHeaders = [];
  for (const v of values) rawHeaders.push("Authorization", v);
  return { headers, headersDistinct: values.length ? { authorization: values } : {}, rawHeaders };
};

// ---- intake -----------------------------------------------------------------
{
  const tok = await mint();
  off();
  const r0 = reqWith(tok);
  L.takeLinkAttestation(r0);
  ok(r0.headers.authorization === tok && r0.rawHeaders.length === 2 && !L.carriesLinkAttestation(r0), "off: a PrivateToken Authorization is not read or moved");
  ok((await L.linkAttestationOf(r0, { verify: linkVerify })).state === "none", "off: nothing is held, so nothing is verified");
  on();
  const r1 = reqWith(tok, { "payment-signature": "abc" });
  L.takeLinkAttestation(r1);
  ok(!("authorization" in r1.headers) && r1.rawHeaders.length === 0 && L.carriesLinkAttestation(r1) && r1.headers["payment-signature"] === "abc", "on: a PrivateToken Authorization leaves headers and rawHeaders before any gate; the payment header stays");
  for (const other of ["Payment eyJhIjoxfQ", "Bearer a402_abc", "L402 mac:00"]) {
    const r = reqWith(other);
    L.takeLinkAttestation(r);
    ok(r.headers.authorization === other && r.rawHeaders.length === 2 && !L.carriesLinkAttestation(r), `on: another scheme is left for its gate (${other.split(" ")[0]})`);
  }
  const twice = reqWith([tok, "Payment x"]);
  L.takeLinkAttestation(twice);
  ok(!("authorization" in twice.headers) && twice.rawHeaders.length === 0 && (await L.linkAttestationOf(twice, { verify: linkVerify })).state === "malformed", "on: two Authorization fields with a PrivateToken are removed and held as malformed, never verified");
  const long = reqWith(`PrivateToken token="${"A".repeat(L.AAT_MAX_CHARS)}"`);
  L.takeLinkAttestation(long);
  ok((await L.linkAttestationOf(long, { verify: () => { throw new Error("must not run"); } })).state === "malformed", "on: a value over the verifier's bound is malformed without a verification");
}

// ---- verification -----------------------------------------------------------
{
  on();
  const good = reqWith(await mint()); L.takeLinkAttestation(good);
  let calls = 0;
  const counted = (v) => { calls++; return linkVerify(v); };
  const v1 = await L.linkAttestationOf(good, { verify: counted });
  const v2 = await L.linkAttestationOf(good, { verify: counted });
  ok(v1.state === "verified" && /^[0-9a-f]{64}$/.test(v1.digest) && v2 === v1 && calls === 1, `a genuine token is verified once per request, with a SHA-256 digest (${v1.state})`);
  const bad = reqWith(await mint({ corruptAuthenticator: true })); L.takeLinkAttestation(bad);
  const vb = await L.linkAttestationOf(bad, { verify: linkVerify });
  ok(vb.state === "rejected" && vb.code === "invalid_private_token", `a corrupted token is rejected (${vb.code})`);
  const other = await LinkFixture.create();
  const foreign = reqWith((await other.mint()).authorization); L.takeLinkAttestation(foreign);
  ok((await L.linkAttestationOf(foreign, { verify: linkVerify })).state === "rejected", "a token signed by a key the issuer does not publish is rejected");
  const down = reqWith(await mint()); L.takeLinkAttestation(down);
  ok((await L.linkAttestationOf(down, { verify: async () => { throw new Error("network"); } })).state === "unavailable", "a verifier that throws reads unavailable");
  const hung = reqWith(await mint()); L.takeLinkAttestation(hung);
  const t0 = Date.now();
  const vh = await L.linkAttestationOf(hung, { verify: () => new Promise(() => {}), timeoutMs: 150 });
  ok(vh.state === "unavailable" && Date.now() - t0 < 1_500, `a verifier that never answers reads unavailable inside the bound (${Date.now() - t0} ms)`);
  const iu = reqWith(await mint()); L.takeLinkAttestation(iu);
  ok((await L.linkAttestationOf(iu, { verify: async () => ({ valid: false, failures: [{ code: "issuer_unavailable" }] }) })).state === "unavailable", "the SDK's issuer_unavailable reads unavailable, not rejected");
  // The digest is of the decoded token's signed input, so every spelling of
  // one token is one mark and two tokens are two.
  const tok = await mint();
  const { parsePrivateTokenCredential, parseToken } = await import("@stripe/agent-identity");
  const input = parseToken(parsePrivateTokenCredential(tok)).tokenInput;
  ok(await L.attestationDigest(tok) === createHash("sha256").update(input).digest("hex"), "the digest is SHA-256 of the decoded token's signed input, not of the header text");
  const spelled = respellings(tok);
  const digests = new Set(await Promise.all(spelled.map((v) => L.attestationDigest(v))));
  const valid = (await Promise.all(spelled.map((v) => linkVerify(v)))).filter((r) => r.valid === true).length;
  ok(valid === spelled.length && digests.size === 1, `${spelled.length} spellings of one token all verify and have one digest (${valid} valid, ${digests.size} digests)`);
  ok(await L.attestationDigest(await mint()) !== await L.attestationDigest(tok), "CONTROL: another token has another digest");
  ok(await L.attestationDigest("x") === null && await L.attestationDigest('PrivateToken token="AAAA"') === null, "a value that holds no well-formed token has no digest");
  const fake = reqWith('PrivateToken token="AAAA"'); L.takeLinkAttestation(fake);
  ok((await L.linkAttestationOf(fake, { verify: async () => ({ valid: true }) })).state === "rejected", "a valid verdict on a value that holds no well-formed token is refused, never verified without a mark");
}

// ---- the allowance claim on REAL Redis ---------------------------------------
const NET = "eip155:8453";
const DEF = { route: "POST /api/hash", slug: "hash", price: "$0.001" };
const RUN = randomBytes(8).toString("hex");
let n = 0;
const wallet = () => "0x" + RUN + (++n).toString(16).padStart(24, "0");
function payment(from) {
  const nonce = "0x" + randomBytes(32).toString("hex");
  const accepted = { scheme: "exact", network: NET, amount: "1000", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", payTo: "0x000000000000000000000000000000000000dead", maxTimeoutSeconds: 60 };
  const payload = { x402Version: 2, accepted, payload: { signature: "0x" + "11".repeat(65), authorization: { from, to: accepted.payTo, value: "1000", validAfter: "0", validBefore: "9999999999", nonce } } };
  return { header: Buffer.from(JSON.stringify(payload)).toString("base64") };
}
function call(auth) {
  const pay = payment(wallet());
  const r = reqWith(auth, { "payment-signature": pay.header });
  const res = { statusCode: 200, hdrs: {}, setHeader(k, v) { this.hdrs[String(k).toLowerCase()] = v; return this; }, getHeader(k) { return this.hdrs[String(k).toLowerCase()]; }, json(b) { this.sent = b; return this; } };
  const req = { ...r, header: (k) => r.headers[String(k).toLowerCase()], body: {}, method: "POST", path: "/api/hash", res };
  L.takeLinkAttestation(req);
  return { req, res };
}
let ipN = 0;
const newIp = () => `10.77.${Math.floor(++ipN / 250)}.${ipN % 250}`;
const claim = ({ req, res }, ip, { balance = 10n ** 12n, verify = linkVerify } = {}) => m.claimFirstCallAllowance(req, res, DEF, { ip, hasPaidSale: () => false, readBalance: async () => balance, linkVerify: verify });
const finish = async (c) => { c.res.statusCode = 500; await m.finishFirstCallAllowance(c.req); };

const redis = createClient({ url: REDIS });
await redis.connect();
const spentKeyOf = async (digest) => (await redis.keys(`*fca-aat*${digest}*`))[0] || null;
try {
  on();
  // 1. The ordinary count is spent; a verified token claims under its own.
  {
    const ip = newIp();
    const plain = call(null);
    const a1 = await claim(plain, ip);
    ok(a1.granted === true && a1.attested === false && !/fca-ipa/.test(a1.keys.ip), "a caller without a token takes the ordinary per-address place");
    const plain2 = call(null);
    const a2 = await claim(plain2, ip);
    ok(a2.granted === false && a2.reason === "address cap", `a second caller without a token from that address is refused as before (${a2.reason})`);
    const tok = await mint();
    const withTok = call(tok);
    const a3 = await claim(withTok, ip);
    ok(a3.granted === true && a3.attested === true && /fca-ipa/.test(a3.keys.ip), `a verified token claims under its own per-address count (${a3.reason || "granted"})`);
    const digest = await L.attestationDigest(tok);
    const k = await spentKeyOf(digest);
    const ttl = k ? await redis.ttl(k) : -2;
    ok(!!k && ttl > 399 * 86_400 && ttl <= L.AAT_SPENT_TTL_SECONDS, `the token's digest is kept for the long TTL (${ttl}s)`);
    const stored = JSON.stringify(await Promise.all((await redis.keys(`*${PREFIX}*`)).map(async (key) => [key, await redis.type(key) === "string" ? await redis.get(key) : null])));
    ok(!stored.includes(tok.slice(20, 60)), "the token itself is nowhere on the store");
    ok(/link-attested/.test(m.allowanceGrantLogLine(a3)) && !/link-attested/.test(m.allowanceGrantLogLine(a1)), "the grant log line marks an attested grant only");
    // 2. The same token again: spent, so the ordinary count decides (spent here).
    const again = call(tok);
    const a4 = await claim(again, ip);
    ok(a4.granted === false && a4.reason === "address cap" && a4.attested !== true, `the same token a second time earns nothing: the ordinary count decides (${a4.reason})`);
    ok(L.linkIdentityStatus().counts.spent >= 1, "the spent token is counted");
    // 3. A rejected token, and an unverifiable one, fall back the same way.
    const a5 = await claim(call(await mint({ corruptAuthenticator: true })), ip);
    ok(a5.granted === false && a5.reason === "address cap", `a rejected token earns nothing (${a5.reason})`);
    const a6 = await claim(call(await mint()), ip, { verify: async () => { throw new Error("down"); } });
    ok(a6.granted === false && a6.reason === "address cap", `an unverifiable token earns nothing and refuses nothing more (${a6.reason})`);
    for (const c of [plain, withTok]) await finish(c);
  }
  // 3b. One token in many spellings claims once: each spelling verifies, and
  // the spent mark is the decoded token's, so every spelling after the first
  // is spent and the ordinary count (spent here) decides. Two different
  // tokens each claim (the control).
  {
    process.env.LINK_IDENTITY_IP_PER_DAY = "20";
    const ip = newIp();
    const plain = call(null);
    await claim(plain, ip);
    const tok = await mint();
    const spelled = respellings(tok);
    const held = [];
    let attestedN = 0;
    for (const v of spelled) {
      const c = call(v);
      const r = await claim(c, ip);
      if (r.attested === true) { attestedN++; held.push(c); }
    }
    ok(attestedN === 1, `one token in ${spelled.length} spellings from one address earns one attested grant (${attestedN})`);
    const other1 = call(await mint()), other2 = call(await mint());
    const o1 = await claim(other1, ip), o2 = await claim(other2, ip);
    ok(o1.attested === true && o2.attested === true, "CONTROL: two different tokens from that address each claim an attested grant");
    const elsewhere = await claim(call(spelled[4]), newIp());
    ok(elsewhere.attested !== true, `a respelling from another address is spent too (${elsewhere.reason || "granted, not attested"})`);
    delete process.env.LINK_IDENTITY_IP_PER_DAY;
    for (const c of [plain, ...held, other1, other2]) await finish(c);
  }
  // 3c. A token spent before the mark was the decoded token's (2.28.6) is
  // marked by the digest of its header text: it stays spent, as it was sent
  // and respelled, and the old mark is only read.
  {
    process.env.LINK_IDENTITY_IP_PER_DAY = "20";
    const ip = newIp();
    const plain = call(null);
    await claim(plain, ip);
    const old = await mint(), unspent = await mint();
    const probe = call(unspent), p1 = await claim(probe, ip);
    ok(p1.attested === true, "CONTROL: a token with no mark of either kind claims an attested grant");
    const like = await spentKeyOf(await L.attestationDigest(unspent));
    await redis.set(like.replace(await L.attestationDigest(unspent), createHash("sha256").update(old).digest("hex")), "1");
    const before = (await redis.keys("*fca-aat*")).length;
    // A bare (unquoted) value was a spelling of its own under the former mark.
    const std = /"([^"]+)"/.exec(old)[1].replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
    const bytes = Buffer.from(std, "base64"), read = new Set(await L.formerAttestationDigests(old));
    const bare = [bytes.toString("base64"), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url")].filter((t) => !read.has(createHash("sha256").update(`PrivateToken token=${t}`).digest("hex")));
    ok(bare.length === 0, `the marks of the unquoted spellings are read too (missing: ${bare.length})`);
    const again = [];
    for (const v of [old, respellings(old)[1], respellings(old)[4]]) again.push((await claim(call(v), ip)).attested === true);
    ok(again.every((x) => !x), `a token spent under its former mark is not claimed again, as sent or respelled (${again})`);
    ok((await redis.keys("*fca-aat*")).length === before, "nothing new is kept for it");
    // A token spent before under another case of the scheme or of the
    // parameter name, presented now as usually written, is still spent.
    const cased = [];
    for (const respell of [(i) => `privatetoken token="${i}"`, (i) => `PRIVATETOKEN token=${i}`, (i) => `PrivateToken TOKEN="${i}"`, (i) => `privatetoken Token=${i}`]) {
      const t = await mint(), was = respell(/token="([^"]+)"/.exec(t)[1]);
      await redis.set(like.replace(await L.attestationDigest(unspent), createHash("sha256").update(was).digest("hex")), "1");
      cased.push((await claim(call(t), ip)).attested === true);
    }
    ok(cased.every((x) => !x), `a token spent under another case of the scheme or parameter name is not claimed again (${cased})`);
    delete process.env.LINK_IDENTITY_IP_PER_DAY;
    for (const c of [plain, probe]) await finish(c);
  }
  // 4. The attested count has its own cap; past it, the ordinary count decides.
  {
    process.env.LINK_IDENTITY_IP_PER_DAY = "1";
    const ip = newIp();
    const t1 = call(await mint());
    const b1 = await claim(t1, ip);
    const t2 = call(await mint());
    const b2 = await claim(t2, ip);
    ok(b1.attested === true && b2.granted === true && b2.attested === false && !/fca-ipa/.test(b2.keys.ip), "past the attested cap a verified token falls back to the ordinary place, still free");
    const t3 = call(await mint());
    const b3 = await claim(t3, ip);
    ok(b3.granted === false && b3.reason === "address cap", `with both counts spent the call is refused a grant as before (${b3.reason})`);
    delete process.env.LINK_IDENTITY_IP_PER_DAY;
    for (const c of [t1, t2]) await finish(c);
  }
  // 5. A released attested claim gives its count back and keeps the spent mark.
  {
    process.env.LINK_IDENTITY_IP_PER_DAY = "1";
    const ip = newIp();
    const tok = await mint();
    const short = call(tok);
    const c1 = await claim(short, ip, { balance: 1n });
    ok(c1.granted === false && c1.reason === "balance", `a short balance releases the claim (${c1.reason})`);
    ok(!!(await spentKeyOf(await L.attestationDigest(tok))), "the released claim's token stays spent");
    const fresh = call(await mint());
    const c2 = await claim(fresh, ip);
    ok(c2.granted === true && c2.attested === true, "the attested count was given back: a new token from that address claims it");
    delete process.env.LINK_IDENTITY_IP_PER_DAY;
    await finish(fresh);
  }
  // 6. Off: a token earns nothing, and the header reaches the gates.
  {
    off();
    const ip = newIp();
    const p = call(null);
    await claim(p, ip);
    const tok = await mint();
    const t = call(tok);
    ok(t.req.headers.authorization === tok, "off: the Authorization header is still on the request");
    const d = await claim(t, ip);
    ok(d.granted === false && d.reason === "address cap" && !(await spentKeyOf(await L.attestationDigest(tok))), `off: a token earns nothing and nothing is kept (${d.reason})`);
    await finish(p);
  }
} finally {
  off();
  const keys = await redis.keys(`*${PREFIX}*`);
  if (keys.length) await redis.del(keys);
  await redis.quit();
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
