#!/usr/bin/env node
// Erase a person's data by email address across every store that can hold one.
//
//   node scripts/erase-subject.js <email> [--dry] [--data-root DIR]
//   node scripts/erase-subject.js --wallet <address> [--export] ... (see below)
//
// The privacy policy promises deletion on request. This walks the stores listed below,
// prints per store what it removed (or, with --dry, what it would remove), then
// two sections: KEPT (every record of this person that stays, with why and until
// when) and NOT CHECKED (what this run could not look at). It exits 1 when any
// store could not be read or written, or when anything is under NOT CHECKED: it
// never exits 0 with something left that it did not print.
// Stripe's own customer record is not touched here: use the Stripe dashboard
// (customer deletion) for the card processor's copy.
//
// Runs in the production image (the root Dockerfile, which the hosted service
// builds from): an operator shell on the service runs it in place as the node
// user (`gosu node node scripts/erase-subject.js ...`), against the service's own
// variables (scripts/test-image-runtime-scripts.js).
//
// WHERE THE STORES ARE. The script goes through the same APIs the server does:
//   - STATE_DATABASE_URL set: the rows of the state database (src/state-db.js,
//     schema STATE_DB_SCHEMA). Whole-file stores are documents read and
//     written through src/json-document.js; credits and the card-checkout
//     failure index are rows of the records table. Files are touched only when
//     --data-root is given or /data exists (the write-through copies a volume
//     keeps); otherwise nothing is written to local disk, so a run from an
//     operator shell never leaves a copy of a store behind.
//   - STATE_DATABASE_URL unset: the files under --data-root (default /data,
//     else /tmp, the server's own fallback).
//
// RUNNING BESIDE THE SERVER.
//   - With the database the erase is safe while the server runs: every
//     document change is json-document's versioned read-modify-write (a write
//     another container made meanwhile is re-read, never overwritten), a
//     credits record changes under its row lock (SELECT ... FOR UPDATE, as
//     src/credits.js moves money), and the failure index loses one key in one
//     statement. The alert and follow-up stores re-read the row before every
//     change and skip a record that is gone, so a deletion sticks. The two
//     subscription stores write one record at a time from a copy in memory
//     that is refreshed from the row (the monitor tick's reload, per-key
//     reads), so the erased record is stamped with a newer updatedAt (newer
//     wins on reload). Confirm afterwards: run again with --dry after the next
//     monitor tick; every store must report 0.
//   - Without the database (files) the server holds the stores in memory and
//     rewrites whole files, so stop the server first: an erase under a running
//     file-backed server can be written over.
//
// Stores:
//   free-alerts.json           alerts[*].email             -> record deleted
//   followups.json             seqs[*].email               -> record deleted
//   newsletter.json            subs[*].email               -> record deleted
//   newsletter.json            off[code], never[code] (keyed codes of the mailbox) -> kept on purpose (printed)
//   seller-weekly-note.json    subs[*].email               -> record deleted (with its choice of the first purchase email)
//   wallet-digest.json         subs[*].email (leftover)    -> record deleted
//   stripe-subscriptions.json  {subId: rec.email}          -> email nulled, record kept (billing history)
//   mpp-subscriptions.json     {mpp_*: rec.email}          -> email nulled, record kept (billing history)
//   credits k_<hash>           rec.email (card credit key) -> email and digests removed, balance kept
//   human-checkout _failures   email digest keys (both)    -> keys deleted
//   seller-weekly-note.json    boxes[code] (keyed code of the mailbox) -> code deleted; never[code] kept on purpose (printed)
//   request-board              requests[*].poster (digest of the key id) -> request deleted, and each mark that
//                              counted this person as a seller's buyer (bought[*][poster])
//   seller-ads                 ads[*].email: an unpaid order -> deleted with its payTry; a paid, running or ended
//                              order -> kept as /privacy says ("Sellers who advertise their own service"): the
//                              email until 90 days after the ad ends, the rest 7 years after it ends; what is
//                              past its time is deleted, and each kept order is printed (src/seller-ad-erase.js)
//   seller-free-previews       entries[origin]: a free preview link is kept by seller origin, not by address ->
//                              kept and printed for each origin this address is tied to (an ad order, a weekly
//                              note); the seller removes it, or it goes about 7 days after it stops passing
//   receipt log                the hash of each logged receipt and the daily roots: kept by decision (/privacy
//                              says an erase request does not remove them); not walked, and the run prints that
//   monitor-runs.json, human-checkout sessions, credits _sessions: store no email
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);

// ---- By wallet: erase or export, on a message signed by that wallet ---------
//   node scripts/erase-subject.js --wallet <address> --message-file <file> --signature <sig> [--dry]
//   node scripts/erase-subject.js --wallet <address> --export --message-file <file> --signature <sig> [--out <file>]
// The message is the exact text src/subject-wallet.js subjectRequestMessage
// prints (Action: erase or export, the wallet, a date within 14 days), signed
// by the wallet: EIP-191 on EVM, Ed25519 on Solana, SEP-53 on Stellar. The
// request is refused unless the signature verifies. State database only (the
// production store); the telemetry id secret must match the server's
// (TELEMETRY_ID_SECRET, else POW_SECRET, else MPP_SECRET_KEY) so an erased
// first-call grant is still recognized. `--print-message` prints the text to
// sign and exits.
if (args.includes("--wallet")) {
  const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const { verifySubjectRequest, walletSubjectRun, subjectRequestMessage, walletKind } = await import("../src/subject-wallet.js");
  const wallet = String(val("--wallet") || "").trim();
  const action = args.includes("--export") ? "export" : "erase";
  if (!walletKind(wallet)) { console.error("usage: --wallet <EVM 0x address | Solana address | Stellar G... account>"); process.exit(2); }
  if (args.includes("--print-message")) { console.log(subjectRequestMessage({ action, wallet, date: new Date().toISOString().slice(0, 10) })); process.exit(0); }
  const file = val("--message-file");
  const message = file ? readFileSync(file, "utf8") : val("--message");
  const v = await verifySubjectRequest({ action, wallet, message, signature: val("--signature") });
  if (!v.ok) { console.error(`refused: ${v.reason}`); process.exit(3); }
  const sdb = await import("../src/state-db.js");
  if (!sdb.stateDbEnabled()) { console.error("a wallet request runs against the state database: set STATE_DATABASE_URL"); process.exit(2); }
  const dryW = args.includes("--dry");
  const out = await walletSubjectRun({ query: (t, p) => sdb.stateQuery(t, p), schema: sdb.stateDbSchema(), wallet, action, dry: dryW });
  console.log(`${dryW ? "[dry run] " : ""}${action} ${wallet} (${v.kind}, signed ${v.date}) in the state database (schema ${sdb.stateDbSchema()})`);
  for (const r of out.report) console.log(` - ${r.store}: ${r.count ?? "-"} ${r.note}`);
  if (action === "export") {
    const body = JSON.stringify({ wallet, exportedAt: new Date().toISOString(), stores: out.data }, null, 2);
    const dest = val("--out");
    if (dest) { writeFileSync(dest, body, { mode: 0o600 }); console.log(`export written to ${dest}`); } else console.log(body);
  } else if (!dryW) {
    console.log("Backups and the provider's disk snapshots hold the erased rows until they age out (see /privacy, Backups).");
  }
  await sdb.closeStateDb().catch(() => {});
  process.exit(out.failed ? 1 : 0);
}

const rootIdx = args.indexOf("--data-root");
const rootGiven = rootIdx >= 0 && Boolean(args[rootIdx + 1]);
const email = String(args.find((a, i) => !a.startsWith("--") && !(rootGiven && i === rootIdx + 1)) || "").trim().toLowerCase();
const dry = args.includes("--dry");
const ROOT = rootGiven ? args[rootIdx + 1] : (existsSync("/data") ? "/data" : "/tmp");
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { console.error("usage: node scripts/erase-subject.js <email> [--dry] [--data-root DIR]"); process.exit(2); }

const sdb = await import("../src/state-db.js");
const { createJsonDocument, SKIP_UPDATE } = await import("../src/json-document.js");
const PG = sdb.stateDbEnabled();
// With the database, files are the volume's write-through copies: touched only on a volume.
const FILES = !PG || rootGiven || existsSync("/data");

const report = [];
// What stays of this person, each with why and until when; and what this run could not look at (each one fails the run).
const keptLines = [], notCheckedLines = [];
// The seller origins this address is tied to here (a weekly note, an ad order): a free preview link is kept by origin.
const sellerOrigins = new Set();
let failures = 0;
const matches = (v) => typeof v === "string" && v.trim().toLowerCase() === email;
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const say = (store, n, noun, done, would = done) => report.push(`${store}: ${n} ${noun}(s) ${dry ? `would be ${would}` : done}`);
const failed = (store, e) => { failures++; report.push(`${store}: FAILED (${String(e?.message || e).slice(0, 160)})`); };

function readJson(path) { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } }
function writeJson(path, body) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(body));
  renameSync(tmp, path);
}

/**
 * One whole-file store. `change(body)` edits the body in place and returns how
 * many records it changed; it runs again on a fresh body after a version
 * conflict, so it decides only from the body it is given.
 */
async function eraseDocument(name, change, noun, done, would) {
  const doc = createJsonDocument({ name, file: FILES ? join(ROOT, name) : null, log: () => {}, failLog: () => {}, importFromFile: false, writeThroughFiles: FILES && !dry });
  let n = 0, present = false;
  const r = await doc.update((b) => {
    present = isObj(b); n = 0;
    if (!present) return SKIP_UPDATE;
    n = change(b);
    return n && !dry ? b : SKIP_UPDATE;
  }, { fallback: null });
  if (!r.ok) return failed(name, r.error);
  if (!present) return report.push(`${name}: absent`);
  say(name, n, noun, done, would);
}
const deleteWhere = (field) => (b) => {
  const m = isObj(b[field]) ? b[field] : {};
  const ids = Object.keys(m).filter((id) => isObj(m[id]) && matches(m[id].email));
  for (const id of ids) delete m[id];
  return ids.length;
};
const nullEmail = (rec, at) => { rec.email = null; rec.erasedAt = at; rec.updatedAt = at; };
// A credits key record also loses the buyer digests that stand for the
// address and the card (src/credits.js BUYER DIGESTS); the balance is kept.
const eraseCreditRec = (rec, at) => { nullEmail(rec, at); for (const k of ["emailKey", "emailDigest", "cardDigest", "combinedCards", "cardFingerprint"]) delete rec[k]; };
const nullEmails = (b) => {
  const at = new Date().toISOString();
  let n = 0;
  for (const rec of Object.values(b)) if (isObj(rec) && matches(rec.email)) { nullEmail(rec, at); n++; }
  return n;
};

async function step(store, fn) { try { await fn(); } catch (e) { failed(store, e); } }

await step("free-alerts.json", () => eraseDocument("free-alerts.json", deleteWhere("alerts"), "record", "deleted"));
await step("followups.json", () => eraseDocument("followups.json", deleteWhere("seqs"), "sequence", "deleted"));
await step("newsletter.json", () => eraseDocument("newsletter.json", deleteWhere("subs"), "signup", "deleted"));
// The newsletter keeps two kinds of do-not-mail code after the signup is gone (src/newsletter.js): `off`, after an
// unsubscribe, and `never`, after "Don't email me again". Both are keyed hashes of the mailbox and stay on purpose,
// as /privacy says, so each one found for this address is printed under KEPT. They are keyed with the newsletter's
// link secret and carry a short id of it (`k`): a run that cannot look (no secret here, codes made with another
// secret, or a store that cannot be read) says NOT CHECKED and fails. Nothing is written here.
{
  const { newsletterSecret, newsletterPreviousSecret } = await import("../src/newsletter-form.js");
  const { newsletterMailboxCode, newsletterKeyId } = await import("../src/newsletter.js");
  const STORE = "newsletter.json do-not-mail codes";
  const notChecked = (why) => { failures++; notCheckedLines.push(`${STORE}: NOT CHECKED (${why}). A code kept for this address may be there: it stays until the person signs up again (an unsubscribe code), until we are asked to lift it (a "Don't email me again" code), or until 30 days after the newsletter ends.`); };
  await step(STORE, async () => {
    const doc = createJsonDocument({ name: "newsletter.json", file: FILES ? join(ROOT, "newsletter.json") : null, log: () => {}, failLog: () => {}, importFromFile: false, writeThroughFiles: false });
    const secret = newsletterSecret(), secrets = secret ? [secret, newsletterPreviousSecret()].filter(Boolean) : [];
    const mine = new Set(secrets.map((sec) => newsletterMailboxCode(sec, email))), ids = new Set(secrets.map((sec) => newsletterKeyId(sec)));
    let state = "absent", off = false, never = false, foreign = 0;
    const r = await doc.update((b) => {
      if (!isObj(b)) return SKIP_UPDATE;
      const offs = isObj(b.off) ? b.off : {}, nevers = isObj(b.never) ? b.never : {}, k = isObj(b.k) ? b.k : {}, all = [...new Set([...Object.keys(offs), ...Object.keys(nevers)])];
      if (!all.length) { state = "none"; return SKIP_UPDATE; }
      if (!secret) { state = "no-secret"; foreign = all.length; return SKIP_UPDATE; }
      state = "checked";
      off = [...mine].some((c) => Object.hasOwn(offs, c)); never = [...mine].some((c) => Object.hasOwn(nevers, c));
      // A code this run's secrets did not make: nobody here can say whose it is.
      foreign = all.filter((c) => !mine.has(c) && !ids.has(k[c])).length;
      return SKIP_UPDATE;
    }, { fallback: null });
    if (!r.ok) return notChecked(`the store could not be read: ${String(r.error || "unknown error").slice(0, 120)}`);
    if (state === "absent") return report.push(`${STORE}: absent`);
    if (state === "none") return report.push(`${STORE}: none stored (nothing to do)`);
    if (state === "no-secret") return notChecked(`NEWSLETTER_SECRET is not set here, and the ${foreign} stored code(s) can be found only with it: run again with the server's NEWSLETTER_SECRET`);
    report.push(`${STORE}: ${off || never ? `${Number(off) + Number(never)} for this address, kept (see KEPT)` : "none for this address"}`);
    if (off) keptLines.push(`newsletter.json: the unsubscribe code for this address ${dry ? "would be" : "is"} kept on purpose, only so that we do not mail it again unless the person signs up again (/privacy says so; it is a scrambled code, not the address); until that signup, or 30 days after the newsletter ends`);
    if (never) keptLines.push(`newsletter.json: the "Don't email me again" code for this address ${dry ? "would be" : "is"} kept on purpose, so that no later signup mails the address (/privacy says so; it is a scrambled code, not the address); until the person asks us to lift it, or 30 days after the newsletter ends`);
    if (foreign) notChecked(`${foreign} stored code(s) were made with another secret than the NEWSLETTER_SECRET set here, or carry no id of one, so this run cannot tell whether one of them is this address's: run again with the secret they were made with (NEWSLETTER_SECRET_PREVIOUS takes the one before)`);
  });
}
await step("seller-weekly-note.json", () => eraseDocument("seller-weekly-note.json", (b) => { for (const x of Object.values(isObj(b.subs) ? b.subs : {})) if (isObj(x) && matches(x.email) && typeof x.seller === "string") sellerOrigins.add(x.seller); return deleteWhere("subs")(b); }, "signup", "deleted"));
// The weekly note also keeps a keyed code of each mailbox its form was given, to cap confirm emails
// (src/seller-weekly-note.js). It is keyed with the newsletter's link secret, so it can be found only with that.
// A code can be found only with the secret it was made with, and each stored code carries a short id of its secret
// (`k`). So a run that cannot look says NOT CHECKED and fails: with no secret here, or while any stored code was made
// with another secret (after a change of secret) or carries no id. What this secret can find is still deleted.
// The "Don't email me again" code is kept on purpose, as /privacy says, and the report says so whenever one is kept.
{
  const { newsletterSecret, newsletterPreviousSecret } = await import("../src/newsletter-form.js");
  const { weeklyNoteMailboxCode, weeklyNoteKeyId } = await import("../src/seller-weekly-note-code.js");
  const noteSecret = newsletterSecret(), STORE = "seller-weekly-note.json mailbox code";
  const notChecked = (why) => { failures++; notCheckedLines.push(`${STORE}: NOT CHECKED (${why}). A code kept for this address under those may still be there. The server deletes a mailbox code 30 days after the last confirm email counted for it.`); };
  await step(STORE, async () => {
    const doc = createJsonDocument({ name: "seller-weekly-note.json", file: FILES ? join(ROOT, "seller-weekly-note.json") : null, log: () => {}, failLog: () => {}, importFromFile: false, writeThroughFiles: FILES && !dry });
    // With NEWSLETTER_SECRET_PREVIOUS set, the codes that secret made are looked for too.
    const secrets = noteSecret ? [noteSecret, newsletterPreviousSecret()].filter(Boolean) : [];
    const pairs = secrets.map((sec) => [weeklyNoteMailboxCode(sec, email), weeklyNoteKeyId(sec)]), ids = new Set(pairs.map((p) => p[1]));
    let state = "absent", n = 0, kept = false, foreign = 0;
    const r = await doc.update((b) => {
      state = "absent"; n = 0; kept = false; foreign = 0;
      if (!isObj(b)) return SKIP_UPDATE;
      const boxes = isObj(b.boxes) ? b.boxes : {}, never = isObj(b.never) ? b.never : {}, all = [...Object.values(boxes), ...Object.values(never)];
      if (!all.length) { state = "none"; return SKIP_UPDATE; }
      if (!noteSecret) { state = "no-secret"; foreign = all.length; return SKIP_UPDATE; }
      state = "checked"; foreign = all.filter((v) => !isObj(v) || !ids.has(v.k)).length;
      kept = pairs.some(([code, id]) => isObj(never[code]) && never[code].k === id);
      const found = pairs.filter(([code, id]) => Object.hasOwn(boxes, code) && boxes[code]?.k === id).map((p) => p[0]);
      n = found.length; if (!n || dry) return SKIP_UPDATE;
      for (const code of found) delete boxes[code];
      return b;
    }, { fallback: null });
    if (!r.ok) return failed(STORE, r.error);
    if (state === "absent") return report.push(`${STORE}: absent`);
    if (state === "none") return report.push(`${STORE}: none stored (nothing to do)`);
    if (state === "no-secret") return notChecked(`NEWSLETTER_SECRET is not set here, and the ${foreign} stored code(s) can be found only with it: run again with the server's NEWSLETTER_SECRET`);
    say(STORE, n, "mailbox code", "deleted");
    if (kept) keptLines.push(`seller-weekly-note.json: the "Don't email me again" code for this address ${dry ? "would be" : "is"} kept on purpose, so that we never mail the address again (/privacy says so; it is a scrambled code, not the address)`);
    if (foreign) notChecked(`${foreign} stored code(s) were made with another secret than the NEWSLETTER_SECRET set here, or carry no id of one, so this run cannot tell whether one of them is this address's: run again with the secret they were made with`);
  });
}
await step("wallet-digest.json", () => eraseDocument("wallet-digest.json", deleteWhere("subs"), "subscription", "deleted"));
await step("stripe-subscriptions.json", () => eraseDocument("stripe-subscriptions.json", nullEmails, "record", "had the address removed (subscription ids kept for billing history; cancel in Stripe if still active)", "stripped of the address"));
await step("mpp-subscriptions.json", () => eraseDocument("mpp-subscriptions.json", nullEmails, "record", "had the address removed (subscription kept; cancel it from its manage link if still active)", "stripped of the address"));

// The request board (src/request-board.js): a poster is kept only as a keyed
// digest of its credits key id, so this step runs BEFORE the credits step
// removes the address that finds the key ids. Its open requests are deleted;
// the per-topic counts name nobody and stay. The digest needs the server's own
// secret (REQUEST_BOARD_SALT, else TELEMETRY_ID_SECRET, POW_SECRET, MPP_SECRET_KEY).
// Set when the request-board step could not look: the credits step then keeps the
// address, because it is the only way back to the key ids a second run needs.
let boardNeedsAddress = false;
await step("request-board", async () => {
  const { BOARD_DOC, boardSecret, posterDigest, eraseBoardPosters, boardKeyId, boardUnderOtherKey } = await import("../src/request-board-digest.js");
  let ids = [];
  if (PG) {
    ids = (await sdb.stateQuery(`SELECT body ->> 'keyId' AS k FROM ${sdb.stateDbSchema()}.records WHERE collection = 'credits' AND id LIKE 'k\\_%' ESCAPE '\\' AND lower(trim(body ->> 'email')) = $1`, [email])).rows.map((r) => r.k);
  } else {
    const dir = join(ROOT, "credits");
    let files = [];
    try { files = readdirSync(dir).filter((f) => f.startsWith("k_") && f.endsWith(".json")); } catch { files = []; }
    ids = files.map((f) => readJson(join(dir, f))).filter((rec) => isObj(rec) && matches(rec.email)).map((rec) => rec.keyId);
  }
  ids = [...new Set(ids.filter((k) => typeof k === "string" && k))];
  const file = process.env.REQUEST_BOARD_FILE || null;
  if (!PG && !file) return report.push("request-board: no stored document (without a state database and REQUEST_BOARD_FILE the board lives in the server's memory and ends with it)");
  if (!ids.length) return report.push("request-board: 0 request(s) (no credits key holds this address)");
  const doc = createJsonDocument({ name: BOARD_DOC, file: PG ? null : file, log: () => {}, failLog: () => {}, importFromFile: false, writeThroughFiles: false });
  // No board was ever stored: nothing to find, and no secret is needed to say so.
  const held = await doc.read({ quiet: true });
  if (!held.ok) { boardNeedsAddress = true; return failed("request-board", held.error); }
  if (!held.exists || !isObj(held.body)) return report.push("request-board: absent");
  const holds = Object.keys(isObj(held.body.requests) ? held.body.requests : {}).length + Object.keys(isObj(held.body.removed) ? held.body.removed : {}).length + Object.values(isObj(held.body.bought) ? held.body.bought : {}).reduce((a, m) => a + (isObj(m) ? Object.keys(m).length : 0), 0);
  if (!holds) return report.push("request-board: 0 request(s) (the board holds none)");
  const secret = boardSecret();
  if (!secret) { failures++; boardNeedsAddress = true; return report.push("request-board: FAILED (no secret to key the poster by: set the variable the server keys its digests with)"); }
  // Every stored code carries the id of the secret it was made under. One made under another secret cannot be matched from here, so "0 deleted" would be a guess.
  const foreign = boardUnderOtherKey(held.body, boardKeyId(secret));
  if (foreign) { failures++; boardNeedsAddress = true; return report.push(`request-board: FAILED (${foreign} stored record(s) were keyed under another secret than the one this run holds, so this person's requests cannot be found; nothing was changed. Run again with the server's own secret)`); }
  const posters = new Set(ids.map((id) => posterDigest(secret, "credits", id)));
  let n = 0, present = false;
  const r = await doc.update((b) => {
    present = isObj(b); n = 0;
    if (!present) return SKIP_UPDATE;
    n = eraseBoardPosters(dry ? JSON.parse(JSON.stringify(b)) : b, posters); // on a copy for a dry run: its requests and each mark that says it was counted as a seller's buyer
    return n && !dry ? b : SKIP_UPDATE;
  }, { fallback: null });
  if (!r.ok) { boardNeedsAddress = true; return failed("request-board", r.error); }
  if (!present) return report.push("request-board: absent");
  say("request-board", n, "record", "deleted"); // open requests, and marks that say this person was counted as a seller's buyer
});

// Seller ads (src/seller-ads.js): one document, an order per id, found by its email. What is deleted and what is
// kept follows /privacy (src/seller-ad-erase.js): an unpaid order goes; a paid one is a record /privacy keeps, so it
// is printed under KEPT with its id, what is kept, why and until when.
await step("seller-ads", async () => {
  const { eraseSubjectAds, subjectCardPages, closeCardPage, SELLER_AD_PRIVACY_SECTION } = await import("../src/seller-ad-erase.js");
  const { ADVERTISER_RECORD_KEEP_YEARS, SELLER_AD_EMAIL_KEEP_DAYS } = await import("../src/sponsored-switch.js");
  const file = process.env.SELLER_ADS_FILE || null;
  if (!PG && !file) return report.push("seller-ads: no stored document (without a state database and SELLER_ADS_FILE the orders live in the server's memory and end with it)");
  // A file that is there and cannot be read is a failure, never "absent".
  if (!PG && existsSync(file) && readJson(file) === null) return failed("seller-ads", "the file could not be read as JSON; nothing was changed");
  const doc = createJsonDocument({ name: "seller-ads", file: PG ? null : file, log: () => {}, failLog: () => {}, importFromFile: false, writeThroughFiles: false });
  // An unpaid order's card page that may still be open is closed at the card processor before the order is deleted:
  // left open it could still be paid, and the payment would be owed back. A dry run closes nothing and says how many.
  let pages = null;
  if (!dry) {
    const held = await doc.read({ quiet: true });
    if (!held.ok) return failed("seller-ads", held.error);
    pages = new Map();
    const open = held.exists && isObj(held.body) ? subjectCardPages(held.body.ads, matches) : [];
    if (open.length) {
      const key = String(process.env.STRIPE_SECRET_KEY || "").trim();
      const stripe = key ? (await import("../src/stripe-api-version.js")).newStripeClient(key, { maxNetworkRetries: 1, timeout: 20_000 }) : null;
      for (const p of open) pages.set(p.session, stripe ? await closeCardPage(stripe, p.session) : "no-key");
    }
  }
  let out = null, present = false;
  const r = await doc.update((b) => {
    present = isObj(b); out = null;
    if (!present) return SKIP_UPDATE;
    const before = JSON.stringify(b.ads ?? null), body = dry ? JSON.parse(JSON.stringify(b)) : b; // on a copy for a dry run
    out = eraseSubjectAds(body.ads, matches, { pages });
    return !dry && JSON.stringify(body.ads ?? null) !== before ? body : SKIP_UPDATE;
  }, { fallback: null });
  if (!r.ok) return failed("seller-ads", r.error);
  if (!present) return report.push("seller-ads: absent");
  for (const o of out.origins) sellerOrigins.add(o);
  report.push(`seller-ads: ${out.drafts} unpaid order(s) ${dry ? "would be deleted" : "deleted"}${out.payTries ? ` (with what was kept of ${out.payTries} payment${out.payTries === 1 ? "" : "s"} that did not go through)` : ""}`);
  if (out.openPages) report.push(`seller-ads: ${out.openPages} of those unpaid order(s) hold a card page that may still be open; it would be closed at the card processor first`);
  if (out.pagesClosed) report.push(`seller-ads: ${out.pagesClosed} open card page(s) closed at the card processor before the order was deleted`);
  const PAGE_LEFT = {
    paid: "a payment was made on its card page before the page could be closed, so it was left as it is and the server decides that payment. Run again once it is decided: not kept, the order is deleted; kept, it is a record /privacy keeps",
    confirming: "its payment is being confirmed right now, so it was left as it is. Run again once the payment is decided: unpaid, it is deleted; paid, it is a record /privacy keeps",
    "no-key": "its card page may still be open, and STRIPE_SECRET_KEY is not set here to close it, so it was left as it is: deleted with the page open, it could still be paid. Run again with the server's own variables",
    unread: "its card page may still be open and the card processor did not say it is closed, so it was left as it is: deleted with the page open, it could still be paid. Run again shortly",
  };
  for (const p of out.pageLeft) { failures++; notCheckedLines.push(`seller-ads order ${p.id}: NOT CHECKED (${PAGE_LEFT[p.state] || PAGE_LEFT.unread})`); }
  if (out.expired) report.push(`seller-ads: ${out.expired} order(s) past the ${ADVERTISER_RECORD_KEEP_YEARS} years its record is kept ${dry ? "would be deleted" : "deleted"}`);
  const stays = dry ? "would be kept" : "kept";
  for (const k of out.kept) keptLines.push(`seller-ads order ${k.id} (${k.status}): ${stays}: ${k.keeps.join(", ")}; why: ${k.why} (/privacy, "${SELLER_AD_PRIVACY_SECTION}"); until ${k.until}; email: ${k.email}${k.erased.length ? `; erased: ${k.erased.join(", ")}` : ""}`);
  if (out.kept.length) keptLines.push(`sanctions records: not walked by this run. If a name or payment address of ${out.kept.length === 1 ? "that order" : "those orders"} matched a sanctions list, the match is kept there for at least 10 years (/privacy, "${SELLER_AD_PRIVACY_SECTION}")`);
  if (out.noEmail) keptLines.push(`seller-ads: ${out.noEmail} paid order(s) hold no email any more (it is deleted ${SELLER_AD_EMAIL_KEEP_DAYS} days after an ad ends), so this run cannot tell whether one of them is this person's. Each is kept until ${ADVERTISER_RECORD_KEEP_YEARS} years after its ad ended, as /privacy says; to find one, look it up by its order id or legal name on the operator's list`);
  for (const id of out.confirming) { failures++; notCheckedLines.push(`seller-ads order ${id}: NOT CHECKED (its payment is being confirmed right now, so it was left as it is. Run again once the payment is decided: unpaid, it is deleted; paid, it is a record /privacy keeps)`); }
});

// A free preview link (src/seller-free-preview.js) is kept by seller origin, never by address: nothing in its
// store can be found by an email. For each origin this address is tied to here it is read, and a link that is
// held is printed under KEPT with when it goes. It is the listing's own public link, so this run deletes none.
await step("seller-free-previews", async () => {
  const file = process.env.SELLER_FREE_PREVIEW_FILE || join(ROOT, "seller-free-previews.json");
  if (!PG && existsSync(file) && readJson(file) === null) return failed("seller-free-previews", "the file could not be read as JSON");
  const doc = createJsonDocument({ name: "seller-free-previews", file: PG ? null : file, log: () => {}, failLog: () => {}, importFromFile: false, writeThroughFiles: false });
  const held = await doc.read({ quiet: true });
  if (!held.ok) return failed("seller-free-previews", held.error);
  const entries = held.exists && isObj(held.body) && isObj(held.body.entries) ? held.body.entries : {};
  const mine = [...sellerOrigins].filter((o) => Object.hasOwn(entries, o));
  report.push(`seller-free-previews: ${mine.length} link(s) for the ${sellerOrigins.size} seller origin(s) this address is tied to here (kept by origin; none is deleted by an address)`);
  for (const o of mine) keptLines.push(`seller-free-previews ${o}: the free preview link, when it was named and its checks ${dry ? "would be" : "are"} kept; why: it is the listing's own link, shown in public beside the listing, and is kept by seller origin, not by address; until the seller removes it, or about 7 days after it stops passing or the listing is gone (/privacy)`);
});

// Card credit keys: one record per key. With the database each changes under
// its row lock, the same transaction shape src/credits.js moves money with.
await step("credits", async () => {
  if (boardNeedsAddress) { failures++; return report.push("credits: FAILED (kept as they are: the request-board step above failed, and it finds this person's requests through the address on these key records. Fix that step and run again)"); }
  let n = 0;
  if (PG) {
    const T = `${sdb.stateDbSchema()}.records`;
    const ids = (await sdb.stateQuery(`SELECT id FROM ${T} WHERE collection = 'credits' AND id LIKE 'k\\_%' ESCAPE '\\' AND lower(trim(body ->> 'email')) = $1 ORDER BY id`, [email])).rows.map((r) => r.id);
    for (const id of ids) {
      if (dry) { n++; continue; }
      const changed = await sdb.withStateTx(async (c) => {
        const r = await c.query(`SELECT body FROM ${T} WHERE collection = 'credits' AND id = $1 FOR UPDATE`, [id]);
        const rec = r.rows[0]?.body;
        if (!isObj(rec) || !matches(rec.email)) return null;
        eraseCreditRec(rec, new Date().toISOString());
        await c.query(`UPDATE ${T} SET body = $2::jsonb, updated_at = now() WHERE collection = 'credits' AND id = $1`, [id, JSON.stringify(rec)]);
        return rec;
      });
      if (changed) { n++; if (FILES && existsSync(join(ROOT, "credits", `${id}.json`))) writeJson(join(ROOT, "credits", `${id}.json`), changed); }
    }
  } else {
    const dir = join(ROOT, "credits");
    const files = (() => { try { return readdirSync(dir).filter((f) => f.startsWith("k_") && f.endsWith(".json")); } catch { return null; } })();
    if (files === null) return report.push("credits: absent");
    for (const f of files) {
      const rec = readJson(join(dir, f));
      if (!isObj(rec) || !matches(rec.email)) continue;
      n++;
      if (!dry) { eraseCreditRec(rec, new Date().toISOString()); writeJson(join(dir, f), rec); }
    }
  }
  say("credits", n, "key record", "had the address removed (balance kept)", "stripped of the address");
});

// Card-checkout failure counter: keyed by a digest of the address, the keyed
// one (with STRIPE_SECRET_KEY set, the server's key) and the unkeyed one an
// older build wrote (reportFailureKeys in src/human-checkout.js).
await step("human-checkout/_failures", async () => {
  const { reportFailureKeys } = await import("../src/human-checkout.js");
  const { accountSecretFrom } = await import("../src/credits-account.js");
  const fk = reportFailureKeys(email, accountSecretFrom(process.env.STRIPE_SECRET_KEY));
  const keys = [...new Set([fk.key, fk.legacy].filter(Boolean))];
  let n = 0;
  for (const key of keys) {
    if (PG) {
      const T = `${sdb.stateDbSchema()}.records`;
      const r = dry
        ? await sdb.stateQuery(`SELECT 1 FROM ${T} WHERE collection = 'human-checkout' AND id = '_failures' AND body ? $1`, [key])
        : await sdb.stateQuery(`UPDATE ${T} SET body = body - $1::text, updated_at = now() WHERE collection = 'human-checkout' AND id = '_failures' AND body ? $1 RETURNING body`, [key]);
      n += r.rowCount;
      const p = join(ROOT, "human-checkout", "_failures.json");
      if (!dry && r.rowCount && FILES && existsSync(p)) writeJson(p, r.rows[0].body);
    } else {
      const p = join(ROOT, "human-checkout", "_failures.json");
      const idx = readJson(p);
      if (!isObj(idx)) return report.push("human-checkout/_failures: absent");
      if (Object.hasOwn(idx, key)) { n++; if (!dry) { delete idx[key]; writeJson(p, idx); } }
    }
  }
  say("human-checkout/_failures", n, "failure counter", "deleted");
});
report.push("monitor-runs.json, human-checkout sessions, credits _sessions: store no email (nothing to do)");
// The receipt log (src/receipt-log.js): kept by decision, and /privacy says so.
{
  const { RECEIPT_STORE_DAYS } = await import("../src/receipt-store.js");
  keptLines.push(`receipt log: kept by decision, not walked by this run. The hash of each logged receipt stays until it is ${RECEIPT_STORE_DAYS} days old, and the daily roots stay and are published; a hash shows no wallet, tool or amount, and /privacy says an erase request does not remove them`);
}

console.log(`${dry ? "[dry run] " : ""}erase ${email} in ${PG ? `the state database (schema ${sdb.stateDbSchema()})${FILES ? ` and the files under ${ROOT}` : ""}` : `the files under ${ROOT}`}`);
for (const line of report) console.log(" -", line);
console.log(`KEPT (what stays${dry ? ", or would stay," : ""} of this person, why and until when):`);
for (const line of keptLines.length ? keptLines : ["(nothing)"]) console.log(" -", line);
console.log("NOT CHECKED (what this run could not look at; each one fails the run):");
for (const line of notCheckedLines.length ? notCheckedLines : ["(nothing)"]) console.log(" -", line);
if (PG && !dry) console.log("Confirm: run again with --dry after the next monitor tick; every store must report 0.");
if (!PG && !dry) console.log("File stores: the server must have been stopped for this run (a running file-backed server rewrites whole files).");
console.log("Reminder: delete the customer in the Stripe dashboard for the processor's copy; email delivery logs at the provider expire on their own schedule.");
if (PG) await sdb.closeStateDb().catch(() => {});
process.exit(failures ? 1 : 0);
