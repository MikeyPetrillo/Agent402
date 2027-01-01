// The receipt log's hardening, offline (src/receipt-log*.js, receipt-verify/, client/receipt.js):
//   - the tree: every known root, slot and proof from an independent
//     implementation (scripts/receipt-log-vectors.json), a day where a
//     receipt did not get its first slot, and every way a proof can be wrong;
//   - the count of a day is not public and cannot be read off anything
//     public: no count on any surface, every proof the same size, every
//     root and sibling without a mark of how full the day was;
//   - a receipt reaches the log at once (a stop half a second after signing
//     loses nothing), a store that is down never fails the buyer's answer
//     and is counted, and the repair pass logs a stored receipt with no leaf;
//   - a receipt written another way (unused bits, padding, spaces) is
//     refused by all three verifiers, and the log looks it up in the one
//     form the signer writes;
//   - a large day is sealed in slices, and a proof never builds a tree;
//   - a root transaction's full fee, the chain's data fee included, is held
//     under the cap by its own fee limits (a fake node; nothing is sent).
//
//   node scripts/test-receipt-log-hardening.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { gapMeter, oursMs, timeOurs } from "./lib/ours-clock.js";
import { markInPauses } from "./lib/collector-pauses.js";
import { serverSource } from "./lib/server-source.js";
import { urlMatches } from "./lib/url-host.js";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "a402-receipt-log-hard-"));
process.env.RECEIPT_LOG_DB = join(dir, "log.db");
process.env.RECEIPT_STORE_DB = join(dir, "receipts.db");
process.env.RECEIPT_LOG = "on";
delete process.env.RECEIPT_LOG_ONCHAIN;
delete process.env.SIGNING_HALTED;

const T = await import("../src/receipt-log-tree.js");
const sw = await import("../src/receipt-log-switch.js");
const store = await import("../src/receipt-log-store.js");
const log = await import("../src/receipt-log.js");
const pub = await import("../src/receipt-log-publish.js");
const chainMod = await import("../src/receipt-log-chain.js");
const page = await import("../src/receipt-log-page.js");
const signing = await import("../src/receipt-signing.js");
const receiptStore = await import("../src/receipt-store.js");
const pkg = await import("../receipt-verify/index.js");
const client = await import("../client/receipt.js");
const legend = await import("../src/gateway-status-legend.js");
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sha = (...p) => { const h = createHash("sha256"); for (const x of p) h.update(x); return h.digest(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (day, hms = "12:00:00") => Date.parse(`${day}T${hms}.000Z`);
const hex = (b) => b.toString("hex");
const DEPTH = 22;

// ---------------------------------------------------------------- the tree against known answers
// A vector's `daySalt` is that day's key (the tree's per-day HMAC key). The file
// names it so that a made-up test value does not read as a credential.
const V = JSON.parse(read("./receipt-log-vectors.json"));
{
  let roots = 0, slots = 0, proofs = 0, pkgProofs = 0, total = 0;
  for (const v of V.vectors) {
    const key = Buffer.from(v.daySalt, "hex");
    const tree = T.buildTree(v.day, key, v.receipts.map((r) => T.receiptHash(r)));
    if (tree.count === v.count && hex(tree.treeRoot) === v.treeRoot && hex(tree.root) === v.root && T.commitmentText(v.day, hex(tree.root)) === v.commitment) roots++;
    if (v.receipts.every((r, i) => tree.slotOf(T.receiptHash(r)) === v.slots[i])) slots++;
    for (const p of v.proofs) {
      total++;
      const r = T.receiptHash(p.receipt);
      if (JSON.stringify(T.proofAt(tree, key, tree.slotOf(r))) === JSON.stringify(p.proof) && hex(T.rootFromProof(r, p.proof)) === v.root) proofs++;
      if (pkg.inclusionRoot(p.receipt, p.proof) === v.root) pkgProofs++;
    }
  }
  ok(T.TREE_DEPTH === DEPTH && V.depth === DEPTH && roots === V.vectors.length && slots === V.vectors.length && V.vectors.length >= 7, `the server's tree gives every known slot, tree root, root and commitment (${roots} of ${V.vectors.length} days, an empty day among them)`);
  ok(proofs === total && pkgProofs === total && total >= 30, `the server makes each known proof, and the server and the verifier package read each to its root (${proofs} and ${pkgProofs} of ${total})`);
}
const rcpt = (i) => `eyJhbGciOiJFZERTQSJ9.cmVjZWlwdC0${String(i).padStart(5, "0")}.c2lnbmF0dXJlLXZlY3Rvci0${String(i).padStart(5, "0")}`;
{
  const L = V.large, key = Buffer.from(L.daySalt, "hex");
  const receipts = Array.from({ length: L.count }, (_, i) => rcpt(L.first + i));
  const rs = receipts.map((r) => T.receiptHash(r));
  const tree = T.buildTree(L.day, key, rs);
  const sliced = await T.buildTreeSliced(L.day, key, [...rs].reverse());
  const good = L.proofs.filter((p) => JSON.stringify(T.proofAt(tree, key, tree.slotOf(T.receiptHash(p.receipt)))) === JSON.stringify(p.proof) && pkg.inclusionRoot(p.receipt, p.proof) === L.root).length;
  ok(hex(tree.root) === L.root && hex(tree.treeRoot) === L.treeRoot && L.moved >= 1 && L.proofs.some((p) => p.moved) && good === L.proofs.length, `a day of ${L.count} receipts where ${L.moved} did not get their first slot gives the known root, and their proofs read to it`);
  ok(hex(sliced.root) === L.root && sliced.count === L.count && hex(T.buildTree(L.day, key, [...rs, rs[3]]).root) === L.root, "the build in slices gives the same root as the build in one go, whatever order the receipts come in, and a receipt given twice is one leaf");
  // The stored form of the levels gives the same proofs as the tree in memory.
  const chunks = new Map(T.levelChunks(tree).map((c) => [`${c.level}:${c.chunk}`, c.data]));
  const p0 = L.proofs[0];
  const fromChunks = T.proofFromChunks({ day: L.day, key, slot: p0.proof.index, chunkOf: (level, chunk) => chunks.get(`${level}:${chunk}`) ?? null });
  ok(JSON.stringify(fromChunks) === JSON.stringify(p0.proof), "a proof read from the stored levels is the proof the tree gives");
}
{
  // Every way a proof can be wrong, on a known proof.
  const v = V.vectors.find((x) => x.count === 5);
  const p = v.proofs[2], r = T.receiptHash(p.receipt);
  let tried = 0, held = 0;
  const no = (proof, rr = r) => { tried++; const a = T.rootFromProof(rr, proof); const b = pkg.inclusionRoot(rr === r ? p.receipt : v.proofs[0].receipt, proof); if ((!a || hex(a) !== v.root) && b !== v.root) held++; };
  for (let i = 0; i < DEPTH; i++) {
    const s = p.proof.siblings[i];
    no({ ...p.proof, siblings: p.proof.siblings.map((x, j) => (j === i ? `${x[0] === "0" ? "1" : "0"}${x.slice(1)}` : x)) });
    no({ ...p.proof, index: p.proof.index ^ (1 << i) });
    no({ ...p.proof, siblings: p.proof.siblings.filter((_, j) => j !== i) });
    no({ ...p.proof, siblings: [...p.proof.siblings.slice(0, i), s, ...p.proof.siblings.slice(i)] });
  }
  no({ ...p.proof, day: "2026-01-06" });
  no({ ...p.proof, v: 2 });
  no({ ...p.proof, siblings: [...p.proof.siblings].reverse() });
  no({ ...p.proof, index: -1 });
  no({ ...p.proof, index: 2 ** DEPTH });
  no({ ...p.proof, count: 5, index: p.proof.index + 0.5 });
  no(p.proof, T.receiptHash(v.proofs[0].receipt));
  ok(held === tried && tried > 90, `a proof fails with any sibling changed, dropped or doubled, any bit of its place flipped, another day or version, and for another receipt (${held} of ${tried})`);
  const day = "2026-03-02", key = sha("k"), ra = sha("a"), rb = sha("b");
  ok(hex(T.leafHash(day, ra)) === hex(sha(Buffer.from([0]), "agent402-receipt-log/v1/leaf", Buffer.from([0]), day, ra)) && hex(T.nodeHash(ra, rb)) === hex(sha(Buffer.from([1]), ra, rb)) && hex(T.dayRoot(day, ra)) === hex(sha(Buffer.from([3]), "agent402-receipt-log/v1/day", Buffer.from([0]), day, ra)), "leaf, node and day root are hashed exactly as the rules state, and the day root holds the day and no count");
  const two = T.buildTree(day, key, [ra, rb]);
  const pa = T.proofAt(two, key, two.slotOf(ra));
  // A node passed off as a leaf: the node above leaf A, presented as a receipt hash with a shorter path.
  const nodeAbove = T.nodeHash(...(pa.index & 1 ? [Buffer.from(pa.siblings[0], "hex"), T.leafHash(day, ra)] : [T.leafHash(day, ra), Buffer.from(pa.siblings[0], "hex")]));
  ok(T.rootFromProof(nodeAbove, { ...pa, index: pa.index >> 1, siblings: pa.siblings.slice(1) }) === null && T.proofShapeProblem({ ...pa, siblings: pa.siblings.slice(1) }) === "proof_unreadable", "a node cannot stand in for a leaf: a proof always has the full number of siblings, and leaves and nodes are hashed under different first bytes");
}

// ---------------------------------------------------------------- the count of a day is not public
{
  const key = sha("size"), day = "2026-03-03";
  const sizes = [0, 1, 2, 37, 1000];
  const trees = sizes.map((n) => T.buildTree(day, key, Array.from({ length: n }, (_, i) => sha(`size-${n}-${i}`))));
  const proofs = trees.slice(1).map((t, k) => T.proofAt(t, key, t.slotOf(sha(`size-${sizes[k + 1]}-0`))));
  const shape = (p) => `${Object.keys(p).sort().join(",")}|${p.siblings.length}|${JSON.stringify(p).length - String(p.index).length}`;
  ok(new Set(proofs.map(shape)).size === 1 && Object.keys(proofs[0]).sort().join(",") === "day,index,siblings,v" && proofs[0].siblings.length === DEPTH, "a proof has the same fields and the same number of siblings for a day of 1, 2, 37 or 1000 receipts, and names no count");
  const allSiblings = proofs.flatMap((p) => p.siblings);
  ok(new Set(allSiblings).size === allSiblings.length && new Set(trees.map((t) => hex(t.root))).size === sizes.length && !/^0+$/.test(hex(trees[0].treeRoot)), "no sibling repeats across days of different sizes (an empty place is filled with a value only the server can make), and an empty day's root looks like any other");
  ok(hex(T.buildTree(day, sha("other key"), [sha("size-1-0")]).root) !== hex(trees[1].root) && T.buildTree(day, sha("other key"), [sha("size-1-0")]).slotOf(sha("size-1-0")) !== trees[1].slotOf(sha("size-1-0")), "a receipt's place and the day's root depend on the day's own key, so a place says nothing about how many receipts there were");
  ok(T.commitmentText(day, hex(trees[3].root)) === `agent402-receipt-log:v1:${day}:${hex(trees[3].root)}` && JSON.stringify(T.parseCommitment(T.commitmentText(day, hex(trees[3].root)))) === JSON.stringify({ day, root: hex(trees[3].root) }) && T.parseCommitment(`agent402-receipt-log:v1:${day}:37:${hex(trees[3].root)}`) === null && T.parseCommitment(`agent402-receipt-log:v2:${day}:${"0".repeat(64)}`) === null, "the published text holds the version, the day and the root, and no count");
  ok(log.PUBLISH_DAY_COUNT === false, "one constant says the day's count is not published");
}

// ---------------------------------------------------------------- receipts
const pemB64 = (k) => Buffer.from(k.export({ format: "pem", type: "pkcs8" })).toString("base64");
const CUR = generateKeyPairSync("ed25519");
const { signer, keys } = signing.resetReceiptKeys({ RECEIPT_SIGNING_KEY: pemB64(CUR.privateKey), RECEIPT_SIGNING_KEY_ID: "cur" });
const pin = pkg.pinKeys(signing.receiptKeyDocument("https://seller.example"), { source: "test" });
const PAYER = "0xaaaa00000000000000000000000000000000000a";
let seq = 0;
const rec = (now, extra = {}) => signing.buildReceiptRecord({ iss: "https://seller.example", method: "POST", path: "/api/hash", slug: "hash", requestSha256: "a".repeat(64), responseSha256: hex(sha(`answer-${seq}`)), priceUsd: 0.001, rail: "x402", network: "eip155:8453", payer: PAYER, settlement: `0xsettle${seq++}`, now, ...extra });
const leafDay = async (jws) => (await store.dayOfLeaf(hex(T.receiptHash(jws))))?.day ?? null;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------- written another way
{
  const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // The same bytes, another text: flip an unused bit of a segment's last character.
  const respell = (seg) => { const spare = seg.length % 4 === 2 ? 4 : seg.length % 4 === 3 ? 2 : 0; if (!spare) return null; const out = seg.slice(0, -1) + ABC[ABC.indexOf(seg.at(-1)) ^ 1]; return Buffer.from(out, "base64url").equals(Buffer.from(seg, "base64url")) && out !== seg ? out : null; };
  let jws, parts;
  for (let i = 0; i < 12; i++) { jws = signing.signReceipt(rec(at("2026-07-01"), { path: `/api/hash${"x".repeat(i)}` }), signer); parts = jws.split("."); if (respell(parts[1])) break; }
  const variants = { "the signature's unused bits": [parts[0], parts[1], respell(parts[2])].join("."), "the record's unused bits": [parts[0], respell(parts[1]), parts[2]].join("."), padding: `${jws}=`, "padding inside": [parts[0], parts[1], `${parts[2]}==`].join("."), "a space before": ` ${jws}`, "a line end after": `${jws}\n`, "a space inside": `${parts[0]}. ${parts[1]}.${parts[2]}` };
  const wrong = [];
  for (const [name, text] of Object.entries(variants)) {
    const a = signing.verifyReceipt(text, { keys });
    const b = pkg.verifyReceipt(text, { keys: pin });
    const c = await client.verifyReceipt(text, { keys: pin.keys });
    if (a.valid || b.valid || c.valid || a.reason !== "not_a_compact_jws" || b.reason !== "not_a_compact_jws") wrong.push(`${name}: server ${a.valid ? "valid" : a.reason}, package ${b.valid ? "valid" : b.reason}, client ${c.valid ? "valid" : c.reason}`);
  }
  ok(typeof variants["the signature's unused bits"] === "string" && typeof variants["the record's unused bits"] === "string" && wrong.length === 0 && signing.verifyReceipt(jws, { keys }).valid && pkg.verifyReceipt(jws, { keys: pin }).valid && (await client.verifyReceipt(jws, { keys: pin.keys })).valid,
    `a receipt written another way (unused bits changed, padded, spaced) is refused by the server, the verifier package and the client, and the receipt as signed still verifies${wrong.length ? `: ${wrong.join("; ")}` : ""}`);
  const D = "2026-07-01";
  log.noteReceiptSigned(jws, { iat: `${D}T12:00:00.000Z` }, at(D));
  await log.flushReceiptLog(at(D));
  const straight = await log.inclusionProof(jws, { now: at(D) });
  const respelled = await log.inclusionProof(variants["the signature's unused bits"], { now: at(D) });
  const spaced = await log.inclusionProof(variants["a line end after"], { now: at(D) });
  ok(straight.status === "pending" && respelled.status === "pending" && respelled.day === D && spaced.status === "pending" && T.canonicalJws(variants["the signature's unused bits"]) === jws && T.canonicalJws(variants.padding) === jws && T.canonicalJws("not a receipt") === null, "the log looks a receipt up in the one form the signer writes, so another spelling of a logged receipt is never answered as not logged");
  // Every receipt the signer makes verifies under the stricter rule, on all three.
  let made = 0, good = 0;
  for (let i = 0; i < 400; i++) {
    const j = signing.signReceipt(rec(at("2026-07-02") + i * 977, { path: `/api/t/${"p".repeat(i % 23)}`, slug: `s${"l".repeat(i % 7)}`, priceUsd: (i % 50) / 1000, payer: i % 3 ? PAYER : undefined, rail: i % 3 ? "x402" : "credits" }), signer);
    made++;
    if (signing.verifyReceipt(j, { keys }).valid && pkg.verifyReceipt(j, { keys: pin }).valid && (i % 20 || (await client.verifyReceipt(j, { keys: pin.keys })).valid) && T.canonicalJws(j) === j) good++;
  }
  ok(good === made && made === 400, `every receipt the signer makes, over 400 records of varied length, still verifies on all three verifiers (${good} of ${made})`);
}

// ---------------------------------------------------------------- a receipt reaches the log at once
signing.setReceiptSignedListener((jws, record) => log.noteReceiptSigned(jws, record));
{
  const j = signing.signReceipt(rec(Date.now()), signer);
  await sleep(300);
  ok((await leafDay(j)) === T.utcDayOf(Date.now()), "a receipt is in the log's store within a third of a second of signing, with no flush asked for: a stop half a second later loses nothing");
  const server = serverSource();
  const flushList = /function flushStateQueues[\s\S]{0,400}const flushes = \[([^\n]+)\]/.exec(server)?.[1] || "";
  ok(/\bflushReceiptLog\b/.test(flushList) && /import \{[^}]*\bflushReceiptLog\b[^}]*\} from "\.\/receipt-log\.js"/.test(server), "the server's shutdown flush writes the receipt log's queue with the others");
}
{
  // The log's store is down at signing: the buyer's receipt is not held up, and the miss is counted.
  let down = true;
  log.__setReceiptLogStoreForTest({ ...store, appendLeaves: async (...a) => { if (down) throw new Error("store down"); return store.appendLeaves(...a); } });
  const before = log.receiptLogCounts().failed;
  const { value: j, ms: took } = timeOurs(() => signing.signReceipt(rec(Date.now()), signer));
  await sleep(200);
  const st = log.receiptLogStatus();
  const pendingAnswer = await log.inclusionProof(j);
  ok(signing.verifyReceipt(j, { keys }).valid && took < 50 && (await leafDay(j)) === null && st.repairBacklog === 1 && st.status === "backlog" && log.receiptLogCounts().failed > before && pendingAnswer.status === "pending", "with the log's store down a receipt is still signed at once, it waits in the repair backlog, the miss is counted, and its holder is told it is pending, not missing");
  down = false;
  const flushed = await log.flushReceiptLog();
  log.__setReceiptLogStoreForTest(null);
  ok(flushed === true && (await leafDay(j)) !== null && log.receiptLogStatus().repairBacklog === 0, "once the store answers again the waiting receipt is written and the backlog is empty");
}
{
  // The process died between signing and the write: the receipt is in the issued-receipt store and not in the log.
  signing.setReceiptSignedListener(null);
  const r1 = rec(Date.now()), r2 = rec(Date.now(), { rail: "credits", payer: undefined });
  const j1 = signing.signReceipt(r1, signer), j2 = signing.signReceipt(r2, signer), j3 = signing.signReceipt(rec(Date.now()), signer);
  receiptStore.storeIssuedReceipt(j1, r1);
  receiptStore.storeStreamedReceipt(randomBytes(16).toString("base64url"), j2, r2);
  const logged = signing.signReceipt(rec(Date.now()), signer);
  log.noteReceiptSigned(logged, { iat: new Date().toISOString() });
  await log.flushReceiptLog();
  const missingBefore = (await leafDay(j1)) === null && (await leafDay(j2)) === null;
  const first = await log.repairReceiptLog();
  const second = await log.repairReceiptLog();
  ok(missingBefore && first.added === 2 && first.checked >= 2 && (await leafDay(j1)) !== null && (await leafDay(j2)) !== null && (await leafDay(j3)) === null && second.added === 0 && log.receiptLogCounts().repaired === 2, "the repair pass logs each stored receipt of an unsealed day that has no leaf (a kept receipt and a streamed one), once, and counts them");
  ok(/before the log was turned on/.test(page.RECEIPT_LOG_ERRORS.notLogged) && /stopping just after signing/.test(page.RECEIPT_LOG_ERRORS.notLogged) && !/^This receipt is not in the log\. Receipts signed before the log was turned on are not in it\.$/.test(page.RECEIPT_LOG_ERRORS.notLogged), "the answer for a receipt the log does not hold names both ways that can happen");
  signing.setReceiptSignedListener((jws, record) => log.noteReceiptSigned(jws, record));
}

// ---------------------------------------------------------------- what is public about a sealed day
const P1 = "2026-08-01", P2 = "2026-08-02";
const p1 = [], p2 = [];
p1.push(signing.signReceipt(rec(at(P1)), signer));
for (let i = 0; i < 37; i++) p2.push(signing.signReceipt(rec(at(P2) + i), signer));
await log.flushReceiptLog(at(P2));
const sealed1 = await log.buildDay(P1, { now: at("2026-08-03") });
const sealed2 = await log.buildDay(P2, { now: at("2026-08-04") });
{
  const a = await log.inclusionProof(p1[0], { now: at("2026-08-04") }), b = await log.inclusionProof(p2[5], { now: at("2026-08-04") }); // read by the suite's clock, a day after the days were sealed
  const days = await log.publicDays({ limit: 400 });
  const one = await log.publicDayOf(P2);
  const entry = pub.repositoryEntry({ day: P2, root: sealed2.root });
  const html = page.receiptLogPage({ baseUrl: "https://seller.example", days });
  const doc = page.receiptLogDocument({ baseUrl: "https://seller.example", days });
  const onchainText = Buffer.from(chainMod.commitmentData(T.commitmentText(P2, sealed2.root)).slice(2), "hex").toString("utf8");
  const publicText = JSON.stringify([days, one, entry, doc, a, b, onchainText]) + html;
  const k1 = (await store.dayKey(P1)), k2 = (await store.dayKey(P2));
  ok(sealed1.count === 1 && sealed2.count === 37 && a.status === "included" && b.status === "included" && pkg.verifyInclusion(p1[0], { keys: pin, proof: a.proof, root: sealed1.root }).valid && pkg.verifyInclusion(p2[5], { keys: pin, proof: b.proof, root: sealed2.root }).valid && (await client.verifyReceiptInclusion(p2[5], { keys: pin.keys, proof: b.proof, root: sealed2.root })).valid, "a receipt proves against its day's root with no count given to the checker, on the verifier package and the client");
  ok(days.every((d) => Object.keys(d).sort().join(",") === "commitment,day,published,root") && Object.keys(JSON.parse(one.entry)).sort().join(",") === "commitment,day,format,root" && Object.keys(a).sort().join(",") === "day,proof,root,status" && !/"count"|"leaves"|"size"/.test(publicText) && onchainText === `agent402-receipt-log:v1:${P2}:${sealed2.root}`, "the list, a day's entry, the repository file, the on-chain text and a proof answer hold no count");
  ok(a.proof.siblings.length === DEPTH && b.proof.siblings.length === DEPTH && JSON.stringify(a.proof).length - String(a.proof.index).length === JSON.stringify(b.proof).length - String(b.proof.index).length, "the proof for a day of 1 receipt and for a day of 37 are the same size");
  ok(k1 && k2 && k1.length === 32 && !k1.equals(k2) && !publicText.includes(hex(k1)) && !publicText.includes(hex(k2)) && !("dayKey" in (days[0] || {})) && !/>\s*(1|37)\s*<\/td>/.test(html) && !("colCount" in page.RECEIPT_LOG_COPY), "each day has its own key, kept in the store and shown nowhere, and the page has no count column");
  ok(!/count/i.test(JSON.stringify(page.HASHING_RULES)) && !/\bcount\b/i.test(page.howToCheck({ baseUrl: "https://seller.example" }).join(" ")), "the published hashing rules and checking steps need no count");
}

// ---------------------------------------------------------------- the page draws only real days with 64 hex roots
{
  const good = { day: "2026-08-02", root: "ab".repeat(32), published: [{ kind: "repository", branch: "receipt-log-data", path: "receipt-log/2026/2026-08-02.json" }] };
  const hostile = [
    { ...good, day: '<script>alert(1)</script>' },
    { ...good, day: "2026-02-30" },
    { ...good, day: "2026-08-03", root: '"><img src=x onerror=alert(1)>' },
    { ...good, day: "2026-08-04", root: "ab".repeat(31) },
    { ...good, day: "2026-08-05", root: `${"ab".repeat(32)}<b>` },
    { ...good, day: "2026-08-06", root: 7 },
    null,
  ];
  const html = page.receiptLogPage({ baseUrl: "https://seller.example", days: [...hostile, good] });
  const drawn = html.split("<tbody>")[1].split("</tbody>")[0].split("<tr>").length - 1;
  ok(drawn === 1 && html.includes(good.root) && !html.includes("alert(1)") && !html.includes("onerror") && !html.includes("2026-02-30") && !["2026-08-03", "2026-08-04", "2026-08-05", "2026-08-06"].some((d) => html.includes(`<td>${d}</td>`)), "the page drops a row whose day is not a real UTC day or whose root is not 64 hex characters");
  ok(page.isShownDay(good) && hostile.every((d) => !page.isShownDay(d)) && page.receiptLogPage({ baseUrl: "https://seller.example", days: hostile }).includes("No day is closed yet.") && !page.receiptLogPage({ baseUrl: "https://seller.example", days: hostile }).includes("<tbody>"), "a list of only bad rows reads as no closed day");
}

// ---------------------------------------------------------------- a large day
{
  const BIG = "2026-09-01", N = 250_000;
  await store.ensureDay(BIG);
  const mine = hex(sha("big-123456"));
  for (let i = 0; i < N; i += 5000) await store.appendLeaves(BIG, Array.from({ length: 5000 }, (_, k) => hex(sha(`big-${i + k}`))));
  // The file store's build: the seal, the count, and the proofs below. Not timed: this store writes through SQLite,
  // whose own synchronous disk work (a WAL checkpoint inside a level write) is the disk's time, not the build's.
  const t0 = performance.now();
  const sealed = await log.buildDay(BIG, { now: at("2026-09-02", "01:00:00") });
  const took = performance.now() - t0;
  ok(sealed.status === "sealed" && sealed.count === N && took > 200, `a day of ${N.toLocaleString("en-US")} receipts is sealed on the file store, over ${Math.round(took)} ms of work`);
  // THE BUILD'S OWN HOLD, metered on a store that does no disk work: the same calls, kept in memory, each answered
  // after a turn of the loop. The longest the build held the event loop is read on the suites' own clock
  // (scripts/lib/ours-clock.js): a gap the host's scheduler stretched is not a hold.
  {
    const turn = () => new Promise((r) => setImmediate(r));
    /** The calls a build makes (src/receipt-log-store.js), in memory. `onLevels`: run inside each level write, for the control. */
    const memoryStore = ({ onLevels = null, keys = {} } = {}) => {
      const days = new Map(); // day -> { status, key, count, root, sealedAt, levelsAt, leaves (sorted hex), levels }
      const rowOf = (day) => { const d = days.get(day); return d ? { day, status: d.status, count: d.count, root: d.root, sealedAt: d.sealedAt, levelsAt: d.levelsAt, expiringAt: null, expiredAt: null } : null; };
      const need = (day) => { if (!days.has(day)) days.set(day, { status: "open", key: keys[day] || sha(`memory-key-${day}`), count: null, root: null, sealedAt: null, levelsAt: null, leaves: [], levels: new Map() }); return days.get(day); };
      return {
        async ensureDay(day) { await turn(); need(day); },
        async dayKey(day) { await turn(); return days.get(day)?.key ?? null; },
        async getDay(day) { await turn(); return rowOf(day); },
        async appendLeaves(day, hexes) { await turn(); const d = need(day); if (d.status === "open") d.leaves = [...new Set([...d.leaves, ...hexes])].sort(); return { closed: d.status !== "open" }; },
        async closeDay(day) { await turn(); const d = need(day); if (d.status === "open") d.status = "closing"; },
        async leavesPage(day, after = "", limit = 4000) {
          await turn();
          const list = days.get(day)?.leaves || [];
          let lo = 0, hi = list.length;
          while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] > after) hi = mid; else lo = mid + 1; }
          return list.slice(lo, lo + Math.min(10_000, Math.max(1, Math.floor(limit))));
        },
        async leavesPresent() { await turn(); return []; },
        async putLevelChunks(day, rows) { await turn(); if (onLevels) onLevels(); const d = need(day); for (const r of rows) { const k = `${r.level}:${r.chunk}`; if (!d.levels.has(k)) d.levels.set(k, { level: r.level, chunk: r.chunk, data: Buffer.from(r.data) }); } },
        async levelChunksOf(day, keys) { await turn(); const d = days.get(day); return d ? keys.map((k) => d.levels.get(`${k.level}:${k.chunk}`)).filter(Boolean) : []; },
        async markLevels(day, when) { await turn(); need(day).levelsAt = when; },
        async sealDay(day, { count, root, sealedAt = Date.now() }) { await turn(); const d = need(day); if (d.status === "closing") Object.assign(d, { status: "sealed", count, root, sealedAt }); return rowOf(day); },
        async lastSealedDay() { await turn(); return [...days].filter(([, d]) => d.status === "sealed").map(([day]) => day).sort().at(-1) ?? null; },
        async dayOfLeaf() { await turn(); return null; },
        async listSealedDays() { await turn(); return [...days.keys()].filter((day) => days.get(day).status === "sealed").sort().reverse().map(rowOf); },
        async unsealedBefore() { await turn(); return []; },
        async dayRange() { await turn(); const all = [...days.keys()].sort(); return { first: all[0] ?? null, last: all.at(-1) ?? null }; },
        async expirableDays() { await turn(); return []; },
        async expireDayPass() { await turn(); return { done: true }; },
        seed(day, sortedHexes) { need(day).leaves = sortedHexes; },
      };
    };
    // From here every collection marks inside a reported pause (scripts/lib/collector-pauses.js), set before the
    // heap the builds are measured over is made: the marking steps a collection otherwise runs inside whichever
    // turn allocates are named by no gc entry, and on a shared CI runner, whose cores the markers' helper threads
    // wait for, they read as 60 to 86 ms of the build's own time. The meter below subtracts reported pauses only.
    markInPauses();
    const leaves = Array.from({ length: N }, (_, i) => hex(sha(`big-${i}`))).sort();
    const metered = async (mem, day, list) => {
      mem.seed(day, list);
      log.__resetReceiptLogForTest();
      log.__setReceiptLogStoreForTest(mem);
      try {
        const meter = gapMeter(2, { lessCollector: true }), t = performance.now();
        const row = await log.buildDay(day, { now: at("2026-09-02", "01:00:00") });
        return { row, took: performance.now() - t, worst: meter.stop().worstLessCollector };
      } finally { log.__setReceiptLogStoreForTest(null); log.__resetReceiptLogForTest(); }
    };
    // A timed build is taken up to three times, each on a fresh store, and stops at the first whose longest wait is under
    // the bound. A hold that is in the code is there in all three; one turn a busy runner stretched is not.
    // The bound is 50 ms on every machine, whatever the build's own time: a slice is 6 ms of work and the step that
    // ends it (src/receipt-log-tree.js buildTreeSliced), so a machine several times slower than a laptop is still
    // well inside it, and the control's hold (HOLD_MS) is over it on any machine.
    const BOUND_MS = 50, HOLD_MS = 80;
    const under = (r) => r.worst < BOUND_MS;
    const bestOfThree = async (build) => {
      const runs = [];
      for (let k = 0; k < 3; k++) { runs.push(await build()); if (under(runs[runs.length - 1])) break; }
      return { runs, best: runs.reduce((x, y) => (y.worst < x.worst ? y : x)), readings: runs.map((r) => `${r.worst.toFixed(1)} ms of ${Math.round(r.took)} ms`).join("; ") };
    };
    // The file store's own key for the day, so the root is the one it sealed.
    const key = await store.dayKey(BIG);
    const built = await bestOfThree(() => metered(memoryStore({ keys: { [BIG]: key } }), BIG, leaves));
    const m = built.best;
    ok(built.runs.every((r) => r.row?.status === "sealed" && r.row.count === N && r.row.root === sealed.root && r.took > 100) && under(m), `a day of ${N.toLocaleString("en-US")} receipts is sealed in slices on a store that does no disk work, with the file store's root: the longest the event loop waited was under the ${BOUND_MS} ms bound in one of up to three builds (${built.readings})`);
    console.log(`# the build's own hold: ${built.readings} worst over ${Math.round(m.took)} ms (the file store's build took ${Math.round(took)} ms, untimed)`);
    // CONTROL: the meter sees a real hold. One level write that blocks for HOLD_MS puts the same reading over the same
    // bound, in every one of the three builds, so the same best of three fails on a hold that is in the code.
    let blocks = 0;
    const held = await bestOfThree(() => { let blocked = 0; return metered(memoryStore({ onLevels: () => { if (blocked++) return; blocks++; const until = oursMs() + HOLD_MS; let spun = 0; while (oursMs() < until) { for (let k = 0; k < 200_000; k++) spun += k & 1; } /* a synchronous hold, as a slow disk's checkpoint is: HOLD_MS of this thread's own time, the clock read between stretches of plain work so reading it leaves the collector nothing to do */ } }), "2026-08-30", leaves.slice(0, 20_000)); });
    ok(held.runs.length === 3 && blocks === 3 && held.runs.every((r) => r.row?.status === "sealed" && r.row.count === 20_000) && held.runs.every((r) => !under(r) && r.worst >= HOLD_MS - 5) && HOLD_MS > BOUND_MS && !under({ worst: BOUND_MS, took: 60_000 }), `control: a store call that blocks for ${HOLD_MS} ms is read as a hold over the same ${BOUND_MS} ms bound in each of three builds (${held.readings}), so the bound above, which is that bound whatever the build's time, would fail on one`);
    ok((await store.getDay(BIG))?.status === "sealed" && (await log.publicDayOf(BIG))?.root === sealed.root && (await store.getDay("2026-08-30")) === null, "the real store is back afterwards: it holds the day it sealed, and nothing of the day built in memory");
  }
  // A proof now: no tree is built and the day's leaves are not read, here or in a fresh process.
  log.__resetReceiptLogForTest();
  let leafReads = 0;
  log.__setReceiptLogStoreForTest({ ...store, leavesPage: async (...a) => { leafReads++; return store.leavesPage(...a); } });
  // A receipt-shaped text whose hash we planted is not possible, so ask the log by hash the way the route does after the signature check.
  const h0 = T.hashCalls();
  const t1 = performance.now();
  const p = await log.inclusionProofByHash(Buffer.from(mine, "hex"), { now: at("2026-09-03") });
  const proofMs = performance.now() - t1;
  const hashes = T.hashCalls() - h0;
  log.__setReceiptLogStoreForTest(null);
  ok(p.status === "included" && hex(T.rootFromProof(Buffer.from(mine, "hex"), p.proof)) === sealed.root && leafReads === 0 && hashes <= DEPTH + 2, `a proof from that day reads the stored levels: no leaf list is read and ${hashes} hashes are made (at most one a level of the path and two to find the place, ${DEPTH + 2}), in ${proofMs.toFixed(1)} ms`);
  const again = await log.buildDay(BIG, { now: at("2026-09-03") });
  ok(again.root === sealed.root && (await log.inclusionProofByHash(sha("not in the day"), { now: at("2026-09-03") })).status === "not_logged", "the sealed large day builds to nothing new, and a hash it does not hold has no proof");
}
{
  // The proof route limits each caller on its own.
  const express = (await import("express")).default;
  const { createLimiter } = await import("../src/rate-limit.js");
  const express2 = express;
  const app = express();
  let caller = "203.0.113.1";
  page.registerReceiptLogRoutes(app, { baseUrl: "https://seller.example", limiter: createLimiter, clientIp: () => caller, publisherAddress: () => null });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const post = async () => (await fetch(`http://127.0.0.1:${server.address().port}/api/receipt-log/proof`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ receipt: p2[0] }) })).status;
  const got = [];
  // The route reads the clock itself, so while it is asked the clock stands a day after the suite's days and runs on from there.
  const realNow = Date.now, ahead = at("2026-09-03") - realNow();
  Date.now = () => realNow() + ahead;
  let other;
  try {
    for (let i = 0; i < 12; i++) got.push(await post());
    caller = "203.0.113.2";
    other = await post();
  } finally { Date.now = realNow; server.close(); }
  ok(got.slice(0, 10).every((s) => s === 200) && got[10] === 429 && got[11] === 429 && other === 200, "one caller gets ten proofs a minute and is then refused with 429, while another caller is still served");
}

// ---------------------------------------------------------------- the transaction's fee is capped by its own limits
{
  const CAP = 0.01, env = {};
  const capWei = 2_000_000_000_000n; // $0.01 at the deliberately high $5000 an ETH
  const base = { nonce: 4, gas: 27_600n, baseFeeWei: 10_000_000n, tipWei: 1_000_000n, dataFeeWei: 50_000_000_000n };
  const fine = chainMod.capPlan(base, CAP, env);
  ok(fine.ok && fine.plan.gas * fine.plan.maxFeePerGas + fine.plan.dataReserveWei <= capWei && fine.plan.maxFeePerGas >= base.baseFeeWei + base.tipWei && fine.plan.dataReserveWei === 2n * base.dataFeeWei && fine.plan.worstUsd <= CAP && fine.plan.maxPriorityFeePerGas <= fine.plan.maxFeePerGas, "a plan sets the fee limits so that gas times the fee limit, plus twice the data fee the chain quoted, is under the cap");
  const refusals = {
    "the data fee alone over the cap": chainMod.capPlan({ ...base, dataFeeWei: 1_500_000_000_000n }, CAP, env),
    "no data fee from the chain": chainMod.capPlan({ ...base, dataFeeWei: null }, CAP, env),
    "a base fee the cap cannot pay": chainMod.capPlan({ ...base, baseFeeWei: 1_000_000_000n }, CAP, env),
    "a gas limit over the bound": chainMod.capPlan({ ...base, gas: chainMod.GAS_LIMIT_MAX + 1n }, CAP, env),
    "a fee that is no number": chainMod.capPlan({ ...base, baseFeeWei: undefined }, CAP, env),
  };
  ok(Object.values(refusals).every((r) => r.ok === false && typeof r.note === "string" && !r.plan), `a plan is refused for ${Object.keys(refusals).join(", ")}`);
  // Whatever the estimate said, the signed limits cannot pay more than the cap for execution plus the reserve.
  let worstWei = 0n;
  for (const baseFeeWei of [1n, 1000n, 5_000_000n, 40_000_000n, 60_000_000n]) for (const dataFeeWei of [0n, 1n, 10_000_000_000n, 400_000_000_000n, 900_000_000_000n]) for (const gas of [21_000n, 27_600n, 60_000n]) {
    const r = chainMod.capPlan({ nonce: 1, gas, baseFeeWei, tipWei: 1_000_000n, dataFeeWei }, CAP, env);
    if (r.ok) { const w = r.plan.gas * r.plan.maxFeePerGas + r.plan.dataReserveWei; if (w > worstWei) worstWei = w; }
  }
  ok(worstWei > 0n && worstWei <= capWei, "across low and high base fees, data fees and gas, no accepted plan can pay more than the cap");

  ok(chainMod.planWithinCap(fine.plan) && !chainMod.planWithinCap({ ...fine.plan, maxFeePerGas: fine.plan.maxFeePerGas * 100n }) && !chainMod.planWithinCap({ ...fine.plan, dataReserveWei: undefined }) && !chainMod.planWithinCap({ ...fine.plan, gas: chainMod.GAS_LIMIT_MAX + 1n }), "the last check before signing refuses a plan over its cap, one with no data fee reserve and one over the gas bound");
}

// ---------------------------------------------------------------- the daily job (a fake node and a fake production; nothing is sent)
{
  const job = await import("./receipt-log-publish-job.js");
  const { writeFileSync, existsSync, readdirSync } = await import("node:fs");
  const { parseTransaction, recoverTransactionAddress } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const data = mkdtempSync(join(tmpdir(), "a402-receipt-log-data-"));
  const now = at("2026-11-10", "03:00:00");
  const rootOf = (d) => hex(sha(`root of ${d}`));
  const sealedDays = new Set(["2026-11-08", "2026-11-09"]);
  let logOn = true, served = (d) => ({ day: d, root: rootOf(d), commitment: T.commitmentText(d, rootOf(d)), published: [], entry: pub.repositoryEntry({ day: d, root: rootOf(d) }).text });
  const asked = [];
  let statusAnswer = "ok";
  const production = async (url) => {
    asked.push(url);
    const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
    if (!logOn) return res(404, { error: "not found" });
    if (url.endsWith("/api/receipt-log")) return res(200, { document: "agent402-receipt-log", days: [] });
    if (url.endsWith("/api/gateway-status")) return statusAnswer === null ? res(503, {}) : res(200, { receiptLog: { status: statusAnswer, sealedThrough: "2026-11-09" } });
    const d = url.split("/").pop();
    return sealedDays.has(d) ? res(200, served(d)) : res(404, { error: "No closed day with that date is in the log." });
  };
  // Everything the job prints, summarizes or writes as a step output is public (a public repository's run
  // logs are): every line of every scenario below is kept here and read at the end of this block.
  const PUBLIC = [];
  const lines = { push(l) { PUBLIC.push(String(l)); return Array.prototype.push.call(this.all, l); }, all: [], some(f) { return this.all.some(f); }, join(x) { return this.all.join(x); }, set length(n) { this.all.length = n; } };
  const say = (r) => { PUBLIC.push(job.signSummary(r), JSON.stringify(job.signOutputs(r))); return r; };
  const saySent = (r) => { for (const x of r) PUBLIC.push(job.sendSummary(x)); PUBLIC.push(JSON.stringify(job.sendOutputs(r))); return r; };
  const run = (extra = {}) => job.runEntry({ dir: data, base: "https://seller.example", now, fetchImpl: production, log: (l) => lines.push(l), ...extra });
  logOn = false;
  const off = await run();
  logOn = true;
  ok(off.off === true && off.wrote.length === 0 && !existsSync(join(data, "receipt-log")), "while the log is off in production the job writes nothing");
  const first = await run();
  const file = (d) => join(data, "receipt-log", d.slice(0, 4), `${d}.json`);
  const entryText = readFileSync(file("2026-11-09"), "utf8");
  ok(first.wrote.join(",") === "2026-11-08,2026-11-09" && first.waiting.length === 5 && first.refused.length === 0 && JSON.stringify(Object.keys(JSON.parse(entryText))) === JSON.stringify(["format", "day", "root", "commitment"]) && JSON.parse(entryText).commitment === `agent402-receipt-log:v1:2026-11-09:${rootOf("2026-11-09")}` && sw.repoEntryPath("2026-11-09") === "receipt-log/2026/2026-11-09.json" && asked.every((u) => urlMatches(u, "seller.example", "/api/receipt-log", { scheme: "https" }) || urlMatches(u, "seller.example", "/api/gateway-status", { scheme: "https" })), "the job writes one file a day for each sealed day it reads from the public path, at receipt-log/<year>/<day>.json, with the day, the root and the published text and no count");
  {
    // The server's own word says a finished day is not sealed: the job says so and its run fails, which opens the alert.
    statusAnswer = "behind";
    const late = await run();
    statusAnswer = null;
    const unread = await run();
    statusAnswer = "ok";
    ok(first.behind === false && late.behind === true && late.refused.length === 0 && lines.some((l) => /^BEHIND/.test(l)) && unread.behind === false && /r\.refused\.length \|\| r\.behind \? 1 : 0/.test(readFileSync(new URL("./receipt-log-publish-job.js", import.meta.url), "utf8")), "when production says its log is behind the job reports it and its run fails; a status it cannot read is not taken as behind");
  }
  const again = await run();
  ok(again.wrote.length === 0 && again.kept.join(",") === "2026-11-08,2026-11-09" && readFileSync(file("2026-11-09"), "utf8") === entryText, "a second run writes nothing: the entries are already there and say the same");
  const realServed = served;
  served = (d) => ({ ...realServed(d), root: hex(sha("another root")), commitment: T.commitmentText(d, hex(sha("another root"))), entry: undefined });
  const changed = await run();
  served = (d) => ({ ...realServed(d), commitment: `agent402-receipt-log:v1:2026-01-01:${rootOf(d)}` });
  sealedDays.add("2026-11-07");
  const badShape = await run();
  served = realServed;
  sealedDays.delete("2026-11-07");
  ok(changed.refused.length === 2 && changed.wrote.length === 0 && readFileSync(file("2026-11-09"), "utf8") === entryText && badShape.refused.some((r) => r.day === "2026-11-07") && !existsSync(file("2026-11-07")), "the job refuses to change an existing day's entry when production names another root, and writes no entry from an answer whose shape is not a sealed day");

  // The chain steps against a fake node.
  const pk = `0x${randomBytes(32).toString("hex")}`;
  const address = privateKeyToAccount(pk).address;
  const fakeNode = (over = {}) => {
    const c = { calls: [], sent: [], mined: new Map(), nonce: 5, pendingNonce: 5, balance: 10n ** 15n, baseFee: 9_000_000n, tip: 1_000_000n, dataFee: 61_000_000_000n, gasEstimate: 23_000n, landOnSend: true, paid: { gasUsed: 22_000n, effectiveGasPrice: 10_000_000n, l1Fee: 61_000_000_000n }, ...over,
      async getBalance() { c.calls.push("balance"); return c.balance; },
      async getTransactionCount({ blockTag }) { c.calls.push(`nonce:${blockTag}`); return blockTag === "pending" ? c.pendingNonce : c.nonce; },
      async estimateGas() { c.calls.push("estimateGas"); return c.gasEstimate; },
      async getBlock() { c.calls.push("block"); return { baseFeePerGas: c.baseFee }; },
      async estimateMaxPriorityFeePerGas() { return c.tip; },
      async readContract(a) { c.calls.push(`read:${a.functionName}:${a.address}`); if (c.dataFee === null) throw new Error("no such contract"); return c.dataFee; },
      async getTransactionReceipt({ hash }) { const r = c.mined.get(hash); if (!r) throw new Error("Transaction receipt with hash could not be found"); return r; },
      async request({ method, params }) { c.calls.push(method); if (method !== "eth_sendRawTransaction") throw new Error("unexpected"); c.sent.push(params[0]); if (c.landOnSend) { const { keccak256 } = await import("viem"); c.mined.set(keccak256(params[0]), { status: "success", blockNumber: 77n, ...c.paid }); c.nonce++; c.pendingNonce = c.nonce; } return "0x"; },
    };
    return c;
  };
  const capWei = 2_000_000_000_000n;
  const sign = async (client, extra = {}) => say(await job.runChainSign({ dir: data, key: pk, client, env: {}, now, log: (l) => lines.push(l), ...extra }));
  const send = async (client, extra = {}) => saySent(await job.runChainSend({ dir: data, client, env: {}, now, waitMs: 40, pollMs: 5, log: (l) => lines.push(l), ...extra }));
  const recFile = (d) => join(data, "receipt-log", d.slice(0, 4), `${d}.chain.json`);
  {
    lines.length = 0;
    const low = fakeNode({ balance: 1000n });
    const r = await sign(low);
    const dear = fakeNode({ dataFee: 1_500_000_000_000n });
    const r2 = await sign(dear);
    const none = fakeNode({ dataFee: null });
    const r3 = await sign(none);
    const gasHigh = fakeNode({ baseFee: 1_000_000_000n });
    const r4 = await sign(gasHigh);
    const waiting = fakeNode({ pendingNonce: 6 });
    const r5 = await sign(waiting);
    const noKey = await sign(fakeNode(), { key: "" });
    ok(r.state === "low_balance" && r.address === address && r2.state === "refused" && /data fee/.test(r2.note) && r3.state === "refused" && /data fee/.test(r3.note) && r4.state === "refused" && r5.state === "refused" && /waiting/.test(r5.note) && noKey.state === "refused" && !existsSync(recFile("2026-11-08")) && [low, dear, none, gasHigh, waiting].every((c) => c.sent.length === 0) && /cap/.test(r2.note) && [r, r2, r3, r4, r5, noKey].every((x) => job.signSummary(x) === "Nothing was signed on this run. See the operator notes." && job.signOutputs(x).state === "review") && lines.all.length > 0 && lines.all.every((l) => l === "Nothing was signed on this run. See the operator notes."),
      "below the balance floor, with a data fee that puts the estimate over the cap, with no data fee from the chain, with a base fee the cap cannot pay, or while the wallet has a transaction waiting, nothing is signed, nothing is sent, the caller gets the reason, and the public line says only that nothing was signed");
  }
  const node = fakeNode();
  lines.length = 0;
  const signed = await sign(node);
  const rec = JSON.parse(readFileSync(recFile("2026-11-08"), "utf8"));
  const tx = parseTransaction(rec.raw);
  const from = await recoverTransactionAddress({ serializedTransaction: rec.raw });
  ok(signed.state === "signed" && signed.day === "2026-11-08" && node.sent.length === 0 && !node.calls.includes("eth_sendRawTransaction") && node.calls.some((c) => c === `read:getL1Fee:${job.FEE_ORACLE}`) && from === address && rec.from === address && tx.to.toLowerCase() === address.toLowerCase() && (tx.value ?? 0n) === 0n && tx.chainId === 8453 && tx.nonce === 5 && tx.gas === 27_600n && tx.gas * tx.maxFeePerGas + 2n * 61_000_000_000n <= capWei && tx.maxPriorityFeePerGas <= tx.maxFeePerGas && Buffer.from(tx.data.slice(2), "hex").toString("utf8") === `agent402-receipt-log:v1:2026-11-08:${rootOf("2026-11-08")}` && rec.maxFeeUsd <= 0.01,
    "the signing step reads the data fee from the chain's fee contract and signs one zero-value transaction from the wallet to itself, whose own limits hold gas times fee plus twice the data fee under the cap, carrying the day and root and no count; it sends nothing");
  ok(!JSON.stringify(rec).includes(pk.slice(2)) && !lines.join("\n").includes(pk.slice(2)) && !lines.join("\n").includes(pk) && !lines.join("\n").toLowerCase().includes(address.slice(2).toLowerCase()) && lines.some((l) => l === "2026-11-08: one transaction signed and recorded; nothing sent yet."), "the record names the address and never the key, and the lines the job wrote name neither");
  const early = await sign(node);
  const sent1 = await send(node);
  const second = await sign(node);
  ok(early.state === "refused" && /sent first/.test(early.note) && second.state === "signed" && second.day === "2026-11-09" && JSON.parse(readFileSync(recFile("2026-11-08"), "utf8")).transaction === rec.transaction && JSON.parse(readFileSync(recFile("2026-11-09"), "utf8")).nonce === 6, "a day with a record is never signed again, and the next day is signed only after the first day's transaction is in a block, with the next nonce");
  // Sending: the same bytes, once; a run that died after sending changes nothing.
  const sent2 = await send(node);
  const sent3 = await send(node);
  ok(sent1.length === 1 && sent1[0].state === "published" && node.sent[0] === rec.raw && sent2.filter((x) => x.state === "published").length === 2 && node.sent.length === 2 && sent3.every((x) => x.state === "published") && node.sent.length === 2 && sent2.every((x) => x.overCap === false && x.feeUsd < 0.01), "the sending step sends each recorded transaction's own bytes once, and a later run, finding them in a block, sends nothing");
  {
    // A record whose transaction was sent but is not in a block yet, then one whose nonce was used by another transaction.
    const d = mkdtempSync(join(tmpdir(), "a402-receipt-log-data2-"));
    sealedDays.clear(); sealedDays.add("2026-11-09");
    await job.runEntry({ dir: d, base: "https://seller.example", now, fetchImpl: production, log: () => {} });
    const slow = fakeNode({ landOnSend: false });
    const s = await job.runChainSign({ dir: d, key: pk, client: slow, env: {}, now, log: () => {} });
    const p1 = await job.runChainSend({ dir: d, client: slow, env: {}, now, waitMs: 20, pollMs: 5, log: () => {} });
    const p2 = await job.runChainSend({ dir: d, client: slow, env: {}, now, waitMs: 20, pollMs: 5, log: () => {} });
    const resign = await job.runChainSign({ dir: d, key: pk, client: slow, env: {}, now, log: () => {} });
    slow.nonce = 6; slow.pendingNonce = 6;
    const gone = await job.runChainSend({ dir: d, client: slow, env: {}, now, waitMs: 20, pollMs: 5, log: () => {} });
    const after = await job.runChainSign({ dir: d, key: pk, client: slow, env: {}, now, log: () => {} });
    ok(s.state === "signed" && p1[0].state === "pending" && p2[0].state === "pending" && slow.sent.length === 2 && slow.sent[0] === slow.sent[1] && resign.state === "nothing" && gone[0].state === "gone" && slow.sent.length === 2 && after.state === "nothing", "a transaction not yet in a block is sent again as the same bytes and never signed again; once the wallet's nonce has passed it, it is reported gone and nothing is signed for that day again");
  }
  {
    // The bill came in over the cap all the same: said loudly, and nothing more is signed until an operator has looked.
    const d = mkdtempSync(join(tmpdir(), "a402-receipt-log-data3-"));
    sealedDays.clear(); sealedDays.add("2026-11-08"); sealedDays.add("2026-11-09");
    await job.runEntry({ dir: d, base: "https://seller.example", now, fetchImpl: production, log: () => {} });
    const dear = fakeNode({ paid: { gasUsed: 22_000n, effectiveGasPrice: 10_000_000n, l1Fee: 2_500_000_000_000n } });
    const out = [];
    say(await job.runChainSign({ dir: d, key: pk, client: dear, env: {}, now, log: (l) => out.push(l) }));
    const sentOver = saySent(await job.runChainSend({ dir: d, client: dear, env: {}, now, waitMs: 20, pollMs: 5, log: (l) => out.push(l) }));
    const next = say(await job.runChainSign({ dir: d, key: pk, client: dear, env: {}, now, log: (l) => out.push(l) }));
    const tx0 = JSON.parse(readFileSync(join(d, "receipt-log/2026/2026-11-08.chain.json"), "utf8")).transaction;
    ok(sentOver[0].overCap === true && job.sendOutputs(sentOver).review === true && job.sendSummary(sentOver[0]) === "2026-11-08: on the chain." && next.state === "stopped" && /cost more than the cap/.test(next.note) && dear.sent.length === 1, "a transaction that still cost more than the cap is reported, and the next signing step is stopped");
    // The stop does not lapse: weeks and months later, with new days waiting, nothing is signed until a person clears it.
    const later = [];
    for (const [i, days] of [[1, 8], [2, 40], [3, 400]]) {
      const when = now + days * DAY_MS;
      sealedDays.clear(); for (let k = 1; k <= 3; k++) sealedDays.add(T.utcDayOf(when - k * DAY_MS));
      await job.runEntry({ dir: d, base: "https://seller.example", now: when, fetchImpl: production, log: () => {} });
      later.push(await job.runChainSign({ dir: d, key: pk, client: dear, env: {}, now: when, log: (l) => out.push(l) }));
      void i;
    }
    const when = now + 400 * DAY_MS;
    const wrongAck = await job.runChainSign({ dir: d, key: pk, client: dear, env: { RECEIPT_LOG_CHAIN_ACK: `0x${"1".repeat(64)}` }, now: when, log: () => {} });
    const ackPath = job.chainAckPath("2026-11-08");
    writeFileSync(join(d, ackPath), JSON.stringify({ day: "2026-11-09", transaction: tx0 }));
    const wrongFile = await job.runChainSign({ dir: d, key: pk, client: dear, env: {}, now: when, log: () => {} });
    const summary = job.signSummary(later[2]);
    ok(later.every((r) => r.state === "stopped" && r.stop.day === "2026-11-08" && r.stop.transaction === tx0) && dear.sent.length === 1 && wrongAck.state === "stopped" && wrongFile.state === "stopped" && ackPath === "receipt-log/2026/2026-11-08.chain.ack.json"
      && summary === "Signing is paused. See the operator notes." && job.signOutputs(later[2]).state === "review" && out.filter((l) => /paused/.test(l)).every((l) => l === "Signing is paused. See the operator notes.") && out.some((l) => /paused/.test(l)) && later[2].stop.ackPath === ackPath,
      "an over-cap stop stays stopped 8, 40 and 400 days later, an acknowledgement of another transaction or another day does not clear it, and the job's summary reads only that signing is paused");
    for (const line of out) PUBLIC.push(line);
    writeFileSync(join(d, ackPath), JSON.stringify({ day: "2026-11-08", transaction: tx0 }));
    const byFile = await job.runChainSign({ dir: d, key: pk, client: fakeNode(), env: {}, now: when, log: () => {} });
    const d2 = mkdtempSync(join(tmpdir(), "a402-receipt-log-data3b-"));
    cpSync(d, d2, { recursive: true }); rmSync(join(d2, ackPath)); rmSync(join(d2, job.chainRecordPathOf(byFile.day)));
    const dear2 = fakeNode(); dear2.mined.set(tx0, { status: "success", blockNumber: 77n, gasUsed: 22_000n, effectiveGasPrice: 10_000_000n, l1Fee: 2_500_000_000_000n });
    const still = await job.runChainSign({ dir: d2, key: pk, client: dear2, env: {}, now: when, log: () => {} });
    const acked = await job.runChainSign({ dir: d2, key: pk, client: dear2, env: { RECEIPT_LOG_CHAIN_ACK: tx0.toUpperCase().replace("0X", "0x") }, now: when, log: () => {} });
    ok(byFile.state === "signed" && still.state === "stopped" && acked.state === "signed", "a committed acknowledgement file naming that day and transaction clears the stop, and so does the repository variable naming the transaction");
  }
  {
    // At most three signed in one UTC day.
    const d = mkdtempSync(join(tmpdir(), "a402-receipt-log-data4-"));
    sealedDays.clear(); for (const x of ["2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09"]) sealedDays.add(x);
    await job.runEntry({ dir: d, base: "https://seller.example", now, fetchImpl: production, log: () => {} });
    const c = fakeNode();
    const states = [];
    for (let i = 0; i < 5; i++) { states.push((await job.runChainSign({ dir: d, key: pk, client: c, env: {}, now, log: () => {} })).state); await job.runChainSend({ dir: d, client: c, env: {}, now, waitMs: 20, pollMs: 5, log: () => {} }); }
    const nextDay = (await job.runChainSign({ dir: d, key: pk, client: c, env: {}, now: now + DAY_MS, log: () => {} })).state;
    ok(states.join(",") === "signed,signed,signed,refused,refused" && c.sent.length === 3 && nextDay === "signed" && job.MAX_SIGNS_PER_UTC_DAY === 3, "at most three transactions are signed in one UTC day, whatever the backlog; the rest wait for a later day");
    // The day's fee cap: the fee limits of everything signed in one UTC day add up to no more than it.
    const recs = ["2026-11-05", "2026-11-06", "2026-11-07"].map((x) => JSON.parse(readFileSync(join(d, job.chainRecordPathOf(x)), "utf8")));
    const sum = recs.reduce((a, r) => a + r.maxFeeUsd, 0);
    ok(job.DEFAULT_DAY_MAX_USD === job.MAX_SIGNS_PER_UTC_DAY * job.DEFAULT_TX_MAX_USD && recs.every((r) => r.maxFeeUsd <= job.DEFAULT_TX_MAX_USD) && sum <= job.DEFAULT_DAY_MAX_USD, `a catch-up of three in one day stays inside the day's fee cap at each one's own limit ($${sum.toFixed(6)} of $${job.DEFAULT_DAY_MAX_USD})`);
    const d5 = mkdtempSync(join(tmpdir(), "a402-receipt-log-data5-"));
    await job.runEntry({ dir: d5, base: "https://seller.example", now, fetchImpl: production, log: () => {} });
    // (A transaction's own fee limit is far under its cap at these fees, so the day cap is set to one and a half of that limit.)
    const c5 = fakeNode(), tight = { RECEIPT_LOG_DAY_MAX_USD: String(recs[0].maxFeeUsd * 1.5) }, notes = [];
    const s5 = [];
    for (let i = 0; i < 3; i++) { const r = say(await job.runChainSign({ dir: d5, key: pk, client: c5, env: tight, now, log: (l) => PUBLIC.push(l) })); s5.push(r.state); if (r.note) notes.push(r.note); await job.runChainSend({ dir: d5, client: c5, env: tight, now, waitMs: 20, pollMs: 5, log: () => {} }); }
    // A single cap set above the day cap is held to the day cap.
    const d6 = mkdtempSync(join(tmpdir(), "a402-receipt-log-data6-"));
    await job.runEntry({ dir: d6, base: "https://seller.example", now, fetchImpl: production, log: () => {} });
    const wide = await job.runChainSign({ dir: d6, key: pk, client: fakeNode(), env: { RECEIPT_LOG_TX_MAX_USD: "0.5", RECEIPT_LOG_DAY_MAX_USD: "0.02" }, now, log: () => {} });
    ok(s5.join(",") === "signed,refused,refused" && c5.sent.length === 1 && notes.some((l) => /day's fee cap/.test(l)) && wide.state === "signed" && wide.record.maxFeeUsd <= 0.02, "with a smaller day cap the second transaction of the day is refused before signing, and a single cap set above the day cap is held to the day cap");
  }
  {
    // PUBLIC OUTPUT. Nothing the job printed, summarized or wrote as a step output, in any scenario above (low
    // balance, each refusal, signed, sent, waiting, gone, over the cap, stopped, the daily limits), holds an
    // address, a transaction id, a balance, a fee or a cap.
    const d = mkdtempSync(join(tmpdir(), "a402-receipt-log-data7-"));
    sealedDays.clear(); sealedDays.add("2026-11-08");
    await job.runEntry({ dir: d, base: "https://seller.example", now, fetchImpl: production, log: (l) => PUBLIC.push(l) });
    const stuck = fakeNode({ landOnSend: false });
    say(await job.runChainSign({ dir: d, key: pk, client: stuck, env: {}, now, log: (l) => PUBLIC.push(l) }));
    saySent(await job.runChainSend({ dir: d, client: stuck, env: {}, now, waitMs: 10, pollMs: 5, log: (l) => PUBLIC.push(l) }));
    say(await job.runChainSign({ dir: d, key: pk, client: stuck, env: {}, now, log: (l) => PUBLIC.push(l) }));
    stuck.nonce = 9; stuck.pendingNonce = 9;
    saySent(await job.runChainSend({ dir: d, client: stuck, env: {}, now, waitMs: 10, pollMs: 5, log: (l) => PUBLIC.push(l) }));
    const all = PUBLIC.join("\n");
    const bad = PUBLIC.filter((l) => /0x[0-9a-fA-F]{8,}|\$\s?\d|\b\d+(\.\d+)?\s?(wei|gwei|eth|usd)\b|balance|floor|\bfee|\bcap\b|over cap|\blow\b|nonce|wallet|burner|block \d/i.test(l));
    const kinds = new Set(PUBLIC.filter((l) => !l.startsWith("{")).map((l) => l.replace(/\d{4}-\d{2}-\d{2}/g, "<day>").replace(/receipt-log\/\d{4}\//, "receipt-log/<year>/")));
    ok(PUBLIC.length > 60 && bad.length === 0 && !all.toLowerCase().includes(address.slice(2).toLowerCase()) && ["Signing is paused. See the operator notes.", "Nothing was signed on this run. See the operator notes.", "<day>: one transaction signed and recorded; nothing sent yet.", "<day>: on the chain.", "<day>: sent, not in a block yet.", "<day>: not on the chain; the repository entry is this day's publication.", "No day needs a transaction."].every((k) => kinds.has(k)),
      `nothing the job prints, summarizes or writes as a step output holds an address, a transaction id, a balance, a fee or a cap, in any outcome (${PUBLIC.length} lines of ${kinds.size} kinds${bad.length ? `; found: ${bad.slice(0, 3).join(" | ")}` : ""})`);
    const src = read("./receipt-log-publish-job.js");
    const wfText = read("../.github/workflows/receipt-log-publish.yml");
    ok(!/--detail/.test(wfText) && /--detail/.test(src) && !/console\.error\(`receipt-log-publish-job: \$\{short\(e\)\}`\)/.test(src) && !/low_balance|over_cap|LOW BALANCE|OVER CAP|balance floor|below the balance|cost more than/.test(wfText.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n")),
      "the workflow never asks the job for its detail, a failed chain step prints no error text of the node, and no step of the workflow carries a low-balance or over-cap state in its outputs, its environment or its log lines");
  }
  // The checker reads the root from both places and compares them.
  {
    const entries = new Map([[`https://data.example/receipt-log/2026/2026-11-08.json`, readFileSync(file("2026-11-08"), "utf8")], [`https://data.example/receipt-log/2026/2026-11-08.chain.json`, readFileSync(recFile("2026-11-08"), "utf8")], [`https://data.example/receipt-log/2026/2026-11-09.json`, readFileSync(file("2026-11-09"), "utf8")]]);
    let chainText = `agent402-receipt-log:v1:2026-11-08:${rootOf("2026-11-08")}`;
    const fetchBoth = async (url, init) => {
      if (url === "https://node.example") {
        const { method } = JSON.parse(init.body);
        const result = method === "eth_getTransactionByHash" ? { from: address, to: address, input: `0x${Buffer.from(chainText).toString("hex")}` } : method === "eth_getTransactionReceipt" ? { status: "0x1", blockNumber: "0x4d" } : "0x2105";
        return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
      }
      const body = entries.get(url);
      return body ? { ok: true, status: 200, json: async () => JSON.parse(body) } : { ok: false, status: 404, json: async () => ({}) };
    };
    const both = await pkg.readRoot({ day: "2026-11-08", rpcUrl: "https://node.example", entriesUrl: "https://data.example/receipt-log", fetchImpl: fetchBoth });
    const repoOnly = await pkg.readRoot({ day: "2026-11-09", rpcUrl: "https://node.example", entriesUrl: "https://data.example/receipt-log", fetchImpl: fetchBoth });
    const noNode = await pkg.readRoot({ day: "2026-11-08", entriesUrl: "https://data.example/receipt-log", fetchImpl: fetchBoth });
    chainText = `agent402-receipt-log:v1:2026-11-08:${hex(sha("a different root"))}`;
    let disagreed = false;
    try { await pkg.readRoot({ day: "2026-11-08", rpcUrl: "https://node.example", entriesUrl: "https://data.example/receipt-log", fetchImpl: fetchBoth }); } catch (e) { disagreed = /different roots/.test(e.message); }
    let late = false;
    // Read two days after the day asked for, on the checker's own clock: at the real clock the day is over 400 days old from 2027-12-16, and the checker then says the log may not have been running.
    try { await pkg.readRoot({ day: "2026-11-10", entriesUrl: "https://data.example/receipt-log", fetchImpl: fetchBoth, now: Date.parse("2026-11-12T00:00:00Z") }); } catch (e) { late = /no entry for that day yet/.test(e.message); }
    ok(both.root === rootOf("2026-11-08") && both.chain.root === both.root && both.chain.block === 77 && both.repository.root === both.root && repoOnly.chain === null && /no chain record/.test(repoOnly.chainNote) && noNode.chain === null && disagreed && late && !("count" in both), "the checker reads a day's root from the repository entry and from the chain and compares them, says when a day has no chain record or its entry is not there yet, and refuses when the two places disagree");
  }
  const busyJob = await import("./receipt-log-burner-busy.js");
  // The burner is shared: before signing and again before sending, the job looks for any other run that signs with it and yields.
  {
    const wfDir = new URL("../.github/workflows/", import.meta.url);
    const users = readdirSync(wfDir).filter((f) => f.endsWith(".yml") && f !== "receipt-log-publish.yml" && /secrets\.BURNER_KEY/.test(readFileSync(new URL(f, wfDir), "utf8"))).sort();
    ok(users.length >= 20 && JSON.stringify([...busyJob.BURNER_WORKFLOWS].sort()) === JSON.stringify(users), `the job's list of workflows that sign with the burner is every workflow that takes the key, and no other (${users.length})`);
    const asked = [];
    let runs = {}, failOn = null;
    const gh = async (url, init) => {
      asked.push([url, init?.headers?.authorization || ""]);
      const status = new URL(url).searchParams.get("status");
      if (failOn === status) return { ok: false, status: 502, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ workflow_runs: runs[status] || [] }) };
    };
    const busy = (extra = {}) => busyJob.runBurnerBusy({ repo: "owner/repo", token: "t0ken", selfRunId: "77", fetchImpl: gh, log: () => {}, ...extra });
    const free = await busy();
    runs = { in_progress: [{ id: 77, path: ".github/workflows/receipt-log-publish.yml" }, { id: 5, path: ".github/workflows/ci.yml" }] };
    const own = await busy();
    runs = { queued: [{ id: 9, path: ".github/workflows/bazaar-keepalive.yml" }] };
    const queued = await busy();
    runs = { waiting: [{ id: 10, path: ".github/workflows/paid-canary.yml@refs/heads/main" }] };
    const waiting = await busy();
    runs = { in_progress: [{ id: 11, path: ".github/workflows/receipt-log-publish.yml" }] };
    const sibling = await busy();
    runs = {}; failOn = "pending";
    const unreadable = await busy();
    failOn = null;
    runs = { in_progress: [{ id: 12, path: ".github/workflows/refund.yml" }] };
    let polls = 0;
    const waited = await busyJob.runBurnerBusy({ repo: "owner/repo", token: "t0ken", selfRunId: "77", fetchImpl: async (u, i) => { if (new URL(u).searchParams.get("status") === "in_progress" && ++polls >= 3) runs = {}; return gh(u, i); }, waitMs: 2_000, pollMs: 5, log: () => {} });
    ok(free.busy === false && own.busy === false && queued.busy === true && queued.by.includes("bazaar-keepalive.yml") && waiting.busy === true && waiting.by.includes("paid-canary.yml") && sibling.busy === true && unreadable.busy === true && waited.busy === false && polls >= 3
      && asked.every(([u, a]) => urlMatches(u, "api.github.com", "/repos/owner/repo/actions/runs", { scheme: "https" }) && a === "Bearer t0ken") && ["queued", "in_progress", "waiting", "pending", "requested"].every((st) => asked.some(([u]) => new URL(u).searchParams.get("status") === st)),
      "the busy check reads every run that is queued, waiting or running: another burner workflow or another run of this job means busy, this run itself and other workflows do not, and a list it cannot read counts as busy");
  }
  // The workflow: the key in one step, the right switches, groups and pins.
  {
    const wf = read("../.github/workflows/receipt-log-publish.yml");
    const keySteps = wf.split(/\n      - /).filter((st) => /secrets\.BURNER_KEY/.test(st));
    const uses = [...wf.matchAll(/uses: ([^\s]+)/g)].map((m) => m[1]);
    const jobOf = (name) => wf.slice(wf.indexOf(`\n  ${name}:`), (() => { const m = /\n  [a-z]+:\n/g; m.lastIndex = wf.indexOf(`\n  ${name}:`) + 4; const n = m.exec(wf); return n ? n.index : wf.length; })());
    ok(keySteps.length === 1 && /chain-sign/.test(keySteps[0]) && /add-mask/.test(keySteps[0]) && !/chain-send|git push/.test(keySteps[0]) && !/secrets\.BURNER_KEY/.test(jobOf("send")) && !/secrets\.BURNER_KEY/.test(jobOf("record")) && !/contents: write/.test(jobOf("sign")) && !/contents: write/.test(jobOf("send")), "in the workflow the burner key is in scope of the one step that signs, which sends and pushes nothing; the pushing job holds no key and the signing and sending jobs cannot write to the repository");
    ok(uses.length >= 4 && uses.every((u) => /@[0-9a-f]{40}$/.test(u)) && /^permissions:\n  contents: read$/m.test(wf) && /vars\.RECEIPT_LOG_ONCHAIN == 'on'/.test(jobOf("busy")) && !/^\s+group: bazaar-keepalive\s*$/m.test(wf) && !/cancel-in-progress: true/.test(wf) && /receipt-log-data/.test(jobOf("entry")) && !/origin main|HEAD:main/.test(wf), "every action is pinned to a commit, the default permission is read, the on-chain jobs run only with the repository variable on and in the burner's group with no cancel, and entries are pushed to the data branch, never to main");
    {
      // Never a place in the shared group without a fresh look: each of the two jobs that touch the burner has its own
      // check as the job right before it, takes the shared group only when that check found nothing, and does nothing otherwise.
      const held = (name, need) => new RegExp(`group: \\$\\{\\{ needs\\.${need}\\.outputs\\.busy == 'false' && 'bazaar-keepalive' \\|\\| format\\('receipt-log-held-\\{0\\}', github\\.run_id\\) \\}\\}`).test(jobOf(name));
      const sendJob = jobOf("send"), signJob = jobOf("sign"), b1 = jobOf("busy"), b2 = jobOf("busysend");
      ok(held("sign", "busy") && held("send", "busysend") && /needs: busy\n/.test(signJob) && /needs\.busy\.outputs\.busy == 'false'/.test(signJob) && /needs: \[busysend/.test(sendJob) && /needs\.busysend\.outputs\.busy == 'false'/.test(sendJob)
        && /needs: \[sign, record\]/.test(b2) && /burner-busy/.test(b1) && /burner-busy/.test(b2) && /--wait-minutes 0\b/.test(b2) && /actions: read/.test(b1) && /actions: read/.test(b2) && !/secrets\./.test(b1 + b2) && !/GH_TOKEN|github\.token/.test(signJob + sendJob + read("./receipt-log-publish-job.js")) && !/BURNER_KEY|node:child_process|from "viem/.test(read("./receipt-log-burner-busy.js"))
        && /yield|next run/.test(b2) && /RECEIPT_LOG_DAY_MAX_USD/.test(signJob) && /GITHUB_STEP_SUMMARY|chain-sign/.test(signJob),
        "the signing job and the sending job each have a fresh busy check right before them and take the shared group only when it found nothing; a busy burner means the send is left for the next run; the script that signs holds no GitHub token and the one that holds a token sees no key");
    }
    const cronHours = [...wf.matchAll(/cron: "(\d+) (\d+) \* \* \*"/g)].length;
    const copy = [page.RECEIPT_LOG_COPY.lead, page.RECEIPT_LOG_COPY.where, page.RECEIPT_LOG_COPY.what, page.RECEIPT_LOG_COPY.save, ...page.howToCheck({ baseUrl: "https://seller.example" })].join(" ");
    ok(cronHours >= 3 && /daily/.test(copy) && !/\b\d{1,2}:\d{2}\b|\bUTC at\b|\bmidnight\b|\bevery \d+ hours\b|\bwithin \w+ hours?\b/i.test(copy), "the job has several attempts a day, and the page says daily and names no hour");
  }
}

// ---------------------------------------------------------------- a day's hashes are deleted with its receipts
{
  const KEEP = receiptStore.RECEIPT_STORE_DAYS;
  const OLD = "2025-01-10", OLD2 = "2025-01-11";
  const olds = [];
  for (let i = 0; i < 9; i++) olds.push(signing.signReceipt(rec(at(OLD) + i), signer));
  const other = signing.signReceipt(rec(at(OLD2)), signer);
  await log.flushReceiptLog(at(OLD2));
  const sealedOld = await log.buildDay(OLD, { now: at("2025-01-12") });
  await log.buildDay(OLD2, { now: at("2025-01-13") });
  const saved = (await log.inclusionProof(olds[3], { now: at("2025-02-01") })).proof;
  const justInside = at(OLD) + KEEP * DAY_MS;
  const before = await log.receiptLogTick({ now: justInside, maxSeal: 0 });
  const stillThere = (await store.leavesOf(OLD)).length;
  // Bounded: a pass deletes at most the number of rows it is given.
  const part = await store.expireDayPass(OLD, 4, justInside + 2 * DAY_MS);
  const partAgain = await store.expireDayPass(OLD, 4, justInside + 2 * DAY_MS);
  const midRow = await store.getDay(OLD);
  {
    // Part-way through the deletion every holder of that day gets the same answer as after it:
    // whichever of its leaves and level rows happen to be left, and whatever clock the asking process reads.
    const mid = [];
    for (const j of olds) for (const when of [justInside + 2 * DAY_MS, at("2025-02-01")]) {
      try { mid.push((await log.inclusionProof(j, { now: when })).status); } catch (e) { mid.push(`threw: ${e.message}`); }
    }
    ok(mid.length === 18 && mid.every((x) => x === "expired") && midRow.expiringAt !== null, `from the moment a day's deletion starts every proof request for it is answered as no longer kept, not as an error (${[...new Set(mid)].join(", ")})`);
  }
  const tick = await log.receiptLogTick({ now: justInside + 2 * DAY_MS, maxSeal: 0 });
  const tick2 = await log.receiptLogTick({ now: justInside + 2 * DAY_MS, maxSeal: 0 });
  const row = await store.getDay(OLD);
  const levelsLeft = (await store.levelChunksOf(OLD, T.proofChunkKeys(saved.index))).length;
  ok(saved && before.expired.length === 0 && stillThere === 9 && part.leaves === 4 && part.done === false && partAgain.leaves === 4 && midRow.expiredAt === null && tick.expired.includes(OLD) && tick.expired.includes(OLD2) && tick2.expired.length === 0 && (await store.leavesOf(OLD)).length === 0 && levelsLeft === 0 && row.status === "sealed" && row.root === sealedOld.root && row.expiredAt !== null && (await leafDay(other)) === null,
    `a sealed day's hashes and stored levels are deleted once the day is older than the receipts' own keeping period (${KEEP} days), a bounded number a pass, and a second pass finds nothing; the day's row and root stay`);
  const gone = await log.inclusionProof(olds[3], { now: justInside + 2 * DAY_MS });
  const never = signing.signReceipt.call(null, rec(at("2025-01-10")), signing.loadReceiptKeys({ RECEIPT_SIGNING_KEY: pemB64(CUR.privateKey), RECEIPT_SIGNING_KEY_ID: "cur" }).signer);
  ok(gone.status === "expired" && gone.day === OLD && !("proof" in gone) && /no longer keep/.test(page.RECEIPT_LOG_ERRORS.expired) && /saved/.test(page.RECEIPT_LOG_ERRORS.expired) && /Save/.test(page.RECEIPT_LOG_ERRORS.saveIt) && /Save the proof/.test(page.RECEIPT_LOG_COPY.save) && page.RECEIPT_LOG_COPY.save.includes(String(KEEP)), "a proof asked for such a day is answered plainly: its proofs are no longer kept, and a saved proof still checks; the proof answer and the page tell the holder to save the proof");
  // The saved proof still checks, with the leaves gone and the log's store closed to the checker.
  log.__setReceiptLogStoreForTest(new Proxy({}, { get: () => () => { throw new Error("the checker must not ask the log"); } }));
  const offline = pkg.verifyInclusion(olds[3], { keys: pin, proof: saved, root: sealedOld.root });
  const offlineClient = await client.verifyReceiptInclusion(olds[3], { keys: pin.keys, proof: saved, commitment: undefined, root: sealedOld.root });
  log.__setReceiptLogStoreForTest(null);
  ok(offline.valid && offline.day === OLD && offlineClient.valid && (await log.publicDayOf(OLD)).root === sealedOld.root, "a proof saved earlier verifies against the published root with the day's hashes deleted and nothing asked of the server, and the root is still served");
}

// ---------------------------------------------------------------- the status word, and the first day
{
  const now = at(T.utcDayOf(Date.now() + 2 * DAY_MS), "06:00:00");
  // This log's first day is a fixed one in January 2025 and `now` follows the
  // clock, so the days between them grow with the calendar. A pass gives at
  // most 400 missing days a row (receiptLogTick, src/receipt-log.js): run the
  // passes that many days take and one more, never a fixed two (two stopped
  // reaching today once the gap passed about 1,200 days, early in 2028).
  const gapDays = Math.ceil((now - at((await store.dayRange()).first, "00:00:00")) / DAY_MS);
  const passes = Math.ceil(gapDays / 400) + 1;
  const ticks = [];
  for (let i = 0; i < passes; i++) ticks.push(await log.receiptLogTick({ now, maxSeal: 2000 }));
  const tick = ticks.find((x) => x.error) || ticks[0];
  const st = log.receiptLogStatus(now);
  ok(ticks.every((x) => !x.error) && ticks.at(-1).sealed.length === 0 && st.status === "ok" && st.sealedThrough === T.utcDayOf(now - DAY_MS) && st.repairBacklog === 0 && Object.keys(st).sort().join(",") === "repairBacklog,sealedThrough,status", `after the passes its ${gapDays} days take (${passes}, the last with nothing left to seal) the log's status is ok, with the last day sealed and an empty repair backlog, and nothing else${tick.error ? `: ${tick.error}` : ""}`);
  const later = log.receiptLogStatus(now + 4 * DAY_MS);
  const words = legend.STATUS_FIELD_WORDS.receiptLog?.status || [];
  ok(later.status === "behind" && ["ok", "backlog", "behind", "off", "unknown"].every((w) => words.includes(w)) && typeof legend.FIELD_WORD_LEGEND.receiptLog?.behind === "string" && typeof legend.FIELD_WORD_LEGEND.receiptLog?.backlog === "string", "a finished day left unsealed past its grace reads behind, and the status legend lists every word the log can say");
  const changelog = read("../CHANGELOG.md");
  const siteLog = read("../src/changelog.js");
  // The log's entry shipped on 2026-12-30 and stays there: no group headed
  // "2027-01-01 (Receipt log ..." may hold it, under its own title or another.
  // The one group of that day that may start with those words is named here,
  // and the entry's reviewed phrases stay in one place in each file, so a
  // later group can neither be the entry moved nor a copy of it.
  const LATER_GROUPS = ["Receipt log on a self-hosted server"];
  const laterMd = [...changelog.matchAll(/2027-01-01 \(([Rr]eceipt log[^)\n]*)/g)].map((m) => m[1]);
  const laterSite = [...siteLog.matchAll(/date: "2027-01-01",\n    title: "([Rr]eceipt log[^"\n]*)/g)].map((m) => m[1]);
  const once = (text, phrase) => text.split(phrase).length === 2;
  const PHRASES = ["receipts it signs are added, by", "one file a day, which the job does not change afterwards"];
  ok(/### 2026-12-30 \([^)]*[Rr]eceipt log[^)]*\)/.test(changelog) && /RECEIPT_LOG=on/.test(changelog) && /date: "2026-12-30",\n    title: "Receipt log/.test(siteLog) && [...laterMd, ...laterSite].every((t) => LATER_GROUPS.includes(t)) && PHRASES.every((p) => once(changelog, p) && once(siteLog, p)), `the changelog has the receipt log's entry, dated 2026-12-30, in both changelog files, and no group of 2027-01-01 headed "Receipt log" but the named one (${[...laterMd, ...laterSite].join("; ") || "none"})`);
  // The rule above refuses what it is there for, and passes the named group.
  const guard = (md) => [...md.matchAll(/2027-01-01 \(([Rr]eceipt log[^)\n]*)/g)].every((m) => LATER_GROUPS.includes(m[1]));
  ok(guard("### 2027-01-01 (Receipt log on a self-hosted server)\n") && !guard("### 2027-01-01 (Receipt log: one public root a day)\n") && !guard("### 2027-01-01 (Receipt log)\n") && !guard("### 2027-01-01 (Receipt log, a public root each day)\n") && !guard("### 2027-01-01 (Receipt log on a self-hosted server, and one public root a day)\n") && laterMd.length === laterSite.length, "control: the entry re-dated under its own title, a shorter one, a reworded one or one added to the named group's is refused");
}
{
  // A log just turned on starts at the next UTC day boundary: nothing signed earlier is logged.
  const empty = new Map(), rows = new Map();
  const fake = { receiptLogBackend: "test", dayRange: async () => ({ first: [...rows.keys()].sort()[0] ?? null, last: null }), ensureDay: async (d) => { if (!rows.has(d)) rows.set(d, "open"); }, appendLeaves: async (d, hs) => { await fake.ensureDay(d); for (const h of hs) empty.set(h, d); return { closed: false }; }, dayOfLeaf: async (h) => (empty.has(h) ? { day: empty.get(h) } : null), getDay: async () => null };
  log.__resetReceiptLogForTest();
  log.__setReceiptLogStoreForTest(fake);
  const t = at("2027-03-05", "17:00:00");
  const first = await log.beginReceiptLog(t);
  const early = signing.signReceipt.call(null, rec(t + 60_000), signer), onTime = signing.signReceipt.call(null, rec(at("2027-03-06", "00:00:00")), signer);
  log.noteReceiptSigned(early, { iat: new Date(t + 60_000).toISOString() }, t + 60_000);
  log.noteReceiptSigned(onTime, { iat: "2027-03-06T00:00:00.000Z" }, at("2027-03-06", "00:00:00"));
  await log.flushReceiptLog(at("2027-03-06", "00:00:01"));
  const again = await log.beginReceiptLog(at("2027-03-09"));
  const counts = log.receiptLogCounts();
  const earlyAnswer = await log.inclusionProof(early, { now: at("2027-03-09") });
  log.__setReceiptLogStoreForTest(null);
  log.__resetReceiptLogForTest();
  ok(first === "2027-03-06" && again === "2027-03-06" && !empty.has(hex(T.receiptHash(early))) && empty.get(hex(T.receiptHash(onTime))) === "2027-03-06" && counts.beforeStart >= 1 && earlyAnswer.status === "not_logged", "a log just turned on starts at the next UTC day: a receipt signed before that boundary is not logged and is counted, one signed at the boundary is, and a restart keeps the same first day");
}

// ---------------------------------------------------------------- the reviewed wording, word for word
{
  const c = page.RECEIPT_LOG_COPY, e = page.RECEIPT_LOG_ERRORS, steps = page.howToCheck({ baseUrl: "https://seller.example" });
  const KEEP = receiptStore.RECEIPT_STORE_DAYS;
  ok(c.description === "One public fingerprint a day of the receipts this server logged, so you can check that yours was in it."
    && c.lead === "When a paid answer comes with a signed receipt, we add its hash to that UTC day's log. A daily job publishes one short value for the day, the root. A saved proof shows that your receipt was in the set behind that root. It does not show that the answer was right, or that no receipt was left out."
    && c.what.endsWith(" A root names no one. Once published, copies of it can stay public for good.")
    && c.where.endsWith(" The job can be late, and after a long outage a day may not appear there. Some days have no transaction on Base. Until a root is published there, the one on this page is our word only.")
    && c.proof.startsWith("To get a proof, send the receipt itself. ")
    && !/same time we keep receipts/.test(c.save) && c.save.endsWith(" A proof you saved can still be checked against the published root.")
    && c.late.endsWith(" We do not add to a closed day.")
    && /the commit history records when it was added/.test(steps[3]) && !/shows when it was added/.test(steps[3])
    && steps[5] === "If two different roots were ever published for one day, rely on the earlier one. The later one is a public sign that something changed.",
    "the page says what was reviewed, word for word: description, lead, what a root is, where and when it is published, how to get and keep a proof, late receipts, and the steps");
  ok(e.pending === "This receipt's proof is not ready yet. It is ready once its UTC day is over and closed. Please try again later."
    && e.notLogged === "This receipt is not in the log. It may have been signed before the log was turned on, or our server may have missed it, for example by stopping just after signing. The receipt and its signature are still valid, and you can check them without the log."
    && e.notOurs.endsWith(" Please send the whole Agent402-Receipt value, unchanged.")
    && e.rateLimited === "Too many receipt log requests from this address. Please try again in a minute, or in an hour if you have sent many."
    && e.noDay.endsWith(" GET /api/receipt-log lists the days we have."),
    "the answers say what was reviewed, word for word: pending, not in the log, not ours, too many requests, unknown day");
  const all = [...Object.values(c), ...Object.values(e), ...steps, ...Object.values(page.HASHING_RULES)].join(" ");
  const files = ["../receipt-verify/README.md", "../client/README.md", "../CHANGELOG.md", "../src/changelog.js", "../src/seo.js", "../docs/configuration.json", "../docs/configuration.md", "../src/receipt-log-legal.js", "../src/receipt-log-page.js", "../receipt-verify/index.js", "../.github/workflows/receipt-log-publish.yml"];
  const banned = /cannot be changed later|changed or dropped|every receipt (it|this server|we) sign|every signed receipt is added|over every receipt|days as the receipt|same time we keep receipts|all of that day's receipts/i;
  const hits = files.filter((f) => read(f).split("\n").some((l) => /receipt.log|Receipt log|receipt-log|RECEIPT_LOG|daily root|its day's root/i.test(l) && banned.test(l)) || (f.includes("README") && banned.test(read(f))));
  ok(!banned.test(all) && hits.length === 0, `no public text of the log says a root cannot be changed, that a dropped receipt would show, that every receipt is in it, or that its hashes are kept as long as each receipt (${hits.join(", ") || "none found"})`);
  const legalText = (await import("../src/receipt-log-legal.js")).receiptLogPrivacyItem({ RECEIPT_LOG: "on" }).replace(/\s+/g, " ").trim();
  ok(legalText === `<li>for the receipt log we keep a hash of each receipt we log. It is made from the whole receipt, which can name the paying wallet, the tool and the amount, but the hash shows none of them and cannot be turned back into the receipt. We delete it, and the data proofs are made from, after ${KEEP} days (see Backups below). From each day's hashes we make one value, the daily root, which we keep, publish in our public repository and may also publish on a public blockchain. It names no one and does not show how many receipts there were. A request to erase your data does not remove these hashes before the ${KEEP} days end, and we cannot erase a root from a blockchain or from copies others made;</li>` && KEEP === 400,
    "the /privacy item is the reviewed text, word for word, with the keeping period read from the setting");
  const md = read("../CHANGELOG.md"), entry = md.slice(md.indexOf("### 2026-12-30 (Receipt log"), md.indexOf("## v2.29.20"));
  ok(/^### 2026-12-30 \(Receipt log: one public root a day\)\n/.test(entry) && /receipts it signs are added, by/.test(entry) && /one file a day, which the job does not change afterwards/.test(entry) && /is kept for 400 days and then deleted/.test(entry) && /title: "Receipt log: one public root a day",/.test(read("../src/changelog.js")),
    "the changelog entry carries the reviewed title and its three reviewed phrases");
  const rv = read("../receipt-verify/index.js");
  ok(/the chain record answered \$\{r\.status\}/.test(rv) && /this day has no chain record/.test(rv) && /the receipts it logged/.test(read("../client/README.md")) && /the receipts it logged/.test(read("../receipt-verify/README.md")) && /It does not show that the answer was right, or that no receipt was left out\./.test(read("../receipt-verify/README.md").replace(/\s+/g, " ")),
    "the package says when the chain record did not answer, and both READMEs carry the reviewed lead and speak of the receipts the server logged");
}

// ---------------------------------------------------------------- the /privacy text: one date, one constant, only while it applies
{
  const legal = await import("../src/receipt-log-legal.js");
  const wiring = await import("../src/receipt-log-wiring.js");
  const { privacyPage } = await import("../src/privacy.js");
  const { stripTags } = await import("./lib/html-text.js");
  const text = (html) => stripTags(html).replace(/\s+/g, " ");
  const keep = process.env.RECEIPT_LOG;
  const KEEP = receiptStore.RECEIPT_STORE_DAYS;
  // One named constant holds the date, and nothing else in src/ writes it for this text.
  const srcDir = new URL("../src/", import.meta.url);
  const writers = readdirSync(srcDir).filter((f) => /^receipt-log.*\.js$|^privacy\.js$|^terms\.js$/.test(f) && /["'`]2026-12-30["'`]/.test(readFileSync(new URL(f, srcDir), "utf8")));
  ok(sw.RECEIPT_LOG_LEGAL_DATE === "2026-12-30" && JSON.stringify(writers) === JSON.stringify(["receipt-log-switch.js"]) && /RECEIPT_LOG_LEGAL_DATE/.test(read("../src/receipt-log-legal.js")), `the /privacy text of the receipt log is dated 2026-12-30 by one named constant, written in one file (${writers.join(", ")})`);
  delete process.env.RECEIPT_LOG;
  legal.noteReceiptLogDataHeld(false);
  const off = privacyPage("https://seller.example");
  process.env.RECEIPT_LOG = "on";
  const on = privacyPage("https://seller.example");
  delete process.env.RECEIPT_LOG;
  legal.noteReceiptLogDataHeld(true);
  const held = privacyPage("https://seller.example");
  legal.noteReceiptLogDataHeld(false);
  const item = text(legal.receiptLogPrivacyItem({ RECEIPT_LOG: "on" }));
  ok(!/receipt log/i.test(text(off)) && legal.receiptLogPrivacyItem({}) === "" && item.length > 200 && text(on).includes(item) && text(held).includes(item),
    "/privacy says nothing of the receipt log with the switch off and no data held, and prints its item while the switch is on or while hashes are still held");
  const dated = (html, env, today) => (legal.withReceiptLogDate(html, { env, today }).match(/last updated (\d{4}-\d{2}-\d{2})\./) || [])[1];
  const sample = "<p>last updated 2026-12-28.</p>";
  ok(dated(sample, { RECEIPT_LOG: "on" }, "2026-12-30") === "2026-12-30" && dated(sample, { RECEIPT_LOG: "on" }, "2027-02-01") === "2026-12-30" && dated(sample, { RECEIPT_LOG: "on" }, "2026-12-29") === "2026-12-28" && dated(sample, {}, "2027-02-01") === "2026-12-28" && dated("<p>last updated 2027-01-05.</p>", { RECEIPT_LOG: "on" }, "2027-02-01") === "2027-01-05",
    "while the item prints the page is dated 2026-12-30 at the earliest, never a date after today, and the date is untouched while the item does not print");
  // The switch off with hashes still held: the text stays, the deleting goes on, and the text goes when the last hash has.
  let heldNow = true, ticks = 0;
  const logLines = [];
  const first = await wiring.receiptLogLeftoverPass({ held: async () => heldNow, tick: async () => { ticks++; return { sealed: [], expired: [] }; }, log: (l) => logLines.push(l) });
  const whileHeld = legal.receiptLogLegalOn({});
  heldNow = false;
  const last = await wiring.receiptLogLeftoverPass({ held: async () => heldNow, tick: async () => { ticks++; return { sealed: [], expired: [] }; }, log: (l) => logLines.push(l) });
  const unreadable = await wiring.receiptLogLeftoverPass({ held: async () => { throw new Error("store down"); }, tick: async () => { ticks++; }, log: () => {} });
  ok(first.held === true && whileHeld === true && ticks === 1 && last.held === false && legal.receiptLogLegalOn({}) === false && unreadable.held === null && ticks === 1, "with the switch off and hashes still held the text stays and the deleting pass keeps running; once none is held the text goes and the pass stops");
  // Asking whether hashes are held makes no store.
  const { existsSync: there } = await import("node:fs");
  const none = join(mkdtempSync(join(tmpdir(), "a402-receipt-log-held-")), "none.db");
  ok((await store.receiptLogDataHeld({ file: none })) === false && !there(none) && (await store.receiptLogDataHeld()) === true, "asking whether any hash is held creates no store where there is none, and reads true where leaves are held");
  if (keep === undefined) delete process.env.RECEIPT_LOG; else process.env.RECEIPT_LOG = keep;
}

signing.setReceiptSignedListener(null);
store.__closeReceiptLogStore();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
