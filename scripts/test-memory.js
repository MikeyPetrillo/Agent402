// Unit tests for Memory v2 (coordination + provenance + recall).
// Exercises the module directly with two simulated wallets — no HTTP, no payments.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Its own SQLite file: the retention sweep below is global over the file.
process.env.MEMORY_DB_FILE ||= join(mkdtempSync(join(tmpdir(), "mem-test-")), "agent402.db");
const {
  memoryPut, memoryGet, memoryDelete, memoryIncr, memoryCas,
  grant, revoke, listGrants, getLog, remember, recall, forget,
  sweepMemoryAudit, auditRetentionDays, AUDIT_RETENTION_DEFAULT_DAYS, fnv1a, MAX_DOC_META_BYTES,
} = await import("../src/tools/memory.js");

const rnd = () => "0x" + createHash("sha256").update(Math.random() + "" + Date.now()).digest("hex").slice(0, 40);
const A = rnd();
const B = rnd();

let pass = 0;
const checks = [];
function ok(name, cond) {
  checks.push([name, !!cond]);
  if (cond) pass++;
  console.log(`${cond ? "✓" : "✗ FAIL"}  ${name}`);
}
function throws(name, fn, codeWanted) {
  try {
    fn();
    ok(name + " (should throw)", false);
  } catch (e) {
    ok(`${name} -> ${e.statusCode || "?"} ${e.message.slice(0, 50)}`, codeWanted ? e.statusCode === codeWanted : true);
  }
}

// --- own-namespace KV + TTL ---
const w = memoryPut(A, "task/1", { status: "done" }, { actor: A });
ok("put returns owner", w.owner === A);
ok("get round-trips", JSON.stringify(memoryGet(A, "task/1", { actor: A }).value) === JSON.stringify({ status: "done" }));
const wt = memoryPut(A, "ephemeral", "x", { actor: A, ttlSeconds: 3600 });
ok("ttl sets expiresAt ~now+3600", Math.abs(wt.expiresAt - (Math.floor(Date.now() / 1000) + 3600)) <= 2);
ok("delete works", memoryDelete(A, "task/1", { actor: A }).deleted === true);
throws("get missing key", () => memoryGet(A, "task/1", { actor: A }), 404);

// --- atomic counter ---
ok("incr creates at by", memoryIncr(A, "ctr", 5, A).value === 5);
ok("incr adds", memoryIncr(A, "ctr", 3, A).value === 8);
ok("incr default +1", memoryIncr(A, "ctr", undefined, A).value === 9);
ok("incr negative", memoryIncr(A, "ctr", -4, A).value === 5);
memoryPut(A, "word", "hello", { actor: A });
throws("incr on non-numeric", () => memoryIncr(A, "word", 1, A), 400);
// --- M9: retry-safe writes with a client request id ---
ok("incr with a requestId applies", memoryIncr(A, "ridc", 1, A, { requestId: "r-1" }).value === 1);
{ const again = memoryIncr(A, "ridc", 1, A, { requestId: "r-1" }); ok("a retry with the same requestId replays and counts once", again.value === 1 && again.replayed === true && memoryGet(A, "ridc", { actor: A }).value === 1); }
throws("the same requestId for a different write is refused", () => memoryIncr(A, "ridc", 2, A, { requestId: "r-1" }), 409);
ok("without a requestId every call counts", memoryIncr(A, "ridc", 1, A).value === 2);
ok("a retried delete replays", memoryDelete(A, "ridc", { actor: A, requestId: "d-1" }).deleted === true && memoryDelete(A, "ridc", { actor: A, requestId: "d-1" }).deleted === true);

// --- isolation: B cannot touch A without a grant ---
throws("B read A (no grant)", () => memoryGet(A, "ctr", { actor: B }), 403);
throws("B write A (no grant)", () => memoryPut(A, "x", 1, { actor: B }), 403);

// --- grants: read then readwrite then revoke ---
grant(A, B, "read");
ok("B can read A after read-grant", memoryGet(A, "ctr", { actor: B }).value === 5);
throws("B still cannot write with read-grant", () => memoryPut(A, "x", 1, { actor: B }), 403);
grant(A, B, "readwrite");
ok("B can write A after readwrite-grant", memoryPut(A, "fromB", { by: "B" }, { actor: B }).owner === A);
ok("A sees B's write", JSON.stringify(memoryGet(A, "fromB", { actor: A }).value) === JSON.stringify({ by: "B" }));
ok("listGrants shows B", listGrants(A).grants.some((g) => g.grantee === B.toLowerCase() && g.mode === "readwrite"));
ok("incr shared by B", memoryIncr(A, "shared-ctr", 1, B).value === 1 && memoryIncr(A, "shared-ctr", 1, A).value === 2);
revoke(A, B);
throws("B blocked after revoke", () => memoryGet(A, "ctr", { actor: B }), 403);

// --- compare-and-set: locks + optimistic concurrency ---
let c = memoryCas(A, "locks/job", null, "agent-7", { actor: A, ttlSeconds: 30, hasValue: true });
ok("cas acquires absent key (lock)", c.swapped === true && c.value === "agent-7");
ok("cas sets ttl lease ~now+30", Math.abs(c.expiresAt - (Math.floor(Date.now() / 1000) + 30)) <= 2);
c = memoryCas(A, "locks/job", null, "agent-9", { actor: A, hasValue: true });
ok("cas contended acquire fails, returns holder", c.swapped === false && c.value === "agent-7");
c = memoryCas(A, "locks/job", "wrong-token", undefined, { actor: A, hasValue: false });
ok("cas release with wrong token fails", c.swapped === false);
c = memoryCas(A, "locks/job", "agent-7", undefined, { actor: A, hasValue: false });
ok("cas release with right token deletes", c.swapped === true && c.value === null);
throws("released lock key is gone", () => memoryGet(A, "locks/job", { actor: A }), 404);
memoryPut(A, "doc", { v: 1 }, { actor: A });
c = memoryCas(A, "doc", { v: 1 }, { v: 2 }, { actor: A, hasValue: true });
ok("cas optimistic update on match", c.swapped === true && JSON.stringify(memoryGet(A, "doc", { actor: A }).value) === JSON.stringify({ v: 2 }));
c = memoryCas(A, "doc", { v: 1 }, { v: 3 }, { actor: A, hasValue: true });
ok("cas update on stale expected fails", c.swapped === false && JSON.stringify(c.value) === JSON.stringify({ v: 2 }));
throws("B cas without grant blocked", () => memoryCas(A, "doc", { v: 2 }, { v: 9 }, { actor: B, hasValue: true }), 403);

// --- tamper-evident audit chain ---
const log = getLog(A, A, 1000);
ok("log has entries", log.entries.length > 0);
let okChain = true;
let prev = "";
for (const e of log.entries) {
  if (e.prevHash !== prev) okChain = false;
  const h = createHash("sha256")
    .update(`${e.prevHash}|${e.seq}|${e.ts}|${e.actor}|${e.action}|${e.key ?? ""}|${e.data === null ? "" : JSON.stringify(e.data)}`)
    .digest("hex");
  if (h !== e.hash) okChain = false;
  prev = e.hash;
}
ok("audit hash-chain verifies end-to-end", okChain);
ok("log records the grant action", log.entries.some((e) => e.action === "grant" && e.key === B.toLowerCase()));

// --- similarity recall ---
await remember(A, "The Railway deploy failed because the build ran out of memory.", { topic: "ops" }, { actor: A });
await remember(A, "Our favorite pizza topping is pineapple and jalapeno.", { topic: "food" }, { actor: A });
await remember(A, "Kubernetes pods were OOMKilled during the rollout.", { topic: "ops" }, { actor: A });
const r = await recall(A, "why did the deployment crash from low memory", 2, { actor: A });
ok("recall returns results", r.results.length > 0);
ok("recall ranks the ops docs above pizza", r.results[0].text.toLowerCase().includes("memory") || r.results[0].text.toLowerCase().includes("oomkilled"));
ok("recall not topped by unrelated food doc", !r.results[0].text.toLowerCase().includes("pizza"));
const firstId = r.results[0].id;
ok("forget deletes a doc", forget(A, firstId, { actor: A }).deleted === true);
ok("recall reports its embedder", typeof r.embedder === "string" && r.embedder.length > 0);

// --- recall weighting and relevance floor (local embedder) ---------------------
{
  // IDF: ten notes repeat a common word; the one note that names the rare word
  // is first. Plain cosine over the same vectors puts a common-word note first.
  const W = rnd();
  for (let i = 0; i < 10; i++) await remember(W, `project update weekly notes project status ${i}`, null, { actor: W });
  await remember(W, "falcon budget numbers", null, { actor: W });
  const r = await recall(W, "project falcon", 3, { actor: W });
  ok("recall IDF: the note naming the rare word ranks first", r.results[0]?.text === "falcon budget numbers");
  ok("recall IDF: answer shape unchanged (owner, query, embedder, results of id/score/text/meta/updated)", r.embedder === "local-v1" && r.results.every((x) => Object.keys(x).join() === "id,score,text,meta,updated" && typeof x.score === "number"));
  // The control: unweighted cosine over the same hashed bag puts a common-word note first.
  const embed = (t) => { const v = new Float64Array(256); const tk = t.toLowerCase().match(/[a-z0-9]+/g) || []; const g = [...tk]; for (let i = 0; i < tk.length - 1; i++) g.push(tk[i] + "_" + tk[i + 1]); for (const x of g) v[fnv1a(x) % 256] += fnv1a(x + "#") & 1 ? 1 : -1; const n = Math.hypot(...v) || 1; return [...v].map((x) => x / n); };
  const cos = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
  const q = embed("project falcon");
  ok("recall IDF control: plain cosine ranks a common-word note above the rare one", cos(q, embed("project update weekly notes project status 0")) > cos(q, embed("falcon budget numbers")));
  // Floor: a note that shares no word with the query is not a result, even
  // when a hashed bucket makes its plain score positive.
  const target = "zebra";
  const bucket = fnv1a(target) % 256, sign = fnv1a(target + "#") & 1;
  let twin = null;
  for (let i = 0; i < 200000 && !twin; i++) { const w = `qx${i.toString(36)}`; if (fnv1a(w) % 256 === bucket && (fnv1a(w + "#") & 1) === sign) twin = w; }
  const Z = rnd();
  await remember(Z, twin, null, { actor: Z });
  ok("recall floor control: the stored note's hashed vector scores positive against the query", cos(embed(target), embed(twin)) > 0);
  ok("recall floor: a note sharing no word with the query is not returned", (await recall(Z, target, 5, { actor: Z })).results.length === 0);
  await remember(Z, `${twin} and a zebra`, null, { actor: Z });
  const zr = await recall(Z, target, 5, { actor: Z });
  ok("recall floor: a note that shares the word is returned", zr.results.length === 1 && zr.results[0].text.includes("zebra"));
  const E = rnd();
  await remember(E, "The deploy failed because the Railway build ran out of memory.", { topic: "ops" }, { actor: E });
  ok("recall floor: the published example (deployment against deploy, one form of the word) still answers its note", (await recall(E, "why did the deployment break", 3, { actor: E })).results.length === 1);
  await remember(Z, "the one and the other of it", null, { actor: Z });
  const sw = await recall(Z, "the zebra", 5, { actor: Z });
  ok("recall floor: a note sharing only stopwords with the query is not returned", sw.results.length === 1 && sw.results[0].text.includes("zebra"));
}

// --- namespace byte budget (disk-fill guard) --------------------------------
// The key-count cap alone allows 10k × 64KB = 640MB per wallet on the shared
// /data volume. The byte budget bounds total stored value bytes; env-tunable
// (read at call time), so shrink it here to test without megabytes of writes.
{
  const C = rnd();
  process.env.MEMORY_MAX_NS_BYTES = "150000"; // 150KB budget for the test
  const big = "x".repeat(60_000);
  memoryPut(C, "b1", big);
  memoryPut(C, "b2", big);
  throws("third 60KB value busts the 150KB byte budget", () => memoryPut(C, "b3", big), 413);
  memoryPut(C, "b1", big); // same-size overwrite never counts as growth
  ok("same-size overwrite allowed at the budget line", true);
  memoryPut(C, "b1", "tiny"); // shrinking frees budget…
  memoryPut(C, "b3", big); // …so the third big value now fits
  ok("shrinking a value frees budget for new writes", true);
  throws("cas write path enforces the budget too", () => memoryCas(C, "b4", null, big, { hasValue: true }), 413);
  // Expired rows are reclaimed before rejecting.
  const D = rnd();
  memoryPut(D, "t1", big, { ttlSeconds: 1 });
  memoryPut(D, "t2", big);
  // Expiry is strict (exp < now) at whole-second resolution: a row written at
  // t.9 with ttl 1 stays valid through second t+1, so waiting just past 1s
  // races the boundary (flaked in CI). 2.2s clears it in every alignment.
  const t0 = Date.now();
  while (Date.now() - t0 < 2200) { /* let t1 expire (sync test file) */ }
  memoryPut(D, "t3", big); // t1 expired → reclaim makes room
  ok("expired rows are reclaimed before a budget rejection", true);
  delete process.env.MEMORY_MAX_NS_BYTES;
}

// --- D4 audit: payer attribution cannot be spoofed --------------------------
// payerFromRequest must read ONLY the signed payload.payload.authorization.from
// (the field the EIP-3009 signature covers) and be EVM-only — anything else
// would mint a signature-free memory namespace.
import { payerFromRequest, normalizePayerAddress } from "../src/payer.js";
const mkReq = (obj) => ({ header: (h) => h.toLowerCase() === "x-payment"
  ? Buffer.from(JSON.stringify(obj)).toString("base64") : undefined });
// top-level unsigned `from` must NOT be honored (only authorization.from)
if (payerFromRequest(mkReq({ from: "0x" + "a".repeat(40) })) !== null)
  { console.error("FAIL - honored unsigned top-level from"); process.exit(1); }
// a valid signed EVM from IS honored, lowercased
const evm = "0x" + "A".repeat(40);
if (payerFromRequest(mkReq({ payload: { authorization: { from: evm } } })) !== evm.toLowerCase())
  { console.error("FAIL - did not attribute signed EVM from"); process.exit(1); }
// non-EVM authorization.from → null (no signature-free namespace via this path)
if (payerFromRequest(mkReq({ payload: { authorization: { from: "GABC" + "A".repeat(52) } } })) !== null)
  { console.error("FAIL - minted a non-EVM namespace"); process.exit(1); }
// permit.owner is an UNSIGNED fallback field — must NOT be honored (only the
// EIP-3009-signed authorization.from can carry memory identity)
if (payerFromRequest(mkReq({ permit: { owner: evm } })) !== null)
  { console.error("FAIL - honored unsigned permit.owner"); process.exit(1); }
// Algorand/Stellar never lowercased by normalizePayerAddress
const algo = "A".repeat(58);
if (normalizePayerAddress(algo) !== algo) { console.error("FAIL - lowercased Algorand"); process.exit(1); }
console.log("ok - payer attribution cannot be spoofed");

// Adjacent attribution invariants, in the file's native check style.
ok("missing payment header -> null identity", payerFromRequest({ header: () => undefined }) === null);
ok("garbage (non-base64-JSON) header -> null", payerFromRequest({ header: () => "!!not-base64-json!!" }) === null);
const stellar = "G" + "B".repeat(55);
ok("Stellar address never lowercased", normalizePayerAddress(stellar) === stellar);
const sol = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
ok("Solana base58 case preserved", normalizePayerAddress(sol) === sol);
ok("EVM normalized to lowercase", normalizePayerAddress("0x" + "AB".repeat(20)) === "0x" + "ab".repeat(20));

// --- D4 audit: memory scoping via payer-derived namespaces ------------------
// Derive both identities exactly the way the server does (payerFromRequest on
// a signed x402 header) and prove reads/writes stay inside the payer namespace.
{
  const signed = (from) => mkReq({ payload: { authorization: { from } } });
  const payerA = payerFromRequest(signed("0x" + "1a".repeat(20)));
  const payerB = payerFromRequest(signed("0x" + "2b".repeat(20)));
  ok("payerFromRequest derives two distinct identities", !!payerA && !!payerB && payerA !== payerB);
  memoryPut(payerA, "secret", { pin: 1234 }, { actor: payerA });
  throws("payer B cannot read payer A's key", () => memoryGet(payerA, "secret", { actor: payerB }), 403);
  throws("payer B cannot list payer A's keys", () => memoryGet(payerA, undefined, { actor: payerB }), 403);
  throws("payer B cannot write into payer A's namespace", () => memoryPut(payerA, "planted", "x", { actor: payerB }), 403);
  throws("payer B cannot read payer A's audit log", () => getLog(payerA, payerB, 10), 403);
  let recallDenied = false;
  try { await recall(payerA, "secret", 5, { actor: payerB }); } catch (e) { recallDenied = e.statusCode === 403; }
  ok("payer B recall against A's namespace -> 403", recallDenied);
  // A checksummed casing of A's address is the SAME namespace, not a fresh one.
  const payerAChecksum = payerFromRequest(signed("0x" + "1A".repeat(20)));
  ok("checksum-cased EVM header maps to the same namespace", payerAChecksum === payerA);
  ok("owner still reads its own key", memoryGet(payerA, "secret", { actor: payerA }).value.pin === 1234);
  memoryDelete(payerA, "secret", { actor: payerA });
}

// --- D4 audit: both quotas answer 413 when the store is full ----------------
{
  const E = rnd();
  process.env.MEMORY_MAX_NS_BYTES = "1000";
  memoryPut(E, "q1", "y".repeat(900));
  throws("byte budget full -> 413", () => memoryPut(E, "q2", "y".repeat(200)), 413);
  delete process.env.MEMORY_MAX_NS_BYTES;
  const F = rnd();
  process.env.MEMORY_MAX_NS_KEYS = "3";
  memoryPut(F, "k1", 1);
  memoryPut(F, "k2", 1);
  memoryPut(F, "k3", 1);
  throws("key-count quota full -> 413", () => memoryPut(F, "k4", 1), 413);
  memoryPut(F, "k1", 2); // overwriting an existing key never counts against the cap
  ok("overwrite allowed at the key cap", true);
  throws("incr creating a key at the cap -> 413", () => memoryIncr(F, "k5", 1, F), 413);
  throws("cas creating a key at the cap -> 413", () => memoryCas(F, "k6", null, "v", { hasValue: true }), 413);
  delete process.env.MEMORY_MAX_NS_KEYS;
}

// --- text the state database would change is refused in both backends ---
// (U+0000 or an unpaired surrogate in the TEXT itself; a JSON escape of one
// is plain text the database keeps, so it round-trips here too.)
{
  const N = rnd();
  memoryPut(N, "nul", { keep: 1 });
  throws("string value holding U+0000 -> 400", () => memoryPut(N, "nul", "a\u0000b"), 400);
  throws("string value holding an unpaired surrogate -> 400", () => memoryPut(N, "nul", "a\udc00"), 400);
  throws("incr on a key holding U+0000 -> 400", () => memoryIncr(N, "n\u0000", 1, N), 400);
  ok("a refused write leaves the value as it was", JSON.stringify(memoryGet(N, "nul").value) === JSON.stringify({ keep: 1 }));
  for (const [label, v] of [["object holding U+0000", { note: "a\u0000b" }], ["object holding an unpaired surrogate", { s: "\udc00" }], ["escaped backslash before u0000", { t: "a\\u0000b" }]]) {
    memoryPut(N, "rt", v);
    ok(`${label} round-trips`, JSON.stringify(memoryGet(N, "rt").value) === JSON.stringify(v));
  }
}

// --- audit log retention (sweepMemoryAudit) ---
{
  const spin = (ms) => { const t = Date.now() + ms; while (Date.now() < t) { /* separate timestamps */ } };
  // Verifies a chain that may start mid-way (its first prevHash is the anchor)
  // and may hold redacted entries (their stored hash is the link).
  const verify = (entries) => {
    let prev = entries[0]?.prevHash ?? "";
    for (const e of entries) {
      if (e.prevHash !== prev) return false;
      if (!e.redacted) {
        const h = createHash("sha256").update(`${e.prevHash}|${e.seq}|${e.ts}|${e.actor}|${e.action}|${e.key ?? ""}|${e.data === null ? "" : JSON.stringify(e.data)}`).digest("hex");
        if (h !== e.hash) return false;
      }
      prev = e.hash;
    }
    return true;
  };
  const R = rnd().toLowerCase(), G = rnd().toLowerCase();
  memoryPut(R, "keep", { v: 1 });
  memoryIncr(R, "ctr", 2, R);
  grant(R, G, "readwrite");
  memoryPut(R, "gone", { secret: "name" }, { actor: G });
  memoryIncr(R, "gone-ctr", 7, R);
  memoryDelete(R, "gone");
  memoryCas(R, "gone-ctr", 7, undefined, { hasValue: false });
  memoryPut(R, "again", "first");
  memoryDelete(R, "again");
  memoryPut(R, "again", "second");
  memoryPut(R, "ttl", "x", { ttlSeconds: 1 });
  // A note's meta is capped, in bytes, before anything is stored; one kept
  // before the cap still comes back whole.
  {
    const M = rnd(), room = MAX_DOC_META_BYTES - JSON.stringify({ t: "" }).length;
    const refused = async (meta) => remember(M, "a capped note", meta, { actor: M }).then(() => null, (e) => e);
    const over = await refused({ t: "x".repeat(room + 1) }), wide = await refused({ t: "\u00e9".repeat(Math.ceil((room + 1) / 2)) });
    ok("a note whose meta is past the cap is refused with a 400 naming it", over?.statusCode === 400 && /"meta" must serialize to at most 8192 bytes/.test(over.message));
    ok("the cap counts bytes, not characters", wide?.statusCode === 400);
    const at = await remember(M, "a capped note", { t: "x".repeat(room) }, { actor: M });
    ok("control: meta exactly at the cap is stored, and nothing refused was", at.stored === true && (await recall(M, "capped note", 5, { actor: M })).results.length === 1);
    const { default: Database } = await import("better-sqlite3");
    const big = { t: "y".repeat(MAX_DOC_META_BYTES * 4) };
    const db = new Database(process.env.MEMORY_DB_FILE);
    db.prepare("UPDATE docs SET meta = ? WHERE ns = ? AND id = ?").run(JSON.stringify(big), M, at.id);
    db.close();
    ok("a note kept before the cap is read whole", (await recall(M, "capped note", 5, { actor: M })).results[0].meta.t === big.t);
  }
  const doc = await remember(R, "a note to forget", null);
  forget(R, doc.id);
  const before = getLog(R, R, 1000).entries;
  const r1 = sweepMemoryAudit(Date.now() + 5000); // the TTL key has expired by then
  const after = getLog(R, R, 1000).entries;
  const byKey = (k) => after.filter((e) => e.key === k);
  ok("retention: the sweep keeps every entry's place in the chain (none removed)", after.length === before.length && r1.redacted > 0);
  ok("retention: entries naming a deleted key are redacted (put, incr, delete, cas-del)", byKey("gone").length === 0 && byKey("gone-ctr").length === 0 && after.filter((e) => e.redacted).length >= 4);
  ok("retention: an expired key's entries are redacted", byKey("ttl").length === 0);
  ok("retention: a deleted document's entries are redacted", byKey(doc.id).length === 0);
  ok("retention: a key deleted and written again keeps only the entries after the delete", byKey("again").length === 1 && byKey("again")[0].action === "put" && after.filter((e) => e.redacted && e.action === "delete").length >= 2);
  ok("retention: live keys and grants keep their entries", byKey("keep").length === 1 && byKey("ctr").length === 1 && byKey(G).length === 1);
  const red = after.find((e) => e.redacted && e.actor === G);
  ok("retention: a redacted entry keeps its actor (attribution is never rewritten), key and data cleared", red && red.key === null && red.data === null && red.action === "put");
  ok("retention: the chain still verifies with redacted entries", verify(after));
  const lg = getLog(R, R, 1);
  ok(`retention: the log states its retention (${lg.retention?.days} days)`, lg.retention?.days === AUDIT_RETENTION_DEFAULT_DAYS && /redacted/.test(lg.retention.note));
  // Age: removal is a prefix; the rest verifies from its anchor.
  spin(5); memoryPut(R, "keep", { v: 2 }); spin(5); memoryPut(R, "keep", { v: 3 });
  const all = getLog(R, R, 1000).entries;
  const cut = all[all.length - 2];
  const r2 = sweepMemoryAudit(cut.ts + 1 + AUDIT_RETENTION_DEFAULT_DAYS * 86400000);
  const kept = getLog(R, R, 1000).entries;
  ok(`retention: entries older than ${AUDIT_RETENTION_DEFAULT_DAYS} days are removed as a prefix (${r2.aged} aged)`, kept.length === 1 && kept[0].seq === all[all.length - 1].seq && r2.aged >= all.length - 1);
  ok("retention: what is left verifies from its anchor", verify(kept) && kept[0].prevHash === cut.hash);
  memoryPut(R, "keep", { v: 4 });
  const cont = getLog(R, R, 1000).entries;
  ok("retention: the chain continues after an age prune", cont.length === 2 && cont[1].seq === cont[0].seq + 1 && verify(cont));
  // A namespace with nothing left loses its whole log; a new write starts a new chain.
  const E = rnd().toLowerCase();
  memoryPut(E, "only", 1); memoryDelete(E, "only");
  sweepMemoryAudit();
  ok("retention: an emptied namespace's log is removed", getLog(E, E, 100).entries.length === 0);
  memoryPut(E, "fresh", 1);
  const ne = getLog(E, E, 100).entries;
  ok("retention: a later write starts a new chain at seq 1", ne.length === 1 && ne[0].seq === 1 && ne[0].prevHash === "" && verify(ne));
  // A namespace that still holds a grant keeps its log.
  const Q = rnd().toLowerCase();
  grant(Q, G, "read"); memoryPut(Q, "k", 1); memoryDelete(Q, "k");
  sweepMemoryAudit();
  ok("retention: a namespace with a live grant keeps its (redacted) log", getLog(Q, Q, 100).entries.length === 3);
  ok("retention: identity checks are unchanged (a stranger still cannot read the log)", (() => { try { getLog(R, rnd().toLowerCase(), 10); return false; } catch (e) { return e.statusCode === 403; } })());
  ok("retention: MEMORY_AUDIT_RETENTION_DAYS sets the window; junk reads as the default", auditRetentionDays({ MEMORY_AUDIT_RETENTION_DAYS: "30" }) === 30 && auditRetentionDays({ MEMORY_AUDIT_RETENTION_DAYS: "0" }) === 90 && auditRetentionDays({ MEMORY_AUDIT_RETENTION_DAYS: "x" }) === 90 && auditRetentionDays({}) === 90);
}

// A recall's word matching costs the docs' text, never the query's size times it.
{
  const R = rnd();
  for (const t of ["the deployment finished on friday", "grapes and cheese", "she deploys nothing"]) await remember(R, t, undefined, { actor: R });
  const hits = (await recall(R, "deploy", 5, { actor: R })).results.map((r) => r.text);
  ok("a doc that shares no word with the query is not a result", hits.every((t) => !/grapes/.test(t)));
  ok("a doc's word that opens a query word matches", (await recall(R, "deployments finished", 5, { actor: R })).results.some((r) => /deployment/.test(r.text)));
  let e = null; try { await recall(R, "x".repeat(8193), 5, { actor: R }); } catch (x) { e = x; }
  ok("a query longer than a doc may be is refused", e?.statusCode === 400 && /"query" exceeds/.test(e.message));
  // A worst case end to end: docs of 64-letter words against a query whose
  // words have 61 lengths, sharing none. It was one slice and one hash per
  // query length for every doc word (1.1 s of the loop at 2,000 docs).
  const { baselineMs } = await import("./lib/ours-clock.js");
  const W = rnd();
  const docText = (i) => Array.from({ length: 125 }, (_, j) => `zq${(i * 125 + j).toString(36)}`.padEnd(64, "z")).join(" ");
  for (let i = 0; i < 600; i++) await remember(W, docText(i), undefined, { actor: W });
  const lengths = Array.from({ length: 61 }, (_, i) => "y".repeat(i + 4)).join(" ");
  const query = `${lengths} ${Array.from({ length: 60 }, (_, i) => `y${i.toString(36)}`.padEnd(60, "q")).join(" ")}`;
  await recall(W, query, 5, { actor: W });
  const c0 = process.cpuUsage();
  const none = (await recall(W, query, 5, { actor: W })).results.length;
  const c = process.cpuUsage(c0), spent = (c.user + c.system) / 1000, bound = Math.max(120, 7 * baselineMs());
  ok(`a recall over 600 full docs against query words of 61 lengths takes ${spent.toFixed(0)} ms of CPU, under ${bound.toFixed(0)} (${none} results)`, none === 0 && spent < bound);
  const src = (await import("node:fs")).readFileSync(new URL("../src/tools/memory.js", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("const STEM_MIN"), src.indexOf("/** The stored characters"));
  const wordMatcher = new Function(`${body}; return wordMatcher;`)();
  // The pairwise rule: equal, or the shorter (four letters or more) opens the longer.
  const pair = (w, words) => { for (const q of words) { if (q === w) return true; const [a, b] = q.length <= w.length ? [q, w] : [w, q]; if (a.length >= 4 && b.startsWith(a)) return true; } return false; };
  const word = () => { let s = ""; const n = 1 + Math.floor(Math.random() * 9); for (let i = 0; i < n; i++) s += "ab0"[Math.floor(Math.random() * 3)]; return s; };
  let differ = 0, shared = 0;
  for (let i = 0; i < 400; i++) {
    const q = new Set(Array.from({ length: 6 }, word)), f = wordMatcher(q);
    for (let j = 0; j < 40; j++) {
      const ws = Array.from({ length: 1 + (j % 4) }, word), want = ws.some((w) => pair(w, q));
      if (want) shared++;
      if (f(ws.join(j % 2 ? " " : ", ").toUpperCase()) !== want) differ++;
    }
  }
  ok(`the matcher answers as the pairwise rule does on 16,000 texts (${differ} differ, ${shared} share a word)`, differ === 0 && shared > 1000 && shared < 15000);
  const long = "a".repeat(70);
  ok("a word past 64 letters matches itself, its opening and its own longer form, and no other word", [long, long + "b", "a".repeat(64), "aaaa"].every(wordMatcher(new Set([long]))) && !wordMatcher(new Set([long]))("a".repeat(63) + "b"));
}

const failed = checks.filter(([, c]) => !c);
console.log(`\n${pass}/${checks.length} checks passed`);
if (failed.length) {
  console.error("FAILED:", failed.map(([n]) => n).join("; "));
  process.exit(1);
}
console.log("Memory v2 unit tests: ALL PASSED");
