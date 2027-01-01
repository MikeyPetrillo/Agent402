// The receipt log, offline (src/receipt-log*.js, receipt-verify/, client/receipt.js):
//   - the tree: known roots from an independent implementation
//     (scripts/receipt-log-vectors.json) on all three implementations, the
//     odd-node rule against the recursive definition, and every way a proof
//     can be wrong (another day, another count or place, a changed, missing
//     or extra sibling, a node passed off as a leaf);
//   - the day: built only once it is over, one root however often and by
//     however many builders, a sealed day never gains a leaf (a late receipt
//     goes to the next open day), a build stopped part way resumes, a store
//     that does not answer seals nothing, an empty day is sealed too;
//   - what is public: the day, the count, the root and where it was
//     published, and a proof only for the receipt presented;
//   - the on-chain publisher on a stub chain (no transaction is ever sent):
//     one send a day across restarts and replicas, the saved bytes sent
//     again and never signed again, the caps, the halt, a refused or failed
//     publish retried later with the same root;
//   - the offline tool: the CLI and both package functions with no request
//     to the server, the root read from a stub chain node, key rotation.
//
//   node scripts/test-receipt-log.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "a402-receipt-log-"));
process.env.RECEIPT_LOG_DB = join(dir, "log.db");
process.env.RECEIPT_LOG = "on";
delete process.env.RECEIPT_LOG_ONCHAIN;
delete process.env.SIGNING_HALTED;

const T = await import("../src/receipt-log-tree.js");
const sw = await import("../src/receipt-log-switch.js");
const store = await import("../src/receipt-log-store.js");
const log = await import("../src/receipt-log.js");
const pub = await import("../src/receipt-log-publish.js");
const chainMod = await import("../src/receipt-log-chain.js");
const signing = await import("../src/receipt-signing.js");
const pkg = await import("../receipt-verify/index.js");
const client = await import("../client/receipt.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const throws = async (fn) => { try { await fn(); return false; } catch { return true; } };
const sha = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const DAY_MS = 86_400_000;

// The tree itself (known roots, proofs, every wrong proof) is in scripts/test-receipt-log-hardening.js.
const TK = sha("a test day key");
const solo = (day, jws) => { const t = T.buildTree(day, TK, [T.receiptHash(jws)]); return { proof: T.proofAt(t, TK, t.slotOf(T.receiptHash(jws))), root: t.root.toString("hex") }; };

// ---------------------------------------------------------------- receipts
const pemB64 = (k) => Buffer.from(k.export({ format: "pem", type: "pkcs8" })).toString("base64");
const xOf = (k) => k.publicKey.export({ format: "jwk" }).x;
const OLD = generateKeyPairSync("ed25519"), CUR = generateKeyPairSync("ed25519"), ROGUE = generateKeyPairSync("ed25519");
const ROTATED_AT = "2026-03-10T00:00:00.000Z";
const keyEnv = { RECEIPT_SIGNING_KEY: pemB64(CUR.privateKey), RECEIPT_SIGNING_KEY_ID: "cur", RECEIPT_SIGNING_KEY_VALID_FROM: ROTATED_AT, RECEIPT_RETIRED_KEYS: JSON.stringify([{ kid: "old", x: xOf(OLD), validFrom: null, validUntil: ROTATED_AT }]) };
const { signer, keys } = signing.resetReceiptKeys(keyEnv);
const oldSigner = signing.loadReceiptKeys({ RECEIPT_SIGNING_KEY: pemB64(OLD.privateKey), RECEIPT_SIGNING_KEY_ID: "old" }).signer;
const rogueSigner = signing.loadReceiptKeys({ RECEIPT_SIGNING_KEY: pemB64(ROGUE.privateKey), RECEIPT_SIGNING_KEY_ID: "cur" }).signer;
ok(!!signer && keys.length === 2, "the test keys load: one current, one retired");
const PAYER_A = "0xaaaa00000000000000000000000000000000000a", PAYER_B = "0xbbbb00000000000000000000000000000000000b";
let seq = 0;
const rec = (now, payer = PAYER_A) => signing.buildReceiptRecord({ iss: "https://seller.example", method: "POST", path: "/api/hash", slug: "hash", requestSha256: "a".repeat(64), responseSha256: sha(`answer-${seq}`).toString("hex"), priceUsd: 0.001, rail: "x402", network: "eip155:8453", payer, settlement: `0xsettle${seq++}`, now });
const at = (day, hms = "12:00:00") => Date.parse(`${day}T${hms}.000Z`);

// The listener: every signed receipt is told once, and a listener that throws breaks nothing.
{
  const seen = [];
  signing.setReceiptSignedListener((jws, record) => { seen.push([jws, record.id]); throw new Error("listener down"); });
  const r = rec(at("2026-04-01"));
  const jws = signing.signReceipt(r, signer);
  signing.setReceiptSignedListener(null);
  const quiet = signing.signReceipt(rec(at("2026-04-01")), signer);
  ok(seen.length === 1 && seen[0][0] === jws && seen[0][1] === r.id && signing.verifyReceipt(jws, { keys }).valid && signing.verifyReceipt(quiet, { keys }).valid, "signReceipt tells its listener of each receipt, a listener that throws does not break the receipt, and with none set nothing is told");
}
signing.setReceiptSignedListener((jws, record) => log.noteReceiptSigned(jws, record));

// ---------------------------------------------------------------- a day
const D1 = "2026-04-02", D2 = "2026-04-03", D3 = "2026-04-04";
// When this suite reads a proof: a few days after its days, by its own clock. (The real clock would one day be past the
// 400 days a day's hashes are kept, and every proof here would read as expired.)
const READ_AT = { now: Date.parse("2026-04-20T12:00:00.000Z") };
const d1 = [];
for (let i = 0; i < 5; i++) d1.push(signing.signReceipt(rec(at(D1, `0${i}:10:00`), i % 2 ? PAYER_A : PAYER_B), signer));
ok(log.receiptLogCounts().noted === 5 && (await log.flushReceiptLog(at(D1, "23:00:00"))) === true && (await store.leavesOf(D1)).length === 5, "five receipts signed on a day are noted and written as five leaves of that day");
{
  const cols = (await import("better-sqlite3")).default;
  const db = new cols(process.env.RECEIPT_LOG_DB, { readonly: true });
  const leafCols = db.prepare("SELECT name FROM pragma_table_info('receipt_log_leaves')").all().map((r) => r.name).sort().join(",");
  const rows = db.prepare("SELECT * FROM receipt_log_leaves").all();
  db.close();
  ok(leafCols === "day,h" && rows.every((r) => /^[0-9a-f]{64}$/.test(r.h)) && !JSON.stringify(rows).includes(PAYER_A.slice(2)), "a leaf row holds a hash and a day and nothing else: no payer, route, price or time");
}
ok(!log.dayIsDue(D1, at(D1, "23:59:59")) && !log.dayIsDue(D1, at(D2, "00:14:59")) && log.dayIsDue(D1, at(D2, "00:15:00")) && (await throws(() => log.buildDay(D1, { now: at(D2, "00:14:59") }))) && (await store.getDay(D1)).status === "open", "a day is built only once it is over and the grace has passed: one second early builds nothing and leaves it open");
const builtAt = at(D2, "00:15:00");
const [s1, s2] = await Promise.all([log.buildDay(D1, { now: builtAt }), log.buildDay(D1, { now: builtAt })]);
const expect1 = T.buildTree(D1, await store.dayKey(D1), d1.map((j) => T.receiptHash(j)));
ok(s1.status === "sealed" && s1.count === 5 && s1.root === expect1.root.toString("hex") && s2.root === s1.root && s2.count === 5, "two builds of one day at once seal one count and one root, the tree's own");
const again = await log.buildDay(D1, { now: at(D3) });
ok(again.root === s1.root && again.sealedAt === s1.sealedAt, "building a sealed day again changes nothing");
{
  // We cannot rewrite or add to a sealed day.
  const forged = sha("a receipt made up later").toString("hex");
  const a = await store.appendLeaves(D1, [forged]);
  const resealed = await store.sealDay(D1, { count: 6, root: "f".repeat(64), sealedAt: at(D3) });
  await store.closeDay(D1);
  const row = await store.getDay(D1);
  ok(a.closed === true && (await store.leavesOf(D1)).length === 5 && (await store.dayOfLeaf(forged)) === null && resealed.root === s1.root && resealed.count === 5 && row.status === "sealed" && row.root === s1.root, "a sealed day takes no new leaf, and a second seal or close leaves its count and root as they were");
}
// A late receipt: issued on D1, reaching the store after D1 was sealed.
const late = signing.signReceipt(rec(at(D1, "23:59:59")), signer);
await log.flushReceiptLog(at(D2, "00:20:00"));
ok((await store.dayOfLeaf(T.receiptHash(late).toString("hex")))?.day === D2 && (await store.leavesOf(D1)).length === 5 && log.receiptLogCounts().carried === 1, "a receipt that reaches the log after its day was sealed goes to the next open day, and the sealed day is untouched");
{
  const p = await log.inclusionProof(late, READ_AT);
  ok(p.status === "pending" && p.day === D2 && p.sealsAfter === new Date(at(D3, "00:15:00")).toISOString() && !("proof" in p), "its proof is pending, with the time it will be ready, until that day is sealed");
}
// Receipts of D2, and a build that stops part way.
const d2 = [late];
for (let i = 0; i < 3; i++) d2.push(signing.signReceipt(rec(at(D2, `1${i}:00:00`)), signer));
await log.flushReceiptLog(at(D2, "20:00:00"));
await store.closeDay(D2); // the build got this far, then the process stopped
const afterClose = signing.signReceipt(rec(at(D2, "23:50:00")), signer);
await log.flushReceiptLog(at(D3, "00:16:00"));
ok((await store.getDay(D2)).status === "closing" && (await store.getDay(D2)).root === null && (await store.dayOfLeaf(T.receiptHash(afterClose).toString("hex")))?.day === D3, "a day closed and not yet sealed has no root, and a receipt arriving meanwhile goes to the next day");
// The store stops answering during the build: nothing is sealed.
{
  const down = { ...store, leavesPage: async () => { throw new Error("store down"); } };
  log.__setReceiptLogStoreForTest(down);
  const failed = await throws(() => log.buildDay(D2, { now: at(D3, "00:16:00") }));
  const tick = await log.receiptLogTick({ now: at(D3, "00:16:00") });
  log.__setReceiptLogStoreForTest(null);
  const row = await store.getDay(D2);
  ok(failed && row.status === "closing" && row.root === null && row.count === null && typeof tick.error === "string" && tick.sealed.length === 0, "with the store down a build seals nothing and writes no partial root");
}
const s2a = await log.buildDay(D2, { now: at(D3, "00:16:00") });
const expect2 = T.buildTree(D2, await store.dayKey(D2), d2.map((j) => T.receiptHash(j)));
ok(s2a.status === "sealed" && s2a.count === 4 && s2a.root === expect2.root.toString("hex"), "the stopped build resumes later and seals the root of exactly the leaves the day held when it closed");

// A tick: gap days get a row, every due day is sealed, an empty day too.
const D7 = "2026-04-08";
{
  const tick = await log.receiptLogTick({ now: at(D7, "06:00:00") });
  const d3 = await store.getDay(D3), d5 = await store.getDay("2026-04-06"), today = await store.getDay(D7);
  ok(tick.sealed.join(",") === "2026-04-04,2026-04-05,2026-04-06,2026-04-07" && d3.count === 1 && d5.count === 0 && d5.root === T.buildTree("2026-04-06", await store.dayKey("2026-04-06"), []).root.toString("hex") && today.status === "open", "a tick seals every finished day, oldest first, a day with no receipt included (count 0), and leaves today open");
  const twice = await log.receiptLogTick({ now: at(D7, "06:05:00") });
  ok(twice.sealed.length === 0 && !twice.error, "a second tick finds nothing to seal");
}

// ---------------------------------------------------------------- proofs and what is public
const pin = pkg.pinKeys(signing.receiptKeyDocument("https://seller.example"), { source: "test" });
{
  let okAll = 0;
  for (const [day, list, root] of [[D1, d1, s1.root], [D2, d2, s2a.root]]) {
    for (const jws of list) {
      const p = await log.inclusionProof(jws, READ_AT);
      const a = pkg.verifyInclusion(jws, { keys: pin, proof: p.proof, root });
      const b = await client.verifyReceiptInclusion(jws, { keys: pin.keys, proof: p.proof, root });
      if (p.status === "included" && p.day === day && p.root === root && a.valid && b.valid && a.day === day && T.rootFromProof(T.receiptHash(jws), p.proof).toString("hex") === root) okAll++;
    }
  }
  ok(okAll === 9, `every logged receipt gets a proof that the server's code, the verifier package and the client package all read to the day's root (${okAll} of 9)`);
  const lateV = pkg.verifyInclusion(late, { keys: pin, proof: (await log.inclusionProof(late, READ_AT)).proof, root: s2a.root });
  ok(lateV.valid && lateV.day === D2 && lateV.carriedDays === 1, "the late receipt proves in the day it was placed in, and the verdict says it was carried one day");
  const never = signing.signReceipt(rec(at(D1)), signer);
  log.__resetReceiptLogForTest();
  ok((await log.inclusionProof(never, READ_AT)).status === "not_logged" && (await log.inclusionProof("not.a.receipt!", READ_AT)).status === "not_logged", "a receipt the log never held, and a value that is no receipt, have no proof");
}
{
  const p = await log.inclusionProof(d1[0], READ_AT);
  const days = await log.publicDays({ limit: 90 });
  const one = await log.publicDayOf(D1);
  const text = JSON.stringify([p, days, one]);
  const otherIds = d1.slice(1).map((j) => JSON.parse(Buffer.from(j.split(".")[1], "base64url")).id);
  const leaksOther = d1.slice(1).some((j) => text.includes(j) || text.includes(j.split(".")[2]) || text.includes(T.receiptHash(j).toString("hex")));
  ok(Object.keys(days[0]).sort().join(",") === "commitment,day,published,root" && Object.keys(p.proof).sort().join(",") === "day,index,siblings,v", "a listed day holds its day, root, commitment and where it is published, and a proof its day, place and siblings: no other field");
  ok(!leaksOther && !text.toLowerCase().includes(PAYER_A.slice(2)) && !text.toLowerCase().includes(PAYER_B.slice(2)) && !otherIds.some((id) => text.includes(id)) && !/payer|slug|priceUsd|settlement/.test(text), "nothing public names a payer, another receipt, its id, its hash, a route or a price");
  ok(days.every((d) => d.published.length === 1 && d.published[0].kind === "repository" && d.published[0].path === `receipt-log/${d.day.slice(0, 4)}/${d.day}.json`) && one.entry === pub.repositoryEntry({ day: D1, root: s1.root }).text && JSON.parse(one.entry).commitment === T.commitmentText(D1, s1.root) && (await log.publicDayOf(D7)) === null, "with the on-chain switch off each day is published as its repository entry, the same bytes every time, and an unsealed day is not shown");
}
{
  // The per-process bound on one day's leaves.
  process.env.RECEIPT_LOG_MAX_LEAVES_PER_DAY = "3";
  log.__resetReceiptLogForTest();
  const took = [0, 1, 2, 3, 4].map(() => log.noteReceiptSigned(signing.signReceipt.call(null, rec(at("2026-05-01")), oldSigner), { iat: "2026-05-01T00:00:00.000Z" }));
  delete process.env.RECEIPT_LOG_MAX_LEAVES_PER_DAY;
  // Each signReceipt above also told the listener, so the day's bound was met by the notes together.
  ok(took.filter(Boolean).length < 5 && log.receiptLogCounts().overCap >= 2 && log.receiptLogCounts().noted === 3, "one process adds at most the set number of receipts to a day; the rest are counted, not queued");
  log.__resetReceiptLogForTest();
}

// ---------------------------------------------------------------- switches
ok(sw.receiptLogEnabled({}) === false && sw.receiptLogEnabled({ RECEIPT_LOG: " ON " }) === true && sw.receiptLogEnabled({ RECEIPT_LOG: "true" }) === false, "RECEIPT_LOG is on only when set to on");
ok(sw.closeGraceMs({}) === 15 * 60_000 && sw.closeGraceMs({ RECEIPT_LOG_CLOSE_GRACE_MINUTES: "0" }) === 60_000 && sw.maxLeavesPerDay({ RECEIPT_LOG_MAX_LEAVES_PER_DAY: "99999999" }) * 4 <= T.TREE_MAX_LEAVES, "the grace has a floor, and four processes at the highest setting still fit a day's tree");
{
  const { readdirSync } = await import("node:fs");
  const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(srcDir).filter((f) => /^receipt-log.*\.js$/.test(f));
  const text = files.map((f) => readFileSync(join(srcDir, f), "utf8")).join("\n");
  ok(files.length >= 7 && !/X402_UPSTREAM_BUYER_KEY|BURNER_KEY|privateKeyToAccount|signTransaction|sendRawTransaction|from "viem|import\("viem/.test(text) && !("receiptLogOnchain" in sw) && !("onchainPublisher" in pub), "the server's receipt log code holds no key, loads no chain client and has nothing that signs or sends a transaction");
}

// ---------------------------------------------------------------- the offline tool
{
  const jws = d1[1];
  const p = await log.inclusionProof(jws, READ_AT);
  const base = { keys: pin, proof: p.proof };
  const good = pkg.verifyInclusion(jws, { ...base, root: s1.root });
  const viaText = pkg.verifyInclusion(jws, { ...base, commitment: T.commitmentText(D1, s1.root) });
  const reasons = {
    otherRoot: pkg.verifyInclusion(jws, { ...base, root: s2a.root }).reason,
    noRoot: pkg.verifyInclusion(jws, base).reason,
    badRoot: pkg.verifyInclusion(jws, { ...base, root: "xyz" }).reason,
    otherDayText: pkg.verifyInclusion(jws, { ...base, commitment: T.commitmentText(D2, s1.root) }).reason,
    otherDayProof: pkg.verifyInclusion(jws, { keys: pin, proof: { ...p.proof, day: D2 }, root: s1.root }).reason,
    forgedProof: pkg.verifyInclusion(jws, { keys: pin, proof: { ...p.proof, siblings: p.proof.siblings.map(() => "ab".repeat(32)) }, root: s1.root }).reason,
    otherReceipt: pkg.verifyInclusion(d1[2], { ...base, root: s1.root }).reason,
    noProof: pkg.verifyInclusion(jws, { keys: pin, root: s1.root }).reason,
    newerVersion: pkg.verifyInclusion(jws, { keys: pin, proof: { ...p.proof, v: 2 }, root: s1.root }).reason,
  };
  ok(good.valid && good.reason === null && good.day === D1 && !("count" in good) && good.carriedDays === 0 && viaText.valid, "the package verifies a receipt and its proof against the root, given as hex or as the published commitment text");
  ok(JSON.stringify(reasons) === JSON.stringify({ otherRoot: "root_mismatch", noRoot: "root_missing", badRoot: "root_unreadable", otherDayText: "commitment_mismatch", otherDayProof: "root_mismatch", forgedProof: "root_mismatch", otherReceipt: "root_mismatch", noProof: "proof_unreadable", newerVersion: "proof_version" }) && Object.values(reasons).every((r) => typeof pkg.INCLUSION_REASONS[r] === "string"),
    `another day's root, a commitment for another day, a proof moved to another day, a forged proof and another receipt's proof are each refused with a named reason (${Object.values(reasons).join(", ")})`);
  // A day before the receipt's own: a tree of an earlier day that somehow held it must not be accepted.
  const early = solo("2026-04-01", jws);
  ok(pkg.verifyInclusion(jws, { keys: pin, proof: early.proof, root: early.root }).reason === "day_before_issue" && (await client.verifyReceiptInclusion(jws, { keys: pin.keys, proof: early.proof, root: early.root })).reason === "day_before_issue", "a proof for a day before the receipt was issued is refused by both packages");
  // Signature first: a forged receipt never reaches the proof.
  const forged = signing.signReceipt(rec(at(D1)), rogueSigner);
  const tampered = `${jws.split(".")[0]}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(jws.split(".")[1], "base64url")), priceUsd: "0" })).toString("base64url")}.${jws.split(".")[2]}`;
  ok(pkg.verifyInclusion(forged, { ...base, root: s1.root }).reason === "bad_signature" && pkg.verifyInclusion(tampered, { ...base, root: s1.root }).reason === "bad_signature" && (await client.verifyReceiptInclusion(tampered, { keys: pin.keys, proof: p.proof, root: s1.root })).reason === "bad_signature", "a receipt signed by another key, or changed after signing, fails on its signature before the proof is read");
  // The client function never fetches.
  let fetched = 0;
  const noKeys = await client.verifyReceiptInclusion(jws, { proof: p.proof, root: s1.root, fetchImpl: () => { fetched++; throw new Error("no network"); } });
  const clientBad = await client.verifyReceiptInclusion(jws, { keys: pin.keys, proof: p.proof, root: s2a.root });
  ok(noKeys.valid === false && noKeys.reason === "keys_required" && fetched === 0 && clientBad.reason === "root_mismatch", "the client package's check needs the saved keys and makes no request; a wrong root is refused there too");
  {
    // First-use findings: the pin file itself works as `keys`, and null in place of a value is an answer, never a thrown TypeError.
    const withPin = await client.verifyReceiptInclusion(jws, { keys: pin, proof: p.proof, root: s1.root });
    const withDoc = await client.verifyReceiptInclusion(jws, { keys: { keys: pin.keys }, proof: p.proof, root: s1.root });
    ok(withPin.valid === true && withPin.day === p.proof.day && withDoc.valid === true && (await client.verifyReceipt(jws, { keys: pin })).valid === true, "the client package reads the whole pin file, or the key document, given as keys");
    let asked = 0;
    const offline = { fetchImpl: () => { asked++; throw new Error("no network"); } };
    const answers = [await client.verifyReceiptInclusion(jws, null), await client.verifyReceiptInclusion(null, null), await client.verifyReceiptInclusion(jws, { keys: {} }), await client.verifyReceiptInclusion(jws, { keys: { keys: [] } }), await client.verifyReceiptInclusion(jws, { keys: "x" })];
    ok(answers.every((a) => a.valid === false && a.reason === "keys_required"), "null options, or keys in a shape that holds none, answer keys_required");
    ok(answers.every((a) => a.detail === "No usable keys were given. Pass the keys you saved from /.well-known/agent402-receipt-key.json; this check never fetches them.") && withPin.detail === null
      && clientBad.detail === pkg.INCLUSION_REASONS.root_mismatch && (await client.verifyReceiptInclusion(jws, { keys: [{ kid: "other", x: "AA" }], proof: p.proof, root: s1.root })).detail === "The receipt names a key id the keys given do not hold."
      && (await client.verifyReceiptInclusion(jws, { keys: pin, proof: null, root: s1.root })).detail === pkg.INCLUSION_REASONS.proof_unreadable, "the client package's check says each reason in a sentence (detail), null when valid");
    const nulls = [await client.verifyReceiptInclusion(null, { keys: pin }), await client.verifyReceiptInclusion(jws, { keys: pin, proof: null, root: null }), await client.verifyReceipt(null, null), await client.verifyReceipt(jws, { keys: {}, ...offline }), await client.verifyReceipt(jws, { keys: 7, ...offline }), await client.verifyOffer(null, null), await client.verifyStreamedReceipt(null, null)];
    ok(nulls.map((a) => a.reason).join() === "not_a_receipt,proof_unreadable,not_a_receipt,unknown_kid,unknown_kid,not_an_offer,no_stream_receipt" && asked === 0, `null arguments and unreadable keys get a reason and no request (${nulls.map((a) => a.reason).join()})`);
  }
}
{
  // Key rotation. A receipt signed under the retired key inside its window keeps verifying;
  // one that claims a time after the key was retired does not, even when a tree holds it.
  const before = signing.signReceipt(rec(at("2026-03-05")), oldSigner);
  const after = signing.signReceipt(rec(at("2026-03-12")), oldSigner);
  const dayA = solo("2026-03-05", before), dayB = solo("2026-03-12", after);
  const a = pkg.verifyInclusion(before, { keys: pin, proof: dayA.proof, root: dayA.root });
  const b = pkg.verifyInclusion(after, { keys: pin, proof: dayB.proof, root: dayB.root });
  const onlyCurrent = pkg.pinKeys({ keys: [signing.receiptKeyDocument("").keys.find((k) => k.kid === "cur")] });
  const c = pkg.verifyInclusion(before, { keys: onlyCurrent, proof: dayA.proof, root: dayA.root });
  ok(a.valid && a.receipt.kid === "old" && b.valid === false && b.reason === "key_not_valid_at_issue" && c.reason === "unknown_kid", "a receipt under a key since retired verifies against the keys saved with it, a receipt dated after that key was retired does not, and keys saved without the old key refuse it");
}
{
  // The CLI, with files and no network.
  const jws = d1[3];
  const answer = { included: true, ...(await log.inclusionProof(jws, READ_AT)) };
  const pinFile = join(dir, "pin.json"), proofFile = join(dir, "proof.json"), entryFile = join(dir, "entry.json");
  pkg.savePin(pinFile, pin);
  writeFileSync(proofFile, JSON.stringify(answer));
  writeFileSync(entryFile, pub.repositoryEntry({ day: D1, root: s1.root }).text);
  const run = async (argv) => { let out = "", err = ""; const code = await pkg.cli(argv, { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } }, fetchImpl: () => { throw new Error("the CLI made a request"); } }); return { code, out, err }; };
  const good = await run(["check-inclusion", jws, "--proof", proofFile, "--root", s1.root, "--keys", pinFile]);
  const byEntry = await run(["check-inclusion", jws, "--proof", proofFile, "--entry", entryFile, "--keys", pinFile]);
  const wrong = await run(["check-inclusion", jws, "--proof", proofFile, "--root", s2a.root, "--keys", pinFile]);
  const usage = await run(["check-inclusion", jws, "--keys", pinFile]);
  const g = JSON.parse(good.out), w = JSON.parse(wrong.out);
  ok(good.code === 0 && g.valid === true && g.day === D1 && !("count" in g) && g.root === s1.root && g.kid === "cur" && byEntry.code === 0 && JSON.parse(byEntry.out).valid === true, "the CLI checks a receipt, its saved proof and the root (given as hex or as the repository entry file) offline: exit 0");
  ok(wrong.code === 1 && w.valid === false && w.reason === "root_mismatch" && typeof w.detail === "string" && usage.code === 2 && usage.err.includes("check-inclusion"), "the CLI exits 1 with the reason on a wrong root and 2 with the usage when the proof is missing");
}
{
  // Reading the root from a chain node (a stub that answers JSON-RPC; no network).
  const FROM = "0x1111111111111111111111111111111111111111", TX = `0x${"ab".repeat(32)}`;
  const text = T.commitmentText(D1, s1.root);
  const node = (over = {}) => {
    const calls = [];
    const state = { tx: { from: FROM, to: FROM, input: chainMod.commitmentData(text) }, rc: { status: "0x1", blockNumber: "0x10" }, ...over };
    const fetchImpl = async (url, init) => {
      const { method } = JSON.parse(init.body);
      calls.push([url, method]);
      const result = method === "eth_getTransactionByHash" ? state.tx : method === "eth_getTransactionReceipt" ? state.rc : method === "eth_chainId" ? "0x2105" : null;
      return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
    };
    return { fetchImpl, calls };
  };
  const n = node();
  const read = await pkg.readRootFromChain({ rpcUrl: "https://node.example/rpc", tx: TX, from: FROM.toUpperCase().replace("0X", "0x"), fetchImpl: n.fetchImpl });
  ok(read.day === D1 && !("count" in read) && read.root === s1.root && read.block === 16 && read.chainId === 8453 && n.calls.every(([u]) => u === "https://node.example/rpc") && n.calls.map((c) => c[1]).join(",") === "eth_getTransactionByHash,eth_getTransactionReceipt,eth_chainId", "the root is read from a node the user chooses with three standard calls, and only that node is asked");
  const refusals = await Promise.all([
    throws(() => pkg.readRootFromChain({ rpcUrl: "https://node.example/rpc", tx: TX, from: "0x2222222222222222222222222222222222222222", fetchImpl: node().fetchImpl })),
    throws(() => pkg.readRootFromChain({ rpcUrl: "https://node.example/rpc", tx: TX, from: FROM, fetchImpl: node({ tx: { from: FROM, to: "0x3333333333333333333333333333333333333333", input: chainMod.commitmentData(text) } }).fetchImpl })),
    throws(() => pkg.readRootFromChain({ rpcUrl: "https://node.example/rpc", tx: TX, from: FROM, fetchImpl: node({ tx: { from: FROM, to: FROM, input: "0xdeadbeef" } }).fetchImpl })),
    throws(() => pkg.readRootFromChain({ rpcUrl: "https://node.example/rpc", tx: TX, from: FROM, fetchImpl: node({ rc: { status: "0x0", blockNumber: "0x10" } }).fetchImpl })),
    throws(() => pkg.readRootFromChain({ rpcUrl: "https://node.example/rpc", tx: TX, from: FROM, fetchImpl: node({ rc: null }).fetchImpl })),
    throws(() => pkg.readRootFromChain({ rpcUrl: "https://node.example/rpc", tx: TX, from: FROM, fetchImpl: node({ tx: null }).fetchImpl })),
    throws(() => pkg.readRootFromChain({ rpcUrl: "node.example", tx: TX, from: FROM, fetchImpl: node().fetchImpl })),
  ]);
  ok(refusals.every(Boolean), "a transaction from another sender, to another address, with other data, failed, not yet in a block or unknown is not read as a root");
  const jws = d1[4];
  const v = pkg.verifyInclusion(jws, { keys: pin, proof: (await log.inclusionProof(jws, READ_AT)).proof, commitment: read.commitment });
  ok(v.valid && v.root === s1.root, "end to end with no request to the server: saved keys, a saved proof and the root read from the chain node verify a receipt");
}

// ---------------------------------------------------------------- the routes
{
  const express = (await import("express")).default;
  const page = await import("../src/receipt-log-page.js");
  const app = express();
  let limitNext = false;
  const limiter = () => ({ check: () => ({ limited: limitNext }) });
  page.registerReceiptLogRoutes(app, { baseUrl: "https://seller.example", limiter, clientIp: () => "203.0.113.9", publisherAddress: () => null });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body) => { const r = await fetch(`${base}/api/receipt-log/proof`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json(), cache: r.headers.get("cache-control") }; };
  // The routes read the clock themselves, so while they are asked the clock stands at this suite's reading time and runs on from there.
  const realNow = Date.now, ahead = READ_AT.now - realNow();
  Date.now = () => realNow() + ahead;
  try {
    const list = await (await fetch(`${base}/api/receipt-log`)).json();
    const html = await (await fetch(`${base}/receipt-log`)).text();
    const one = await fetch(`${base}/api/receipt-log/${D1}`);
    const oneBody = await one.json();
    ok(list.document === "agent402-receipt-log" && list.version === 1 && list.onchain.chain === "Base" && list.days.some((d) => d.day === D1 && !("count" in d) && d.root === s1.root) && list.hashing.node === "SHA-256(0x01 || left || right)" && Array.isArray(list.howToCheck) && list.howToCheck.length >= 5 && oneBody.root === s1.root && typeof oneBody.entry === "string", "the list answers each sealed day with its count and root, the hashing rules and the steps to check; one day answers its repository entry too");
    ok(html.includes(s1.root) && html.includes(`>${page.RECEIPT_LOG_COPY.h1}</h1>`) && !html.toLowerCase().includes(PAYER_A.slice(2)) && !d1.some((j) => html.includes(j.split(".")[2])), "the page shows the roots and the steps, and no payer or receipt");
    const good = await post({ receipt: d1[0] });
    const v = pkg.verifyInclusion(d1[0], { keys: pin, proof: good.body.proof, root: list.days.find((d) => d.day === D1).root });
    ok(good.status === 200 && good.cache === "no-store" && good.body.included === true && good.body.day === D1 && v.valid, "the holder of a receipt gets its proof by presenting it, and the proof verifies against the listed root");
    const forged = signing.signReceipt(rec(at(D1)), rogueSigner);
    const unlogged = signing.signReceipt.call(null, rec(at(D1)), signer);
    log.__resetReceiptLogForTest();
    const answers = { none: await post({}), junk: await post({ receipt: "abc" }), forged: await post({ receipt: forged }), unlogged: await post({ receipt: unlogged }), badDay: (await fetch(`${base}/api/receipt-log/2026-13-01`)).status, noDay: (await fetch(`${base}/api/receipt-log/2031-01-01`)).status, badBefore: (await fetch(`${base}/api/receipt-log?before=yesterday`)).status };
    ok(answers.none.status === 400 && answers.junk.status === 400 && answers.forged.status === 400 && answers.forged.body.reason === "bad_signature" && answers.unlogged.status === 404 && answers.unlogged.body.included === false && answers.badDay === 400 && answers.noDay === 404 && answers.badBefore === 400, "no receipt, a value that is none, a receipt we did not sign and one the log never held are each refused with their own answer; so is a day that is none");
    ok(!JSON.stringify([answers.forged.body, answers.unlogged.body]).includes(s1.root) && !("proof" in answers.unlogged.body), "a refused request learns no root and no proof");
    limitNext = true;
    const limited = [await post({ receipt: d1[0] }), { status: (await fetch(`${base}/api/receipt-log`)).status }];
    limitNext = false;
    ok(limited[0].status === 429 && limited[1].status === 429 && limited[0].body.retryAfterSeconds === 60, "a caller past the rate limit is answered 429 before any signature check or store read");
  } finally { Date.now = realNow; server.close(); }
  // Switched off, nothing is mounted.
  const wiring = await import("../src/receipt-log-wiring.js");
  const off = express();
  const mounted = wiring.mountReceiptLog(off, { baseUrl: "https://seller.example", limiter, clientIp: () => "x", leased: (_n, _o, fn) => fn, env: {} });
  const offServer = await new Promise((r) => { const s = off.listen(0, "127.0.0.1", () => r(s)); });
  const offStatus = (await fetch(`http://127.0.0.1:${offServer.address().port}/api/receipt-log`)).status;
  offServer.close();
  ok(mounted === false && offStatus === 404, "with RECEIPT_LOG unset nothing is mounted: its routes do not exist");
  {
    // A self-hosted server that named no repository of its own links none: our repository holds our roots, not its own.
    const page = await import("../src/receipt-log-page.js");
    const days = [{ day: "2026-12-01", root: "ab".repeat(32), published: [{ kind: "repository", branch: "receipt-log-data", path: "receipt-log/2026/2026-12-01.json" }] }];
    const self = { NODE_ENV: "production" }, named = { NODE_ENV: "production", AGENT402_REPO_URL: "https://github.com/example/fork" };
    const at = "https://seller.example", hosted = "https://agent402.tools";
    ok(page.repoIsOurs(hosted, self) && page.repoIsOurs(at, named) && !page.repoIsOurs(at, self) && !page.repoIsOurs(undefined, self), "the repository is linked on the hosted service and where the operator named one, and not otherwise");
    const selfHtml = page.receiptLogPage({ baseUrl: at, days, env: self }), selfDoc = page.receiptLogDocument({ baseUrl: at, days, limit: 50, env: self });
    const from = selfHtml.lastIndexOf(" rl-body\">"), body = selfHtml.slice(from, selfHtml.indexOf("</section>", from));
    ok(from > 0 && !/github\.com/.test(body) && body.includes("<td>Repository entry</td>") && !/github\.com/.test(JSON.stringify(selfDoc.howToCheck)) && !("url" in selfDoc.repository) && selfDoc.repository.branch === "receipt-log-data", "a self-hosted server's page, steps and list link no repository and still name the branch and path");
    {
      // Where the operator names no repository, the page says the operator decides where a root goes, and names no daily job of ours, no repository to read and no chain.
      const WHERE = "This server's operator decides whether and where each closed day's root is published. Ask the operator where to read it. Until you can read a root somewhere other than this server, the one here is the operator's word only.";
      const LEAD = "When a paid answer comes with a signed receipt, we add its hash to that UTC day's log. Each closed day's root is one short value for the day. A saved proof shows that your receipt was in the set behind that root. It does not show that the answer was right, or that no receipt was left out.";
      const STEP4 = "Read the day's root yourself, somewhere other than this server. Ask the operator where to read it.";
      const text = (h) => h.replaceAll("&#39;", "'");
      const steps = selfDoc.howToCheck, said = [LEAD, WHERE, steps[3]].join(" ");
      ok(text(body).includes(`>${LEAD}</p>`) && text(body).includes(`<p>${WHERE}</p>`) && steps[3] === STEP4 && text(body).includes(`<li>${STEP4}</li>`) && steps.length === 6, "a self-hosted server that names no repository says its operator decides where a root is published");
      ok(!/daily job|repository|branch|chain\.json|eth_getTransaction|our word/i.test(said) && !said.includes("Base") && !body.includes("A daily job") && !body.includes("is our word only") && !body.includes("eth_getTransactionByHash"), "its lead, its where paragraph and step 4 name no daily job, no repository and no chain");
      // The hosted service's page and steps are the ones it had: every byte of the three texts that differ elsewhere.
      const H = page.receiptLogPage({ baseUrl: hosted, days, env: self }), hSteps = page.howToCheck({ baseUrl: hosted, env: self }), N = page.receiptLogPage({ baseUrl: at, days, env: named });
      const H_LEAD = "When a paid answer comes with a signed receipt, we add its hash to that UTC day's log. A daily job publishes one short value for the day, the root. A saved proof shows that your receipt was in the set behind that root. It does not show that the answer was right, or that no receipt was left out.";
      const H_WHERE = "A daily job copies each closed day's root to the public repository, on the receipt-log-data branch, and it can also send it to Base in one small transaction. The job can be late, and after a long outage a day may not appear there. Some days have no transaction on Base. Until a root is published there, the one on this page is our word only.";
      const H_STEP4 = /^Read the day's root yourself, from either place it is published\. From the repository: the file receipt-log\/<year>\/<day>\.json on the receipt-log-data branch \(https:\/\/github\.com\/[^)]+\/tree\/receipt-log-data\/receipt-log\); the commit history records when it was added\. From Base, for a day that has a file <day>\.chain\.json beside its entry: ask any Base node for the transaction that file names \(eth_getTransactionByHash\), check that it is in a block and that it was sent by the address the file names, to that same address, and read its data as text\. The text is agent402-receipt-log:v1:<day>:<root>\.$/;
      ok(page.RECEIPT_LOG_COPY.lead === H_LEAD && page.RECEIPT_LOG_COPY.where === H_WHERE && text(H).includes(`>${H_LEAD}</p>`) && text(H).includes(`<p>${H_WHERE}</p>`) && H_STEP4.test(hSteps[3]) && !H.includes("operator decides") && !H.includes("somewhere other than this server"), "the hosted service's lead, where paragraph and step 4 are unchanged, byte for byte");
      ok(text(N).includes(`>${H_LEAD}</p>`) && text(N).includes(`<p>${H_WHERE}</p>`) && !N.includes("operator decides"), "a server whose operator named a repository keeps those texts too");
    }
    const ourHtml = page.receiptLogPage({ baseUrl: hosted, days, env: self }), ourDoc = page.receiptLogDocument({ baseUrl: hosted, days, limit: 50, env: self });
    ok(/<a href="https:\/\/github\.com\/[^"]+\/blob\/receipt-log-data\/receipt-log\/2026\/2026-12-01\.json"/.test(ourHtml) && /tree\/receipt-log-data\/receipt-log$/.test(ourDoc.repository.url) && ourDoc.howToCheck.some((x) => /branch \(https:\/\/github\.com\//.test(x)), "the hosted service's page, steps and list link the repository as before");
  }
  // Asked for but not possible (FREE_MODE, or no signing key): one log line says why, and nothing is mounted.
  const said = [], quiet = { baseUrl: "https://seller.example", limiter, clientIp: () => "x", leased: (_n, _o, fn) => fn, log: (m) => said.push(m) };
  const inFree = wiring.mountReceiptLog(express(), { ...quiet, eligible: false, freeMode: true, env: { RECEIPT_LOG: "on" } });
  ok(inFree === false && said.length === 1 && /RECEIPT_LOG=on is ignored: FREE_MODE is on/.test(said[0]), "RECEIPT_LOG=on under FREE_MODE logs one line that it is ignored");
  const noKey = wiring.mountReceiptLog(express(), { ...quiet, eligible: false, env: { RECEIPT_LOG: "on" } });
  ok(noKey === false && said.length === 2 && /RECEIPT_SIGNING_KEY and RECEIPT_SIGNING_KEY_ID/.test(said[1]), "RECEIPT_LOG=on with no signing key logs one line naming both settings");
  wiring.mountReceiptLog(express(), { ...quiet, eligible: false, freeMode: true, env: {} });
  ok(said.length === 2, "with RECEIPT_LOG unset there is no such line");
}

signing.setReceiptSignedListener(null);
store.__closeReceiptLogStore();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
