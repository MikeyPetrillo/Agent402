// src/idempotency-store.js: the answers and in-flight claims the idempotency
// middleware keeps. The local store keeps exactly the old Map semantics (TTL,
// FIFO eviction by entries and bytes, one in-flight claim per key). The shared
// store puts both in Redis with the same life, so a retry that lands on
// another container still replays and a duplicate still gets its 409. Both
// are also written to the local store, so a Redis outage (cooldown or a
// throwing client) never forgets an answer or locks a released claim. The Redis
// half runs against REDIS_URL (required under CI).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { waitUntil } from "./lib/wait-until.js";
import { createLocalIdempotencyStore, createIdempotencyStore, IDEM_TTL_MS, PENDING_REMOVALS_DOC, PENDING_REMOVALS_MAX, PENDING_REMOVAL_STUCK_MS } from "../src/idempotency-store.js";
import { createJsonDocument } from "../src/json-document.js";
import { withLargeAnswers } from "../src/idempotency-large.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- local ------------------------------------------------------------------
{
  const s = createLocalIdempotencyStore({ ttlMs: 300, maxEntries: 3, maxBytes: 1000 });
  ok((await s.get("a")) === null, "local: miss reads null");
  await s.set("a", { v: 1 }, 100);
  ok((await s.get("a")).v === 1, "local: hit replays the body");
  await s.set("b", { v: 2 }, 100); await s.set("c", { v: 3 }, 100); await s.set("d", { v: 4 }, 100);
  ok((await s.get("a")) === null && (await s.get("d")).v === 4 && s.size() === 3, "local: FIFO eviction by entry count");
  await s.set("big", { v: 5 }, 900);
  // b and c go (300 + 900 > 1000 until 100 + 900 fits); d stays: the oldest go first, only as many as needed.
  ok(s.size() === 2 && (await s.get("big")).v === 5 && (await s.get("d")).v === 4 && (await s.get("c")) === null, "local: eviction by total bytes, oldest first, only as many as needed");
  await sleep(350);
  ok((await s.get("big")) === null, "local: an entry expires at the ttl");
  ok(await s.claim("k") === true && await s.claim("k") === false, "local: the second in-flight claim is refused");
  await s.release("k");
  ok(await s.claim("k") === true, "local: a released key can be claimed again");
  s.stop();
  ok(IDEM_TTL_MS === 10 * 60 * 1000, "the shared ttl is ten minutes");
}
// ---- shared, no Redis: falls back to local ------------------------------------
// With no Redis configured the store is per-process, exactly as before Redis:
// a retry that lands on the OTHER container during a deploy overlap finds
// nothing and runs again. That cross-container gap is accepted only for the
// no-Redis case; with Redis configured the answers and claims are written to
// both stores (below), so a Redis outage never weakens the per-process guard.
{
  const local = createLocalIdempotencyStore({ ttlMs: 1000 });
  const s = createIdempotencyStore({ redis: async () => null, local });
  await s.set("x", { v: 9 }, 10);
  ok((await s.get("x")).v === 9 && (await local.get("x")).v === 9, "shared without Redis: the local store serves");
  ok(await s.claim("y") === true && await s.claim("y") === false, "shared without Redis: claims are local");
  await s.release("y");
  // A Redis that answers but misses (an answer stored during its cooldown lives locally) still replays.
  const missing = createIdempotencyStore({ redis: async () => ({ get: async () => null, set: async () => "OK", del: async () => 1, expire: async () => 1 }), local });
  await local.set("cool", { v: 7 }, 10);
  ok((await missing.get("cool")).v === 7, "a Redis miss falls through to the local store");
  ok(await missing.renew("any") === true && await local.renew("any") === true, "renew is accepted by both stores");
  const failing = createIdempotencyStore({ redis: async () => { throw new Error("down"); }, local });
  await failing.set("z", { v: 1 }, 10);
  ok((await failing.get("z")).v === 1, "a Redis client that throws falls back to local, never to no guard");
  s.stop(); failing.stop();
}
// ---- shared, Redis that goes away: never weaker than the local store ---------
{
  const kv = new Map();
  let up = true;
  const deletes = [];
  const fake = {
    get: async (k) => { if (!up) throw new Error("down"); return kv.get(k) ?? null; },
    set: async (k, v, o) => { if (!up) throw new Error("down"); if (o?.NX && kv.has(k)) return null; kv.set(k, v); return "OK"; },
    del: async (k) => { if (!up) throw new Error("down"); deletes.push(k); return kv.delete(k) ? 1 : 0; },
    expire: async () => { if (!up) throw new Error("down"); return 1; },
  };
  // getSharedRedisClient() answers null during its 30 s cooldown; a client
  // whose commands throw is the other shape of the same outage.
  for (const shape of ["cooldown", "throwing"]) {
    up = true; kv.clear();
    const s = createIdempotencyStore({ redis: async () => (shape === "cooldown" && !up ? null : fake), releaseRetryMs: 20 });
    await s.set("ans", { paid: "answer" }, 20);
    up = false;
    ok((await s.get("ans"))?.paid === "answer", `${shape}: an answer stored while Redis was up replays while it is down`);
    up = true;
    ok(await s.claim("c") === true, `${shape}: first claim wins`);
    ok(await s.claim("c") === false, `${shape}: a duplicate in flight is refused`);
    up = false; await s.release("c"); up = true;
    ok(await s.claim("c") === true, `${shape}: a claim released while Redis was down does not lock the key for 120 s`);
    await s.release("c");
    // Released while down, never claimed again: the Redis key is deleted by the retry.
    ok(await s.claim("d") === true, `${shape}: claim d`);
    up = false; await s.release("d"); up = true;
    await sleep(80);
    ok(!kv.has("idem:f:d"), `${shape}: a Redis delete that failed is retried later`);
    // Down while claiming: the local claim still guards this process.
    up = false;
    ok(await s.claim("e") === true && await s.claim("e") === false, `${shape}: with Redis down a duplicate in this process is still refused`);
    await s.release("e"); up = true;
    s.stop();
  }
  // Redis that answers but whose claim this process already holds locally:
  // a same-process duplicate is refused even if Redis lost the key.
  {
    kv.clear(); up = true;
    const s = createIdempotencyStore({ redis: async () => fake });
    ok(await s.claim("g") === true, "claim g");
    kv.delete("idem:f:g");
    ok(await s.claim("g") === false, "a same-process duplicate is refused even when Redis lost the claim");
    await s.release("g"); s.stop();
  }
  // A claim taken locally while Redis was down never deletes the Redis claim
  // another container took for the same key meanwhile.
  {
    kv.clear(); up = false;
    const A = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 20 });
    const B = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 20 });
    ok(await A.claim("h") === true, "A claims h locally while Redis is down");
    up = true;
    ok(await B.claim("h") === true, "B claims h in Redis");
    await A.release("h"); await sleep(60);
    ok(kv.has("idem:f:h"), "A's release leaves B's Redis claim in place");
    await B.release("h"); A.stop(); B.stop();
  }
}
// ---- shared, a store that pauses: a claim sent and never answered -----------
// The store holds every command while paused and runs them in order once it
// answers (CLIENT PAUSE). A claim sent while it is paused passes its bound
// (the local claim guards this process) and lands once the pause ends, under
// this call's own token. Its release drops it by that token, so the same
// call sent again once the store answers (an answer that was not a 200 is
// not stored, so it runs again) is claimed, never refused 409 as in flight
// for the claim's whole life. A name another container holds is never
// dropped by a call whose own claim was only sent.
{
  const kv = new Map();
  let paused = false;
  const queued = [];
  const run = (fn) => (paused ? new Promise((r) => queued.push(() => r(fn()))) : Promise.resolve().then(fn));
  const unpause = () => { paused = false; for (const f of queued.splice(0)) f(); };
  const fake = {
    get: (k) => run(() => kv.get(k) ?? null),
    set: (k, v, o = {}) => run(() => { if (o.NX && kv.has(k)) return null; kv.set(k, v); return "OK"; }),
    del: (k) => run(() => (kv.delete(k) ? 1 : 0)),
    expire: () => run(() => 1),
    // The store's own compare-and-delete (one command, as on a real Redis).
    eval: (script, { keys, arguments: args }) => run(() => (/'del'/.test(script) && kv.get(keys[0]) === args[0] ? (kv.delete(keys[0]) ? 1 : 0) : 0)),
  };
  const keep = setInterval(() => {}, 1000); // a command's bound alone does not hold the loop
  try {
    const A = createIdempotencyStore({ redis: async () => fake, opTimeoutMs: 40, releaseRetryMs: 20 });
    paused = true;
    ok(await A.claim("p") === true, "paused store: a claim whose answer never comes is guarded by this process's own claim");
    await A.release("p"); // the run ended on a refusal: nothing was stored for it
    unpause();
    await sleep(10);
    ok(!kv.has("idem:f:p"), `paused store: the claim that landed once the store answered is dropped by its own token (left: ${kv.get("idem:f:p") ?? "none"})`);
    ok(await A.claim("p") === true, "paused store: so the same call sent again is claimed, never refused as still running");
    await A.release("p");
    const B = createIdempotencyStore({ redis: async () => fake, opTimeoutMs: 40, releaseRetryMs: 20 });
    ok(await B.claim("p") === true, "paused store: and another container claims it too once that run is released");
    await B.release("p");
    // The release is the one never answered, and the retry runs before the claim lands: still by token.
    paused = true;
    ok(await A.claim("q") === true, "paused store: claim q");
    await A.release("q");
    await sleep(60); // the release's retry passes its bound too
    unpause();
    await sleep(60);
    ok(!kv.has("idem:f:q") && await B.claim("q") === true, "paused store: a release whose drop passed its bound is retried by token and the name is free");
    await B.release("q");
    // Another container holds the name: a call whose own claim was only sent leaves it in place.
    ok(await B.claim("t") === true, "control: B claims t in the store");
    const heldByB = kv.get("idem:f:t");
    paused = true;
    ok(await A.claim("t") === true, "A's claim of t is never answered (A's own claim guards A)");
    await A.release("t");
    unpause();
    await sleep(60);
    ok(kv.get("idem:f:t") === heldByB, "A's release leaves B's claim of t in place");
    ok(await A.claim("t") === false, "and the same call sent to A while B runs it is refused as in flight");
    await B.release("t");
    A.stop(); B.stop();
  } finally {
    clearInterval(keep);
  }
}
// ---- a removal Redis did not take ---------------------------------------------
{
  const kv = new Map(); let up = true;
  const fake = {
    get: async (k) => { if (!up) throw new Error("down"); return kv.has(k) ? kv.get(k) : null; },
    del: async (k) => { if (!up) throw new Error("down"); return kv.delete(k) ? 1 : 0; }, set: async (k, v, o) => { if (!up) throw new Error("down"); if (o?.PX === 1) kv.delete(k); else kv.set(k, v); return "OK"; },
  };
  const A = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 20 });
  ok(await A.set("gone", { v: 1 }, 10) === true && (await A.get("gone"))?.v === 1, "control: an answer is kept and read");
  up = false;
  ok(await A.set("gone", null, 4, { ttlMs: 1 }) === false, "a removal Redis did not take says so");
  up = true;
  ok(kv.has("idem:b:gone") && await A.get("gone") === null, "and this process never reads the answer Redis still holds");
  await sleep(120);
  ok(!kv.has("idem:b:gone"), "the removal is sent again until Redis takes it");
  ok(await A.set("gone", null, 4, { ttlMs: 1 }) === true, "control: a removal Redis takes answers true");
  up = false; await A.set("again", { v: 1 }, 10); await A.set("again", null, 4, { ttlMs: 1 });
  up = true; await A.set("again", { v: 2 }, 10);
  ok((await A.get("again"))?.v === 2, "an answer kept after the removal is read");
  await sleep(80);
  ok((await A.get("again"))?.v === 2, "and the retry never removes it");
  // Two removals wait; while the first is sent, the second key is answered again.
  {
    const kv3 = new Map(); let there = true, hold = null;
    const redis3 = { get: async (k) => { if (!there) throw new Error("down"); return kv3.get(k) ?? null; }, del: async (k) => { if (!there) throw new Error("down"); if (k.endsWith("one") && hold) await hold; return kv3.delete(k) ? 1 : 0; }, set: async (k, v, o) => { if (!there) throw new Error("down"); if (o?.PX === 1 && k.endsWith("one") && hold) await hold; if (o?.PX === 1) kv3.delete(k); else kv3.set(k, v); return "OK"; } };
    const T = createIdempotencyStore({ redis: async () => redis3, releaseRetryMs: 20, pendingDoc: null });
    await T.set("one", { v: 1 }, 10); await T.set("two", { v: 1 }, 10);
    there = false; await T.set("one", null, 4, { ttlMs: 1 }); await T.set("two", null, 4, { ttlMs: 1 }); there = true;
    let go; hold = new Promise((r) => { go = r; });
    await sleep(60); await T.set("two", { v: 2 }, 10); go(); await sleep(80);
    ok(kv3.has("idem:b:two") && (await T.get("two"))?.v === 2 && !kv3.has("idem:b:one") && T.pendingRemovals().held === 0, "an answer kept while another key's removal is sent is not taken by its own old one");
    T.stop?.();
  }
  // The list is read again while a removal is sent: an old answer kept here goes with it.
  {
    let body = { keys: {} }, hold = null; const doc = { read: async () => ({ ok: true, body: structuredClone(body) }), update: async (f) => { body = f(structuredClone(body)); return { ok: true, body: structuredClone(body) }; } };
    const kv4 = new Map(), redis4 = { get: async (k) => kv4.get(k) ?? null, del: async (k) => { if (hold) await hold; return kv4.delete(k) ? 1 : 0; }, set: async (k, v, o) => { if (o?.PX === 1 && hold) await hold; if (o?.PX === 1) kv4.delete(k); else kv4.set(k, v); return "OK"; } };
    const O = createIdempotencyStore({ redis: async () => redis4, releaseRetryMs: 10, pendingDoc: doc });
    await O.set("old", { v: 1 }, 10); await sleep(20);
    let go; hold = new Promise((r) => { go = r; });
    body = { keys: { old: Date.now() + IDEM_TTL_MS } }; await sleep(40); body = { keys: {} }; await sleep(40); go(); await sleep(60);
    ok(await O.get("old") === null && !kv4.has("idem:b:old"), "a removal another process asked for takes this process's own older copy, however often the list is read");
    O.stop?.();
  }
  // The time an answer was kept is seen by no reader, and a late removal reads it.
  {
    const kv6 = new Map(), redis6 = { get: async (k) => kv6.get(k) ?? null, del: async (k) => (kv6.delete(k) ? 1 : 0), set: async (k, v, o) => { if (o?.PX === 1) kv6.delete(k); else kv6.set(k, v); return "OK"; } };
    let body = { keys: {} }, wait = null; const doc = { read: async () => { const seen = structuredClone(body); if (wait) await wait; return { ok: true, body: seen }; }, update: async (f) => { body = f(structuredClone(body)); return { ok: true, body: structuredClone(body) }; } };
    const [A6, B6] = [0, 1].map(() => createIdempotencyStore({ redis: async () => redis6, releaseRetryMs: 10, pendingDoc: doc }));
    let same = 0; const bodies = [{ result: 42, run: 1 }, [1, 2], "text  \t", 7, { "~at": 5 }, { a: "x".repeat(48) }];
    for (const [i, b] of bodies.entries()) { await A6.set(`s${i}`, b, 10); const w = JSON.stringify(b); if (JSON.stringify(JSON.parse(kv6.get(`idem:b:s${i}`))) === w && JSON.stringify(await B6.get(`s${i}`)) === w) same++; }
    ok(same === bodies.length, `a plain JSON.parse, as the version before does, reads each answer as it was given (${same} of ${bodies.length})`);
    // B reads the list; A's newer answer lands before B acts on it.
    await A6.set("p", { v: 1 }, 10); await sleep(5);
    let go; wait = new Promise((r) => { go = r; }); body = { keys: { p: Date.now() + IDEM_TTL_MS } }; await sleep(30); await A6.set("p", { v: 2 }, 10); go(); wait = null; await waitUntil(() => !Object.keys(body.keys).length, { deadlineMs: 20_000 });
    ok((await B6.get("p"))?.v === 2 && (await A6.get("p"))?.v === 2 && !Object.keys(body.keys).length, "another process's late removal leaves an answer kept since, and the line comes off the list");
    await A6.set("q", { v: 1 }, 10); await sleep(5); body = { keys: { q: Date.now() + IDEM_TTL_MS } }; await waitUntil(() => !kv6.has("idem:b:q") && !Object.keys(body.keys).length, { deadlineMs: 20_000 });
    ok(!kv6.has("idem:b:q") && await A6.get("q") === null && await B6.get("q") === null, "control: an answer older than the removal goes, on both");
    A6.stop?.(); B6.stop?.();
  }
  // Two processes, one Redis and one list, both of which come and go and answer
  // slowly. Each key is written by one of them, as a request writes its own. In
  // the end each key reads, on both, as its writer last left it, and on the way
  // its writer never reads anything else.
  {
    const seed = Number(process.env.IDEM_SEED) || (Date.now() % 1e9); let x = seed >>> 0 || 1;
    const rnd = () => ((x = (x + 0x6d2b79f5) >>> 0, x = Math.imul(x ^ (x >>> 15), x | 1) >>> 0) / 2 ** 32), pause = (n) => sleep(rnd() * n);
    const kv5 = new Map(); let up5 = true, doc5up = true, body = { keys: {} }, turn = Promise.resolve();
    const need = (c) => { if (!c) throw new Error("down"); };
    const redis5 = { get: async (k) => { need(up5); return kv5.get(k) ?? null; }, del: async (k) => { need(up5); return kv5.delete(k) ? 1 : 0; }, set: async (k, v, o) => { need(up5); if (o?.PX === 1) kv5.delete(k); else kv5.set(k, v); return "OK"; } };
    const doc = {
      read: async () => { if (!doc5up) return { ok: false }; const seen = structuredClone(body); await pause(6); return { ok: true, body: seen }; },
      update: (f) => (turn = turn.then(async () => { if (!doc5up) return { ok: false }; await pause(3); body = f(structuredClone(body)); return { ok: true, body: structuredClone(body) }; })),
    };
    const P = [0, 1].map(() => createIdempotencyStore({ redis: async () => redis5, releaseRetryMs: 4, pendingPollMs: 3, pendingDoc: doc }));
    let on = true; const weather = (async () => { while (on) { await pause(12); up5 = rnd() < 0.6; doc5up = rnd() < 0.9; } up5 = doc5up = true; })();
    const last = new Map(); let wrongOnTheWay = 0;
    await Promise.all(Array.from({ length: 60 }, async (_, i) => {
      const key = `k${i}`, mine = P[i % 2];
      for (let n = 1; n <= 25; n++) {
        const v = rnd() < 0.5 ? { v: n } : null, over = Boolean(last.get(key));
        const r = await mine.set(key, v, v ? 10 : 4, v ? { replaces: over } : { ttlMs: 1 });
        // An answer the store did not keep (it says so) leaves the key empty; one
        // that stood in for an earlier copy is dropped by its caller, as the middleware does.
        if (v && r === false && over) await mine.set(key, null, 4, { ttlMs: 1 });
        last.set(key, v && r === false ? null : v);
        const got = await mine.get(key); if (JSON.stringify(got ?? null) !== JSON.stringify(last.get(key))) wrongOnTheWay++;
        await pause(8);
      }
    }));
    on = false; await weather;
    const settled = () => P.every((p) => p.pendingRemovals().held === 0) && !Object.keys(body.keys).length;
    await waitUntil(settled, { deadlineMs: 20_000 });
    let removedReplays = 0, keptLost = 0;
    for (const [key, v] of last) {
      const i = Number(key.slice(1)), [own, other] = [await P[i % 2].get(key), await P[(i + 1) % 2].get(key)];
      if (v === null && (own !== null || other !== null)) removedReplays++;
      if (v && (own?.v !== v.v || (other !== null && other.v !== v.v))) keptLost++;
    }
    ok(settled() && !wrongOnTheWay && !removedReplays && !keptLost, `1,500 writes over two processes while Redis and the list come and go: ${wrongOnTheWay} wrong reads by the writer, ${removedReplays} removed answers replayed, ${keptLost} kept answers lost, ${settled() ? "nothing" : "something"} left pending (seed ${seed})`);
    P.forEach((p) => p.stop?.());
  }
  // The shared list read a moment late still names a removal that is over: the
  // answer kept since stays, in Redis and here, and the line comes off the list.
  for (const [name, ms] of [["at once", 0], ["slowly", 30]]) {
    let body = { keys: {} };
    const wait = () => sleep(ms), doc = {
      read: async () => { const seen = structuredClone(body); await wait(); return { ok: true, body: seen }; },
      update: async (f) => { await wait(); body = f(structuredClone(body)); return { ok: true, body: structuredClone(body) }; },
    };
    const kv2 = new Map(); let there = true;
    const redis2 = { get: async (k) => { if (!there) throw new Error("down"); return kv2.get(k) ?? null; }, del: async (k) => { if (!there) throw new Error("down"); return kv2.delete(k) ? 1 : 0; }, set: async (k, v, o) => { if (!there) throw new Error("down"); if (o?.PX === 1) kv2.delete(k); else kv2.set(k, v); return "OK"; } };
    const L = createIdempotencyStore({ redis: async () => redis2, releaseRetryMs: 5, pendingPollMs: 1, pendingDoc: doc });
    let lost = 0;
    for (let i = 0; i < 40; i++) {
      const k = `late-${i}`;
      await L.set(k, { v: 1 }, 10); there = false; await L.set(k, null, 4, { ttlMs: 1 }); there = true;
      await sleep(i % 7);
      await L.set(k, { v: 2 }, 10); await sleep(ms ? 70 : 12);
      if ((await L.get(k))?.v !== 2 || !kv2.has(`idem:b:${k}`)) lost++;
    }
    await sleep(200);
    ok(lost === 0 && !Object.keys(body.keys).length, `a list that answers ${name}: 40 answers kept after a removal, none taken by it, and the list is empty (${lost} lost, ${Object.keys(body.keys).length} listed)`);
    await L.set("late-0", null, 4, { ttlMs: 1 });
    ok(await L.get("late-0") === null && !kv2.has("idem:b:late-0"), `...and a removal asked for later still removes (${name})`);
    L.stop?.();
  }
  const none = createIdempotencyStore({ redis: async () => null });
  ok(await none.set("x", null, 4, { ttlMs: 1 }) === true, "with no Redis there is nothing more to remove");
  A.stop(); none.stop();
}
// ---- a charged rewrite Redis did not take -------------------------------------
// An answer first kept without its charge and kept again as charged: when
// Redis does not take the second write, its earlier copy is still there for
// another process to replay without the charge. The write says it was not
// kept, so the caller drops the key (before: it answered true).
{
  const kv = new Map(); let up = true;
  const fake = {
    get: async (k) => { if (!up) throw new Error("down"); return kv.has(k) ? kv.get(k) : null; },
    del: async (k) => { if (!up) throw new Error("down"); return kv.delete(k) ? 1 : 0; }, set: async (k, v, o) => { if (!up) throw new Error("down"); if (o?.PX === 1) kv.delete(k); else kv.set(k, v); return "OK"; },
  };
  const A = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 20 });
  const B = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 20 });
  await A.set("paid", { v: "uncharged" }, 20);
  up = false;
  ok(await A.set("paid", { v: "charged" }, 20, { replaces: true }) === false, "a charged rewrite Redis did not take is not reported kept");
  ok(await A.set("first", { v: 1 }, 10) === true, "control: a first answer Redis did not take is still kept on this process");
  // What the caller does with a rewrite that was not kept: it drops the key.
  await A.set("paid", null, 4, { ttlMs: 1 });
  up = true;
  ok(await A.get("paid") === null, "this process reads nothing for the dropped key");
  await sleep(120);
  ok(!kv.has("idem:b:paid") && await B.get("paid") === null, "and once the removal lands another process reads nothing either, never the uncharged copy");
  ok(await A.set("paid2", { v: "uncharged" }, 20) === true && await A.set("paid2", { v: "charged" }, 20, { replaces: true }) === true && (await B.get("paid2"))?.v === "charged", "control: a charged rewrite Redis takes is kept, and another process reads it");
  const none = createIdempotencyStore({ redis: async () => null });
  ok(await none.set("solo", { v: 1 }, 10, { replaces: true }) === true, "control: with no Redis the rewrite is kept on this process");
  A.stop(); B.stop(); none.stop();
}
// ---- a removal Redis did not take is every process's to send ------------------
// The removal is written to one document every process reads (the state
// database's in production; here one document object stands for it). A
// process that did not ask for the removal, and the asking process after a
// restart, read the key as holding nothing and send the removal themselves.
// Before: the pending removal lived in the asking process's memory, so both
// replayed the copy Redis still held (an answer kept without its charge).
{
  const kv = new Map(); let writes = true;
  const fake = {
    get: async (k) => (kv.has(k) ? kv.get(k) : null),
    del: async (k) => { if (!writes) throw new Error("writes down"); return kv.delete(k) ? 1 : 0; }, set: async (k, v, o) => { if (!writes) throw new Error("writes down"); if (o?.PX === 1) kv.delete(k); else kv.set(k, v); return "OK"; },
  };
  // Each list is this run's own: its document's name ends in the run's id.
  // With a state database exported (the lane that runs this suite beside
  // Redis) a document is a row in the one shared schema, under a fixed name it
  // was every run's row: a second process of this suite on the same database
  // (the run under the shifted clock, a retry) wrote the same list, so "at
  // most its bound" counted the other's entries, and counted a drop twice when
  // the two writes met (the update runs its change again on a conflict). The
  // rows are deleted at the end, so nothing is left for a later run either.
  const RUN = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
  const docs = [];
  const emptyDoc = async (name) => {
    const d = createJsonDocument({ name: `${name}-${RUN}`, log: () => {}, failLog: () => {} });
    const r = await d.update(() => ({ keys: {} }), { fallback: { keys: {} } });
    if (!r?.ok) throw new Error(`could not start ${name} empty: ${r?.error}`);
    docs.push({ name: `${name}-${RUN}`, doc: d });
    return d;
  };
  const doc = await emptyDoc("idem-pending-test");
  const make = (o = {}) => createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 20, pendingDoc: doc, pendingPollMs: 0, ...o });
  const keysOf = async () => Object.keys((await doc.read({ quiet: true })).body?.keys || {});
  ok(/^[a-z0-9][a-z0-9._:-]*$/.test(PENDING_REMOVALS_DOC) && PENDING_REMOVALS_MAX >= 100 && PENDING_REMOVAL_STUCK_MS >= 10_000, "the pending list has a document name, a count bound and a stuck age");

  // Normal replay across processes, with the list in place and empty.
  const A = make(), B = make();
  await A.set("plain", { v: "answer" }, 20);
  ok((await B.get("plain"))?.v === "answer" && (await A.get("plain"))?.v === "answer", "control: an ordinary answer one process kept is replayed by another");
  ok((await keysOf()).length === 0, "control: nothing is listed while every write lands");

  // Redis stops taking writes at the removal (reads still answer).
  await A.set("paid", { v: "uncharged" }, 20);
  ok((await B.get("paid"))?.v === "uncharged", "control: before its removal the copy is read by the other process");
  writes = false;
  ok(await A.set("paid", null, 4, { ttlMs: 1 }) === false && kv.has("idem:b:paid"), "the removal is not taken, and Redis still holds the copy");
  ok((await keysOf()).includes("paid") && A.pendingRemovals().held === 1 && A.pendingRemovals().persisted === 1, `the removal is written to the shared list (${JSON.stringify(await keysOf())})`);
  ok(await A.get("paid") === null, "the asking process reads nothing");
  // A second process: once it has read the list, the key holds nothing for it.
  await B._pollPendingRemovals();
  ok(await B.get("paid") === null && B.pendingRemovals().listed === 1, "a second process reads nothing for the listed key, though Redis still answers with the copy");
  ok((await B.get("plain"))?.v === "answer", "control: the second process still replays every other answer");
  // The asking process restarts while Redis still refuses writes.
  A.stop();
  const A2 = make();
  ok(await A2.get("paid") === null, "after a restart the process reads nothing for the key (its first lookup waits for the list)");
  ok((await A2.get("plain"))?.v === "answer", "control: after a restart ordinary answers are still replayed from Redis");
  ok(kv.has("idem:b:paid") && (await keysOf()).includes("paid"), "the removal stays listed while Redis refuses it");
  const view = withLargeAnswers(A2).largeAnswers().pendingRemovals;
  ok(view && view.listed === 1 && view.shared === true && view.stuck === 0 && view.oldestMs >= 0, `the operator view counts the pending removal (${JSON.stringify(view)})`);
  // Redis takes writes again: whichever process polls sends it, and the list empties.
  writes = true;
  await B._pollPendingRemovals();
  ok(!kv.has("idem:b:paid") && (await keysOf()).length === 0 && B.pendingRemovals().resent === 1, "a process that never asked for the removal sends it once Redis takes writes, and the list empties");
  await A2._pollPendingRemovals();
  ok(await A2.get("paid") === null && await B.get("paid") === null && A2.pendingRemovals().listed === 0, "the copy is gone for every process");
  await A2.set("paid", { v: "new" }, 20);
  ok((await B.get("paid"))?.v === "new", "control: an answer kept for the key afterwards is replayed again");

  // A stuck removal is counted once it has waited past the bound.
  writes = false;
  const realNow = Date.now;
  await B.set("stuck", null, 4, { ttlMs: 1 });
  Date.now = () => realNow() + PENDING_REMOVAL_STUCK_MS + 1;
  const stuck = B.pendingRemovals();
  Date.now = realNow;
  ok(stuck.stuck === 1 && stuck.oldestMs > PENDING_REMOVAL_STUCK_MS, `a removal that has waited past the bound reads as stuck (${JSON.stringify(stuck)})`);
  // A new answer for a key whose removal is still pending is not kept over it.
  ok(await B.set("stuck", { v: "later" }, 20) === false && await B.get("stuck") === null, "while a key's removal is pending a new answer for it is not kept");
  writes = true;
  await B._pollPendingRemovals();

  // Bounded by count and by age.
  // What another run of this suite holds meanwhile, under the name every run once shared: entries of the same
  // keys whose lives have not ended (one from a run under the shifted clock, 400 days on).
  const others = createJsonDocument({ name: "idem-pending-test-small", log: () => {}, failLog: () => {} });
  await others.update(() => ({ keys: { "many-3": Date.now() + 400 * 86_400_000, "many-4": Date.now() + 50_000, "another-run": Date.now() + 50_000 } }), { fallback: { keys: {} } });
  docs.push({ name: "idem-pending-test-small", doc: others });
  const small = await emptyDoc("idem-pending-test-small");
  ok(Object.keys((await small.read({ quiet: true })).body.keys).length === 0 && Object.keys((await others.read({ quiet: true })).body.keys).length === 3, "the list this run measures is its own and starts empty, whatever another run on the same store holds");
  const C = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 10_000, pendingDoc: small, pendingPollMs: 0, pendingMax: 3, ttlMs: 60_000 });
  await C.set("warm", { v: 1 }, 10);
  writes = false;
  for (let i = 0; i < 6; i++) await C.set(`many-${i}`, null, 4, { ttlMs: 1 });
  const kept = Object.keys((await small.read({ quiet: true })).body.keys);
  ok(kept.length === 3 && kept.includes("many-5") && C.pendingRemovals().droppedForRoom === 3, `the list keeps at most its bound, the soonest to end going first (${kept}; dropped for room ${C.pendingRemovals().droppedForRoom}, kept as written ${C.pendingRemovals().persisted}, not written ${C.pendingRemovals().persistFailed})`);
  // Another writer came first, so the store runs the same edit again: an entry dropped for room counts once.
  const contested = await emptyDoc("idem-pending-test-contested");
  const twice = { read: (o) => contested.read(o), update: (fn, o) => contested.update((b) => { fn(b); return fn(b); }, o) };
  const C2 = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 10_000, pendingDoc: twice, pendingPollMs: 0, pendingMax: 3, ttlMs: 60_000 });
  for (let i = 0; i < 6; i++) await C2.set(`again-${i}`, null, 4, { ttlMs: 1 });
  ok(C2.pendingRemovals().droppedForRoom === 3, `an edit that is run again counts each dropped entry once (${C2.pendingRemovals().droppedForRoom})`);
  const aged = await emptyDoc("idem-pending-test-aged");
  const D = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 10_000, pendingDoc: aged, pendingPollMs: 0, ttlMs: 30 });
  await D.set("warm", { v: 1 }, 10);
  await D.set("old", null, 4, { ttlMs: 1 });
  await sleep(60);
  await D.set("young", null, 4, { ttlMs: 1 });
  ok(JSON.stringify(Object.keys((await aged.read({ quiet: true })).body.keys)) === JSON.stringify(["young"]), "an entry ends with the answer's own life");
  writes = true;

  // A list that cannot be read: lookups go on as before, and the failure is counted.
  const unread = { read: async () => ({ ok: false }), update: async () => ({ ok: false }) };
  const E = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 20, pendingDoc: unread, pendingPollMs: 0 });
  ok((await E.get("plain"))?.v === "answer" && E.pendingRemovals().listReadFailed === 1, "a list that cannot be read stops no replay, and the failed read is counted");
  writes = false;
  ok(await E.set("x", null, 4, { ttlMs: 1 }) === false && E.pendingRemovals().persistFailed === 1 && await E.get("x") === null, "a removal the list could not take is still held by its own process, and counted");
  writes = true;
  // The timer: with a poll interval a second process picks the list up on its own.
  const doc2 = await emptyDoc("idem-pending-test-timer");
  const F = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 10_000, pendingDoc: doc2, pendingPollMs: 0 });
  const G = createIdempotencyStore({ redis: async () => fake, releaseRetryMs: 10_000, pendingDoc: doc2, pendingPollMs: 15 });
  await F.set("timed", { v: "uncharged" }, 20);
  writes = false; await F.set("timed", null, 4, { ttlMs: 1 }); F.stop();
  await sleep(60);
  ok(await G.get("timed") === null, "on its timer a second process learns of the removal");
  writes = true;
  await sleep(60);
  ok(!kv.has("idem:b:timed"), "and sends it when Redis takes writes, the asking process gone");
  for (const x of [B, A2, C, D, E, G]) x.stop();
  // Nothing is left for the next run: every store is stopped, and a list write one had in flight lands first.
  await sleep(50);
  for (const { doc: d } of docs) await d.update(() => ({ keys: {} }), { fallback: { keys: {} } });
  const left = [];
  for (const { doc: d } of docs) left.push(Object.keys((await d.read({ quiet: true })).body?.keys || {}).length);
  ok(left.every((n) => n === 0), `every list is left empty (${left.join(",")})`);
  // With a state database, this run's rows go too (best effort: an empty row harms nothing).
  const sdb = await import("../src/state-db.js");
  if (sdb.stateDbEnabled()) await sdb.stateQuery(`DELETE FROM ${sdb.stateDbSchema()}.documents WHERE name = ANY($1)`, [docs.map((d) => d.name).filter((n) => n.endsWith(RUN))]).catch(() => {});
}
// ---- shared, real Redis -----------------------------------------------------
const url = String(process.env.REDIS_URL || "").trim();
if (!url) {
  if (process.env.CI) { console.error("FAIL - CI needs REDIS_URL for the shared half"); process.exit(1); }
  console.log("SKIP - shared half: no REDIS_URL");
} else {
  const { createClient } = await import("redis");
  const c = createClient({ url }); await c.connect();
  const redis = async () => c;
  const A = createIdempotencyStore({ redis, local: createLocalIdempotencyStore({ ttlMs: 60_000 }) });
  const B = createIdempotencyStore({ redis, local: createLocalIdempotencyStore({ ttlMs: 60_000 }) });
  const key = "t-" + Date.now();
  await A.set(key, { paid: true }, 10);
  ok((await B.get(key))?.paid === true, "a body stored by one container replays from another");
  ok(await A.claim(key + "f") === true && await B.claim(key + "f") === false, "an in-flight claim held by one container refuses the other");
  await A.release(key + "f");
  ok(await B.claim(key + "f") === true, "after release the other container can claim");
  await B.release(key + "f");
  await A.claim(key + "r"); await c.expire("idem:f:" + key + "r", 5);
  await A.renew(key + "r");
  ok((await c.ttl("idem:f:" + key + "r")) > 60, "renew extends a live claim");
  await A.release(key + "r");
  const ttl = await c.pTTL("idem:b:" + key);
  ok(ttl > 0 && ttl <= IDEM_TTL_MS, `the Redis entry carries the ttl (${ttl} ms)`);
  await c.del("idem:b:" + key);
  // The store pauses (CLIENT PAUSE) past a claim's bound: the claim and then
  // its release are each sent and never answered. Once the store answers,
  // the claim lands and its drop runs right after it on the same connection,
  // so another container claims the key at once.
  {
    const admin = createClient({ url }); admin.on("error", () => {}); await admin.connect();
    const P = createIdempotencyStore({ redis, local: createLocalIdempotencyStore({ ttlMs: 60_000 }), opTimeoutMs: 100, releaseRetryMs: 50 });
    const pk = key + "p";
    const keepR = setInterval(() => {}, 1000);
    try {
      await admin.sendCommand(["CLIENT", "PAUSE", "500", "ALL"]);
      const claimed = await P.claim(pk);
      await P.release(pk);
      await admin.ping(); // answers once the pause has ended
      await sleep(100);
      ok(claimed === true && (await c.exists("idem:f:" + pk)) === 0, `real Redis paused past the bound: the claim that landed late is dropped by its token (claimed ${claimed}, left ${await c.get("idem:f:" + pk)})`);
      ok(await B.claim(pk) === true, "real Redis paused past the bound: the same call is claimed by another container, never refused as in flight");
      await B.release(pk);
    } finally {
      clearInterval(keepR);
      try { await admin.sendCommand(["CLIENT", "UNPAUSE"]); } catch { /* not paused */ }
      await admin.quit().catch(() => {});
      P.stop();
    }
  }
  // A large answer's durable copy across two containers on the real Redis
  // (src/idempotency-durable.js; the bucket is scripts/lib/s3-stub.js): the
  // marker with the object's key is in Redis with the answer's own life, the
  // other container reads the copy back, a reference restated there is the
  // one the first container then reads, and a drop takes marker and object.
  {
    const { createS3Stub } = await import("./lib/s3-stub.js");
    const { DURABLE_KEY_SUFFIX } = await import("../src/idempotency-durable.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const stub = createS3Stub();
    stub.install();
    const dirOf = (l) => join(mkdtempSync(join(tmpdir(), `idem-store-durable-${l}-`)), "w");
    const LA = withLargeAnswers(A, { dir: dirOf("a"), durable: stub.cfg, ttlMs: 60_000, sweepEveryMs: 3_600_000 });
    const LB = withLargeAnswers(B, { dir: dirOf("b"), durable: stub.cfg, ttlMs: 60_000, sweepEveryMs: 3_600_000 });
    const dk = key + "-durable";
    const big = { tag: "d", data: "d".repeat(2 * 1024 * 1024) }, size = Buffer.byteLength(JSON.stringify(big), "utf8");
    try {
      ok(await LA.set(dk, big, size) === true && await waitUntil(() => LA.largeAnswers().durable.put === 1, { deadlineMs: 20_000 }), "real Redis: a large answer is kept and its copy sent");
      const pttl = await c.pTTL("idem:b:" + dk + DURABLE_KEY_SUFFIX);
      ok(pttl > 0 && pttl <= 60_000, `real Redis: the marker that holds the object's key lives exactly as long as the answer (${pttl} ms of 60000)`);
      const back = await LB.get(dk);
      ok(back && JSON.stringify(back).length === JSON.stringify(big).length && LB.largeAnswers().durable.hydrated === 1, "real Redis: another container, with no file, reads the copy back and answers");
      const restated = await LB.reshell(dk, (shell) => (shell === undefined ? { shell: { wrapped: 1, body: null, charged: { tx: "0xT" } }, part: ["body"] } : null));
      const viaA = await LA.get(dk);
      ok(restated === true && viaA?.charged?.tx === "0xT" && JSON.stringify(viaA.body).length === JSON.stringify(big).length, "real Redis: a reference restated on one container is the form the container holding the file then serves");
      await LA.drop(dk);
      // The removal is a write that expires at once: gone within moments, read under a deadline.
      ok(await waitUntil(async () => stub.objects.size === 0 && (await c.exists("idem:b:" + dk + DURABLE_KEY_SUFFIX)) === 0, { deadlineMs: 20_000 }), "real Redis: a drop removes the marker from Redis and the object from the bucket");
      // A container that wrote nothing for the key reads Redis alone (the one
      // that restated the reference keeps its own copy of it, as any writer does).
      const D = createIdempotencyStore({ redis, local: createLocalIdempotencyStore({ ttlMs: 60_000 }) });
      const LD = withLargeAnswers(D, { dir: dirOf("d"), durable: stub.cfg, ttlMs: 60_000, sweepEveryMs: 3_600_000 });
      ok((await LD.get(dk)) === null && LD.keptState(dk) === null && LD.largeAnswers().durable.hydrated === 0, "real Redis: after the drop another container finds no answer, reads nothing back and reads nothing as lost");
      D.stop();
      ok(stub.state.badSignatures === 0, "every bucket request verified against its signature");
    } finally { stub.restore(); }
  }
  A.stop(); B.stop(); await c.quit();
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
