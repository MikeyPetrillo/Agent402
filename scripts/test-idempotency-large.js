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
import express from "express";
import { mkdtempSync, readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { withLargeAnswers, LARGE_REF, LARGE_KEY_SUFFIX, isLargeBusy, LARGE_ANSWER_DIR_NAME, IDEM_LARGE_MEMORY_DEFAULT_MB } from "../src/idempotency-large.js";
import { createLocalIdempotencyStore } from "../src/idempotency-store.js";
import { createIdempotency } from "../src/idempotency.js";
import { IDEM_INLINE_MAX_BYTES, IDEM_MAX_BODY_BYTES, IDEM_MAX_BODY_LABEL } from "../src/idempotency-limits.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`NOT OK - ${m}`); } };
setTimeout(() => { console.log("NOT OK - timed out"); process.exit(1); }, 60_000).unref();
const MiB = 1024 * 1024;
const answerOf = (mib, tag = "a") => ({ tag, data: tag.repeat(Math.ceil(mib * MiB)) });
const sizeOf = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const tmp = (label) => mkdtempSync(join(tmpdir(), `test-idem-large-${label}-`));

// ── 1. The store ─────────────────────────────────────────────────────────────
{
  const dir = join(tmp("store"), LARGE_ANSWER_DIR_NAME);
  let clock = 1_000_000;
  const inner = createLocalIdempotencyStore();
  const s = withLargeAnswers(inner, { dir, now: () => clock, diskMaxBytes: 7 * MiB, memoryMaxBytes: 64 * MiB, ttlMs: 60_000 });

  const small = { tag: "small" };
  ok(await s.set("k-small", small, sizeOf(small)) !== false && (await s.get("k-small"))?.tag === "small", "an answer under the inline bound is stored as before");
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
  const back = await s.get("k-big");
  ok(back?.tag === "b" && back.data === big.data, "it reads back whole");
  ok(await s.get("k-other") === null, "another key reads nothing");

  // A reference planted under another key (a buyer's own answer that names
  // the field) leads only to that key's own file, which does not exist.
  await inner.set(`k-forged${LARGE_KEY_SUFFIX}`, ref, sizeOf(ref));
  ok(await s.get("k-forged") === null, "a forged reference under another key reads nothing");
  // A reference under an answer's own key is never served as the answer.
  await inner.set("k-plain-ref", ref, sizeOf(ref));
  ok(await s.get("k-plain-ref") === null, "a reference found under an answer's own key reads nothing, never the reference");
  // A small answer inline and a large one by reference under the same key
  // (the first write, then its charged form): the large one is read.
  {
    const s2 = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("both"), "b") });
    await s2.set("k-both", small, sizeOf(small));
    const both = answerOf(2, "z");
    await s2.set("k-both", both, sizeOf(both));
    ok((await s2.get("k-both"))?.tag === "z", "a large answer kept after a small one under the same key is the one read");
    s2.stop();
  }

  // Kept again under the same key (the charged form): one file per key.
  const big2 = answerOf(3, "c");
  await s.set("k-big", big2, sizeOf(big2));
  ok(readdirSync(dir).length === 1 && (await s.get("k-big"))?.tag === "c", "the same key kept again replaces its file");

  // Disk bound: 7 MiB holds two 3 MiB answers; a third pushes out the soonest to expire.
  clock += 1;
  await s.set("k-d1", answerOf(3, "d"), sizeOf(answerOf(3, "d")));
  clock += 1;
  await s.set("k-d2", answerOf(3, "e"), sizeOf(answerOf(3, "e")));
  ok(await s.get("k-big") === null && (await s.get("k-d1"))?.tag === "d" && (await s.get("k-d2"))?.tag === "e", "past the disk bound the soonest to expire gives way");
  ok(s.largeAnswers().diskBytes <= 7 * MiB, `the files stay under the disk bound (${s.largeAnswers().diskBytes} bytes)`);

  // Expiry: past its life it reads nothing, and the sweep takes the file.
  clock += 61_000;
  ok(await s.get("k-d2") === null, "past its life the answer reads nothing");
  s.stop();

  // The ceiling: past maxBytes it is not kept (the call is answered as before).
  const capped = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(tmp("cap"), "c"), maxBytes: 2 * MiB });
  ok(await capped.set("k", answerOf(3), sizeOf(answerOf(3))) === false && await capped.get("k") === null, "an answer past IDEM_MAX_BODY_BYTES is not kept");
  capped.stop();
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
  ok(kept === true && bodyStringified === 0 && (await s.get("k-text"))?.data === big.data, "a large answer given its text is not serialized again");
  ok(seen.length === 1 && !Object.hasOwn(seen[0] || {}, "text"), "the inner store is never handed the text");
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
  ok(isLargeBusy(await s.get("k-ready")), "a read past the memory bound answers busy, not a miss");
  open();
  await held;
  ok((await s.get("k-ready"))?.tag === "f" && (await s.get("k-slow"))?.tag === "g", "once the write ends both read back");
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
    for (let i = 0; i < 100 && store.largeAnswers().kept === 0; i++) await new Promise((r) => setTimeout(r, 20));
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
        for (let i = 0; i < 100 && store.largeAnswers().kept === kept0; i++) await new Promise((res) => setTimeout(res, 20));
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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
