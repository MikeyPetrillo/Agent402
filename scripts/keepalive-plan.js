#!/usr/bin/env node
// Plans for the Bazaar keep-alive passes, read from a live /api/pricing.
// Reads only (one GET); never signs or pays. The buys are scripts/refresh-bazaar.js's.
//
//   node scripts/keepalive-plan.js tail
//       The scheduled pass above the weekly ceiling: prints the route count,
//       and refuses (exit 3) when the pass total is over MAX_SPEND_USD.
//       Writes slugs= and max_price= to $GITHUB_OUTPUT.
//   node scripts/keepalive-plan.js snapshot <file>
//       Saves slug -> fixed price of the live catalog (the deploy job takes it
//       before it ships a build).
//   node scripts/keepalive-plan.js changed <file>
//       Compares the live catalog with a snapshot: the routes whose fixed price
//       changed, exempt kinds left out. Refuses (exit 3) over MAX_SPEND_USD or
//       over MAX_ROUTES routes (default 100). Writes slugs= and max_price= to
//       $GITHUB_OUTPUT.
//   node scripts/keepalive-plan.js mcp
//       The MCP tool listings pass (scripts/lib/mcp-listings.js): the
//       connector's fixed-price flagship tools live in the catalog, exempt
//       kinds left out. Refuses (exit 3) over MAX_SPEND_USD. Writes slugs=,
//       max_price= and count= to $GITHUB_OUTPUT; the buy is
//       scripts/refresh-bazaar.js MODE=mcp with that explicit list. With
//       ASKED set (a dispatched comma list of catalog slugs or dotted tool
//       names) the plan is that list, mapped to catalog slugs; an entry that
//       names no MCP tool listing refuses the whole list (exit 2).
//   node scripts/keepalive-plan.js low-water
//       Prints the burner low-water mark in whole USD: one tail pass (and
//       one day of MCP listings passes, MCP_PASSES_PER_DAY, while
//       BAZAAR_MCP_KEEPALIVE is "on"), plus the
//       most one presence check may sign (presenceCheckMicros: its three
//       buys, each at its cap), plus the most one daily repeat-use check may
//       sign (repeatUseCheckMicros: its run cap), plus the most one weekly
//       buyer-journey check may sign (buyerJourneyMicros: its run cap), plus
//       the margin, never under FLOOR_USD. The
//       heartbeat reads the balance every few minutes and a presence check
//       runs every few hours, so a balance that crosses the mark pages while
//       one more presence check and one more tail pass still fit.
//
// Env: TARGET_URL (default https://agent402.tools), MAX_SPEND_USD, MAX_ROUTES,
// FLOOR_USD, ASKED, BAZAAR_MCP_KEEPALIVE, and for low-water the presence
// caps as the repo variables give them (empty: their defaults):
// BAZAAR_PRESENCE_MAX_USD, BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD,
// BAZAAR_PRESENCE_MCP_MAX_USD, the repeat-use check's run cap,
// REPEAT_USE_CHECK_MAX_USD, and the buyer-journey check's run cap,
// BUYER_JOURNEY_MAX_USD.
//
// The run logs are public: nothing here prints a total, a cap or a price, only
// route counts, slugs and whether a cap held (the low-water mark goes to the
// caller's variable, never to a log line of its own).
// Exit: 0 done (an empty plan included), 2 unreadable catalog or bad usage,
// 3 refused by the spend cap.
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  aboveCeilingRoutes, passMicros, microsToUsd, spendCapVerdict, routeCountVerdict,
  priceSnapshot, changedPriceRoutes, burnerLowWaterUsd, PRICE_CHANGE_MAX_ROUTES, usdMicros, capOr,
  PRESENCE_MAX_SPEND_USD, PRESENCE_ABOVE_CEILING_MAX_SPEND_USD, REPEAT_USE_RUN_MAX_USD, BUYER_JOURNEY_RUN_MAX_USD,
  MCP_PASSES_PER_DAY,
} from "./lib/keepalive-plan.js";
import { mcpListingRoutes, mcpListingSlugsOf, selectMcpListings, MCP_LISTING_TOOLS } from "./lib/mcp-listings.js";

/** The MCP listings pass: every MCP tool listing live in the catalog that is
 *  priced and not an exempt kind. */
export const mcpPassRoutes = (pricing) => mcpListingRoutes(pricing).filter((r) => !r.exempt && r.micros > 0);

/** The most one presence check (scripts/bazaar-presence.js) may sign, in
 *  micro-USD: the route buy and the buy above the ceiling each at its cap (the
 *  most its process may sign, retries included), and the MCP listing buy at
 *  its cap or the live listings' list prices together, whichever is less (it
 *  signs no more than the listings it buys, each once). Caps as the repo
 *  variables give them; empty reads as the presence check's default. */
export function presenceCheckMicros(pricing, { routeCapUsd, aboveCapUsd, mcpCapUsd } = {}) {
  const pool = passMicros(mcpPassRoutes(pricing));
  const mcpCap = capOr(mcpCapUsd, null);
  return usdMicros(capOr(routeCapUsd, PRESENCE_MAX_SPEND_USD))
    + usdMicros(capOr(aboveCapUsd, PRESENCE_ABOVE_CEILING_MAX_SPEND_USD))
    + (mcpCap === null ? pool : Math.min(usdMicros(mcpCap), pool));
}

/** The most one daily repeat-use check (scripts/repeat-use-check.js) may
 *  sign with the burner, in micro-USD: its run cap as the repo variable gives
 *  it; empty reads as the check's default. */
export const repeatUseCheckMicros = ({ runCapUsd } = {}) => usdMicros(capOr(runCapUsd, REPEAT_USE_RUN_MAX_USD));

/** The most one weekly buyer-journey check (scripts/buyer-journey.js) may
 *  sign with the burner, in micro-USD: its run cap as the repo variable gives
 *  it; empty reads as the check's default. */
export const buyerJourneyMicros = ({ runCapUsd } = {}) => usdMicros(capOr(runCapUsd, BUYER_JOURNEY_RUN_MAX_USD));

async function readPricing(target) {
  const r = await fetch(`${target.replace(/\/+$/, "")}/api/pricing`, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`/api/pricing HTTP ${r.status}`);
  const j = await r.json();
  const rows = j?.endpoints || j?.tools;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error("/api/pricing lists no routes");
  return j;
}

function writeOutputs(env, routes) {
  if (!env.GITHUB_OUTPUT) return;
  const max = routes.reduce((m, r) => Math.max(m, r.micros), 0);
  appendFileSync(env.GITHUB_OUTPUT, `slugs=${routes.map((r) => r.slug).join(",")}\nmax_price=${microsToUsd(max)}\ncount=${routes.length}\n`);
}

/** Runs one subcommand; returns the exit code. `log`/`err` and `env` are
 *  injectable so scripts/test-keepalive-plan.js runs it without a process. */
export async function run(argv, { env = process.env, log = console.log, err = console.error, fetchPricing = readPricing } = {}) {
  const [cmd, file] = argv;
  const target = env.TARGET_URL || "https://agent402.tools";
  if (!["tail", "snapshot", "changed", "low-water", "mcp"].includes(cmd) || ((cmd === "snapshot" || cmd === "changed") && !file)) {
    err("usage: keepalive-plan.js tail | snapshot <file> | changed <file> | low-water | mcp");
    return 2;
  }
  let pricing;
  try { pricing = await fetchPricing(target); } catch (e) {
    err(`keepalive-plan: could not read the catalog (${String(e?.message || e).slice(0, 120)})`);
    return 2;
  }
  if (cmd === "low-water") {
    // The MCP listings pass draws on the burner only while its schedule is on,
    // MCP_PASSES_PER_DAY times a day.
    const mcpOn = String(env.BAZAAR_MCP_KEEPALIVE || "").trim() === "on";
    const presence = presenceCheckMicros(pricing, { routeCapUsd: env.BAZAAR_PRESENCE_MAX_USD, aboveCapUsd: env.BAZAAR_PRESENCE_ABOVE_CEILING_MAX_USD, mcpCapUsd: env.BAZAAR_PRESENCE_MCP_MAX_USD });
    // The daily repeat-use check buys with the same burner, under its run cap.
    const repeatUse = repeatUseCheckMicros({ runCapUsd: env.REPEAT_USE_CHECK_MAX_USD });
    // So does the weekly buyer-journey check, under its own run cap.
    const journey = buyerJourneyMicros({ runCapUsd: env.BUYER_JOURNEY_MAX_USD });
    const pass = microsToUsd(passMicros(aboveCeilingRoutes(pricing)) + (mcpOn ? MCP_PASSES_PER_DAY * passMicros(mcpPassRoutes(pricing)) : 0) + presence + repeatUse + journey);
    log(String(burnerLowWaterUsd(pass, { floorUsd: Number(env.FLOOR_USD) || 0 })));
    return 0;
  }
  if (cmd === "snapshot") {
    writeFileSync(file, JSON.stringify(priceSnapshot(pricing)));
    log(`Saved the fixed prices of ${Object.keys(priceSnapshot(pricing)).length} routes.`);
    return 0;
  }
  let routes;
  if (cmd === "tail") {
    routes = aboveCeilingRoutes(pricing);
    log(`Routes priced above the keep-alive ceiling, exempt kinds left out: ${routes.length}.`);
  } else if (cmd === "mcp" && String(env.ASKED || "").trim()) {
    // A dispatched list: catalog slugs or dotted tool names, mapped to the
    // slugs the buy takes. Anything else refuses the whole list here, before
    // any step that holds a key.
    const names = Object.entries(MCP_LISTING_TOOLS).map(([slug, tool]) => `${slug} (${tool})`).join(", ");
    const { slugs, unknown } = mcpListingSlugsOf(env.ASKED);
    if (unknown.length) {
      err(`keepalive-plan: refusing: ${unknown.length} of the entries asked name no MCP tool listing. A listing is named by its catalog slug or its tool name: ${names}.`);
      writeOutputs(env, []);
      return 2;
    }
    const sel = selectMcpListings(pricing, slugs);
    if (sel.refused.length) {
      for (const r of sel.refused) err(`  refused ${r.slug}: ${r.why}`);
      err("keepalive-plan: refusing the whole list; nothing is bought.");
      writeOutputs(env, []);
      return 2;
    }
    routes = sel.routes;
    log(`MCP tool listings asked for: ${routes.length} (${routes.map((r) => `${r.toolName} = ${r.slug}`).join(", ")}).`);
  } else if (cmd === "mcp") {
    routes = mcpPassRoutes(pricing);
    log(`MCP tool listings live in the catalog, exempt kinds left out: ${routes.length}${routes.length ? ` (${routes.map((r) => r.toolName).join(", ")})` : ""}.`);
  } else {
    let before;
    try { before = JSON.parse(readFileSync(file, "utf8")); } catch {
      err("keepalive-plan: no readable snapshot from before the deploy; nothing to compare.");
      return 2;
    }
    routes = changedPriceRoutes(before, priceSnapshot(pricing));
    log(`Routes whose fixed price changed: ${routes.length}${routes.length ? ` (${routes.map((r) => r.slug).join(", ")})` : ""}.`);
    const count = routeCountVerdict(routes, env.MAX_ROUTES ?? PRICE_CHANGE_MAX_ROUTES);
    if (!count.ok) {
      err(`keepalive-plan: refusing: ${routes.length} routes, over the route-count cap.`);
      writeOutputs(env, []);
      return 3;
    }
  }
  if (!routes.length) { writeOutputs(env, routes); return 0; }
  const verdict = spendCapVerdict(routes, env.MAX_SPEND_USD);
  if (!verdict.ok) {
    err(`keepalive-plan: refusing: ${routes.length} routes, ${verdict.reason}.`);
    writeOutputs(env, []);
    return 3;
  }
  writeOutputs(env, routes);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error("keepalive-plan:", e?.message || e); process.exit(2); });
}
