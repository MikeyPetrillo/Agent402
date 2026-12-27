#!/usr/bin/env node
// Credits jobs (src/credits-jobs.js): the shared bounds a long run takes.
// - One balance holds at most CREDITS_JOBS_PER_BALANCE long runs at once,
//   whatever number of connected apps it signed in, so one balance never takes
//   every slot of the shared store; another balance still starts (control).
// - A keyed call that started nothing leaves no idempotency entry, and one
//   connection's keyed calls never evict another connection's entry: a retry of
//   the same key is handed the same job, not a second paid run.
// Offline: a fake job store and a loopback that never answers.
//
//   node scripts/test-credits-jobs-caps.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";

const { createCreditsJobs, CREDITS_JOBS_PER_BALANCE } = await import("../src/credits-jobs.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const keepAlive = setInterval(() => {}, 1000);
const def = { slug: "long-tool" };
const makeStore = (max = 64) => {
  let active = 0, n = 0;
  const recs = new Map();
  return {
    runs: () => n,
    atCapacity: () => active >= max,
    RUN_TIMEOUT_MS: 600_000,
    create: async () => { active++; const r = { taskId: "a".repeat(36) + String(++n).padStart(12, "0"), status: "working", paidFrom: "credits" }; recs.set(r.taskId, r); return r; },
    get: (id) => recs.get(id), read: (id) => recs.get(id),
    recOf: (id) => recs.get(id),
    update: () => {}, cancel: () => {}, fail: async (id) => { active--; const r = recs.get(id); if (r) r.status = "failed"; }, complete: async (id) => { active--; const r = recs.get(id); if (r) r.status = "completed"; },
  };
};
const make = (st) => createCreditsJobs({ store: () => st, loopback: () => new Promise(() => {}), baseUrl: "http://x", holdWaitMs: 5, refusalWaitMs: 5, log: () => {} });

// --- one balance, many connected apps ------------------------------------------------
{
  ok(Number.isInteger(CREDITS_JOBS_PER_BALANCE) && CREDITS_JOBS_PER_BALANCE >= 4 && CREDITS_JOBS_PER_BALANCE < 64, `a per-balance bound is exported below the shared store's size (${CREDITS_JOBS_PER_BALANCE})`);
  const st = makeStore(64);
  const cj = make(st);
  let started = 0, refused = 0, lastRefusal = "";
  for (let g = 0; g < 16; g++) for (let k = 0; k < 4; k++) {
    const r = await cj.start({ def, params: { k }, grant: { id: `g${g}`, keyId: "K1", capUsd: 50 } });
    if (r.refused) { refused++; lastRefusal = r.refused; } else started++;
  }
  ok(started === CREDITS_JOBS_PER_BALANCE, `16 apps on one balance start ${CREDITS_JOBS_PER_BALANCE} runs at most (started ${started}, refused ${refused})`);
  ok(/Nothing was charged/.test(lastRefusal), `the refusal says nothing was charged (${lastRefusal.slice(0, 90)})`);
  const other = await cj.start({ def, params: {}, grant: { id: "other", keyId: "K2", capUsd: 50 } });
  ok(!other.refused && other.url, `(control) another balance still starts a run (${other.refused || "started"})`);
  const one = makeStore(64);
  const cj1 = make(one);
  let s1 = 0;
  for (let k = 0; k < 4; k++) { const r = await cj1.start({ def, params: { k }, grant: { id: "solo", keyId: "K9", capUsd: 50 } }); if (!r.refused) s1++; }
  ok(s1 === 4, `(control) one app on one balance still starts its four runs (${s1})`);
}

// --- keyed calls: refused calls leave nothing; one connection cannot evict another ----
{
  const st = makeStore(64);
  const cj = make(st);
  const victim = { def, params: { v: 1 }, grant: { id: "victimG", keyId: "K3", capUsd: 5 }, idempotencyKey: "victim-1" };
  const a = await cj.start(victim);
  const b = await cj.start(victim);
  ok(a.url && b.again && b.url === a.url, "(control) a keyed retry is handed the same job");
  const ag = { id: "atk", keyId: "KA", capUsd: 50 };
  for (let k = 0; k < 4; k++) await cj.start({ def, params: { k }, grant: ag });
  let ref = 0;
  for (let i = 0; i < 5_001; i++) { const r = await cj.start({ def, params: {}, grant: ag, idempotencyKey: `x${i}` }); if (r.refused) ref++; }
  ok(ref === 5_001, `the other connection's 5,001 keyed calls are all refused (${ref})`);
  const runsBefore = st.runs();
  const c = await cj.start(victim);
  ok(c.again && c.url === a.url && st.runs() === runsBefore, `after them, the victim's retry is handed its own job, not a new run (again ${!!c.again}, runs ${runsBefore} -> ${st.runs()})`);
}

// --- keyed calls: runs that started leave another balance's entry alone ---------------
// The entries are one bounded map. A run that ends with no result keeps no
// entry, and when the map is full the balance holding the most gives up its
// own oldest, so neither failing runs nor many finished ones push out another
// balance's key (whose retry would then start, and charge, a second run).
{
  const tick = () => new Promise((r) => setTimeout(r, 2));
  const withLoopback = (st, loopback, keyedMax) => createCreditsJobs({ store: () => st, loopback, baseUrl: "http://x", holdWaitMs: 5, refusalWaitMs: 5, log: () => {}, keyedMax });
  const headers = { get: () => null };
  const victim = { def, params: { v: 1 }, grant: { id: "victimG", keyId: "K3", capUsd: 5 }, idempotencyKey: "victim-1" };
  const atk = { id: "atk", keyId: "KA", capUsd: 50 };
  // Runs that fail at once (a route's quick refusal: started, never charged).
  {
    const st = makeStore(1_000_000);
    const cj = withLoopback(st, async ({ params }) => (params?.v ? new Promise(() => {}) : { status: 422, json: { error: "bad input" }, headers }), 20);
    const a = await cj.start(victim);
    let answered = 0;
    for (let i = 0; i < 60; i++) { const r = await cj.start({ def, params: {}, grant: atk, idempotencyKey: `f${i}` }); if (r.answered?.status === 422) answered++; }
    await tick();
    const runsBefore = st.runs();
    const c = await cj.start(victim);
    ok(answered === 60 && c.again && c.url === a.url && st.runs() === runsBefore, `another balance's 60 keyed runs that failed uncharged, past a map of 20, leave the victim's key its job (failed ${answered}, again ${!!c.again}, runs ${runsBefore} -> ${st.runs()})`);
  }
  // Runs that started and are kept: the balance holding the most gives up its own oldest.
  {
    const st = makeStore(1_000_000);
    const cj = withLoopback(st, () => new Promise(() => {}), 4);
    const a = await cj.start(victim);
    // One balance through several connected apps (a connection holds four runs at most).
    const app = (i) => ({ ...atk, id: `atk${i % 2}` });
    const first = { def, params: {}, grant: app(0), idempotencyKey: "d0" };
    await cj.start(first);
    for (let i = 1; i < 6; i++) await cj.start({ def, params: {}, grant: app(i), idempotencyKey: `d${i}` });
    const runsBefore = st.runs();
    const c = await cj.start(victim);
    ok(runsBefore === 7 && c.again && c.url === a.url && st.runs() === runsBefore, `another balance's six keyed runs, past a map of four, leave the victim's key its job (again ${!!c.again}, runs ${runsBefore} -> ${st.runs()})`);
    const last = await cj.start({ def, params: {}, grant: app(5), idempotencyKey: "d5" });
    ok(last.again === true && st.runs() === runsBefore, "(control) the busy balance's newest key is still handed its own job");
    await cj.start(first);
    ok(st.runs() === runsBefore + 1, "(control) the busy balance's oldest key is the one that gave way");
  }
}

// --- reading a finished file: the read budget, and only the bytes asked for ----------
// The page and the file of a credits job read the record under the process's
// read budget (src/job-read-budget.js), as a job poll does: a read the budget
// cannot hold answers 503 with Retry-After, uncharged (the job was paid when it
// ran), and the file decodes only the bytes a range asks for, a slice at a time.
// Before: each request, every range included, decoded the whole file at once
// with nothing bounding how many did so. Controls: every range reads back the
// file's own bytes; a file kept as base64 with line breaks (not plain) is still
// served whole and in ranges.
{
  const express = (await import("express")).default;
  const { createReadBudget } = await import("../src/job-read-budget.js");
  const { randomBytes } = await import("node:crypto");
  const MB = 1024 * 1024;
  const file = randomBytes(3 * MB + 7);
  const plain = file.toString("base64");
  const wrapped = plain.replace(/(.{76})/g, "$1\n");
  const idOf = (c) => c.repeat(48);
  const recs = new Map();
  const put = (id, b64, type = "video/mp4") => recs.set(id, { taskId: id, slug: "long-tool", status: "completed", paidFrom: "credits", result: { body: { encoding: "base64", contentType: type, data: b64 } } });
  put(idOf("a"), plain); put(idOf("b"), wrapped);
  let reads = 0;
  // "c" is a record whose size the store does not know (a restart's older record: null).
  put(idOf("c"), plain);
  // "d" finished between its size read (working: 0) and its load.
  put(idOf("d"), plain);
  let heldAtRead = -1;
  const st = { TTL_MS: 3_600_000, get: async (id) => { reads++; heldAtRead = budget.view().heldBytes; return recs.get(id) || null; }, resultBytesHint: (id) => (id === idOf("c") ? null : id === idOf("d") ? 0 : recs.get(id)?.result.body.data.length || 0) };
  const budget = createReadBudget({ maxBytes: 64 * MB });
  const cj = createCreditsJobs({ store: () => st, loopback: () => new Promise(() => {}), baseUrl: "http://x", log: () => {}, readBudget: budget });
  const app = express();
  cj.mount(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const B = `http://127.0.0.1:${server.address().port}`;
  const decoded = [];
  const realFrom = Buffer.from;
  try {
    for (const [c, label] of [["a", "plain base64"], ["b", "control: base64 with line breaks"]]) {
      const whole = await fetch(`${B}/r/job/${idOf(c)}/file`);
      const got = Buffer.from(await whole.arrayBuffer());
      ok(whole.status === 200 && got.equals(file) && whole.headers.get("content-length") === String(file.length), `${label}: the whole file reads back as its bytes`);
      for (const [from, to] of [[0, 0], [1, 2], [196_607, 196_609], [5, 1_000_004], [file.length - 3, file.length - 1]]) {
        Buffer.from = function (v, enc, ...rest) { if (enc === "base64" && typeof v === "string") decoded.push(v.length); return realFrom.call(Buffer, v, enc, ...rest); };
        let r, part;
        try { r = await fetch(`${B}/r/job/${idOf(c)}/file`, { headers: { range: `bytes=${from}-${to}` } }); part = Buffer.from(await r.arrayBuffer()); } finally { Buffer.from = realFrom; }
        ok(r.status === 206 && r.headers.get("content-range") === `bytes ${from}-${to}/${file.length}` && part.equals(file.subarray(from, to + 1)), `${label}: bytes ${from}-${to} read back as the file's own`);
      }
      if (c === "a") {
        ok(decoded.length > 0 && maxOf(decoded) <= 256 * 1024, `a range decodes only its own span, a slice at a time (largest decode ${maxOf(decoded)} characters of ${plain.length})`);
        ok(decoded.reduce((x, y) => x + y, 0) < plain.length, "and never the whole file for a range");
      }
      decoded.length = 0;
    }
    ok(budget.view().heldBytes === 0, "every read gives its hold back");
    const hog = budget.take(10_000 * MB);
    reads = 0;
    const busyFile = await fetch(`${B}/r/job/${idOf("a")}/file`, { headers: { range: "bytes=0-9" } });
    const busyPage = await fetch(`${B}/r/job/${idOf("a")}`);
    ok(busyFile.status === 503 && busyPage.status === 503 && busyFile.headers.get("retry-after") === "5" && /no-store/.test(busyFile.headers.get("cache-control") || "") && /kept until the link expires/.test(await busyPage.text()), "a file or page read the budget cannot hold answers 503 with Retry-After, and says the result is kept");
    ok(reads === 0, "and reads nothing from the store");
    hog();
    const page = await fetch(`${B}/r/job/${idOf("a")}`);
    ok(page.status === 200 && /<video controls playsinline src="\/r\/job\/a{48}\/file">/.test(await page.text()), "control: once the budget has room the page is served");
    // A record whose size the store does not know is held at the largest
    // record's size before it is read, then at its own (src/job-read-budget.js).
    const { provisionalBytesOf } = await import("../src/job-read-budget.js");
    const unknown = await fetch(`${B}/r/job/${idOf("c")}/file`);
    const ub = Buffer.from(await unknown.arrayBuffer());
    ok(unknown.status === 200 && ub.equals(file) && heldAtRead === provisionalBytesOf(st), `a file whose size the store does not know holds the largest record's size before the store read (${Math.round(heldAtRead / MB)} MB), and reads back whole`);
    heldAtRead = -1;
    await fetch(`${B}/r/job/${idOf("a")}`).then((r) => r.text());
    ok(heldAtRead === plain.length, `control: a known size holds that size before the read (${heldAtRead} bytes)`);
    ok(budget.view().heldBytes === 0, "and both give their holds back");
    // A job that finished between its size read and its load: its result is
    // held once read, against the budget and the share, before anything is sent.
    const opened = [];
    const open0 = budget.open;
    budget.open = (hid, who, n) => { const e = open0(hid, who, n); opened.push({ n, keys: e?.keys || null }); return e; };
    try {
      heldAtRead = -1;
      const okPage = await fetch(`${B}/r/job/${idOf("d")}`);
      ok(okPage.status === 200 && /<video/.test(await okPage.text()) && heldAtRead === 0 && opened.at(-1)?.n >= plain.length, `control: a page whose size read said working loads with no hold, then holds the result's size before it answers (${opened.at(-1)?.n} bytes)`);
      const keys = opened.at(-1)?.keys || [];
      const hog2 = budget.take(10_000 * MB);
      reads = 0;
      const spent = await fetch(`${B}/r/job/${idOf("d")}/file`);
      hog2();
      ok(spent.status === 503 && spent.headers.get("retry-after") === "5" && reads === 1 && !(await spent.text()).includes(plain.slice(0, 64)), "with the budget spent, that file read is refused once its record is read: 503 with Retry-After, no bytes sent");
      const mine = budget.open("credits-job:mine", keys, 15 * MB);
      const shared = await fetch(`${B}/r/job/${idOf("d")}`);
      ok(mine && shared.status === 503 && shared.headers.get("retry-after") === "5" && budget.view().busyShare >= 1, `with its caller's share held (15 of 16 MB under ${keys.join(" ")}), that page is refused for its share: 503 with Retry-After`);
      budget.leave(mine);
      ok(budget.view().heldBytes === 0, "and neither refused read keeps a hold");
    } finally { budget.open = open0; }
  } finally { Buffer.from = realFrom; server.close(); }
}

clearInterval(keepAlive);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
