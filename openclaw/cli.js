#!/usr/bin/env node
// agent402-model-provider <command>
//   setup [--credits-key a402_...] [--write]   store the key, print (or merge) the openclaw.json block
//   proxy [--port N] [--upstream URL]          run the local proxy on its own (no OpenClaw needed;
//                                              serves the OpenAI wire and Anthropic POST /v1/messages)
//   start [--port N] [--max-per-call USD] [--daily-limit USD] [--no-wallet]
//                                              the coding-agent path: on first run generate a
//                                              spending wallet (0600, in the config directory),
//                                              print the address to fund and the caps, then run
//                                              the proxy (OpenAI chat, Responses and Messages wires)
//   doctor                                     show what is configured and whether the gateway answers
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync, realpathSync, renameSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { STATE_DIR, CREDITS_KEY_FILE, WALLET_KEY_FILE, CONFIG_WALLET_KEY_FILE, SPEND_FILE, resolveCreditsKey, resolveWalletKey, resolvePayFetch, createWalletFile, maxPerCallUsd, maxPerCallProblem, dailyLimitUsd, dailyLimitProblem, DEFAULT_DAILY_LIMIT_USD, USDC_BASE, DEFAULT_BASE_RPC, uptoReady } from "./index.js";
import { startProxy, loadRoutes, DEFAULT_UPSTREAM, DEFAULT_MODEL_ALIAS } from "./proxy.js";
import { capValue } from "./spend.js";
import { providerModelsConfig, stripTrailingSlashes, defaultPrimary, AUTO_ID, OPENCLAW_MIN_INPUT_CHARS } from "./models.js";
import { DEFAULT_PORT, PLUGIN_ID, PROVIDER_ID } from "./provider.js";

const args = process.argv.slice(2);
const cmd = args[0] || "help";
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const has = (k) => args.includes(k);
const out = (s) => process.stdout.write(s + "\n");

/** The provider block for openclaw.json (JSON, so it can be merged; OpenClaw reads JSON5 which is a superset). */
export function configBlock({ port = DEFAULT_PORT, routes }) {
  const primary = defaultPrimary(routes);
  return {
    agents: { defaults: { model: { primary: `${PROVIDER_ID}/${primary ? primary.id : AUTO_ID}` } } },
    models: { providers: { [PROVIDER_ID]: { ...providerModelsConfig(`http://127.0.0.1:${port}`, routes), timeoutSeconds: 120 } } },
  };
}

function mergeInto(target, block, { port = DEFAULT_PORT } = {}) {
  const t = target && typeof target === "object" ? target : {};
  t.agents = t.agents || {}; t.agents.defaults = t.agents.defaults || {};
  t.agents.defaults.model = { ...(t.agents.defaults.model || {}), primary: block.agents.defaults.model.primary };
  t.models = t.models || {}; t.models.providers = t.models.providers || {};
  t.models.providers[PROVIDER_ID] = block.models.providers[PROVIDER_ID];
  // The plugin service reads ITS port from plugins.entries.<id>.config, not from
  // the provider baseUrl - a --port that only moved the baseUrl left the proxy
  // on 8412 and OpenClaw dialing a port nobody listened on (real-install test).
  if (port !== DEFAULT_PORT) {
    t.plugins = t.plugins || {}; t.plugins.entries = t.plugins.entries || {};
    t.plugins.entries[PLUGIN_ID] = { ...(t.plugins.entries[PLUGIN_ID] || {}), config: { ...(t.plugins.entries[PLUGIN_ID]?.config || {}), port } };
  }
  return t;
}

// Mint a fresh EVM wallet into WALLET_KEY_FILE (0600). Needs viem (an optional
// peer, same as x402 payment itself); returns null when it is not installed so
// setup can fall back to the card path instead of failing.
async function generateWallet() {
  try { return await createWalletFile(WALLET_KEY_FILE()); } catch { return null; }
}

// The cap flags, read strictly: a flag that does not parse is an error, so a
// typo never runs the proxy without the cap its user meant to set.
function capFlags() {
  const cfg = {};
  for (const [flag, key] of [["--max-per-call", "maxPerCallUsd"], ["--daily-limit", "dailyLimitUsd"]]) {
    if (!has(flag)) continue;
    const v = opt(flag);
    try { if (v == null || v.startsWith("--")) throw new TypeError("missing value"); capValue(v); } catch (e) { return { error: `${flag} takes a USD amount, 0 or "off" (${e.message})` }; }
    cfg[key] = v;
  }
  return { cfg };
}
const usd = (n) => (Number.isFinite(n) ? `$${n}` : "off");

async function main() {
  if (cmd === "help" || has("--help")) {
    out("agent402-model-provider setup [--credits-key a402_...|-] [--no-wallet] [--write] [--flat] | start [--port N] [--max-per-call USD] [--daily-limit USD] [--no-wallet] [--flat] | proxy [--port N] [--upstream URL] [--flat] [--max-per-call USD] [--daily-limit USD] | wallet [--rpc URL] | doctor | permit2-approve [--rpc URL]");
    return 0;
  }
  const upstream = stripTrailingSlashes(opt("--upstream") || process.env.AGENT402_UPSTREAM || DEFAULT_UPSTREAM);
  // --port 0 asks for an ephemeral port (the proxy prints the one it got).
  const portOpt = opt("--port");
  const port = portOpt != null && /^\d{1,5}$/.test(portOpt) && Number(portOpt) <= 65535 && (Number(portOpt) > 0 || cmd === "proxy" || cmd === "start") ? Number(portOpt) : DEFAULT_PORT;
  // Pricing: metered by default (explicit models pay a per-request quote, from
  // $0.001); --flat (or AGENT402_PRICING=flat) keeps every model on its flat tier.
  const pricing = has("--flat") || String(process.env.AGENT402_PRICING || "").toLowerCase() === "flat" ? "flat" : "metered";

  if (cmd === "setup") {
    // The key may arrive on argv (lands in shell history), via AGENT402_CREDITS_KEY,
    // or on stdin with `--credits-key -` (the form the docs recommend).
    let key = (opt("--credits-key") || "").trim();
    if (key === "-") key = readFileSync(0, "utf8").trim();
    if (!key && process.env.AGENT402_CREDITS_KEY && !has("--no-env")) key = process.env.AGENT402_CREDITS_KEY.trim();
    if (key) {
      if (!/^a402_[A-Za-z0-9_-]{16,80}$/.test(key)) { console.error("that does not look like an Agent402 credits key (a402_...)"); return 2; }
      mkdirSync(STATE_DIR(), { recursive: true });
      writeFileSync(CREDITS_KEY_FILE(), key + "\n", { mode: 0o600 });
      try { chmodSync(CREDITS_KEY_FILE(), 0o600); } catch { /* best effort */ }
      out(`stored credits key at ${CREDITS_KEY_FILE()} (0600)`);
    } else if (!resolveCreditsKey() && !resolveWalletKey()) {
      // No payment method at all: mint a wallet right here, print the address,
      // and the user funds it with USDC on Base. Same first-run shape as a
      // per-token router that prints a wallet at install; the card path
      // (credits key) stays available. --no-wallet keeps the old behaviour.
      if (has("--no-wallet")) {
        out(`no payment method yet: set AGENT402_WALLET_KEY, rerun without --no-wallet to generate a wallet, or rerun with --credits-key a402_... if you hold a credits key`);
      } else {
        const w = await generateWallet();
        if (w) {
          out(`no credits key found, so a wallet was generated for you:`);
          out(`  address: ${w.address}`);
          out(`  key:     ${WALLET_KEY_FILE()} (0600; back it up, it is the only copy)`);
          out(`fund it with USDC on Base (any amount; a call costs from $0.001), then every call is paid from it over x402.`);
          out(`optional: \`agent402-model-provider permit2-approve\` once (needs a little ETH on Base for gas) to pay actual usage plus the per-request fixed part instead of the per-request quote.`);
          out(`holding a credits key? rerun with --credits-key a402_... instead`);
        } else {
          out(`no payment method yet: install viem + @x402/fetch + @x402/evm and rerun to generate a wallet, set AGENT402_WALLET_KEY, or rerun with --credits-key a402_... if you hold a credits key`);
        }
      }
    }
    let routes;
    try { routes = await loadRoutes(upstream, fetch, { pricing }); } catch (e) { console.error(`could not read ${upstream}/v1/models: ${e?.message || e}`); return 2; }
    const block = configBlock({ port, routes });
    const primary = block.agents.defaults.model.primary;
    if (primary === `${PROVIDER_ID}/${AUTO_ID}`) {
      console.error(`WARNING: no model in this catalog (${pricing} pricing) accepts the ~${Math.round(OPENCLAW_MIN_INPUT_CHARS / 1000)}k chars OpenClaw sends before your first word; primary falls back to ${primary}, which will answer "Context overflow" on every turn. Rerun without --flat to use the metered route.`);
    }
    const cfgPath = join(process.env.AGENT402_OPENCLAW_HOME || join(homedir(), ".openclaw"), "openclaw.json");
    if (has("--write")) {
      let existing = {};
      if (existsSync(cfgPath)) {
        try { existing = JSON.parse(readFileSync(cfgPath, "utf8")); }
        catch { console.error(`${cfgPath} is not plain JSON (JSON5 comments?); not touching it. Merge this block by hand:`); out(JSON.stringify(block, null, 2)); return 2; }
      }
      mkdirSync(join(cfgPath, ".."), { recursive: true });
      // Preserve the file's mode (openclaw.json holds other providers' keys and
      // is often 0600); a fresh file is created 0600. Never loosen it.
      let mode = 0o600;
      try { if (existsSync(cfgPath)) mode = statSync(cfgPath).mode & 0o777; } catch { /* keep 0600 */ }
      const tmp = `${cfgPath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(mergeInto(existing, block, { port }), null, 2) + "\n", { mode });
      try { chmodSync(tmp, mode); } catch { /* best effort */ }
      renameSync(tmp, cfgPath);
      out(`wrote provider "${PROVIDER_ID}" + primary model ${primary} into ${cfgPath}; run: openclaw gateway restart`);
    } else {
      out(`add to ${cfgPath} (or rerun with --write):`);
      out(JSON.stringify(block, null, 2));
    }
    return 0;
  }

  if (cmd === "proxy" || cmd === "start") {
    const flags = capFlags();
    if (flags.error) { console.error(flags.error); return 2; }
    const cfg = flags.cfg;
    const log = (m) => console.error(m);
    for (const problem of [maxPerCallProblem(cfg), dailyLimitProblem(cfg)]) if (problem) log(problem);
    const creditsKey = resolveCreditsKey();
    if (cmd === "start" && !creditsKey && !resolveWalletKey()) {
      // First run: a fresh spending key made here, never one asked for.
      if (has("--no-wallet")) {
        console.error("no payment method: rerun without --no-wallet to generate a spending wallet, or set AGENT402_CREDITS_KEY to a credits key you hold");
        return 2;
      }
      let w = null;
      try { w = await createWalletFile(CONFIG_WALLET_KEY_FILE()); } catch (e) { console.error(`could not write ${CONFIG_WALLET_KEY_FILE()}: ${e?.message || e}`); return 2; }
      if (!w) { console.error("generating a wallet needs the wallet packages: npm i agent402-model-provider @x402/fetch @x402/evm viem, then rerun"); return 2; }
      out("A new spending wallet was generated on this machine for the proxy:");
      out(`  address: ${w.address}`);
      out(`  key:     ${w.file} (file mode 0600; the only copy, back it up)`);
      out(`Fund it with a small USDC balance on Base (eip155:8453); each model call is paid from it over x402.`);
    }
    const payFetch = creditsKey ? null : await resolvePayFetch(cfg, log);
    if (cmd === "start" && !creditsKey && !payFetch) {
      console.error("the wallet cannot pay yet: install the wallet packages beside this one (npm i agent402-model-provider @x402/fetch @x402/evm viem) and rerun");
      return 2;
    }
    const perCall = maxPerCallUsd(cfg);
    const daily = dailyLimitUsd(cfg, cmd === "start" ? DEFAULT_DAILY_LIMIT_USD : Infinity);
    const p = await startProxy({ upstream, creditsKey, payFetch, port, pricing, log, maxPerCallUsd: perCall, dailyLimitUsd: daily, spendFile: Number.isFinite(daily) ? SPEND_FILE() : null });
    if (p.mode === "x402") {
      out(`spending cap: ${usd(perCall)} per call and ${usd(daily)} per UTC day, on the amount the wallet signs (today so far: $${p.signedTodayUsd()}). Set them with --max-per-call and --daily-limit (USD; 0 or off removes one).`);
      if (payFetch.walletAddress) out(`paying from ${payFetch.walletAddress} (USDC on Base)`);
    }
    if (cmd === "start") {
      const d = p.defaultModel();
      out(`OpenAI-compatible base URL (chat completions and Responses): ${p.baseUrl}/v1`);
      out(`Anthropic Messages base URL: ${p.baseUrl}`);
      if (d) out(`model "${DEFAULT_MODEL_ALIAS}" is ${d}; any id from ${p.baseUrl}/v1/models works`);
      out(`setup for each coding agent: ${upstream}/integrations`);
    } else {
      out(`${p.baseUrl}/v1 (${p.mode}, ${p.pricing} pricing)`);
    }
    await new Promise(() => {}); // run until killed
  }

  // One-time USDC -> Permit2 approval on Base so the wallet can pay ACTUAL
  // usage over `upto` instead of the per-request quote over `exact`.
  if (cmd === "permit2-approve") {
    const pk = resolveWalletKey();
    if (!pk) { console.error("no wallet: set AGENT402_WALLET_KEY (0x + 64 hex) or run `agent402-model-provider setup` to generate one"); return 2; }
    try {
      const [{ createPermit2ApprovalTx, getPermit2AllowanceReadParams }, { createWalletClient, createPublicClient, http }, { privateKeyToAccount }, { base }] = await Promise.all([import("@x402/evm/upto/client"), import("viem"), import("viem/accounts"), import("viem/chains")]);
      const account = privateKeyToAccount(pk);
      const rpc = (opt("--rpc") || process.env.AGENT402_BASE_RPC || DEFAULT_BASE_RPC).trim();
      const pub = createPublicClient({ chain: base, transport: http(rpc) });
      const read = () => pub.readContract(getPermit2AllowanceReadParams({ tokenAddress: USDC_BASE, ownerAddress: account.address }));
      if (uptoReady(await read())) { out(`already approved: ${account.address} has a Permit2 allowance on USDC (Base); the proxy pays actual usage plus the per-request fixed part (upto)`); return 0; }
      const tx = createPermit2ApprovalTx(USDC_BASE);
      const wallet = createWalletClient({ account, chain: base, transport: http(rpc) });
      const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data });
      out(`approval sent: ${hash} (waiting for confirmation)`);
      await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
      out(uptoReady(await read()) ? `approved: ${account.address} can now pay actual usage plus the per-request fixed part over upto. Restart the gateway.` : "transaction confirmed but the allowance still reads low - check the wallet on basescan");
      return 0;
    } catch (e) { console.error(`permit2-approve failed: ${String(e?.message || e).slice(0, 300)}`); return 1; }
  }

  // Address + USDC balance of the wallet the proxy pays from. Read-only.
  if (cmd === "wallet") {
    const pk = resolveWalletKey();
    if (!pk) { console.error("no wallet: run `agent402-model-provider setup` to generate one, or set AGENT402_WALLET_KEY"); return 2; }
    try {
      const [{ createPublicClient, http, erc20Abi, formatUnits }, { privateKeyToAccount }, { base }] = await Promise.all([import("viem"), import("viem/accounts"), import("viem/chains")]);
      const account = privateKeyToAccount(pk);
      const pub = createPublicClient({ chain: base, transport: http((opt("--rpc") || process.env.AGENT402_BASE_RPC || DEFAULT_BASE_RPC).trim()) });
      const bal = await pub.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
      out(`address: ${account.address}`);
      out(`USDC on Base: $${formatUnits(bal, 6)}`);
      if (bal === 0n) out(`fund it: send USDC on Base (eip155:8453) to ${account.address}`);
      return 0;
    } catch (e) { console.error(`wallet: ${String(e?.message || e).slice(0, 200)}`); return 1; }
  }

  if (cmd === "doctor") {
    const key = resolveCreditsKey();
    const walletPk = resolveWalletKey();
    out(`upstream: ${upstream}`);
    out(`credits key: ${key ? "present" : "none"}`);
    out(`wallet key: ${walletPk ? "present" : "none"}`);
    if (walletPk) {
      try {
        const [{ getPermit2AllowanceReadParams }, { createPublicClient, http }, { privateKeyToAccount }, { base }] = await Promise.all([import("@x402/evm/upto/client"), import("viem"), import("viem/accounts"), import("viem/chains")]);
        const account = privateKeyToAccount(walletPk);
        const pub = createPublicClient({ chain: base, transport: http((process.env.AGENT402_BASE_RPC || DEFAULT_BASE_RPC).trim()) });
        const allowance = await pub.readContract(getPermit2AllowanceReadParams({ tokenAddress: USDC_BASE, ownerAddress: account.address }));
        out(`wallet ${account.address}: ${uptoReady(allowance) ? "pays actual usage plus the per-request fixed part (upto; Permit2 approved)" : "pays the per-request quote (exact) - run permit2-approve once to pay actual usage plus the per-request fixed part"}`);
      } catch (e) { out(`wallet: allowance unreadable (${String(e?.message || e).slice(0, 80)})`); }
    }
    try { const r = await loadRoutes(upstream, fetch, { pricing }); out(`gateway: ok, ${r.size} models (${pricing} pricing: ${[...r.values()].filter((x) => x.metered).length} metered)`); } catch (e) { out(`gateway: unreachable (${e?.message || e})`); return 1; }
    if (key) {
      try {
        const r = await fetch(`${upstream}/api/credits/balance`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
        const j = await r.json().catch(() => ({}));
        out(`balance: ${r.ok ? `$${j.balanceUsd ?? j.balance ?? "?"}` : `HTTP ${r.status} ${j.reason || j.error || ""}`}`);
      } catch (e) { out(`balance: unreadable (${e?.message || e})`); }
    }
    return 0;
  }

  console.error(`unknown command: ${cmd}`); return 2;
}

// Entry guard that survives npm's bin SYMLINK and paths with spaces: Node
// resolves import.meta.url to the real path but leaves process.argv[1] as the
// symlink, so a plain string compare is false for every `npx`/global install
// and the CLI silently did nothing (0.1.0 and 0.1.1 shipped that way).
function invokedDirectly() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (invokedDirectly()) {
  main().then((c) => process.exit(c ?? 0), (e) => { console.error(e?.message || e); process.exit(1); });
}
