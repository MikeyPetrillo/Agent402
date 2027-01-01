#!/usr/bin/env node
// Every outbound request a module under src/ makes goes through the egress
// guard, or names where it goes. Read from source, offline:
//
//   - a request that goes through the guard: safeFetch or probePublicUrl
//     (src/tools/fetch-guard.js, not raw calls and not read here), or a fetch
//     whose options carry the guarded dispatcher (ssrfDispatcher or
//     freshSsrfDispatcher()), which resolves the host and refuses a private
//     address at connect time;
//   - a request whose host is written in the call: a string or template
//     literal that opens with http(s)://host, or a constant of the same file
//     that holds one;
//   - every other raw request is listed in ALLOWED, by file, with the number
//     of such calls and of places that hand fetch on as a value (an injected
//     fetchImpl, a wrapper over globalThis.fetch), the hosts they reach and
//     why they do not need the guard. A file with one more than its row says
//     (a new `fetch(input.url)`), or one the list does not name, fails, and so
//     does a row that says more than the file holds.
//
// A raw request is a call of fetch (bare or globalThis.fetch), of a name bound
// from undici (request, fetch, stream), of http, https, http2, tls or net's
// own connect and request functions, and of upstreamFetch (src/upstream-
// deadline.js, which reads through a raw fetch). Strings, templates' text,
// comments and regular expressions are blanked first (scripts/lib/js-literals.js),
// so a code sample a page prints is not read as a call.
//
//   node scripts/test-egress-guard-scan.js              the check
//   node scripts/test-egress-guard-scan.js --inventory  each file's counts and literal hosts
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stringLiterals } from "./lib/js-literals.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const GUARDED = /\b(?:ssrfDispatcher|freshSsrfDispatcher)\b/;
const NET_CALL = /\b(?:https?|http2)\.(?:request|get|connect)\s*\(|\btls\.connect\s*\(|\bnet\.(?:connect|createConnection)\s*\(|\bnew\s+net\.Socket\b/g;
const FETCH_CALL = /(?<![\w$.])(?:globalThis\.)?fetch\s*\(/g;
const WRAPPER_CALL = /(?<![\w$.])(?<!function )upstreamFetch\s*\(/g; // src/upstream-deadline.js: a raw fetch of the URL it is given
// fetch handed on as a value: an injected default, an alias, a wrapper.
const FETCH_VALUE = /(?<![\w$.])(?:globalThis\.)?fetch\b(?!\s*\()(?!\s*:)/g;
const HOST_OF = /^https?:\/\/([a-z0-9][a-z0-9.-]*[a-z0-9])(?=[/:?#]|$)/i;

/** The raw requests and fetch values in one source: { calls: [{ line, kind, host, arg }], values: [line] }. */
export function sinksOf(src) {
  const { lits, code } = stringLiterals(src);
  const litAt = new Map(lits.map((l) => [l.start, l]));
  const lineOf = (i) => src.slice(0, i).split("\n").length;
  // Same-file constants that hold an absolute URL (a string, or a template
  // whose text before its first expression is one).
  const consts = new Map();
  // Upper-case names only: a module constant, never a local `url` that one
  // function happens to set to a literal.
  for (const m of code.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*/g)) {
    let k = m.index + m[0].length;
    const lit = litAt.get(k);
    const host = lit && HOST_OF.exec(lit.text)?.[1];
    if (host) consts.set(m[1], host);
  }
  // Names bound from undici (`import { request } from "undici"`, `const { request } = await import("undici")`).
  const undiciNames = new Set();
  for (const lit of lits) {
    if (lit.text !== "undici") continue;
    const before = src.slice(Math.max(0, lit.start - 200), lit.start);
    const m = /\{([^}]*)\}\s*(?:from\s*|=\s*await\s+import\s*\(\s*)$/.exec(before);
    if (!m) continue;
    for (const part of m[1].split(",")) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (["request", "fetch", "stream", "pipeline", "connect"].includes(name)) undiciNames.add((alias || name).trim());
    }
  }
  const undiciCall = undiciNames.size ? new RegExp(`(?<![\\w$.])(?:${[...undiciNames].join("|")})\\s*\\(`, "g") : null;
  const calls = [];
  const seen = new Set();
  const classify = (m) => {
    if (seen.has(m.index)) return;
    seen.add(m.index);
    const open = code.indexOf("(", m.index + m[0].length - 1);
    let depth = 0, j = open, argEnd = -1;
    for (; j < code.length && open >= 0; j++) {
      const c = code[j];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") { depth--; if (depth === 0) break; }
      else if (c === "," && depth === 1 && argEnd < 0) argEnd = j;
    }
    const span = open >= 0 ? code.slice(open, j + 1) : m[0];
    let k = open + 1;
    while (k < src.length && /\s/.test(src[k])) k++;
    const lit = litAt.get(k);
    let host = lit ? HOST_OF.exec(lit.text)?.[1] || null : null;
    const arg = open >= 0 ? src.slice(open + 1, argEnd < 0 ? j : argEnd).trim().replace(/\s+/g, " ") : "";
    if (!host) {
      // A constant of this file, alone or opening a template: `URL`, `${BASE}/x`, URL + path.
      const name = /^(?:`\$\{\s*([A-Z][A-Z0-9_]*)\s*\}|([A-Z][A-Z0-9_]*)(?![\w$(.[]))/.exec(arg);
      const n = name && (name[1] || name[2]);
      if (n && consts.has(n)) host = consts.get(n);
    }
    const kind = GUARDED.test(span) ? "guarded" : host ? "literal" : "raw";
    calls.push({ line: lineOf(m.index), kind, host, arg: arg.slice(0, 80) });
  };
  for (const re of [FETCH_CALL, NET_CALL, WRAPPER_CALL, ...(undiciCall ? [undiciCall] : [])]) for (const m of code.matchAll(re)) classify(m);
  const values = [...code.matchAll(FETCH_VALUE)].map((m) => lineOf(m.index));
  return { calls, values };
}

// ---------------------------------------------------------------------------
// The list. `calls`: raw requests in the file that are neither guarded nor
// written with their host; `values`: places the file hands fetch on. Each row
// names the hosts and why the guard is not needed: a host this server chose
// (a vendor's API, a chain's RPC, a facilitator this deployment set), never
// one a caller names.
// ---------------------------------------------------------------------------
export const ALLOWED = [
  { file: "src/algorand-sellers.js", calls: 1, values: 0, hosts: "the configured Algorand facilitator", why: "reads the seller list from the facilitator this deployment names (a constant or its setting)" },
  { file: "src/avm-sponsorship.js", calls: 0, values: 1, hosts: "the configured Algorand facilitator", why: "an injectable fetch for its suite; reads the facilitator's sponsorship terms" },
  { file: "src/btc-usd-rate.js", calls: 1, values: 0, hosts: "the CoinGecko host (src/tools/coingecko-endpoint.js)", why: "reads the bitcoin price from the market data host chosen by tier" },
  { file: "src/cashcat-quote.js", calls: 0, values: 1, hosts: "the configured chain RPC", why: "an injectable fetch for its suite; a JSON-RPC caller for an RPC URL this server chose" },
  { file: "src/charge-readers.js", calls: 0, values: 1, hosts: "the configured Algorand indexers", why: "an injectable fetch for its suite; reads whether a payment of ours was confirmed" },
  { file: "src/circle-facilitator.js", calls: 1, values: 0, hosts: "the Circle facilitator API", why: "the default fetch of the facilitator client; the base URL is a constant or its setting" },
  { file: "src/db-probe.js", calls: 1, values: 0, hosts: "the state database host", why: "a TCP reachability probe of the database host in this deployment's settings" },
  { file: "src/decision-one.js", calls: 1, values: 1, hosts: "openrouter.ai", why: "the judgment model's endpoint (a constant or its setting), with an injectable fetch for its suite" },
  { file: "src/discovery-rerank.js", calls: 0, values: 1, hosts: "api.typesafe.ai", why: "an injectable fetch for its suite; reads the judgment API" },
  { file: "src/drain-abort.js", calls: 0, values: 3, hosts: "none of its own", why: "wraps globalThis.fetch to carry the drain signal; the wrapped call goes where its caller sends it" },
  { file: "src/egress-meter.js", calls: 0, values: 2, hosts: "none of its own", why: "wraps globalThis.fetch to count outbound bytes; adds no destination" },
  { file: "src/email.js", calls: 1, values: 0, hosts: "api.zeptomail.com, api.resend.com", why: "sends mail through the provider this deployment configures" },
  { file: "src/evm-authorization-state.js", calls: 0, values: 1, hosts: "the configured Base RPC", why: "an injectable fetch for its suite; reads an authorization's state from this server's RPC" },
  { file: "src/evm-logs-rpc.js", calls: 1, values: 0, hosts: "the chains' public and keyed RPC lanes", why: "the default fetch of the log reader; every lane is a constant or an operator setting" },
  { file: "src/facilitator-diagnostics.js", calls: 0, values: 2, hosts: "none of its own", why: "wraps globalThis.fetch to record facilitator answers; adds no destination" },
  { file: "src/facilitator-gas.js", calls: 0, values: 2, hosts: "the facilitators' and chains' RPC hosts", why: "injectable fetches for its suite; reads relayer and fee payer balances from configured hosts" },
  { file: "src/facilitator-host-keys.js", calls: 0, values: 3, hosts: "none of its own", why: "wraps globalThis.fetch to add a key header for a listed facilitator host only" },
  { file: "src/form-inbox.js", calls: 0, values: 1, hosts: "challenges.cloudflare.com", why: "an injectable fetch for its suite; verifies a Turnstile token" },
  { file: "src/gateway-direct-pricebook.js", calls: 0, values: 1, hosts: "the direct inference upstream", why: "an injectable fetch for its suite; reads the upstream's model prices" },
  { file: "src/gateway-nanopayments.js", calls: 1, values: 0, hosts: "gateway-api.circle.com", why: "the default fetch of the batched payment client; the base URL is a constant" },
  { file: "src/indexnow.js", calls: 0, values: 2, hosts: "api.indexnow.org, this server's own sitemap", why: "injectable fetches for its suite; reads our own sitemap and pings the IndexNow endpoint" },
  { file: "src/late-settlements.js", calls: 0, values: 1, hosts: "the chains' RPC hosts", why: "an injectable fetch for its suite; reads settlement receipts from configured RPCs" },
  { file: "src/home-markdown.js", calls: 0, values: 1, hosts: "this server's own public address", why: "an injectable fetch for its suite; reads how the CDN answers the homepage, at the configured BASE_URL" },
  { file: "src/leaderboard.js", calls: 2, values: 0, hosts: "Base RPCs, api.cdp.coinbase.com", why: "reads chain and discovery data from constant hosts for the seller boards" },
  { file: "src/lightning-wallet-remote.js", calls: 1, values: 0, hosts: "the Lightning wallet service", why: "the default fetch of the wallet client; the URL is the private service this deployment sets" },
  { file: "src/loopback-dispatcher.js", calls: 1, values: 1, hosts: "loopback only", why: "undici's fetch on the loopback dispatcher, which connects to this machine and nowhere else" },
  { file: "src/model-catalog.js", calls: 0, values: 1, hosts: "openrouter.ai", why: "an injectable fetch for its suite; reads the model list" },
  { file: "src/mpp-reconcile.js", calls: 0, values: 1, hosts: "api.tempo.xyz", why: "an injectable fetch for its suite; reads the transfer feed (base URL a constant or its setting)" },
  { file: "src/mpp-stripe.js", calls: 0, values: 1, hosts: "api.stripe.com", why: "an injectable fetch for its suite; checks a granted payment token" },
  { file: "src/mpp-tempo.js", calls: 2, values: 2, hosts: "the Tempo RPC", why: "the relay's fetch wrapper and injectable fetches for its suites; the RPC URL is a constant or its setting" },
  { file: "src/ofac-sdn.js", calls: 0, values: 1, hosts: "sanctionslistservice.ofac.treas.gov", why: "an injectable fetch for its suite; reads the SDN list" },
  { file: "src/onramp-session.js", calls: 0, values: 1, hosts: "api.developer.coinbase.com", why: "an injectable fetch for its suite; mints an Onramp token" },
  { file: "src/our-side-control.js", calls: 1, values: 0, hosts: "BASE_URL and CRAWL_OUR_SIDE_CONTROL_URLS", why: "reads this server's own address and the control hosts the operator lists (https, public names only)" },
  { file: "src/payment-verify.js", calls: 0, values: 1, hosts: "the chains' RPC and indexer hosts", why: "an injectable fetch for its suite; proves a refund's transfer on chain" },
  { file: "src/payments.js", calls: 2, values: 0, hosts: "the chains' RPC hosts", why: "reads chain state for the payment gate from constant or configured RPC URLs" },
  { file: "src/pending-settle.js", calls: 0, values: 1, hosts: "the chains' RPC hosts", why: "an injectable fetch for its suite; reads a pending settlement's receipt" },
  { file: "src/rail-cover.js", calls: 2, values: 0, hosts: "the rails' RPC and indexer hosts", why: "reads a verified payer's balance from constant or configured hosts" },
  { file: "src/referral-settle.js", calls: 0, values: 1, hosts: "REFERRAL_FACILITATOR_URL", why: "an injectable fetch for its suite; the facilitator the referral settings name" },
  { file: "src/request-timing.js", calls: 0, values: 3, hosts: "none of its own", why: "wraps globalThis.fetch to time outbound waits; adds no destination" },
  { file: "src/revenue-ledger.js", calls: 1, values: 0, hosts: "horizon.stellar.org", why: "reads the treasury's Stellar payments from Horizon (a constant or its setting)" },
  { file: "src/revenue-live.js", calls: 3, values: 0, hosts: "the chains' RPC and Horizon hosts", why: "reads our own wallets' revenue from constant or configured hosts" },
  { file: "src/robinhood-outage.js", calls: 0, values: 1, hosts: "the Robinhood chain RPC", why: "an injectable fetch for its suite; reads the chain head" },
  { file: "src/s3-wire.js", calls: 1, values: 0, hosts: "BACKUP_S3_ENDPOINT, BACKUP_VAULT_S3_ENDPOINT, IDEM_LARGE_S3_ENDPOINT", why: "the one signed request to a bucket endpoint the operator sets (the backup, its vault, the durable copies of large kept answers); no request input reaches the host" },
  { file: "src/sanctions-screen.js", calls: 0, values: 2, hosts: "api.tempo.xyz, the sanctions list host", why: "injectable fetches for its suite; reads constant hosts" },
  { file: "src/search-data.js", calls: 0, values: 1, hosts: "googleapis.com, bing.com", why: "an injectable fetch for its suite; reads the search consoles' APIs" },
  { file: "src/server.js", calls: 1, values: 0, hosts: "us.i.posthog.com, us-assets.i.posthog.com", why: "the analytics proxy: the upstream is one of two constant hosts chosen by path" },
  { file: "src/settle-onchain-proof.js", calls: 0, values: 2, hosts: "the chains' RPC hosts", why: "injectable fetches for its suite; reads a settlement's proof from configured RPCs" },
  { file: "src/solana-buyer.js", calls: 0, values: 4, hosts: "the Solana RPC lanes", why: "injectable fetches for its suite; reads our own buyer wallet from constant or configured RPCs" },
  { file: "src/solana-history-rpc.js", calls: 1, values: 0, hosts: "the Solana RPC lanes", why: "the default fetch of the history reader; every lane is a constant or an operator setting" },
  { file: "src/svm-blockhash-life.js", calls: 1, values: 0, hosts: "the public Solana RPC lane", why: "reads the recent-blockhashes account; the lane is a constant or an operator setting, redirects are refused" },
  { file: "src/speech-live-voices.js", calls: 0, values: 1, hosts: "openrouter.ai", why: "an injectable fetch for its suite; reads the speech model list" },
  { file: "src/stellar-confirm.js", calls: 0, values: 2, hosts: "horizon.stellar.org", why: "injectable fetches for its suite; confirms a Stellar transfer" },
  { file: "src/stellar-facilitator-status.js", calls: 0, values: 1, hosts: "the self-hosted Stellar facilitator", why: "an injectable fetch for its suite; reads the facilitator this deployment runs" },
  { file: "src/svm-clarify.js", calls: 0, values: 1, hosts: "the Solana RPC lanes", why: "an injectable fetch for its suite; reads a transaction's status" },
  { file: "src/tempo-buyer.js", calls: 3, values: 0, hosts: "the Tempo RPC, a listed seller", why: "the RPC URL is a constant or its setting; a seller request runs assertPublicUrl first and pins the address with the guarded dispatcher in its init" },
  { file: "src/tempo-confirm.js", calls: 0, values: 2, hosts: "the Tempo RPC", why: "injectable fetches for its suite; confirms a Tempo transfer" },
  { file: "src/tempo-sponsor-fee-token.js", calls: 1, values: 0, hosts: "rpc.tempo.xyz", why: "reads the sponsor's fee token balance from the Tempo RPC" },
  { file: "src/tempo-transfers.js", calls: 0, values: 1, hosts: "api.tempo.xyz", why: "an injectable fetch for its suite; reads the transfer feed" },
  { file: "src/tool-judge.js", calls: 0, values: 4, hosts: "api.typesafe.ai, openrouter.ai", why: "injectable fetches for its suites; the judgment backends are constants" },
  { file: "src/tools/alchemy-data-kit.js", calls: 1, values: 0, hosts: "*.g.alchemy.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/b2b-enrich-kit.js", calls: 1, values: 0, hosts: "api.hunter.io, api.apollo.io", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/captcha-kit.js", calls: 1, values: 0, hosts: "the captcha providers' siteverify hosts", why: "the URL is PROVIDERS[provider], a constant table; the caller picks a provider, never a host" },
  { file: "src/tools/cdp-kit.js", calls: 2, values: 0, hosts: "CDP_HOST", why: "the CDP SQL host, a constant" },
  { file: "src/tools/chain-kit.js", calls: 1, values: 0, hosts: "*.g.alchemy.com, the chains' RPC lanes", why: "reads constant vendor hosts and the operator's RPC settings" },
  { file: "src/tools/crypto-kit.js", calls: 1, values: 0, hosts: "the market data hosts", why: "assertPublicUrl first; the host is a constant of the kit" },
  { file: "src/tools/crypto-markets-kit.js", calls: 2, values: 0, hosts: "the CoinGecko host, the FX rates host", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/crypto-signals-kit.js", calls: 1, values: 0, hosts: "api.hyperliquid.xyz, the CoinGecko host", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/cve-kit.js", calls: 2, values: 0, hosts: "services.nvd.nist.gov, api.first.org, www.cisa.gov", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/databento.js", calls: 1, values: 0, hosts: "hist.databento.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/decide-kit.js", calls: 0, values: 1, hosts: "this server's own routes", why: "an injectable fetch for its suite; calls our own services in process or on loopback" },
  { file: "src/tools/derivatives-kit.js", calls: 1, values: 0, hosts: "api.hyperliquid.xyz", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/edgar-13f-datasets.js", calls: 3, values: 3, hosts: "www.sec.gov", why: "assertPublicUrl first on SEC data set URLs, paced by sec-rate; injectable fetches for its suite" },
  { file: "src/tools/edgar-kit.js", calls: 2, values: 0, hosts: "www.sec.gov, data.sec.gov, efts.sec.gov", why: "assertPublicUrl first on SEC URLs, paced by sec-rate" },
  { file: "src/tools/filing-watch-kit.js", calls: 0, values: 1, hosts: "www.sec.gov", why: "an injectable fetch for its suite; reads SEC filing documents" },
  { file: "src/tools/judge-kit.js", calls: 1, values: 6, hosts: "api.typesafe.ai, openrouter.ai, the judge backends", why: "the judgment backends are constants; injectable fetches for its suite" },
  { file: "src/tools/kit.js", calls: 1, values: 0, hosts: "the address assertPublicUrl just judged", why: "ssl-cert: resolves the caller's name, refuses a private address, then connects to that one address (no second lookup)" },
  { file: "src/tools/llm-context-kit.js", calls: 1, values: 0, hosts: "api.search.brave.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/llm-gateway-kit.js", calls: 3, values: 0, hosts: "openrouter.ai, the direct inference upstream", why: "model calls to the aggregator and the direct upstream this deployment configures" },
  { file: "src/tools/llm-images-fast-kit.js", calls: 1, values: 0, hosts: "openrouter.ai", why: "reads a generated clip from the aggregator's own job URL" },
  { file: "src/tools/loop-gate-kit.js", calls: 0, values: 1, hosts: "the judge backends", why: "an injectable fetch for its suite" },
  { file: "src/tools/memory.js", calls: 1, values: 0, hosts: "EMBEDDINGS_URL", why: "the embeddings provider this deployment sets; off when unset" },
  { file: "src/tools/mev-and-l2-kit.js", calls: 1, values: 0, hosts: "the MEV relays (MEV_RELAYS), *.g.alchemy.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/nft-market-kit.js", calls: 1, values: 0, hosts: "*.g.alchemy.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/office-worker.js", calls: 0, values: 1, hosts: "none", why: "replaces fetch in the document worker with a refusal: the worker reaches nothing" },
  { file: "src/tools/onchain-identity-kit.js", calls: 1, values: 0, hosts: "api.ensideas.com, the EAS GraphQL hosts", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/prediction-market-kit.js", calls: 1, values: 0, hosts: "external-api-read.kalshi.com, external-api.kalshi.com", why: "the vendor's own API hosts (its read host, and its trading host as the one fallback), written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/price-feed-kit.js", calls: 1, values: 0, hosts: "the CoinGecko host (src/tools/coingecko-endpoint.js)", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/sanctions-kit.js", calls: 0, values: 1, hosts: "sanctionslist.ofac.treas.gov", why: "an injectable fetch for its suite; reads the sanctions list" },
  { file: "src/tools/search.js", calls: 1, values: 0, hosts: "api.search.brave.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/solana-intel-kit.js", calls: 1, values: 0, hosts: "api.rugcheck.xyz, api.dexscreener.com, SOLANA_RPC_URL", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/ticker-pack-kit.js", calls: 0, values: 1, hosts: "www.sec.gov", why: "an injectable fetch for its suite; reads SEC data" },
  { file: "src/tools/token-facts.js", calls: 2, values: 0, hosts: "sourcify.dev, api.dexscreener.com, the chains' RPC lanes", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/token-traders-kit.js", calls: 1, values: 0, hosts: "*.g.alchemy.com, the chains' RPC lanes", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/tts-kit.js", calls: 1, values: 0, hosts: "openrouter.ai", why: "the speech endpoint, a constant" },
  { file: "src/tools/upstream-key-fixture-kit.js", calls: 1, values: 0, hosts: "UPSTREAM_KEY_FIXTURE_HOST", why: "the fixture vendor host, a constant" },
  { file: "src/tools/wallet-balances-rpc.js", calls: 1, values: 0, hosts: "*.g.alchemy.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/wikipedia-suggest.js", calls: 1, values: 0, hosts: "en.wikipedia.org", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tools/x-data-kit.js", calls: 1, values: 0, hosts: "api.x.com", why: "the vendor's own API host, written in this kit's constants; the path and query carry the caller's input, never the host" },
  { file: "src/tweet-queue.js", calls: 0, values: 1, hosts: "api.x.com", why: "posts to X_TWEETS_URL, a constant" },
  { file: "src/upstream-buyer-status.js", calls: 2, values: 0, hosts: "Base RPCs (BASE_RPCS)", why: "reads our own buyer wallet's balance from constant RPCs" },
  { file: "src/upstream-deadline.js", calls: 0, values: 1, hosts: "none of its own", why: "upstreamFetch's deadline wrapper: each caller's URL is named in that caller's row (or written in its call)" },
  { file: "src/verify-hint.js", calls: 0, values: 1, hosts: "Base RPCs", why: "an injectable fetch for its suite; reads a payer's USDC balance on Base" },
  { file: "src/wish-classify.js", calls: 0, values: 2, hosts: "api.typesafe.ai", why: "injectable fetches for its suite" },
  { file: "src/worker-client.js", calls: 1, values: 0, hosts: "RENDER_WORKER_URL", why: "the render worker this deployment sets (private networking)" },
  { file: "src/x-media.js", calls: 0, values: 2, hosts: "api.x.com, upload.twitter.com", why: "posts media to X; the hosts are constants" },
  { file: "src/x402-buyer.js", calls: 4, values: 1, hosts: "a listed seller, a model list", why: "assertPublicUrl first; each request's init carries the seller dispatcher (ssrfDispatcher while the buyer address guard is on) with manual redirects" },
];

// ---------------------------------------------------------------------------
const walk = (d, out = []) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p, out); else if (/\.m?js$/.test(p)) out.push(p); } return out; };
const files = walk(join(ROOT, "src")).map((p) => relative(ROOT, p).split("\\").join("/")).filter((f) => !f.startsWith("src/generated/"));
const found = new Map();
let guardedCalls = 0, literalCalls = 0;
for (const f of files) {
  const s = sinksOf(readFileSync(join(ROOT, f), "utf8"));
  guardedCalls += s.calls.filter((c) => c.kind === "guarded").length;
  literalCalls += s.calls.filter((c) => c.kind === "literal").length;
  const raw = s.calls.filter((c) => c.kind === "raw");
  if (raw.length || s.values.length) found.set(f, { raw, values: s.values, hosts: [...new Set(s.calls.map((c) => c.host).filter(Boolean))] });
}

if (process.argv.includes("--inventory")) {
  for (const [f, v] of [...found].sort()) {
    const text = readFileSync(join(ROOT, f), "utf8");
    const fileHosts = [...new Set([...text.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi)].map((m) => m[1].toLowerCase()))].slice(0, 8);
    console.log(`${f}\tcalls=${v.raw.length}\tvalues=${v.values.length}\t${v.raw.map((c) => `${c.line}:${c.arg}`).join(" | ").slice(0, 300)}\thosts=${fileHosts.join(",")}`);
  }
  process.exit(0);
}

// ---- controls: the classifier on planted sources ----------------------------
{
  const one = (src) => sinksOf(src);
  const k = (src) => one(src).calls.map((c) => c.kind).join(",");
  ok(k("export async function f(input) { return fetch(input.url); }") === "raw", "control: a fetch of a caller's URL is a raw request");
  ok(k("const r = await fetch(url, { dispatcher: ssrfDispatcher, signal });") === "guarded" && k("await fetch(u, { ...init, dispatcher: freshSsrfDispatcher() })") === "guarded", "control: a fetch on the guarded dispatcher is guarded");
  ok(k('await fetch("https://api.example.com/v1/x", { method: "POST" });') === "literal" && k("await fetch(`https://api.example.com/v1/${id}`);") === "literal", "control: a fetch that writes its host is read as that host");
  ok(k('const BASE = "https://api.example.com";\nawait fetch(`${BASE}/v1/x`); await fetch(BASE + "/y");') === "literal,literal", "control: a fetch of a same-file constant's host is read as that host");
  ok(k('const BASE = "https://api.example.com";\nawait fetch(`${base}/v1/x`);') === "raw", "control: a template opening with another name is raw");
  ok(k('const page = "<pre>await fetch(url)</pre>"; // fetch(x)\n/* fetch(y) */') === "", "control: a fetch in a string or a comment is not a call");
  ok(k("https.request(opts, cb); tls.connect({ host }); net.createConnection(port, host);") === "raw,raw,raw", "control: node's own request and connect calls are raw requests");
  ok(k('const { request } = await import("undici");\nawait request(url, { method: "POST" });') === "raw" && k('import { fetch as undiciFetch } from "undici";\nundiciFetch(u);') === "raw", "control: a name bound from undici is a raw request");
  ok(k("const r = await upstreamFetch(url, {}, ctx);") === "raw", "control: upstreamFetch of a variable URL is a raw request");
  ok(one("const doFetch = deps.fetch || fetch; export const f = ({ fetchImpl = globalThis.fetch } = {}) => 1;").values.length === 2 && one("x.fetch(u); const o = { fetch: f };").values.length === 0, "control: fetch handed on as a value is counted, a property is not");
  ok(k("await safeFetch(input.url); await probePublicUrl(u);") === "", "control: safeFetch and probePublicUrl are the guard, not raw requests");
}

// ---- the tree ------------------------------------------------------------------------
{
  const rows = new Map(ALLOWED.map((r) => [r.file, r]));
  ok(rows.size === ALLOWED.length, "each file has one row");
  ok(ALLOWED.every((r) => typeof r.why === "string" && r.why.length >= 20 && typeof r.hosts === "string" && r.hosts.length > 0), "every row names its hosts and why");
  const unlisted = [], over = [], stale = [];
  for (const [f, v] of found) {
    const r = rows.get(f);
    if (!r) { unlisted.push(`${f} (${v.raw.map((c) => `:${c.line} ${c.arg}`).join(", ")}${v.values.length ? `; fetch values at :${v.values.join(", :")}` : ""})`); continue; }
    if (v.raw.length > r.calls || v.values.length > r.values) over.push(`${f} (${v.raw.length} raw calls, ${v.values.length} values; the row says ${r.calls} and ${r.values}: ${v.raw.map((c) => `:${c.line} ${c.arg}`).join(", ")})`);
    else if (v.raw.length < r.calls || v.values.length < r.values) stale.push(`${f} (${v.raw.length} raw calls, ${v.values.length} values; the row says ${r.calls} and ${r.values})`);
  }
  for (const r of ALLOWED) if (!found.has(r.file)) stale.push(`${r.file} (no raw request left)`);
  ok(unlisted.length === 0, `every raw request in src/ is guarded, writes its host, or is in a file the list names (${found.size} files${unlisted.length ? `; not listed:\n    ${unlisted.join("\n    ")}` : ""})`);
  ok(over.length === 0, `no listed file holds more raw requests than its row says${over.length ? `:\n    ${over.join("\n    ")}` : ""}`);
  ok(stale.length === 0, `no row says more than its file holds${stale.length ? `:\n    ${stale.join("\n    ")}` : ""}`);
  ok(guardedCalls >= 10 && literalCalls >= 3, `the scan reads guarded and literal-host calls too (${guardedCalls} guarded, ${literalCalls} with their host written)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
