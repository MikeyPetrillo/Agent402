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
import { mkdirSync, readFileSync, existsSync, statSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import { homeProblem, hideKeyLikePaths, STATE_DIR, CREDITS_KEY_FILE, WALLET_KEY_FILE, CONFIG_WALLET_KEY_FILE, SPEND_FILE, cleanCreditsKey, resolveCreditsKey, resolveWalletKey, heldKeysNotice, resolvePayFetch, rpcErrorText, createWalletFile, maxPerCallUsd, maxPerCallProblem, dailyLimitUsd, dailyLimitProblem, DEFAULT_DAILY_LIMIT_USD, USDC_BASE, DEFAULT_BASE_RPC, uptoReady } from "./index.js";
import { startProxy, loadRoutes, resolveUpstream, envKeysGoTo, noAnswerError, isCreditsKeyForm, keySpaceNote, DEFAULT_MODEL_ALIAS } from "./proxy.js";
import { capValue } from "./spend.js";
import { providerModelsConfig, defaultPrimary, AUTO_ID, OPENCLAW_MIN_INPUT_CHARS } from "./models.js";
import { DEFAULT_PORT, PLUGIN_ID, PROVIDER_ID } from "./provider.js";
import { writeFileStaged, readPlainFile } from "./staged-write.js";

const args = process.argv.slice(2);
const cmd = args[0] || "help";
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const has = (k) => args.includes(k);
// What is wrong with a command it does not have. A key can be typed there by
// mistake, so it is named only as an option of letters and hyphens, up to 40.
function commandProblem(arg) {
  const name = arg.split("=", 1)[0];
  return `${arg.startsWith("-") ? "unknown option" : "unknown command"} ${name.length <= 40 && /^--?[A-Za-z][A-Za-z-]*$/.test(name) ? name : "(not shown)"}`;
}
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
    // The value is not repeated: a key pasted there by mistake stays off the screen.
    if (v == null || v.startsWith("--")) return { error: `${flag} needs a value: a USD amount, 0 or "off"` };
    try { capValue(v); } catch { return { error: `${flag} takes a USD amount of 0 or more, or "off"` }; }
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
  const { upstream, from: upstreamFrom, conflict } = resolveUpstream(opt("--upstream"), { from: "--upstream" });
  if (conflict) console.error(conflict);
  // A folder setting that reads as a key or a recovery phrase: nothing is made
  // or printed with it.
  const badHome = homeProblem();
  if (badHome) { console.error(badHome); return 2; }
  hideKeyLikePaths([process.env.AGENT402_HOME, process.env.AGENT402_OPENCLAW_HOME]);
  if (!/^https?:\/\/[^\s/]/i.test(upstream)) { console.error(`${upstreamFrom} is not an http(s) address`); return 2; }
  // A key from the environment or a stored file is not used at another host
  // named by --upstream (./proxy.js envKeysGoTo).
  const at = { upstream: opt("--upstream") };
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
    if (key === "-") key = readFileSync(0, "utf8");
    if (!key && process.env.AGENT402_CREDITS_KEY && !has("--no-env")) {
      if (envKeysGoTo(at.upstream)) key = process.env.AGENT402_CREDITS_KEY;
      else console.error(`AGENT402_CREDITS_KEY is not sent to ${upstream}, because that address came from --upstream. To use a key there, pass --credits-key, or set the address with AGENT402_URL instead`);
    }
    key = cleanCreditsKey(key);
    if (key) {
      if (!isCreditsKeyForm(key)) { console.error(`that does not look like an Agent402 credits key (a402_...)${keySpaceNote(key)}`); return 2; }
      // A key the service does not know is never stored: every model call would
      // fail later, inside OpenClaw. A service that cannot be asked right now
      // does not stop the setup; `doctor` reads it again.
      let said = "";
      try {
        const r = await fetch(`${upstream}/api/credits/balance`, { headers: { authorization: `Bearer ${key}` }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
        if (r.status === 401) { console.error(`${upstream} does not recognize this credits key: it may be cut short, or it was revoked, refunded or replaced by a newer one. Nothing was stored. Sign in at ${upstream}/credits/account for a new key.`); return 2; }
        const b = r.ok ? await r.json() : null;
        if (Number.isFinite(Number(b?.balanceUsd)) && b?.balanceUsd != null) said = `; balance $${Number(b.balanceUsd)}`;
      } catch { /* not reachable: stored unchecked, and said so */ }
      if (!said) said = "; its balance could not be checked now, run `npx agent402-model-provider doctor` to check it";
      mkdirSync(STATE_DIR(), { recursive: true });
      writeFileStaged(CREDITS_KEY_FILE(), key + "\n", { mode: 0o600 });
      out(`stored credits key at ${CREDITS_KEY_FILE()} (0600)${said}`);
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
          out(`no payment method yet: a wallet could not be made because this package's own wallet packages did not load (reinstall agent402-model-provider and rerun). Or set AGENT402_WALLET_KEY, or rerun with --credits-key a402_... if you hold a credits key`);
        }
      }
    }
    let routes;
    try { routes = await loadRoutes(upstream, fetch, { pricing }); } catch (e) { console.error(`could not read the models of ${upstream}: ${e?.message || e}`); return 2; }
    const block = configBlock({ port, routes });
    const primary = block.agents.defaults.model.primary;
    if (primary === `${PROVIDER_ID}/${AUTO_ID}`) {
      console.error(`WARNING: no model in this catalog (${pricing} pricing) accepts the ~${Math.round(OPENCLAW_MIN_INPUT_CHARS / 1000)}k chars OpenClaw sends before your first word; primary falls back to ${primary}, which will answer "Context overflow" on every turn. Rerun without --flat to use the metered route.`);
    }
    const cfgPath = join(process.env.AGENT402_OPENCLAW_HOME || join(homedir(), ".openclaw"), "openclaw.json");
    if (has("--write")) {
      let existing = {};
      if (existsSync(cfgPath)) {
        try { existing = JSON.parse(readPlainFile(cfgPath, { encoding: "utf8" })); }
        catch { console.error(`${cfgPath} is not plain JSON (JSON5 comments?); not touching it. Merge this block by hand:`); out(JSON.stringify(block, null, 2)); return 2; }
      }
      mkdirSync(join(cfgPath, ".."), { recursive: true });
      // Preserve the file's mode (openclaw.json holds other providers' keys and
      // is often 0600); a fresh file is created 0600. Never loosen it.
      let mode = 0o600;
      try { if (existsSync(cfgPath)) mode = statSync(cfgPath).mode & 0o777; } catch { /* keep 0600 */ }
      writeFileStaged(cfgPath, JSON.stringify(mergeInto(existing, block, { port }), null, 2) + "\n", { mode });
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
    const cfg = { ...flags.cfg, ...at };
    const log = (m) => console.error(m);
    for (const problem of [maxPerCallProblem(cfg), dailyLimitProblem(cfg)]) if (problem) log(problem);
    const held = heldKeysNotice(at, "--upstream");
    if (held) log(held);
    if (cmd === "start" && !envKeysGoTo(at.upstream)) {
      if (!held) log(`start pays with a key from the environment or stored on this computer, and those are not used at an address from --upstream. Set the address with AGENT402_URL=${upstream} instead`);
      return 2;
    }
    const creditsKey = resolveCreditsKey(at);
    if (cmd === "start" && !creditsKey && !resolveWalletKey(at)) {
      // First run: a fresh spending key made here, never one asked for.
      if (has("--no-wallet")) {
        console.error("no payment method: rerun without --no-wallet to generate a spending wallet, or set AGENT402_CREDITS_KEY to a credits key you hold");
        return 2;
      }
      let w = null;
      try { w = await createWalletFile(CONFIG_WALLET_KEY_FILE()); } catch (e) { console.error(`could not write ${CONFIG_WALLET_KEY_FILE()}: ${e?.message || e}`); return 2; }
      if (!w) { console.error("a wallet could not be made: this package's own wallet packages did not load. Reinstall agent402-model-provider, then rerun"); return 2; }
      out("A new spending wallet was generated on this machine for the proxy:");
      out(`  address: ${w.address}`);
      out(`  key:     ${w.file} (file mode 0600; the only copy, back it up)`);
      out(`Fund it with a small USDC balance on Base (eip155:8453); each model call is paid from it over x402.`);
    }
    const payFetch = creditsKey ? null : await resolvePayFetch(cfg, log);
    if (cmd === "start" && !creditsKey && !payFetch) {
      console.error("the wallet cannot pay yet: this package's own wallet packages did not load. Reinstall agent402-model-provider, then rerun");
      return 2;
    }
    const perCall = maxPerCallUsd(cfg);
    const daily = dailyLimitUsd(cfg, cmd === "start" ? DEFAULT_DAILY_LIMIT_USD : Infinity);
    const p = await startProxy({ upstream, creditsKey, payFetch, port, pricing, log, maxPerCallUsd: perCall, dailyLimitUsd: daily, spendFile: Number.isFinite(daily) ? SPEND_FILE() : null });
    if (p.mode === "x402") {
      out(`spending cap: ${usd(perCall)} per call and ${usd(daily)} per UTC day, on the amount the wallet signs (today so far: ${p.signedTodayUsd() == null ? "unreadable, so paid calls are refused" : `$${p.signedTodayUsd()}`}). Set them with --max-per-call and --daily-limit (USD; 0 or off removes one).`);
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

  const rpc = (opt("--rpc") || process.env.AGENT402_BASE_RPC || DEFAULT_BASE_RPC).trim();
  // One-time USDC -> Permit2 approval on Base so the wallet can pay ACTUAL
  // usage over `upto` instead of the per-request quote over `exact`.
  if (cmd === "permit2-approve") {
    const pk = resolveWalletKey();
    if (!pk) { console.error("no wallet: set AGENT402_WALLET_KEY (0x + 64 hex) or run `agent402-model-provider setup` to generate one"); return 2; }
    try {
      const [{ createPermit2ApprovalTx, getPermit2AllowanceReadParams }, { createWalletClient, createPublicClient, http }, { privateKeyToAccount }, { base }] = await Promise.all([import("@x402/evm/upto/client"), import("viem"), import("viem/accounts"), import("viem/chains")]);
      const account = privateKeyToAccount(pk);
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
    } catch (e) { console.error(`permit2-approve failed: ${rpcErrorText(e, rpc)}`); return 1; }
  }

  // Address + USDC balance of the wallet the proxy pays from. Read-only.
  if (cmd === "wallet") {
    const pk = resolveWalletKey();
    if (!pk) { console.error("no wallet: run `agent402-model-provider setup` to generate one, or set AGENT402_WALLET_KEY"); return 2; }
    try {
      const [{ createPublicClient, http, erc20Abi, formatUnits }, { privateKeyToAccount }, { base }] = await Promise.all([import("viem"), import("viem/accounts"), import("viem/chains")]);
      const account = privateKeyToAccount(pk);
      const pub = createPublicClient({ chain: base, transport: http(rpc) });
      const bal = await pub.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
      out(`address: ${account.address}`);
      out(`USDC on Base: $${formatUnits(bal, 6)}`);
      if (bal === 0n) out(`fund it: send USDC on Base (eip155:8453) to ${account.address}`);
      return 0;
    } catch (e) { console.error(`wallet: ${rpcErrorText(e, rpc)}`); return 1; }
  }

  if (cmd === "doctor") {
    const key = resolveCreditsKey(at);
    const walletPk = resolveWalletKey(at);
    const held = heldKeysNotice(at, "--upstream");
    out(`upstream: ${upstream} (from ${upstreamFrom})`);
    out(`credits key: ${key ? "present" : "none"}`);
    out(`wallet key: ${walletPk ? "present" : "none"}`);
    if (held) out(held);
    if (walletPk) {
      try {
        const [{ getPermit2AllowanceReadParams }, { createPublicClient, http }, { privateKeyToAccount }, { base }] = await Promise.all([import("@x402/evm/upto/client"), import("viem"), import("viem/accounts"), import("viem/chains")]);
        const account = privateKeyToAccount(walletPk);
        const pub = createPublicClient({ chain: base, transport: http(rpc) });
        const allowance = await pub.readContract(getPermit2AllowanceReadParams({ tokenAddress: USDC_BASE, ownerAddress: account.address }));
        out(`wallet ${account.address}: ${uptoReady(allowance) ? "pays actual usage plus the per-request fixed part (upto; Permit2 approved)" : "pays the per-request quote (exact) - run permit2-approve once to pay actual usage plus the per-request fixed part"}`);
      } catch (e) { out(`wallet: allowance unreadable (${rpcErrorText(e, rpc)})`); }
    }
    try { const r = await loadRoutes(upstream, fetch, { pricing }); out(`gateway: ok, ${r.size} models (${pricing} pricing: ${[...r.values()].filter((x) => x.metered).length} metered)`); } catch (e) { out(`gateway: could not read the models of ${upstream}: ${e?.message || e}`); return 1; }
    // A key that cannot pay, or that could not be checked, is a non-zero exit.
    if (key) {
      const page = `${upstream}/credits/account`;
      if (!isCreditsKeyForm(key)) { out(`balance: not read. The credits key set here is not one (a402_...)${keySpaceNote(key)}. Copy the whole key again, or sign in at ${page}`); return 1; }
      try {
        const r = await fetch(`${upstream}/api/credits/balance`, { headers: { authorization: `Bearer ${key}` }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
        const j = (await r.json().catch(() => null)) || {};
        if (r.status === 401) { out(`balance: ${upstream} does not recognize this credits key. Copy the whole key again, or sign in at ${page}`); return 1; }
        if (!r.ok) { out(`balance: HTTP ${r.status} ${j.reason || j.error || ""}`.trimEnd()); return 1; }
        out(`balance: $${j.balanceUsd ?? j.balance ?? "?"}`);
        if (j.disabled === true || j.refund) { out(`this credits key ${j.refund ? "was refunded" : "is switched off"} and pays for nothing. Sign in at ${page}`); return 1; }
      } catch (e) { out(`balance: ${noAnswerError(e, upstream).message}`); return 1; }
    }
    return 0;
  }

  console.error(`${commandProblem(cmd)}. Run agent402-model-provider help for the commands`); return 2;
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
