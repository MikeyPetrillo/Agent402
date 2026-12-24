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
const COMMANDS = {
  INCR: ([k]) => { const n = Number(data.get(k) || 0) + 1; data.set(k, String(n)); return `:${n}\r\n`; },
  DECR: ([k]) => { const n = Number(data.get(k) || 0) - 1; data.set(k, String(n)); return `:${n}\r\n`; },
  EXPIRE: () => ":1\r\n",
  GET: ([k]) => (data.has(k) ? `$${Buffer.byteLength(data.get(k))}\r\n${data.get(k)}\r\n` : "$-1\r\n"),
  SCAN: () => "*2\r\n$1\r\n0\r\n*0\r\n",
  SET: ([k, v]) => { data.set(k, v); return "+OK\r\n"; },
};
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
        const word = name.toUpperCase();
        if (word === "QUIT") { s.end("+OK\r\n"); continue; }
        s.write(COMMANDS[word] ? COMMANDS[word](args) : "+OK\r\n");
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
const { spend, connectionState, closeSharedRedis } = await import("../src/shared-limit.js");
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

// ---- closing while the server is away ---------------------------------------
{
  await down();
  await sleep(50);
  ok(await within(closeSharedRedis().then(() => "closed"), 5_000) === "closed", "closing the shared client during an outage ends");
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
