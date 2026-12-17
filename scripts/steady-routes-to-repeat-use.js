#!/usr/bin/env node
// The routes steady outside wallets pay, onto the repeat-use list.
//
// A steady wallet pays on two or more distinct UTC days in each of the last
// two seven-day windows (src/sales-ledger.js steadyExternalPayers, served on
// the operator route /__operator/steady-buyers.json, whose `byRoute` lists
// the routes those wallets paid). A route a wallet pays that steadily is one a
// buyer's software polls, so it belongs on the repeat-use list
// (src/repeat-use-tools.js): its answer shape is pinned
// (scripts/repeat-use-shapes.json), the daily paid check buys it, and its 402
// lists Base then Solana first. The list is a pinned contract, so this script
// never edits it on its own:
//
//   node scripts/steady-routes-to-repeat-use.js < steady-buyers.json
//       dry run (the default): prints each route not on the list, whether it
//       can join and why not, and the shape pin it would add
//   node scripts/steady-routes-to-repeat-use.js --write < steady-buyers.json
//       adds the routes that can join to src/repeat-use-tools.js and their
//       pins to scripts/repeat-use-shapes.json (never rewrites a pinned entry)
//   --min-payers N   only routes at least N steady wallets paid (default 1)
//
// A route can join when it has exactly one catalog definition in src/tools/,
// a published example that is a JSON object (the pin), a fixed list price
// (the daily check signs each buy under it), and the daily check's plan with
// it stays under its run cap (scripts/lib/keepalive-plan.js
// REPEAT_USE_RUN_MAX_USD). The suites' control route (CONTROL_SLUGS) is never
// added. After --write, run the suites it prints.
//
// Exit codes: 0 done (dry run or written); 2 unreadable input.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { REPEAT_USE_SLUGS } from "../src/repeat-use-tools.js";
import { MPP_SESSION_POLLING_SLUGS } from "../src/mpp-session-slugs.js";
import { repeatUseKitDefs, findToolDefs, shapePinOf } from "./lib/repeat-use-defs.js";
import { REPEAT_USE_RUN_MAX_USD } from "./lib/keepalive-plan.js";
import { pushAll } from "./lib/spread-safe.js";

export const REPEAT_USE_FILE = fileURLToPath(new URL("../src/repeat-use-tools.js", import.meta.url));
export const SHAPES_FILE = fileURLToPath(new URL("./repeat-use-shapes.json", import.meta.url));
// The comment above the slugs this script adds, so a reader sees where they came from.
export const ADDED_COMMENT = "  // Routes steady outside wallets pay (scripts/steady-routes-to-repeat-use.js).";

// The repeat-use suites' off-list control route (scripts/test-repeat-use-accepts.js,
// scripts/test-mpp-sessions-server.js): listing it needs another control first.
export const CONTROL_SLUGS = Object.freeze(["hash"]);

const usdOf = (p) => { const s = String(p ?? "").trim(); return /^\$?\d+(\.\d+)?$/.test(s) ? Number(s.replace("$", "")) : NaN; };

/** The routes of a steady-buyers answer, at least `minPayers` wallets each:
 *  [{ slug, steadyPayers, calls }], or null when the answer has no byRoute. */
export function routesOf(answer, { minPayers = 1 } = {}) {
  if (!answer || typeof answer !== "object" || !Array.isArray(answer.byRoute)) return null;
  return answer.byRoute
    .filter((r) => r && typeof r.slug === "string" && /^[a-z0-9][a-z0-9-]*$/.test(r.slug) && Number(r.steadyPayers) >= minPayers)
    .map((r) => ({ slug: r.slug, steadyPayers: Number(r.steadyPayers), calls: Number(r.calls) || 0 }));
}

/**
 * The verdict on each route not on the list, in the answer's order (most
 * wallets first). `defsOf(slug)` gives the slug's catalog definitions;
 * `planUsd` is the daily check's plan total today; `runMaxUsd` its run cap.
 * Returns { listed, adds: [{ slug, pin, priceUsd, ... }], skipped: [{ slug, why }] }.
 */
export async function planAdditions(routes, { listed = REPEAT_USE_SLUGS, defsOf, planUsd, runMaxUsd = REPEAT_USE_RUN_MAX_USD } = {}) {
  const onList = routes.filter((r) => listed.includes(r.slug)).map((r) => r.slug);
  const adds = [], skipped = [];
  let total = planUsd;
  for (const r of routes) {
    if (listed.includes(r.slug)) continue;
    if (CONTROL_SLUGS.includes(r.slug)) { skipped.push({ ...r, why: "the repeat-use suites' off-list control route; give them another control before listing it" }); continue; }
    const defs = await defsOf(r.slug);
    if (defs.length !== 1) { skipped.push({ ...r, why: defs.length ? `${defs.length} catalog definitions; one is needed` : "no catalog definition in src/tools/ (a retired or key-gated route)" }); continue; }
    const def = defs[0];
    const pin = shapePinOf(def);
    if (!pin) { skipped.push({ ...r, why: "its published example is not a JSON object, so there is no shape to pin" }); continue; }
    const priceUsd = usdOf(def.price);
    if (!(priceUsd > 0)) { skipped.push({ ...r, why: "no fixed list price; the daily check signs each buy under it" }); continue; }
    if (!(total + priceUsd <= runMaxUsd + 1e-9)) { skipped.push({ ...r, why: `the daily check's plan would pass its run cap (${(total + priceUsd).toFixed(3)} over ${runMaxUsd} USD)` }); continue; }
    total += priceUsd;
    adds.push({ ...r, priceUsd, pin, mppPolling: MPP_SESSION_POLLING_SLUGS.includes(r.slug) });
  }
  return { listed: onList, adds, skipped, planUsdAfter: total };
}

/** src/repeat-use-tools.js with `slugs` added at the end of REPEAT_USE_SLUGS,
 *  under ADDED_COMMENT (written once). Throws when the list is not found. */
export function withSlugsAdded(source, slugs) {
  if (!slugs.length) return source;
  const start = source.indexOf("export const REPEAT_USE_SLUGS = Object.freeze([");
  const end = start < 0 ? -1 : source.indexOf("\n]);", start);
  if (start < 0 || end < 0) throw new Error("REPEAT_USE_SLUGS not found in src/repeat-use-tools.js");
  const body = source.slice(start, end);
  const line = `  ${slugs.map((s) => JSON.stringify(s)).join(", ")},`;
  const insert = body.includes(ADDED_COMMENT) ? `\n${line}` : `\n${ADDED_COMMENT}\n${line}`;
  return source.slice(0, end) + insert + source.slice(end);
}

/** The pins file with each new pin added, sorted; an existing pin is kept as it is. */
export function withPinsAdded(text, adds) {
  const pinned = JSON.parse(text);
  const tools = { ...(pinned.tools || {}) };
  for (const a of adds) if (!tools[a.slug]) tools[a.slug] = a.pin;
  return JSON.stringify({ ...pinned, tools: Object.fromEntries(Object.entries(tools).sort(([a], [b]) => (a < b ? -1 : 1))) }, null, 2) + "\n";
}

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const mi = args.indexOf("--min-payers");
  const minPayers = mi >= 0 ? Math.max(1, Math.floor(Number(args[mi + 1]) || 1)) : 1;
  let answer;
  try { answer = JSON.parse(readFileSync(0, "utf8")); } catch { console.error("steady-routes-to-repeat-use: stdin is not JSON (pipe the /__operator/steady-buyers.json answer)"); process.exit(2); }
  const routes = routesOf(answer, { minPayers });
  if (!routes) { console.error("steady-routes-to-repeat-use: the answer has no byRoute list (a server before the field shipped?)"); process.exit(2); }

  const kitDefs = await repeatUseKitDefs();
  const defsOf = async (slug) => { const k = kitDefs.filter((t) => t.slug === slug); return k.length ? k : findToolDefs(slug); };
  const { checkPlan, planTotalUsd } = await import("./repeat-use-check.js");
  const listedDefs = [];
  for (const s of REPEAT_USE_SLUGS) pushAll(listedDefs, await defsOf(s));
  const planUsd = planTotalUsd(checkPlan(listedDefs));
  const plan = await planAdditions(routes, { defsOf, planUsd });

  console.log(`${routes.length} route(s) steady wallets paid (at least ${minPayers} wallet(s) each); ${plan.listed.length} already on the repeat-use list.`);
  console.log(`daily check plan: ${planUsd.toFixed(3)} USD today, ${plan.planUsdAfter.toFixed(3)} with the additions (run cap ${REPEAT_USE_RUN_MAX_USD} USD)`);
  for (const a of plan.adds) {
    console.log(`\nADD ${a.slug}  (${a.steadyPayers} wallet(s), ${a.calls} call(s), ${a.priceUsd} USD a buy)`);
    console.log(`  pin ${JSON.stringify(a.pin)}`);
    if (!a.mppPolling) console.log("  note: not on src/mpp-session-slugs.js; scripts/test-mpp-sessions-server.js says whether it takes sessions and must be listed there");
  }
  for (const s of plan.skipped) console.log(`\nSKIP ${s.slug}  (${s.steadyPayers} wallet(s)): ${s.why}`);
  if (!plan.adds.length) { console.log("\nnothing to add"); return; }
  if (!write) { console.log(`\ndry run: nothing written (add --write to list ${plan.adds.length} route(s))`); return; }

  writeFileSync(REPEAT_USE_FILE, withSlugsAdded(readFileSync(REPEAT_USE_FILE, "utf8"), plan.adds.map((a) => a.slug)));
  writeFileSync(SHAPES_FILE, withPinsAdded(readFileSync(SHAPES_FILE, "utf8"), plan.adds));
  console.log(`\nwrote ${plan.adds.length} route(s) to src/repeat-use-tools.js and scripts/repeat-use-shapes.json. Run:`);
  for (const t of ["test-repeat-use-shapes", "test-repeat-use-check", "test-repeat-use-accepts", "test-mpp-sessions-server"]) console.log(`  node scripts/${t}.js`);
  console.log("The daily paid check reads each live answer against its example: a field the tool documents as optional goes in MAY_BE_NULL (scripts/repeat-use-check.js).");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`steady-routes-to-repeat-use: ${String(e?.message || e).slice(0, 300)}`); process.exit(1); });
}
