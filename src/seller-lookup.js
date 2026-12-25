// Seller lookup for the search surfaces (/api/find, /.well-known/search, the
// hosted connector's catalog.search and catalog.find).
//
// Those surfaces rank TOOLS. A large share of the queries they called misses
// were sellers looking themselves up: their service name, their host, or the
// wallet they are paid at. Each was answered "no tool does this" and recorded
// on the demand board as a capability nobody had built. This module answers
// such a query with a `seller` block instead when the index holds a seller by
// that name, host or payTo address: where its verdict is read
// (/api/index?seller=<host>), and how a seller is listed. A query that names
// no held seller gets no block and takes the miss rule.
//
// Cost: the index is a set of Maps built over the crawl cache once per index
// change (in event-loop slices, src/x402-index.js), with each entry's keys kept
// per entry object, so a rebuild walks the tools only of sellers re-crawled
// since the last one. A query reads at most two Map keys. The query is judged
// by anchored patterns over a bounded string, so no input makes a long turn.
//
// What it reveals: only what /api/index?seller=<host> already serves for the
// same seller (its origin, host and the payTo addresses its tool rows carry).
// No seller-written text rides along (a display name is matched, never
// echoed), and nothing about dispatch, reputation or settlement.

import { partialFields } from "./partial-answer.js";
import { keyMemo } from "./key-memo.js";

export const SELLER_REGISTER_PATH = "/api/index/register";
export const SELLER_VERDICT_PATH = "/api/index";
export const SELL_PAGE_PATH = "/sell";

/** Longest query read as a lookup (a URL with a path is cut to its host). */
const LOOKUP_QUERY_MAX = 120;
/** Most words a name lookup has. */
const NAME_WORDS_MAX = 3;
/** Shortest compacted name or host label that is a key (shorter ones collide). */
const NAME_MIN = 4;
const NAME_MAX = 64;
/** Origins kept per key; `matched` still counts every one. */
const ORIGINS_PER_KEY = 20;
/** Matches one answer carries. */
export const SELLER_MATCHES_MAX = 5;

// Words a seller host label shares with ordinary task queries: a label equal
// to one of these is not a name key (the same list the host-label bridge in
// src/find.js keeps out, plus words that read as tasks).
const GENERIC_LABELS = new Set([
  "api", "apis", "app", "apps", "web", "www", "tool", "tools", "agent", "agents", "x402", "mcp",
  "data", "test", "demo", "dev", "io", "ai", "server", "pay", "payments", "service", "services",
  "gateway", "proxy", "cloud", "online", "network", "market", "store", "shop", "search", "weather",
  "news", "price", "prices", "crypto", "token", "tokens", "wallet", "staging", "prod", "beta",
  "sandbox", "localhost", "example", "vercel", "netlify", "railway", "workers", "herokuapp",
  "github", "ngrok", "trycloudflare", "onrender", "fly", "pages",
]);

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// A host: dot-separated labels, a letter TLD. Anchored, no nested quantifier
// over the same characters (each label is [a-z0-9-] bounded by dots).
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,24}$/;

const compact = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Whether a query reads as a seller lookup, and its key.
 * Returns null for anything else (a task, an empty or long query).
 *   { kind: "address", key, chain: "evm" | "solana" }  key lowercased for EVM, exact for base58
 *   { kind: "host", key }                               lowercased host, no scheme, port, path or www
 *   { kind: "name", key }                               letters and digits only, lowercased
 */
export function sellerLookupShape(query) {
  const raw = typeof query === "string" ? query.trim() : "";
  if (!raw || raw.length > LOOKUP_QUERY_MAX) return null;
  if (EVM_ADDRESS.test(raw)) return { kind: "address", chain: "evm", key: raw.toLowerCase() };
  // A base58 run that is all letters is a long word, not an address.
  if (SOLANA_ADDRESS.test(raw) && /\d/.test(raw)) return { kind: "address", chain: "solana", key: raw };
  if (!/\s/.test(raw)) {
    let h = raw.toLowerCase().replace(/^https?:\/\//, "");
    h = h.split(/[/?#]/, 1)[0].replace(/:\d{1,5}$/, "").replace(/\.$/, "").replace(/^www\./, "");
    if (h.includes(".") && HOST.test(h)) return { kind: "host", key: h };
  }
  const words = raw.split(/\s+/);
  if (words.length > NAME_WORDS_MAX) return null;
  const key = compact(raw);
  if (key.length < NAME_MIN || key.length > NAME_MAX || GENERIC_LABELS.has(key)) return null;
  // A name has a letter; digits alone are a number, not a seller.
  if (!/[a-z]/.test(key)) return null;
  return { kind: "name", key };
}

// --- the index ------------------------------------------------------------

/** The name keys one host gives: each label but the last (the TLD) and the
 *  labels joined, compacted, generic ones left out. */
function hostNameKeys(host) {
  const labels = String(host || "").toLowerCase().split(".").filter((l) => l && l !== "www");
  const keys = new Set();
  const named = labels.slice(0, -1);
  for (const l of named) {
    const k = compact(l);
    if (k.length >= NAME_MIN && k.length <= NAME_MAX && !GENERIC_LABELS.has(k)) keys.add(k);
  }
  const joined = compact(named.filter((l) => !GENERIC_LABELS.has(compact(l))).join(""));
  if (joined.length >= NAME_MIN && joined.length <= NAME_MAX && !GENERIC_LABELS.has(joined)) keys.add(joined);
  return keys;
}

// Per entry object: the crawler replaces an entry rather than editing it, so
// an unchanged entry keeps its keys and a rebuild does not walk its tools.
// Kept on the entry (src/key-memo.js), not in a WeakMap: an ephemeron per
// entry is settled inside the full collection's pause.
const keysByEntry = keyMemo("sellerLookupKeys"); // entry -> { origin, keys }
let entryKeyBuilds = 0;
/** Test hook: how many entries have had their keys built. */
export function _entryKeyBuildsForTest() { return entryKeyBuilds; }

const ROW_STEP = 2000;
function* entryKeysSteps(origin, host, entry) {
  const names = hostNameKeys(host);
  const display = compact(entry?.manifest?.name);
  if (display.length >= NAME_MIN && display.length <= NAME_MAX && !GENERIC_LABELS.has(display)) names.add(display);
  const addresses = new Set();
  const add = (addr) => {
    if (typeof addr !== "string") return;
    if (EVM_ADDRESS.test(addr)) addresses.add(addr.toLowerCase());
    else if (SOLANA_ADDRESS.test(addr)) addresses.add(addr);
  };
  for (const net of Object.values(entry?.payToByNetwork || {})) add(net);
  const tools = Array.isArray(entry?.tools) ? entry.tools : [];
  for (let i = 0; i < tools.length; i++) {
    const p = tools[i]?.payToByNetwork;
    if (p && typeof p === "object") for (const a of Object.values(p)) add(a);
    if (i % ROW_STEP === ROW_STEP - 1) yield;
  }
  entryKeyBuilds++;
  return { host, names: [...names], addresses: [...addresses] };
}

function put(map, key, origin) {
  let slot = map.get(key);
  if (!slot) { slot = { origins: [], count: 0 }; map.set(key, slot); }
  slot.count++;
  if (slot.origins.length < ORIGINS_PER_KEY) slot.origins.push(origin);
}

/**
 * Build the lookup over `[origin, entry]` pairs, yielding between sellers and
 * inside long tool lists. `skip(origin, entry)` leaves a seller out (our own
 * host). Returns { hosts, parents, names, addresses, sellers } of Maps key -> { origins, count }.
 */
export function* sellerLookupBuildSteps(pairs, { skip = () => false, sellersPerStep = 200 } = {}) {
  const hosts = new Map(), parents = new Map(), names = new Map(), addresses = new Map();
  let walked = 0, sellers = 0;
  for (const [origin, entry] of pairs) {
    if (++walked % sellersPerStep === 0) yield;
    if (!entry || typeof entry !== "object" || skip(origin, entry)) continue;
    let host = "";
    try { host = new URL(origin).hostname.toLowerCase().replace(/\.$/, ""); } catch { continue; }
    let kept = keysByEntry.get(entry);
    if (!kept || kept.origin !== origin) {
      const keys = yield* entryKeysSteps(origin, host, entry);
      kept = { origin, keys };
      keysByEntry.set(entry, kept);
    }
    sellers++;
    const bare = host.replace(/^www\./, "");
    put(hosts, bare, origin);
    // Each parent of two labels or more (api.acme.example under acme.example),
    // so a seller searching its registrable name finds its api host.
    const labels = bare.split(".");
    for (let i = 1; i <= labels.length - 2; i++) put(parents, labels.slice(i).join("."), origin);
    // One seller's keys are added in steps too: a seller that advertises tens
    // of thousands of payTo addresses never holds the loop for its whole list.
    let added = 0;
    for (const k of kept.keys.names) { put(names, k, origin); if (++added % ROW_STEP === 0) yield; }
    for (const a of kept.keys.addresses) { put(addresses, a, origin); if (++added % ROW_STEP === 0) yield; }
  }
  return { hosts, parents, names, addresses, sellers };
}

/** The slot a shape names in a built index, or null. Two Map reads at most. */
export function sellerLookupSlot(index, shape) {
  if (!index || !shape) return null;
  if (shape.kind === "address") return index.addresses.get(shape.key) || null;
  if (shape.kind === "host") return index.hosts.get(shape.key) || index.parents.get(shape.key) || null;
  // A name: a host label, the labels joined, or the seller's display name.
  return index.names.get(shape.key) || null;
}

// --- the answer block -----------------------------------------------------

const hostOf = (origin) => { try { return new URL(origin).host.toLowerCase(); } catch { return ""; } };
const pathOf = (origin) => { try { const p = new URL(origin).pathname; return p && p !== "/" ? p : ""; } catch { return ""; } };

function submitBlock(baseUrl, host) {
  return {
    method: "POST",
    url: `${baseUrl}${SELLER_REGISTER_PATH}`,
    body: { origin: host ? `https://${host}` : "https://<your seller origin>" },
    page: `${baseUrl}${SELL_PAGE_PATH}`,
    note: "free, no account: the origin is read at once and listed when its x402 offers parse",
  };
}

/**
 * The `seller` block for a lookup-shaped query that names a held seller.
 * `slot` is sellerLookupSlot's answer (null = no seller holds the key), with
 * `currentHomes` (an old host among them -> the listed origin it folds into).
 * Returns null when no seller holds the key: a name, host or address that is
 * not a seller (a word, a site, a token contract, a mint) is left to the tool
 * answer and the miss rule.
 */
export function sellerBlock({ shape, slot, baseUrl = "" }) {
  if (!shape || !(slot && slot.count > 0)) return null;
  const origins = slot.origins.slice(0, SELLER_MATCHES_MAX);
  const matches = origins.map((origin) => {
    const host = hostOf(origin);
    const key = pathOf(origin) ? origin : host;
    const home = slot.currentHomes?.get(origin);
    return { host, origin, listed: true, ...(home ? { currentHome: home } : {}), verdict: `${baseUrl}${SELLER_VERDICT_PATH}?seller=${encodeURIComponent(key)}` };
  });
  const submitHost = shape.kind === "host" ? shape.key : (matches[0]?.host || "");
  return {
    lookup: shape.kind,
    ...(shape.kind === "address" ? { chain: shape.chain } : {}),
    listed: true,
    host: matches[0].host,
    verdict: matches[0].verdict,
    matches,
    ...partialFields(slot.count, matches.length),
    submit: submitBlock(baseUrl, submitHost),
    note: `this query names ${slot.count === 1 ? "a seller" : "sellers"} in the x402 seller index (by ${shape.kind === "address" ? "a payTo address its routes advertise" : shape.kind === "host" ? "its host" : "its name or host"}); its listing and router verdict are at verdict${matches.some((m) => m.currentHome) ? ". currentHome is the listed seller a match folds into: its own redirect or homepage leads there, or it is a copy of the same service" : ""}. This search ranks tools, so the seller's own routes are not in results`,
  };
}

/** The hint a miss carries when the seller block answers it. */
export function sellerHint() {
  return "this looks like a seller lookup - see seller.verdict";
}
