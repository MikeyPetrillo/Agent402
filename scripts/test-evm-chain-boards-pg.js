// The other-chain boards (src/evm-chain-boards.js) against a REAL state
// database: production has no /data volume, so the reading must land in the
// state database and come back after a restart.
//   * with STATE_DATABASE_URL the document's backend is the database, and a
//     rebuild's reading is the row `evm-chain-boards.json` (no file is written
//     under /data, the production default path)
//   * a fresh process (a restart) loads the same counts from the row
//   * a fresh process at a slot adopts a reading saved inside the freshness
//     window instead of reading the chains again; an older one is not adopted
//   STATE_DATABASE_URL=postgres://... node scripts/test-evm-chain-boards-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { requireTestPg } from "./lib/test-pg.js";
import { childJson } from "./lib/child-json.js";
requireTestPg({ label: "test-evm-chain-boards-pg" });
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const guard = setTimeout(() => { console.error("FAIL - the suite did not finish in time"); process.exit(1); }, 120_000);

// The production default path, on purpose: the database must take the write.
delete process.env.EVM_CHAIN_BOARDS_FILE;
const fileExistedBefore = existsSync("/data/evm-chain-boards.json");
const sdb = await import("../src/state-db.js");
await sdb.stateDb();
const B = await import("../src/evm-chain-boards.js");

ok(B.EVM_CHAIN_BOARDS_FILE === "/data/evm-chain-boards.json", "the default path is the production one");
ok(B.evmChainBoardsBackend() === "pg", "with a state database the reading's backend is the database");

const seller = "0x" + "b".repeat(40);
const scan = async (opts) => ({ asOf: "2026-12-12T01:00:00.000Z", walletsQueried: 3, walletEvidence: { [seller]: { callsSettled: opts.chain === "polygon" ? 11 : 1 } }, rpcScan: { getLogsCalls: 4, failedCalls: 0, hosts: { "rpc.example": 4 } } });
const chains = B.evmBoardChains().chains;
const snap = await B.refreshEvmChainBoards({ payTosFor: async () => new Map(), scan, chains, log: () => {} });
ok(await B.flushEvmChainBoards(), "the save landed");
const row = await sdb.documents.get("evm-chain-boards.json");
ok(row && row.body?.chains?.["eip155:137"]?.transfers7d === 11 && row.body.generatedAt === snap.generatedAt, "the rebuild's reading is the database row evm-chain-boards.json");
ok(fileExistedBefore || !existsSync("/data/evm-chain-boards.json"), "no file is written under /data");

// A restart: a fresh process with the same database loads the counts.
const here = fileURLToPath(new URL(".", import.meta.url));
const child = (code) => childJson(execFileSync(process.execPath, ["--input-type=module", "-e", code], { cwd: `${here}..`, env: { ...process.env, EVM_CHAIN_BOARDS: "" }, encoding: "utf8", timeout: 60_000 }));
const modUrl = new URL("../src/evm-chain-boards.js", import.meta.url).href;
const restarted = child(`const B = await import(${JSON.stringify(modUrl)}); const loaded = await B.loadEvmChainBoards(); const s = B.evmChainBoardsSnapshot(); console.log(JSON.stringify({ loaded, backend: B.evmChainBoardsBackend(), generatedAt: s?.generatedAt, poly: s?.chains?.["eip155:137"]?.transfers7d, n: Object.keys(s?.chains || {}).length })); process.exit(0);`);
ok(restarted.loaded === true && restarted.backend === "pg" && restarted.generatedAt === snap.generatedAt && restarted.poly === 11 && restarted.n === chains.length, `a restarted process serves the saved counts (${JSON.stringify(restarted)})`);

// At a slot: a fresh process adopts a reading saved inside the freshness window...
const adopt = child(`const B = await import(${JSON.stringify(modUrl)}); const a = await B.adoptFreshStored(${snap.generatedAt} + 60_000); console.log(JSON.stringify({ a, poly: B.evmChainBoardsSnapshot()?.chains?.["eip155:137"]?.transfers7d })); process.exit(0);`);
ok(adopt.a === true && adopt.poly === 11, "a slot inside the freshness window adopts the saved reading (no chain read)");
// ...and not one older than it (control).
const stale = child(`const B = await import(${JSON.stringify(modUrl)}); const a = await B.adoptFreshStored(${snap.generatedAt} + 24 * 3600_000); console.log(JSON.stringify({ a })); process.exit(0);`);
ok(stale.a === false, "control: a saved reading older than the window is not adopted, the slot reads the chains");

clearTimeout(guard);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
