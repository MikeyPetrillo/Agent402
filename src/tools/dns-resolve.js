// One DNS read for the tools that look up a name: the host's resolver, hedged
// by the public resolvers, and one shape for a lookup no resolver answered.
//
// A caller-named lookup (dns, dns-lookup, spf-check, dmarc-check, dkim-lookup,
// the mail checks, the domain audit's DNS posture) asks the host's resolver first. When it fails with a
// resolver failure, or has not answered within DNS_HEDGE_MS, the same query is
// asked of PUBLIC_RESOLVERS (each in turn, PUBLIC_SERVER_MS each). The first
// records, or the first authoritative "no such name" / "no data", is the
// answer. Only when both sides fail, or the call's deadline passes, does the
// lookup fail, and then in node's own words (`query<Type> <CODE> <name>`), so
// a sweep can read the query back and ask the same resolvers itself
// (scripts/lib/upstream-outage.js dnsSourceVerdict).
//
// A tool answers that failure as dnsUnavailableError: a 503 with Retry-After
// and its attribution in fields, never a 502 of ours and never a 200 with no
// records. A malformed name stays the caller's 400 (dns-name-filter.js).
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { isPrivateIp } from "./fetch-guard.js";

/** The public resolvers a lookup asks beside the host's own (the runner's read
 *  asks the same list: scripts/test-upstream-outage.js holds them equal). */
export const PUBLIC_RESOLVERS = Object.freeze(["8.8.8.8", "9.9.9.9", "1.1.1.1"]);
/** The codes that say a resolver did not answer the question (as opposed to an
 *  answer of "no such name" or "no data"). */
export const RESOLVER_FAILURES = Object.freeze(new Set(["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED", "EREFUSED"]));
export const DNS_HEDGE_MS = 1_000;
export const PUBLIC_SERVER_MS = 800;
/** Seconds a caller is told to wait before the same lookup again. */
export const DNS_RETRY_AFTER_S = 30;

/** node's query word for a record type: TXT -> queryTxt, AAAA -> queryAaaa. */
export const queryWord = (type) => {
  const t = String(type || "A").toUpperCase();
  return `query${t[0]}${t.slice(1).toLowerCase()}`;
};
/** A resolver failure in node's words, `query<Type> <CODE> <name>`. */
export function resolverFailure(type, name, code) {
  return Object.assign(new Error(`${queryWord(type)} ${code} ${name}`), { code, hostname: name });
}

function leg(servers, perServerMs) {
  return (name, type, signal) => {
    const r = servers ? new Resolver({ timeout: perServerMs, tries: 1 }) : new Resolver();
    if (servers) r.setServers([...servers]);
    const cancel = () => { try { r.cancel(); } catch { /* already settled */ } };
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    return r.resolve(name, type).finally(() => signal?.removeEventListener("abort", cancel));
  };
}
const DEFAULT_LEGS = Object.freeze({ host: leg(null), public: leg(PUBLIC_RESOLVERS, PUBLIC_SERVER_MS), hedgeMs: DNS_HEDGE_MS });
let legs = DEFAULT_LEGS;
/** Test hook: swap the host or public lookup ((name, type, signal) => Promise)
 *  or the hedge; null restores the defaults. */
export function setDnsResolveLegs(next) { legs = next ? { ...DEFAULT_LEGS, ...next } : DEFAULT_LEGS; }

// The host's resolver also serves the platform's private zone, and follows a
// caller's public CNAME into it. An address answer of the host's resolver that
// holds a private address is not read back: the public resolvers are asked,
// and answer what the internet sees for the name.
const hostAddresses = (name, type, signal) => Promise.resolve(legs.host(name, type, signal)).then((records) => {
  if (Array.isArray(records) && records.some((r) => isPrivateIp(String(typeof r === "object" && r ? r.address : r)))) throw resolverFailure(type, name, "EREFUSED");
  return records;
});

// The other record types cannot be judged by what they hold, so they are
// judged by where the name leads. A name the caller may ask for is never one
// of the private zone's own (dns-name-filter.js), so the host's resolver can
// only answer from that zone for a name that is an alias (a CNAME, which it
// follows there). The host's resolver is asked whether the name is one, beside
// the question itself: its answer is read back only for a name that is not,
// and a name that is an alias, or whose alias lookup did not answer, is
// answered by the public resolvers alone. A CNAME lookup reads no other zone
// (its answer is the name the caller's own zone published).
const hostRecords = async (name, type, signal) => {
  const [records, alias] = await Promise.allSettled([legs.host(name, type, signal), legs.host(name, "CNAME", signal)]);
  const isAlias = alias.status === "fulfilled" && !(Array.isArray(alias.value) && alias.value.length === 0);
  if (isAlias) throw resolverFailure(type, name, "EREFUSED");
  // No records to read back: the failure, or "no such name" / "no data", as it came.
  if (records.status === "rejected") throw records.reason;
  const notAlias = alias.status === "rejected" ? alias.reason?.code === "ENODATA" || alias.reason?.code === "ENOTFOUND" : true;
  if (!notAlias) throw resolverFailure(type, name, "EREFUSED");
  return records.value;
};

/** Resolve `type` records for `name` (see the header). Rejects with the first
 *  authoritative ENOTFOUND / ENODATA or other non-resolver error as it came,
 *  with a resolver failure in node's words when every side failed, with
 *  ETIMEOUT at `timeoutMs`, and with ECANCELLED when `signal` aborts. */
export function resolveHedged(name, type = "A", { timeoutMs = 4_000, signal } = {}) {
  const t = String(type || "A").toUpperCase();
  return new Promise((resolve, reject) => {
    const ctrls = [];
    let done = false, hedge = null, deadline = null, publicStarted = false, hostFailed = null, publicFailed = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(hedge); clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
      for (const c of ctrls) c.abort();
      fn(v);
    };
    const onAbort = () => finish(reject, resolverFailure(t, name, "ECANCELLED"));
    const run = (lookup, onFail) => {
      const c = new AbortController();
      ctrls.push(c);
      Promise.resolve().then(() => lookup(name, t, c.signal)).then((r) => finish(resolve, r), (e) => { if (!done) onFail(e); });
    };
    const bothFailed = (e) => finish(reject, resolverFailure(t, name, e.code));
    const startPublic = () => {
      clearTimeout(hedge);
      if (done || publicStarted) return;
      publicStarted = true;
      run(legs.public, (e) => {
        if (!RESOLVER_FAILURES.has(e?.code)) return finish(reject, e);
        publicFailed = e;
        if (hostFailed) bothFailed(e);
      });
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    run(t === "A" || t === "AAAA" ? hostAddresses : t === "CNAME" ? legs.host : hostRecords, (e) => {
      if (!RESOLVER_FAILURES.has(e?.code)) return finish(reject, e);
      hostFailed = e;
      if (publicFailed) return bothFailed(publicFailed);
      startPublic();
    });
    if (Number.isFinite(legs.hedgeMs) && legs.hedgeMs >= 0) hedge = setTimeout(startPublic, legs.hedgeMs);
    deadline = setTimeout(() => finish(reject, resolverFailure(t, name, "ETIMEOUT")), timeoutMs);
  });
}

/** The reverse-lookup name of an address (in-addr.arpa / ip6.arpa), or null
 *  for text that is not one: a PTR read asks for it through resolveHedged. */
export function reverseNameOf(ip) {
  const s = String(ip ?? "").trim().toLowerCase();
  const quads = (v4) => v4.split(".").map(Number);
  if (isIP(s) === 4) return `${quads(s).reverse().join(".")}.in-addr.arpa`;
  if (isIP(s) !== 6) return null;
  const groups = (part) => {
    if (!part) return [];
    const g = part.split(":"), last = g.at(-1);
    if (last.includes(".")) { const o = quads(last); g.splice(-1, 1, ((o[0] << 8) | o[1]).toString(16), ((o[2] << 8) | o[3]).toString(16)); }
    return g;
  };
  const [head, tail] = s.split("%")[0].split("::");
  const h = groups(head), t = tail === undefined ? [] : groups(tail);
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (full.length !== 8) return null;
  return `${[...full.map((g) => g.padStart(4, "0")).join("")].reverse().join(".")}.ip6.arpa`;
}

/** True when `err` is a lookup no resolver answered (resolveHedged's failure). */
export const isResolverFailure = (err) => RESOLVER_FAILURES.has(err?.code);

/** The answer for a lookup no resolver answered: a 503 with Retry-After, the
 *  failed query in node's words, and who failed in fields (a SERVFAIL or
 *  REFUSED is the zone's servers answering that they failed; a timeout or a
 *  refused connection shows nothing about which side failed). */
export function dnsUnavailableError(name, err) {
  const code = err?.code;
  return Object.assign(new Error(`DNS lookup failed for ${name}: ${err?.message || code}`), {
    statusCode: 503,
    retryAfter: DNS_RETRY_AFTER_S,
    attribution: code === "ESERVFAIL" || code === "EREFUSED" ? "upstream" : "unknown",
  });
}
