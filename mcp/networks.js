// Network preference for the x402 buyer, pure helpers, no side effects; and
// the TLS refusal at the end of the file (its only load-time step is a data:
// URL fetch that makes no connection).
//
// AGENT402_NETWORKS (comma-separated, e.g. "robinhood" or "base,solana" or a
// raw CAIP-2 like "eip155:4663") restricts AND orders which payment options
// the buyer will consider from a seller's 402 `accepts`. Without it the
// underlying @x402 client picks whichever registered scheme matches first,
// which on a multi-chain seller is effectively always Base, making rails like
// USDG on Robinhood Chain unreachable no matter what the wallet holds.
import tls from "node:tls";
import { createHash, X509Certificate } from "node:crypto";
import { NETWORK_NAMES, networkIdsOf } from "./known-assets.js";
import { shownNetworks, EVM_NETWORK_ID } from "./seller-words.js";

/** Chain name -> its CAIP-2 id (the first id the known-asset table lists for
 *  that name), derived so a chain added there is named here too. */
export const NETWORK_CAIP2 = Object.freeze(Object.fromEntries(Object.entries(NETWORK_NAMES).map(([name, ids]) => [name, ids[0]])));

/** Parse "robinhood,base" / "eip155:4663" into an ordered CAIP-2 list.
 *  A chain name maps to every id the known-asset table lists for it (both
 *  Algorand spellings); unknown names pass through verbatim so raw CAIP-2
 *  ids (future chains) work without a package update. Returns [] when unset. */
export function parseNetworkPrefs(raw) {
  const ids = String(raw || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .flatMap((n) => networkIdsOf(n));
  return [...new Set(ids)];
}

const KNOWN_IDS = new Set(Object.values(NETWORK_NAMES).flat().map((id) => id.toLowerCase()));
/** Whether an entry names no network: neither a chain name of the table (or
 *  "tempo", which pay.fetch reads) nor one of its ids nor an EVM chain number. */
export const isUnknownNetwork = (n) => n.toLowerCase() !== "tempo" && !EVM_NETWORK_ID.test(n.toLowerCase()) && !networkIdsOf(n.toLowerCase()).some((id) => KNOWN_IDS.has(id.toLowerCase()));
export const HIDDEN_ENTRY = "(not shown)";
const shownEntry = (n) => (/^[A-Za-z-]{1,20}$/.test(n) ? n : HIDDEN_ENTRY);
/** The AGENT402_NETWORKS entries that name no network (isUnknownNetwork).
 *  They stay in the preferences, where they match nothing, so a misspelled
 *  name allows no payment. One is printed only when it is letters and hyphens,
 *  up to 20 characters, and the only one (a recovery phrase is a list of
 *  words, and a piece of one is too); any other reads HIDDEN_ENTRY, since a key may have been typed there. */
export function unknownNetworks(raw) {
  const entries = [...new Set(String(raw || "").split(",").map((s) => s.trim()).filter(Boolean).filter(isUnknownNetwork))].filter((n, i, all) => all.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i);
  return entries.map((n) => (entries.length === 1 ? shownEntry(n) : HIDDEN_ENTRY));
}
/** The AGENT402_NETWORKS preferences (parseNetworkPrefs) as an answer may list them. */
export const shownPrefs = (prefs) => { const many = prefs.filter(isUnknownNetwork).length > 1; return prefs.map((p) => (!isUnknownNetwork(p) ? p : many ? HIDDEN_ENTRY : shownEntry(p))); };
/** What is said of them, or "" when every entry is known. */
export function unknownNetworksText(unknown) {
  if (!unknown.length) return "";
  const hidden = unknown.filter((n) => n === HIDDEN_ENTRY).length, many = unknown.length > 1;
  const notShown = `(not shown, in case ${hidden > 1 ? "one" : "it"} is a key)`, form = many ? "are not networks" : "is not a network";
  const what = !hidden ? `names "${unknown[0]}", which ${form}`
    : `has ${many ? `${hidden} entries` : "an entry"} ${notShown} that ${form}`;
  return `AGENT402_NETWORKS ${what} this package knows, so nothing is paid on ${many ? "them" : "it"}. Use a chain name (base, polygon, solana, tempo) or an id such as eip155:8453.`;
}
/** Why a 402 is not paid under AGENT402_NETWORKS, the same words for a catalog
 *  call and pay.fetch. `allowed` and `offered` are network names for a person. */
export function networkExcludedText({ unknown = [], allowed = [], offered = [] }) {
  const only = allowed.length ? `allows payment only on ${allowed.join(", ")}` : "names no network this package knows, so it allows no payment";
  return `Refused without paying. AGENT402_NETWORKS on this MCP server ${only}, and this 402 ${offered.length ? `offers payment on ${offered.join(", ")}` : "names no network"}.${unknown.length ? ` ${unknownNetworksText(unknown)}` : ""} Nothing was signed. To allow it, add a network it offers and your wallet can pay on to AGENT402_NETWORKS, or remove the setting.`;
}

/** Filter a 402's accepts to the preferred networks, ordered by preference
 *  (all accepts for the 1st preferred chain, then the 2nd, …). Throws with an
 *  actionable message when nothing matches, better than silently paying on a
 *  chain the operator excluded. No prefs → accepts unchanged. */
export function filterAcceptsByNetworks(accepts, prefs) {
  if (!prefs?.length) return accepts;
  const list = Array.isArray(accepts) ? accepts : [];
  const picked = prefs.flatMap((caip2) => list.filter((a) => String(a?.network || "").toLowerCase() === caip2.toLowerCase()));
  if (!picked.length) {
    const offered = shownNetworks(list.map((a) => a?.network).filter(Boolean));
    throw Object.assign(new Error(
      `AGENT402_NETWORKS matched none of the seller's payment options: wanted [${shownPrefs(prefs).join(", ")}], offered [${offered.join(", ")}]. ` +
        "Remove the restriction or add one of the offered networks."
    ), { offeredNetworks: offered });
  }
  return picked;
}

/** The request header a paid call names the wallet's network in, so a
 *  server that tailors its 402 leads with that network's accepts. */
export const NETWORK_HINT_HEADER = "X-Agent402-Network";

/** The network hint this buyer sends, or null: the first AGENT402_NETWORKS
 *  entry (a known chain name lowercase, a CAIP-2 id as given), else "solana"
 *  when the only wallet is a Solana one. An entry that names no network we
 *  know (isUnknownNetwork) is never sent: a key may have been typed there.
 *  A preference only: it names no wallet and changes no price. */
export function networkHintOf(raw, { evm = false, solana = false } = {}) {
  const first = String(raw || "").split(",").map((s) => s.trim()).find(Boolean) || "";
  if (first) {
    if (isUnknownNetwork(first) || !/^[A-Za-z0-9:_-]{1,80}$/.test(first)) return null;
    return Object.prototype.hasOwnProperty.call(NETWORK_NAMES, first.toLowerCase()) ? first.toLowerCase() : first;
  }
  return !evm && solana ? "solana" : null;
}

/** Apply the preference to an @x402 client (duck-typed, any version with
 *  createPaymentPayload works): the client only ever sees the filtered,
 *  preference-ordered accepts. A 402 that offers none of them is refused, and
 *  the client's own `onNetworkExcluded(offered)`, when set, hears which
 *  networks it offered. Returns the same client for chaining. */
export function withNetworkPreference(client, prefs) {
  if (!prefs?.length) return client;
  const orig = client.createPaymentPayload.bind(client);
  client.createPaymentPayload = (paymentRequired) => {
    let accepts;
    try { accepts = filterAcceptsByNetworks(paymentRequired?.accepts, prefs); } catch (e) { client.onNetworkExcluded?.(e.offeredNetworks || []); throw e; }
    return orig({ ...paymentRequired, accepts });
  };
  return client;
}

// ---------------------------------------------------------------------------
// Transport: refuse TLS chains through a distrusted intermediate CA, for this
// server's own requests (a dedicated dispatcher, nothing global).
//
// The private keys of the intermediate CAs below are recoverable (Mozilla bug
// 2083449). A cross-signed path makes them validate against "emSign ECC Root
// CA - G3" in Node's bundled store, and Node checks no revocation by default,
// so a certificate minted with one of these keys for a seller's host would be
// accepted, and a forged 402 could name a different payTo. Keyed on the
// SubjectPublicKeyInfo sha256 of every certificate in the presented chain.
// The same code as agent402-client's tls-distrust.js (the parent repo's
// scripts/test-tls-distrust.js holds the copies equal); it lives in this file
// because the images copy an explicit file list. It applies only when the
// process-wide dispatcher is still Node's own default (a dispatcher the
// caller installed, with its proxy, CA or timeouts, is left in charge). It can be removed once the
// Node releases this package supports ship a CA store that no longer builds
// the path: the supported floor is Node 22 (engines.node in package.json), so
// that is every release from 22.0 on.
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
