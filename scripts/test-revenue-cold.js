// /revenue after a restart: the saved last-good reading is served while the
// multi-chain scan runs, and every rail is bounded as a whole, so one slow rail
// cannot keep the scan from finishing (2026-10-01: every cold visit waited
// out the 25 s deadline and /api/revenue answered 500).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { lastGoodSnapshot, EVM, scannedEvmKeys } from "../src/revenue-live.js";
import { RAILS, RETIRED_RAILS, isRetiredNetwork } from "../src/rails.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };

const lg = { asOf: "2026-10-01T20:00:00.000Z", rails: [{ rail: "Base", balance: 12.5, balanceAsOf: "2026-10-01T19:59:00.000Z", recent: [] }, { rail: "Solana", balance: 3, recent: [] }] };
const snap = lastGoodSnapshot(lg);
ok(snap.stale === true && snap.rails.every((r) => r.staleBalance === true) && snap.totalUsd === 15.5, "the saved reading is served, every balance marked stale, totals recomputed");
ok(snap.rails[1].balanceAsOf === lg.asOf && snap.rails[0].balanceAsOf === "2026-10-01T19:59:00.000Z", "each balance keeps the time it was read");

const src = readFileSync(new URL("../src/revenue-live.js", import.meta.url), "utf8");
const fn = src.slice(src.indexOf("export async function revenueSnapshot"), src.indexOf("export function lastGoodSnapshot"));
ok(fn.indexOf("if (diskLastGood?.rails?.length) return lastGoodSnapshot(diskLastGood);") > fn.indexOf("if (cached) return cached;") && fn.indexOf("return lastGoodSnapshot(diskLastGood)") < fn.indexOf("await Promise.race([\n    refreshing,"), "a cold snapshot serves the saved reading before it would wait on the scan");
const refresh = src.slice(src.indexOf("async function refreshSnapshot"));
ok(/const evmKeys = scannedEvmKeys\(\);/.test(refresh) && /Promise\.all\(evmKeys\.map\(evm\)\)/.test(refresh) && /const evm = \(name\) => bounded\(/.test(refresh) && RAILS.filter((r) => r.caip2.startsWith("eip155:")).length === scannedEvmKeys().length && /bounded\("Solana", solanaRail/.test(refresh) && /bounded\("Stellar", stellarRail/.test(refresh) && /bounded\("Algorand", algorandRail/.test(refresh), "every rail is bounded as a whole");
// A retired rail (src/rails.js RETIRED_RAILS) is no longer scanned live, and
// its read config stays for history (the ledger and refunds read it).
ok(RETIRED_RAILS.length > 0 && RETIRED_RAILS.every((r) => Object.keys(EVM).some((k) => isRetiredNetwork(k) && (k === r.key || k === r.caip2 || k === r.name.toLowerCase()))) && !scannedEvmKeys().some((k) => isRetiredNetwork(k)) && Object.keys(EVM).length === scannedEvmKeys().length + RETIRED_RAILS.length, "every retired rail keeps its read config and is not scanned live");

console.log(`\ntest-revenue-cold: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
