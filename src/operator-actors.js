// Operator actors: one token per caller, each honored only on the routes it
// names (least privilege), beside the one shared operator token.
//
// OPERATOR_ACTOR_TOKENS is JSON: actor name -> { sha256, paths, session? }.
//   - sha256: the hex SHA-256 digest of the actor's token. The server holds
//     digests only, never an actor's token: a presented token is hashed and
//     compared with every digest in constant time (src/secret-equal.js:
//     timingSafeEqual over equal-length digests; every actor compared, no
//     early exit).
//   - paths: the rules the token is honored on, each "<METHODS> <path>":
//     METHODS is a comma list of GET, POST, PUT, PATCH and DELETE (GET also
//     covers HEAD); the path is exact ("/__operator/stats") or a prefix that
//     ends in "/*" ("/__operator/refunds/*" covers the path itself and every
//     path below it, at a segment boundary). A public surface's operator view
//     (/api/gateway-status, /api/status/probe) is honored only when its own
//     path is listed. The bare word "settle-via" lets the token name a
//     facilitator on a paid call (X-Agent402-Settle-Via, src/settle-preference.js)
//     without opening any route.
//   - session: true lets the token open a browser session at the sign-in form
//     (a person's token), only while no passkey is registered; the session is
//     held to the same rules. Every other actor is header-only automation. A
//     person whose rules hold every method on "/__operator/*" is the owner:
//     only the owner's session (beside the shared token's and a passkey's)
//     may enroll a passkey (actorHasFullOperatorScope).
// Outside its rules a token is treated exactly like a wrong one: the route
// answers as it does without a credential (the 404, the public view) and the
// guessing budget is charged (src/server/operator-auth.js).
//
// A configuration that does not parse, or holds one bad entry, is refused
// whole (no actor is honored) and the boot log names the problem, never a
// digest. The actor list is docs/operator-actors.md.
//
// The shared token (AGENT402_OPERATOR_TOKEN) keeps working until
// OPERATOR_LEGACY_TOKEN=off, so a rollout has no gap. Its word on the operator
// view of /api/gateway-status (operatorLegacyTokenStatus): off, in-use, or
// attention while it is still accepted after actors are configured.
import { createHash } from "node:crypto";
import { secretEqual } from "./secret-equal.js";

export const ACTOR_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const PATH_RE = /^\/[A-Za-z0-9._~\-/]{0,200}$/;
export const CAPABILITIES = Object.freeze(["settle-via"]);
/** At most this many actors and this many rules per actor. */
export const MAX_ACTORS = 64;
export const MAX_RULES = 64;

/** The path a rule is matched against: no query, lower case, no trailing slash. */
export function normalizeOperatorPath(raw) {
  let p = String(raw ?? "").split("?")[0].split("#")[0].toLowerCase();
  if (!p.startsWith("/")) p = `/${p}`;
  let end = p.length;
  while (end > 1 && p.charCodeAt(end - 1) === 47) end--;
  p = p.slice(0, end);
  return p || "/";
}
/** A path a rule can never match: dot segments, empty segments, encoded bytes. */
const unsafePath = (p) => p.includes("//") || p.includes("%") || /(^|\/)\.\.?(\/|$)/.test(p);

/** One rule from its text, or a reason it is refused. */
export function parseRule(text) {
  const s = String(text ?? "").trim();
  if (CAPABILITIES.includes(s)) return { capability: s };
  const m = /^([A-Za-z,]+)\s+(\S+)$/.exec(s);
  if (!m) return { error: "a rule reads \"<METHODS> <path>\" or a capability" };
  const methods = [...new Set(m[1].toUpperCase().split(",").filter(Boolean))];
  if (!methods.length || methods.some((x) => !METHODS.has(x))) return { error: "methods are GET, POST, PUT, PATCH or DELETE" };
  let path = m[2];
  let prefix = false;
  if (path.endsWith("/*")) { prefix = true; path = path.slice(0, -2); }
  if (!PATH_RE.test(path) || path.includes("*")) return { error: "a path starts with / and holds no wildcard but a final /*" };
  path = normalizeOperatorPath(path);
  if (unsafePath(path)) return { error: "a path holds no empty or dot segment" };
  if (prefix && path === "/") return { error: "a rule never covers every path" };
  return { methods, path, prefix };
}

/**
 * Parse OPERATOR_ACTOR_TOKENS. Returns { state, actors, error }: state
 * "unset" (nothing configured), "ok", or "invalid" (refused whole: actors is
 * empty and error names the problem without a digest).
 */
export function parseActorConfig(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { state: "unset", actors: new Map(), error: null };
  const refuse = (error) => ({ state: "invalid", actors: new Map(), error });
  let obj;
  try { obj = JSON.parse(text); } catch { return refuse("the actor token setting is not JSON"); }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return refuse("the actor token setting is not an object of actors");
  const names = Object.keys(obj);
  if (!names.length) return refuse("the actor token setting names no actor");
  if (names.length > MAX_ACTORS) return refuse(`the actor token setting names more than ${MAX_ACTORS} actors`);
  const actors = new Map();
  const seen = new Set();
  for (const name of names) {
    const a = obj[name];
    if (!ACTOR_NAME_RE.test(name) || name === "legacy" || name === "passkey") return refuse(`actor name "${String(name).slice(0, 40)}" is not a lower-case name (or is reserved)`);
    if (!a || typeof a !== "object" || Array.isArray(a)) return refuse(`actor ${name}: not an object`);
    const digest = String(a.sha256 ?? "").toLowerCase();
    if (!DIGEST_RE.test(digest)) return refuse(`actor ${name}: sha256 is not a 64-character hex digest`);
    if (seen.has(digest)) return refuse(`actor ${name}: shares its digest with another actor`);
    seen.add(digest);
    if (!Array.isArray(a.paths) || !a.paths.length || a.paths.length > MAX_RULES) return refuse(`actor ${name}: paths is a list of 1 to ${MAX_RULES} rules`);
    const rules = [];
    for (const r of a.paths) {
      const p = parseRule(r);
      if (p.error) return refuse(`actor ${name}: rule "${String(r).slice(0, 80)}": ${p.error}`);
      rules.push(p);
    }
    if (a.session !== undefined && typeof a.session !== "boolean") return refuse(`actor ${name}: session is true or false`);
    actors.set(name, { name, digest: Buffer.from(digest, "hex"), rules, session: a.session === true });
  }
  return { state: "ok", actors, error: null };
}

/** Whether one actor's rules cover a method and path, or name a capability. */
export function actorAllows(actor, { method = "GET", path = "/", capability = null } = {}) {
  if (!actor) return false;
  if (capability) return actor.rules.some((r) => r.capability === capability);
  const m = String(method || "GET").toUpperCase() === "HEAD" ? "GET" : String(method || "GET").toUpperCase();
  const p = normalizeOperatorPath(path);
  if (unsafePath(p)) return false;
  return actor.rules.some((r) => !r.capability && r.methods.includes(m) && (r.prefix ? p === r.path || p.startsWith(`${r.path}/`) : p === r.path));
}

/**
 * Whether an actor holds the whole operator console: a person's token
 * (session: true) whose rules together cover every method on /__operator and
 * every path below it. Only such an actor (the owner), the shared token or a
 * passkey session may enroll a passkey, since a passkey session opens every
 * operator route: a scoped person never gains more by enrolling one.
 */
export function actorHasFullOperatorScope(actor) {
  if (!actor?.session || !Array.isArray(actor.rules)) return false;
  // The union of the actor's rules: access split across rules (GET in one,
  // the writes in another) is the same whole console.
  const held = new Set();
  for (const r of actor.rules) {
    if (!r.capability && r.prefix && r.path === "/__operator") for (const m of r.methods) held.add(m);
  }
  return [...METHODS].every((m) => held.has(m));
}

const sha256 = (s) => createHash("sha256").update(String(s), "utf8").digest();
/** The actor whose digest the token hashes to, or null. Every digest is compared. */
export function actorOfToken(actors, token) {
  if (typeof token !== "string" || !token || token.length > 4096) return null;
  const d = sha256(token);
  let found = null;
  for (const a of actors.values()) {
    if (secretEqual(d, a.digest) && !found) found = a;
  }
  return found;
}

/** The path the router dispatches this request on (after any rewrite of
 *  req.url), whole also inside a middleware mounted below a prefix. */
export function requestPath(req) {
  const raw = typeof req?.path === "string" ? `${req.baseUrl || ""}${req.path}` : String(req?.originalUrl || "/");
  return normalizeOperatorPath(raw);
}

// ---- the process's configuration ---------------------------------------------
let config = null;
const legacyUse = { lastAt: 0 };
export function operatorActorConfig(env = process.env) {
  if (!config) {
    config = parseActorConfig(env.OPERATOR_ACTOR_TOKENS);
    if (config.state === "invalid") console.warn(`[operator-actors] OPERATOR_ACTOR_TOKENS refused, no actor token is honored: ${config.error}`);
    else if (config.state === "ok") {
      const legacy = String(env.AGENT402_OPERATOR_TOKEN || "");
      if (legacy && actorOfToken(config.actors, legacy)) console.warn("[operator-actors] an actor's digest is the shared operator token's: mint the actor a token of its own");
      console.log(`[operator-actors] ${config.actors.size} actor token(s) configured`);
    }
  }
  return config;
}
export const operatorActors = () => operatorActorConfig().actors;
/** The shared token is accepted unless OPERATOR_LEGACY_TOKEN=off. */
export function legacyOperatorTokenAccepted(env = process.env) {
  return String(env.OPERATOR_LEGACY_TOKEN || "").trim().toLowerCase() !== "off";
}
export function noteLegacyTokenUse(now = Date.now()) { legacyUse.lastAt = now; }

/**
 * The operator view's word: off (the shared token is refused or unset),
 * in-use (it is accepted), attention (it is accepted while actor tokens are
 * configured: the rollout is not finished). `full` adds the reading.
 */
export function operatorLegacyTokenStatus({ full = false, env = process.env } = {}) {
  try {
    const cfg = operatorActorConfig(env);
    const accepted = legacyOperatorTokenAccepted(env) && Boolean(env.AGENT402_OPERATOR_TOKEN);
    const status = !accepted ? "off" : cfg.state === "ok" ? "attention" : "in-use";
    if (!full) return { status };
    return {
      status, actors: cfg.actors.size, actorConfig: cfg.state,
      ...(cfg.error ? { actorConfigError: cfg.error } : {}),
      legacyLastUsedAt: legacyUse.lastAt ? new Date(legacyUse.lastAt).toISOString() : null,
    };
  } catch { return { status: "unknown" }; }
}

// ---- browser sessions bound to what opened them --------------------------------
// A session id is 64 hex characters (the shared token's sign-in, unchanged),
// or that plus ".a.<actor>" (an actor's sign-in) or ".p.<16 hex>" (a passkey's
// sign-in, the first 16 hex of the credential id's digest). The whole string
// is what the session store keys, so an edited suffix names no session.
export const OP_SESSION_ID_RE = /^[0-9a-f]{64}(?:\.a\.[a-z0-9][a-z0-9-]{0,39}|\.p\.[0-9a-f]{16})?$/;
export function sessionIdFor(random, via = { kind: "legacy" }) {
  if (via?.kind === "actor" && ACTOR_NAME_RE.test(via.actor || "")) return `${random}.a.${via.actor}`;
  if (via?.kind === "passkey" && /^[0-9a-f]{16}$/.test(via.credential || "")) return `${random}.p.${via.credential}`;
  return random;
}
/** What opened a session: { kind: "legacy" } | { kind: "actor", actor } | { kind: "passkey", credential } | null. */
export function sessionBindingOf(sid) {
  if (typeof sid !== "string" || !OP_SESSION_ID_RE.test(sid)) return null;
  const rest = sid.slice(64);
  if (!rest) return { kind: "legacy" };
  if (rest.startsWith(".a.")) return { kind: "actor", actor: rest.slice(3) };
  return { kind: "passkey", credential: rest.slice(3) };
}
/** The name the access record keeps for a binding or a header credential. */
export function actorLabel(b) {
  if (!b) return null;
  if (b.kind === "actor") return b.actor;
  return b.kind === "passkey" ? "passkey" : "legacy";
}

/** Tests: read the environment again. */
export function _resetOperatorActorsForTests() { config = null; legacyUse.lastAt = 0; }
