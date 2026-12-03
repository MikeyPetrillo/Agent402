// Refuse TLS chains through a distrusted intermediate CA, for this SDK's own
// requests only (nothing global changes in the caller's process).
//
// The private keys of the intermediate CAs below are recoverable (Mozilla bug
// 2083449). A cross-signed path makes them validate against "emSign ECC Root
// CA - G3" in Node's bundled store, and Node checks no revocation by default,
// so a certificate minted with one of these keys for a seller's host would be
// accepted, and a forged 402 could name a different payTo. The check is keyed
// on the SubjectPublicKeyInfo sha256 of every certificate in the presented
// chain. It can be removed once the Node releases this SDK supports ship a CA
// store that no longer builds the path: the supported floor is Node 22
// (engines.node in package.json), so that is every release from 22.0 on.
//
// distrustFetch(baseFetch) returns a fetch that sends each request through a
// dedicated undici Agent whose connect.checkServerIdentity refuses such a
// chain, then runs Node's own hostname check. It applies only while the
// process-wide dispatcher is still Node's own default; once the caller has
// installed one (setGlobalDispatcher: a proxy, a custom CA, timeouts), the
// request goes out through theirs unchanged and their TLS choices win.
import tls from "node:tls";
import { createHash, X509Certificate } from "node:crypto";

export const DISTRUSTED_SPKI_SHA256 = Object.freeze({
  "ebed6475c2c2d80fcb199f3fe8dd6e6b3ce60b77eb15d4e42c3dec0c6f5b5105": "EM DV TLS CA - G3B",
  "43bffa19d6ef651451f6841e019931e96f6f2eaeff28ab4b6f1ce4576de2717b": "EM OV TLS CA - G3B",
  "e0254c7fcdc265e2f0f8a428dabb75ab4ae039b4872d62f5ee57f0877d5a8a41": "EM EV TLS CA - G3B",
  "49dd353dc2b919a3770645117d0e60c16115e7d1bc259eefe734b00ea434fe5f": "EM DV TLS CA - G3C",
  "63ecefee431d49523bc1136c4e72d0206a477086caf606cd5cf025686c109cf8": "EM OV TLS CA - G3C",
  "5c0660a2b164910d8ff589c18e14552e9e0ec237dcefe2cb736d41a4811f81a0": "EM EV TLS CA - G3C",
  "ec4ffa1ad0ac88081314b7aaffef6a91f97cd57291bb5ba686c5415f5eb4f6b6": "EM OV CS CA - G3B",
  "92c063d67e8f14db71d288e11266ffdaf69cbf115f7bab14f3bc2f68d25e0e30": "EM OV CS CA - G3C",
});

/** checkServerIdentity that refuses a chain through a listed key (plus any
 *  `extraSpki` hex hashes), else defers to Node's hostname check. */
export function distrustCheckServerIdentity(extraSpki = []) {
  const extra = new Set([...extraSpki].map((h) => String(h).toLowerCase()));
  const nodeCheck = tls.checkServerIdentity;
  return (host, cert) => {
    const seen = [];
    for (let c = cert; c && typeof c === "object" && !seen.includes(c) && seen.length < 16; c = c.issuerCertificate === c ? null : c.issuerCertificate) {
      seen.push(c);
      if (!c.raw) continue;
      let spki;
      try {
        spki = createHash("sha256").update(new X509Certificate(c.raw).publicKey.export({ type: "spki", format: "der" })).digest("hex");
      } catch {
        return Object.assign(new Error(`Refusing the TLS certificate for ${host}: distrusted intermediate check could not read the certificate chain`), { code: "ERR_TLS_DISTRUSTED_INTERMEDIATE" });
      }
      const name = DISTRUSTED_SPKI_SHA256[spki] || (extra.has(spki) ? "listed key" : null);
      if (name) return Object.assign(new Error(`Refusing the TLS certificate for ${host}: distrusted intermediate (${name}) in the certificate chain`), { code: "ERR_TLS_DISTRUSTED_INTERMEDIATE" });
    }
    return nodeCheck(host, cert);
  };
}

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

// Node's own default dispatcher, observed when this module loads. Node fills
// the slot when fetch is first called (synchronously, before any connection),
// so when the slot is still empty here a data: URL fetch fills it with Node's
// instance and nothing else can have put it there. When the slot is already
// filled at load, whoever filled it is unknown and it is treated as the
// caller's (no dedicated dispatcher), unless another copy of this code (the
// client and the MCP server share it) observed that same instance as Node's.
const OBSERVED = Symbol.for("agent402.tlsDistrust.nodeDefaultDispatcher");
function observeNodeDefault() {
  if (typeof process !== "object" || !process?.versions?.node || process.versions.bun) return null;
  const current = globalThis[GLOBAL_DISPATCHER];
  if (current) return globalThis[OBSERVED] === current ? current : null;
  if (typeof globalThis.fetch !== "function") return null;
  try { globalThis.fetch("data:,").catch(() => {}); } catch { return null; }
  const observed = globalThis[GLOBAL_DISPATCHER] || null;
  if (observed) Object.defineProperty(globalThis, OBSERVED, { value: observed, configurable: false, enumerable: false, writable: false });
  return observed;
}
const NODE_DEFAULT_DISPATCHER = observeNodeDefault();

/** True when the process-wide dispatcher is not Node's own default: the
 *  caller installed one, or its origin is unknown. */
export function callerDispatcherInstalled() {
  return !NODE_DEFAULT_DISPATCHER || globalThis[GLOBAL_DISPATCHER] !== NODE_DEFAULT_DISPATCHER;
}

/** A dedicated undici Agent carrying the refusal, or null when this platform
 *  cannot take one or the caller installed their own global dispatcher (see
 *  the header). */
export async function distrustDispatcher({ extraSpki = [] } = {}) {
  if (callerDispatcherInstalled()) return null;
  const AgentClass = NODE_DEFAULT_DISPATCHER.constructor;
  if (typeof AgentClass !== "function") return null;
  return new AgentClass({ connect: { checkServerIdentity: distrustCheckServerIdentity(extraSpki) } });
}

/** Wrap a fetch so every request it makes goes through distrustDispatcher().
 *  With no baseFetch it calls globalThis.fetch as it is at request time. A
 *  caller's own init.dispatcher, or a global dispatcher the caller installed
 *  (checked on every request), is left alone. Pass the result as the base
 *  fetch of a payment wrapper (wrapFetchWithPayment(distrustFetch(), client))
 *  so the 402 and the paid retry both go through it. */
export function distrustFetch(baseFetch, opts = {}) {
  if (baseFetch !== undefined && typeof baseFetch !== "function") throw new Error("distrustFetch needs a fetch function");
  let pending = null;
  return async (input, init = {}) => {
    const f = baseFetch || globalThis.fetch;
    if (callerDispatcherInstalled() || init?.dispatcher !== undefined) return f(input, init);
    pending ||= distrustDispatcher(opts).catch(() => null);
    const dispatcher = await pending;
    return f(input, dispatcher ? { ...init, dispatcher } : init);
  };
}
