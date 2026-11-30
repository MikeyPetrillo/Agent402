// Chain RPC terms (src/rpc-terms.js): this server's payment verification,
// settlement proofs, refunds, revenue reads and ops scripts are commercial
// use, so no code default names a public endpoint whose terms limit it to
// personal or non-commercial use.
//   - a scan of the shipped code and the ops scripts finds no URL on a
//     NON_COMMERCIAL_RPC_HOSTS host (a test fixture and one guide page that
//     shows a chain's own published endpoint to a reader are the exceptions);
//   - every reader's default lane list holds only permitted endpoints;
//   - each settlement chain keeps at least two permitted lanes with the keyed
//     lane configured, and Monad and Sei keep two on operators whose terms
//     are cited in PERMITTED_RPC_SOURCES, so a change that drops a lane shows
//     up as a failure;
//   - with ALCHEMY_API_KEY set (the hosted service), no paid tool's answer is
//     read from a PublicNode host (PAID_ANSWER_RPC_BASIS): every kit's lane
//     list leaves it out, a stubbed walk over every lane of each kit's tools
//     never asks one, and a tool file that names a PublicNode endpoint routes
//     its lanes through answerRpcLanes (or the stock tools' keyed-only lanes).
//
//   node scripts/test-rpc-host-terms.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { escapeRegex } from "../src/tools/safe-regex.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const root = new URL("../", import.meta.url);

const T = await import("../src/rpc-terms.js");
ok(T.NON_COMMERCIAL_RPC_HOSTS.length >= 6 && T.NON_COMMERCIAL_RPC_HOSTS.every((h) => /^[a-z0-9.-]+$/.test(h)), `the barred hosts are listed by name (${T.NON_COMMERCIAL_RPC_HOSTS.length})`);
ok(T.isNonCommercialRpc("https://api.mainnet-beta.solana.com") && T.isNonCommercialRpc("https://mainnet.optimism.io/") && !T.isNonCommercialRpc("https://optimism-rpc.publicnode.com") && !T.isNonCommercialRpc("not a url"), "the host check reads a URL's host");

// ---- 1. no code default names a barred host ---------------------------------
{
  const DIRS = ["src", "scripts", "mcp", "client", "tollbooth", "workers", "services", "facilitator", "adapters", "openclaw", "start.js"];
  const files = execFileSync("git", ["ls-files", "--", ...DIRS], { cwd: root, encoding: "utf8" }).split("\n")
    .filter((f) => /\.(m?js|cjs|ts|json|sh|ya?ml)$/.test(f) && !/(^|\/)node_modules\//.test(f));
  // Exceptions, each with its reason:
  const EXCUSED = new Map([
    // A suite's fixture string, read by nothing at run time.
    ...files.filter((f) => /^scripts\/test-[^/]+\.js$/.test(f)).map((f) => [f, "test fixture"]),
    // The Robinhood Chain guide shows a reader the chain's own published endpoint; the server never reads it.
    ["src/guides.js", "a guide page quoting the chain's published endpoint to a reader"],
  ]);
  const re = new RegExp(`https?://(?:${T.NON_COMMERCIAL_RPC_HOSTS.map(escapeRegex).join("|")})(?![a-z0-9.-])`, "i");
  const found = [];
  let scanned = 0;
  for (const f of files) {
    if (EXCUSED.has(f)) continue;
    let text;
    try { text = readFileSync(new URL(f, root), "utf8"); } catch { continue; }
    scanned++;
    const lines = text.split("\n");
    lines.forEach((line, i) => { if (re.test(line)) found.push(`${f}:${i + 1}`); });
  }
  ok(scanned > 500, `the scan reads the shipped code and the ops scripts (${scanned} files)`);
  ok(found.length === 0, `no code default names an endpoint whose terms bar commercial use (${found.slice(0, 8).join(", ") || "none"}; fix: use src/rpc-terms.js's permitted lanes)`);
  ok(re.test('const RPC = "https://api.mainnet-beta.solana.com";') && !re.test('"https://solana-rpc.publicnode.com"'), "CONTROL: the scan pattern catches a barred default and passes a permitted one");
}

// ---- 2. every reader's default lanes are permitted --------------------------
{
  const env = { ALCHEMY_API_KEY: "k" };
  const { EVM_RPCS, evmRpcFor, evmRpcLanesFor } = await import("../src/evm-rpcs.js");
  const { EVM_LOGS_PUBLICS } = await import("../src/evm-logs-rpc.js");
  const { SOLANA_RPCS: VERIFY_SOLANA } = await import("../src/payment-verify.js");
  const { SOLANA_RPCS: HISTORY_SOLANA, solanaHistoryLanes } = await import("../src/solana-history-rpc.js");
  const lists = [
    ["EVM_RPCS", Object.values(EVM_RPCS)],
    ["EVM_LOGS_PUBLICS", Object.values(EVM_LOGS_PUBLICS).flat().map((l) => l.url)],
    ["payment-verify SOLANA_RPCS", VERIFY_SOLANA],
    ["solana-history SOLANA_RPCS", HISTORY_SOLANA],
    ["solana history lanes", solanaHistoryLanes({}).map((l) => l.url)],
    ["solana defaults", T.defaultSolanaRpcs(env)],
  ];
  for (const [name, urls] of lists) ok(urls.every((u) => !T.isNonCommercialRpc(u)), `${name}: every default lane is permitted (${urls.filter((u) => T.isNonCommercialRpc(u)).join(", ") || "all"})`);
  const live = readFileSync(new URL("src/revenue-live.js", root), "utf8");
  ok(!T.NON_COMMERCIAL_RPC_HOSTS.some((h) => live.includes(`//${h}`)), "the revenue reader names no barred endpoint");

  // ---- 3. lanes per settlement chain ---------------------------------------
  const chains = [...new Set([...Object.keys(EVM_RPCS), ...Object.keys(T.ALCHEMY_NETWORKS)])];
  const counts = Object.fromEntries(chains.map((n) => [n, evmRpcLanesFor(n, env).length]));
  const single = chains.filter((n) => counts[n] < 2).sort();
  ok(single.length === 0, `every settlement chain keeps two permitted lanes with the keyed lane set (one lane: ${single.join(", ") || "none"})`);
  // Monad and Sei each keep two lanes whose operators' terms are cited in
  // PERMITTED_RPC_SOURCES (Sei's own default publishes no terms, so it is not
  // counted toward the two).
  for (const [n, name] of [["eip155:143", "Monad"], ["eip155:1329", "Sei"]]) {
    const cited = evmRpcLanesFor(n, env).filter((u) => T.permittedRpcSource(u));
    ok(cited.length >= 2, `${name}: at least two lanes on a cited permitted source (${cited.map((u) => new URL(u).hostname).join(", ")})`);
  }
  ok(T.PERMITTED_RPC_SOURCES.every((s) => /^https:\/\//.test(s.terms) && s.clause.length > 20 && /^\d{4}-\d{2}-\d{2}$/.test(s.read) && !T.NON_COMMERCIAL_RPC_HOSTS.some((h) => s.hosts.test(h))), "every permitted source names its terms, clause and read date, and matches no barred host");
  ok(!T.permittedRpcSource("https://rpc.monad.xyz") && !T.permittedRpcSource("https://evil-publicnode.com.example") && T.permittedRpcSource("https://sei-evm-rpc.publicnode.com"), "CONTROL: the permitted-source check reads the host, not a substring");
  ok(chains.every((n) => counts[n] >= 1 && evmRpcLanesFor(n, env).every((u) => !T.isNonCommercialRpc(u))), "every chain has at least one lane, all permitted");
  ok(evmRpcFor("eip155:143", env) === "https://monad-mainnet.g.alchemy.com/v2/k" && evmRpcFor("eip155:143", {}) === T.ONFINALITY_RPCS.monad, "Monad reads the keyed lane first, and with no key its cited backup");
  ok(evmRpcFor("eip155:1329", env) === "https://evm-rpc.sei-apis.com" && evmRpcLanesFor("eip155:1329", env).some((u) => u === "https://sei-mainnet.g.alchemy.com/v2/k") && evmRpcLanesFor("eip155:1329", {}).some((u) => u === T.PUBLICNODE_RPCS.sei), "Sei keeps its default first, with the keyed lane and PublicNode behind it");
  ok(evmRpcFor("eip155:999999", env) === null, "a chain with no lane has none (refused loudly, never a guessed endpoint)");
  ok(evmRpcFor("eip155:10", {}) === T.PUBLICNODE_RPCS.optimism && evmRpcFor("eip155:4663", {}) === T.PUBLICNODE_RPCS.robinhood && evmRpcFor("eip155:43114", {}) === T.PUBLICNODE_RPCS.avalanche, "OP Mainnet, Robinhood Chain and Avalanche read PublicNode by default");
  ok(evmRpcFor("eip155:10", { EVM_RPC_10: "https://op.example/rpc" }) === "https://op.example/rpc", "an operator override still wins");
  ok(T.defaultSolanaRpcs(env).length >= 2 && T.defaultSolanaRpcs({}).length === 1, "Solana: the keyed lane and PublicNode with the key set, PublicNode alone without it");
}

// ---- 4. paid answers never read PublicNode with the keyed lane set ----------
{
  const KEY = { ALCHEMY_API_KEY: "k" };
  const pn = (u) => T.isPublicNodeRpc?.(u) ?? /(^|\.)publicnode\.com$/i.test(new URL(u).hostname);
  ok(typeof T.answerRpcLanes === "function" && typeof T.isPublicNodeRpc === "function", "rpc-terms exports answerRpcLanes and isPublicNodeRpc");
  ok(T.isPublicNodeRpc?.("https://base-rpc.publicnode.com") && !T.isPublicNodeRpc?.("https://evil-publicnode.com.example") && T.isPublicNodeRpc?.("not a url"), "CONTROL: the PublicNode check reads the host, and an unparsable lane counts as one");
  ok(/standalone product/.test(T.PAID_ANSWER_RPC_BASIS?.public?.clause || "") && /^\d{4}-\d{2}-\d{2}$/.test(T.PAID_ANSWER_RPC_BASIS?.chainOwn?.read || ""), "the basis names PublicNode's resale clause and the chain-own endpoints' read date");
  {
    const own = T.PAID_ANSWER_RPC_BASIS?.chainOwn || {};
    ok(["mainnet.base.org", "arb1.arbitrum.io", "bsc-dataseed", "rpc.gnosischain.com"].every((h) => own.operator.includes(h)) && /docs\.base\.org/.test(own.terms) && /docs\.arbitrum\.io/.test(own.terms) && /not suitable for production apps/.test(own.clause) && /low-volume reads/.test(own.clause),
      "the chain-own basis records Base's and Arbitrum's endpoints, the pages and their words, beside BNB and Gnosis");
    const w = T.PAID_ANSWER_RPC_BASIS?.walletTools || {};
    ok(JSON.stringify(w.tools) === '["wallet-positions","wallet-pnl"]' && /2\.2\(ix\)/.test(w.clause || "") && /compete with the Services/.test(w.clause) && /not cleared for resale/.test(w.clause) && /^\d{4}-\d{2}-\d{2}$/.test(w.read || ""),
      "the basis records the wallet tools' own reading of 2.2(ix) and that they stay off third-party marketplaces");
  }
  const CK = await import("../src/tools/chain-kit.js");
  const TF = await import("../src/tools/token-facts.js");
  const XK = await import("../src/tools/x402-kit.js");
  const BK = await import("../src/tools/b20-kit.js");
  const AK = await import("../src/tools/attest-kit.js");
  const { keyedOnlyRpcLanesFor } = await import("../src/evm-rpcs.js");
  const lists = [];
  const fn = (f, name) => (typeof f === "function" ? f : (() => { ok(false, `${name} is exported`); return () => []; })());
  for (const n of Object.keys(CK.PUBLIC_RPCS)) lists.push([`chain-kit ${n}`, (e) => fn(CK.chainReadLanes, "chainReadLanes")(n, e)]);
  lists.push(["chain-kit event-logs", (e) => fn(CK.chainReadLanes, "chainReadLanes")("base", e, { urls: CK.EVENT_LOGS_RPCS, keyed: CK.EVENT_LOGS_KEYED })]);
  for (const m of ["eth_blockNumber", "eth_getStorageAt", "eth_getLogs"]) lists.push([`raw relay ${m}`, (e) => fn(CK.rawRelayLanes, "rawRelayLanes")(m, e)]);
  for (const c of TF.TOKEN_CHAIN_NAMES) lists.push([`token-facts ${c}`, (e) => TF.tokenRpcLanes(c, e)]);
  for (const c of Object.keys(XK.x402ReadLaneHosts())) lists.push([`x402-kit ${c}`, (e) => fn(XK.x402RpcLanes, "x402RpcLanes")(c, e)]);
  lists.push(["b20-kit base", (e) => fn(BK.b20BaseRpcs, "b20BaseRpcs")(e)]);
  lists.push(["attest-kit base", (e) => fn(AK.attestBaseRpcs, "attestBaseRpcs")(e)]);
  lists.push(["stock-token robinhood", (e) => keyedOnlyRpcLanesFor("eip155:4663", e)]);
  for (const [name, lanes] of lists) {
    const keyed = lanes(KEY);
    ok(keyed.every((u) => !pn(u)), `${name}: no PublicNode lane with the keyed lane set (${keyed.filter(pn).join(", ") || keyed.map((u) => new URL(u).hostname).join(", ") || "none"})`);
  }
  // Every chain a paid read serves keeps a lane with the key set (Monad's x402
  // reads refuse by design; Robinhood's keyed lane is built at import).
  const empty = lists.filter(([name, lanes]) => !/x402-kit (monad|robinhood)/.test(name) && lanes(KEY).length === 0).map(([n]) => n);
  ok(empty.length === 0, `every paid chain read keeps a lane with the key set (none: ${empty.join(", ") || "none"})`);
  ok(TF.tokenRpcLanes("bsc", KEY)[0] === T.CHAIN_OWN_RPCS?.bsc && TF.tokenRpcLanes("gnosis", KEY)[0] === T.CHAIN_OWN_RPCS?.gnosis, "BNB Smart Chain and Gnosis read the chain's own endpoint first with the key set");
  // Raw relays pass the node's reply through: never the keyed lane, and with
  // the key set never PublicNode, so they read the chain's own endpoint alone.
  for (const m of ["eth_blockNumber", "eth_getStorageAt", "eth_getLogs"]) {
    const keyed = fn(CK.rawRelayLanes, "rawRelayLanes")(m, KEY);
    ok(keyed.length === 1 && keyed[0] === "https://mainnet.base.org", `raw relay ${m}: Base's own endpoint alone with the key set (${keyed.join(", ")})`);
    ok(fn(CK.rawRelayLanes, "rawRelayLanes")(m, {}).every((u) => !/alchemy/.test(u)), `raw relay ${m}: never the keyed lane with no key either`);
  }
  ok(T.PAID_ANSWER_RPC_BASIS?.keyed?.read && /2\.2\(v\)/.test(T.PAID_ANSWER_RPC_BASIS.keyed.clause) && /raw relay/.test(T.PAID_ANSWER_RPC_BASIS.keyed.clause), "the basis records the Alchemy reading and why raw relays stay off the keyed lane");
  ok(TF.tokenRpcLanes("base", {}).some(pn) && CK.PUBLIC_RPCS.ethereum.some(pn), "CONTROL: with no key the PublicNode lanes are still in the lists (so the keyed check is not vacuous)");

  // A stubbed walk: every RPC request is refused as a rate limit, so each
  // tool walks every lane it has; no request may reach a PublicNode host.
  const { TOKEN_SAFETY_TOOLS } = await import("../src/tools/token-safety-kit.js");
  const tool = (arr, slug) => arr.find((t) => t.slug === slug).handler;
  const drives = [
    ...Object.keys(CK.PUBLIC_RPCS).map((n) => [`block-number ${n}`, () => tool(CK.CHAIN_TOOLS, "block-number")({ network: n })]),
    ["event-logs", () => tool(CK.CHAIN_TOOLS, "event-logs")({ address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" })],
    ["eth-call getLogs", () => tool(CK.CHAIN_TOOLS, "eth-call")({ method: "eth_getLogs", params: [{}] })],
    ["evm-rpc", () => tool(CK.CHAIN_TOOLS, "evm-rpc")({ method: "eth_blockNumber" })],
    ["chain-storage", async () => (await import("../src/tools/chain-rpc-kit.js")).CHAIN_RPC_TOOLS.find((t) => t.slug === "chain-storage").handler({ address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", slot: "0" })],
    ...TF.TOKEN_CHAIN_NAMES.map((c) => [`token-safety ${c}`, () => tool(TOKEN_SAFETY_TOOLS, "token-safety")({ address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", chain: c })]),
    ...["base", "polygon", "arbitrum", "optimism", "ethereum", "celo", "avalanche", "sei", "arc"].map((n) => [`gas-estimate ${n}`, () => tool(XK.X402_TOOLS, "gas-estimate")({ network: n })]),
    ["b20-token-info", () => tool(BK.B20_TOOLS, "b20-token-info")({ address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" })],
  ];
  const walk = async (env) => {
    const saved = process.env.ALCHEMY_API_KEY;
    if (env.ALCHEMY_API_KEY) process.env.ALCHEMY_API_KEY = env.ALCHEMY_API_KEY; else delete process.env.ALCHEMY_API_KEY;
    const realFetch = globalThis.fetch;
    const hosts = new Map();
    let current = "";
    globalThis.fetch = async (url, init) => {
      const host = new URL(String(url?.url || url)).hostname;
      if (!hosts.has(current)) hosts.set(current, new Set());
      hosts.get(current).add(host);
      if (/dexscreener|sourcify/.test(host)) return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      const body = (() => { try { return JSON.parse(String(init?.body || "")); } catch { return null; } })();
      const refuse = (b) => ({ jsonrpc: "2.0", id: b?.id ?? 1, error: { code: 429, message: "rate limit" } });
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(refuse) : refuse(body)), { status: 429, headers: { "content-type": "application/json" } });
    };
    try {
      for (const [name, run] of drives) { current = name; await run().catch(() => null); }
    } finally {
      globalThis.fetch = realFetch;
      if (saved === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = saved;
    }
    return hosts;
  };
  const keyedHosts = await walk(KEY);
  for (const [name] of drives) {
    const asked = [...(keyedHosts.get(name) || [])];
    ok(asked.length > 0 && asked.every((h) => !/(^|\.)publicnode\.com$/.test(h)), `${name}: a walk over every lane with the key set asks no PublicNode host (asked ${asked.join(", ") || "nothing"})`);
  }
  for (const name of ["eth-call getLogs", "evm-rpc", "chain-storage"]) {
    const asked = [...(keyedHosts.get(name) || [])];
    ok(asked.length > 0 && asked.every((h) => h === "mainnet.base.org"), `${name}: a raw relay asks Base's own endpoint only with the key set, never the keyed lane (asked ${asked.join(", ") || "nothing"})`);
  }
  // eth-call's eth_getLogs refused by Base's own endpoint on a keyed server:
  // a not-charged 503 with Retry-After, never another lane.
  {
    const saved = process.env.ALCHEMY_API_KEY; process.env.ALCHEMY_API_KEY = "k";
    const realFetch = globalThis.fetch; const asked = [];
    globalThis.fetch = async (url) => { asked.push(new URL(String(url)).hostname); return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32011, message: "request limit reached" } }), { status: 200, headers: { "content-type": "application/json" } }); };
    let e = null;
    try { await tool(CK.CHAIN_TOOLS, "eth-call")({ method: "eth_getLogs", params: [{ address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }] }); } catch (x) { e = x; }
    finally { globalThis.fetch = realFetch; if (saved === undefined) delete process.env.ALCHEMY_API_KEY; else process.env.ALCHEMY_API_KEY = saved; }
    ok(e?.statusCode === 503 && Number.isInteger(e.retryAfter) && e.retryAfter > 0 && /event-logs/.test(e.message) && asked.every((h) => h === "mainnet.base.org"), `eth-call eth_getLogs refused at Base's endpoint: 503 with Retry-After, no other lane (${e?.statusCode} ${e?.retryAfter} asked ${asked.join(", ")})`);
  }
  const keyless = await walk({});
  ok([...(keyless.get("block-number ethereum") || [])].some((h) => /publicnode\.com$/.test(h)) && [...(keyless.get("token-safety ethereum") || [])].some((h) => /publicnode\.com$/.test(h)), "CONTROL: the same walk with no key reaches PublicNode (the stub sees every lane)");

  // A tool file that names a PublicNode endpoint routes its lanes through the
  // answer-lane rule, so a new kit cannot add one around it.
  const toolFiles = execFileSync("git", ["ls-files", "--", "src/tools"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => /\.js$/.test(f));
  const codeOf = (f) => readFileSync(new URL(f, root), "utf8").replace(/upstreamHosts:\s*\[[^\]]*\]/g, "");
  const naming = toolFiles.filter((f) => /https:\/\/[a-z0-9.-]*publicnode\.com|PUBLICNODE_RPCS/.test(codeOf(f)));
  // Routed = the rule's function is imported AND called (a comment naming it is not enough).
  const ROUTERS = ["answerRpcLanes", "keyedOnlyRpcLanesFor", "chainReadLanes"];
  const routed = (text) => ROUTERS.some((n) => new RegExp(`import\\s*\\{[^}]*\\b${n}\\b[^}]*\\}\\s*from`).test(text) && new RegExp(`\\b${n}\\(`).test(text.replace(/^\s*(\/\/|\*).*$/gm, "")));
  const unrouted = naming.filter((f) => !routed(codeOf(f)));
  ok(!routed('// see answerRpcLanes(urls)\nconst x = 1;') && routed('import { answerRpcLanes } from "../rpc-terms.js";\nconst l = answerRpcLanes([], "eip155:1");'), "CONTROL: a comment naming the rule is not routing; an import and a call is");
  ok(naming.length >= 4 && unrouted.length === 0, `every tool file naming a PublicNode endpoint routes it through the answer-lane rule (${naming.length} files; unrouted: ${unrouted.join(", ") || "none"})`);
}

console.log(`\ntest-rpc-host-terms: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
