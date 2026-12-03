#!/usr/bin/env node
// What each spending wallet paid to each recipient address in a calendar
// year, read from the chains (src/payee-totals.js). Private bookkeeping: the
// output goes to this terminal or a local file, never to a public surface,
// and no recipient or seller name belongs in a tracked file.
//
//   node scripts/payee-yearly-totals.js --year 2026 [--max-calls 60] [--steps 1] [--out totals.json]
//
// Wallet addresses come from the environment (X402_UPSTREAM_BUYER_ADDRESS,
// TEMPO_UPSTREAM_BUYER_ADDRESS, SOLANA_UPSTREAM_BUYER_ADDRESS,
// ALGORAND_UPSTREAM_BUYER_ADDRESS, or the wallets' keys where those are set;
// SOR_EVM_CHAINS names the router's other EVM chains). Progress is kept in
// PAYEE_TOTALS_FILE (default ./payee-totals-progress.json here), so a run
// that stops is continued by the next one: each step spends at most
// --max-calls chain reads, and --steps runs several in a row.
import { writeFileSync, readFileSync, renameSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function parseArgs(argv) {
  const out = { year: new Date().getUTCFullYear(), maxCalls: 60, steps: 1, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === "--year") { out.year = Number(v); i++; }
    else if (a === "--max-calls") { out.maxCalls = Number(v); i++; }
    else if (a === "--steps") { out.steps = Number(v); i++; }
    else if (a === "--out") { out.out = String(v || ""); i++; }
    else throw new Error(`unknown argument ${JSON.stringify(a).slice(0, 40)}`);
  }
  if (!Number.isInteger(out.year) || !(out.maxCalls >= 1) || !Number.isInteger(out.steps) || out.steps < 1 || out.steps > 500) throw new Error("usage: --year YYYY [--max-calls N] [--steps 1..500] [--out file]");
  return out;
}

/** A plain local file as the progress store (written whole, then renamed into place). */
export function fileStore(file) {
  return {
    load: async () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}),
    save: async (body) => { const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 }); renameSync(tmp, file); return true; },
  };
}

export async function run(args, { env = process.env, log = console.log, deps = null } = {}) {
  const m = deps || await import("../src/payee-totals.js");
  const store = fileStore(String(env.PAYEE_TOTALS_FILE || "").trim() || "payee-totals-progress.json");
  const { wallets, unread } = await m.spendingWalletsFromEnv(env);
  if (!wallets.length) throw new Error("no spending wallet address is set in the environment");
  if (unread.length) log(`wallets whose address could not be read: ${unread.join(", ")}`);
  const readers = await m.payeeTotalsReaders(wallets, env);
  let last = null;
  for (let i = 0; i < args.steps; i++) {
    last = await m.payeeTotalsStep({ year: args.year, wallets, readers, store, maxCalls: args.maxCalls });
    log(`step ${i + 1}: ${last.calls} reads; ${last.wallets.map((w) => `${w.chain} ${w.state}`).join(", ")}`);
    if (last.wallets.every((w) => w.state === "complete" || w.state === "caught-up" || w.state === "error")) break;
  }
  const view = m.payeeTotalsView(await store.load(), args.year, { flagAtUsd: env.PAYEE_TOTALS_MARK_USD });
  if (args.out) { writeFileSync(args.out, JSON.stringify(view, null, 2), { mode: 0o600 }); log(`wrote ${args.out}`); }
  else log(JSON.stringify(view, null, 2));
  return { last, view };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(parseArgs(process.argv.slice(2))).catch((e) => { console.error(String(e?.message || e).slice(0, 300)); process.exit(1); });
}
