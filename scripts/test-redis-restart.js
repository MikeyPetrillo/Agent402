#!/usr/bin/env node
// A Redis that restarts is reached again by the same process.
//
//   node scripts/test-redis-restart.js
//
// The server here is a small RESP server of this suite's own, so the restart is
// real to the client (its sockets drop, the port refuses, the same port answers
// again) and no redis binary is needed. While it is away the shared counter
// refuses (fail closed) and the cache misses, both promptly; once it is back
// both work again without a new process, on one connection each.
import "./lib/offline-stores.js"; // the one Redis here is the stand-in below (see the file)
import net from "node:net";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.log(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a RESP server that can stop and return on its port ---------------------
const data = new Map();
const expiring = new Set(); // keys given a TTL
const COMMANDS = new Map(Object.entries({
  INCR: ([k]) => { const n = Number(data.get(k) || 0) + 1; data.set(k, String(n)); return `:${n}\r\n`; },
  DECR: ([k]) => { const n = Number(data.get(k) || 0) - 1; data.set(k, String(n)); return `:${n}\r\n`; },
  EXPIRE: ([k]) => { expiring.add(k); return ":1\r\n"; },
  GET: ([k]) => (data.has(k) ? `$${Buffer.byteLength(data.get(k))}\r\n${data.get(k)}\r\n` : "$-1\r\n"),
  SCAN: () => "*2\r\n$1\r\n0\r\n*0\r\n",
  EVAL: ([, , k, v]) => { if (data.get(k) !== v) return ":0\r\n"; data.delete(k); return ":1\r\n"; }, // delete if it holds v
  SET: ([k, v]) => { data.set(k, v); return "+OK\r\n"; },
}));
function readCommand(buf) { // [args, bytes read] or null
  let at = 0;
  const line = () => { const e = buf.indexOf("\r\n", at); if (e < 0) return null; const s = buf.toString("utf8", at, e); at = e + 2; return s; };
  const head = line();
  if (head === null) return null;
  const args = [];
  for (let i = 0; i < Number(head.slice(1)); i++) {
    const size = line();
    if (size === null) return null;
    const n = Number(size.slice(1));
    if (buf.length < at + n + 2) return null;
    args.push(buf.toString("utf8", at, at + n));
    at += n + 2;
  }
  return [args, at];
}
// Stalled: the sockets stay open and take commands, which run only on resume.
let stalled = false;
const waiting = [];
function resume() { stalled = false; for (const run of waiting.splice(0)) run(); }
const sockets = new Set();
let server = null, port = 0;
async function up() {
  server = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (let c; (c = readCommand(buf)); ) {
        buf = buf.subarray(c[1]);
        const [name, ...args] = c[0];
        const word = name.toUpperCase(), command = COMMANDS.get(word);
        const run = () => { if (word === "QUIT") s.end("+OK\r\n"); else s.write(typeof command === "function" ? command(args) : "+OK\r\n"); };
        if (stalled) waiting.push(run); else run();
      }
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  port = server.address().port;
}
async function down() {
  const closed = new Promise((r) => server.close(r));
  for (const s of sockets) s.destroy();
  await closed;
}

await up();
process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
process.env.REPLAY_CLAIM_OP_MS = "1000"; // no limit of another store reaches the ones read below
const { spend, peek, refund, connectionState, closeSharedRedis, getSkippableRedisClient } = await import("../src/shared-limit.js");
const { cacheGet, cacheSet, cacheEnabled } = await import("../src/cache.js");
const { makeBatchStores } = await import("../src/batch-settlement.js");

const HOUR = 3600;
const take = () => spend("restart", "k", 1_000_000, HOUR);
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "late")]);
async function until(fn, ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) { if (await within(fn(), 5_000) === true) return true; await sleep(50); }
  return false;
}
const counted = async () => (await take()).degraded === false;
const cacheWorks = async () => { await cacheSet("ck", { n: 1 }, HOUR); return (await cacheGet("ck"))?.n === 1; };
// A store built once and kept for the life of the process, as the voucher store is.
const held = (await makeBatchStores("redis")).storage;
const CHANNEL = `0x${"ab".repeat(32)}`;
const heldAnswers = () => held.get(CHANNEL).then((v) => (v === undefined ? "read" : "wrong"), () => "refused");

ok(await counted() && await cacheWorks(), "CONTROL: the counter and the cache work against the server");
ok(await heldAnswers() === "read" && (await held.list()).length === 0, "CONTROL: a store built at boot reads and lists through the shared client");

// ---- a short restart, with calls made while it is away ----------------------
{
  await down();
  // Not awaited one by one: the calls land across the client's reconnects.
  const calls = [];
  for (let i = 0; i < 8; i++) { calls.push(within(take(), 5_000)); await sleep(50); }
  const read = within(cacheGet("ck"), 5_000);
  const answers = await Promise.all(calls);
  ok(answers.every((a) => a !== "late" && a.limited === true && a.degraded === true), `while the server is away every call is refused, and promptly (${answers.map((a) => (a === "late" ? "late" : a.limited)).join()})`);
  ok(await read === null, "and a cache read is a miss, not a wait");
  await up();
  ok(await until(counted, 10_000), "the counter counts again once the server is back");
  ok(await until(cacheWorks, 10_000), "the cache works again once the server is back");
  ok(await within(heldAnswers(), 5_000) === "read", "a store built before the restart works after it");
}

// ---- an outage longer than the client's own reconnects ----------------------
{
  await down();
  const gaveUp = await until(async () => { await take(); await cacheGet("ck"); return connectionState().connected === false && !cacheEnabled(); }, 30_000);
  ok(gaveUp, "a long outage is recorded: the counter reads not connected, the cache off");
  ok(await within(heldAnswers(), 5_000) === "refused", "the store built at boot refuses while the server is away");
  await up();
  const now = Date.now;
  Date.now = () => now() + 31_000; // the retry cooldown has passed
  ok(await until(counted, 10_000), "after the cooldown the counter counts again");
  ok(cacheEnabled() && await until(cacheWorks, 10_000), "after the cooldown the cache works again");
  await sleep(2_500); // longer than any reconnect delay of a client left behind
  ok(sockets.size === 2, `one connection for the counter and one for the cache, none left behind (${sockets.size})`);
  Date.now = now;
}

// ---- a server that keeps its sockets open and stops answering ---------------
{
  ok(await until(counted, 10_000), "CONTROL: the counter counts before the server stalls");
  const { createCredits } = await import("../src/credits.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const session = { id: "cs_stall", mode: "payment", payment_status: "paid", payment_intent: "pi_stall", customer: "cus_stall", customer_details: { email: "stall@buyer.example", address: { country: "US" } }, metadata: { credits_pack: "credits-20" } };
  const stripe = {
    checkout: { sessions: { retrieve: async () => session } },
    paymentIntents: { retrieve: async () => ({ id: "pi_stall", latest_charge: { amount: 2000, amount_refunded: 0, payment_method_details: { card: { fingerprint: "fp_stall" } } } }) },
    customers: { listTaxIds: async () => ({ data: [] }) },
    refunds: { create: async () => ({ id: "re_stall", status: "succeeded" }) },
  };
  const credits = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: mkdtempSync(join(tmpdir(), "a402-stall-")), log: () => {} });

  stalled = true;
  const t0 = performance.now();
  const spent = await within(spend("stall", "k", 1, HOUR), 6_000);
  ok(spent !== "late" && spent.limited === true && spent.degraded === true, `a spend the server never answers is refused, not held (${spent === "late" ? "late" : JSON.stringify(spent)}, ${Math.round(performance.now() - t0)} ms)`);
  const seen = await within(peek("stall", "k", 1, HOUR), 6_000);
  ok(seen !== "late" && seen.degraded === true, "a peek is answered the same way");
  ok(await within(refund("restart", "k", HOUR).then(() => "done"), 6_000) === "done", "a refund ends");
  // The voucher store and a credits purchase wait for the store: neither
  // decides without it, whatever the counters' own limit is.
  let settled = 0;
  const waits = [heldAnswers(), credits.claim("cs_stall")].map((p) => p.finally(() => { settled++; }));
  await sleep(4_000);
  ok(settled === 0, `the voucher store and a credits purchase wait out a pause (${settled} answered during it)`);
  resume();
  const [voucher, claimed] = await within(Promise.all(waits), 6_000);
  ok(voucher === "read" && claimed?.status === "minted", `and both finish once it answers (${voucher}, ${claimed?.status})`);
  ok(![...data.keys()].some((k) => k.includes("credits-buyer")), "the purchase's lock is released");
  await sleep(300);
  // The counters skip a store that did not answer for a few seconds, then ask it again (src/shared-limit.js).
  const shared = await until(async () => (await getSkippableRedisClient()) !== null, 12_000);
  ok(shared, "the counters use the store again within seconds of its answering");
  const after = await spend("stall", "k", 1, HOUR);
  ok(after.limited === false && after.count === 1, `a unit taken after its caller was refused is given back (${JSON.stringify(after)})`);
  const key = [...data.keys()].find((k) => k.includes("stall:k"));
  ok(Boolean(key) && expiring.has(key), "and its key still expires");
}

// ---- closing while the server is away ---------------------------------------
{
  await down();
  await sleep(50);
  ok(await within(closeSharedRedis().then(() => "closed"), 5_000) === "closed", "closing the shared client during an outage ends");
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
