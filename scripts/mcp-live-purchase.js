#!/usr/bin/env node
// One tiny live purchase through the hosted connector's x402 MCP wire, made by
// the official @x402/mcp client from the CI burner wallet: the proof that a
// real buyer's client pays /mcp on production, beside the offline connector
// suite (scripts/test-mcp-x402-connector.js) that proves the same wire against
// a stub facilitator.
//
//   (CI only) node scripts/mcp-live-purchase.js
//
// It runs in exactly one place: deploy.yml's test-unit-a3 job, on a push run
// of main or the dev branch in this repository (never a pull_request run,
// never a fork), with BURNER_KEY in that one step's env. Everything below
// refuses before a key is read when that does not hold, so it never runs on a
// workstation (scripts/ci/run-test-job.js skips the step by rule too).
//
// Per run it buys ONE listing (LIVE_PURCHASE_TOOL, default macro.series) once:
//   - the per-run cap (LIVE_PURCHASE_MAX_USD, at most HARD_CAP_USD) holds the
//     listing's catalog price and every signature: one signature at most;
//   - the offer must be the listing's own (mcpOfferProblems: resource /mcp, one
//     exact USDC accept on Base at the list price paying the address the
//     server publishes at /.well-known/x402, a validity window of ten minutes
//     or less), checked again on the accept the client selected;
//   - a burner under its low-water mark (scripts/keepalive-plan.js low-water,
//     from the live catalog) is not spent from: the step fails, naming why,
//     so the top-up is seen;
//   - the buy carries the signed X-Heartbeat-Token (POW_SECRET), so every
//     accounting surface books it as ours.
// The run log names the tool and the outcome only: no price, cap or balance.
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { mcpOfferProblems, publishedPayTo, selectMcpListings, mcpListingSlugOf, MCP_LISTING_NETWORK, MCP_LISTING_ASSET } from "./lib/mcp-listings.js";
import { usdMicros } from "./lib/keepalive-plan.js";
import { assertOwnPaidTarget } from "./lib/buyer-guard.js";

/** No run may spend more than this, whatever the variable says. */
export const HARD_CAP_USD = 0.01;
export const DEV_BRANCH = "claude/sweet-brown-i99jl3";
export const RUN_REFS = Object.freeze(["refs/heads/main", `refs/heads/${DEV_BRANCH}`]);
export const DEFAULT_TOOL = "macro.series";
const DEFAULT_ARGS = Object.freeze({ "macro.series": { seriesId: "UNRATE" } });

/** Why this process may not buy here, or null. Read before any key. */
export function runRefusal(env = process.env) {
  if (env.GITHUB_ACTIONS !== "true" || env.CI !== "true") return "not a CI run: this purchase never runs locally";
  if (env.GITHUB_EVENT_NAME !== "push") return `a ${env.GITHUB_EVENT_NAME || "non-push"} run: only a push run buys`;
  if (!RUN_REFS.includes(env.GITHUB_REF)) return "not a push to main or the dev branch";
  if (String(env.REPO_IS_FORK || "").trim() !== "false") return "a fork (or the fork flag is unread): never from a fork";
  return null;
}

/** The run's cap in micro-USD: the variable, never above HARD_CAP_USD; 0 refuses. */
export function runCapMicros(env = process.env) {
  const asked = usdMicros(env.LIVE_PURCHASE_MAX_USD ?? "");
  return Math.min(asked || usdMicros(HARD_CAP_USD), usdMicros(HARD_CAP_USD));
}

/** Problems with the accept the client selected, against the checked offer. */
export function selectedProblems(sel, { micros, capMicros, payTo }) {
  const out = [];
  if (!sel || sel.scheme !== "exact" || sel.network !== MCP_LISTING_NETWORK) out.push("the selected accept is not exact on Base");
  if (String(sel?.asset || "").toLowerCase() !== MCP_LISTING_ASSET.toLowerCase()) out.push("the selected accept is not USDC");
  if (String(sel?.amount) !== String(micros)) out.push("the selected accept does not ask the list price");
  if (!(Number(sel?.amount) > 0 && Number(sel?.amount) <= capMicros)) out.push("the selected accept is over the run's cap");
  if (String(sel?.payTo || "").toLowerCase() !== String(payTo || "").toLowerCase()) out.push("the selected accept does not pay the published address");
  return out;
}

const heartbeatHeaders = (env) => {
  const secret = String(env.POW_SECRET || "").trim();
  if (!secret) return {};
  const minute = Math.floor(Date.now() / 60_000);
  return { "X-Heartbeat-Token": createHmac("sha256", secret).update(`heartbeat:${minute}`).digest("base64url").slice(0, 32) };
};

/** The burner's USDC on Base in micro-USD (6 decimals), read from a public RPC. */
async function burnerBalanceMicros(address, rpc) {
  const data = `0x70a08231${address.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
  const r = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: MCP_LISTING_ASSET, data }, "latest"] }), signal: AbortSignal.timeout(15_000) });
  const j = await r.json();
  if (typeof j?.result !== "string") throw new Error("the balance read answered no result");
  return Number(BigInt(j.result));
}

/** The burner low-water mark (whole USD) from scripts/keepalive-plan.js, or null. */
function lowWaterUsd(env) {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./keepalive-plan.js", import.meta.url)), "low-water"], { env: { ...env, BURNER_KEY: "", POW_SECRET: "" }, encoding: "utf8", timeout: 60_000 });
  const v = String(r.stdout || "").trim().split("\n").filter((l) => /^\d+(\.\d+)?$/.test(l)).pop();
  return r.status === 0 && v ? Number(v) : null;
}

/**
 * The purchase. Every outside read and the client are injected, so
 * scripts/test-mcp-live-purchase.js drives it offline. Resolves the exit code.
 */
export async function livePurchase({
  env = process.env, log = console.log, err = console.error,
  fetchJson = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(30_000) }); if (!r.ok) throw new Error(`${new URL(url).pathname} HTTP ${r.status}`); return r.json(); },
  balanceMicros = burnerBalanceMicros, lowWater = lowWaterUsd, connect = null,
} = {}) {
  const refused = runRefusal(env);
  if (refused) { err(`mcp-live-purchase: refused (${refused}). Nothing read, nothing signed.`); return 2; }
  // Our own service only, checked before any key is read (scripts/lib/buyer-guard.js).
  const target = String(env.TARGET_URL || "https://agent402.tools").replace(/\/+$/, "");
  try { assertOwnPaidTarget(target, "mcp-live-purchase", { env, throwOnRefuse: true }); }
  catch (e) { err(String(e?.message || e)); return 2; }
  const key = String(env.BURNER_KEY || "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) { err("::error::mcp-live-purchase: BURNER_KEY is not set on this push run: the connector's live purchase cannot run."); return 1; }
  const capMicros = runCapMicros(env);
  const toolName = String(env.LIVE_PURCHASE_TOOL || DEFAULT_TOOL);
  const slug = mcpListingSlugOf(toolName);
  if (!slug) { err(`mcp-live-purchase: ${toolName} is not an MCP tool listing.`); return 2; }

  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(key);
  // The low-water mark first: a burner under it is not spent from.
  const mark = lowWater(env);
  let bal = null;
  try { bal = await balanceMicros(account.address, env.BASE_RPC_URL || "https://mainnet.base.org"); } catch { bal = null; }
  if (mark === null || bal === null) { err("::error::mcp-live-purchase: the burner's balance or its low-water mark could not be read: not buying."); return 1; }
  if (bal < usdMicros(mark)) { err("::error::mcp-live-purchase: the burner is under its low-water mark: not buying. Top up the burner (the heartbeat's burner watch reads the same mark)."); return 1; }

  let pricing, manifest;
  try { [pricing, manifest] = await Promise.all([fetchJson(`${target}/api/pricing`), fetchJson(`${target}/.well-known/x402`)]); }
  catch (e) { err(`mcp-live-purchase: could not read the catalog (${String(e?.message || e).slice(0, 120)}). Nothing signed.`); return 1; }
  const sel = selectMcpListings(pricing, [slug]);
  const route = sel.routes[0];
  if (!route) { err(`mcp-live-purchase: ${toolName} cannot be bought (${sel.refused[0]?.why || "not listed"}). Nothing signed.`); return 1; }
  if (!(route.micros > 0 && route.micros <= capMicros)) { err(`mcp-live-purchase: ${toolName}'s list price is over the run's cap. Nothing signed.`); return 1; }
  const payTo = publishedPayTo(manifest);
  if (!payTo) { err("mcp-live-purchase: the published receiving address could not be read. Nothing signed."); return 1; }

  let signatures = 0, offerWhy = null;
  const client = await (connect || connectOfficial)({ target, account, headers: heartbeatHeaders(env),
    // The official client's hook: the offer the server sent, checked whole.
    approve: ({ paymentRequired }) => {
      const problems = mcpOfferProblems(paymentRequired, { toolName, origin: target, micros: route.micros, payTo });
      if (problems.length) { offerWhy = problems.join("; "); return false; }
      return signatures === 0;
    },
    // The x402 client's hook: the accept it selected, before anything is signed.
    beforeSign: ({ selectedRequirements }) => {
      const problems = selectedProblems(selectedRequirements, { micros: route.micros, capMicros, payTo });
      if (problems.length || signatures >= 1) return { abort: true, reason: problems.join("; ") || "one signature per run" };
      signatures++;
      return undefined;
    },
  });
  let result = null, threw = null;
  try { result = await client.callTool(toolName, DEFAULT_ARGS[toolName] || {}); }
  catch (e) { threw = e; }
  finally { try { await client.close(); } catch { /* closing never fails the run */ } }
  if (offerWhy) { err(`::error::mcp-live-purchase: ${toolName}'s offer is not the listing's own (${offerWhy}). Nothing signed.`); return 1; }
  const response = result?.paymentResponse || result?._meta?.["x402/payment-response"];
  const ok = !threw && result && result.isError !== true && result.paymentMade !== false && response && response.success !== false && signatures === 1;
  if (!ok) { err(`::error::mcp-live-purchase: ${toolName} was not bought (${threw ? String(threw.message || threw).slice(0, 160) : result?.isError ? "the tool answered an error" : "no settle receipt"}, ${signatures} signature(s)).`); return 1; }
  log(`mcp-live-purchase: ${toolName} bought through ${target}/mcp by the official @x402/mcp client, one signature, settled.`);
  return 0;
}

/** The official client over Streamable HTTP, paying with the burner on Base only. */
async function connectOfficial({ target, account, headers, approve, beforeSign }) {
  const [{ x402MCPClient }, { x402Client }, { registerExactEvmScheme }, { Client }, { StreamableHTTPClientTransport }, { disableVendorSpendControls }] = await Promise.all([
    import("@x402/mcp"), import("@x402/core/client"), import("@x402/evm/exact/client"),
    import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
    import("../src/x402-spend-controls.js"),
  ]);
  // The run's own caps bound what is signed (beforeSign, the hard cap); the
  // vendor's default filter is off as on every client we build.
  const payments = disableVendorSpendControls(new x402Client());
  registerExactEvmScheme(payments, { signer: account, networks: [MCP_LISTING_NETWORK] });
  payments.onBeforePaymentCreation(async (ctx) => beforeSign(ctx));
  const raw = new Client({ name: "agent402-ci-live-purchase", version: "1.0.0" });
  const client = new x402MCPClient(raw, payments, { autoPayment: true, onPaymentRequested: approve });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${target}/mcp`), { requestInit: { headers } }));
  return { callTool: (name, args) => client.callTool(name, args), close: () => raw.close() };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  livePurchase().then((code) => process.exit(code), (e) => { console.error(`mcp-live-purchase: ${String(e?.message || e).slice(0, 200)}`); process.exit(1); });
}
