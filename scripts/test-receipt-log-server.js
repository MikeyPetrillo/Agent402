// The receipt log through the real server (paid boots against stub upstreams,
// offline). With RECEIPT_LOG=on and a receipt key: a settled 200 on each wire
// carries a receipt whose hash the log takes (its proof reads pending until
// the day is over), a failed call adds nothing, the store holds hashes and
// days only, the list, the page and the day route answer, and a value we did
// not sign is refused, the status word, the sitemap and /llms-full.txt name the
// log, and a server stopped right after a paid answer has that receipt's
// hash in the store. With the switch unset none of the routes exists, no
// surface names the log and a paid answer's receipt is as before.
//
//   node scripts/test-receipt-log-server.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync, createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { waitUntil } from "./lib/wait-until.js";
import { RECEIPT_HEADER, verifyReceipt as serverVerify, loadReceiptKeys, buildReceiptRecord, signReceipt } from "../src/receipt-signing.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const pemB64 = (k) => Buffer.from(k.export({ format: "pem", type: "pkcs8" })).toString("base64");
const KEY = generateKeyPairSync("ed25519"), OTHER = generateKeyPairSync("ed25519");
const ENV = { RECEIPT_SIGNING_KEY: pemB64(KEY.privateKey), RECEIPT_SIGNING_KEY_ID: "log-test" };
const HASH = { method: "POST", path: "/api/hash", body: { text: "receipt log" } };
const DUB = { method: "POST", path: "/api/dub", body: { text: "hello world", targetLanguage: "es" } };
const dir = mkdtempSync(join(tmpdir(), "a402-receipt-log-server-"));
const dbFile = join(dir, "log.db");
const proofOf = async (url, receipt) => { const r = await fetch(`${url}/api/receipt-log/proof`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ receipt }) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const today = () => new Date().toISOString().slice(0, 10);

// The log was turned on before today: its first day is already in the store.
// (A log turned on today starts at the next UTC day; scripts/test-receipt-log-hardening.js.)
process.env.RECEIPT_LOG_DB = dbFile;
{
  const seed = await import("../src/receipt-log-store.js");
  await seed.ensureDay(today());
  seed.__closeReceiptLogStore();
}
let rig = await bootPaidWires({ label: "receipt-log", env: { ...ENV, RECEIPT_LOG: "on", RECEIPT_LOG_DB: dbFile } });
try {
  ok(/\[receipt-log\] on; each day's root is served here/.test(rig.log()), "the boot line says the log is on and that the server only serves each day's root");
  const list = await fetch(`${rig.url}/api/receipt-log`);
  const doc = await list.json();
  const page = await fetch(`${rig.url}/receipt-log`);
  ok(list.status === 200 && doc.document === "agent402-receipt-log" && Array.isArray(doc.days) && doc.days.length === 0 && doc.onchain.chain === "Base" && doc.repository.branch === "receipt-log-data" && page.status === 200 && (await page.text()).includes("Receipt log"), "the list and the page answer, with no day yet");
  const receipts = [], payers = [];
  const startDay = today();
  for (const wire of ["evm", "mpp-evm", "tempo"]) {
    const w = await rig.wallet(wire);
    rig.fund(w, 10n ** 12n);
    rig.st.llmStatus = 500;
    const bad = await rig.pay(w, DUB);
    rig.st.llmStatus = 0;
    const good = await rig.pay(w, HASH);
    const r = good.headers.get(RECEIPT_HEADER);
    ok(good.status === 200 && !!r && bad.status >= 400 && !bad.headers.get(RECEIPT_HEADER), `${wire}: the settled 200 carries a receipt and the failed call none`);
    receipts.push(r);
    if (w.address) payers.push(String(w.address).toLowerCase());
  }
  // The hash is written right after the answer; the proof then reads pending for today.
  let answers = [];
  // (Waited for in the store file: the proof route takes ten requests a minute from one caller.)
  await waitUntil(() => {
    const d = new Database(dbFile, { readonly: true });
    try { return d.prepare("SELECT COUNT(*) AS n FROM receipt_log_leaves").get().n >= receipts.length; } catch { return false; } finally { d.close(); }
  }, { deadlineMs: 10_000, stepMs: 50 });
  answers = await Promise.all(receipts.map((r) => proofOf(rig.url, r)));
  const days = [startDay, today()];
  ok(answers.every((a) => a.status === 200 && a.body.included === false && a.body.status === "pending" && !("proof" in a.body) && !("root" in a.body)), `each wire's receipt is in the log: its proof reads pending until its UTC day is over (${answers.map((a) => `${a.status}:${a.body?.status}`).join(", ")})`);
  const db = new Database(dbFile, { readonly: true });
  const rows = db.prepare("SELECT h, day FROM receipt_log_leaves").all();
  const dayRows = db.prepare("SELECT day, status, root FROM receipt_log_days").all();
  db.close();
  const want = new Set(receipts.map((r) => createHash("sha256").update(Buffer.from(r, "ascii")).digest("hex")));
  const raw = readFileSync(dbFile).toString("latin1").toLowerCase();
  ok(rows.length === 3 && rows.every((r) => want.has(r.h) && days.includes(r.day)) && dayRows.every((d) => d.status === "open" && d.root === null), "the store holds exactly the three settled receipts' hashes under their UTC day, the day is open and has no root");
  ok(payers.length >= 2 && payers.every((p) => !raw.includes(p.slice(2))) && !raw.includes("/api/hash") && !receipts.some((r) => raw.includes(r.split(".")[2].toLowerCase().slice(0, 40))), "the store file holds no payer address, no route and no receipt");
  const signerOther = loadReceiptKeys({ RECEIPT_SIGNING_KEY: pemB64(OTHER.privateKey), RECEIPT_SIGNING_KEY_ID: "log-test" }).signer;
  const forged = signReceipt(buildReceiptRecord({ method: "POST", path: "/api/hash", slug: "hash", requestSha256: "a".repeat(64), responseSha256: "b".repeat(64), priceUsd: 0.001, rail: "x402", network: "eip155:8453", payer: null, settlement: "0xforged" }), signerOther);
  const refused = await proofOf(rig.url, forged);
  const dayRoute = await fetch(`${rig.url}/api/receipt-log/${startDay}`);
  const keyDoc = await (await fetch(`${rig.url}/.well-known/agent402-receipt-key.json`)).json();
  ok(refused.status === 400 && refused.body.reason === "bad_signature" && dayRoute.status === 404 && serverVerify(receipts[0], { keys: keyDoc.keys }).valid, "a receipt signed by another key is refused before any lookup, and an open day is not shown");
  const after = await (await fetch(`${rig.url}/api/receipt-log`)).json();
  ok(after.days.length === 0 && !JSON.stringify(after).includes(rows[0].h), "nothing about today's receipts is public while the day is open: the list is unchanged");
  const status = await (await fetch(`${rig.url}/api/gateway-status`)).json();
  const sitemap = await (await fetch(`${rig.url}/sitemap.xml`)).text();
  const llms = await (await fetch(`${rig.url}/llms-full.txt`)).text();
  ok(status.receiptLog && ["ok", "unknown", "backlog"].includes(status.receiptLog.status) && "sealedThrough" in status.receiptLog && !("repairBacklog" in status.receiptLog) && sitemap.includes("/receipt-log</loc>") && llms.includes("/receipt-log)"), `the status names the log in one word with no count of waiting receipts for the public (${status.receiptLog?.status}), and the sitemap and /llms-full.txt list its page`);
  // A stop right after a paid answer: the receipt's hash is in the store when the process is gone.
  const w = await rig.wallet("evm");
  rig.fund(w, 10n ** 12n);
  const last = await rig.pay(w, { ...HASH, body: { text: "paid just before the stop" } });
  const lastReceipt = last.headers.get(RECEIPT_HEADER);
  await rig.stop(); rig = null;
  const db2 = new Database(dbFile, { readonly: true });
  const kept = db2.prepare("SELECT day FROM receipt_log_leaves WHERE h = ?").get(createHash("sha256").update(Buffer.from(lastReceipt, "ascii")).digest("hex"));
  db2.close();
  ok(last.status === 200 && !!lastReceipt && !!kept, "a server stopped right after a paid answer has that receipt's hash in the log's store");
} finally { if (rig) await rig.stop(); rig = null; }

// The switch unset: the routes do not exist, and receipts are as before.
rig = await bootPaidWires({ label: "receipt-log-off", env: { ...ENV, RECEIPT_LOG_DB: join(dir, "off.db") } });
try {
  const w = await rig.wallet("evm");
  rig.fund(w, 10n ** 12n);
  const good = await rig.pay(w, HASH);
  const r = good.headers.get(RECEIPT_HEADER);
  const statuses = [(await fetch(`${rig.url}/api/receipt-log`)).status, (await fetch(`${rig.url}/receipt-log`)).status, (await proofOf(rig.url, r)).status];
  let made = true;
  try { readFileSync(join(dir, "off.db")); } catch { made = false; }
  const status = await (await fetch(`${rig.url}/api/gateway-status`)).json();
  const sitemap = await (await fetch(`${rig.url}/sitemap.xml`)).text();
  const llms = await (await fetch(`${rig.url}/llms-full.txt`)).text();
  ok(!("receiptLog" in status) && !sitemap.includes("/receipt-log<") && !/receipt-log/.test(llms), "with RECEIPT_LOG unset the status, the sitemap and /llms-full.txt do not name the log");
  ok(good.status === 200 && !!r && statuses.every((s) => s === 404 || s === 405) && !made && !/\[receipt-log\]/.test(rig.log()), `with RECEIPT_LOG unset a paid answer still carries its receipt, none of the log's routes exists (${statuses.join(", ")}) and no store is made`);
} finally { await rig.stop(); rig = null; }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
