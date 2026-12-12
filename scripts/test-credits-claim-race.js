// Claim-once on the file store (src/credits.js, src/file-index-lock.js): the
// claim index `_sessions.json` is re-read and written under its lock file in
// one event-loop turn, so two claims racing never drop each other's entry and
// one paid checkout session mints exactly one key, ever.
//   (0) control: one claim mints, a second claim of it says claimed;
//   (1) two claims of two sessions under two buyer identities (different email
//       and card, so the per-buyer lock does not order them), held together
//       inside the claim's awaits, keep both entries; claiming either again
//       mints nothing (a dropped entry would mint a second key);
//   (2) a mint racing a refusal (a payment refunded before its claim) keeps
//       both the claim and the refusal;
//   (3) a mint racing a top-up keeps both entries;
//   (4) two processes sharing the directory: two different sessions keep both
//       entries, and the SAME session claimed by both mints one key;
//   (5) one key's record (src/credits.js mutateFile): child processes holding,
//       debiting and releasing on one key at once never spend more than it
//       loaded, and its balance, spend and held money equal what their
//       committed debits add up to;
//   (6) a top-up claimed in one process while others debit the key: neither
//       the top-up nor any debit is lost;
//   (7) the key's lock file: one left by a dead process (or an old one from
//       another host) is taken over at once; one a live holder keeps refuses
//       the hold with the gate's retryable 503 and moves nothing.
// Offline, file backend; a Stripe stub whose tax-ID read waits until every
// racing claim has reached it (a barrier), so the claims overlap every time.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { rmSync, readFileSync, readdirSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { oursMs } from "./lib/ours-clock.js";

const { createCredits, CREDIT_PACKS, emailKeyOf, hashKey } = await import("../src/credits.js");
const SELF = fileURLToPath(import.meta.url);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the Stripe stub ---------------------------------------------------------
// Every session is EU-billed with a VAT number, so the claim awaits the tax-ID
// read after it first reads the index; that read is the barrier.
function makeStripe(barrier) {
  const sessions = {};
  const paid = (id, { pack = "credits-20", email, refunded = false, topup = null, account = null }) => {
    const pi = `pi_${id}`;
    sessions[id] = {
      id, mode: "payment", payment_status: "paid", payment_intent: pi, customer: `cus_${id}`,
      customer_details: { email, address: { country: "DE" }, tax_ids: [{ type: "eu_vat", value: `DE${id.length}123` }] },
      metadata: { credits_pack: pack, ...(topup ? { credits_topup: topup, credits_account: account } : {}) },
      _refunded: refunded ? CREDIT_PACKS[pack].cents : 0,
    };
  };
  const stripe = {
    checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
    paymentIntents: { retrieve: async (pi) => { const s = sessions[pi.slice(3)]; return { id: pi, latest_charge: { amount: CREDIT_PACKS[s.metadata.credits_pack].cents, amount_refunded: s._refunded, payment_method_details: { card: { fingerprint: `fp_${s.id}` } } } }; } },
    customers: { listTaxIds: async () => { await barrier(); return { data: [] }; } },
    refunds: { create: async (a) => ({ id: `re_${a.payment_intent}`, status: "succeeded" }) },
  };
  return { stripe, paid };
}
// In-process barrier: the first `n` arrivals wait until all `n` are there.
function memBarrier() {
  let need = 0, waiting = [];
  const fn = async () => {
    if (need <= 0) return;
    need--;
    if (need === 0) { const w = waiting; waiting = []; w.forEach((r) => r()); return; }
    await new Promise((r) => waiting.push(r));
  };
  fn.arm = (n) => { need = n; waiting = []; };
  return fn;
}
// Cross-process barrier: a marker file per arrival, polled until `n` exist.
function fileBarrier(dir, n) {
  let used = false;
  return async () => {
    if (used) return;
    used = true;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${process.pid}`), "");
    const t0 = Date.now();
    while (readdirSync(dir).length < n && Date.now() - t0 < 10_000) await wait(5);
  };
}

// ---- child mode: claim the named sessions from another process ---------------
if (process.argv[2] === "--child") {
  const [, , , dir, barrierDir, n, ...ids] = process.argv;
  const { stripe, paid } = makeStripe(fileBarrier(barrierDir, Number(n)));
  for (const id of ids) paid(id, { email: `${id}@buyer.example` });
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: dir, log: () => {} });
  const out = [];
  for (const id of ids) { const r = await cr.claim(id); out.push({ id, status: r.status, keyId: r.keyId || null }); }
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

// ---- child mode: hold, debit and release on one key, or top it up ------------
const micro = (usd) => Math.round(Number(usd) * 1_000_000);
if (process.argv[2] === "--record-child") {
  const [, , , dir, barrierDir, n, mode, key, calls, priceUsd, topSession, keyId, account] = process.argv;
  const barrier = fileBarrier(barrierDir, Number(n));
  const { stripe, paid } = makeStripe(barrier);
  let booked = 0;
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: dir, onDebit: (d) => { booked += micro(d.priceUsd); }, log: () => {} });
  const out = { held: 0, refused: 0, settled: 0, released: 0, charged: 0, booked: 0, errors: 0, topup: null };
  if (mode === "topup") {
    paid(topSession, { email: "rec@buyer.example", topup: keyId, account });
    out.topup = (await cr.claim(topSession)).status; // waits at the barrier inside the claim
  } else {
    await barrier();
    for (let i = 0; i < Number(calls); i++) {
      let a;
      try { a = cr.authorize(key, Number(priceUsd)); } catch { out.errors++; continue; }
      if (!a.ok) { out.refused++; await new Promise((r) => setImmediate(r)); continue; }
      out.held++;
      await new Promise((r) => setImmediate(r)); // the hold stays out across a turn, as a running call's does
      try {
        if (i % 4 === 3) { cr.release(a.hash, a.heldMicro); out.released++; }
        else { const c = cr.settle(a.hash, a.heldMicro, "race"); out.settled++; out.charged += micro(c?.chargedUsd); }
      } catch { out.errors++; }
    }
  }
  out.booked = booked;
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}
// ---- child mode: take a key's lock file and die holding it ---------------------
if (process.argv[2] === "--lock-and-die") {
  const { privateLockSync } = await import("../src/private-file.js");
  if (!privateLockSync(process.argv[3], { waitMs: 100 })) process.exit(2);
  process.exit(0); // the lock file stays behind, naming a pid that is gone
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const ROOT = join(tmpdir(), `test-credits-claim-race-${process.pid}`);
rmSync(ROOT, { recursive: true, force: true });
const index = (dir) => (existsSync(join(dir, "_sessions.json")) ? JSON.parse(readFileSync(join(dir, "_sessions.json"), "utf8")) : {});
const keyFiles = (dir) => readdirSync(dir).filter((f) => f.startsWith("k_") && f.endsWith(".json"));
const minted = (rs) => rs.filter((r) => r.status === "minted").length;

try {
  const DIR = join(ROOT, "one");
  const barrier = memBarrier();
  const { stripe, paid } = makeStripe(barrier);
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {} });

  // ---- (0) control: one claim ---------------------------------------------
  paid("cs_ctl", { email: "ctl@buyer.example" });
  const c1 = await cr.claim("cs_ctl");
  const c2 = await cr.claim("cs_ctl");
  ok(c1.status === "minted" && typeof c1.key === "string" && index(DIR).cs_ctl, `control: a single claim mints and is indexed (${c1.status})`);
  ok(c2.status === "claimed" && c2.keyId === c1.keyId && keyFiles(DIR).length === 1, `control: claiming it again mints nothing (${c2.status})`);

  // ---- (1) two buyers, two sessions, at once ------------------------------
  paid("cs_ra", { email: "a@buyer.example" });
  paid("cs_rb", { email: "b@buyer.example" });
  barrier.arm(2);
  const [ra, rb] = await Promise.all([cr.claim("cs_ra"), cr.claim("cs_rb")]);
  const idx1 = index(DIR);
  ok(ra.status === "minted" && rb.status === "minted", `both racing claims mint (${ra.status}, ${rb.status})`);
  ok(Boolean(idx1.cs_ra && idx1.cs_rb), `the index keeps both racing claims (cs_ra ${idx1.cs_ra ? "kept" : "DROPPED"}, cs_rb ${idx1.cs_rb ? "kept" : "DROPPED"})`);
  const again = [await cr.claim("cs_ra"), await cr.claim("cs_rb")];
  ok(minted(again) === 0 && again.every((r) => r.status === "claimed"), `claiming either session again mints no second key (${again.map((r) => r.status).join(", ")})`);
  ok(keyFiles(DIR).length === 3, `one key per paid session (${keyFiles(DIR).length} key records for 3 sessions)`);

  // ---- (2) a mint racing a refusal ----------------------------------------
  paid("cs_mint", { email: "m@buyer.example" });
  paid("cs_refd", { email: "r@buyer.example", refunded: true });
  barrier.arm(2);
  const [rm2, rr2] = await Promise.all([cr.claim("cs_mint"), cr.claim("cs_refd")]);
  const idx2 = index(DIR);
  ok(rm2.status === "minted" && rr2.status === "refunded", `a mint and a refused claim race (${rm2.status}, ${rr2.status})`);
  ok(Boolean(idx2.cs_mint) && String(idx2.cs_refd || "").includes("refunded"), `the index keeps the claim and the refusal (cs_refd: ${idx2.cs_refd || "DROPPED"})`);
  const rr2b = await cr.claim("cs_refd");
  ok(rr2b.status === "refunded" && keyFiles(DIR).length === 4, `the refused session claimed again mints nothing (${rr2b.status})`);

  // ---- (3) a mint racing a top-up -----------------------------------------
  paid("cs_own", { email: "own@buyer.example" });
  const own = await cr.claim("cs_own");
  paid("cs_top", { email: "own@buyer.example", topup: own.keyId, account: emailKeyOf("own@buyer.example") });
  paid("cs_new", { email: "new@buyer.example" });
  barrier.arm(2);
  const [rt3, rn3] = await Promise.all([cr.claim("cs_top"), cr.claim("cs_new")]);
  const idx3 = index(DIR);
  ok(rt3.status === "topped_up" && rn3.status === "minted", `a top-up and a mint race (${rt3.status}, ${rn3.status})`);
  ok(Boolean(idx3.cs_top && idx3.cs_new), `the index keeps the top-up and the mint (cs_top ${idx3.cs_top ? "kept" : "DROPPED"})`);

  // ---- (4) two processes sharing the directory ----------------------------
  const child = (dir, barrierDir, n, ...ids) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SELF, "--child", dir, barrierDir, String(n), ...ids], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.on("close", (code) => { try { resolve(JSON.parse(out)); } catch { resolve([{ status: `exit ${code}` }]); } });
  });
  const D2 = join(ROOT, "two");
  const [pa, pb] = await Promise.all([child(D2, join(ROOT, "bar-2"), 2, "cs_pa"), child(D2, join(ROOT, "bar-2"), 2, "cs_pb")]);
  const idx4 = index(D2);
  ok(pa[0].status === "minted" && pb[0].status === "minted" && Boolean(idx4.cs_pa && idx4.cs_pb), `two processes, two sessions: both minted and both kept (${pa[0].status}, ${pb[0].status}; index ${Object.keys(idx4).join(",")})`);
  const D3 = join(ROOT, "three");
  const same = await Promise.all([child(D3, join(ROOT, "bar-3"), 3, "cs_same"), child(D3, join(ROOT, "bar-3"), 3, "cs_same"), child(D3, join(ROOT, "bar-3"), 3, "cs_same")]);
  const flat = same.map((r) => r[0]);
  ok(minted(flat) === 1 && keyFiles(D3).length === 1, `three processes claiming ONE session mint exactly one key (${flat.map((r) => r.status).join(", ")}; ${keyFiles(D3).length} key record(s))`);
  ok(new Set(flat.map((r) => r.keyId)).size === 1, "every process names the same key");
  ok(!readdirSync(D3).some((f) => f.includes(".lock")) && !readdirSync(DIR).some((f) => f.includes(".lock")), "no lock file is left behind");

  // ---- (5) one key's record, held and debited from several processes -------
  const recChild = (dir, barrierDir, n, ...args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SELF, "--record-child", dir, barrierDir, String(n), ...args], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.on("close", (code) => { try { resolve(JSON.parse(out)); } catch { resolve({ exit: code, errors: 1 }); } });
  });
  const recOf = (dir, key) => JSON.parse(readFileSync(join(dir, `k_${hashKey(key)}.json`), "utf8"));
  const sum = (rs, f) => rs.reduce((a, r) => a + (Number(r[f]) || 0), 0);
  const mintIn = async (dir, session) => {
    const { stripe, paid } = makeStripe(async () => {});
    paid(session, { email: "rec@buyer.example" });
    const c = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: dir, log: () => {} });
    return { cr: c, minted: await c.claim(session) };
  };
  const D5 = join(ROOT, "five");
  const { minted: k5 } = await mintIn(D5, "cs_rec5");
  const loaded5 = recOf(D5, k5.key).loadedMicro;
  const r5 = await Promise.all([0, 1, 2, 3].map(() => recChild(D5, join(ROOT, "bar-5"), 4, "debit", k5.key, "15", "1")));
  const rec5 = recOf(D5, k5.key);
  ok(sum(r5, "errors") === 0 && sum(r5, "held") > 0, `four processes hold, debit and release on one key with no failed call (${sum(r5, "held")} holds, ${sum(r5, "settled")} debits, ${sum(r5, "released")} releases, ${sum(r5, "refused")} refused)`);
  ok(rec5.spentMicro <= loaded5 && sum(r5, "charged") <= loaded5 && rec5.balanceMicro >= 0, `the key never serves more than it loaded (${sum(r5, "charged")} micro debited across the processes, ${loaded5} loaded)`);
  ok(rec5.spentMicro === sum(r5, "charged") && sum(r5, "booked") === sum(r5, "charged"), `the key's spend equals the sum of the committed debits (${rec5.spentMicro} on the record, ${sum(r5, "charged")} debited)`);
  ok(rec5.balanceMicro === loaded5 - rec5.spentMicro && (rec5.heldMicro || 0) === 0 && rec5.calls === sum(r5, "settled"), `balance, held money and call count add up (balance ${rec5.balanceMicro}, held ${rec5.heldMicro || 0}, calls ${rec5.calls} for ${sum(r5, "settled")} debits)`);

  // ---- (6) a top-up racing debits on the same key ---------------------------
  const D6 = join(ROOT, "six");
  const { minted: k6 } = await mintIn(D6, "cs_rec6");
  const loaded6 = recOf(D6, k6.key).loadedMicro;
  const r6 = await Promise.all([
    recChild(D6, join(ROOT, "bar-6"), 4, "topup", k6.key, "0", "0", "cs_top6", k6.keyId, emailKeyOf("rec@buyer.example")),
    ...[0, 1, 2].map(() => recChild(D6, join(ROOT, "bar-6"), 4, "debit", k6.key, "8", "1")),
  ]);
  const rec6 = recOf(D6, k6.key);
  const topCents = CREDIT_PACKS["credits-20"].cents;
  ok(r6[0].topup === "topped_up" && sum(r6, "errors") === 0, `the top-up lands while three processes debit (${r6[0].topup})`);
  ok(rec6.loadedMicro === loaded6 + topCents * 10_000 && (rec6.sessions || []).includes("cs_top6"), `the top-up is kept (loaded ${rec6.loadedMicro} micro, ${loaded6 + topCents * 10_000} expected)`);
  ok(rec6.spentMicro === sum(r6, "charged") && rec6.balanceMicro === rec6.loadedMicro - rec6.spentMicro && (rec6.heldMicro || 0) === 0, `every debit is kept beside it (spent ${rec6.spentMicro}, debited ${sum(r6, "charged")}, balance ${rec6.balanceMicro})`);

  // ---- (7) the key's lock file ----------------------------------------------
  {
    const { cr: c7, minted: k7 } = await mintIn(join(ROOT, "seven"), "cs_rec7");
    const lock = join(ROOT, "seven", `k_${hashKey(k7.key)}.json.lock`);
    const died = await new Promise((resolve) => spawn(process.execPath, [SELF, "--lock-and-die", lock], { stdio: "inherit" }).on("close", resolve));
    ok(died === 0 && existsSync(lock), "a process that died holding the key's lock left its lock file");
    let t0 = oursMs();
    let a = null;
    try { a = c7.authorize(k7.key, 1); } catch { a = null; }
    ok(a?.ok === true && oursMs() - t0 < 200 && !existsSync(lock), `the dead process's lock is taken over at once and the hold placed (${oursMs() - t0} ms)`);
    if (a?.ok) c7.release(a.hash, a.heldMicro);
    const { privateLockHost } = await import("../src/private-file.js");
    writeFileSync(lock, JSON.stringify({ token: "old", pid: 1, host: "another-host", at: Date.now() - 60_000 }), { mode: 0o600 });
    try { a = c7.authorize(k7.key, 1); } catch { a = null; }
    ok(a?.ok === true && !existsSync(lock), "an old lock from another host is taken over by its age");
    if (a?.ok) c7.release(a.hash, a.heldMicro);
    const before = recOf(join(ROOT, "seven"), k7.key);
    writeFileSync(lock, JSON.stringify({ token: "live", pid: process.pid, host: privateLockHost(), at: Date.now() }), { mode: 0o600 });
    const res = { code: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, on() {}, getHeader() {} };
    let nexted = false;
    t0 = oursMs();
    c7.gate(() => ({ priceUsd: 1, slug: "race" }))({ method: "POST", path: "/api/race", headers: { authorization: `Bearer ${k7.key}` } }, res, () => { nexted = true; });
    let threw = null;
    try { c7.charge(hashKey(k7.key), 1, "race"); } catch (e) { threw = e?.code; }
    const after = recOf(join(ROOT, "seven"), k7.key);
    ok(!nexted && res.code === 503 && res.body?.reason === "unavailable" && res.headers["X-Credits-Error"] === "unavailable", `a lock a live holder keeps refuses the hold with the retryable 503 (${res.code}, after ${oursMs() - t0} ms)`);
    ok(threw === "EINDEXLOCK" && after.balanceMicro === before.balanceMicro && (after.heldMicro || 0) === (before.heldMicro || 0) && after.spentMicro === before.spentMicro, `and nothing moves on the key while it is held (${threw})`);
    rmSync(lock, { force: true });
    try { a = c7.authorize(k7.key, 1); } catch { a = null; }
    ok(a?.ok === true, "control: with the holder gone the same hold is placed");
    if (a?.ok) c7.release(a.hash, a.heldMicro);
  }
  ok(![D5, D6, join(ROOT, "seven")].some((d) => readdirSync(d).some((f) => f.includes(".lock"))), "no key lock file is left behind");
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
