#!/usr/bin/env node
// The outside copies of what we sell, read the way a buyer or a marketplace
// reads them, against live production. Once a day (outside-listings.yml).
//
// Each surface is a copy someone else keeps of our listing, taken when we
// listed and never re-read by them:
//   aws        the AWS Marketplace delivery option's uploaded OpenAPI schema
//              (its SchemaUrl, from DescribeEntity with a read-only key) vs
//              /aws/openapi.json: price, scheme, network and asset per operation,
//              and the operation set.
//   x402scan   the explorer's origin record for our host (one public read):
//              per-resource price vs /api/pricing, retired paths still listed,
//              resource count, and the networks its description names.
//   mppscan    the MPP explorer's server row for our host (one public read):
//              the networks its description names and its resource count.
//   index402   the 402 Index entries for our host (paged, public): prices of
//              live routes, networks, retired routes still listed.
//   registry   the MCP Registry's latest entry for our server name vs the
//              repository's mcp/server.json version.
//   npm        each published package's latest version on npm vs its
//              package.json in the repository.
//   paysh      the Solana pay skills listing (its openapi.json and PAY.md, read
//              from the registry's main branch, else from our listing pull
//              request's branch while it is open): per-operation price vs
//              /api/pricing, routes no longer live, and the networks PAY.md names.
//   clawhub    the model provider plugin's ClawHub record, read by its scoped
//              name (CLAWHUB_PACKAGE; one public read):
//              its scan verdict and the version it serves vs the repository's
//              (a release under review is hidden, so its version lags).
//   bazaar     the hosted connector's MCP tool listings, read from the state the
//              presence check (bazaar-presence.yml) saved: no request here. The
//              route cards' content is that check's own (scripts/lib/card-drift.js);
//              only its stale-card counts are named in this log.
// /openapi.json is not read: everything compared here is in /api/pricing,
// /.well-known/x402 and /aws/openapi.json, the three live reads.
//
// A finding is money (a price, an amount, a network or a scheme that a buyer
// or a spend policy would read differently from the live 402), claim (a data
// source we no longer read, named in a listing's text: RETIRED_SOURCE_NAMES),
// listing (a marketplace's verdict that holds our listing back: a ClawHub scan
// of suspicious or malicious, or no visible ClawHub record at all) or copy (a description, a count, a version, a
// retired route still listed). Copy is only logged. A money, claim or listing
// finding pages when the same finding was read on the run before too (state
// in the Actions cache), except a price listed ABOVE the live one (lag: the
// buyer pays less than the copy says), which pages only once it has been read
// for 7 days (scripts/lib/lag-wait.js) and is named in the run summary until
// then; the AWS schema is not one of these. A surface that cannot be read
// is "not measured", which never pages until three runs in a row. A surface
// with nothing configured to read it (the AWS read-only key) is "skipped" and
// never pages. Every request is budgeted per surface (a count, a timeout, a
// byte cap); a surface over its budget is not measured.
//
//   node scripts/outside-listings-check.js --out out
//   (OUTSIDE_LISTINGS_STATE: the previous run's state file, read then rewritten;
//    OUTSIDE_LISTINGS_ACK: comma list of finding keys that never page;
//    OUTSIDE_LISTINGS_PRESENCE_STATE: the presence check's saved state;
//    AWS_MARKETPLACE_READ_KEY_ID, AWS_MARKETPLACE_READ_KEY_SECRET and
//    AWS_MARKETPLACE_PRODUCT_ID: the aws surface, else it is skipped)
// Writes out/summary.json (the JSON summary, also printed) and out/action.txt
// (page, hold, close), and out/waiting.md when something waits. No secret is printed; a key is never in a URL.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RAILS, RETIRED_RAILS, railKey } from "../src/rails.js";
import { retiredEntryFor } from "../src/retired-tools.js";
import { mcpListingRoutes, mcpListingKey, mcpListingSlugOf, MCP_ENDPOINT_PATH } from "./lib/mcp-listings.js";
import { pushAll } from "./lib/spread-safe.js";
import { lagWait, waitingSummary } from "./lib/lag-wait.js";
import { CLAWHUB_PACKAGE } from "./lib/clawhub-package.js";
import { BARRED_UPSTREAMS, barredMentionPattern } from "../src/barred-upstreams.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const TARGET_DEFAULT = "https://agent402.tools";
export const UA = "agent402-outside-listings-check";
export const SURFACES = Object.freeze(["aws", "x402scan", "mppscan", "index402", "registry", "npm", "paysh", "clawhub", "bazaar"]);
/** Requests a surface may make in one run. Over it, the surface is not measured. */
export const BUDGETS = Object.freeze({ live: 3, aws: 2, x402scan: 1, mppscan: 1, index402: 8, registry: 1, npm: 24, paysh: 4, clawhub: 1, bazaar: 0 });
/** The finding kinds that page (on a second run in a row); copy is logged only. */
export const PAGING_KINDS = Object.freeze(new Set(["money", "claim", "listing"]));
/** Where the pay skills listing is read, in order: the registry's main branch
 *  (once our pull request is merged), then that pull request's branch. A
 *  location that answers 404 hands on to the next. */
export const PAYSH_BASES = Object.freeze([
  "https://raw.githubusercontent.com/solana-foundation/pay-skills/main/providers/agent402-tools/tools",
  "https://raw.githubusercontent.com/MikeyPetrillo/pay-skills/add-agent402/providers/agent402-tools/tools",
]);
/** The model provider plugin's package on ClawHub, by its publisher scope
 *  (scripts/lib/clawhub-package.js). */
export { CLAWHUB_PACKAGE };
/** A barred source's finding id: its name, lower case, words joined by dashes. */
export function barredSourceId(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
/** Data sources we no longer read: a listing that still names one makes a
 *  claim our tools no longer back (claim kind). Each pattern is narrow (a
 *  name as a whole word, or the source's host), so a route slug or prose that
 *  merely shares letters is not read as the source. */
export const RETIRED_SOURCE_NAMES = Object.freeze([
  { id: "fred", re: /(?<![A-Za-z0-9_])FRED(?![A-Za-z0-9_])|stlouisfed|St\. Louis Fed/ },
  { id: "exa", re: /(?<![A-Za-z0-9_-])Exa(?![A-Za-z0-9_-])|exa\.ai/ },
  { id: "blockscout", re: /blockscout/i },
  // Each barred source (src/barred-upstreams.js) by its own hosts and name
  // pattern, so no source is named here.
  ...BARRED_UPSTREAMS.map((u) => ({ id: barredSourceId(u.name), re: barredMentionPattern(u.hosts, [u.mention]) })),
  { id: "defillama", re: /defi\s?llama|llama\.fi/i },
]);
export const TIMEOUT_MS = 30_000;
export const MAX_BYTES = 8 * 1024 * 1024;
export const UNMEASURED_PAGE_AFTER = 3;
/** The presence check's state older than this is not read as current. */
export const PRESENCE_STATE_MAX_AGE_MS = 12 * 3600_000;
/** A listed resource count further than both of these from live is a copy finding. */
export const COUNT_TOLERANCE = Object.freeze({ share: 0.05, abs: 10 });
export const INDEX402_PAGE = 200;
export const AWS_READ_SECRETS = Object.freeze(["AWS_MARKETPLACE_READ_KEY_ID", "AWS_MARKETPLACE_READ_KEY_SECRET"]);

// ---- budgeted requests ------------------------------------------------------------

export class BudgetError extends Error { constructor(m) { super(m); this.reason = "budget"; } }

/** A fetch for one surface: at most `max` requests, each bounded by `timeoutMs`
 *  and a body of at most `maxBytes`. `used()` counts the requests started. */
export function budgetedFetch({ max, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, fetchImpl = globalThis.fetch }) {
  let used = 0;
  const get = async (url, { headers = {}, as = "json" } = {}) => {
    if (used >= max) throw new BudgetError(`request budget of ${max} spent`);
    used++;
    // A timer of our own (AbortSignal.timeout's does not hold the process
    // open), covering the headers and the whole body.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(Object.assign(new Error("timeout"), { name: "TimeoutError" })), timeoutMs);
    let res, text;
    try {
      try {
        res = await fetchImpl(url, { headers: { "user-agent": UA, accept: as === "json" ? "application/json" : "*/*", ...headers }, redirect: "follow", signal: ctl.signal });
      } catch (e) {
        const err = new Error(ctl.signal.aborted || e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "network error");
        err.reason = err.message === "timeout" ? "timeout" : "network";
        throw err;
      }
      if (!res.ok) { const err = new Error(`HTTP ${res.status}`); err.reason = `http-${res.status}`; err.status = res.status; try { await res.body?.cancel(); } catch { /* ignore */ } throw err; }
      try { text = await readCapped(res, maxBytes); } catch (e) { if (e?.reason) throw e; throw Object.assign(new Error(ctl.signal.aborted ? "timeout" : "network error"), { reason: ctl.signal.aborted ? "timeout" : "network" }); }
    } finally { clearTimeout(timer); }
    if (as === "text") return text;
    try { return JSON.parse(text); } catch { const err = new Error("not JSON"); err.reason = "unparsable"; throw err; }
  };
  return { get, used: () => used, max };
}

async function readCapped(res, maxBytes) {
  const len = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(len) && len > maxBytes) { const err = new Error("body over the byte cap"); err.reason = "too-large"; try { await res.body?.cancel(); } catch { /* ignore */ } throw err; }
  if (!res.body?.getReader) { const t = await res.text(); if (Buffer.byteLength(t) > maxBytes) { const err = new Error("body over the byte cap"); err.reason = "too-large"; throw err; } return t; }
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } const err = new Error("body over the byte cap"); err.reason = "too-large"; throw err; }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

// ---- AWS Signature Version 4 (one GET, no package) ---------------------------------

const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (k, s) => createHmac("sha256", k).update(s).digest();
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The headers that sign a GET with AWS SigV4. `extraHeaders` are signed too. */
export function sigv4Headers({ host, path, query = {}, region, service, accessKeyId, secretAccessKey, sessionToken = "", now = Date.now(), extraHeaders = {} }) {
  const amzDate = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const canonicalQuery = Object.keys(query).sort().map((k) => `${rfc3986(k)}=${rfc3986(String(query[k]))}`).join("&");
  const headers = { ...Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host, "x-amz-date": amzDate };
  if (sessionToken) headers["x-amz-security-token"] = sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = ["GET", path, canonicalQuery, canonicalHeaders, signedHeaders, sha256hex("")].join("\n");
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  const out = { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
  delete out.host;
  return { headers: out, signature, canonicalQuery };
}

// ---- live reading --------------------------------------------------------------------

const usdMicros = (v) => {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v * 1e6);
  const m = /^\s*\$?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:USD)?\s*$/i.exec(String(v ?? ""));
  return m ? Math.round(Number(m[1]) * 1e6) : null;
};
const usd = (micros) => `$${(micros / 1e6).toFixed(6).replace(/0+$/, "").replace(/\.$/, ".0")}`;

/** The live catalog as compared here: rows by "METHOD path", the fixed-price
 *  ones with their micros, the count, the live x402 network keys. */
export function liveView({ pricing, manifest, awsOpenapi = null }) {
  const rows = Array.isArray(pricing?.endpoints) ? pricing.endpoints : [];
  const byKey = new Map();
  const byPath = new Map();
  for (const r of rows) {
    if (!r || typeof r.path !== "string") continue;
    const method = String(r.method || "GET").toUpperCase();
    const fixed = !r.quoteRange && !r.pricedByModel && !r.quoted ? usdMicros(r.price) : null;
    const row = { slug: r.slug, path: r.path, method, fixed, price: r.price };
    byKey.set(`${method} ${r.path}`, row);
    if (!byPath.has(r.path)) byPath.set(r.path, []);
    byPath.get(r.path).push(row);
  }
  const nets = manifest?.payment?.x402?.networks;
  return { byKey, byPath, count: rows.length, networks: new Set(Array.isArray(nets) ? nets.map((n) => String(n).toLowerCase()) : []), pricing, awsOpenapi };
}

// ---- network names in prose ----------------------------------------------------------

const ALIASES = { optimism: ["Optimism", "OP Mainnet"], avalanche: ["Avalanche"], arbitrum: ["Arbitrum"], robinhood: ["Robinhood"] };
/** Every rail this repository knows (live and retired) as { key, names }. */
export function railNames() {
  return [...RAILS, ...RETIRED_RAILS].map((r) => {
    const key = railKey(r);
    const names = new Set([r.name, r.name.replace(/ (C-)?Chain$/, ""), ...(ALIASES[key] || [])]);
    return { key, names: [...names] };
  });
}
const wordRe = (name) => new RegExp(`(?<![A-Za-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`);
/** The rail keys a text names (case-sensitive whole words, so "ink" or "arc" in prose is not a chain). */
export function railsNamed(text) {
  const t = String(text || "");
  return railNames().filter((r) => r.names.some((n) => wordRe(n).test(t))).map((r) => r.key);
}
/** Findings for a description: a network it names that live does not offer (money),
 *  and, when it lists three or more chains, a live one it leaves out (copy). */
export function descriptionFindings(surface, text, live) {
  const out = [];
  const named = railsNamed(text);
  for (const k of named) if (!live.networks.has(k)) out.push({ surface, kind: "money", key: `${surface}:network-not-offered:${k}`, detail: `the listing's description names ${k}, which the live 402 no longer offers` });
  if (named.length >= 3) {
    const known = new Set(railNames().map((r) => r.key));
    for (const k of [...live.networks].filter((n) => known.has(n)).sort()) if (!named.includes(k)) out.push({ surface, kind: "copy", key: `${surface}:network-missing:${k}`, detail: `the description lists chains but leaves out ${k}, which live offers` });
  }
  return out;
}
export function countFinding(surface, listed, live) {
  if (!Number.isFinite(listed)) return [];
  const d = Math.abs(listed - live.count);
  return d > COUNT_TOLERANCE.abs && d > live.count * COUNT_TOLERANCE.share ? [{ surface, kind: "copy", key: `${surface}:count`, detail: `lists ${listed} resources; live has ${live.count}` }] : [];
}

const ownHost = (u, host) => { try { const h = new URL(u).host.toLowerCase(); return h === host || h === `www.${host}`; } catch { return false; } };
const pathOf = (u) => { try { return new URL(u).pathname; } catch { return null; } };

/** A listed route that is not live: retired (copy) or unknown here (copy). */
function notLiveFinding(surface, method, path) {
  const r = retiredEntryFor(path);
  return r ? { surface, kind: "copy", key: `${surface}:retired-listed:${path}`, detail: `${method} ${path} is listed; the route is retired (${r.retiredAt})` }
    : { surface, kind: "copy", key: `${surface}:not-live:${path}`, detail: `${method} ${path} is listed; live has no such route` };
}
/** Claim findings for the retired data sources a listing's text names. */
export function retiredSourceFindings(surface, ...texts) {
  const t = texts.map((x) => String(x ?? "")).join("\n");
  return RETIRED_SOURCE_NAMES.filter((r) => r.re.test(t)).map((r) => ({ surface, kind: "claim", key: `${surface}:retired-source:${r.id}`, detail: `the listing names ${r.id}, a data source our tools no longer read` }));
}
function priceFinding(surface, method, path, listedMicros, row) {
  return { surface, kind: "money", key: `${surface}:price:${method} ${path}`, detail: `${method} ${path} listed at ${usd(listedMicros)}; live ${usd(row.fixed)}`, ...lagOf(surface, listedMicros, row.fixed) };
}
/** A copy that lists more than the live price overcharges nobody: it waits. The AWS schema is ours to upload, so it does not settle by itself. */
function lagOf(surface, listedMicros, liveMicros) {
  return surface !== "aws" && listedMicros > liveMicros ? { lag: true } : {};
}

// ---- surfaces: compare (pure) -------------------------------------------------------

/** The OPEN_API schema URLs a DescribeEntity answer names (last version last). */
export function awsSchemaUrls(entity) {
  let doc = entity?.DetailsDocument;
  if (!doc && typeof entity?.Details === "string") { try { doc = JSON.parse(entity.Details); } catch { doc = null; } }
  const urls = [];
  const walk = (x) => {
    if (Array.isArray(x)) { for (const y of x) walk(y); return; }
    if (!x || typeof x !== "object") return;
    if (x.Type === "OPEN_API" && typeof x.SchemaUrl === "string" && /^https:\/\//.test(x.SchemaUrl)) urls.push(x.SchemaUrl);
    for (const v of Object.values(x)) walk(v);
  };
  walk(doc);
  return [...new Set(urls)];
}
const OPS = ["get", "post", "put", "patch", "delete"];
function awsOps(openapi) {
  const out = new Map();
  for (const [p, item] of Object.entries(openapi?.paths || {})) {
    for (const m of OPS) {
      const op = item?.[m];
      if (!op) continue;
      const x = op["x-payment-info"] || {};
      const price = x.price || {};
      out.set(`${m.toUpperCase()} ${p}`, { scheme: x.scheme ?? null, network: x.network ?? null, asset: x.asset ?? null, mode: price.mode ?? null, amount: usdMicros(price.amount), min: usdMicros(price.min), max: usdMicros(price.max) });
    }
  }
  return out;
}
export function compareAws(listed, live) {
  const out = [];
  const a = awsOps(listed), b = awsOps(live);
  if (!a.size) return [{ surface: "aws", kind: "copy", key: "aws:schema-empty", detail: "the uploaded schema lists no operation" }];
  for (const [k, l] of a) {
    const v = b.get(k);
    if (!v) { out.push({ surface: "aws", kind: "copy", key: `aws:not-live:${k}`, detail: `${k} is in the uploaded schema; live /aws/openapi.json has no such operation` }); continue; }
    for (const f of ["amount", "min", "max", "mode"]) if (l[f] !== v[f]) out.push({ surface: "aws", kind: "money", key: `aws:price:${k}`, detail: `${k} price ${f} ${typeof l[f] === "number" ? usd(l[f]) : l[f]} in the uploaded schema; live ${typeof v[f] === "number" ? usd(v[f]) : v[f]}` });
    for (const f of ["scheme", "network", "asset"]) if (l[f] !== v[f]) out.push({ surface: "aws", kind: "money", key: `aws:${f}:${k}`, detail: `${k} ${f} ${l[f]} in the uploaded schema; live ${v[f]}` });
  }
  for (const k of b.keys()) if (!a.has(k)) out.push({ surface: "aws", kind: "copy", key: `aws:missing:${k}`, detail: `${k} is live; the uploaded schema does not list it` });
  pushAll(out, retiredSourceFindings("aws", listed?.info?.description, ...Object.values(listed?.paths || {}).flatMap((item) => OPS.map((m) => item?.[m]).filter(Boolean).flatMap((op) => [op.summary, op.description]))));
  return dedupe(out);
}

/** x402scan's origin search answer (tRPC, superjson) -> findings. */
export function compareX402scan(answer, live, host) {
  const list = answer?.result?.data?.json;
  if (!Array.isArray(list)) throw Object.assign(new Error("unexpected answer shape"), { reason: "unparsable" });
  const origin = list.find((o) => typeof o?.origin === "string" && ownHost(o.origin, host));
  if (!origin) return [{ surface: "x402scan", kind: "copy", key: "x402scan:origin-absent", detail: "no origin record for our host" }];
  const out = [...descriptionFindings("x402scan", origin.description, live), ...retiredSourceFindings("x402scan", origin.title, origin.description)];
  const resources = Array.isArray(origin.resources) ? origin.resources.filter((r) => !r?.deprecatedAt) : [];
  pushAll(out, countFinding("x402scan", resources.length, live));
  for (const r of resources) {
    if (!ownHost(r?.resource, host)) continue;
    const path = pathOf(r.resource);
    if (!path || path === MCP_ENDPOINT_PATH) continue;
    const method = String(r.method || "GET").toUpperCase();
    const row = live.byKey.get(`${method} ${path}`);
    if (!row) { if (!live.byPath.has(path)) out.push(notLiveFinding("x402scan", method, path)); continue; }
    if (r.metadata?.pricingMode !== "fixed" || row.fixed == null) continue;
    const listed = usdMicros(r.metadata?.price);
    if (listed != null && listed !== row.fixed) out.push(priceFinding("x402scan", method, path, listed, row));
  }
  return dedupe(out);
}

/** MPPScan's server list answer (tRPC) -> findings. Only the name, the
 *  description and the resource count are read; nothing else of the row. */
export function compareMppscan(answer, live, host) {
  const list = answer?.result?.data?.json?.origins;
  if (!Array.isArray(list)) throw Object.assign(new Error("unexpected answer shape"), { reason: "unparsable" });
  const row = list.find((o) => typeof o?.url === "string" && ownHost(o.url, host));
  if (!row) {
    const total = answer?.result?.data?.json?.total;
    if (Number.isFinite(total) && total > list.length) throw Object.assign(new Error("our row is past the page read"), { reason: "partial" });
    return [{ surface: "mppscan", kind: "copy", key: "mppscan:server-absent", detail: "no server row for our host" }];
  }
  return dedupe([...descriptionFindings("mppscan", `${row.name || ""}\n${row.description || ""}`, live), ...retiredSourceFindings("mppscan", row.name, row.description), ...countFinding("mppscan", Number(row.resourceCount), live)]);
}

/** 402 Index rows (already paged) -> findings. */
export function compareIndex402(services, live, host) {
  const out = [];
  const byName = new Map(railNames().flatMap((r) => r.names.map((n) => [n.toLowerCase(), r.key])));
  const mcpPrices = new Map(mcpListingRoutes(live.pricing).map((m) => [m.key, m]));
  for (const s of services) {
    if (!ownHost(s?.url, host)) continue;
    pushAll(out, retiredSourceFindings("index402", s.name, s.description));
    const u = new URL(s.url);
    const method = String(s.http_method || "GET").toUpperCase();
    const net = String(s.payment_network || "").trim();
    const netKey = byName.get(net.toLowerCase()) ?? null;
    if (netKey && !live.networks.has(netKey)) out.push({ surface: "index402", kind: "money", key: `index402:network-not-offered:${netKey}`, detail: `entries name network ${netKey}, which the live 402 no longer offers` });
    const listed = typeof s.price_usd === "number" ? usdMicros(s.price_usd) : null;
    if (u.pathname === MCP_ENDPOINT_PATH && u.hash) {
      const tool = decodeURIComponent(u.hash.slice(1));
      const m = mcpPrices.get(mcpListingKey(tool));
      if (!m) { if (mcpListingSlugOf(tool) === null) out.push({ surface: "index402", kind: "copy", key: `index402:not-live:${MCP_ENDPOINT_PATH}#${tool}`, detail: `MCP listing ${tool} is listed; the connector does not sell it` }); continue; }
      if (listed != null && m.micros > 0 && listed !== m.micros) out.push({ surface: "index402", kind: "money", key: `index402:price:MCP ${tool}`, detail: `MCP listing ${tool} at ${usd(listed)}; live ${usd(m.micros)}`, ...lagOf("index402", listed, m.micros) });
      continue;
    }
    const row = live.byKey.get(`${method} ${u.pathname}`) || (live.byPath.get(u.pathname) || [])[0];
    if (!row) { out.push(notLiveFinding("index402", method, u.pathname)); continue; }
    if (row.fixed != null && listed != null && listed !== row.fixed) out.push(priceFinding("index402", method, u.pathname, listed, row));
  }
  return dedupe(out);
}

const semverCmp = (a, b) => {
  const pa = String(a).split(/[.+-]/).slice(0, 3).map(Number), pb = String(b).split(/[.+-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1; }
  return 0;
};
export function versionFinding(surface, name, listed, repo) {
  if (!listed || !repo || listed === repo) return [];
  return [{ surface, kind: "copy", key: `${surface}:version:${name}`, detail: `${name} ${semverCmp(listed, repo) < 0 ? "lags" : "is ahead of"} the repository: ${listed} listed, ${repo} in the repository` }];
}

/** The registry's answer -> the latest version listed for `name`, or null. */
export function registryLatest(answer, name) {
  const rows = Array.isArray(answer?.servers) ? answer.servers : [];
  const ours = rows.filter((r) => (r?.server || r)?.name === name);
  const latest = ours.find((r) => r?._meta?.["io.modelcontextprotocol.registry/official"]?.isLatest === true) || ours.at(-1);
  return latest ? (latest.server || latest).version ?? null : null;
}

/** The presence check's saved state -> MCP listing findings (no request). */
export function compareBazaar(state, live, now = Date.now()) {
  const at = Date.parse(state?.at);
  if (!Number.isFinite(at) || now - at > PRESENCE_STATE_MAX_AGE_MS || at > now) throw Object.assign(new Error("the presence check's state is missing or older than its window"), { reason: "stale-state" });
  const seen = new Set(Array.isArray(state.mcpSeen) ? state.mcpSeen : []);
  const missing = new Set(Array.isArray(state.mcpMissing) ? state.mcpMissing : []);
  const out = [];
  for (const m of mcpListingRoutes(live.pricing)) {
    if (!seen.has(m.toolName) || missing.has(m.key)) out.push({ surface: "bazaar", kind: "copy", key: `bazaar:mcp-absent:${m.toolName}`, detail: `MCP tool listing ${m.toolName} is not in the discovery feed` });
  }
  const cards = {};
  for (const v of Object.values(state.stale && typeof state.stale === "object" ? state.stale : {})) { const c = String(v?.cls || "other"); cards[c] = (cards[c] || 0) + 1; }
  return { findings: out, staleCards: cards };
}

/** The pay skills listing (its openapi.json and PAY.md text) -> findings. */
export function comparePaysh(openapi, payMd, live) {
  const paths = openapi?.paths;
  if (!paths || typeof paths !== "object") throw Object.assign(new Error("unexpected answer shape"), { reason: "unparsable" });
  const out = [];
  const texts = [];
  for (const [path, item] of Object.entries(paths)) {
    for (const m of OPS) {
      const op = item?.[m];
      if (!op) continue;
      const method = m.toUpperCase();
      texts.push(op.summary, op.description);
      const row = live.byKey.get(`${method} ${path}`);
      if (!row) { out.push(notLiveFinding("paysh", method, path)); continue; }
      if (row.fixed == null) continue;
      const stated = [usdMicros(op["x-price"]), usdMicros((/Price: (\$[0-9]+(?:\.[0-9]+)?) per call/.exec(String(op.description || "")) || [])[1])].filter((v) => v != null);
      for (const listed of stated) if (listed !== row.fixed) out.push(priceFinding("paysh", method, path, listed, row));
    }
  }
  if (!out.length && !Object.keys(paths).length) out.push({ surface: "paysh", kind: "copy", key: "paysh:empty", detail: "the listing's openapi.json lists no operation" });
  if (typeof payMd === "string") pushAll(out, descriptionFindings("paysh", payMd, live));
  pushAll(out, retiredSourceFindings("paysh", payMd, ...texts));
  return dedupe(out);
}

/** ClawHub's package record -> findings: a scan verdict of suspicious or
 *  malicious holds the listing back (listing kind); pending or not run, and a
 *  served version behind the repository's (a release under review is hidden),
 *  are copy. */
export function compareClawhub(answer, repoVersion) {
  if (!answer || typeof answer !== "object" || !("package" in answer)) throw Object.assign(new Error("unexpected answer shape"), { reason: "unparsable" });
  const p = answer.package;
  // No record (or ClawHub's 404) is a listing finding: the package is then not
  // installable from ClawHub at all ("Package not found on ClawHub").
  if (!p) return [{ surface: "clawhub", kind: "listing", key: "clawhub:absent", detail: `${CLAWHUB_PACKAGE} has no visible ClawHub record: a ClawHub install fails until the publisher account restores it` }];
  const out = [];
  const scan = typeof p.scanStatus === "string" ? p.scanStatus : "unknown";
  if (scan === "suspicious" || scan === "malicious") out.push({ surface: "clawhub", kind: "listing", key: `clawhub:scan:${scan}`, detail: `ClawHub's scan reads ${scan}: the listing is held back from installs until it is reviewed` });
  else if (scan !== "clean") out.push({ surface: "clawhub", kind: "copy", key: `clawhub:scan:${scan}`, detail: `ClawHub's scan reads ${scan}` });
  if (p.latestVersion && repoVersion && p.latestVersion !== repoVersion) out.push({ surface: "clawhub", kind: "copy", key: `clawhub:version:${CLAWHUB_PACKAGE}`, detail: `ClawHub serves ${p.latestVersion}; the repository is at ${repoVersion} (a release under review is hidden until it clears)` });
  pushAll(out, retiredSourceFindings("clawhub", p.summary));
  return dedupe(out);
}

function dedupe(findings) {
  const seen = new Map();
  for (const f of findings) if (!seen.has(f.key)) seen.set(f.key, f);
  return [...seen.values()];
}

// ---- surfaces: read --------------------------------------------------------------------

const repoJson = (rel, root = ROOT) => JSON.parse(readFileSync(join(root, rel), "utf8"));

export async function readSurface(name, ctx) {
  const { env, live, host, fetchImpl, now, root } = ctx;
  const f = budgetedFetch({ max: BUDGETS[name], timeoutMs: Number(env.OUTSIDE_LISTINGS_TIMEOUT_MS) || TIMEOUT_MS, fetchImpl });
  const done = (status, extra = {}) => ({ surface: name, status, requests: f.used(), budget: f.max, findings: [], ...extra });
  try {
    if (name === "aws") {
      const missing = AWS_READ_SECRETS.filter((k) => !env[k]);
      if (missing.length || !env.AWS_MARKETPLACE_PRODUCT_ID) return done("skipped", { reason: `no read-only catalog key: add the Actions secrets ${AWS_READ_SECRETS.join(" and ")} (an IAM key allowed aws-marketplace:DescribeEntity only) and the repository variable AWS_MARKETPLACE_PRODUCT_ID` });
      if (!live.awsOpenapi) return done("not-measured", { reason: "live /aws/openapi.json unreadable" });
      const host0 = "catalog.marketplace.us-east-1.amazonaws.com";
      const query = { catalog: "AWSMarketplace", entityId: env.AWS_MARKETPLACE_PRODUCT_ID };
      const { headers, canonicalQuery } = sigv4Headers({ host: host0, path: "/DescribeEntity", query, region: "us-east-1", service: "aws-marketplace", accessKeyId: env.AWS_MARKETPLACE_READ_KEY_ID, secretAccessKey: env.AWS_MARKETPLACE_READ_KEY_SECRET, sessionToken: env.AWS_MARKETPLACE_READ_SESSION_TOKEN || "", now });
      const entity = await f.get(`https://${host0}/DescribeEntity?${canonicalQuery}`, { headers });
      const urls = awsSchemaUrls(entity);
      if (urls.length !== 1) return done("not-measured", { reason: urls.length ? "more than one uploaded schema" : "no uploaded schema in the entity" });
      const u = new URL(urls[0]);
      if (u.protocol !== "https:" || !/\.amazonaws\.com$/.test(u.hostname)) return done("not-measured", { reason: "the schema URL is not an AWS https host" });
      const schema = await f.get(urls[0]);
      return done("measured", { findings: compareAws(schema, live.awsOpenapi) });
    }
    if (name === "x402scan") {
      const input = encodeURIComponent(JSON.stringify({ json: { search: host, limit: 5 } }));
      const ans = await f.get(`https://www.x402scan.com/api/trpc/public.origins.search?input=${input}`);
      return done("measured", { findings: compareX402scan(ans, live, host) });
    }
    if (name === "mppscan") {
      const input = encodeURIComponent(JSON.stringify({ json: { pageSize: 500 } }));
      const ans = await f.get(`https://www.mppscan.com/api/trpc/servers.list?input=${input}`);
      return done("measured", { findings: compareMppscan(ans, live, host) });
    }
    if (name === "index402") {
      const services = [];
      for (let offset = 0; ; ) {
        const ans = await f.get(`https://402index.io/api/v1/services?q=${encodeURIComponent(host)}&limit=${INDEX402_PAGE}&offset=${offset}`);
        const page = Array.isArray(ans?.services) ? ans.services : null;
        if (!page) throw Object.assign(new Error("unexpected answer shape"), { reason: "unparsable" });
        pushAll(services, page);
        offset += page.length;
        const total = Number(ans.total);
        if (page.length < INDEX402_PAGE || (Number.isFinite(total) && offset >= total)) break;
      }
      return done("measured", { findings: compareIndex402(services, live, host), listed: services.filter((s) => ownHost(s?.url, host)).length });
    }
    if (name === "registry") {
      const official = repoJson("src/generated/official-packages.json", root);
      const regName = official.mcpRegistryName;
      const repoVersion = repoJson("mcp/server.json", root).version;
      const ans = await f.get(`https://registry.modelcontextprotocol.io/v0/servers?search=${encodeURIComponent(regName)}&version=latest`);
      const listed = registryLatest(ans, regName);
      if (!listed) return done("measured", { findings: [{ surface: "registry", kind: "copy", key: "registry:absent", detail: `${regName} has no latest entry` }] });
      return done("measured", { findings: versionFinding("registry", regName, listed, repoVersion) });
    }
    if (name === "npm") {
      const pkgs = repoJson("src/generated/official-packages.json", root).packages.filter((p) => p.registry === "npm" && !p.renamedTo);
      if (pkgs.length > f.max) return done("not-measured", { reason: `${pkgs.length} packages exceed the request budget of ${f.max}` });
      const findings = [];
      for (const p of pkgs) {
        const repoVersion = repoJson(join(p.path, "package.json"), root).version;
        const ans = await f.get(`https://registry.npmjs.org/${p.name.replace("/", "%2F")}/latest`);
        pushAll(findings, versionFinding("npm", p.name, ans?.version, repoVersion));
      }
      return done("measured", { findings });
    }
    if (name === "paysh") {
      let openapi = null, base = null;
      for (const b of PAYSH_BASES) {
        try { openapi = await f.get(`${b}/openapi.json`); base = b; break; } catch (e) { if (e?.reason !== "http-404") throw e; }
      }
      if (!base) return done("measured", { findings: [{ surface: "paysh", kind: "copy", key: "paysh:absent", detail: "the listing is on neither the registry's main branch nor our pull request's branch" }] });
      const payMd = await f.get(`${base}/PAY.md`, { as: "text" });
      return done("measured", { findings: comparePaysh(openapi, payMd, live), readFrom: base === PAYSH_BASES[0] ? "registry" : "pull-request" });
    }
    if (name === "clawhub") {
      const repoVersion = repoJson("openclaw/package.json", root).version;
      let ans;
      // ClawHub answers 404 for a package that is hidden or deleted: measured, absent.
      try { ans = await f.get(`https://clawhub.ai/api/v1/packages/${encodeURIComponent(CLAWHUB_PACKAGE)}`); } catch (e) { if (e?.reason !== "http-404") throw e; ans = { package: null }; }
      return done("measured", { findings: compareClawhub(ans, repoVersion) });
    }
    if (name === "bazaar") {
      const file = env.OUTSIDE_LISTINGS_PRESENCE_STATE;
      if (!file || !existsSync(file)) return done("not-measured", { reason: "no saved state from the presence check" });
      let state;
      try { state = JSON.parse(readFileSync(file, "utf8")); } catch { return done("not-measured", { reason: "the presence check's state is unreadable" }); }
      const { findings, staleCards } = compareBazaar(state, live, now);
      return done("measured", { findings, staleCardsFromPresenceCheck: staleCards });
    }
    return done("not-measured", { reason: "unknown surface" });
  } catch (e) {
    return done("not-measured", { reason: e?.reason || "error", detail: String(e?.message || e).split("\n")[0].slice(0, 160) });
  }
}

// ---- the paging rule ---------------------------------------------------------------------

export const parseAck = (s) => new Set(String(s || "").split(",").map((x) => x.trim()).filter(Boolean));

/** Pure: this run's results and the previous run's state -> { action, paging, state }.
 *  page:  a money, claim or listing finding (PAGING_KINDS; not acknowledged)
 *         also read on the run before, or a
 *         surface not measured UNMEASURED_PAGE_AFTER runs in a row; a lag
 *         finding only once it has been read for 7 days (lagWait);
 *  hold:  no page, but a surface was not measured or a paging finding was
 *         read for the first time (an open issue stays as it is);
 *  close: every surface measured or skipped and no paging finding left to read. */
export function decidePaging(results, prev, { ack = new Set(), now = Date.now(), pageAfter = UNMEASURED_PAGE_AFTER } = {}) {
  const prevMoney = prev?.money && typeof prev.money === "object" ? prev.money : {};
  const prevUnmeasured = prev?.unmeasured && typeof prev.unmeasured === "object" ? prev.unmeasured : {};
  const state = { at: new Date(now).toISOString(), money: {}, unmeasured: {}, lagSince: {} };
  const prevLag = prev?.lagSince && typeof prev.lagSince === "object" ? prev.lagSince : {};
  const repeatMoney = [], streaks = [], waiting = [];
  let unmeasured = false, freshMoney = false;
  for (const r of results) {
    const before = Array.isArray(prevMoney[r.surface]) ? prevMoney[r.surface].filter((k) => typeof k === "string") : [];
    if (r.status === "not-measured") {
      unmeasured = true;
      const n = (Number.isInteger(prevUnmeasured[r.surface]) && prevUnmeasured[r.surface] > 0 ? prevUnmeasured[r.surface] : 0) + 1;
      state.unmeasured[r.surface] = n;
      // What this surface last read stays the record: a finding read again
      // after an unreadable run still counts as read on two runs.
      if (before.length) state.money[r.surface] = before;
      for (const [k, v] of Object.entries(prevLag)) if (k.startsWith(`${r.surface}:`)) state.lagSince[k] = v;
      if (n >= pageAfter) streaks.push({ surface: r.surface, runs: n });
      continue;
    }
    // `money` in the state holds every paging kind's keys (its name is the
    // one the earlier state files carry).
    const money = r.findings.filter((f) => PAGING_KINDS.has(f.kind)).map((f) => f.key).sort();
    if (money.length) state.money[r.surface] = money;
    const lagging = new Map(r.findings.filter((f) => f.lag && PAGING_KINDS.has(f.kind) && !ack.has(f.key)).map((f) => [f.key, f.detail]));
    const lag = lagWait(prevLag, [...lagging.keys()], { now });
    Object.assign(state.lagSince, lag.since);
    for (const w of lag.waiting) waiting.push({ ...w, text: lagging.get(w.key) });
    pushAll(repeatMoney, lag.due);
    for (const k of money) {
      if (ack.has(k) || lagging.has(k)) continue;
      if (before.includes(k)) repeatMoney.push(k); else freshMoney = true;
    }
  }
  const action = repeatMoney.length || streaks.length ? "page" : unmeasured || freshMoney || waiting.length ? "hold" : "close";
  return { action, paging: { repeatMoney, unmeasuredStreaks: streaks, waiting }, state };
}

// ---- run ------------------------------------------------------------------------------------

export async function run({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now(), root = ROOT, prev = null } = {}) {
  const target = String(env.OUTSIDE_LISTINGS_TARGET || TARGET_DEFAULT).replace(/\/+$/, "");
  const host = new URL(target).host.toLowerCase();
  const lf = budgetedFetch({ max: BUDGETS.live, timeoutMs: Number(env.OUTSIDE_LISTINGS_TIMEOUT_MS) || TIMEOUT_MS, fetchImpl });
  let live = null, liveReason = null;
  try {
    const pricing = await lf.get(`${target}/api/pricing`);
    const manifest = await lf.get(`${target}/.well-known/x402`);
    let awsOpenapi = null;
    try { awsOpenapi = await lf.get(`${target}/aws/openapi.json`); } catch { awsOpenapi = null; }
    if (!Array.isArray(pricing?.endpoints) || !pricing.endpoints.length) throw Object.assign(new Error("no endpoints"), { reason: "unparsable" });
    live = liveView({ pricing, manifest, awsOpenapi });
  } catch (e) { liveReason = e?.reason || "error"; }
  let results;
  if (!live) results = SURFACES.map((s) => ({ surface: s, status: "not-measured", reason: `live production unreadable (${liveReason})`, requests: 0, budget: BUDGETS[s], findings: [] }));
  else results = await Promise.all(SURFACES.map((s) => readSurface(s, { env, live, host, fetchImpl, now, root })));
  const ack = parseAck(env.OUTSIDE_LISTINGS_ACK);
  const decision = decidePaging(results, prev, { ack, now });
  const summary = {
    at: new Date(now).toISOString(),
    target,
    live: live ? { endpoints: live.count, networks: [...live.networks].sort(), awsOpenapi: !!live.awsOpenapi, requests: lf.used() } : { unreadable: liveReason, requests: lf.used() },
    action: decision.action,
    paging: decision.paging,
    counts: {
      money: results.reduce((n, r) => n + r.findings.filter((f) => f.kind === "money").length, 0),
      claim: results.reduce((n, r) => n + r.findings.filter((f) => f.kind === "claim").length, 0),
      listing: results.reduce((n, r) => n + r.findings.filter((f) => f.kind === "listing").length, 0),
      copy: results.reduce((n, r) => n + r.findings.filter((f) => f.kind === "copy").length, 0),
      acknowledged: results.reduce((n, r) => n + r.findings.filter((f) => ack.has(f.key)).length, 0),
    },
    surfaces: results.map((r) => ({ ...r, findings: r.findings.map((f) => ({ ...f, acknowledged: ack.has(f.key) || undefined })) })),
  };
  return { summary, state: decision.state };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const argv = process.argv.slice(2);
  const outDir = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : "out";
  const stateFile = process.env.OUTSIDE_LISTINGS_STATE || "";
  let prev = null;
  if (stateFile && existsSync(stateFile)) { try { prev = JSON.parse(readFileSync(stateFile, "utf8")); } catch { prev = null; } }
  const { summary, state } = await run({ prev });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  writeFileSync(join(outDir, "action.txt"), summary.action + "\n");
  const waits = waitingSummary(summary.paging.waiting);
  if (waits) writeFileSync(join(outDir, "waiting.md"), waits);
  if (stateFile) { mkdirSync(dirname(stateFile), { recursive: true }); writeFileSync(stateFile, JSON.stringify(state) + "\n"); }
  console.log(JSON.stringify(summary, null, 2));
  for (const r of summary.surfaces) {
    const n = (k) => r.findings.filter((f) => f.kind === k).length;
    console.log(`${r.surface}: ${r.status}${r.reason ? ` (${r.reason})` : ""}; ${n("money")} money, ${n("claim")} claim, ${n("listing")} listing, ${n("copy")} copy; ${r.requests} of ${r.budget} requests`);
  }
  console.log(`action: ${summary.action}`);
}
