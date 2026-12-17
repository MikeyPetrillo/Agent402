// L402 over the Lightning rail: the 402 carries
//   WWW-Authenticate: L402 macaroon="<base64>", invoice="<bolt11>"
// and the buyer answers
//   Authorization: L402 <base64 macaroon>:<hex preimage>
// (the earlier LSAT name is read the same way). The invoice is the rail's
// one invoice for this 402 (src/lightning-rail.js); the macaroon is ours: a
// version 2 macaroon whose identifier is the L402 one (version 0, the payment
// hash, a random token id) and whose signature chain is keyed by a root key
// derived from MPP_SECRET_KEY, with first-party caveats for the service and
// the invoice's expiry. A macaroon verifies only under our key, and only for
// the payment hash its identifier names; the claim is the rail's.
//
// The L402 challenge goes FIRST in WWW-Authenticate: an MPP client splits the
// header at each `Payment ` and reads to the next one, so a scheme placed
// after a Payment challenge would be read into it.
import { createHmac, randomBytes } from "node:crypto";
import { secretEqual } from "./secret-equal.js";
import { l402Enabled } from "./lightning-config.js";

export const L402_SERVICE = "agent402";
const KEYGEN = "macaroons-key-generator";

const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
/** Our L402 root key: derived from MPP_SECRET_KEY, never stored. */
export function l402RootKey(secret = process.env.MPP_SECRET_KEY || "") {
  return hmac(String(secret), "agent402-l402-root-key");
}

function varint(n) { const out = []; while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; } out.push(n); return Buffer.from(out); }
function readVarint(buf, at) { let n = 0, shift = 0; for (let i = at; i < buf.length && i < at + 5; i++) { n |= (buf[i] & 0x7f) << shift; if (!(buf[i] & 0x80)) return [n >>> 0, i + 1]; shift += 7; } return [null, at]; }
const field = (type, data) => Buffer.concat([Buffer.from([type]), varint(data.length), data]);
const EOS = Buffer.from([0]);

/** Mint a macaroon for a payment hash. */
export function mintL402Macaroon({ paymentHash, expiresAt, rootKey = l402RootKey(), location = "" }) {
  const id = Buffer.concat([Buffer.from([0, 0]), Buffer.from(paymentHash, "hex"), randomBytes(32)]);
  const caveats = [`services=${L402_SERVICE}:0`, `expires=${Math.floor(expiresAt / 1000)}`].map((c) => Buffer.from(c, "utf8"));
  let sig = hmac(hmac(KEYGEN, rootKey), id);
  for (const c of caveats) sig = hmac(sig, c);
  const parts = [Buffer.from([2]), ...(location ? [field(1, Buffer.from(location, "utf8"))] : []), field(2, id), EOS];
  for (const c of caveats) parts.push(field(2, c), EOS);
  parts.push(EOS, field(6, sig));
  return Buffer.concat(parts).toString("base64");
}

/** Decode a version 2 macaroon: { identifier, caveats: [Buffer], signature } or null. */
export function decodeMacaroon(b64) {
  try {
    const buf = Buffer.from(String(b64).replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (buf.length < 4 || buf.length > 4096 || buf[0] !== 2) return null;
    let at = 1;
    const readField = () => { const type = buf[at]; if (type === 0) { at++; return { type: 0 }; } const [len, next] = readVarint(buf, at + 1); if (len === null || next + len > buf.length) throw new Error("short"); const data = buf.subarray(next, next + len); at = next + len; return { type, data }; };
    let f = readField();
    if (f.type === 1) f = readField();
    if (f.type !== 2) return null;
    const identifier = f.data;
    if (readField().type !== 0) return null;
    const caveats = [];
    for (;;) {
      const g = readField();
      if (g.type === 0) break;
      if (g.type !== 2) return null;
      caveats.push(g.data);
      for (;;) { const h = readField(); if (h.type === 0) break; if (h.type === 4 || h.type === 1) return null; } // third-party caveats are not ours
      if (caveats.length > 16) return null;
    }
    const s = readField();
    if (s.type !== 6 || s.data.length !== 32 || at !== buf.length) return null;
    return { identifier, caveats, signature: s.data };
  } catch { return null; }
}

/** Verify one of our macaroons: { ok, paymentHash } or { ok: false, reason }. */
export function verifyL402Macaroon(b64, { rootKey = l402RootKey(), now = Date.now() } = {}) {
  const m = decodeMacaroon(b64);
  if (!m) return { ok: false, reason: "the macaroon does not decode" };
  if (m.identifier.length !== 66 || m.identifier[0] !== 0 || m.identifier[1] !== 0) return { ok: false, reason: "not an L402 version 0 identifier" };
  let sig = hmac(hmac(KEYGEN, rootKey), m.identifier);
  for (const c of m.caveats) sig = hmac(sig, c);
  if (!secretEqual(sig, m.signature)) return { ok: false, reason: "the macaroon was not issued by this server" };
  for (const c of m.caveats.map((x) => x.toString("utf8"))) {
    const [k, v] = [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)];
    if (k === "services") { if (!v.split(",").some((s) => s.split(":")[0].trim() === L402_SERVICE)) return { ok: false, reason: "the macaroon is for another service" }; }
    else if (k === "expires") { if (!(Number(v) * 1000 + 60_000 >= now)) return { ok: false, reason: "expired" }; }
    else return { ok: false, reason: "the macaroon carries a caveat this server does not know" };
  }
  return { ok: true, paymentHash: m.identifier.subarray(2, 34).toString("hex") };
}

/** Read `Authorization: L402 <macaroon>:<preimage>` (or LSAT). */
export function readL402Authorization(auth) {
  const m = /^(?:L402|LSAT)\s+([A-Za-z0-9+/=_-]{8,4096}):([0-9a-fA-F]{64})\s*$/.exec(String(auth || ""));
  return m ? { macaroon: m[1], preimage: m[2].toLowerCase() } : null;
}
export const isL402Authorization = (auth) => /^(?:L402|LSAT)\s/i.test(String(auth || ""));

/** The L402 surface for the rail. */
export function createL402Surface({ rootKey = () => l402RootKey() } = {}) {
  return {
    name: "l402",
    enabled: () => l402Enabled(),
    bind(_req, offer) {
      offer.__l402Header = `L402 macaroon="${mintL402Macaroon({ paymentHash: offer.paymentHash, expiresAt: offer.expiresAt, rootKey: rootKey() })}", invoice="${offer.invoice}"`;
      return {};
    },
    // First in the header (see the note above); run after every other appender.
    onWriteHead(_req, res, offer) {
      if (!offer.__l402Header) return;
      const existing = res.getHeader("WWW-Authenticate");
      res.setHeader("WWW-Authenticate", existing ? `${offer.__l402Header}, ${existing}` : offer.__l402Header);
    },
  };
}

/** The inbound gate: an L402 proof is admitted (its invoice spent) before the handler. */
export function createL402Gate({ rail, rootKey = () => l402RootKey() }) {
  return async function l402Gate(req, res, next) {
    const auth = req.headers.authorization;
    if (!isL402Authorization(auth)) return next();
    const refuse = (status, error, extra = {}) => res.status(status).set("Cache-Control", "no-store").json({ error, ...extra });
    const a = readL402Authorization(auth);
    if (!a) { delete req.headers.authorization; req.__l402Error = "the Authorization value is not <macaroon>:<64 hex preimage>"; return next(); }
    const v = verifyL402Macaroon(a.macaroon, { rootKey: rootKey() });
    if (!v.ok) { delete req.headers.authorization; req.__l402Error = v.reason; return next(); }
    let r;
    try { r = await rail.admit(req, res, { surface: "l402", preimage: a.preimage, expectedHash: v.paymentHash }); }
    catch { res.setHeader("Retry-After", "5"); return refuse(503, "The Lightning payment could not be checked right now; nothing was spent. Retry in a few seconds."); }
    if (!r.ok) {
      const p = r.problem;
      if (p.status === 503) res.setHeader("Retry-After", "5");
      if (p.details?.charged === true || p.status === 503) return refuse(p.status, p.detail, p.details || {});
      delete req.headers.authorization;
      req.__l402Error = p.detail;
      return next();
    }
    return next();
  };
}
