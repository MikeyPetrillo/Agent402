#!/usr/bin/env node
// The live offer follows what the facilitators confirm, with no restart
// (src/rail-watch.js, wired in src/payments.js).
//
// Part 1, the watch on its own (a hand-driven clock): settings, re-admit,
// drop after answered reads, drop after failed reads, a round nobody answers,
// the backoff and the reads-per-hour bound, and the controls (an unconfigured
// network is never added, a confirmed rail is never touched). Leg F boots
// with Celo removed from PAYMENT_NETWORKS while every facilitator lists it:
// a network the configuration removed is never added.
// Part 2, the wire: a paid server against two stub facilitators (Base on one,
// Celo on the other), PAYMENT_NETWORKS naming base, celo and the retired
// optimism, each leg a fresh boot:
//   A. the Celo facilitator answers WITHOUT Celo at boot (not-advertised), then
//      lists it: Celo rejoins the 402 without a restart, and /api/rails,
//      /.well-known/x402, /api/pricing, /openapi.json and the railWatch word
//      follow; Optimism and Polygon, which it also lists, never join;
//   B. the reverse: Celo is offered at boot, the facilitator stops listing it:
//      it leaves the 402 and every derived surface, then rejoins when listed;
//   C. both facilitators stop answering: nothing is dropped, the word reads
//      unread;
//   D. the Celo facilitator's reads fail for several rounds while the other
//      answers: Celo is dropped (read-failed).
// Every leg: the Base accept is the same before and after.
//
//   node scripts/test-rail-watch.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { bootServer } from "./lib/boot-server.js";
import { createRailWatch, railWatchSettings, RAIL_WATCH_EVERY_MS, RAIL_WATCH_READS_PER_HOUR } from "../src/rail-watch.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(read, test, ms = 30_000, every = 100) {
  let v;
  for (const end = Date.now() + ms; ;) {
    try { v = await read(); } catch { v = undefined; }
    if (test(v) || Date.now() > end) return v;
    await sleep(every);
  }
}

const BASE = "eip155:8453", CELO = "eip155:42220", OPT = "eip155:10", POLYGON = "eip155:137";
const exact = (...nets) => ({ kinds: nets.map((network) => ({ x402Version: 2, scheme: "exact", network })), extensions: [], signers: {} });

// ---- Part 1: the watch ----------------------------------------------------------------
{
  const d = railWatchSettings({});
  ok(d.enabled && d.everyMs === RAIL_WATCH_EVERY_MS && d.everyMs === 600_000 && d.readsPerHour === RAIL_WATCH_READS_PER_HOUR && d.backoffMaxMs === 3_600_000, `defaults: on, every 10 minutes, at most ${d.readsPerHour} reads an hour each, backoff up to an hour`);
  ok(!railWatchSettings({ X402_RAIL_WATCH_MS: "off" }).enabled && !railWatchSettings({ X402_RAIL_WATCH_MS: "0" }).enabled, "X402_RAIL_WATCH_MS=off (or 0) turns it off");
  const j = railWatchSettings({ X402_RAIL_WATCH_MS: "junk", X402_RAIL_WATCH_MAX_READS_PER_HOUR: "500" });
  ok(j.everyMs === RAIL_WATCH_EVERY_MS && j.readsPerHour === RAIL_WATCH_READS_PER_HOUR && railWatchSettings({ X402_RAIL_WATCH_MAX_READS_PER_HOUR: "0" }).readsPerHour === RAIL_WATCH_READS_PER_HOUR, "junk, a zero or an over-large hourly bound read as the defaults");
}

/** A watch over fake clients, an in-memory offer and a hand clock. */
function rig({ configured = [BASE, CELO], offered = [BASE, CELO], clients, restoreAnswer = () => true, ...opts }) {
  let t = 1_000_000;
  const live = new Set(offered);
  const restored = [], dropped = [], lines = [];
  const w = createRailWatch({
    facilitators: clients, configured: () => configured, offered: () => new Set(live),
    restore: (c, by) => { const r = restoreAnswer(c, by); if (r === true) { live.add(c); restored.push([c, by.label]); } return r; },
    drop: (c, word) => { live.delete(c); dropped.push([c, word]); return true; },
    everyMs: 1000, now: () => t, log: (l) => lines.push(l), warn: (l) => lines.push(l),
    setTimer: (fn, ms) => ({ fn, ms, unref() {} }), clearTimer: () => {}, ...opts,
  });
  return { w, live, restored, dropped, lines, advance: (ms) => { t += ms; } };
}
const client = (state) => ({ getSupported: async () => { state.reads = (state.reads || 0) + 1; if (state.mode === "die") throw new Error("down"); return state.mode; } });

{
  // Dropped at boot while its facilitator answered (not-advertised), listed later: re-admitted.
  const a = { mode: exact(BASE) }, b = { mode: exact(OPT, POLYGON) };
  const r = rig({ offered: [BASE], clients: [{ client: client(a), label: "A" }, { client: client(b), label: "B" }] });
  await r.w.tick();
  ok(r.restored.length === 0 && r.w.status() === "dropped", `while no facilitator lists Celo nothing is restored and the word reads dropped (${r.w.status()})`);
  b.mode = exact(CELO, OPT, POLYGON);
  r.advance(1000); await r.w.tick();
  ok(JSON.stringify(r.restored) === JSON.stringify([[CELO, "B"]]), `once one lists it, Celo is restored by the facilitator that lists it (${JSON.stringify(r.restored)})`);
  ok(!r.live.has(OPT) && !r.live.has(POLYGON), "control: Optimism and Polygon, listed but never configured, are never added");
  ok(r.w.status() === "ok" && r.dropped.length === 0, "the word reads ok and nothing was dropped");
  ok(r.lines.some((l) => /rail watch: eip155:42220 is offered again - B lists it/.test(l)), "the log names the network and the facilitator");
}
{
  // Offered, then no longer listed: dropped after two answered rounds, never after one.
  const a = { mode: exact(BASE) }, b = { mode: exact(CELO) };
  const r = rig({ clients: [{ client: client(a), label: "A" }, { client: client(b), label: "B" }] });
  await r.w.tick();
  ok(r.dropped.length === 0 && r.restored.length === 0, "control: a confirmed rail is untouched");
  b.mode = exact(OPT);
  r.advance(1000); await r.w.tick();
  ok(r.dropped.length === 0 && r.live.has(CELO) && r.w.unconfirmed().includes(CELO), "one answered round without Celo drops nothing (one blip is not enough)");
  b.mode = exact(CELO);
  r.advance(1000); await r.w.tick();
  ok(r.w.unconfirmed().length === 0, "listed again: the count starts over");
  b.mode = exact(OPT);
  r.advance(1000); await r.w.tick();
  r.advance(1000); await r.w.tick();
  ok(JSON.stringify(r.dropped) === JSON.stringify([[CELO, "not-advertised"]]) && r.live.has(BASE), `two answered rounds in a row without Celo drop it, as not-advertised; Base stays (${JSON.stringify(r.dropped)})`);
  ok(r.w.status() === "dropped" && r.lines.some((l) => /rail watch: dropped eip155:42220 from the offer \(not-advertised\)/.test(l)), "the word reads dropped and the log says why");
  b.mode = exact(CELO);
  r.advance(1000); await r.w.tick();
  ok(r.live.has(CELO) && r.w.status() === "ok", "listed again: it rejoins and the word reads ok");
}
{
  // Listed again, but this process cannot take it back (Arc outside the boot
  // offer answers false every round): the word stays dropped round after
  // round, the network is held, and the log and the legend say a restart may
  // be what brings it back, never that it clears by itself.
  const a = { mode: exact(BASE) }, b = { mode: exact(CELO) };
  let canRestore = false;
  const r = rig({ offered: [BASE], clients: [{ client: client(a), label: "A" }, { client: client(b), label: "B" }], restoreAnswer: () => canRestore });
  for (let i = 0; i < 4; i++) { await r.w.tick(); r.advance(1000); }
  ok(r.restored.length === 0 && r.w.status() === "dropped" && JSON.stringify(r.w.held()) === JSON.stringify([CELO]), `a listed network the process cannot take back stays dropped over four rounds and is held (${r.w.status()}; ${JSON.stringify(r.w.held())})`);
  ok(r.lines.filter((l) => /lists eip155:42220, but this process cannot offer it now; .*may return only at the next restart/.test(l)).length === 1, "the log says once that it may return only at the next restart");
  const { FIELD_WORD_LEGEND, STATUS_WORD_LEGEND } = await import("../src/gateway-status-legend.js");
  ok(/restart/.test(FIELD_WORD_LEGEND.railWatch.dropped) && !/with no restart\.$/.test(FIELD_WORD_LEGEND.railWatch.dropped) && /restart/.test(STATUS_WORD_LEGEND.dropped), "the railWatch legend and the general dropped line name the restart case, not only a return by itself");
  canRestore = true;
  await r.w.tick();
  ok(r.live.has(CELO) && r.w.status() === "ok" && r.w.held().length === 0, "control: once a restore takes it, the word reads ok and nothing is held");
  b.mode = exact(OPT);
  const r2 = rig({ offered: [BASE], clients: [{ client: client(a), label: "A" }, { client: client({ mode: exact(OPT) }), label: "B" }], restoreAnswer: () => false });
  await r2.w.tick();
  ok(r2.w.status() === "dropped" && r2.w.held().length === 0, "control: a network no facilitator lists is dropped, not held");
}
{
  // Nobody answers: nothing changes, the word reads unread.
  const a = { mode: "die" }, b = { mode: "die" };
  const r = rig({ clients: [{ client: client(a), label: "A" }, { client: client(b), label: "B" }] });
  for (let i = 0; i < 6; i++) { await r.w.tick(); r.advance(100_000); }
  ok(r.dropped.length === 0 && r.live.has(BASE) && r.live.has(CELO) && r.w.status() === "unread", `six rounds with no facilitator answering drop nothing; the word reads unread (${r.w.status()})`);
}
{
  // The facilitator that lists Celo stops answering while the other answers: dropped after three rounds, read-failed.
  const a = { mode: exact(BASE) }, b = { mode: exact(CELO) };
  const r = rig({ clients: [{ client: client(a), label: "A", supported: exact(BASE) }, { client: client(b), label: "B", supported: exact(CELO) }], everyMs: 1000, backoffMaxMs: 1000 });
  b.mode = "die";
  await r.w.tick(); r.advance(1000); await r.w.tick();
  ok(r.dropped.length === 0, "two rounds with its facilitator's read failing drop nothing");
  r.advance(1000); await r.w.tick();
  ok(JSON.stringify(r.dropped) === JSON.stringify([[CELO, "read-failed"]]) && r.live.has(BASE), `the third drops it as read-failed; Base stays (${JSON.stringify(r.dropped)})`);
}
{
  // Backoff and the hourly bound.
  const a = { mode: "die" }, b = { mode: exact(BASE, CELO) };
  const r = rig({ clients: [{ client: client(a), label: "A" }, { client: client(b), label: "B" }], everyMs: 1000, backoffMaxMs: 8000, readsPerHour: 4 });
  for (let i = 0; i < 20; i++) { await r.w.tick(); r.advance(1000); }
  ok(a.reads === 4 && b.reads === 4, `no facilitator is read more than the hourly bound (A ${a.reads}, B ${b.reads} over 20 rounds)`);
  const c = { mode: "die" };
  const r2 = rig({ clients: [{ client: client(c), label: "C" }, { client: client({ mode: exact(BASE, CELO) }), label: "D" }], everyMs: 1000, backoffMaxMs: 4000, readsPerHour: 60 });
  const at = [];
  for (let i = 0; i < 16; i++) { const before = c.reads || 0; await r2.w.tick(); if ((c.reads || 0) > before) at.push(i); r2.advance(1000); }
  ok(JSON.stringify(at) === JSON.stringify([0, 1, 3, 7, 11, 15]), `a failing facilitator's reads space out, doubling to the ceiling (rounds ${at.join(", ")})`);
}
{
  // A restore that cannot be done now is tried again next round and said once.
  const b = { mode: exact(BASE, CELO) };
  let answer = false;
  const r = rig({ offered: [BASE], clients: [{ client: client(b), label: "B" }], restoreAnswer: () => answer });
  await r.w.tick(); r.advance(1000); await r.w.tick();
  ok(r.lines.filter((l) => /cannot offer it now/.test(l)).length === 1 && !r.live.has(CELO), "a refused restore is logged once and the rail stays out");
  answer = true;
  r.advance(1000); await r.w.tick();
  ok(r.live.has(CELO), "and it is asked again, so it rejoins when the restore can be done");
}
{
  // A hung read is held to the read timeout.
  let timeouts = 0;
  const hung = { getSupported: () => new Promise(() => {}) };
  const w = createRailWatch({ facilitators: [{ client: hung, label: "H" }], configured: () => [BASE], offered: () => new Set([BASE]), restore: () => true, drop: () => true, timeoutMs: 20, log: () => {}, warn: () => {}, setTimer: (fn, ms) => { if (ms === 20) timeouts++; return { h: setTimeout(fn, ms), unref() {} }; }, clearTimer: (t) => clearTimeout(t?.h) });
  await w.tick();
  ok(timeouts === 1 && w.status() === "unread", "a read that never answers ends at the read timeout");
}

// ---- Part 2: the wire -----------------------------------------------------------------
const stubs = [];
function stubFacilitator() {
  const state = { mode: "die", supported: 0, verifies: 0 };
  const srv = createServer((req, res) => {
    req.resume();
    const json = (status, body) => { res.writeHead(status, { "Content-Type": "application/json", Connection: "close" }); res.end(JSON.stringify(body)); };
    if (req.url === "/supported") {
      state.supported++;
      if (state.mode === "die") { res.writeHead(500, { Connection: "close" }); return res.end("Internal Server Error"); }
      return json(200, state.mode);
    }
    if (req.url === "/verify") { state.verifies++; return json(200, { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" }); }
    res.writeHead(404, { Connection: "close" }); return res.end();
  });
  stubs.push(srv);
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r(Object.assign(state, { url: `http://127.0.0.1:${srv.address().port}` }))));
}
const payai = await stubFacilitator();
const celo = await stubFacilitator();

const WATCH_MS = 300;
const boot = (label, extra = {}) => bootServer({
  stores: `rail-watch-${label}`,
  env: {
    FREE_MODE: "", NODE_ENV: "test",
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base,celo,optimism",
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", FACILITATOR_URL: "",
    PAYAI_FACILITATOR_URL: payai.url, CELO_FACILITATOR_URL: celo.url, CELO_FACILITATOR_KEY: "test-key",
    PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "", MPP_SECRET_KEY: "",
    PAYMENT_SETTLE_FALLBACK: "", X402_UPTO_NETWORKS: "", POSTHOG_API_KEY: "", REDIS_URL: "",
    NETWORK_PRICE_PREMIUMS: `${CELO}=0.001`, NETWORK_PRICE_FLOORS: "",
    X402_RAIL_RECHECK_MS: "off", X402_RAIL_WATCH_MS: String(WATCH_MS), X402_RAIL_WATCH_MAX_READS_PER_HOUR: "60",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    ...extra,
  },
});
const offerOf = async (url) => {
  const r = await fetch(`${url}/api/uuid`);
  const h = r.headers.get("payment-required");
  await r.arrayBuffer();
  const offer = h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null;
  return { status: r.status, offer, nets: new Set((offer?.accepts || []).map((a) => a.network)) };
};
const getJson = async (url, path) => (await fetch(`${url}${path}`)).json();
const railsOf = async (url) => (await getJson(url, "/api/rails")).rails || [];
const celoRail = async (url) => (await railsOf(url)).find((r) => r.caip2 === CELO);
const watchWord = async (url) => (await getJson(url, "/api/gateway-status")).railWatch?.status;
const surfaces = async (url) => {
  const wk = await getJson(url, "/.well-known/x402");
  const pricing = (await getJson(url, "/api/pricing")).payment || {};
  const m = /"premiumUsdByNetwork":(\{[^{}]{0,400}\})/.exec(JSON.stringify(await getJson(url, "/openapi.json")));
  return { wellKnown: wk.payment?.x402?.networks || [], wellKnownText: JSON.stringify(wk), pricing: pricing.networks || [], openapi: m ? JSON.parse(m[1]) : {} };
};
const baseAcceptOf = (o) => JSON.stringify((o.offer?.accepts || []).filter((a) => a.network === BASE));
const servers = [];

try {
  // ---- A. not-advertised at boot, listed later ----
  payai.mode = exact(BASE); celo.mode = exact(OPT, POLYGON);
  {
    const srv = await boot("a"); servers.push(srv);
    const first = await offerOf(srv.url);
    ok(first.status === 402 && first.nets.has(BASE) && !first.nets.has(CELO), `boot with the Celo facilitator answering without Celo: 402 without Celo (${[...first.nets].join(", ")})`);
    ok(/dropping eip155:42220 from the offered networks \(not-advertised\)/.test(srv.log()) && /rail watch: every facilitator's \/supported is read every/.test(srv.log()), "the boot log names the drop and the watch");
    ok(/PAYMENT_NETWORKS lists optimism: removed by code/.test(srv.log()), "control: the retired optimism entry is removed by code at boot");
    const waiting = await celoRail(srv.url);
    ok(waiting?.offered === false && waiting.reasonWord === "not-advertised" && /read again on a schedule/.test(waiting.reason || ""), `/api/rails says not-advertised and that it is read again on a schedule (${waiting?.reason})`);
    ok((await watchWord(srv.url)) === "dropped", "/api/gateway-status railWatch reads dropped");
    const before = await surfaces(srv.url);
    ok(!before.wellKnown.includes("celo") && !before.pricing.includes("celo") && !("celo" in before.openapi), "control: before the re-admit no derived surface names Celo");

    celo.mode = exact(CELO, OPT, POLYGON);
    const back = await until(() => celoRail(srv.url), (r) => r?.offered === true, 30_000);
    const after = await offerOf(srv.url);
    ok(back?.offered === true && after.status === 402 && after.nets.has(CELO) && after.nets.has(BASE), `Celo rejoins the 402 without a restart (${[...after.nets].join(", ")})`);
    ok(srv.exited() === null && /rail watch: eip155:42220 is offered again/.test(srv.log()), "same process, and the log says so");
    ok(!after.nets.has(OPT) && !after.nets.has(POLYGON), `control: Optimism (retired) and Polygon (not configured), though listed, never join (${[...after.nets].join(", ")})`);
    ok(baseAcceptOf(after) === baseAcceptOf(first), "control: the Base accept is the same before and after");
    const s = await surfaces(srv.url);
    ok(s.wellKnown.includes("celo") && s.pricing.includes("celo") && s.openapi.celo === 0.001 && !s.wellKnownText.includes(OPT), `/.well-known/x402, /api/pricing and /openapi.json follow (${s.wellKnown.join(", ")}; ${s.pricing.join(", ")})`);
    ok((await watchWord(srv.url)) === "ok", "and railWatch reads ok");
    const celoAccept = after.offer.accepts.find((a) => a.network === CELO);
    const now = Math.floor(Date.now() / 1000);
    const payload = { x402Version: 2, resource: after.offer.resource, accepted: celoAccept, payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x00000000000000000000000000000000000000aa", to: celoAccept.payTo, value: celoAccept.amount, validAfter: String(now - 60), validBefore: String(now + 600), nonce: "0x" + "22".repeat(32) } } };
    const v0 = celo.verifies;
    const paid = await fetch(`${srv.url}/api/uuid`, { headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payload)).toString("base64") } });
    await paid.arrayBuffer();
    ok(paid.status === 402 && celo.verifies === v0 + 1, `a Celo payment reaches the Celo facilitator's verify (${paid.status}, ${celo.verifies - v0} verify)`);
    await srv.stop();
  }

  // ---- B. offered at boot, then no longer listed, then listed again ----
  payai.mode = exact(BASE); celo.mode = exact(CELO);
  {
    const srv = await boot("b"); servers.push(srv);
    const first = await offerOf(srv.url);
    ok(first.nets.has(CELO) && first.nets.has(BASE) && (await watchWord(srv.url)) === "ok", "boot with both listed: Base and Celo offered, railWatch ok");
    celo.mode = exact(OPT);
    const gone = await until(() => celoRail(srv.url), (r) => r?.offered === false, 30_000);
    const after = await offerOf(srv.url);
    ok(gone?.offered === false && gone.reasonWord === "not-advertised" && after.status === 402 && !after.nets.has(CELO) && after.nets.has(BASE), `the facilitator stops listing Celo: it leaves the 402 without a restart (${[...after.nets].join(", ")}; ${gone?.reasonWord})`);
    ok(/rail watch: dropped eip155:42220 from the offer \(not-advertised\)/.test(srv.log()) && srv.exited() === null, "same process, and the log says why");
    ok(baseAcceptOf(after) === baseAcceptOf(first), "control: the Base accept is untouched");
    const s = await surfaces(srv.url);
    ok(!s.wellKnown.includes("celo") && !s.pricing.includes("celo") && !("celo" in s.openapi), `every derived surface drops it (${s.wellKnown.join(", ")}; ${s.pricing.join(", ")})`);
    ok((await watchWord(srv.url)) === "dropped", "railWatch reads dropped");
    celo.mode = exact(CELO);
    const back = await until(() => celoRail(srv.url), (r) => r?.offered === true, 30_000);
    ok(back?.offered === true && (await offerOf(srv.url)).nets.has(CELO) && (await watchWord(srv.url)) === "ok", "listed again: it rejoins and the word reads ok");
    await srv.stop();
  }

  // ---- C. nobody answers: nothing changes ----
  payai.mode = exact(BASE); celo.mode = exact(CELO);
  {
    const srv = await boot("c"); servers.push(srv);
    payai.mode = "die"; celo.mode = "die";
    const word = await until(() => watchWord(srv.url), (w) => w === "unread", 30_000);
    await sleep(WATCH_MS * 6);
    const o = await offerOf(srv.url);
    ok(word === "unread" && o.nets.has(BASE) && o.nets.has(CELO) && !/rail watch: dropped/.test(srv.log()), `with no facilitator answering nothing is dropped and railWatch reads unread (${word}; ${[...o.nets].join(", ")})`);
    await srv.stop();
  }

  // ---- D. the Celo facilitator's reads fail while the other answers ----
  payai.mode = exact(BASE); celo.mode = exact(CELO);
  {
    const srv = await boot("d"); servers.push(srv);
    celo.mode = "die";
    const gone = await until(() => celoRail(srv.url), (r) => r?.offered === false, 30_000);
    ok(gone?.offered === false && gone.reasonWord === "read-failed" && (await offerOf(srv.url)).nets.has(BASE), `reads that keep failing drop Celo as read-failed; Base stays (${gone?.reasonWord})`);
    await srv.stop();
  }

  // ---- E. switched off: the boot drop stands ----
  payai.mode = exact(BASE); celo.mode = exact(OPT);
  {
    const srv = await boot("e", { X402_RAIL_WATCH_MS: "off" }); servers.push(srv);
    celo.mode = exact(CELO);
    const reads = celo.supported;
    await sleep(WATCH_MS * 6);
    ok(celo.supported === reads && !(await offerOf(srv.url)).nets.has(CELO) && (await watchWord(srv.url)) === "off", `X402_RAIL_WATCH_MS=off: nothing is read again, Celo stays out and railWatch reads off (${celo.supported - reads} reads)`);
    await srv.stop();
  }

  // ---- F. a network the configuration removed is never added ----
  // PAYMENT_NETWORKS no longer names Celo (an owner removal) and still names
  // the code-retired optimism; every facilitator lists Celo, OP Mainnet and
  // the configured Polygon. The watch reads on, and neither removed network
  // reaches the 402 or any surface derived from the offer.
  payai.mode = exact(BASE, POLYGON, CELO, OPT); celo.mode = exact(CELO, OPT);
  {
    const srv = await boot("f", { PAYMENT_NETWORKS: "base,polygon,optimism" }); servers.push(srv);
    const reads = payai.supported;
    await until(() => payai.supported, (n) => n >= reads + 4, 30_000);
    const o = await offerOf(srv.url);
    const rails = await railsOf(srv.url);
    const s = await surfaces(srv.url);
    ok(o.status === 402 && o.nets.has(BASE) && o.nets.has(POLYGON), `control: the configured Base and Polygon are offered (${[...o.nets].join(", ")})`);
    ok(payai.supported >= reads + 4 && srv.exited() === null, `the watch read the facilitator again in the same process (${payai.supported - reads} reads)`);
    ok(!o.nets.has(CELO) && !o.nets.has(OPT), `Celo (removed from PAYMENT_NETWORKS) and OP Mainnet (retired by code), though every read lists them, never join the 402 (${[...o.nets].join(", ")})`);
    ok(!rails.some((r) => r.caip2 === CELO || r.caip2 === OPT), `nor /api/rails (${rails.map((r) => r.network).join(", ")})`);
    ok(!s.wellKnown.includes("celo") && !s.wellKnown.includes("optimism") && !s.wellKnownText.includes(OPT) && !s.wellKnownText.includes(CELO) && !s.pricing.includes("celo") && !s.pricing.includes("optimism"), `nor /.well-known/x402 or /api/pricing (${s.wellKnown.join(", ")}; ${s.pricing.join(", ")})`);
    ok(!/rail watch: eip155:(42220|10) is offered again/.test(srv.log()) && (await watchWord(srv.url)) === "ok", "the log never says either rejoined, and railWatch reads ok");
    await srv.stop();
  }
} catch (e) {
  failed++; console.error("FAIL -", e?.stack || e);
  for (const s of servers) if (s.exited() === null) console.error(s.log().slice(-3000));
} finally {
  for (const s of servers) await s.stop().catch(() => {});
  for (const s of stubs) s.close();
}
console.log(`\n${failed ? "FAILED" : "OK"}: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
