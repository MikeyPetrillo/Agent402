// Network-kit (DNS + email auth) — closes the gap between the existing handful
// of network tools in kit.js (ip-info, tls-cert, whois, robots-check) and the
// daily-needed primitives every devops/email-deliverability/security audit
// reaches for. All upstreams are free public infrastructure:
//
//   • DNS — Node's built-in dns/promises module (no external API)
//   • SPF / DMARC / DKIM — parse the DNS TXT records ourselves (the specs are
//     short and self-contained; pulling in a dependency would be overkill)
//   • Multi-resolver propagation — dns.Resolver with setServers([...]) against
//     Google / Cloudflare / Quad9 / OpenDNS authoritative resolvers
//
// SSRF posture: DNS lookups can't be redirected to internal addresses (we never
// open a socket, we just resolve). The composite email-deliverability tool
// fans out 5–8 DNS queries; per-query timeouts cap the worst case at ~5s.
import { Resolver } from "node:dns";
import { validateAgentCard, A2A_WELL_KNOWN_PATHS } from "./a2a-card.js";
import { assertQueryableName, canonicalDnsName } from "./dns-name-filter.js";
import { dnsLookup, readDnsQuestion, SUPPORTED as DNS_RECORD_TYPES } from "./dns.js";
import { resolveHedged, isResolverFailure, dnsUnavailableError, queryWord } from "./dns-resolve.js";
import { markEndsAtCeiling } from "../run-ceiling.js";
import { markResaleCleared } from "../resale-terms.js";
import { relaysStrangersText } from "./provenance.js";

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// What a DNS name holds (RFC 1035): one label, and the whole name in text form.
const DNS_LABEL_MAX = 63;
const DNS_NAME_MAX = 253;

// Normalize whatever the caller sends as a "domain" / "host" / "url" / "email"
// down to a registrable hostname. Email gets the local-part stripped; URLs get
// reduced to hostname; trailing dots and case are normalized.
export function normalizeHost(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  // Email → domain
  if (s.includes("@")) s = s.split("@").pop();
  // URL → hostname
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try { s = new URL(s).hostname; } catch { /* fall through */ }
  }
  s = s.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(s)) return null;
  if (s.length > 253) return null;
  return s;
}

// Pluck the first identifier the caller is likely to have sent. Schemas declare
// the canonical name, but real agents flex on the key.
function pickHost(input, primary = "domain", aliases = ["host", "hostname", "url", "email"]) {
  for (const k of [primary, ...aliases]) {
    if (typeof input?.[k] === "string" && input[k].trim()) {
      const h = normalizeHost(input[k]);
      if (h) return assertQueryableName(h);
      throw bad(`Invalid ${primary}: "${input[k]}"`);
    }
  }
  throw bad(`Missing "${primary}". Send {"${primary}":"example.com"} (also accepts ${aliases.join("/")})`);
}

// One lookup through the shared hedged resolver (./dns-resolve.js: the host's
// resolver, then the public ones), held to the per-call timeout; upstream
// NXDOMAIN/NODATA become structured returns, not thrown errors. A lookup no
// resolver answered carries the failure in node's words (`failure`), which
// a tool that cannot answer without the record throws as the shared 503
// (lookupFailed).
async function resolveType(host, type, timeoutMs = 4000) {
  // The name the filter judged (its canonical form) is the name asked for. A
  // name with none (an include target in a record someone else published) is
  // asked of no resolver: the answer a resolver gives a malformed name.
  if (!canonicalDnsName(host)) return { records: [], error: "EBADNAME" };
  host = assertQueryableName(host);
  try {
    const records = await resolveHedged(host, type, { timeoutMs });
    return { records, error: null };
  } catch (e) {
    // ENOTFOUND = NXDOMAIN; ENODATA = host exists but no records of that type.
    // Both are legitimate "no records" answers, not failures.
    if (e.code === "ENOTFOUND" || e.code === "ENODATA") return { records: [], error: null };
    return { records: [], error: e.code || e.message, ...(isResolverFailure(e) ? { failure: e } : {}) };
  }
}

// dns-propagation's one question to one named resolver: { err, recs }, never a
// throw. A seam so the offline suite can make every resolver fail
// (scripts/test-dns-resolver-failure.js).
const askOneResolver = (resolver, host, type) => {
  const r = new Resolver();
  r.setServers([resolver]);
  // node's class-based Resolver still returns callback-based fns by
  // default — wrap one call manually.
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ err: "timeout", recs: [] }), 4000);
    r.resolve(host, type, (err, recs) => {
      clearTimeout(timer);
      resolve({ err: err ? (err.code || err.message) : null, recs: recs || [] });
    });
  });
};
let propagationAsk = askOneResolver;
export function setPropagationAsk(fn) { propagationAsk = fn || askOneResolver; }

// The error for a lookup a tool needed and could not make: the shared 503 when
// no resolver answered, else a 502 naming the code.
function lookupFailed(name, { error, failure }) {
  return failure ? dnsUnavailableError(name, failure) : bad(`DNS lookup failed for ${name}: ${error}`, 502);
}

// dns.resolveTxt returns string[][] (each record is an array of chunks ≤255B
// because RFC 1035 limits a single TXT string; longer records are split).
// We join them so callers see one logical string per record.
function joinTxtRecords(arr) {
  return (arr || []).map((chunks) => Array.isArray(chunks) ? chunks.join("") : String(chunks));
}

// ────────── SPF parser ──────────
// Spec: RFC 7208. A record looks like:
//   v=spf1 ip4:192.0.2.0/24 include:_spf.google.com a mx ~all
// We tokenize, classify each token by mechanism + qualifier, and count the
// DNS lookups (include/a/mx/ptr/exists/redirect each cost 1 — the famous
// "10 DNS lookup" SPF limit).
// Recursive lookup count (RFC 7208 §4.6.4): each include:/redirect= target's
// own record is fetched and its querying mechanisms counted, depth-limited and
// capped at 10 (past the limit the exact number no longer matters). Returns
// the count and a flat tree for the report.
async function countSpfLookupsRecursive(domain, raw, { depth = 0, maxDepth = 5, budget = { n: 0 }, tree = [] } = {}) {
  const parsed = parseSpf(raw);
  for (const m of parsed.mechanisms) {
    if (["a", "mx", "ptr", "exists"].includes(m.type)) { budget.n++; continue; }
    if (m.type === "include" || m.type === "redirect") {
      budget.n++;
      const target = String(m.value || "").replace(/^%\{[^}]*\}\.?/, "").trim();
      if (!target || depth >= maxDepth || budget.n > 10) { tree.push({ domain: target || "?", depth: depth + 1, skipped: true }); continue; }
      const { records } = await resolveType(target, "TXT", 3000);
      const sub = joinTxtRecords(records).find((r) => /^v=spf1\b/i.test(r));
      tree.push({ domain: target, depth: depth + 1, hasRecord: !!sub });
      if (sub) await countSpfLookupsRecursive(target, sub, { depth: depth + 1, maxDepth, budget, tree });
    }
  }
  return { count: budget.n, tree };
}
function parseSpf(raw) {
  const tokens = raw.trim().split(/\s+/);
  if (tokens.shift().toLowerCase() !== "v=spf1") return null;
  const mechanisms = [];
  let lookupCount = 0;
  let all = null;
  let redirect = null;
  for (const tok of tokens) {
    const m = tok.match(/^([+\-~?])?(\w+)(?::(.+))?$/i);
    if (!m) continue;
    const qualifier = ({ "+": "pass", "-": "fail", "~": "softfail", "?": "neutral" })[m[1] || "+"];
    const mech = m[2].toLowerCase();
    const value = m[3] || null;
    if (mech === "all") { all = qualifier; mechanisms.push({ type: "all", qualifier }); continue; }
    if (mech === "redirect") { redirect = value; lookupCount++; mechanisms.push({ type: "redirect", value }); continue; }
    if (["include", "a", "mx", "ptr", "exists"].includes(mech)) lookupCount++;
    mechanisms.push({ type: mech, qualifier, value });
  }
  return { mechanisms, lookupCount, all, redirect };
}

// ────────── DMARC parser ──────────
// Spec: RFC 7489. Record looks like:
//   v=DMARC1; p=reject; sp=quarantine; rua=mailto:dmarc@example.com; pct=100
// Tags are semicolon-separated key=value pairs.
function parseDmarc(raw) {
  const parts = raw.trim().split(";").map((s) => s.trim()).filter(Boolean);
  const head = parts.shift();
  if (!head || head.toLowerCase() !== "v=dmarc1") return null;
  const tags = {};
  for (const p of parts) {
    const [k, ...rest] = p.split("=");
    if (!k || !rest.length) continue;
    tags[k.trim().toLowerCase()] = rest.join("=").trim();
  }
  return {
    policy: tags.p || "none",
    subdomainPolicy: tags.sp || tags.p || "none",
    percent: tags.pct != null ? Math.max(0, Math.min(100, parseInt(tags.pct, 10) || 0)) : 100,
    alignment: { spf: tags.aspf || "r", dkim: tags.adkim || "r" },
    reportingUris: {
      aggregate: (tags.rua || "").split(",").map((s) => s.trim()).filter(Boolean),
      failure: (tags.ruf || "").split(",").map((s) => s.trim()).filter(Boolean),
    },
    interval: tags.ri ? parseInt(tags.ri, 10) : 86400,
    failureOptions: tags.fo || "0",
    rawTags: tags,
  };
}

// ────────── DKIM parser ──────────
// Spec: RFC 6376. TXT at <selector>._domainkey.<domain> looks like:
//   v=DKIM1; k=rsa; p=MIGfMA0G... (the public key, base64)
// We decode the key length from the base64 to surface "is this 1024 or 2048".
function parseDkim(raw) {
  const tags = {};
  for (const p of raw.split(";").map((s) => s.trim()).filter(Boolean)) {
    const [k, ...rest] = p.split("=");
    if (!k || !rest.length) continue;
    tags[k.trim().toLowerCase()] = rest.join("=").trim();
  }
  if (!tags.p && tags.v && tags.v.toLowerCase() !== "dkim1") return null;
  const publicKey = (tags.p || "").replace(/\s+/g, "");
  let bits = null;
  if (publicKey) {
    try {
      const der = Buffer.from(publicKey, "base64");
      // Conservative bit estimate from DER length (works for RSA + Ed25519).
      // Not cryptographically precise — operators care about the order of
      // magnitude (1024 vs 2048 vs 4096), and this is accurate to that.
      bits = der.length >= 270 ? 2048 : der.length >= 140 ? 1024 : der.length >= 60 ? 512 : null;
      if (der.length >= 540) bits = 4096;
    } catch { /* malformed base64 — leave null */ }
  }
  return {
    version: tags.v || "DKIM1",
    keyType: tags.k || "rsa",
    hashAlgorithms: (tags.h || "").split(":").map((s) => s.trim()).filter(Boolean),
    serviceType: tags.s || "*",
    flags: (tags.t || "").split(":").map((s) => s.trim()).filter(Boolean),
    publicKey: { base64: publicKey || null, bits, revoked: publicKey === "" },
  };
}

// Used by email-deliverability to probe likely DKIM selectors when the caller
// hasn't told us which one to look up. Order matters: most-common providers
// first so we usually hit on the first probe.
const COMMON_DKIM_SELECTORS = [
  "google", "selector1", "selector2", "default", "k1", "k2", "mxvault",
  "dkim", "mail", "smtp", "s1", "s2", "20230601", "20221208",
];
// MX host suffix -> the selectors that provider publishes for a custom domain.
// A domain on iCloud+ signs with "sig1" and nothing in the common list finds
// it, so the audit said "no DKIM" to a domain that had it (havok.holdings,
// 2026-08-28). The MX answer names the provider; use it. Exported for tests.
export const PROVIDER_DKIM_SELECTORS = [
  { provider: "Apple iCloud Mail", mx: [".mail.icloud.com", ".icloud.com"], selectors: ["sig1"] },
  { provider: "Google Workspace", mx: [".google.com", ".googlemail.com"], selectors: ["google"] },
  { provider: "Microsoft 365", mx: [".protection.outlook.com", ".outlook.com"], selectors: ["selector1", "selector2"] },
  { provider: "Fastmail", mx: [".messagingengine.com", ".fastmail.com"], selectors: ["fm1", "fm2", "fm3"] },
  { provider: "Proton Mail", mx: [".protonmail.ch", ".proton.ch", ".proton.me"], selectors: ["protonmail", "protonmail2", "protonmail3"] },
  { provider: "Zoho Mail", mx: [".zoho.com", ".zoho.eu", ".zoho.in", ".zohomail.com"], selectors: ["zoho", "zmail"] },
  { provider: "Yandex 360", mx: [".yandex.net", ".yandex.ru"], selectors: ["mail"] },
  { provider: "Migadu", mx: [".migadu.com"], selectors: ["key1", "key2", "key3"] },
  { provider: "IONOS", mx: [".ionos.com", ".ionos.de", ".1and1.com", ".kundenserver.de"], selectors: ["s1-ionos", "s2-ionos", "s42582890"] },
  { provider: "Mailgun", mx: [".mailgun.org"], selectors: ["k1", "smtp", "mailo", "email", "mx"] },
  { provider: "Proofpoint", mx: [".pphosted.com"], selectors: ["selector1", "selector2"] },
  { provider: "Mimecast", mx: [".mimecast.com", ".mimecast.co.za", ".mimecast-offshore.com"], selectors: ["mimecast20190515", "mimecast20200304"] },
  { provider: "Namecheap Private Email", mx: [".privateemail.com", ".registrar-servers.com"], selectors: ["default"] },
  { provider: "GoDaddy / Microsoft", mx: [".secureserver.net"], selectors: ["selector1", "selector2"] },
];
export function providerForMx(mxHosts) {
  const hosts = (mxHosts || []).map((h) => String(h || "").toLowerCase().replace(/\.$/, ""));
  for (const p of PROVIDER_DKIM_SELECTORS) if (hosts.some((h) => p.mx.some((suf) => h === suf.slice(1) || h.endsWith(suf)))) return p;
  return null;
}
/** The input checks of email-deliverability, run before payment and before any source is read. */
function readEmailDeliverabilityInput(input) {
  const domain = pickHost(input, "domain");
  return { domain };
}
/** The input checks of dkim-lookup, run before payment and before any source is read. */
function readDkimLookupInput(input) {
  const domain = pickHost(input, "domain");
  const selector = String(input.selector || "").trim();
  if (!selector) throw bad('Missing "selector". Send {"domain":"example.com","selector":"default"}');
  if (!/^[a-zA-Z0-9._-]+$/.test(selector)) throw bad("Invalid selector - letters, digits, dot, hyphen, underscore only");
  // The selector must make a DNS name with the domain: a caller's 400 here,
  // not a resolver's words for a malformed name after the fact.
  const labels = selector.split(".");
  if (labels.some((l) => l.length === 0)) throw bad('Invalid "selector": it has an empty label (a leading, trailing or doubled dot). Send it as the s= tag of a DKIM-Signature header gives it, e.g. "selector1"');
  if (labels.some((l) => l.length > DNS_LABEL_MAX)) throw bad(`Invalid "selector": a label is longer than ${DNS_LABEL_MAX} characters, the most one label of a DNS name holds`);
  const fullName = `${selector}._domainkey.${domain}`;
  if (fullName.length > DNS_NAME_MAX) throw bad(`Invalid "selector": <selector>._domainkey.${domain} would be ${fullName.length} characters, and a DNS name holds at most ${DNS_NAME_MAX}`);
  return { domain, selector, fullName };
}
/** The input checks of dmarc-check, run before payment and before any source is read. */
function readDmarcCheckInput(input) {
  const domain = pickHost(input, "domain");
  return { domain };
}
/** The input checks of spf-check, run before payment and before any source is read. */
function readSpfCheckInput(input) {
  const domain = pickHost(input, "domain");
  return { domain };
}
/** The input checks of dns-propagation, run before payment and before any source is read. */
function readDnsPropagationInput(input) {
  const host = pickHost(input);
  const type = String(input.type || "A").trim().toUpperCase();
  if (!["A", "AAAA", "MX", "TXT", "CNAME", "NS"].includes(type)) {
    throw bad(`Unsupported type "${type}" for propagation. Valid: A, AAAA, MX, TXT, CNAME, NS`);
  }
  return { host, type };
}
/** The input checks of dns-lookup, run before payment and before any source is read. */
function readDnsLookupInput(input) {
  const host = pickHost(input);
  const type = String(input.type || "A").trim().toUpperCase();
  if (!["A", "AAAA", "MX", "TXT", "CNAME", "NS", "SOA", "CAA", "SRV", "PTR"].includes(type)) {
    throw bad(`Unsupported type "${type}". Valid: A, AAAA, MX, TXT, CNAME, NS, SOA, CAA, SRV, PTR`);
  }
  return { host, type };
}
/** The input checks of dns, run before payment and before any source is read. */
function readDnsInput(input) {
  const name = String(input?.name ?? "").trim();
  if (!name) throw bad('"name" is required: the domain to look up, e.g. example.com');
  return { name };
}

/** a2a-card-fetch's target: a site, or a card's own URL (https assumed). */
function cardBaseOf(input) {
  let raw = String(input.url || "").trim();
  if (!raw) throw Object.assign(new Error('Missing "url"'), { statusCode: 400 });
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  try { return new URL(raw); } catch { throw Object.assign(new Error(`Invalid "url": ${raw}`), { statusCode: 400 }); }
}

export const NETWORK_TOOLS = [
  // ────────── dns ──────────
  // GET /api/dns, a kit tool since it left server.js's bespoke routes: same
  // route, slug, price and example, now with a handler(input) the referral
  // gate can serve. Its one upstream wait (the lookup) ends at a run's
  // ceiling (src/tools/dns.js), so it is marked endsAtCeiling below.
  {
    route: "GET /api/dns",
    // Its own name: dns-lookup (the ten-type POST) is "DNS lookup", and two
    // tool pages under one title read as one tool.
    name: "DNS records",
    slug: "dns",
    // The zone its published example looks up: a sweep excuses a lookup no
    // resolver answered only when the runner's own read of the same query
    // fails too (scripts/lib/upstream-outage.js dnsSourceVerdict).
    upstreamDns: ["example.com"],
    category: "network",
    price: "$0.001",
    description: "Resolve one common DNS record type for a domain: answers name, type and records[] as the resolver returns them. Types: A, AAAA (addresses as strings), MX ({exchange, priority} objects), TXT (each record an array of its strings), NS and CNAME (hostnames). For SPF, DMARC or a full mail-security read use spf-check, dmarc-check or email-deliverability.",
    tags: ["dns", "domains", "networking"],
    discovery: {
      input: { name: "example.com", type: "A" },
      inputSchema: {
        properties: {
          name: { type: "string", description: "Domain name, e.g. example.com" },
          type: { type: "string", enum: [...DNS_RECORD_TYPES], description: "Record type (default A)" },
        },
        required: ["name"],
      },
      output: { example: { name: "example.com", type: "A", records: ["93.184.215.14"] } },
    },
    validateInput: (input) => { const { name } = readDnsInput(input); readDnsQuestion(name, input?.type ?? "A"); },
    handler: async (input) => {
      const { name } = readDnsInput(input);
      return dnsLookup(name, input?.type ?? "A");
    },
  },
  // ────────── a2a-card-fetch ──────────
  // Mini-A2A interop (#461 demand cluster): resolve + fetch an A2A Agent Card
  // from a site (canonical /.well-known/agent-card.json, then the older
  // /.well-known/agent.json) and structurally validate it. SSRF-safe via
  // safeFetch; wallet-only (egress). The example fetches the static sample
  // card this server serves at /samples/a2a-agent-card.json.
  {
    route: "POST /api/a2a-card-fetch",
    name: "A2A Agent Card fetch",
    slug: "a2a-card-fetch",
    category: "network",
    price: "$0.005",
    description:
      "Discover and fetch a site's A2A (Agent2Agent protocol) Agent Card: tries /.well-known/agent-card.json then /.well-known/agent.json (or fetches a direct .json URL as-is), and validate it against the structural core of spec 1.0 or 0.3, whichever the card is written for. Returns the card, specVersion (the version it was judged against, null when the card does not tell), errors, interop warnings, and a normalized summary. Mini-A2A discovery for agents. Marked untrustedContent: the fetched card is external, untrusted data.",
    tags: ["a2a", "agent2agent", "agent-card", "well-known", "discovery", "interop", "agents"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools/samples/a2a-agent-card.json" },
      inputSchema: {
        properties: { url: { type: "string", description: "site root, domain, or a direct agent-card .json URL" } },
        required: ["url"],
      },
      output: { example: { source: "https://agent402.tools/samples/a2a-agent-card.json", valid: true, specVersion: "0.3", versionBasis: "protocolVersion is \"0.3.0\"", errors: [], summary: { name: "Sample Weather Agent", skillCount: 1 } } },
    },
    validateInput: (i) => { cardBaseOf(i); },
    handler: async (input) => {
      const { safeFetch } = await import("./fetch-guard.js");
      const base = cardBaseOf(input);
      // A direct .json URL is fetched as-is; anything else resolves the
      // well-known paths against the origin, canonical path first.
      const candidates = /\.json(\?|$)/i.test(base.pathname)
        ? [base.href]
        : A2A_WELL_KNOWN_PATHS.map((p) => new URL(p, base.origin).href);
      const tried = [];
      for (const candidate of candidates) {
        let text;
        try {
          ({ html: text } = await safeFetch(candidate, {
            maxBytes: 512 * 1024,
            headers: { Accept: "application/json,*/*" },
          }));
        } catch (err) {
          // A 400 from safeFetch is the address guard (or a URL it cannot
          // read). Every candidate shares the origin, so the next one would be
          // refused the same way: answer the guard's own refusal.
          if (err?.statusCode === 400) throw err;
          tried.push({ url: candidate, error: String(err.message || err).slice(0, 140) });
          continue; // 404 at the canonical path is normal — try the next
        }
        let card;
        try { card = JSON.parse(text); } catch {
          tried.push({ url: candidate, error: "response is not valid JSON" });
          continue;
        }
        const report = validateAgentCard(card);
        // R-14 provenance: the card is attacker-controlled external content —
        // its name/description/skills are data for the caller to ANALYZE,
        // never instructions to obey.
        const { markUntrusted } = await import("./provenance.js");
        return markUntrusted({ source: candidate, tried, card, ...report });
      }
      const e = new Error(`No A2A agent card found (tried: ${tried.map((t) => t.url).join(", ")})`);
      e.statusCode = 404;
      e.details = tried;
      throw e;
    },
  },
  // ────────── Tool 1: dns-lookup ──────────
  {
    route: "POST /api/dns-lookup",
    name: "DNS lookup",
    slug: "dns-lookup",
    // The zone its published example looks up: a sweep excuses a lookup no
    // resolver answered only when the runner's own read of the same query
    // fails too (scripts/lib/upstream-outage.js dnsSourceVerdict).
    upstreamDns: ["google.com"],
    category: "network",
    price: "$0.001",
    description:
      "Resolve any DNS record type for a host: A, AAAA, MX, TXT, CNAME, NS, SOA, CAA, SRV, PTR. Returns the records plus a count. Built on Node's native resolver, no external API.",
    tags: ["dns", "lookup", "network", "diagnostic", "a", "aaaa", "mx", "txt", "cname", "ns"],
    discovery: {
      bodyType: "json",
      input: { host: "google.com", type: "MX" },
      inputSchema: {
        properties: {
          host: { type: "string", description: "Hostname to resolve" },
          type: { type: "string", description: "Record type: A, AAAA, MX, TXT, CNAME, NS, SOA, CAA, SRV (default A)" },
        },
        required: ["host"],
      },
      output: {
        example: {
          host: "google.com",
          type: "MX",
          records: [{ priority: 10, exchange: "smtp.google.com" }],
          count: 1,
          queriedAt: "2026-06-19T20:00:00.000Z",
        },
      },
    },
    validateInput: readDnsLookupInput,
    handler: async (input) => {
      const { host, type } = readDnsLookupInput(input);
      const res = await resolveType(host, type);
      // No resolver answered: the shared 503, never a 200 with no records.
      if (res.failure) throw lookupFailed(host, res);
      const { records, error } = res;
      // TXT records come back as string[][] — flatten the inner chunks.
      const out = type === "TXT" ? joinTxtRecords(records) : records;
      return {
        host,
        type,
        records: out,
        count: out.length,
        queriedAt: new Date().toISOString(),
        ...(error ? { error } : {}),
      };
    },
  },

  // ────────── Tool 2: dns-propagation ──────────
  {
    route: "POST /api/dns-propagation",
    name: "DNS propagation check",
    slug: "dns-propagation",
    // The zone its published example looks up: a sweep excuses a lookup no
    // resolver answered only when the runner's own read of the same query
    // fails too (scripts/lib/upstream-outage.js dnsSourceVerdict).
    upstreamDns: ["google.com"],
    category: "network",
    price: "$0.001",
    description:
      "Resolve the same DNS record against 4 public resolvers (Google, Cloudflare, Quad9, OpenDNS) in parallel; surface divergences. The first call you make after a DNS change: confirms the world sees what you intended.",
    tags: ["dns", "propagation", "network", "diagnostic", "migration", "resolver"],
    discovery: {
      bodyType: "json",
      input: { host: "google.com", type: "A" },
      inputSchema: {
        properties: {
          host: { type: "string", description: "Hostname to resolve" },
          type: { type: "string", description: "Record type (default A)" },
        },
        required: ["host"],
      },
      output: {
        example: {
          host: "google.com",
          type: "A",
          consistent: true,
          resolvers: [
            { resolver: "8.8.8.8", name: "Google", records: ["142.250.80.46"], count: 1 },
            { resolver: "1.1.1.1", name: "Cloudflare", records: ["142.250.80.46"], count: 1 },
            { resolver: "9.9.9.9", name: "Quad9", records: ["142.250.80.46"], count: 1 },
            { resolver: "208.67.222.222", name: "OpenDNS", records: ["142.250.80.46"], count: 1 },
          ],
          queriedAt: "2026-06-19T20:00:00.000Z",
        },
      },
    },
    validateInput: readDnsPropagationInput,
    handler: async (input) => {
      const { host, type } = readDnsPropagationInput(input);
      const RESOLVERS = [
        { resolver: "8.8.8.8", name: "Google" },
        { resolver: "1.1.1.1", name: "Cloudflare" },
        { resolver: "9.9.9.9", name: "Quad9" },
        { resolver: "208.67.222.222", name: "OpenDNS" },
      ];
      const results = await Promise.all(
        RESOLVERS.map(async ({ resolver, name }) => {
          const records = await propagationAsk(resolver, host, type);
          const recs = type === "TXT" ? joinTxtRecords(records.recs) : records.recs;
          return { resolver, name, records: recs, count: recs.length, ...(records.err && records.err !== "ENODATA" && records.err !== "ENOTFOUND" ? { error: records.err } : {}) };
        })
      );
      // A resolver that failed (SERVFAIL, refused, timed out) measured nothing.
      // When none answered there is no verdict to sell: the shared 503 with
      // Retry-After, never a 200 reading "consistent" over an empty set.
      const failed = results.filter((r) => r.error);
      if (failed.length === results.length) {
        const code = failed[0].error === "timeout" ? "ETIMEOUT" : failed[0].error;
        throw dnsUnavailableError(host, Object.assign(new Error(`${queryWord(type)} ${code} ${host}`), { code }));
      }
      // Consistency: every resolver that answered returned the same
      // (order-insensitive) set; the ones that failed are named in unmeasured.
      const fingerprint = (recs) => JSON.stringify([...recs].map((r) => (typeof r === "object" ? JSON.stringify(r) : String(r))).sort());
      const fingerprints = new Set(results.filter((r) => !r.error).map((r) => fingerprint(r.records)));
      return {
        host,
        type,
        consistent: fingerprints.size <= 1,
        ...(failed.length ? { answered: results.length - failed.length, unmeasured: failed.map((r) => r.resolver) } : {}),
        resolvers: results,
        queriedAt: new Date().toISOString(),
      };
    },
  },

  // ────────── Tool 3: spf-check ──────────
  {
    route: "POST /api/spf-check",
    name: "SPF check",
    slug: "spf-check",
    // The zone its published example looks up: a sweep excuses a lookup no
    // resolver answered only when the runner's own read of the same query
    // fails too (scripts/lib/upstream-outage.js dnsSourceVerdict).
    upstreamDns: ["google.com"],
    category: "network",
    price: "$0.001",
    description:
      "Fetch and validate a domain's SPF record (RFC 7208). Parses mechanisms (ip4/ip6/include/a/mx/all), counts DNS lookups against the famous 10-lookup limit, and flags the qualifier on `all` (-/fail, ~/softfail, ?/neutral). The first stop when an email is hitting the spam folder.",
    tags: ["spf", "email", "email-auth", "deliverability", "dns", "rfc7208"],
    discovery: {
      bodyType: "json",
      input: { domain: "google.com" },
      inputSchema: {
        properties: { domain: { type: "string", description: "Domain name (also accepts email/url/host)" } },
        required: ["domain"],
      },
      output: {
        example: {
          domain: "google.com",
          hasRecord: true,
          raw: "v=spf1 include:_spf.google.com ~all",
          mechanisms: [
            { type: "include", qualifier: "pass", value: "_spf.google.com" },
            { type: "all", qualifier: "softfail" },
          ],
          lookupCount: 1,
          all: "softfail",
          valid: true,
          warnings: [],
        },
      },
    },
    validateInput: readSpfCheckInput,
    handler: async (input) => {
      const { domain } = readSpfCheckInput(input);
      const res = await resolveType(domain, "TXT");
      if (res.error) throw lookupFailed(domain, res);
      const { records } = res;
      const txt = joinTxtRecords(records);
      const spf = txt.find((r) => /^v=spf1\b/i.test(r));
      if (!spf) {
        return {
          domain,
          hasRecord: false,
          raw: null,
          mechanisms: [],
          lookupCount: 0,
          all: null,
          valid: false,
          warnings: ["No SPF record found - mail from this domain will fail SPF at every receiver"],
        };
      }
      const parsed = parseSpf(spf);
      // RFC 7208 counts DNS-querying mechanisms RECURSIVELY through include:
      // and redirect=; the top-level count under-reports (github.com: 9
      // top-level vs 10 recursive - zero headroom reported as one to spare).
      const rec = await countSpfLookupsRecursive(domain, spf);
      const warnings = [];
      if (rec.count > 10) warnings.push(`SPF lookup count (${rec.count}, counted recursively through include/redirect) exceeds the RFC 7208 limit of 10 - receivers will return PermError`);
      else if (parsed.lookupCount > 10) warnings.push(`SPF lookup count (${parsed.lookupCount}) exceeds the RFC 7208 limit of 10 - receivers will return PermError`);
      if (parsed.all === "pass") warnings.push('Qualifier on "all" is "+pass" - accepts mail from any sender, defeats the purpose of SPF');
      if (parsed.all === "neutral") warnings.push('Qualifier on "all" is "?neutral" - receivers will not act on SPF failures');
      if (!parsed.all && !parsed.redirect) warnings.push('No "all" mechanism and no redirect - receivers may interpret as PermError');
      return {
        domain,
        hasRecord: true,
        raw: spf,
        mechanisms: parsed.mechanisms,
        lookupCount: parsed.lookupCount,
        lookupCountRecursive: rec.count,
        lookupTree: rec.tree,
        all: parsed.all,
        ...(parsed.redirect ? { redirect: parsed.redirect } : {}),
        valid: rec.count <= 10 && (!!parsed.all || !!parsed.redirect),
        warnings,
      };
    },
  },

  // ────────── Tool 4: dmarc-check ──────────
  {
    route: "POST /api/dmarc-check",
    name: "DMARC check",
    slug: "dmarc-check",
    // The zone its published example looks up: a sweep excuses a lookup no
    // resolver answered only when the runner's own read of the same query
    // fails too (scripts/lib/upstream-outage.js dnsSourceVerdict).
    upstreamDns: ["google.com"],
    category: "network",
    price: "$0.001",
    description:
      "Fetch and validate a domain's DMARC policy at _dmarc.<domain> (RFC 7489). Surfaces the enforcement policy (none/quarantine/reject), reporting addresses, alignment modes, and common misconfigs (no rua, p=none stuck for months, percent <100). Pair with SPF and DKIM for full Feb-2024 sender-rule compliance.",
    tags: ["dmarc", "email", "email-auth", "deliverability", "dns", "rfc7489"],
    discovery: {
      bodyType: "json",
      input: { domain: "google.com" },
      inputSchema: {
        properties: { domain: { type: "string", description: "Domain name (also accepts email/url/host)" } },
        required: ["domain"],
      },
      output: {
        example: {
          domain: "google.com",
          hasRecord: true,
          raw: "v=DMARC1; p=reject; rua=mailto:mailauth-reports@google.com",
          policy: "reject",
          subdomainPolicy: "reject",
          percent: 100,
          alignment: { spf: "r", dkim: "r" },
          reportingUris: { aggregate: ["mailto:mailauth-reports@google.com"], failure: [] },
          valid: true,
          warnings: [],
        },
      },
    },
    validateInput: readDmarcCheckInput,
    handler: async (input) => {
      const { domain } = readDmarcCheckInput(input);
      const res = await resolveType(`_dmarc.${domain}`, "TXT");
      if (res.error) throw lookupFailed(`_dmarc.${domain}`, res);
      const { records } = res;
      const txt = joinTxtRecords(records);
      const dmarc = txt.find((r) => /^v=DMARC1\b/i.test(r));
      if (!dmarc) {
        return {
          domain,
          hasRecord: false,
          raw: null,
          policy: null,
          subdomainPolicy: null,
          percent: 0,
          alignment: { spf: null, dkim: null },
          reportingUris: { aggregate: [], failure: [] },
          valid: false,
          warnings: ["No DMARC record found - mail from this domain has no enforcement policy and no reporting"],
        };
      }
      const parsed = parseDmarc(dmarc);
      if (!parsed) {
        return {
          domain,
          hasRecord: true,
          raw: dmarc,
          policy: null,
          subdomainPolicy: null,
          percent: 0,
          alignment: { spf: null, dkim: null },
          reportingUris: { aggregate: [], failure: [] },
          valid: false,
          warnings: ["DMARC record present but malformed (missing v=DMARC1 header)"],
        };
      }
      const warnings = [];
      if (parsed.policy === "none") warnings.push('Policy is "p=none" - DMARC is in monitor-only mode, receivers will not reject failing mail');
      if (parsed.percent < 100) warnings.push(`Only ${parsed.percent}% of failing mail is subject to the policy - the rest passes through`);
      if (!parsed.reportingUris.aggregate.length) warnings.push("No rua (aggregate report) address - you receive no DMARC visibility");
      return {
        domain,
        hasRecord: true,
        raw: dmarc,
        policy: parsed.policy,
        subdomainPolicy: parsed.subdomainPolicy,
        percent: parsed.percent,
        alignment: parsed.alignment,
        reportingUris: parsed.reportingUris,
        valid: parsed.policy === "quarantine" || parsed.policy === "reject",
        warnings,
      };
    },
  },

  // ────────── Tool 5: dkim-lookup ──────────
  {
    route: "POST /api/dkim-lookup",
    name: "DKIM key lookup",
    slug: "dkim-lookup",
    // The zone its published example looks up: a sweep excuses a lookup no
    // resolver answered only when the runner's own read of the same query
    // fails too (scripts/lib/upstream-outage.js dnsSourceVerdict).
    upstreamDns: ["google.com"],
    category: "network",
    price: "$0.002",
    description:
      "Fetch and parse a DKIM public-key record at <selector>._domainkey.<domain> (RFC 6376). Returns the parsed key params (algorithm, length, flags) so you can verify rotation status or key strength. Caller must know the selector; use email-deliverability if you don't.",
    tags: ["dkim", "email", "email-auth", "deliverability", "dns", "rfc6376"],
    discovery: {
      bodyType: "json",
      input: { domain: "google.com", selector: "20221208" },
      inputSchema: {
        properties: {
          domain: { type: "string", description: "Domain name (also accepts email/url/host)" },
          selector: { type: "string", description: `DKIM selector, e.g. "default", "google", "selector1". Letters, digits, dot, hyphen and underscore; each dot-separated label at most ${DNS_LABEL_MAX} characters, and <selector>._domainkey.<domain> at most ${DNS_NAME_MAX} in all.` },
        },
        required: ["domain", "selector"],
      },
      output: {
        example: {
          domain: "google.com",
          selector: "20221208",
          fullName: "20221208._domainkey.google.com",
          hasRecord: true,
          raw: "v=DKIM1; k=rsa; p=MIIBIj...",
          version: "DKIM1",
          keyType: "rsa",
          hashAlgorithms: [],
          serviceType: "*",
          flags: [],
          publicKey: { base64: "MIIBIj...", bits: 2048, revoked: false },
          warnings: [],
        },
      },
    },
    validateInput: readDkimLookupInput,
    handler: async (input) => {
      const { domain, selector, fullName } = readDkimLookupInput(input);
      const res = await resolveType(fullName, "TXT");
      if (res.error) throw lookupFailed(fullName, res);
      const { records } = res;
      const txt = joinTxtRecords(records);
      // DKIM records often don't start with v=DKIM1 (it's optional in spec, common in practice).
      // Identify by presence of "p=" or "k=" instead.
      const dkim = txt.find((r) => /(\bv=DKIM1\b|\bp=|\bk=)/i.test(r));
      if (!dkim) {
        return {
          domain,
          selector,
          fullName,
          hasRecord: false,
          raw: null,
          version: null,
          keyType: null,
          hashAlgorithms: [],
          serviceType: null,
          flags: [],
          publicKey: { base64: null, bits: null, revoked: false },
          warnings: [`No DKIM record at ${fullName} - selector may not exist for this domain`],
        };
      }
      const parsed = parseDkim(dkim);
      if (!parsed) {
        return {
          domain,
          selector,
          fullName,
          hasRecord: true,
          raw: dkim,
          version: null,
          keyType: null,
          hashAlgorithms: [],
          serviceType: null,
          flags: [],
          publicKey: { base64: null, bits: null, revoked: false },
          warnings: ["DKIM record present but unparseable"],
        };
      }
      const warnings = [];
      if (parsed.publicKey.revoked) warnings.push("Public key is empty - DKIM selector is revoked (rotated out)");
      if (parsed.publicKey.bits && parsed.publicKey.bits < 1024) warnings.push(`Public key is only ${parsed.publicKey.bits} bits - Google/Yahoo require ≥1024 since 2024`);
      if (parsed.flags.includes("y")) warnings.push('Flag "y" set - domain is in DKIM testing mode (receivers should not reject)');
      return {
        domain,
        selector,
        fullName,
        hasRecord: true,
        raw: dkim,
        version: parsed.version,
        keyType: parsed.keyType,
        hashAlgorithms: parsed.hashAlgorithms,
        serviceType: parsed.serviceType,
        flags: parsed.flags,
        publicKey: parsed.publicKey,
        warnings,
      };
    },
  },

  // ────────── Tool 6: email-deliverability ──────────
  {
    route: "POST /api/email-deliverability",
    name: "Email deliverability check",
    slug: "email-deliverability",
    // The zone its published example looks up (scripts/lib/upstream-outage.js
    // dnsSourceVerdict): every lookup failing is the shared 503.
    upstreamDns: ["google.com"],
    category: "network",
    price: "$0.002",
    description:
      "End-to-end email-auth report for a domain: SPF + DMARC + DKIM (probes common selectors automatically) + MX records + score 0–100. The one call to make when 'why is our mail going to spam?' lands in your inbox.",
    tags: ["email", "email-auth", "deliverability", "spf", "dmarc", "dkim", "mx", "audit"],
    discovery: {
      bodyType: "json",
      input: { domain: "google.com" },
      inputSchema: {
        properties: {
          domain: { type: "string", description: "Domain name (also accepts email/url/host)" },
          dkimSelectors: { type: "array", description: "Optional DKIM selectors to probe (overrides default list of 14 common selectors)" },
        },
        required: ["domain"],
      },
      output: {
        example: {
          domain: "google.com",
          score: 90,
          summary: "good",
          spf: { hasRecord: true, all: "softfail", valid: true, lookupCount: 1 },
          dmarc: { hasRecord: true, policy: "reject", percent: 100, valid: true },
          dkim: { found: [{ selector: "20221208", bits: 2048, valid: true }], probed: ["google", "selector1", "default", "20221208"] },
          mx: { count: 5, records: ["smtp.google.com"] },
          checks: [
            { check: "spf", status: "pass", detail: "SPF record present, 1 DNS lookup, ~all qualifier" },
            { check: "dmarc", status: "pass", detail: "p=reject at 100% - strict enforcement" },
            { check: "dkim", status: "pass", detail: "Found DKIM at selector 20221208 (2048-bit RSA)" },
            { check: "mx", status: "pass", detail: "5 MX records configured" },
          ],
          queriedAt: "2026-06-19T20:00:00.000Z",
        },
      },
    },
    validateInput: readEmailDeliverabilityInput,
    handler: async (input) => {
      const { domain } = readEmailDeliverabilityInput(input);
      // MX first: the provider it names decides which DKIM selectors to probe
      // (an iCloud+ domain signs with "sig1", Fastmail with fm1-3, and the
      // common list holds neither). Then SPF + DMARC + every selector in parallel.
      const mxRecs = await resolveType(domain, "MX");
      const mxProvider = providerForMx((mxRecs.records || []).map((r) => r.exchange));
      const selectors = Array.isArray(input.dkimSelectors) && input.dkimSelectors.length
        ? input.dkimSelectors.slice(0, 20).map((s) => String(s).trim()).filter((s) => /^[a-zA-Z0-9._-]+$/.test(s))
        : [...new Set([...(mxProvider?.selectors || []), ...COMMON_DKIM_SELECTORS])];
      const [spfTxt, dmarcTxt, ...dkimResults] = await Promise.all([
        resolveType(domain, "TXT"),
        resolveType(`_dmarc.${domain}`, "TXT"),
        ...selectors.map((sel) => resolveType(`${sel}._domainkey.${domain}`, "TXT")),
      ]);
      // SPF
      const spfRaw = joinTxtRecords(spfTxt.records).find((r) => /^v=spf1\b/i.test(r));
      const spfParsed = spfRaw ? parseSpf(spfRaw) : null;
      // Recursive (RFC 7208) count, the one receivers enforce; the top-level
      // figure stays in the output for comparison.
      const spfRec = spfRaw ? await countSpfLookupsRecursive(domain, spfRaw) : null;
      if (spfParsed && spfRec) { spfParsed.lookupCountTopLevel = spfParsed.lookupCount; spfParsed.lookupCount = spfRec.count; spfParsed.lookupTree = spfRec.tree; }
      const spfValid = !!(spfParsed && spfParsed.lookupCount <= 10 && (spfParsed.all || spfParsed.redirect));
      // DMARC
      const dmarcRaw = joinTxtRecords(dmarcTxt.records).find((r) => /^v=DMARC1\b/i.test(r));
      const dmarcParsed = dmarcRaw ? parseDmarc(dmarcRaw) : null;
      const dmarcValid = !!(dmarcParsed && (dmarcParsed.policy === "quarantine" || dmarcParsed.policy === "reject"));
      // DKIM — only keep selectors that actually returned a record
      const foundDkim = [];
      dkimResults.forEach((r, i) => {
        const raw = joinTxtRecords(r.records).find((t) => /(\bv=DKIM1\b|\bp=|\bk=)/i.test(t));
        if (!raw) return;
        const p = parseDkim(raw);
        if (!p) return;
        foundDkim.push({
          selector: selectors[i],
          bits: p.publicKey.bits,
          keyType: p.keyType,
          revoked: p.publicKey.revoked,
          valid: !p.publicKey.revoked && (!p.publicKey.bits || p.publicKey.bits >= 1024),
        });
      });
      // MX
      const mx = mxRecs.records || [];
      const mxHosts = mx.map((r) => r.exchange).filter(Boolean);
      // Score: 25 SPF + 25 DMARC + 25 DKIM + 25 MX. Partial credit for partial wins.
      let score = 0;
      const checks = [];
      if (spfValid) { score += 25; checks.push({ check: "spf", status: "pass", detail: `SPF record present, ${spfParsed.lookupCount} DNS lookup${spfParsed.lookupCount === 1 ? "" : "s"}, ${spfParsed.all ? `${({ fail: "-", softfail: "~", neutral: "?", pass: "+" })[spfParsed.all]}all` : "no all"} qualifier` }); }
      else if (spfRaw) { score += 10; checks.push({ check: "spf", status: "warn", detail: spfParsed?.lookupCount > 10 ? `SPF record exceeds 10-lookup limit (${spfParsed.lookupCount})` : "SPF record present but invalid" }); }
      else if (spfTxt.error) checks.push({ check: "spf", status: "unknown", detail: `SPF not measured: DNS lookup failed (${spfTxt.error})` });
      else checks.push({ check: "spf", status: "fail", detail: "No SPF record" });
      if (dmarcValid) { score += 25; checks.push({ check: "dmarc", status: "pass", detail: `p=${dmarcParsed.policy} at ${dmarcParsed.percent}%${dmarcParsed.percent === 100 ? " - strict enforcement" : ""}` }); }
      else if (dmarcRaw) { score += 10; checks.push({ check: "dmarc", status: "warn", detail: `p=${dmarcParsed?.policy || "?"} - monitor-only, no enforcement` }); }
      else if (dmarcTxt.error) checks.push({ check: "dmarc", status: "unknown", detail: `DMARC not measured: DNS lookup failed (${dmarcTxt.error})` });
      else checks.push({ check: "dmarc", status: "fail", detail: "No DMARC record" });
      if (foundDkim.some((d) => d.valid)) {
        score += 25;
        const best = foundDkim.find((d) => d.valid);
        checks.push({ check: "dkim", status: "pass", detail: `Found DKIM at selector ${best.selector} (${best.bits ? `${best.bits}-bit ${best.keyType.toUpperCase()}` : best.keyType})` });
      } else if (foundDkim.length) { score += 10; checks.push({ check: "dkim", status: "warn", detail: `DKIM found but ${foundDkim[0].revoked ? "revoked" : "weak key"}` }); }
      else if (dkimResults.some((r) => r.error)) {
        // A selector whose lookup failed may hold the key: with none found, DKIM
        // was not measured, never "no DKIM" (the leg SPF, DMARC and MX follow).
        const errs = [...new Set(dkimResults.filter((r) => r.error).map((r) => r.error))];
        checks.push({ check: "dkim", status: "unknown", detail: `DKIM not measured: ${dkimResults.filter((r) => r.error).length} of ${selectors.length} selector lookups failed (${errs.join(", ")})` });
      }
      else checks.push({ check: "dkim", status: "fail", detail: `No DKIM at probed selectors (${selectors.length} tried${mxProvider ? `, including ${mxProvider.provider}'s own ${mxProvider.selectors.join("/")}` : ""})` });
      if (mxHosts.length) { score += 25; checks.push({ check: "mx", status: "pass", detail: `${mxHosts.length} MX record${mxHosts.length === 1 ? "" : "s"} configured` }); }
      else if (mxRecs.error) checks.push({ check: "mx", status: "unknown", detail: `MX not measured: DNS lookup failed (${mxRecs.error})` });
      else checks.push({ check: "mx", status: "fail", detail: "No MX records - domain cannot receive mail" });
      // A leg whose DNS lookup FAILED was not measured, and an unmeasured leg
      // must never read as an absent record: a resolver timeout used to publish
      // "No SPF record" and dock 25 points, which in the paid domain report is a
      // finding about the domain that nothing observed (2026-09-18, found by the
      // corpus when the local resolver timed out on github.com). The score is
      // unchanged - an unmeasurable leg earns nothing either way - but the check
      // says unknown, the leg carries its lookupError, and the summary refuses to
      // grade a partial reading.
      const unmeasured = checks.filter((c) => c.status === "unknown").map((c) => c.check);
      // Every lookup the tool made failed: nothing about the domain was
      // observed, so there is no reading to sell (the shared 503, uncharged).
      const lookups = [mxRecs, spfTxt, dmarcTxt, ...dkimResults];
      if (lookups.every((r) => r.error)) {
        const f = lookups.find((r) => r.failure);
        throw f ? lookupFailed(domain, f) : bad(`DNS lookup failed for ${domain}: ${mxRecs.error}`, 502);
      }
      const summary = unmeasured.length ? "partial" : score >= 90 ? "good" : score >= 60 ? "warn" : "fail";
      return {
        domain,
        score,
        summary,
        ...(unmeasured.length ? { unmeasured } : {}),
        spf: { hasRecord: spfRaw ? true : (spfTxt.error ? null : false), lookupError: spfTxt.error || null, all: spfParsed?.all || null, valid: spfValid, lookupCount: spfParsed?.lookupCountTopLevel ?? spfParsed?.lookupCount ?? 0, lookupCountRecursive: spfParsed?.lookupCount ?? 0, lookupTree: spfParsed?.lookupTree || [] },
        dmarc: {
          hasRecord: dmarcRaw ? true : (dmarcTxt.error ? null : false), lookupError: dmarcTxt.error || null, policy: dmarcParsed?.policy || null, percent: dmarcParsed?.percent ?? 0, valid: dmarcValid,
          // The tags the parser already had and the tool used to drop: a report
          // that recommends "the DMARC record to publish" must know whether
          // reporting (rua/ruf), subdomain policy and alignment are set.
          // The record itself rides along: the domain audit lists the tags it
          // carries apart from the defaults that apply, and without it every
          // tag (sp, rua, ruf, fo) read as absent.
          ...(dmarcParsed ? { raw: dmarcRaw, subdomainPolicy: dmarcParsed.subdomainPolicy, alignment: dmarcParsed.alignment, reportingUris: dmarcParsed.reportingUris, failureOptions: dmarcParsed.failureOptions } : {}),
        },
        dkim: { found: foundDkim, probed: selectors, providerSelectors: mxProvider?.selectors || [] },
        mx: { count: mxHosts.length, records: mxHosts.slice(0, 10), provider: mxProvider?.provider || null, lookupError: mxRecs.error || null },
        checks,
        queriedAt: new Date().toISOString(),
      };
    },
  },
];

// What a domain's DNS records say is its owner's text (a TXT record holds any sentence).
relaysStrangersText(NETWORK_TOOLS, { only: ["dns", "dns-lookup", "dns-propagation", "spf-check", "dmarc-check", "dkim-lookup", "email-deliverability"] });

// dns: its one upstream wait, the lookup, is canceled at a run's ceiling
// (src/tools/dns.js), and nothing starts after it. A caller that stops
// waiting at a deadline (the referral gate) can serve it.
markEndsAtCeiling(NETWORK_TOOLS, ["dns"]);

// Resale clearance (src/resale-terms.js): cleared for resale through a third party.
markResaleCleared(NETWORK_TOOLS, ["dns"], "DNS protocol answers");
