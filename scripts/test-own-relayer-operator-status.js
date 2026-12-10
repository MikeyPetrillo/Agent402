// Our own settlement relayers on the operator view of /api/gateway-status.
//
// The gas check (src/facilitator-gas.js) reads each relayer of ours (`own:
// true` rows: the Ink and Robinhood relayers) and feeds the readings to the
// failure monitor. Until now the operator view of `facilitatorFunds` carried
// only counts (relayersLow, relayersCovered, relayersUnread), so a relayer
// drifting toward its floor could not be read without the logs. The operator
// view now lists each relayer of ours: network, signer address, balanceEth,
// runway in settlements, status and the reading's time, with the minimum
// runway it is read against (FACILITATOR_GAS_MIN_SETTLEMENTS). The public
// answer is unchanged: the word and its alert, nothing else. Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import assert from "node:assert/strict";
import { createToolFailureMonitor } from "../src/tool-failure-monitor.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`ok - ${name}`); }
  catch (e) { fail++; console.error(`FAIL - ${name}: ${e?.stack || e}`); }
}
const T0 = 1_800_000_000_000;
// Example addresses only (never a wallet of ours in a tracked file).
const INK_RELAYER = "0x" + "12".repeat(20);
const RH_RELAYER = "0x" + "e4".repeat(20);
const THEIR_SIGNER = "0x" + "33".repeat(20);

const readings = (t) => [
  { network: "eip155:57073", facilitator: "own relayer (ink)", signer: INK_RELAYER, own: true, balanceEth: 0.0123, runway: 4100, status: "ok", followsAmbiguous: false, at: t },
  { network: "eip155:4663", facilitator: "own relayer", signer: RH_RELAYER, own: true, balanceEth: 0.0021, runway: 2500, status: "low", coversLowestPrice: true, at: t },
  { network: "eip155:4663", facilitator: "f.example", signer: THEIR_SIGNER, balanceEth: 0.5, runway: 90000, status: "ok", at: t },
];

await check("the operator view lists each relayer of ours with network, signer, balanceEth, runway and status", async () => {
  const m = createToolFailureMonitor({ now: () => T0, env: { FACILITATOR_GAS_MIN_SETTLEMENTS: "3000" } });
  m.noteRelayerGas(readings(T0));
  const full = await m.status({ fresh: true, full: true });
  const own = full.facilitatorFunds.ownRelayers;
  assert.ok(Array.isArray(own), `ownRelayers is a list (${JSON.stringify(full.facilitatorFunds)})`);
  assert.equal(own.length, 2, "only our own relayers, never a listed facilitator's signer");
  const ink = own.find((r) => r.network === "eip155:57073");
  const rh = own.find((r) => r.network === "eip155:4663");
  assert.deepEqual(Object.keys(ink).sort(), ["at", "balanceEth", "network", "runway", "signer", "status"]);
  assert.equal(ink.signer, INK_RELAYER);
  assert.equal(ink.balanceEth, 0.0123);
  assert.equal(ink.runway, 4100);
  assert.equal(ink.status, "ok");
  assert.equal(ink.at, new Date(T0).toISOString());
  assert.equal(rh.signer, RH_RELAYER);
  assert.equal(rh.status, "low");
  assert.equal(rh.runway, 2500);
  assert.equal(full.facilitatorFunds.minRunway, 3000, "the floor the runway is read against, from FACILITATOR_GAS_MIN_SETTLEMENTS");
  assert.ok(!JSON.stringify(own).includes(THEIR_SIGNER), "a listed facilitator's signer is not in the list");
});

await check("an unread relayer of ours is listed with its last balance and status unread", async () => {
  const m = createToolFailureMonitor({ now: () => T0, env: {} });
  m.noteRelayerGas([{ network: "eip155:57073", facilitator: "own relayer (ink)", signer: INK_RELAYER, own: true, balanceEth: null, runway: null, status: "unread", at: T0 }]);
  const full = await m.status({ fresh: true, full: true });
  assert.deepEqual(full.facilitatorFunds.ownRelayers, [{ network: "eip155:57073", signer: INK_RELAYER, balanceEth: null, runway: null, status: "unread", at: new Date(T0).toISOString() }]);
  assert.equal(full.facilitatorFunds.minRunway, 500, "the code default with no variable set");
});

await check("control: no relayer of ours reads an empty list", async () => {
  const m = createToolFailureMonitor({ now: () => T0, env: {} });
  m.noteRelayerGas([readings(T0)[2]]);
  const full = await m.status({ fresh: true, full: true });
  assert.deepEqual(full.facilitatorFunds.ownRelayers, []);
});

await check("the public answer is unchanged: facilitatorFunds carries its word and alert only", async () => {
  const m = createToolFailureMonitor({ now: () => T0, env: {} });
  m.noteRelayerGas(readings(T0));
  const pub = await m.status({ fresh: true });
  assert.deepEqual(Object.keys(pub.facilitatorFunds).sort(), ["alert", "status"]);
  const text = JSON.stringify(pub);
  assert.ok(!text.includes(INK_RELAYER) && !text.includes(RH_RELAYER) && !/balanceEth|runway|ownRelayers|minRunway/.test(text), `no address, balance or runway publicly (${text})`);
});

await check("server.js reads the operator view only for the operator (operatorView), the probe token never", () => {
  const src = serverSource();
  assert.match(src, /const full = probeRead \? false : operatorView\(req, res\);/);
  assert.match(src, /toolFailureMonitor\(\)\.status\(\{ full \}\)/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
