// Operator passkeys (src/webauthn.js, src/operator-passkeys.js): the WebAuthn
// checks offline, then the sign-in end to end on a booted server with a
// software authenticator (scripts/lib/soft-authenticator.js).
//
// Offline: the CBOR reader's bounds; a registration and an assertion of each
// key type accepted (the live control), and each refused with one field bent:
// wrong origin, wrong rpId, wrong type, user verification or presence
// missing, a bad signature, a counter that went back; a challenge used once,
// for its purpose and binding, and not after it expires; two concurrent uses
// of one challenge, one taken.
// Booted: a scoped person's session refused enrollment (403, its routes
// unchanged, the shared token's sign-in not locked out) while the owner
// actor enrolls; enrollment refused while OPERATOR_PASSKEY_ENROLL is off and to a
// header token; a passkey enrolled from a token session; then the token
// sign-in refused alike for the right and a wrong token, the token session
// closed, header-token automation unchanged; a passkey sign-in opens a
// session; a reused challenge, an unknown credential, a wrong origin, a
// missing UV flag and a counter regression refused (the last marks the
// credential); correct passkey sign-ins past the sign-in budget from one
// address all pass while refused ones spend it, and options are paced;
// removal only from a passkey session; every step in the access record.
//
//   node scripts/test-operator-passkeys.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { cbor, createSoftAuthenticator } from "./lib/soft-authenticator.js";
import { b64u, decodeCbor, verifyAssertion, verifyRegistration } from "../src/webauthn.js";
import { CHALLENGE_TTL_MS, OPTIONS_PER_MIN, addPasskey, listPasskeys, issueChallenge, takeChallenge, _resetOperatorPasskeysForTests } from "../src/operator-passkeys.js";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// ---- offline: the CBOR reader ----------------------------------------------------
{
  const refusedWith = (buf, opts) => { try { decodeCbor(buf, 0, opts); return null; } catch (e) { return e.reason || "threw"; } };
  const v = decodeCbor(cbor(new Map([["a", 1], [-2, Buffer.from([1, 2])], [3, [true, null, -7]]])));
  ok(v.value instanceof Map && v.value.get("a") === 1 && v.value.get(-2).equals(Buffer.from([1, 2])) && v.value.get(3)[2] === -7, "the reader reads maps, text and integer keys, bytes, arrays, negatives and simple values (control)");
  ok(refusedWith(Buffer.from([0x9f, 0x01, 0xff])) === "cbor-indefinite", "an indefinite length is refused");
  ok(refusedWith(Buffer.from([0xc1, 0x01])) === "cbor-tag", "a tag is refused");
  ok(refusedWith(Buffer.from([0xfb, 0, 0, 0, 0, 0, 0, 0, 0])) === "cbor-simple", "a float is refused");
  ok(refusedWith(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff])) === "cbor-truncated", "a length past the buffer is refused");
  let deep = cbor(1); for (let i = 0; i < 10; i++) deep = Buffer.concat([Buffer.from([0x81]), deep]);
  ok(refusedWith(deep) === "cbor-depth", "nesting past the depth bound is refused");
  ok(refusedWith(Buffer.from([0x99, 0xff, 0xff])) === "cbor-items", "an array longer than the item bound is refused before it is read");
  ok(refusedWith(Buffer.concat([Buffer.from([0xa2]), cbor(1), cbor(1), cbor(1), cbor(2)])) === "cbor-duplicate-key", "a duplicate map key is refused");
}

// ---- offline: registration and assertion --------------------------------------------
const ORIGIN = "https://op-passkeys.example";
const RP = "op-passkeys.example";
const CH = b64u(Buffer.alloc(32, 7));
for (const alg of ["ES256", "EdDSA"]) {
  const a = createSoftAuthenticator({ alg });
  const opts = { challenge: CH, rp: { id: RP } };
  const reg = verifyRegistration(a.create(opts, { origin: ORIGIN }), { challenge: CH, origin: ORIGIN, rpId: RP });
  ok(reg.ok && reg.id === a.id && reg.jwk && reg.signCount === 0, `${alg}: a registration is accepted (control)`);
  const bent = (o, m) => { const r = verifyRegistration(a.create(opts, { origin: ORIGIN, ...o }), { challenge: CH, origin: ORIGIN, rpId: RP }); ok(!r.ok && r.reason === m, `${alg}: registration ${JSON.stringify(o)} refused (${r.reason})`); };
  bent({ origin: "https://evil.example" }, "origin");
  bent({ rpId: "evil.example" }, "rp-id");
  bent({ flags: 0x41 }, "user-verification");
  bent({ flags: 0x44 }, "user-presence");
  bent({ type: "webauthn.get" }, "type");
  bent({ clientExtra: { crossOrigin: true } }, "cross-origin");
  ok(verifyRegistration(a.create(opts, { origin: ORIGIN }), { challenge: b64u(Buffer.alloc(32, 8)), origin: ORIGIN, rpId: RP }).reason === "challenge", `${alg}: registration for another challenge refused`);
  const stored = { alg: reg.alg, jwk: reg.jwk, signCount: 0 };
  const gopts = { challenge: CH, rpId: RP };
  const good = verifyAssertion(a.get(gopts, { origin: ORIGIN }), stored, { challenge: CH, origin: ORIGIN, rpId: RP });
  ok(good.ok && good.signCount === 1, `${alg}: an assertion is accepted (control)`);
  const abent = (o, m, s = stored) => { const r = verifyAssertion(a.get(gopts, { origin: ORIGIN, ...o }), s, { challenge: CH, origin: ORIGIN, rpId: RP }); ok(!r.ok && r.reason === m, `${alg}: assertion ${JSON.stringify(o)} refused (${r.reason})`); };
  abent({ origin: "https://evil.example" }, "origin");
  abent({ rpId: "evil.example" }, "rp-id");
  abent({ flags: 0x01 }, "user-verification");
  abent({ type: "webauthn.create" }, "type");
  abent({ challenge: b64u(Buffer.alloc(32, 9)) }, "challenge");
  abent({ counter: 3 }, "counter", { ...stored, signCount: 5 });
  abent({ counter: 5 }, "counter", { ...stored, signCount: 5 });
  ok(verifyAssertion(a.get(gopts, { origin: ORIGIN, counter: 0 }), stored, { challenge: CH, origin: ORIGIN, rpId: RP }).ok, `${alg}: a counter of zero on both sides (a synced passkey) is accepted`);
  const other = createSoftAuthenticator({ alg });
  const forged = other.get(gopts, { origin: ORIGIN, id: a.id });
  const fr = verifyAssertion(forged, stored, { challenge: CH, origin: ORIGIN, rpId: RP });
  ok(!fr.ok && fr.reason === "signature", `${alg}: an assertion signed by another key is refused (${fr.reason})`);
}

// ---- offline: challenges ------------------------------------------------------------
{
  _resetOperatorPasskeysForTests();
  const t0 = 1_000_000;
  const c = await issueChallenge("auth", "", { now: t0 });
  ok(await takeChallenge(c, "auth", "", { now: t0 + 1 }), "a challenge is taken once (control)");
  ok(!(await takeChallenge(c, "auth", "", { now: t0 + 2 })), "a challenge is not taken twice");
  const e = await issueChallenge("auth", "", { now: t0 });
  ok(!(await takeChallenge(e, "auth", "", { now: t0 + CHALLENGE_TTL_MS + 1 })), "an expired challenge is refused");
  const r = await issueChallenge("register", "session-a", { now: t0 });
  ok(!(await takeChallenge(r, "register", "session-b", { now: t0 + 1 })), "a registration challenge is refused to another session");
  const p = await issueChallenge("register", "s", { now: t0 });
  ok(!(await takeChallenge(p, "auth", "s", { now: t0 + 1 })), "a challenge is refused for another purpose");
  ok(!(await takeChallenge("never-issued-challenge-000", "auth", "", { now: t0 })), "a challenge never issued is refused");
  const both = await issueChallenge("auth", "", { now: t0 });
  const race = await Promise.all([takeChallenge(both, "auth", "", { now: t0 + 1 }), takeChallenge(both, "auth", "", { now: t0 + 1 })]);
  ok(race.filter(Boolean).length === 1, `of two concurrent uses of one challenge exactly one is taken (${race})`);
}

// ---- in process: one first passkey ----------------------------------------------------
// Two token sessions enrolling at once (each container's cache still reads no
// passkey): the write itself lets one in; a passkey session's enrollment is
// not held to it.
{
  const dir = mkdtempSync(join(tmpdir(), "op-passkeys-first-"));
  process.env.OPERATOR_PASSKEYS_FILE = join(dir, "passkeys.json");
  _resetOperatorPasskeysForTests();
  const cred = (id) => ({ id, alg: -7, jwk: {}, signCount: 0, label: id });
  const two = await Promise.all([addPasskey(cred("one"), { firstOnly: true }), addPasskey(cred("two"), { firstOnly: true })]);
  ok(two.filter((r) => r.ok).length === 1 && (await listPasskeys()).length === 1, "of two first enrollments at once exactly one is registered");
  ok((await addPasskey(cred("three"))).ok && (await listPasskeys()).length === 2, "control: an enrollment from a passkey session adds a second");
  delete process.env.OPERATOR_PASSKEYS_FILE;
  _resetOperatorPasskeysForTests();
  rmSync(dir, { recursive: true, force: true });
}

// ---- booted ----------------------------------------------------------------------------
const TOKEN = "operator-passkeys-shared-token-0123456789";
const env = { FREE_MODE: "true", BASE_URL: ORIGIN, AGENT402_OPERATOR_TOKEN: TOKEN, REDIS_URL: "", TRUST_PROXY_HOPS: "1", LATE_SETTLE_RECONCILE: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off" };
let caller = 0;
const client = () => { caller++; return `10.9.${(caller >> 8) & 255}.${caller & 255}`; };
async function run(srv) {
  const call = async (method, path, { headers = {}, body, ip = client() } = {}) => {
    const r = await fetch(srv.url + path, { method, redirect: "manual", headers: { "x-forwarded-for": ip, "sec-fetch-site": "same-origin", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, json, text, cookie: (r.headers.get("set-cookie") || "").split(";")[0] };
  };
  return call;
}

// Enrollment off: refused even from a token session.
{
  const srv = await bootServer({ stores: "op-passkeys-off", env });
  try {
    const call = await run(srv);
    const login = await call("POST", "/__operator/login", { body: { token: TOKEN } });
    ok(login.status === 200 && /^a402_op=[0-9a-f]{64}$/.test(login.cookie), "the shared token opens a session while no passkey is registered (control)");
    const o = await call("POST", "/__operator/passkeys/options", { headers: { cookie: login.cookie }, body: {} });
    ok(o.status === 403, `enrollment is refused while OPERATOR_PASSKEY_ENROLL is off (${o.status})`);
  } finally { await srv.stop(); }
}

// Who may enroll: a passkey session opens every operator route, so only a
// session that already holds the whole console enrolls one. A scoped person
// is refused (403, no setting named) and its routes are unchanged; the owner
// actor and the shared token enroll (controls).
{
  const digest = (t) => createHash("sha256").update(t).digest("hex");
  const ALICE = "alice-scoped-person-token-0123456789", OWNER = "owner-person-token-0123456789abcd";
  const actors = JSON.stringify({
    alice: { sha256: digest(ALICE), paths: ["GET /__operator/passkeys", "GET /__operator/passkeys.json", "POST /__operator/passkeys/*", "GET /__operator/access-record.json"], session: true },
    owner: { sha256: digest(OWNER), paths: ["GET,POST,PUT,PATCH,DELETE /__operator/*"], session: true },
  });
  const srvS = await bootServer({ stores: "op-passkeys-scope", env: { ...env, OPERATOR_PASSKEY_ENROLL: "on", OPERATOR_ACTOR_TOKENS: actors } });
  try {
    const call = await run(srvS);
    const alice = (await call("POST", "/__operator/login", { body: { token: ALICE } })).cookie;
    ok(/\.a\.alice$/.test(alice), "the scoped person signs in while no passkey is registered (control)");
    ok((await call("GET", "/__operator/stats", { headers: { cookie: alice } })).status === 404, "the scoped person's session is refused outside its rules (control)");
    const view = await call("GET", "/__operator/passkeys.json", { headers: { cookie: alice } });
    ok(view.status === 200 && view.json?.enrollOpen === false, `the scoped person reads the passkey list, with enrollment closed to it (${view.status}, ${view.json?.enrollOpen})`);
    const o = await call("POST", "/__operator/passkeys/options", { headers: { cookie: alice }, body: {} });
    ok(o.status === 403 && !/OPERATOR_|[A-Z]{3,}_[A-Z]/.test(o.text), `the scoped person is refused enrollment options, naming no setting (${o.status} ${o.text})`);
    const X = createSoftAuthenticator({ alg: "ES256" });
    const ownerOpts = async (cookie) => (await call("POST", "/__operator/passkeys/options", { headers: { cookie }, body: {} })).json?.publicKey;
    const owner = (await call("POST", "/__operator/login", { body: { token: OWNER } })).cookie;
    const borrowed = await ownerOpts(owner);
    const reg = await call("POST", "/__operator/passkeys/register", { headers: { cookie: alice }, body: { label: "alice", credential: X.create(borrowed, { origin: ORIGIN }) } });
    ok(reg.status === 403, `the scoped person cannot register a passkey, even with valid options (${reg.status})`);
    ok(((await call("GET", "/__operator/passkeys.json", { headers: { cookie: owner } })).json?.passkeys || []).length === 0, "no passkey was registered by the scoped person");
    ok((await call("POST", "/__operator/login", { body: { token: TOKEN } })).status === 200, "the shared token still signs in at the form: nothing locked it out");
    ok((await call("GET", "/__operator/passkeys.json", { headers: { cookie: alice } })).status === 200 && (await call("GET", "/__operator/stats", { headers: { cookie: alice } })).status === 404, "the scoped person's routes are unchanged after the refusal");
    ok((await call("GET", "/__operator/passkeys.json", { headers: { cookie: owner } })).json?.enrollOpen === true, "the owner actor's session has enrollment open (control)");
    const stale = (await call("POST", "/__operator/login", { body: { token: TOKEN } })).cookie;
    const staleOpts = await ownerOpts(stale);
    ok(Boolean(staleOpts), "the shared token's session has enrollment open while no passkey is registered (control)");
    const oo = await ownerOpts(owner);
    const regOwner = await call("POST", "/__operator/passkeys/register", { headers: { cookie: owner }, body: { label: "owner", credential: X.create(oo, { origin: ORIGIN }) } });
    ok(regOwner.status === 200, `the owner actor enrolls a passkey (control, ${regOwner.status})`);
    // A token session left from before the passkey, sent with the scoped
    // person's header token (which opens the enrollment routes): it enrolls nothing.
    const mixed = { cookie: stale, "x-operator-token": ALICE };
    ok((await call("GET", "/__operator/passkeys.json", { headers: mixed })).json?.enrollOpen === false, "a stale token session beside a scoped header token reads enrollment as closed");
    const so = await call("POST", "/__operator/passkeys/options", { headers: mixed, body: {} });
    ok(so.status === 403 && !so.json?.publicKey, `a stale token session beside a scoped header token is given no enrollment options (${so.status})`);
    const Z = createSoftAuthenticator({ alg: "ES256" });
    const sr = await call("POST", "/__operator/passkeys/register", { headers: mixed, body: { label: "stale", credential: Z.create(staleOpts, { origin: ORIGIN }) } });
    ok(sr.status === 403 && (await call("GET", "/__operator/passkeys.json", { headers: { "x-operator-token": TOKEN } })).json?.passkeys?.length === 1, `options it was given before the passkey register nothing after it (${sr.status})`);
  } finally { await srvS.stop(); }
}

const srv = await bootServer({ stores: "op-passkeys", env: { ...env, OPERATOR_PASSKEY_ENROLL: "on" } });
try {
  const call = await run(srv);
  const hdr = { "x-operator-token": TOKEN };
  const login = await call("POST", "/__operator/login", { body: { token: TOKEN } });
  const tokenSession = login.cookie;
  ok(login.status === 200 && tokenSession.startsWith("a402_op="), "the shared token opens a session");
  ok((await call("GET", "/__operator", { headers: { cookie: tokenSession } })).status === 200, "the token session opens the console (control)");
  const hdrOpts = await call("POST", "/__operator/passkeys/options", { headers: hdr, body: {} });
  ok(hdrOpts.status === 403, `a header token cannot enroll a passkey (${hdrOpts.status})`);
  ok((await call("POST", "/__operator/passkeys/options", { body: {} })).status === 404, "the enrollment route answers 404 without a credential");

  // Enroll two passkeys from the token session (A: ES256, B: EdDSA).
  const A = createSoftAuthenticator({ alg: "ES256" });
  const B = createSoftAuthenticator({ alg: "EdDSA" });
  const enroll = async (auth, label, bend = {}) => {
    const o = await call("POST", "/__operator/passkeys/options", { headers: { cookie: tokenSession }, body: {} });
    if (o.status !== 200) return o;
    return call("POST", "/__operator/passkeys/register", { headers: { cookie: tokenSession }, body: { label, credential: auth.create(o.json.publicKey, { origin: ORIGIN, ...bend }) } });
  };
  const opt = await call("POST", "/__operator/passkeys/options", { headers: { cookie: tokenSession }, body: {} });
  ok(opt.status === 200 && opt.json.publicKey.rp.id === RP && opt.json.publicKey.authenticatorSelection.userVerification === "required" && opt.json.publicKey.attestation === "none", "registration options name the rpId, require user verification and ask attestation none");
  ok((await enroll(A, "a", { origin: "https://evil.example" })).status === 400, "a registration from another origin is refused");
  ok((await enroll(A, "a", { flags: 0x41 })).status === 400, "a registration without user verification is refused");
  const ra = await enroll(A, "laptop");
  ok(ra.status === 200 && /^[0-9a-f]{16}$/.test(ra.json?.id || ""), `a passkey is enrolled from the token session (${ra.status})`);
  ok((await call("GET", "/__operator", { headers: { cookie: tokenSession } })).status === 404, "once a passkey is registered the token session opens nothing");

  // Token sign-in refused alike; header automation unchanged.
  const right = await call("POST", "/__operator/login", { body: { token: TOKEN } });
  const wrong = await call("POST", "/__operator/login", { body: { token: "not-the-token-000000" } });
  ok(right.status === 403 && wrong.status === 403 && right.text === wrong.text && !right.cookie, "with a passkey registered the token sign-in is refused, right and wrong token alike, with no cookie");
  ok((await call("GET", "/__operator/stats", { headers: hdr })).status === 200, "header-token automation is unchanged by passkeys");
  ok((await call("GET", "/__operator/passkeys.json", { headers: hdr })).json?.passkeys?.length === 1, "the header token lists the passkey");

  // Passkey sign-in.
  const signIn = async (auth, bend = {}, reuse = null) => {
    const o = reuse || (await call("POST", "/__operator/login", { body: { passkey: "options" } })).json?.publicKey;
    const cred = auth.get(o, { origin: ORIGIN, ...bend });
    const r = await call("POST", "/__operator/login", { body: { passkey: cred } });
    return { ...r, options: o, cred };
  };
  const optsA = (await call("POST", "/__operator/login", { body: { passkey: "options" } })).json?.publicKey;
  ok(optsA?.rpId === RP && optsA.userVerification === "required" && Array.isArray(optsA.allowCredentials) && optsA.allowCredentials.length === 0, "sign-in options name the rpId, require user verification and list no credential");
  const s1 = await signIn(A, {}, optsA);
  ok(s1.status === 200 && /^a402_op=[0-9a-f]{64}\.p\.[0-9a-f]{16}$/.test(s1.cookie), `a valid passkey assertion opens a session (${s1.status})`);
  const pkSession = s1.cookie;
  ok((await call("GET", "/__operator", { headers: { cookie: pkSession } })).status === 200, "the passkey session opens the console");
  const replay = await call("POST", "/__operator/login", { body: { passkey: A.get(optsA, { origin: ORIGIN }) } });
  ok(replay.status === 401 && !replay.cookie, "a reused challenge is refused");
  ok((await signIn(createSoftAuthenticator())).status === 401, "an unknown credential is refused");
  ok((await signIn(A, { origin: "https://evil.example" })).status === 401, "an assertion from another origin is refused");
  ok((await signIn(A, { rpId: "evil.example" })).status === 401, "an assertion for another rpId is refused");
  ok((await signIn(A, { flags: 0x01 })).status === 401, "an assertion without user verification is refused");
  const edited = pkSession.replace(/\.p\.[0-9a-f]{16}$/, ".p.0000000000000000");
  ok(edited !== pkSession && (await call("GET", "/__operator", { headers: { cookie: edited } })).status === 404, "a session id with an edited passkey suffix names no session");

  // The sign-in budget: a correct passkey sign-in spends none of it, so one
  // address signs in more times than the budget holds; refused assertions
  // still spend it (control).
  {
    const src = readFileSync(new URL("../src/server/operator-auth.js", import.meta.url), "utf8");
    const LOGIN_PER_MIN = Number(/createRateLimiter\("operator-login", \{ perMin: (\d+)/.exec(src)?.[1]);
    ok(Number.isInteger(LOGIN_PER_MIN), `the sign-in budget is read from the source (${LOGIN_PER_MIN}/min)`);
    const ip = "10.77.0.1";
    const codes = [];
    for (let i = 0; i < LOGIN_PER_MIN + 3; i++) {
      const opt = await call("POST", "/__operator/login", { ip, body: { passkey: "options" } });
      if (!opt.json?.publicKey) { codes.push(`options ${opt.status}`); continue; }
      codes.push((await call("POST", "/__operator/login", { ip, body: { passkey: A.get(opt.json.publicKey, { origin: ORIGIN }) } })).status);
    }
    ok(codes.every((c) => c === 200), `${LOGIN_PER_MIN + 3} correct passkey sign-ins from one address all succeed (${codes.join(",")})`);
    const bad = "10.77.0.2";
    const fails = [];
    for (let i = 0; i < LOGIN_PER_MIN + 1; i++) {
      const o = (await call("POST", "/__operator/login", { ip: bad, body: { passkey: "options" } })).json?.publicKey;
      fails.push((await call("POST", "/__operator/login", { ip: bad, body: { passkey: o ? A.get(o, { origin: "https://evil.example" }) : {} } })).status);
    }
    ok(fails.slice(0, LOGIN_PER_MIN).every((c) => c === 401) && fails[LOGIN_PER_MIN] === 429, `refused assertions spend the budget (${fails.join(",")})`);
    const many = "10.77.0.3";
    const opts = [];
    for (let i = 0; i < OPTIONS_PER_MIN + 1; i++) opts.push((await call("POST", "/__operator/login", { ip: many, body: { passkey: "options" } })).status);
    ok(opts.slice(0, OPTIONS_PER_MIN).every((c) => c === 200) && opts[OPTIONS_PER_MIN] === 429, `sign-in options are paced per address (${OPTIONS_PER_MIN} served, then ${opts[OPTIONS_PER_MIN]})`);
  }

  // A second passkey from the passkey session, then a clone (counter regression).
  const ob = await call("POST", "/__operator/passkeys/options", { headers: { cookie: pkSession }, body: {} });
  const rb = await call("POST", "/__operator/passkeys/register", { headers: { cookie: pkSession }, body: { label: "key", credential: B.create(ob.json.publicKey, { origin: ORIGIN }) } });
  ok(rb.status === 200, `a passkey session enrolls a second passkey (${rb.status})`);
  const sb = await signIn(B);
  ok(sb.status === 200, "the second passkey signs in (control)");
  const bSession = sb.cookie;
  const clone = await signIn(B, { counter: 1 });
  ok(clone.status === 401, "a counter that did not move forward is refused (clone)");
  ok((await signIn(B)).status === 401, "the cloned credential signs in nobody afterwards");
  ok((await call("GET", "/__operator", { headers: { cookie: bSession } })).status === 404, "the cloned credential's session opens nothing");
  const list = (await call("GET", "/__operator/passkeys.json", { headers: hdr })).json?.passkeys || [];
  ok(list.length === 2 && list.filter((p) => p.cloneSuspectedAt).length === 1, "the list marks the cloned credential");

  // Removal: only a passkey session.
  const bId = list.find((p) => p.cloneSuspectedAt)?.id;
  ok((await call("POST", "/__operator/passkeys/remove", { headers: hdr, body: { id: bId } })).status === 403, "a header token cannot remove a passkey");
  ok((await call("POST", "/__operator/passkeys/remove", { headers: { cookie: pkSession }, body: { id: bId } })).status === 200, "a passkey session removes a passkey");
  ok(((await call("GET", "/__operator/passkeys.json", { headers: hdr })).json?.passkeys || []).length === 1, "the removed passkey is gone");

  // The access record.
  const rec = (await call("GET", "/__operator/access-record.json?limit=500", { headers: hdr })).json;
  const kinds = new Set((rec?.rows || []).map((r) => r.kind));
  for (const k of ["passkey-enroll", "passkey-sign-in", "fail-passkey", "passkey-clone", "passkey-remove", "fail-login", "sign-in"]) ok(kinds.has(k), `the access record holds ${k}`);
  ok((rec?.rows || []).some((r) => r.kind === "passkey-sign-in" && r.actor === "passkey") && (rec?.rows || []).some((r) => r.kind === "passkey-enroll" && r.actor === "legacy"), "rows name the credential kind as the actor");
  ok(!JSON.stringify(rec).includes(A.id) && !JSON.stringify(rec).includes(TOKEN), "the record holds no credential id and no token");
} finally { await srv.stop(); }

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
