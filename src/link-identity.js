// Link agent identity as a perk, never as a gate.
//
// An agent using Link's agent wallet can carry a Link Agent Attestation Token
// (AAT): a Privacy Pass bearer token, sent as `Authorization: PrivateToken
// token="..."`, that proves Link issued it and says nothing about who holds
// it. Verified here with Link's own verifier (@stripe/agent-identity, which
// reads Link's public issuer keys), it earns ONE thing: on the first-call
// allowance (src/first-call-allowance.js), a grant claimed with a verified,
// unspent token is counted against its own per-address daily count
// (LINK_IDENTITY_IP_PER_DAY, default 10) instead of the ordinary one. Every
// other cap holds as it is: one grant per wallet, the global daily USD cap,
// the price cap, the balance read. A caller without a token is served exactly
// as before, and an attested grant never takes a place in the ordinary count.
//
// THE SWITCH. Off unless LINK_IDENTITY_PERK=on (read at each use). While off,
// nothing here reads or moves any header, the verifier package is never
// loaded and no surface mentions the perk: an `Authorization` header reaches
// every gate exactly as before.
//
// INTAKE. While on, a request whose Authorization header uses the
// PrivateToken scheme has it taken off the request as it arrives
// (linkAttestationIntake: removed from req.headers and req.rawHeaders) and
// held in a WeakMap for the life of the request, so no payment gate (MPP,
// credits, Lightning), logger or store reads it as a credential. Any other
// Authorization value is left alone. More than one Authorization field, or a
// value over the verifier's 8,192-character bound, is held as malformed:
// removed, never verified, no perk.
//
// VERIFICATION runs only on the allowance's claim path, after every check
// that needs no store (so a returning or ineligible wallet costs no
// verification), inside LINK_VERIFY_MS of loop time. A rejected token, an
// unreachable issuer or a timeout earns nothing and refuses nothing: the
// claim goes on under the ordinary count.
//
// SINGLE USE. The verifier does not stop a bearer token from being presented
// again (Link's docs leave that to the service), so a token is spent by the
// claim it earns: the claim script refuses a token whose digest is already on
// the shared store and writes the digest with the grant, for
// AAT_SPENT_TTL_SECONDS. The digest is of the decoded token (its signed
// input), never of the header text, so a respelled header is the same token.
// Only that SHA-256 digest is kept, never the token. A spent token falls back
// to the ordinary count.
//
// Nothing here creates a session, names a person or is logged with the token.
import { dropRequestHeader } from "./request-header-drop.js";
import { createHash } from "node:crypto";
import { parseSwitch } from "./feature-flags.js";
import { withLoopTimeout } from "./loop-deadline.js";

/** Is the Link identity perk on for this server? Off unless LINK_IDENTITY_PERK=on. */
export const linkIdentityPerkEnabled = (env = process.env) => parseSwitch(env?.LINK_IDENTITY_PERK) === true;
/** The verifier's own bound on an Authorization value (Link's SDK reference). */
export const AAT_MAX_CHARS = 8192;
/** How long a spent token's digest is kept: as long as a granted wallet's key. */
export const AAT_SPENT_TTL_SECONDS = 400 * 86_400;
/** The most a verification may take on the claim path. */
export const LINK_VERIFY_MS = 1_500;
const SCHEME = /^PrivateToken\s/i;

function envCount(name, dflt) {
  const raw = String(process.env[name] ?? "").trim();
  if (raw === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}
/** The attested grants one client address may take per UTC day. */
export const linkIdentityIpPerDay = () => envCount("LINK_IDENTITY_IP_PER_DAY", 10);

const held = new WeakMap();
const counts = { taken: 0, malformed: 0, verified: 0, rejected: 0, unavailable: 0, spent: 0, granted: 0 };

/** Take a PrivateToken Authorization off the request (switch on only). */
export function takeLinkAttestation(req) {
  if (!req || typeof req !== "object" || !req.headers || !linkIdentityPerkEnabled()) return;
  const distinct = Array.isArray(req.headersDistinct?.authorization) ? req.headersDistinct.authorization : (req.headers.authorization === undefined ? [] : [String(req.headers.authorization)]);
  if (!distinct.some((v) => SCHEME.test(String(v)))) return;
  // Only the PrivateToken scheme is ours: with one field it is removed; with
  // several, every field is removed when any is a PrivateToken (an ambiguous
  // credential is never passed to a payment gate).
  dropRequestHeader(req, "authorization");
  counts.taken++;
  const value = String(distinct[0]);
  if (distinct.length !== 1 || value.length > AAT_MAX_CHARS) { counts.malformed++; held.set(req, { malformed: true }); return; }
  held.set(req, { value });
}
/** Middleware: mounted before every payment gate. */
export function linkAttestationIntake() {
  return function linkAttestationIntakeMw(req, _res, next) { takeLinkAttestation(req); next(); };
}
/** Whether this request carried a PrivateToken credential (taken at intake). */
export const carriesLinkAttestation = (req) => held.has(req);

let sdkPromise = null;
const linkSdk = () => (sdkPromise ||= import("@stripe/agent-identity").catch((e) => { sdkPromise = null; throw e; }));
/**
 * What the spent store keys on: the SHA-256 digest (hex) of the token's
 * signed input (token type, nonce, challenge digest, key id), decoded from the
 * Authorization value with Link's own parser. Every spelling of one token (the
 * scheme's case, spaces, a quoted or bare value, TOKEN=, added auth-params,
 * padding) decodes to the same bytes, so one token is one mark. Null when the
 * value holds no well-formed token.
 */
export async function attestationDigest(value) {
  const { parsePrivateTokenCredential, parseToken } = await linkSdk();
  const raw = parsePrivateTokenCredential(String(value));
  if (typeof raw === "string") return null;
  const t = parseToken(raw);
  if (typeof t === "string") return null;
  return createHash("sha256").update(t.tokenInput).digest("hex");
}

/**
 * The marks a token spent before the digest above was the mark (2.28.6): the
 * SHA-256 of the header text as sent. Read beside the mark, never written: the
 * text of this request and the usual spellings of its token (the scheme and
 * the parameter name in each usual case, the value quoted or bare, padded or
 * not, in either base64 alphabet). A spelling outside those (extra spaces,
 * added auth-params) that differs from this request's is not read. They can go once
 * AAT_SPENT_TTL_SECONDS have passed since that release.
 */
export async function formerAttestationDigests(value) {
  const { parsePrivateTokenCredential } = await linkSdk();
  const text = String(value), raw = parsePrivateTokenCredential(text);
  if (typeof raw === "string") return [];
  const std = Buffer.from(raw).toString("base64"), url = std.replace(/\+/g, "-").replace(/\//g, "_");
  const heads = ["PrivateToken", "privatetoken", "PRIVATETOKEN"].flatMap((scheme) => ["token", "TOKEN", "Token"].map((param) => `${scheme} ${param}=`));
  const spelled = [text, ...[url, url.replace(/={1,2}$/, ""), std, std.replace(/={1,2}$/, "")].flatMap((t) => heads.flatMap((h) => [`${h}"${t}"`, `${h}${t}`]))];
  return [...new Set(spelled)].map((t) => createHash("sha256").update(t).digest("hex"));
}

let verifierPromise = null;
/** The process's one verifier (one issuer key cache), loaded on first use. */
async function linkVerifier() {
  if (!verifierPromise) {
    verifierPromise = import("@stripe/agent-identity").then(({ LinkVerifier }) => new LinkVerifier({ origin: String(process.env.BASE_URL || "https://agent402.tools"), timeoutMs: LINK_VERIFY_MS }))
      .catch((e) => { verifierPromise = null; throw e; });
  }
  return verifierPromise;
}
const defaultVerify = async (value) => (await linkVerifier()).verifyAttestation(value);

/**
 * The verdict on this request's token, read once per request:
 *   { state: "none" }                   no PrivateToken credential
 *   { state: "malformed" }              more than one field, or over the bound
 *   { state: "verified", digest, former }  Link issued it (not yet checked as unspent)
 *   { state: "rejected", code }         the verifier refused it
 *   { state: "unavailable" }            the issuer could not be read in time
 * Never throws. `verify` is a test seam (value -> the SDK's result shape).
 */
export async function linkAttestationOf(req, { verify = defaultVerify, timeoutMs = LINK_VERIFY_MS } = {}) {
  const h = held.get(req);
  if (!h) return { state: "none" };
  if (h.verdict) return h.verdict;
  if (h.malformed) return (h.verdict = { state: "malformed" });
  let verdict;
  try {
    const r = await withLoopTimeout(Promise.resolve().then(() => verify(h.value)), timeoutMs, () => new Error("timed out"));
    // A verdict of valid on a value that holds no well-formed token is
    // refused: the spent mark needs the decoded token.
    const digest = r && r.valid === true ? await attestationDigest(h.value) : null;
    if (digest) verdict = { state: "verified", digest, former: await formerAttestationDigests(h.value) };
    else if (r && r.valid === true) verdict = { state: "rejected", code: "malformed_protocol_input" };
    else {
      const code = String(r?.failures?.[0]?.code || "invalid");
      verdict = code === "issuer_unavailable" ? { state: "unavailable" } : { state: "rejected", code };
    }
  } catch { verdict = { state: "unavailable" }; }
  counts[verdict.state === "verified" ? "verified" : (verdict.state === "rejected" ? "rejected" : "unavailable")]++;
  // The value is not needed once judged.
  held.set(req, { verdict });
  return verdict;
}
/** Count an outcome of the claim path (spent, granted). */
export function noteLinkAttestation(what) { if (Object.hasOwn(counts, what)) counts[what]++; }
/** This process's counts since boot, for the operator view: no token, digest, payer or address. */
export function linkIdentityStatus() { return { enabled: linkIdentityPerkEnabled(), ipPerDay: linkIdentityIpPerDay(), counts: { ...counts } }; }
/** Test seam: forget the loaded verifier and the counts. */
export function resetLinkIdentityForTests() { verifierPromise = null; for (const k of Object.keys(counts)) counts[k] = 0; }
