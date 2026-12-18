// Operator passkeys: a phishing-resistant browser sign-in for the operator
// console (WebAuthn, src/webauthn.js), bound to BASE_URL's origin and its host
// name as the relying party id, user verification required.
//
// ONCE ANY PASSKEY IS REGISTERED a browser session is opened only by a passkey
// assertion: the token sign-in at the form is refused (whether the token is
// right or wrong, so the form is no oracle), and a session a token opened
// earlier no longer opens anything. Header-token automation is unchanged.
//
// ENROLLMENT needs OPERATOR_PASSKEY_ENROLL=on and a browser session that holds
// the whole operator console, as a passkey session does: one opened by the
// shared token, by the owner actor's token (src/operator-actors.js
// actorHasFullOperatorScope) or by a passkey; once one is registered, by a passkey only. A scoped person's session is
// refused (403), so enrolling never opens more than the enroller held. REMOVAL needs a passkey session.
// Neither is open to a header token. Each enrollment, removal, sign-in and
// refused sign-in goes to the operator access record (90 days).
//
// THE STORE is a state document (src/json-document.js: the state database
// when configured, OPERATOR_PASSKEYS_FILE otherwise): each credential's id,
// algorithm, public key (a JWK), sign counter, label and dates; at most
// MAX_PASSKEYS. A counter that does not move forward refuses the sign-in and
// marks the credential (a cloned authenticator); a marked credential signs in
// nobody until it is removed. The counter is written by a conditional update,
// so two containers cannot both accept one counter value.
//
// CHALLENGES are 32 random bytes, single use, CHALLENGE_TTL_MS long: kept in
// this process and, with the shared store (Redis), as a flag every container
// takes with one atomic read-and-delete, so an options call and its verify may
// land on different containers and two uses of one challenge never both pass. A registration challenge is bound to the session that asked.
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { shared as sharedLimits, sharedLimitsEnabled, sharedWrite as sharedLimitsWrite, noteSharedLimitsDegraded } from "./shared-limits.js";
import { noteOperatorAccess } from "./operator-access-record.js";
import { noteOperatorCredentialUse } from "./operator-sign-in-watch.js";
import { COSE_EDDSA, COSE_ES256, b64u, challengeOf, verifyAssertion, verifyRegistration } from "./webauthn.js";
import { actorHasFullOperatorScope, actorLabel, legacyOperatorTokenAccepted, operatorActors, sessionBindingOf } from "./operator-actors.js";
import { operatorPasskeysPage } from "./operator.js";
import { createLimiter as createRateLimiter, limitedWithRetryAfter } from "./rate-limit.js";

export const OPERATOR_PASSKEYS_DOC = "operator-passkeys";
export const MAX_PASSKEYS = 10;
export const CHALLENGE_TTL_MS = 120_000;
/** Sign-in options (each one a challenge) per address. */
export const OPTIONS_PER_MIN = 20, OPTIONS_PER_HOUR = 200;
const CHALLENGE_CAP = 50_000;
const REFRESH_MS = 30_000;
const LABEL_RE = /^[A-Za-z0-9 .,'_-]{1,40}$/;

export const passkeyEnrollOn = (env = process.env) => String(env.OPERATOR_PASSKEY_ENROLL || "").trim().toLowerCase() === "on";
/** The relying party: BASE_URL's origin and host name. */
export function relyingParty(baseUrl) {
  try { const u = new URL(baseUrl); return { origin: u.origin, rpId: u.hostname }; } catch { return { origin: "", rpId: "" }; }
}
/** The short digest a session names its passkey by (never the id itself). */
export const credentialDigest = (id) => createHash("sha256").update(String(id)).digest("hex").slice(0, 16);

// ---- the store and its cache ------------------------------------------------------
let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: OPERATOR_PASSKEYS_DOC, file: process.env.OPERATOR_PASSKEYS_FILE || join(dataRoot(), "operator-passkeys.json"), log: () => {} }));
const bodyOf = (b) => (b && typeof b === "object" && b.credentials && typeof b.credentials === "object" && !Array.isArray(b.credentials) ? b : { v: 1, credentials: {} });
// loaded: the store has been read at least once. Until then a passkey is
// assumed to exist (fail closed: no token opens a browser session).
const cache = { loaded: false, at: 0, count: 0, live: new Set() };
let refreshing = null;
let timer = null;
function take(body) {
  const creds = Object.values(bodyOf(body).credentials);
  cache.loaded = true;
  cache.at = Date.now();
  cache.count = creds.length;
  cache.live = new Set(creds.filter((c) => !c.cloneSuspectedAt).map((c) => credentialDigest(c.id)));
}
/** Read the store into the cache. Resolves the body, or null when it could not be read. */
export function refreshPasskeys() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const r = await docOf().read({ quiet: true });
      if (!r?.ok) return null;
      const body = bodyOf(r.exists ? r.body : null);
      take(body);
      return body;
    } catch { return null; } finally { refreshing = null; }
  })();
  return refreshing;
}
let ready = null;
/** The first read (bounded), so a gate never decides before the store was read once. */
export function passkeysReady() {
  if (!timer) { timer = setInterval(() => { refreshPasskeys().catch(() => {}); }, REFRESH_MS); timer.unref?.(); }
  ready ||= Promise.race([refreshPasskeys(), new Promise((r) => setTimeout(r, 3_000).unref?.())]);
  return ready;
}
/** Synchronous: a passkey is registered, or the store was never read (fail closed). */
export const passkeysRequired = () => !cache.loaded || cache.count > 0;
/** Synchronous: the passkey a session names is registered and not marked. */
export const passkeySessionLive = (digest) => cache.loaded && cache.live.has(String(digest));

// ---- challenges ------------------------------------------------------------------
const challenges = new Map(); // challenge -> { purpose, bind, exp }
const challengeKey = (purpose, bind, c) => createHash("sha256").update(`${purpose}|${bind}|${c}`).digest("hex");
/** Issue a single-use challenge for a purpose ("auth", "register") and a binding. */
export async function issueChallenge(purpose, bind = "", { now = Date.now() } = {}) {
  // Oldest first, so the first live one ends the pass.
  for (const [c, v] of challenges) { if (v.exp > now) break; challenges.delete(c); }
  while (challenges.size >= CHALLENGE_CAP) challenges.delete(challenges.keys().next().value);
  const c = b64u(randomBytes(32));
  const exp = now + CHALLENGE_TTL_MS;
  const entry = { purpose, bind, exp, shared: false };
  challenges.set(c, entry);
  if (sharedLimitsEnabled()) entry.shared = Boolean((await sharedLimitsWrite("operator-passkey", sharedLimits.flagSet("opwa-chal", challengeKey(purpose, bind, c), exp, { now })))?.ok);
  return c;
}
/**
 * Take a challenge: true once, for its purpose and binding, before it
 * expires. With the shared store the take is one atomic read-and-delete
 * there (flagTake), so of two uses on any containers only one is accepted; a
 * challenge this process issued and kept in the store is accepted only when
 * this take found it there (no other container took it first). A store that
 * does not answer leaves this process's own copy to decide.
 */
export async function takeChallenge(c, purpose, bind = "", { now = Date.now() } = {}) {
  if (typeof c !== "string" || !c) return false;
  const local = challenges.get(c);
  if (local) challenges.delete(c);
  const localOk = Boolean(local) && local.purpose === purpose && local.bind === bind && local.exp > now;
  if (!sharedLimitsEnabled()) return localOk;
  if (local && !localOk) return false;
  const r = await sharedLimits.flagTake("opwa-chal", challengeKey(purpose, bind, c), { now });
  if (!r?.ok) { noteSharedLimitsDegraded("operator-passkey", r); return localOk; }
  if (local && !local.shared) return localOk;
  return r.until > now;
}

// ---- operations on the store ---------------------------------------------------------
/** Register a verified credential. Resolves { ok } or { ok: false, error }.
 *  `firstOnly` (an enrollment from a session a token opened): refused when a
 *  passkey is already there, decided in the same write, so of two such
 *  enrollments at once, on any containers, one is registered. */
export async function addPasskey({ id, alg, jwk, signCount, label }, { now = Date.now(), firstOnly = false } = {}) {
  let error = null;
  const r = await docOf().update((b) => {
    const body = bodyOf(b);
    if (body.credentials[id]) { error = "already registered"; return SKIP_UPDATE; }
    if (firstOnly && Object.keys(body.credentials).length) { error = "a passkey is registered: sign in with it to enroll another"; return SKIP_UPDATE; }
    if (Object.keys(body.credentials).length >= MAX_PASSKEYS) { error = `at most ${MAX_PASSKEYS} passkeys`; return SKIP_UPDATE; }
    body.credentials[id] = { id, alg, jwk, signCount: Number(signCount) || 0, label, createdAt: new Date(now).toISOString(), lastUsedAt: null };
    return body;
  }, { fallback: null });
  await refreshPasskeys();
  if (!r?.ok) return { ok: false, error: "the passkey store did not answer" };
  return error ? { ok: false, error } : { ok: true };
}
export async function removePasskey(digest) {
  let removed = false;
  const r = await docOf().update((b) => {
    const body = bodyOf(b);
    for (const id of Object.keys(body.credentials)) if (credentialDigest(id) === digest) { delete body.credentials[id]; removed = true; }
    return removed ? body : SKIP_UPDATE;
  }, { fallback: null });
  await refreshPasskeys();
  return { ok: Boolean(r?.ok), removed };
}
/** The credentials as listed: digest, label, algorithm, dates, mark. Never a key. */
export async function listPasskeys() {
  const body = await refreshPasskeys();
  if (!body) return null;
  return Object.values(body.credentials).map((c) => ({
    id: credentialDigest(c.id), label: c.label, alg: c.alg === COSE_EDDSA ? "EdDSA" : "ES256",
    createdAt: c.createdAt, lastUsedAt: c.lastUsedAt || null, ...(c.cloneSuspectedAt ? { cloneSuspectedAt: c.cloneSuspectedAt } : {}),
  }));
}

/**
 * Check an assertion and move the counter, in one conditional update.
 * Resolves { ok, digest } or { ok: false, reason }.
 */
export async function assertPasskey(credential, { challenge, origin, rpId, now = Date.now() }) {
  const id = typeof credential?.id === "string" && credential.id.length <= 1400 ? credential.id : "";
  if (!id) return { ok: false, reason: "credential" };
  const body = await refreshPasskeys();
  if (!body) return { ok: false, reason: "store" };
  const stored = body.credentials[id];
  if (!stored) return { ok: false, reason: "unknown-credential" };
  if (stored.cloneSuspectedAt) return { ok: false, reason: "clone-suspected" };
  const v = verifyAssertion(credential, stored, { challenge, origin, rpId });
  if (!v.ok && v.reason === "counter") {
    await docOf().update((b) => {
      const cur = bodyOf(b);
      if (!cur.credentials[id]) return SKIP_UPDATE;
      cur.credentials[id].cloneSuspectedAt ||= new Date(now).toISOString();
      return cur;
    }, { fallback: null });
    await refreshPasskeys();
    return { ok: false, reason: "counter" };
  }
  if (!v.ok) return v;
  let raced = false;
  const r = await docOf().update((b) => {
    const cur = bodyOf(b);
    const c = new Map(Object.entries(cur.credentials)).get(id); // an own record only, whatever the id spells
    if (!c || c.cloneSuspectedAt) { raced = true; return SKIP_UPDATE; }
    const prev = Number(c.signCount) || 0;
    if ((v.signCount !== 0 || prev !== 0) && v.signCount <= prev) { raced = true; return SKIP_UPDATE; }
    c.signCount = v.signCount;
    c.lastUsedAt = new Date(now).toISOString();
    return cur;
  }, { fallback: null });
  if (!r?.ok) return { ok: false, reason: "store" };
  if (raced) return { ok: false, reason: "counter" };
  return { ok: true, digest: credentialDigest(id) };
}

const USER_ID = (rpId) => b64u(createHash("sha256").update(`agent402-operator|${rpId}`).digest().subarray(0, 16));
const PUBKEY_PARAMS = [{ type: "public-key", alg: COSE_ES256 }, { type: "public-key", alg: COSE_EDDSA }];

// ---- routes ----------------------------------------------------------------------------
/**
 * The passkey half of POST /__operator/login (a body carrying `passkey`):
 * "options" answers the assertion options; an object is the assertion.
 */
export function createPasskeyLogin(ctx) {
  const { BASE_URL, setSessionCookie, newOperatorSession, noteOperatorAuthFailure, operatorAttemptLimiter, operatorLoginLimiter } = ctx;
  const { origin, rpId } = relyingParty(BASE_URL);
  // The options issue a challenge, so they are paced per address; they never
  // spend the sign-in failure budget (the caller peeked it before this).
  const optionsLimiter = createRateLimiter("operator-passkey-options", { perMin: OPTIONS_PER_MIN, perHour: OPTIONS_PER_HOUR });
  return async function passkeyLogin(req, res, ip) {
    const p = req.body?.passkey;
    if (p === "options") {
      if (limitedWithRetryAfter(res, optionsLimiter.check(ip))) return res.status(429).json({ ok: false, error: "too many attempts, slow down" });
      const challenge = await issueChallenge("auth");
      // No allowCredentials: the passkey is discoverable, so the options name
      // no credential and say nothing of how many are registered.
      return res.json({ ok: true, publicKey: { challenge, rpId, timeout: CHALLENGE_TTL_MS, userVerification: "required", allowCredentials: [] } });
    }
    // Only a refused assertion spends the sign-in budget.
    const fail = (reason) => {
      operatorLoginLimiter?.check(ip);
      noteOperatorAuthFailure(req, reason === "counter" ? "passkey-clone" : "fail-passkey", "passkey");
      return res.status(401).json({ ok: false, error: "passkey not accepted" });
    };
    if (!p || typeof p !== "object" || Array.isArray(p)) return fail("credential");
    const challenge = challengeOf(p.response);
    if (!challenge || !(await takeChallenge(challenge, "auth"))) return fail("challenge");
    const r = await assertPasskey(p, { challenge, origin, rpId });
    if (!r.ok) return fail(r.reason);
    noteOperatorAccess("passkey-sign-in", { ip, actor: "passkey" });
    noteOperatorCredentialUse(req, { credential: `passkey:${r.digest}`, person: true, signIn: true, ip });
    operatorAttemptLimiter.reset(ip);
    const sid = await newOperatorSession({ kind: "passkey", credential: r.digest });
    setSessionCookie(req, res, sid);
    return res.json({ ok: true });
  };
}

export function registerOperatorPasskeys(app, ctx) {
  const { BASE_URL, OPERATOR_COOKIE, readCookie, operatorAuthed, operatorNotFound, operatorSessionValid } = ctx;
  const { origin, rpId } = relyingParty(BASE_URL);
  const ipOf = (req) => (req.ip || req.socket?.remoteAddress || "?").trim();
  passkeysReady().catch(() => {});
  // The cookie session behind this request and what opened it, or null (a
  // header token, or no live session).
  function sessionOf(req) {
    const sid = readCookie(req, OPERATOR_COOKIE);
    if (!sid || !operatorSessionValid(sid)) return null;
    const b = sessionBindingOf(sid);
    return b ? { sid, binding: b } : null;
  }
  // A passkey session opens every operator route, so only a session that
  // already holds every one may enroll: the shared token's, a passkey's, or
  // the owner actor's (src/operator-actors.js actorHasFullOperatorScope). A
  // scoped person's session is refused, so enrolling never widens a scope.
  function fullScope(s) {
    const b = s?.binding;
    if (!b) return false;
    if (b.kind === "passkey") return passkeySessionLive(b.credential);
    // Once a passkey is registered only a passkey session holds anything, so
    // a session a token opened earlier enrolls nothing, whatever other
    // credential opened this request.
    if (passkeysRequired()) return false;
    if (b.kind === "legacy") return legacyOperatorTokenAccepted();
    if (b.kind === "actor") return actorHasFullOperatorScope(operatorActors().get(b.actor));
    return false;
  }
  const mayEnroll = (s) => Boolean(s) && passkeyEnrollOn() && fullScope(s);
  // The refusal names no setting: a scoped session is told what it lacks.
  const enrollRefused = (res, s) => res.status(403).json({ ok: false, error: s && !fullScope(s) ? "enrolling a passkey needs a session that holds the whole operator console" : "enrollment is switched off, or this is not a browser session" });
  const bindOf = (s) => createHash("sha256").update(s.sid).digest("hex");

  app.get(["/__operator/passkeys", "/__operator/passkeys.json"], async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const list = await listPasskeys();
    const s = sessionOf(req);
    const view = { stored: list !== null, passkeys: list || [], max: MAX_PASSKEYS, enrollOpen: mayEnroll(s), removeOpen: s?.binding.kind === "passkey" };
    if (req.path.endsWith(".json")) return res.json(view);
    res.type("html").send(operatorPasskeysPage(BASE_URL, view));
  });
  app.post("/__operator/passkeys/options", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const s = sessionOf(req);
    if (!mayEnroll(s)) return enrollRefused(res, s);
    const list = await listPasskeys();
    if (list === null) return res.status(503).json({ ok: false, error: "the passkey store did not answer" });
    if (list.length >= MAX_PASSKEYS) return res.status(409).json({ ok: false, error: `at most ${MAX_PASSKEYS} passkeys` });
    const body = await refreshPasskeys();
    const challenge = await issueChallenge("register", bindOf(s));
    res.json({ ok: true, publicKey: {
      challenge, rp: { id: rpId, name: "Agent402 operator" },
      user: { id: USER_ID(rpId), name: "operator", displayName: "Operator" },
      pubKeyCredParams: PUBKEY_PARAMS, timeout: CHALLENGE_TTL_MS, attestation: "none",
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      excludeCredentials: Object.keys(bodyOf(body).credentials).map((id) => ({ type: "public-key", id })),
    } });
  });
  app.post("/__operator/passkeys/register", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const s = sessionOf(req);
    if (!mayEnroll(s)) return enrollRefused(res, s);
    const credential = req.body?.credential;
    const challenge = challengeOf(credential?.response);
    const refused = (reason) => { noteOperatorAccess("fail-passkey", { ip: ipOf(req), actor: actorLabel(s.binding) }); return res.status(400).json({ ok: false, error: "passkey not accepted", reason }); };
    if (!challenge || !(await takeChallenge(challenge, "register", bindOf(s)))) return refused("challenge");
    const v = verifyRegistration(credential, { challenge, origin, rpId });
    if (!v.ok) return refused(v.reason);
    const label = LABEL_RE.test(String(req.body?.label || "")) ? String(req.body.label) : "passkey";
    const r = await addPasskey({ id: v.id, alg: v.alg, jwk: v.jwk, signCount: v.signCount, label }, { firstOnly: s.binding.kind !== "passkey" });
    if (!r.ok) return res.status(409).json({ ok: false, error: r.error });
    noteOperatorAccess("passkey-enroll", { ip: ipOf(req), actor: actorLabel(s.binding) });
    res.json({ ok: true, id: credentialDigest(v.id) });
  });
  app.post("/__operator/passkeys/remove", async (req, res) => {
    if (!operatorAuthed(req)) return operatorNotFound(req, res);
    const s = sessionOf(req);
    if (s?.binding.kind !== "passkey" || !passkeySessionLive(s.binding.credential)) return res.status(403).json({ ok: false, error: "removing a passkey needs a passkey session" });
    const digest = String(req.body?.id || "");
    if (!/^[0-9a-f]{16}$/.test(digest)) return res.status(400).json({ ok: false, error: "id is a listed passkey id" });
    const r = await removePasskey(digest);
    if (!r.ok) return res.status(503).json({ ok: false, error: "the passkey store did not answer" });
    if (!r.removed) return res.status(404).json({ ok: false, error: "no such passkey" });
    noteOperatorAccess("passkey-remove", { ip: ipOf(req), actor: "passkey" });
    res.json({ ok: true });
  });
}

/** Tests: forget the cache, the challenges and the document handle. */
export function _resetOperatorPasskeysForTests() {
  doc = null; ready = null; challenges.clear();
  cache.loaded = false; cache.count = 0; cache.live = new Set(); cache.at = 0;
  if (timer) { clearInterval(timer); timer = null; }
}
