#!/usr/bin/env node
// A tool marks its own source's failure on its answer (`sourceOutage: true`,
// src/source-outage.js): the source's 5xx or 429, no answer, no connection.
// A request of ours the source refused (a 4xx, a JSON-RPC error answer, a
// body we could not parse) and this server's own limit are never marked.
// Offline: every read here goes to a stubbed fetch. Each converted tool also
// declares the hosts it reads, and each keyless one has the sweep's own
// fixed read (scripts/lib/upstream-outage.js MARKED_SOURCE_READS), the same
// lane or API the tool reads; a keyed lane has none.
import "./lib/offline-stores.js";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isFetchSourceOutage, isReadSourceOutage, markIfSourceOutage, isSourceFailureStatus } from "../src/source-outage.js";
import { upstreamDeadline, upstreamUnreachable, budgetSpentError } from "../src/upstream-deadline.js";
import { toolErrorFields } from "../src/tool-error-fields.js";
import { fxSourceUnavailable, ratesUrl } from "../src/tools/frankfurter.js";
import { wikipediaSuggestions, _setSuggestClockForTest, WIKIPEDIA_OPENSEARCH_URL } from "../src/tools/wikipedia-suggest.js";
import { X402_TOOLS, x402ReadLaneHosts, x402RpcLanes } from "../src/tools/x402-kit.js";
import { CHAIN_READ_HOSTS, X402_READ_HOSTS } from "../src/tools/rpc-read-hosts.js";
import { CHAIN_TOOLS, chainReadLanes, rawRelayLanes, EVENT_LOGS_RPCS } from "../src/tools/chain-kit.js";
import { rpcBatch, tokenRpcLanes, TOKEN_CHAIN_NAMES } from "../src/tools/token-facts.js";
import { readWalletBalances } from "../src/tools/wallet-balances-rpc.js";
import { SANCTIONS_TOOLS, loadSanctions, __resetSanctionsForTests } from "../src/tools/sanctions-kit.js";
import { __resetSdnListForTests, SDN_LIST_DEFAULT_URL } from "../src/ofac-sdn.js";
import { treasuryArchiveUrl } from "../src/tools/us-macro-series.js";
import { CG_DEMO_BASE, CG_API_HOSTS } from "../src/tools/coingecko-endpoint.js";
import { ONCHAIN_IDENTITY_TOOLS, __test as identityTest } from "../src/tools/onchain-identity-kit.js";
import { MARKED_SOURCE_READS, EVM_LANE_URLS, EAS_INDEXER_URLS, RUNNER_SOURCE_READS, upstreamHostsForSlug, declaresUpstreamHosts, keyedMarkedSourceReads } from "./lib/upstream-outage.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? "ok  " : "FAIL"} - ${msg}`); if (!cond) failed++; };
const kit = (f) => readFileSync(join(ROOT, "src", "tools", f), "utf8");

// One stubbed fetch for every read below: `answer(url, init)` returns a
// Response, or throws as a transport failure would.
const realFetch = globalThis.fetch;
let answer = () => { throw new TypeError("fetch failed"); };
globalThis.fetch = async (url, init) => answer(String(url?.url || url), init);
const respond = (status, body, type = "application/json") => () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
const transport = () => () => { throw new TypeError("fetch failed"); };
/** The error `fn` rejects with, or null when it resolves. */
const caught = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const marked = (e) => e?.sourceOutage === true;

try {
  // ---- the helpers
  {
    ok(isSourceFailureStatus(500) && isSourceFailureStatus(503) && isSourceFailureStatus(429) && !isSourceFailureStatus(404) && !isSourceFailureStatus(200), "the source's own statuses are 500 and above and 429");
    ok(isFetchSourceOutage({ statusCode: 502, upstreamStatus: 503 }) && isFetchSourceOutage({ statusCode: 503, upstreamStatus: 429 }) && isFetchSourceOutage({ statusCode: 504, hint: "source-timeout" }) && isFetchSourceOutage({ statusCode: 504, hint: "source-unreachable" }), "the shared fetch helper's 5xx, 429, timeout and connect failure are the source's");
    ok(!isFetchSourceOutage({ statusCode: 422, upstreamStatus: 404 }) && !isFetchSourceOutage({ statusCode: 422, upstreamStatus: 403 }) && !isFetchSourceOutage({ statusCode: 502 }) && !isFetchSourceOutage(new SyntaxError("x")), "control: a 4xx it relays, our parse 502 and a parse error are not");
    ok(isReadSourceOutage(upstreamDeadline("X", "read", 5000)) && isReadSourceOutage(upstreamUnreachable("X", "read", new TypeError("fetch failed"))), "upstreamFetch's deadline and unreachable answers are the source not answering");
    ok(!isReadSourceOutage(budgetSpentError("X", "read", 5000)) && !isReadSourceOutage(upstreamDeadline("X", "read", 5000, { input: { size: 90, max: 100 } })) && !isReadSourceOutage(upstreamUnreachable("X", "read", Object.assign(new Error("x"), { code: "EAI_AGAIN" }))), "control: a read never sent, an input long enough to outlast the limit and our own resolver failing are not");
    const e = markIfSourceOutage(new Error("x"), { statusCode: 502, upstreamStatus: 500 });
    ok(marked(e) && toolErrorFields(Object.assign(e, { statusCode: 502 })).sourceOutage === true, "a marked error answers the field");
  }

  // ---- frankfurter: the ECB rates 503 (fx-dashboard, fx-rate)
  {
    ok(marked(fxSourceUnavailable({ statusCode: 502, upstreamStatus: 503 })) && marked(fxSourceUnavailable({ statusCode: 504, hint: "source-timeout" })), "the ECB rates 503 is marked when the host failed or gave no answer");
    const parse = fxSourceUnavailable(Object.assign(new Error("Upstream returned non-JSON"), { statusCode: 502 }));
    const refused = fxSourceUnavailable({ statusCode: 422, upstreamStatus: 403, message: "refused" });
    ok(parse.statusCode === 503 && !marked(parse) && refused.statusCode === 503 && !marked(refused), "control: an unusable answer or the host refusing us answers the same 503 unmarked");
  }

  // ---- wikipedia-suggest (search-suggest)
  {
    _setSuggestClockForTest();
    answer = respond(503, "busy", "text/plain");
    let e = await caught(() => wikipediaSuggestions("outage one", 5));
    ok(e?.statusCode === 502 && marked(e), `the opensearch API's 5xx is a marked 502 (${e?.message})`);
    answer = respond(429, "slow");
    e = await caught(() => wikipediaSuggestions("outage two", 5));
    ok(e?.statusCode === 503 && marked(e) && !e.capRefusal, "its 429 is a marked busy 503, not our own cap");
    answer = transport();
    e = await caught(() => wikipediaSuggestions("outage three", 5));
    ok(e?.statusCode === 503 && marked(e), "no connection is a marked 503");
    answer = respond(400, { error: "bad" });
    e = await caught(() => wikipediaSuggestions("outage four", 5));
    ok(e?.statusCode === 502 && !marked(e), "control: a 4xx it gave our request is unmarked");
    answer = respond(200, "<html>", "text/html");
    e = await caught(() => wikipediaSuggestions("outage five", 5));
    ok(e?.statusCode === 502 && !marked(e), "control: an unreadable 200 is unmarked");
    answer = respond(200, ["outage six", ["Outage six"], [], []]);
    const titles = await wikipediaSuggestions("outage six", 5);
    ok(Array.isArray(titles) && titles[0] === "Outage six", "control: a 200 answers its titles");
  }

  // ---- x402-kit: the chain-read walk (gas-estimate on Base)
  {
    const gas = X402_TOOLS.find((t) => t.slug === "gas-estimate");
    const lanes = x402RpcLanes("base");
    answer = respond(503, "<html>busy</html>", "text/html");
    let e = await caught(() => gas.handler({ network: "base" }));
    ok(e?.statusCode === 502 && marked(e), `every lane's 5xx is a marked 502 (${lanes.length} lanes)`);
    answer = transport();
    e = await caught(() => gas.handler({ network: "base" }));
    ok(e?.statusCode === 502 && marked(e), "every lane unreachable is a marked 502");
    answer = respond(200, { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "invalid params" } });
    e = await caught(() => gas.handler({ network: "base" }));
    ok(e?.statusCode === 502 && !marked(e), "control: a JSON-RPC error answer to our request is unmarked");
    let n = 0;
    answer = (url) => (n++ % 2 === 0 ? respond(503, "busy", "text/plain")() : respond(400, "bad request", "text/plain")());
    e = await caught(() => gas.handler({ network: "base" }));
    ok(e?.statusCode === 502 && !marked(e), "control: a walk where any lane answered our request with a 4xx is unmarked");
  }

  // ---- chain-kit: the keyless lanes (block-number)
  {
    const blockNumber = CHAIN_TOOLS.find((t) => t.slug === "block-number");
    answer = respond(502, "<html>bad gateway</html>", "text/html");
    let e = await caught(() => blockNumber.handler({ network: "base" }));
    ok(e?.statusCode === 502 && marked(e), `every lane's 5xx is a marked 502 (${e?.message?.slice(0, 80)})`);
    answer = respond(429, { jsonrpc: "2.0", id: 1, error: { code: 429, message: "rate limit" } });
    e = await caught(() => blockNumber.handler({ network: "base" }));
    ok(e?.statusCode === 502 && marked(e), "every lane's 429 is a marked 502");
    answer = respond(200, { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "invalid argument 0" } });
    e = await caught(() => blockNumber.handler({ network: "base" }));
    ok(e?.statusCode === 502 && /Node error/.test(e.message) && !marked(e), "control: a node's own error answer is unmarked");
    answer = respond(200, "<html>ok</html>", "text/html");
    e = await caught(() => blockNumber.handler({ network: "base" }));
    ok(e?.statusCode === 502 && !marked(e), "control: an unreadable 200 is unmarked");
  }

  // ---- token-facts: the batch walk (token-safety, token-risk)
  {
    const state = () => ({ lanes: ["https://base-rpc.publicnode.com"], requests: 0, deadline: Date.now() + 5000 });
    answer = respond(503, "busy", "text/plain");
    let e = await caught(() => rpcBatch(state(), [{ method: "eth_blockNumber", params: [] }], "token reads"));
    ok(e?.statusCode === 502 && marked(e), "a lane's 5xx is a marked 502");
    answer = respond(403, "no", "text/plain");
    e = await caught(() => rpcBatch(state(), [{ method: "eth_blockNumber", params: [] }], "token reads"));
    ok(e?.statusCode === 502 && !marked(e), "control: a lane's 403 is unmarked");
  }

  // ---- wallet-balances: its keyed lane
  {
    const before = process.env.ALCHEMY_API_KEY;
    process.env.ALCHEMY_API_KEY = "test-key-not-real";
    try {
      answer = respond(500, "boom", "text/plain");
      let e = await caught(() => readWalletBalances("0x0000000000000000000000000000000000000001", "base"));
      ok(e?.statusCode === 502 && marked(e), "the keyed lane's 5xx is a marked 502");
      answer = respond(200, { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad" } });
      e = await caught(() => readWalletBalances("0x0000000000000000000000000000000000000001", "base"));
      ok(e?.statusCode === 502 && !marked(e), "control: a refused read is unmarked");
    } finally {
      if (before === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = before;
    }
  }

  // ---- sanctions: the SDN export's host
  {
    const screen = SANCTIONS_TOOLS.find((t) => t.slug === "sanctions-name");
    const loadWith = async (fetchImpl) => { __resetSanctionsForTests(); __resetSdnListForTests(); await loadSanctions({ fetchImpl, force: true }).catch(() => {}); return caught(() => screen.handler({ name: "Gazprom" })); };
    let e = await loadWith(async () => new Response("busy", { status: 503 }));
    ok(e?.statusCode === 503 && marked(e), "a list host's 5xx leaves the refusal marked");
    e = await loadWith(async () => { throw new TypeError("fetch failed"); });
    ok(e?.statusCode === 503 && marked(e), "a list host that cannot be reached leaves it marked");
    e = await loadWith(async () => new Response("gone", { status: 404 }));
    ok(e?.statusCode === 503 && !marked(e), "control: a 404 leaves it unmarked");
    e = await loadWith(async () => new Response("<sdnList></sdnList>", { status: 200, headers: { "content-type": "text/xml" } }));
    ok(e?.statusCode === 503 && !marked(e), "control: a list that parses to nothing leaves it unmarked");
    __resetSanctionsForTests(); __resetSdnListForTests();
  }

  // ---- eas-attestations: the indexer's silence, 5xx and 429 are marked;
  // a 4xx, a GraphQL error answer and a body that is not JSON are not.
  {
    const eas = ONCHAIN_IDENTITY_TOOLS.find((t) => t.slug === "eas-attestations").handler;
    const run = () => caught(() => eas({ address: "0xd8da6bf26964af9d7eed9e03e53415d37aa96045", network: "mainnet", limit: 1 }));
    answer = transport();
    let e = await run();
    ok(e?.statusCode === 503 && marked(e) && toolErrorFields(e).sourceOutage === true, `an indexer that gave no answer is marked, and the answer carries the field (${e?.statusCode} ${e?.message})`);
    answer = respond(503, { error: "down" });
    e = await run();
    ok(e?.statusCode === 502 && marked(e), "the indexer's 503 is marked");
    answer = respond(429, { error: "slow down" });
    e = await run();
    ok(e?.statusCode === 429 && marked(e) && toolErrorFields(e).sourceOutage === undefined, "its 429 is marked, and written as a field only on a 502, 503 or 504");
    answer = respond(400, { error: "bad query" });
    e = await run();
    ok(e?.statusCode === 400 && !marked(e), "control: a 4xx it gave our request is not marked");
    answer = respond(200, { errors: [{ message: "Unknown argument" }] });
    e = await run();
    ok(e?.statusCode === 502 && !marked(e), "control: a GraphQL error answer is not marked");
    answer = respond(200, "<html>ok</html>", "text/html");
    e = await run();
    ok(e?.statusCode === 502 && !marked(e), "control: a body that is not JSON is not marked");
    answer = respond(200, { data: { attestations: [] } });
    e = await run();
    ok(e === null, "control: a healthy indexer answers");
    const ens = ONCHAIN_IDENTITY_TOOLS.find((t) => t.slug === "ens-bulk-resolve").handler;
    answer = transport();
    const r = await caught(() => ens({ addresses: ["0xd8da6bf26964af9d7eed9e03e53415d37aa96045"] }));
    ok(r?.statusCode === 503 && !marked(r), `control: the ENS reads that share the fetch helper are not marked (they declare no runner read) (${r?.statusCode})`);
    ok([...EAS_INDEXER_URLS].sort().join() === Object.values(identityTest.EAS_INDEXERS).sort().join(), "the runner's EAS reads are the indexers the tool reads");
    ok(EAS_INDEXER_URLS.every((u) => MARKED_SOURCE_READS[new URL(u).hostname]?.answers('{"data":{"attestations":[{"id":"0x1"}]}}') && !MARKED_SOURCE_READS[new URL(u).hostname].answers('{"errors":[{"message":"x"}]}')), "an EAS read takes an attestations list and refuses an error answer");
  }

  // ---- the kits a stub cannot reach offline: read from their code
  {
    const crypto = kit("crypto-kit.js");
    ok(/if \(s === 429\) throw markSourceOutage\(/.test(crypto) && /if \(s >= 500\) throw markSourceOutage\(/.test(crypto) && /throw markIfSourceOutage\(e\);/.test(crypto) && /throw bad\(`\$\{host\} HTTP \$\{s\}: /.test(crypto), "crypto-kit marks CoinGecko's 429, 5xx and silence, never the 4xx it relays");
    const macro = kit("macro-kit.js");
    ok(/cause\?\.\[TREASURY_BUDGET_PASSED\] \|\| isFetchSourceOutage\(cause\) \? markSourceOutage\(err\) : err/.test(macro) && /\[TREASURY_BUDGET_PASSED\]: true/.test(macro), "the yield curve 503 is marked for the host's failure or the read's budget, never a held copy past its age");
    const usm = kit("us-macro-series.js");
    const withCause = (usm.match(/throw busy\([^)]*, e\);/g) || []).length;
    ok(withCause === 7 && /const busy = \(what, cause = null\) => markIfSourceOutage\(/.test(usm), `us-macro-series hands every publisher read's own error to its busy answer (${withCause} reads), which marks only the host's failure`);
    ok(/throw busy\(what\);/.test(usm) && /if \(!rows\.length\) throw busy\("The New York Fed Markets Data API"\);/.test(usm), "control: its answers about a file it could not use carry no cause, so are unmarked");
  }

  // ---- every converted tool declares its hosts; each keyless one has the sweep's own read
  {
    const converted = ["search-suggest", "treasury-yield-curve", "treasury-yield-history", "yield-curve-spread", "fx-dashboard", "fx-rate", "sanctions-wallet", "sanctions-name",
      "crypto-price", "crypto-market", "crypto-history", "crypto-trending", "crypto-global", "stablecoin-peg",
      "eth-call", "evm-rpc", "block-number", "chain-info", "block-info", "erc721-owner", "contract-code", "event-logs",
      "usdc-balance", "tx-status", "gas-estimate", "x402-verify", "ens-resolve", "token-safety", "token-risk", "us-macro-series", "wallet-balances", "eas-attestations"];
    const keyed = (h) => /\.g\.alchemy\.com$/.test(h) || h === "pro-api.coingecko.com";
    // Hosts a tool reads that no marked answer of it is about (its check's or its other source's).
    const unmarkedSources = new Set(["api.hyperliquid.xyz", "sourcify.dev", "api.dexscreener.com"]);
    const gaps = [];
    for (const slug of converted) {
      if (!declaresUpstreamHosts(slug)) { gaps.push(`${slug}: declares no hosts`); continue; }
      for (const h of upstreamHostsForSlug(slug)) {
        if (keyed(h) && Object.hasOwn(MARKED_SOURCE_READS, h)) gaps.push(`${slug}: keyed ${h} has a runner read`);
        if (!keyed(h) && !unmarkedSources.has(h) && !Object.hasOwn(MARKED_SOURCE_READS, h)) gaps.push(`${slug}: ${h} has no runner read`);
      }
    }
    ok(gaps.length === 0, `each converted tool declares its hosts, every keyless one with a runner read and no keyed one with any${gaps.length ? `: ${gaps.join("; ")}` : ""}`);
    ok([...upstreamHostsForSlug("wallet-balances")].every(keyed), "wallet-balances reads keyed lanes only, which no keyless read reaches");
    const keyedReads = keyedMarkedSourceReads({ OUTAGE_READ_ALCHEMY_API_KEY: "runnerOwnKey0123456789", OUTAGE_READ_COINGECKO_API_KEY: "runnerOwnKey0123456789" });
    const keyedGaps = converted.flatMap((slug) => [...upstreamHostsForSlug(slug)].filter((h) => keyed(h) && !Object.hasOwn(keyedReads, h)).map((h) => `${slug}: ${h}`));
    ok(keyedGaps.length === 0 && Object.keys(keyedMarkedSourceReads({})).length === 0, `each keyed lane a converted tool declares has a read with the runner's OWN key, and none without one${keyedGaps.length ? `: ${keyedGaps.join("; ")}` : ""}`);
    ok(upstreamHostsForSlug("crypto-price").has("api.hyperliquid.xyz") && CG_API_HOSTS.every((h) => upstreamHostsForSlug("crypto-price").has(h)), "crypto-price's declaration spreads CoinGecko's named hosts beside its check's host");

    // The lane lists are the kits' own.
    const hostsOf = (urls) => urls.map((u) => new URL(u).hostname);
    const withKey = { ALCHEMY_API_KEY: "k" };
    const chainHosts = new Set(["ethereum", "base", "polygon", "arbitrum", "optimism"].flatMap((n) => [...hostsOf(chainReadLanes(n, {})), ...hostsOf(chainReadLanes(n, withKey))]));
    ok([...chainHosts].sort().join() === [...CHAIN_READ_HOSTS].sort().join(), `CHAIN_READ_HOSTS is every lane the named chain reads walk, with and without the key (${chainHosts.size})`);
    const relayHosts = new Set([...hostsOf(rawRelayLanes("eth_call", {})), ...hostsOf(rawRelayLanes("eth_getLogs", {})), ...hostsOf(rawRelayLanes("eth_call", withKey)), ...hostsOf(rawRelayLanes("eth_getLogs", withKey))]);
    ok([...relayHosts].every((h) => upstreamHostsForSlug("eth-call").has(h)) && hostsOf(EVENT_LOGS_RPCS).every((h) => upstreamHostsForSlug("event-logs").has(h)), "the relays declare the lanes they read");
    // Robinhood Chain's keyed lane is written into its list at import, from
    // the key the process starts with (none here).
    const x402Hosts = new Set([...Object.values(x402ReadLaneHosts({})).flat(), ...Object.values(x402ReadLaneHosts(withKey)).flat(), "robinhood-mainnet.g.alchemy.com"]);
    ok([...x402Hosts].sort().join() === [...X402_READ_HOSTS].sort().join(), `X402_READ_HOSTS is every lane the x402 chain reads walk, with and without the key (${x402Hosts.size})`);
    const keyless = new Set([
      ...["ethereum", "base", "polygon", "arbitrum", "optimism"].flatMap((n) => chainReadLanes(n, {})),
      ...["base", "ethereum", "polygon", "arbitrum", "optimism", "celo", "avalanche", "sei", "arc", "robinhood", "monad"].flatMap((n) => x402RpcLanes(n, {})),
      ...TOKEN_CHAIN_NAMES.flatMap((c) => tokenRpcLanes(c, {})),
    ]);
    ok([...keyless].sort().join() === [...EVM_LANE_URLS].sort().join(), `the runner's EVM lane reads are the keyless lanes the tools read (${keyless.size})`);

    // The other reads are the sources the tools read.
    const R = MARKED_SOURCE_READS;
    ok(R["api.frankfurter.dev"].url === ratesUrl({ base: "USD", quotes: ["EUR"] }), "the ECB rates read is the tools' own rates URL");
    ok(R["en.wikipedia.org"].url.startsWith(`${WIKIPEDIA_OPENSEARCH_URL}?action=opensearch&`), "the opensearch read is search-suggest's API");
    ok(R["home.treasury.gov"].url === treasuryArchiveUrl(2021), "the Treasury read is a closed archive file of the tools' own");
    ok(R["api.coingecko.com"].url === `${CG_DEMO_BASE}/ping`, "the CoinGecko read is the keyless host's ping");
    ok(new URL(R["sanctionslistservice.ofac.treas.gov"].url).hostname === new URL(SDN_LIST_DEFAULT_URL).hostname, "the OFAC read is the SDN export's host");
    ok(R["api.bls.gov"].url === RUNNER_SOURCE_READS["api.bls.gov"].url && R["markets.newyorkfed.org"].url === RUNNER_SOURCE_READS["markets.newyorkfed.org"].url, "the BLS and New York Fed reads are the ones the declared-source rule makes");
    ok(R["api.frankfurter.dev"].answers('[{"date":"2026-12-14","base":"USD","quote":"EUR","rate":0.92}]') && !R["api.frankfurter.dev"].answers("[]"), "an answers rule takes the source's answer and refuses an empty one");
    ok(R["home.treasury.gov"].answers('date,"1 Mo"\n12/29/2023,5.6') && R["home.treasury.gov"].answers('Date,"1 Mo"\n') && !R["home.treasury.gov"].answers("<!DOCTYPE html>"), "the Treasury rule takes a CSV either header case and refuses a web page");
  }
} finally {
  globalThis.fetch = realFetch;
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
