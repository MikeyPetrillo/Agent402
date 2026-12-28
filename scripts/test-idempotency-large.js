// Large answers kept for a replay by reference (src/idempotency-large.js),
// and the guard that holds the replay bound at or above the largest JSON
// answer a route can produce.
//
// Before: the replay store kept an answer of at most 1 MiB, so a charged
// video, image or frame set (several to tens of megabytes) could not be sent
// again to the same payment after a dropped connection or an unconfirmed
// settle; the buyer waited for a refund (gap audit finding 9).
//
// 1. Store: a large answer is a private file plus a small reference; it reads
//    back whole, only under its own key; it expires with the entry; the disk
//    and memory bounds hold; a forged reference reads nothing.
// 2. Middleware: a 3 MiB answer sent again with the same key is replayed and
//    the handler runs once; a read past the memory bound answers 503 and
//    never runs the handler again.
// 3. Guard: every route maximum the tree states fits IDEM_MAX_BODY_BYTES.
// Offline: port 0, temp directories, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import express from "express";
import { mkdtempSync, writeFileSync, readdirSync, statSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { withLargeAnswers, LARGE_REF, LARGE_KEY_SUFFIX, isLargeBusy, isLargeBody, LARGE_ANSWER_DIR_NAME, IDEM_LARGE_MEMORY_DEFAULT_MB, largeAnswerCounts } from "../src/idempotency-large.js";
import { createLocalIdempotencyStore } from "../src/idempotency-store.js";
import { createIdempotency, noteChargedAfterServe } from "../src/idempotency.js";
import { responseOn } from "../src/response-events.js";
import { IDEM_INLINE_MAX_BYTES, IDEM_MAX_BODY_BYTES, IDEM_MAX_BODY_LABEL } from "../src/idempotency-limits.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`NOT OK - ${m}`); } };
setTimeout(() => { console.log("NOT OK - timed out"); process.exit(1); }, 60_000).unref();
const MiB = 1024 * 1024;
const answerOf = (mib, tag = "a") => ({ tag, data: tag.repeat(Math.ceil(mib * MiB)) });
const sizeOf = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
// A large answer reads back as its bytes (sendAnswer sends them); parsed here to compare.
const R = async (st, k) => { const v = await st.get(k); return isLargeBody(v) ? JSON.parse(v.data.toString("utf8")) : v; };
const tmp = (label) => mkdtempSync(join(tmpdir(), `test-idem-large-${label}-`));

// ── 1. The store ─────────────────────────────────────────────────────────────
{
  const dir = join(tmp("store"), LARGE_ANSWER_DIR_NAME);
  let clock = 1_000_000;
  const inner = createLocalIdempotencyStore();
  const s = withLargeAnswers(inner, { dir, now: () => clock, diskMaxBytes: 7 * MiB, memoryMaxBytes: 64 * MiB, ttlMs: 60_000 });

  const small = { tag: "small" };
  ok(await s.set("k-small", small, sizeOf(small)) !== false && (await R(s, "k-small"))?.tag === "small", "an answer under the inline bound is stored as before");
  ok(!existsSync(dir) || readdirSync(dir).length === 0, "and writes no file");

  const big = answerOf(3, "b");
  ok(sizeOf(big) > IDEM_INLINE_MAX_BYTES, "the test answer is past the inline bound");
  ok(await s.set("k-big", big, sizeOf(big)) === true, "a 3 MiB answer is kept");
  const ref = await inner.get(`k-big${LARGE_KEY_SUFFIX}`);
  ok(ref && ref[LARGE_REF] && sizeOf(ref) < 1024, `the store itself holds only a small reference (${sizeOf(ref)} bytes)`);
  // A build without large answers serves any value under the answer's key as
  // the answer (scripts/test-idempotency-large-rollback.js runs main's): the
  // reference is under a key of its own, and the answer's key holds nothing.
  ok(await inner.get("k-big") === null && LARGE_KEY_SUFFIX === ":large", "the answer's own key holds nothing: the reference has a key of its own");
  const names = readdirSync(dir);
  ok(names.length === 1 && (statSync(join(dir, names[0])).mode & 0o777) === 0o600 && (statSync(dir).mode & 0o777) === 0o700, "one private file (0600) in a private directory (0700)");
  const back = await R(s, "k-big");
  ok(back?.tag === "b" && back.data === big.data, "it reads back whole");
  ok(await R(s, "k-other") === null, "another key reads nothing");

  // A reference planted under another key (a buyer's own answer that names
  // the field) leads only to that key's own file, which does not exist.
  await inner.set(`k-forged${LARGE_KEY_SUFFIX}`, ref, sizeOf(ref));
  ok(await R(s, "k-forged") === null, "a forged reference under another key reads nothing");
  // A reference under an answer's own key is never served as the answer.
  await inner.set("k-plain-ref", ref, sizeOf(ref));
  ok(await R(s, "k-plain-ref") === null, "a reference found under an answer's own key reads nothing, never the reference");
  // A small answer inline and a large one by reference under the same key
  // (the first write, then its charged form): the large one is read.
  {
    const inner2 = createLocalIdempotencyStore(); // the Redis every process reads
    const s2 = withLargeAnswers(inner2, { dir: join(tmp("both"), "b") });
    await s2.set("k-both", small, sizeOf(small));
    await s2.set("k-small-only", small, sizeOf(small));
    const both = answerOf(2, "z");
    await s2.set("k-both", both, sizeOf(both));
    ok((await R(s2, "k-both"))?.tag === "z", "a large answer kept after a small one under the same key is the one read");
    // After a restart (or on another container) the file is not this
    // process's: the earlier inline copy (uncharged, while the large one was
    // kept as charged) must not be what is read, or a resend is replayed
    // without its charge. Before: the restarted process read the small copy.
    await new Promise((r) => setTimeout(r, 5));
    const restarted = withLargeAnswers(inner2, { dir: join(tmp("both-restart"), "b") });
    ok((await restarted.get("k-both")) === null, "after a restart a key kept large reads nothing, never its earlier inline copy");
    ok((await R(restarted, "k-small-only"))?.tag === "small", "control: after a restart an answer kept inline only is still read");
    ok((await R(s2, "k-both"))?.tag === "z", "control: the process that kept the large answer still reads it whole");
    // The inline copy could not be expired: nothing is kept large either (the caller drops the key).
    const stuckBase = createLocalIdempotencyStore();
    const stuck = withLargeAnswers({ ...stuckBase, async set(k, v, size, o) { return v === null ? false : stuckBase.set(k, v, size, o); } }, { dir: join(tmp("both-stuck"), "b") });
    ok((await stuck.set("k-stuck", both, sizeOf(both))) === false && stuck.largeAnswers().files === 0, "a large answer whose key's inline copy cannot be expired is not kept, and its file is gone");
    restarted.stop(); stuck.stop(); s2.stop();
  }
  // On a shared store whose removal was not taken: a charged rewrite is not
  // kept; a first answer is, and where its file is missing the key is a miss,
  // never what the key may still hold inline.
  {
    const base = createLocalIdempotencyStore();
    const shared = { ...base, kind: "shared", async set(k, v, size, o) { return v === null ? false : base.set(k, v, size, o); } };
    const s3 = withLargeAnswers(shared, { dir: join(tmp("uncleared"), "b") });
    const big3 = answerOf(2, "u");
    await s3.set("k-first", small, sizeOf(small));
    ok((await s3.set("k-first", big3, sizeOf(big3), { replaces: true })) === false && s3.largeAnswers().files === 0, "a charged rewrite is not kept while the earlier copy may still be there");
    ok((await s3.set("k-first", big3, sizeOf(big3))) === true && (await R(s3, "k-first"))?.tag === "u", "control: a first answer is kept, and read here");
    const other = withLargeAnswers(shared, { dir: join(tmp("uncleared-2"), "b") });
    ok((await other.get("k-first")) === null, "a process without its file reads a miss, never the inline copy that may be the uncharged one");
    s3.stop(); other.stop();
  }

  // Kept again under the same key (the charged form): one file per key.
  const big2 = answerOf(3, "c");
  await s.set("k-big", big2, sizeOf(big2));
  ok(readdirSync(dir).length === 1 && (await R(s, "k-big"))?.tag === "c", "the same key kept again replaces its file");

  // Disk bound: 7 MiB holds two 3 MiB answers; a third pushes out the soonest to expire.
  clock += 1;
  await s.set("k-d1", answerOf(3, "d"), sizeOf(answerOf(3, "d")));
  clock += 1;
  await s.set("k-d2", answerOf(3, "e"), sizeOf(answerOf(3, "e")));
  ok(await R(s, "k-big") === null && (await R(s, "k-d1"))?.tag === "d" && (await R(s, "k-d2"))?.tag === "e", "past the disk bound the soonest to expire gives way");
  ok(s.largeAnswers().diskBytes <= 7 * MiB, `the files stay under the disk bound (${s.largeAnswers().diskBytes} bytes)`);
  // The operator's perf view reads these counts (largeAnswerCounts, /__operator/perf.json).
  const seen = largeAnswerCounts();
  ok(seen && seen.kept === s.largeAnswers().kept && seen.kept >= 3 && seen.diskBytes === s.largeAnswers().diskBytes && "missing" in seen && "refusedDisk" in seen && "busy" in seen, `the operator view reads this store's counts (${JSON.stringify(seen && { kept: seen.kept, missing: seen.missing })})`);
  const ops = readFileSync(new URL("../src/server/operator-ops.js", import.meta.url), "utf8");
  ok(/largeAnswers: largeAnswerCounts\(\)/.test(ops.slice(ops.indexOf('app.get("/__operator/perf.json"'))), "the perf view carries largeAnswers");

  // Expiry: past its life it reads nothing, and the sweep takes the file.
  clock += 61_000;
  ok(await R(s, "k-d2") === null, "past its life the answer reads nothing");
  s.stop();

  // A restart inside a file's life: the next process never read it, counts it
  // toward the disk bound, and removes it when its time is over, by its sweep.
  {
    const at = join(tmp("left"), "l");
    let t = 5_000_000;
    const o = { dir: at, now: () => t, ttlMs: 60_000, sweepEveryMs: 20, diskMaxBytes: 7 * MiB };
    const before = withLargeAnswers(createLocalIdempotencyStore(), o);
    await before.set("k-before", answerOf(3), sizeOf(answerOf(3)));
    before.stop();
    const [left] = readdirSync(at), half = `${"c".repeat(64)}-${t + 60_000}.json.1.1.abcd.tmp`;
    writeFileSync(join(at, half), "x".repeat(1000)); writeFileSync(join(at, "not-ours.txt"), "x");
    const after = withLargeAnswers(createLocalIdempotencyStore(), o);
    const until = async (f) => { for (const end = Date.now() + 5000; !f() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10)); return f(); };
    ok(await until(() => after.largeAnswers().othersFiles === 2) && after.largeAnswers().othersBytes > 3 * MiB && readdirSync(at).includes(left), "after a restart a file still in its life stays, and is counted");
    t += 30_000;
    await after.set("k-1", answerOf(3), sizeOf(answerOf(3)));
    ok(readdirSync(at).includes(left), "...while it fits the disk bound");
    await after.set("k-2", answerOf(3), sizeOf(answerOf(3)));
    ok(!readdirSync(at).includes(left) && readdirSync(at).filter((n) => n.endsWith(".json")).length === 2 && await R(after, "k-1") && await R(after, "k-2"), "...and makes room first, being the soonest to end");
    after.stop();
    const again = withLargeAnswers(createLocalIdempotencyStore(), o);
    await until(() => again.largeAnswers().othersFiles >= 2);
    t += 61_000;
    ok(await until(() => readdirSync(at).join() === "not-ours.txt") && again.largeAnswers().othersBytes === 0, `a restarted process that keeps nothing itself still removes what is past its time, and nothing else (${readdirSync(at)})`);
    again.stop();
  }

  // The ceiling: past maxBytes it is not kept (the call is answered as before).
  const capped = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("cap"), "c"), maxBytes: 2 * MiB });
  ok(await capped.set("k", answerOf(3), sizeOf(answerOf(3))) === false && await R(capped, "k") === null, "an answer past IDEM_MAX_BODY_BYTES is not kept");
  capped.stop();
}

// A large part inside a record (an unconfirmed payment's kept route answer,
// src/idempotency.js keepUnconfirmed): the file holds the part's bytes, the
// reference the rest; read back, the rest is whole and the part is bytes with
// its short fields, and serializing it still gives the answer.
{
  const st = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("part"), "p") });
  const answer = { model: "openai/m", meta: { synthesis_model: "x/y" }, data: "p".repeat(2 * MiB), list: [1, 2] };
  const rec = { u: 1, body: { error: "settlement-unconfirmed" }, capped: { answer, payment: { n: 1 }, call: "c" } };
  const text = JSON.stringify(answer);
  ok(await st.set("k-part", rec, sizeOf(rec), { text, part: ["capped", "answer"] }) === true, "a record whose answer is the large part is kept");
  const back = await st.get("k-part");
  const h = back?.capped?.answer;
  ok(back?.body?.error === "settlement-unconfirmed" && back.capped.payment.n === 1 && back.capped.call === "c", "the rest of the record reads back whole");
  ok(isLargeBody(h) && h.data.toString("utf8") === text, "the answer reads back as the bytes it was kept as");
  ok(h.fields?.model === "openai/m" && h.fields?.meta?.synthesis_model === "x/y" && h.fields.data === undefined && h.fields.list === undefined, "with its short fields (the model names a replay reads), never its long ones");
  ok(JSON.stringify({ a: h }) === JSON.stringify({ a: answer }), "serialized, it is still the answer (a path that does not know it answers right)");
  st.stop();
}

// One failed read while a replay's file is checked (a disk error) costs that
// replay alone: the next one reads the file again and is served.
{
  const { open } = await import("node:fs/promises");
  const st = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("blip"), "b") });
  const a = answerOf(2, "blip");
  await st.set("k-blip", a, sizeOf(a));
  const replay = async () => { const closes = []; const v = await st.get("k-blip", { onOpen: (c) => closes.push(c) }); for (const c of closes) c(); return v; };
  const fh = await open(new URL(import.meta.url)); const proto = Object.getPrototypeOf(fh); await fh.close();
  const read = proto.read;
  let failed = 0;
  proto.read = async function () { failed++; throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); };
  let first;
  try { first = await replay(); } finally { proto.read = read; }
  const second = await replay();
  ok(failed === 1 && first === null && second !== null, `a replay whose file read failed is a miss, and the next one is served (${failed} failed read, ${first === null ? "miss" : "served"}, then ${second === null ? "miss" : "served"})`);
  st.stop();
}

// The memory bound's default: one answer at the replay bound (the heap
// arithmetic is in src/job-result-ceiling.js).
{
  const saved = process.env.IDEM_LARGE_MEMORY_MAX_MB;
  delete process.env.IDEM_LARGE_MEMORY_MAX_MB;
  const d = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("dflt"), "d") });
  ok(IDEM_LARGE_MEMORY_DEFAULT_MB === 96 && d.largeAnswers().memoryMaxBytes === 96 * MiB && d.largeAnswers().memoryMaxBytes === IDEM_MAX_BODY_BYTES, `large reads and writes in flight default to ${d.largeAnswers().memoryMaxBytes / MiB} MB`);
  d.stop();
  if (saved !== undefined) process.env.IDEM_LARGE_MEMORY_MAX_MB = saved;
}

// Serialized once: the text the caller measured is the file's text, and the
// inner store never sees it.
{
  const seen = [];
  const local = createLocalIdempotencyStore();
  const spyInner = { ...local, async set(k, b, n, o) { seen.push(o); return local.set(k, b, n, o); } };
  const s = withLargeAnswers(spyInner, { dir: join(tmp("text"), "t") });
  const big = answerOf(2, "t");
  const text = JSON.stringify(big);
  const realStringify = JSON.stringify;
  let bodyStringified = 0;
  JSON.stringify = function (v, ...rest) { if (v === big) bodyStringified++; return realStringify.call(this, v, ...rest); };
  let kept;
  try { kept = await s.set("k-text", big, Buffer.byteLength(text), { text }); } finally { JSON.stringify = realStringify; }
  ok(kept === true && bodyStringified === 0 && (await R(s, "k-text"))?.data === big.data, "a large answer given its text is not serialized again");
  ok(seen.length === 2 && seen.every((o) => !Object.hasOwn(o || {}, "text")), "the inner store is never handed the text (the inline key's expiry and the reference)");
  s.stop();
}

// Memory bound: a write in progress holds its bytes; a second one past the
// bound is not kept, and a read past it answers busy (never a miss).
{
  let open;
  const gate = new Promise((r) => { open = r; });
  const local = createLocalIdempotencyStore();
  const slow = { ...local, async set(...a) { if (a[1]?.[LARGE_REF] && a[0] === `k-slow${LARGE_KEY_SUFFIX}`) await gate; return local.set(...a); } };
  const s = withLargeAnswers(slow, { dir: join(tmp("mem"), "m"), memoryMaxBytes: 5 * MiB });
  const a = answerOf(2, "f");
  ok(await s.set("k-ready", a, sizeOf(a)) === true, "a first answer is kept");
  const held = s.set("k-slow", answerOf(4, "g"), sizeOf(answerOf(4, "g")));
  await new Promise((r) => setTimeout(r, 50));
  ok(s.largeAnswers().heldBytes > 4 * MiB, "a write in progress holds its bytes");
  ok(await s.set("k-more", a, sizeOf(a)) === false, "a second write past the memory bound is not kept");
  ok(isLargeBusy(await R(s, "k-ready")), "a read past the memory bound answers busy, not a miss");
  open();
  await held;
  ok((await R(s, "k-ready"))?.tag === "f" && (await R(s, "k-slow"))?.tag === "g", "once the write ends both read back");
  s.stop();
}

// ── 2. Through the middleware ───────────────────────────────────────────────
{
  const BIG = answerOf(3, "h");
  let runs = 0;
  const local = createLocalIdempotencyStore();
  let busy = false;
  const store = withLargeAnswers(local, { dir: join(tmp("mw"), "w") });
  const mounted = { ...store, async get(key) { return busy ? { __agent402IdemLargeBusy: 1 } : store.get(key); } };
  const app = express();
  app.use(express.json());
  app.use(createIdempotency({ isCatalogRoute: (req) => req.path.startsWith("/api/big"), freeMode: true, store: mounted }));
  app.post("/api/big", (req, res) => { runs++; res.json(BIG); });
  const BIG2 = answerOf(2, "k");
  app.post("/api/big2", (req, res) => { res.json(BIG2); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const B = `http://127.0.0.1:${server.address().port}`;
  const call = () => fetch(`${B}/api/big`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a402_ck_largeanswerkey0000000000", "idempotency-key": "large-1" }, body: JSON.stringify({ q: 1 }) });
  try {
    const r1 = await call();
    const j1 = await r1.json();
    ok(r1.status === 200 && j1.data === BIG.data && runs === 1, "the first call runs and answers 3 MiB");
    // The commit lands on finish; let it write.
    await waitUntil(() => store.largeAnswers().kept > 0, { deadlineMs: 10_000, stepMs: 20 });
    const r2 = await call();
    const j2 = await r2.json();
    ok(r2.status === 200 && r2.headers.get("x-idempotent-replay") === "true" && j2.data === BIG.data && runs === 1, `the same call again is replayed from the large store, the handler not run (runs ${runs})`);
    // One serialization of the answer on its way to the store: the measure
    // and the file share the text.
    {
      const realStringify = JSON.stringify;
      let n = 0;
      JSON.stringify = function (v, ...rest) { if (v && typeof v === "object" && v.data === BIG2.data) n++; return realStringify.call(this, v, ...rest); };
      const kept0 = store.largeAnswers().kept;
      let r;
      try {
        r = await fetch(`${B}/api/big2`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a402_ck_largeanswerkey0000000000", "idempotency-key": "large-2" }, body: JSON.stringify({ q: 2 }) });
        await r.arrayBuffer();
        await waitUntil(() => store.largeAnswers().kept !== kept0, { deadlineMs: 10_000, stepMs: 20 });
      } finally { JSON.stringify = realStringify; }
      // Express's res.json serializes the response once; the store adds none.
      ok(r.status === 200 && store.largeAnswers().kept === kept0 + 1 && n === 2, `a large answer is serialized once for the store (${n} serializations of the body in all: the response and the store)`);
    }
    busy = true;
    const r3 = await call();
    const j3 = await r3.json();
    ok(r3.status === 503 && r3.headers.get("retry-after") === "5" && j3.error === "idempotent_replay_busy" && /ran nothing/.test(j3.hint) && runs === 1, "a busy read answers 503 with Retry-After and never runs the call again");
  } finally { server.close(); store.stop(); }
}

// The withhold hook reads a large answer's short fields before it is sent:
// a kept answer whose model is not served here is refused, another is sent.
{
  const store = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("wh"), "w") });
  const app = express();
  app.use(express.json());
  app.use(createIdempotency({ isCatalogRoute: () => true, freeMode: true, store, withhold: (req, body) => (body?.model === "blocked/m" ? { status: 403, body: { error: "provider_region" } } : null) }));
  app.post("/api/w/:m", (req, res) => res.json({ model: `${req.params.m}/m`, data: "w".repeat(2 * MiB) }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const B = `http://127.0.0.1:${server.address().port}`;
  const call = (m) => fetch(`${B}/api/w/${m}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a402_ck_largeanswerkey0000000000", "idempotency-key": `wh-${m}` }, body: "{}" });
  try {
    for (const m of ["blocked", "served"]) { const k0 = store.largeAnswers().kept; await (await call(m)).arrayBuffer(); await waitUntil(() => store.largeAnswers().kept !== k0, { deadlineMs: 10_000, stepMs: 20 }); }
    const b = await call("blocked"); const jb = await b.json();
    const v = await call("served"); const jv = await v.json();
    ok(b.status === 403 && jb.error === "provider_region", "a large kept answer whose model is withheld here is refused on replay, read from its short fields");
    ok(v.status === 200 && v.headers.get("x-idempotent-replay") === "true" && jv.model === "served/m" && jv.data.length === 2 * MiB, "control: another large kept answer is replayed whole");
  } finally { server.close(); store.stop(); }
}

// A charged rewrite that cannot be kept takes the uncharged copy with it.
// The hang-up recorder books a debt after the answer was stored as delivered
// and asks for the stored answer to be restated as charged; when the large
// store refuses that write (its memory bound spent), the uncharged copy must
// not stay, or a resend replays it without voiding the debt (served and
// refunded). Control: a rewrite that is kept replays as charged.
{
  const s0 = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("drop"), "d") });
  const a = answerOf(2, "p");
  await s0.set("k-drop", a, sizeOf(a));
  await s0.set("k-keep", a, sizeOf(a));
  await s0.set("k-small", { tag: "s" }, 20);
  const files0 = s0.largeAnswers().files;
  await s0.drop("k-drop");
  await s0.drop("k-small");
  await new Promise((r) => setTimeout(r, 5));
  ok((await s0.get("k-drop")) === null && s0.largeAnswers().files === files0 - 1, "store: a dropped large answer reads nothing and its file is gone");
  ok((await s0.get("k-small")) === null, "store: a dropped inline answer reads nothing");
  ok((await R(s0, "k-keep"))?.tag === "p", "store control: another key's large answer still reads back");
  s0.stop();

  const BIG = answerOf(2, "q");
  let runs = 0, refuse = false;
  const replays = [];
  const store = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("cw"), "c") });
  // The refusal the memory bound gives (take() spent): set() answers false.
  const mounted = { ...store, async set(k, v, size, o) { if (refuse && v && v.__a402Stored === 1 && v.charged) return false; return store.set(k, v, size, o); } };
  const app = express();
  app.use(express.json());
  app.use(createIdempotency({ isCatalogRoute: (req) => req.path.startsWith("/api/cw"), freeMode: true, store: mounted, onReplay: async (_req, { charged }) => { replays.push(charged); } }));
  // Booked after the answer was committed as delivered (the connector's cut).
  app.use((req, res, next) => { responseOn(res, "finish", () => noteChargedAfterServe(req, { tx: `0x${"ab".repeat(32)}`, network: "eip155:8453", wire: "x402" })); next(); });
  app.post("/api/cw", (req, res) => { runs++; res.json(BIG); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const B = `http://127.0.0.1:${server.address().port}`;
  const call = (k) => fetch(`${B}/api/cw`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a402_ck_largeanswerkey0000000000", "idempotency-key": k }, body: JSON.stringify({ k }) });
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(" ")); };
  try {
    const settle = async (n) => { await waitUntil(() => store.largeAnswers().kept >= n, { deadlineMs: 10_000, stepMs: 20 }); await new Promise((r) => setTimeout(r, 100)); };
    // Control: the charged form is kept, and the resend replays it as charged.
    const c1 = await call("cw-keep"); await c1.arrayBuffer();
    await settle(2);
    const c2 = await call("cw-keep"); const cj = await c2.json();
    ok(c1.status === 200 && c2.status === 200 && c2.headers.get("x-idempotent-replay") === "true" && cj.data === BIG.data && runs === 1 && replays.at(-1)?.tx === `0x${"ab".repeat(32)}`, `control: a charged rewrite that is kept replays as charged (runs ${runs})`);
    ok(warns.length === 0, "control: nothing is logged when the charged form is kept");
    // Refused: the uncharged copy is dropped, and the resend runs instead.
    refuse = true;
    const kept0 = store.largeAnswers().kept;
    const r1 = await call("cw-refused"); const j1 = await r1.json();
    await settle(kept0 + 1);
    const nReplays = replays.length;
    const r2 = await call("cw-refused"); const j2 = await r2.json();
    ok(r1.status === 200 && j1.data === BIG.data, "the served response is whole when the charged rewrite is refused");
    ok(r2.status === 200 && r2.headers.get("x-idempotent-replay") === null && runs === 3 && replays.length === nReplays && j2.data === BIG.data, `a refused charged rewrite leaves no uncharged replay: the resend runs (runs ${runs}, replays ${replays.length - nReplays})`);
    ok(warns.length === 1 && /charged rewrite of a kept answer was refused/.test(warns[0]), `one line is logged for the dropped copy (${warns.length})`);
  } finally { console.warn = realWarn; server.close(); store.stop(); }
}

// The connector's measure of a kept answer (keptAnswerBytes, src/mcp-http.js
// decides by it whether a grant's answer its caller never received is owed)
// is the store's own: the bytes commit() hands the store, byte for byte.
// Before: 4 bytes under it for an answer kept with its model header, so an
// answer at the inline bound could be read as kept and not owed while the
// store refused it. Control: an answer with no kept header.
{
  const { keptAnswerBytes } = await import("../src/idempotency.js");
  const sizes = [];
  const inner = createLocalIdempotencyStore();
  const store = { ...inner, async set(k, v, size, o) { if (v !== null) sizes.push(size); return inner.set(k, v, size, o); } };
  const app = express();
  app.use(express.json());
  app.use(createIdempotency({ isCatalogRoute: (req) => req.path.startsWith("/api/m"), freeMode: true, store }));
  const BODY = { model: "served/m", text: "kept with its model" };
  app.post("/api/m-model", (req, res) => { res.set("X-Agent402-Model", "served/m"); res.json(BODY); });
  app.post("/api/m-plain", (req, res) => { res.json(BODY); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    for (const [path, header] of [["/api/m-model", "served/m"], ["/api/m-plain", null]]) {
      const n0 = sizes.length;
      const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a402_ck_measurecheckkey000000000", "idempotency-key": `m-${path}` }, body: "{}" });
      await r.json();
      await waitUntil(() => sizes.length !== n0, { deadlineMs: 10_000, stepMs: 10 });
      const measured = keptAnswerBytes(BODY, (h) => (h === "X-Agent402-Model" ? header : null));
      ok(sizes.length === n0 + 1 && sizes.at(-1) === measured, `${header ? "an answer kept with its model header" : "control: an answer with no kept header"}: the connector's measure equals the bytes the store is handed (${measured} vs ${sizes.at(-1)})`);
    }
  } finally { server.close(); }
}

// ── 2b. The event loop during a large replay ────────────────────────────────
// A replay of an 80 MB answer was a JSON.parse of the file and a res.json of
// the answer on the loop: 120 ms in one turn (27 ms at 20 MB). Now the file's
// digest is taken a slice per turn and its bytes are sent as they are. Timed
// inside this process with the repo's loop meter (scripts/lib/ours-clock.js
// gapMeter, collector pauses set apart), against a control at small size and
// a live control: the old parse and serialization of the same answer, timed
// by the same meter, read past the bound.
{
  const { gapMeter } = await import("./lib/ours-clock.js");
  const { createHash } = await import("node:crypto");
  const BOUND_MS = 20;
  const local = createLocalIdempotencyStore();
  const store = withLargeAnswers(local, { dir: join(tmp("loop"), "l") });
  const answers = { "/api/loop-big": { model: "m", data: "A".repeat(80 * MiB) }, "/api/loop-small": { model: "m", data: "a".repeat(2 * MiB) } };
  const app = express();
  app.use(express.json());
  app.use(createIdempotency({ isCatalogRoute: (req) => req.path.startsWith("/api/loop-"), freeMode: true, store }));
  let runs = 0;
  for (const p of Object.keys(answers)) app.post(p, (req, res) => { runs++; res.json(answers[p]); });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const B = `http://127.0.0.1:${server.address().port}`;
  // The body read a chunk at a time and hashed, never held whole here.
  const call = async (p) => {
    const r = await fetch(`${B}${p}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a402_ck_largeanswerkey0000000000", "idempotency-key": `loop-${p}` }, body: "{}" });
    const h = createHash("sha256");
    let n = 0;
    for await (const c of r.body) { h.update(c); n += c.length; }
    return { status: r.status, replay: r.headers.get("x-idempotent-replay"), type: r.headers.get("content-type"), n, sha: h.digest("hex") };
  };
  const timed = async (fn) => {
    const m = gapMeter(2, { lessCollector: true });
    const out = await fn();
    await new Promise((r) => setTimeout(r, 10));
    const g = m.stop();
    return { out, worst: g.worstLessCollector, wall: g.worstWall };
  };
  try {
    for (const p of Object.keys(answers)) {
      const want = createHash("sha256").update(JSON.stringify(answers[p])).digest("hex");
      const kept0 = store.largeAnswers().kept;
      await call(p);
      await waitUntil(() => store.largeAnswers().kept !== kept0, { deadlineMs: 30_000, stepMs: 20 });
      const before = runs;
      const t = await timed(() => call(p));
      const mb = (Buffer.byteLength(JSON.stringify(answers[p])) / MiB).toFixed(0);
      ok(t.out.status === 200 && t.out.replay === "true" && /^application\/json/.test(t.out.type || "") && t.out.sha === want && runs === before, `${mb} MB: the replay is the kept answer byte for byte, as JSON, the handler not run`);
      ok(t.worst < BOUND_MS, `${mb} MB: the longest loop turn during its replay is ${t.worst.toFixed(1)} ms (wall ${t.wall.toFixed(1)}), under ${BOUND_MS} ms${p.endsWith("small") ? " (control at small size)" : ""}`);
    }
    // Live control: the work a replay used to do, on the same meter.
    const text = JSON.stringify(answers["/api/loop-big"]);
    const old = await timed(async () => { await new Promise((r) => setTimeout(r, 5)); return JSON.stringify(JSON.parse(text)).length; });
    ok(old.worst >= BOUND_MS, `control: the old parse and serialization of the 80 MB answer read ${old.worst.toFixed(1)} ms in one turn on this meter, past the bound`);
  } finally { server.close(); store.stop(); }
}

// ── 3. The guard: route maxima against the bound ────────────────────────────
// Every JSON answer a route can produce must fit the replay bound, or a
// charged one cannot be sent again. The maxima the tree states:
{
  const b64 = (n) => 4 * Math.ceil(n / 3);
  const FIELDS = 64 * 1024; // the answer's own fields around its media
  const maxima = [];
  // An image the image tiers answer inline: at most MAX_DIM a side, bounded
  // by its RGBA bitmap plus a container's overhead.
  const { MAX_DIM } = await import("../src/tools/image-ops.js");
  maxima.push(["image (image-ops MAX_DIM)", b64(MAX_DIM * MAX_DIM * 4 + MiB) + FIELDS]);
  // A job's answer as the job record keeps it (src/mcp-tasks.js default).
  const tasks = await import("../src/mcp-tasks.js");
  if (Number.isFinite(tasks.TASK_MAX_RESULT_DEFAULT_BYTES)) maxima.push(["job record default", tasks.TASK_MAX_RESULT_DEFAULT_BYTES]);
  // The per-route answer table of the job record, where the tree has one
  // (src/job-result-ceiling.js): a video clip or an image as base64.
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
  if (existsSync(join(ROOT, "src", "job-result-ceiling.js"))) {
    const c = await import("../src/job-result-ceiling.js");
    for (const [slug, bytes] of Object.entries(c.JOB_ANSWER_MAX_BYTES || {})) maxima.push([`${slug} (job-result-ceiling)`, bytes]);
  }
  // The largest answer the buyer SDK accepts by default: a replay at least as large.
  const client = await import("../client/index.js");
  const sdkMax = new client.Agent402({ baseUrl: "https://x.test" }).maxResponseBytes;
  if (Number.isFinite(sdkMax)) maxima.push(["agent402-client default ceiling", sdkMax]);
  for (const [what, bytes] of maxima) ok(bytes <= IDEM_MAX_BODY_BYTES, `${what}: ${(bytes / MiB).toFixed(1)} MiB fits the ${IDEM_MAX_BODY_LABEL} replay bound`);
  ok(IDEM_INLINE_MAX_BYTES < IDEM_MAX_BODY_BYTES, "the inline bound is under the replay bound");
}

// A replay is sent from its file: clients that do not read hold a slice each,
// one caller's a share of the places, and each place is given back.
{
  const { createRequire } = await import("node:module");
  const express = createRequire(import.meta.url)("express"), net = await import("node:net");
  const { createIdempotency } = await import("../src/idempotency.js");
  const st = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("stalled"), "b") });
  const app = express(); app.set("trust proxy", true); app.use(express.json());
  let runs = 0;
  app.use(createIdempotency({ isCatalogRoute: () => true, freeMode: true, store: st }));
  app.post("/api/big", (_req, res) => { runs++; res.json({ tag: "v", data: "V".repeat(24 * 1024 * 1024) }); });
  const server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  const port = server.address().port, hdr = { "content-type": "application/json", authorization: "Bearer a402_ck_largeanswerkey0000000000", "idempotency-key": "stall" };
  const call = (ip) => fetch(`http://127.0.0.1:${port}/api/big`, { method: "POST", headers: { ...hdr, "x-forwarded-for": ip }, body: '{"q":1}' });
  const socks = [];
  const { waitUntil } = await import("./lib/wait-until.js");
  const until = async (f) => { await waitUntil(f, { deadlineMs: 20_000, stepMs: 25 }); return f(); };
  try {
    await (await call("198.51.100.1")).arrayBuffer();
    await until(() => st.largeAnswers().kept > 0);
    const base = process.memoryUsage().arrayBuffers;
    let busy = 0;
    const raw = `POST /api/big HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 203.0.113.7\r\nContent-Type: application/json\r\nAuthorization: ${hdr.authorization}\r\nIdempotency-Key: stall\r\nContent-Length: 7\r\n\r\n{"q":1}`;
    let answered = 0;
    for (let k = 0; k < 12; k++) { const s = net.connect(port, "127.0.0.1"); s.on("error", () => {}); s.once("connect", () => s.write(raw)); s.once("data", (d) => { answered++; if (/^HTTP\/1\.1 503/.test(d.toString("latin1"))) busy++; s.pause(); }); socks.push(s); }
    await until(() => answered === 12);
    const held = st.largeAnswers().replays.heldBytes, grew = (process.memoryUsage().arrayBuffers - base) / (1024 * 1024);
    ok(busy === 4 && held === 8 * 1024 * 1024, `one caller's twelve stalled replays take eight places, the rest are told to retry (${busy} busy, ${held / 1048576} MB held)`);
    ok(grew < 100, `eight stalled replays of a 24 MB answer hold slices, not the answer (${grew.toFixed(0)} MB)`);
    const near = await call("203.0.113.8"); await near.arrayBuffer();
    ok(near.status === 200, "an address beside it in the same network has places of its own");
    const r = await call("198.51.100.2"), j = await r.json();
    ok(r.status === 200 && r.headers.get("x-idempotent-replay") === "true" && j.data.length === 24 * 1024 * 1024 && runs === 1, "another caller's replay is sent whole meanwhile");
    for (const s of socks) s.destroy();
    ok(await until(() => st.largeAnswers().replays.heldBytes === 0), "a closed replay gives its place back");
  } finally { for (const s of socks) s.destroy(); server.closeAllConnections?.(); server.close(); st.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
