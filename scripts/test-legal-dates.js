// /terms, /privacy and /dpa each say "last updated <date>" and that the date marks
// the current version. /terms changed three times after its date (truth audit
// 2026-10-02) because nothing tied the date to the text. This pins a hash of
// each page's source with the date line removed: edit the text, and this test
// fails until the date is bumped AND the pin below is updated with it.
import "./lib/offline-stores.js";
import "./lib/own-data-dir.js"; // before any src/ import: runs at once (scripts/test-date-rot.js) must not share one (see the file)
import { serverSource } from "./lib/server-source.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { stripScripts, stripTags } from "./lib/html-text.js";
import { createHash } from "node:crypto";
import { REV, repinOf, sameDayRev, orderRefusal as orderRefusalOn, rewrittenIn, mainHistory, fetchMainArgs } from "./lib/legal-dates-history.js";

// The date follows the text a reader sees with every optional switch off: a
// paragraph shown only while a switch is on (the Circle Gateway batched
// option, the public settlement index, the direct inference upstream's
// sentence, Third parties item and location exception, the CASHCAT refund
// sentence while the CASHCAT accept is on, the buyer-origin sentence while
// BUYER_ORIGIN_SOURCES is loaded) moves the sha, not
// the date, until that switch ships on. The prepaid credits sales text
// (CREDITS_SALES) carries its own date instead, CREDITS_SALES_TERMS_DATE in
// src/credits-sales.js, which both pages print while sales are on and a
// checkout records: move it with any change to that text. The item about a
// buyer's own upstream key (UPSTREAM_KEY) does the same with
// UPSTREAM_KEY_TERMS_DATE in src/upstream-key.js, where its text lives. The
// X reply watch's /privacy item (X_REPLY_WATCH) carries X_REPLY_WATCH_PRIVACY_DATE
// in src/x-reply-watch.js the same way, pinned by its "x-reply-watch" render. While the public settlement index disclosure renders,
// each page prints the later of this date and FACILITATOR_PUBLIC_INDEX_SINCE
// (scripts/test-public-index-copy.js). Our EU and UK representatives
// (PRIVACY_EU_REPRESENTATIVE, PRIVACY_UK_REPRESENTATIVE) print only while set:
// their sentences move the source sha, and while set each page prints the
// later of its date and the appointment's "since" (src/privacy-representatives.js).
// The request board's /terms and /privacy items (REQUEST_BOARD, off by default)
// live in src/request-board-legal.js and carry REQUEST_BOARD_TERMS_DATE
// (2026-12-30), pinned by the "request-board" render. Off, neither page's
// rendered text changes, so the dates here stand and only the source hashes
// moved.
const PINS = {
  // The weekly seller note's text (SELLER_WEEKLY_NOTE, off by default) lives in
  // src/seller-weekly-note-legal.js, hashed with both pages. Off with no
  // record held, neither page's rendered text changes, so the dates here stand
  // and only the source hashes moved; while it is served each page prints the
  // later of its date and WEEKLY_NOTE_TERMS_DATE (withWeeklyNoteDate;
  // scripts/test-seller-weekly-note.js). The first purchase email's sentences
  // (SELLER_FIRST_SALE_MAIL, off by default) are in the same file with a date of
  // their own, FIRST_SALE_TERMS_DATE.
  // The refund sentences /terms prints live in src/refund-terms.js (the
  // conformance document reads them too), so that file is hashed with it.
  // Both print the credits figures (src/credits-figures.js), so it is hashed with them.
  // The paragraph and the sentence about a credits top-up paid from a wallet
  // (CREDITS_MPP_PURCHASE, off by default) live in src/credits-purchase-copy.js,
  // hashed with both pages; while the route sells, each page prints the later
  // of its date and CREDITS_PURCHASE_TERMS_DATE (src/credits-sales.js
  // withCreditsPurchaseDate). Off, neither page's rendered text changes, so
  // the dates here stand and only the source hashes moved. The same holds for
  // the three /terms sentences that read otherwise while the route sells (the
  // refund on request, the daily limit, the wind-down): off, each is the
  // sentence the page had (scripts/test-credits-purchase-surfaces.js).
  // The seller free preview's /terms paragraph (SELLER_FREE_PREVIEW, off by default) lives in
  // src/seller-free-preview-copy.js under FREE_PREVIEW_PRIVACY_DATE; off, the rendered page is
  // unchanged (the "off" render below), so only this source hash moved (the import and the call).
  "src/terms.js": { date: "2026-12-30", sha: "433302f964ccd3b0", with: ["src/refund-terms.js", "src/credits-figures.js", "src/aws-unanswered-copy.js", "src/credits-purchase-copy.js", "src/seller-weekly-note-legal.js"] },
  // The receipt log's /privacy item (RECEIPT_LOG, off by default) lives in
  // src/receipt-log-legal.js under its own date, RECEIPT_LOG_LEGAL_DATE in
  // src/receipt-log-switch.js; off, the rendered page is unchanged (the "off"
  // render below), so only this source hash moved
  // (scripts/test-receipt-log-hardening.js holds the item and its date).
  "src/privacy.js": { date: "2027-01-01", sha: "03ad932e105ff5c3", with: ["src/credits-figures.js", "src/credits-purchase-copy.js", "src/seller-weekly-note-legal.js"] },
};
let pass = 0, fail = 0;
const TODAY = new Date().toISOString().slice(0, 10);
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
export function bodyHash(src) { return createHash("sha256").update(src.replace(DATE_LINE, "last updated <date>.")).digest("hex").slice(0, 16); }

ok("2026-11-03" > "2026-11-02" && "2026-12-01" > "2026-11-30", "control: ISO dates compare as strings");
ok(bodyHash("x last updated 2026-01-01. y") === bodyHash("x last updated 2026-02-02. y") && bodyHash("x last updated 2026-01-01. y") !== bodyHash("x last updated 2026-01-01. z"),
  "control: the hash ignores the date and sees a text change");
for (const [file, pin] of Object.entries(PINS)) {
  const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const date = (src.match(DATE_LINE) || [])[1];
  ok(date === pin.date, `${file}: the page says last updated ${date}, pinned ${pin.date}`);
  // A page dated ahead of its ship day tells readers (and the sitemap's
  // lastmod) a version exists that does not: never later than today, UTC.
  ok(Boolean(date) && date <= TODAY, `${file}: last updated ${date} is not after today (${TODAY} UTC)`);
  const h = bodyHash([src, ...(pin.with || []).map((f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8"))].join("\n"));
  ok(h === pin.sha, `${file}: text unchanged since ${pin.date} (hash ${h}; if you changed the text, bump the date in the page and set date + sha here)`);
}
// The rendered pages, with every optional switch off and with the switches
// that add text on (credit sales, the connector sign-in, signed agent
// requests, a buyer's own upstream key): each render's text (its date set aside) is pinned to the date it
// prints. A text change, in any variant, needs a new date: the history below
// is append-only (a new [date, hash] row with a later date), and where the
// main branch is at hand the test also reads main's history and fails when a
// row main already has was rewritten (a changed hash under an old date).
// A row tagged "aside" hashes the main content with the shared footer set
// aside (the footer's links follow switches, never the page's text); an
// untagged row hashes it with the footer, as every row did before. A row
// tagged "aside" at the SAME date as the untagged row before it is a re-pin of
// that text under the new hashing, not a change: it holds only while the
// off render still matches the off history's untagged row at that date and
// the re-pinned hash is the off render's own (the text that date pinned),
// and once a later row follows it, only as a row main already holds.
// A SAME-DAY REVISION (a fourth element, "rev2"): a page whose text changed
// twice in one UTC day keeps that day's date, so the second text is a second
// row at the same date. It is allowed only as a row APPENDED straight after
// the row it revises, with that row's tag and another hash, once per date
// (a "rev2" row never follows a "rev2" row), and, where main is at hand, only
// when main's history already holds the row it revises, unchanged (the
// main-history check below still refuses a rewrite of that row). A revision
// main does not hold yet carries today's date (UTC); with main not at hand,
// any revision does. A same-date row with no marker is refused as before.
const RENDERED = {
  terms: { "free-preview": [["2026-12-30", "7e8be76828b0b6ff", "aside"]], "free-preview-request-board": [["2026-12-30", "0516cd6d78432e3a", "aside"]], "request-board": [["2026-12-30", "cbbcaa64f7a7821d", "aside"]], off: [["2026-11-23", "dedbcbe56eb589b9"], ["2026-11-24", "8fed2f147ef1ee84"], ["2026-11-25", "696c00279ca432d1"], ["2026-11-28", "30a6542d7c940d08"], ["2026-11-29", "268dbf8f2d3d7d3e"], ["2026-11-30", "de5d235f477f7bd2", "aside"], ["2026-12-01", "3be3e4c64e4e11cf", "aside"], ["2026-12-02", "2fb824ea122448d2", "aside"], ["2026-12-04", "0dd9dd84d9ff4eff", "aside"], ["2026-12-05", "269fb8bd9f7db8f4", "aside"], ["2026-12-06", "5047b097e3b76670", "aside"], ["2026-12-07", "4b64b8ba382b1f8e", "aside"], ["2026-12-08", "ab585e85f4ba6109", "aside"], ["2026-12-09", "b3725096126c9856", "aside"], ["2026-12-10", "ab68b6a70174bb17", "aside"], ["2026-12-12", "7b169d5303a1ed07", "aside"], ["2026-12-14", "7d408de3303a2397", "aside"], ["2026-12-15", "e26271d9dd276be2", "aside"], ["2026-12-19", "006fedb39e3c35b0", "aside"], ["2026-12-25", "ca920e9f73c71326", "aside"], ["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], on: [["2026-11-23", "6907ed67b19327fe"], ["2026-11-24", "df3b68735a710e89"], ["2026-11-25", "61a8acc63764b77a"], ["2026-11-26", "58e3293b8fb4a807"], ["2026-11-28", "d4c4d34242fcf578"], ["2026-11-29", "6661b6f080742f15"], ["2026-11-30", "ec29b23e9066b10a", "aside"], ["2026-12-01", "0255ab7ec9142ecf", "aside"], ["2026-12-02", "a049e47edf7b9185", "aside"], ["2026-12-04", "4561ccc027de360c", "aside"], ["2026-12-05", "cfc7fa0cb7dc7396", "aside"], ["2026-12-06", "90e217a0dc9b4338", "aside"], ["2026-12-07", "9968ace9b81863f3", "aside"], ["2026-12-08", "bbcfd1d7b933cca3", "aside"], ["2026-12-09", "607fa0b61ce42200", "aside"], ["2026-12-10", "48e31b77ea7c352b", "aside"], ["2026-12-12", "bb8ee94a569fd877", "aside"], ["2026-12-14", "35a5b49412a74662", "aside"], ["2026-12-15", "1467a0408f622d35", "aside"], ["2026-12-19", "fe7e9119c91fd0a3", "aside"], ["2026-12-25", "d2e4b526142740a9", "aside"], ["2026-12-27", "7ae6c2cfd9e05a56", "aside"], ["2026-12-29", "c8c852a693bf1695", "aside"], ["2026-12-30", "5d58362c6427a004", "aside"]], credits: [["2026-12-02", "befef3531b1b888a", "aside"], ["2026-12-04", "f8a79b4848840ef4", "aside"], ["2026-12-05", "ff470bcae9e3a5f4", "aside"], ["2026-12-06", "108a30c2f8a55893", "aside"], ["2026-12-07", "979477b6a7ca70f0", "aside"], ["2026-12-08", "c05a87f60314f799", "aside"], ["2026-12-09", "5238936f443b1838", "aside"], ["2026-12-10", "74968bd4142eb596", "aside"], ["2026-12-12", "544a66921f0cf3ab", "aside"], ["2026-12-14", "a8f53260a799474f", "aside"], ["2026-12-15", "32d11ad1ef21c909", "aside"], ["2026-12-19", "6e4a7dfa04a4dc39", "aside"], ["2026-12-25", "506f822434ac8eda", "aside"], ["2026-12-27", "ea68e0366500b30d", "aside"], ["2026-12-29", "677bd5ca7b1d7d5b", "aside"], ["2026-12-30", "df1e872569057837", "aside"]], "bot-auth": [["2026-12-02", "2fb824ea122448d2", "aside"], ["2026-12-04", "0dd9dd84d9ff4eff", "aside"], ["2026-12-05", "269fb8bd9f7db8f4", "aside"], ["2026-12-06", "5047b097e3b76670", "aside"], ["2026-12-07", "4b64b8ba382b1f8e", "aside"], ["2026-12-08", "ab585e85f4ba6109", "aside"], ["2026-12-09", "b3725096126c9856", "aside"], ["2026-12-10", "ab68b6a70174bb17", "aside"], ["2026-12-12", "7b169d5303a1ed07", "aside"], ["2026-12-14", "7d408de3303a2397", "aside"], ["2026-12-15", "e26271d9dd276be2", "aside"], ["2026-12-19", "006fedb39e3c35b0", "aside"], ["2026-12-25", "ca920e9f73c71326", "aside"], ["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], "upstream-key": [["2026-12-02", "e8ed2bbe6c50647b", "aside"], ["2026-12-04", "100043003eac47da", "aside"], ["2026-12-05", "428056ac3fa82675", "aside"], ["2026-12-06", "09d89a117ec542b3", "aside"], ["2026-12-07", "dec87bb6598d7c6f", "aside"], ["2026-12-08", "51014af55744bf7a", "aside"], ["2026-12-09", "7a33a0b7d82d9f6f", "aside"], ["2026-12-10", "0b54429dd76b155c", "aside"], ["2026-12-12", "09740ae027914ac0", "aside"], ["2026-12-14", "2a661f3fbcd28763", "aside"], ["2026-12-15", "130a95c0ee7a51ea", "aside"], ["2026-12-19", "900c494791d4e083", "aside"], ["2026-12-25", "c2560a705220ef93", "aside"], ["2026-12-27", "4d8e03a48abdd32e", "aside"], ["2026-12-30", "f22e362ee0008b15", "aside"]], referral: [["2026-12-02", "3e6baa20be32837f", "aside"], ["2026-12-04", "0cbdbf8e378ad1ba", "aside"], ["2026-12-05", "0716ca98a747f3f0", "aside"], ["2026-12-06", "36e8864ed4a2b67e", "aside"], ["2026-12-07", "5d0d020b41959a40", "aside"], ["2026-12-08", "3d063c1df0067575", "aside"], ["2026-12-09", "5919e2c2392bf649", "aside"], ["2026-12-10", "535a1bcce7266dab", "aside"], ["2026-12-12", "fed165fbe1c3ea4d", "aside"], ["2026-12-14", "d64670a181f7225c", "aside"], ["2026-12-15", "6f1d7708aa0670cc", "aside"], ["2026-12-19", "4a241ac720bee623", "aside"], ["2026-12-25", "e22e3a0da972c8e4", "aside"], ["2026-12-27", "cad4da56ee38446c", "aside"], ["2026-12-30", "c96596c5ac8ea6fc", "aside"]], "on-referral": [["2026-12-02", "2586c86d2efa0f9f", "aside"], ["2026-12-04", "c33069d861fb2d2e", "aside"], ["2026-12-05", "d5cdc9c18bc65a95", "aside"], ["2026-12-06", "0b65ddff0d0725d0", "aside"], ["2026-12-07", "fe58434b134cd43c", "aside"], ["2026-12-08", "69ec61356968cfb5", "aside"], ["2026-12-09", "aa02b97eabacbb93", "aside"], ["2026-12-10", "2c97017bf3b2dc6b", "aside"], ["2026-12-12", "c550d13eb9089e01", "aside"], ["2026-12-14", "bfaf438bf8555a95", "aside"], ["2026-12-15", "6a70e397c6301097", "aside"], ["2026-12-19", "24c92e992c157bd0", "aside"], ["2026-12-25", "2d4910f2672599fd", "aside"], ["2026-12-27", "5b2ee5d6d6a6ae6c", "aside"], ["2026-12-29", "dc9965be968b7b43", "aside"], ["2026-12-30", "0594db50939e8325", "aside"]], lightning: [["2026-12-09", "804151a08dc060c2", "aside"], ["2026-12-10", "feb7ebc93e9f8b2f", "aside"], ["2026-12-12", "433417cbb83fbd23", "aside"], ["2026-12-14", "3ff1c82e7bac9528", "aside"], ["2026-12-15", "be22be6befed573e", "aside"], ["2026-12-19", "5fa4a84318773bad", "aside"], ["2026-12-25", "e8a3de5f80eb5f8e", "aside"], ["2026-12-27", "1b95d9fb743d1788", "aside"], ["2026-12-30", "c667166800c58a58", "aside"]], sponsored: [["2026-12-10", "94395249b1882718", "aside"], ["2026-12-12", "bf7730b043580b2b", "aside"], ["2026-12-14", "eb74a623e21c902d", "aside"], ["2026-12-15", "644f48e7b190f1ef", "aside"], ["2026-12-19", "5b7d06a9fa6fe80d", "aside"], ["2026-12-25", "02e9a3f1081527b2", "aside"], ["2026-12-27", "d91eba01909267da", "aside"], ["2026-12-30", "f65cc0f9235635cb", "aside"]], onramp: [["2026-12-10", "7b3da26fc0f73894", "aside"], ["2026-12-12", "0a2dc24a8e9a2b91", "aside"], ["2026-12-14", "72142812eaea24e6", "aside"], ["2026-12-15", "988522fcf737c364", "aside"], ["2026-12-19", "f36b83ed8a9fdc80", "aside"], ["2026-12-25", "57098212fe087715", "aside"], ["2026-12-27", "8f1be233af182146", "aside"], ["2026-12-30", "6996dbf10853e885", "aside"]], "form-inbox": [["2026-12-11", "08219e400b39a877", "aside"], ["2026-12-12", "3f419164f2c709e0", "aside"], ["2026-12-14", "fab425c9755b0757", "aside"], ["2026-12-15", "f5692c80a12a75d1", "aside"], ["2026-12-19", "4e2f6dfcb148db0f", "aside"], ["2026-12-25", "5a59f7f6e5f14689", "aside"], ["2026-12-27", "526754345bec3cd2", "aside"], ["2026-12-30", "ab9e431b3c8e3986", "aside"]], "blocking-domains": [["2026-12-10", "ab68b6a70174bb17", "aside"], ["2026-12-12", "7b169d5303a1ed07", "aside"], ["2026-12-14", "7d408de3303a2397", "aside"], ["2026-12-15", "e26271d9dd276be2", "aside"], ["2026-12-19", "006fedb39e3c35b0", "aside"], ["2026-12-25", "ca920e9f73c71326", "aside"], ["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], "x-reply-watch": [["2026-12-14", "7d408de3303a2397", "aside"], ["2026-12-15", "e26271d9dd276be2", "aside"], ["2026-12-19", "006fedb39e3c35b0", "aside"], ["2026-12-25", "ca920e9f73c71326", "aside"], ["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], a2a: [["2026-12-28", "cc094be19e5789df"], ["2026-12-30", "d1905cd42ce73952"]], "page-speed": [["2026-12-15", "e26271d9dd276be2", "aside"], ["2026-12-19", "006fedb39e3c35b0", "aside"], ["2026-12-25", "ca920e9f73c71326", "aside"], ["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], "buyer-origin": [["2026-12-15", "e26271d9dd276be2", "aside"], ["2026-12-19", "006fedb39e3c35b0", "aside"], ["2026-12-25", "ca920e9f73c71326", "aside"], ["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], "seller-ads": [["2026-12-17", "644f48e7b190f1ef", "aside"], ["2026-12-19", "5b7d06a9fa6fe80d", "aside"], ["2026-12-22", "5b7d06a9fa6fe80d"], ["2026-12-25", "02e9a3f1081527b2"], ["2026-12-27", "d91eba01909267da"], ["2026-12-30", "f65cc0f9235635cb"]], "sponsored-seller-ads": [["2026-12-17", "644f48e7b190f1ef", "aside"], ["2026-12-19", "5b7d06a9fa6fe80d", "aside"], ["2026-12-22", "5b7d06a9fa6fe80d"], ["2026-12-25", "02e9a3f1081527b2"], ["2026-12-27", "d91eba01909267da"], ["2026-12-30", "f65cc0f9235635cb"]], "credits-seller-ads": [["2026-12-25", "d9d5150d1d04ee7d", "aside"], ["2026-12-27", "da27ac12cb9fd8a5", "aside"], ["2026-12-29", "cf03228e5ca54d75", "aside"], ["2026-12-30", "c06961e3b204f6c1", "aside"]], "credits-crypto": [["2026-12-25", "506f822434ac8eda", "aside"], ["2026-12-27", "ea68e0366500b30d", "aside"], ["2026-12-29", "677bd5ca7b1d7d5b", "aside"], ["2026-12-30", "df1e872569057837", "aside"]], "demand-text": [["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], "last-answer": [["2026-12-27", "ea68e0366500b30d", "aside"], ["2026-12-29", "677bd5ca7b1d7d5b", "aside"], ["2026-12-30", "df1e872569057837", "aside"]], "wallet-pay": [["2026-12-27", "eddbc553538dcef3", "aside"], ["2026-12-30", "48e2ff0a504122f9", "aside"]], newsletter: [["2026-12-27", "776174e56efe4fb3", "aside"], ["2026-12-30", "7d8440f003726403", "aside"]] },
  privacy: { "free-preview": [["2026-12-30", "5365f93e6f1461b9", "aside"], ["2027-01-01", "6cf207f82eb7182d", "aside"]], "free-preview-request-board": [["2026-12-30", "955537c6add5973c", "aside"], ["2027-01-01", "5708bbf8facdd920", "aside"]], "request-board": [["2026-12-30", "ad51e53c2cb3ace5", "aside"], ["2027-01-01", "c6298415f16c9ec7", "aside"]], off: [["2026-11-23", "8eb5da157cfca4c9"], ["2026-11-24", "0b275a7bdc3bc4ee"], ["2026-11-25", "cad695c8dc1c700d"], ["2026-11-26", "2910e5ab1b4758b6"], ["2026-11-27", "78ea72c6271c2e9b"], ["2026-11-28", "8663c916125e9b3c"], ["2026-11-29", "8f70a3e18ba26aa1"], ["2026-11-30", "f5cb1ba095258434", "aside"], ["2026-12-01", "e9321f66438688ea", "aside"], ["2026-12-02", "b996a7a2c4ecbf1a", "aside"], ["2026-12-04", "f0aba3b16aae5b03", "aside"], ["2026-12-05", "4bf50d5e3ff6cbe3", "aside"], ["2026-12-06", "654b71053e4cfb02", "aside"], ["2026-12-08", "1a003813db03f969", "aside"], ["2026-12-09", "f909091ac712fe2e", "aside"], ["2026-12-10", "740b674d1fbf69e8", "aside"], ["2026-12-11", "144a755aba986e15", "aside"], ["2026-12-12", "41ef333196c612ad", "aside"], ["2026-12-13", "4198c13a90ecbad3", "aside"], ["2026-12-14", "8804d06d87d5200c", "aside"], ["2026-12-15", "e1fe3be6cec5ed79", "aside"], ["2026-12-16", "21c6c7e2966bec11", "aside"], ["2026-12-17", "421175950657a057", "aside"], ["2026-12-19", "87cdb286a14d719b", "aside"], ["2026-12-21", "99cff59067e9539a", "aside"], ["2026-12-28", "a8d02a71fa4c795f", "aside"], ["2026-12-29", "eabc731703fbe0a4", "aside"], ["2026-12-30", "666d32c7b8b360ec", "aside"], ["2027-01-01", "a6e192f9ab052b72", "aside"]], on: [["2026-11-23", "3554b6aa8e5e5916"], ["2026-11-24", "e990e3381282fd66"], ["2026-11-25", "b24420d56f278b75"], ["2026-11-26", "d61fcb07d2c4efc0"], ["2026-11-27", "5216daa1f3d4fc2b"], ["2026-11-28", "5409296ed90bbc1e"], ["2026-11-29", "badaa1aa48e7082c"], ["2026-11-30", "c91b819f5e41250f", "aside"], ["2026-12-01", "4ef8254a25438119", "aside"], ["2026-12-02", "bcf9889984a9c906", "aside"], ["2026-12-04", "bdb3e907e4704971", "aside"], ["2026-12-05", "b02f9830557b4a5a", "aside"], ["2026-12-06", "383ada87a4f65885", "aside"], ["2026-12-08", "5474504a6eb42fb6", "aside"], ["2026-12-09", "d2895ac96150877e", "aside"], ["2026-12-10", "9439799d2d046188", "aside"], ["2026-12-11", "c24077e8a7306134", "aside"], ["2026-12-12", "56ba19efb2ce15b9", "aside"], ["2026-12-13", "ff40fbc0f227558f", "aside"], ["2026-12-14", "82003f0986967b07", "aside"], ["2026-12-15", "deef2ee527c6e7a3", "aside"], ["2026-12-16", "6bef13adfa3d8c89", "aside"], ["2026-12-17", "5cb42dfb770941ee", "aside"], ["2026-12-19", "25339f43ab891e6b", "aside"], ["2026-12-21", "202894e0c76e80d4", "aside"], ["2026-12-25", "0daa238f3ce6ee79", "aside"], ["2026-12-27", "b4746493539ad93d", "aside"], ["2026-12-28", "b732990405d19e6c", "aside"], ["2026-12-29", "4d862c92058e8800", "aside"], ["2026-12-30", "b6b35f5c5d50e871", "aside"], ["2027-01-01", "4f026e97a4542e52", "aside"]], credits: [["2026-12-01", "17725f7ac869b7fc", "aside"], ["2026-12-02", "fbbf1e3f5756f3fd", "aside"], ["2026-12-04", "22f0d1f0e2bbc525", "aside"], ["2026-12-05", "b62826d7f481da74", "aside"], ["2026-12-06", "61198f435ab917f7", "aside"], ["2026-12-08", "a2a7cea9b16c74e7", "aside"], ["2026-12-09", "7dca1bd9ea2a8212", "aside"], ["2026-12-10", "0977f6ccc7545147", "aside"], ["2026-12-11", "fe1febdaa66957db", "aside"], ["2026-12-12", "648988adb9026323", "aside"], ["2026-12-13", "efc8c4aa9d65c048", "aside"], ["2026-12-14", "f936b6cf543d8316", "aside"], ["2026-12-15", "5b8efc1026a36bfb", "aside"], ["2026-12-16", "2b8a0b50db462cd4", "aside"], ["2026-12-17", "d816e908e45c42af", "aside"], ["2026-12-19", "a379a0c9cdadc368", "aside"], ["2026-12-21", "8fd0722f32545ab2", "aside"], ["2026-12-25", "da28ff443d9a685c", "aside"], ["2026-12-27", "fb3e73b5cafc0d8c"], ["2026-12-28", "b77c6553bc288b16", "aside"], ["2026-12-29", "f2ab5b297febdce8", "aside"], ["2026-12-30", "171db0810c655fd7", "aside"], ["2027-01-01", "c312d73b9154207e", "aside"]], "bot-auth": [["2026-12-01", "5c56b09f00ec3286", "aside"], ["2026-12-02", "85da508c2041950c", "aside"], ["2026-12-04", "5576340233166157", "aside"], ["2026-12-05", "9dd57b75153d2162", "aside"], ["2026-12-06", "0303fd85f140d12b", "aside"], ["2026-12-08", "fbcf029dd28be5dd", "aside"], ["2026-12-09", "81a8ec771ef2f4f2", "aside"], ["2026-12-10", "36929113247c087d", "aside"], ["2026-12-11", "579a933a559c4d46", "aside"], ["2026-12-12", "3f99220ea280fee7", "aside"], ["2026-12-13", "004df0fa3afbde7d", "aside"], ["2026-12-14", "d1e226d352459ced", "aside"], ["2026-12-15", "3bc23b78610887bd", "aside"], ["2026-12-16", "c517744da511578f", "aside"], ["2026-12-17", "324b7bd514732ae9", "aside"], ["2026-12-19", "a0dc0bfd09d3b2f5", "aside"], ["2026-12-21", "2486dc654ffd6a73", "aside"], ["2026-12-28", "2d776f7061dfa3db", "aside"], ["2026-12-29", "3d0fae09b2eaf985", "aside"], ["2026-12-30", "0d4f9d722c90b0a4", "aside"], ["2027-01-01", "5eef1f63888fb778", "aside"]], "upstream-key": [["2026-12-01", "f38f9cbae8b97e7b", "aside"], ["2026-12-02", "879dd0d5486cee69", "aside"], ["2026-12-04", "22ff00cbacdf1983", "aside"], ["2026-12-05", "e7128b13ae379456", "aside"], ["2026-12-06", "0cf567f4a8437758", "aside"], ["2026-12-08", "7b8295273930f298", "aside"], ["2026-12-09", "d8f8fca938b6a1d3", "aside"], ["2026-12-10", "3e13a022124711ee", "aside"], ["2026-12-11", "68992cb6c89495c3", "aside"], ["2026-12-12", "554078a8b654bc7c", "aside"], ["2026-12-13", "0627fb2e8a26f66f", "aside"], ["2026-12-14", "29babf5b2550f698", "aside"], ["2026-12-15", "bc538cffb06baed5", "aside"], ["2026-12-16", "265587c9030ef947", "aside"], ["2026-12-17", "ba34c1361f6edfc1", "aside"], ["2026-12-19", "5f65c8616ac8f526", "aside"], ["2026-12-21", "b8ab8353f982d5a8", "aside"], ["2026-12-28", "83b7cc0b13041b84", "aside"], ["2026-12-29", "c0674f33c51c2bb6", "aside"], ["2026-12-30", "a0c867266249237f", "aside"], ["2027-01-01", "501616f1d6348585", "aside"]], referral: [["2026-12-01", "547028a3a0af9591", "aside"], ["2026-12-02", "02378f19936fbc14", "aside"], ["2026-12-04", "7114630ec4f42dee", "aside"], ["2026-12-05", "24f0612a085131ce", "aside"], ["2026-12-06", "fd1a307ee235f656", "aside"], ["2026-12-08", "d3a70023b8eca052", "aside"], ["2026-12-09", "2177a8518ca287a0", "aside"], ["2026-12-10", "431dce096618b8f9", "aside"], ["2026-12-11", "f43c0fe6b2520ecc", "aside"], ["2026-12-12", "e11474528ce3dbce", "aside"], ["2026-12-13", "8806eff72fe4b906", "aside"], ["2026-12-14", "956eee444ed48e6e", "aside"], ["2026-12-15", "6534db2f989642c2", "aside"], ["2026-12-16", "bf8d94946e28b715", "aside"], ["2026-12-17", "84d790545e78353e", "aside"], ["2026-12-19", "ac416f426ab49580", "aside"], ["2026-12-21", "9e8e1245e909a296", "aside"], ["2026-12-28", "5ce1b6a469994ca3", "aside"], ["2026-12-29", "1279ace1b9e261dd", "aside"], ["2026-12-30", "9af95249207daf85", "aside"], ["2027-01-01", "d80eb9e8ce64a460", "aside"]], "on-referral": [["2026-12-01", "fa389da0594542f4", "aside"], ["2026-12-02", "2cca03dc6faf4cd1", "aside"], ["2026-12-04", "f298ab696a1acdcc", "aside"], ["2026-12-05", "bc6ca6c3943f7e68", "aside"], ["2026-12-06", "6308cb210c49dc7b", "aside"], ["2026-12-08", "eea551f571eaf2c0", "aside"], ["2026-12-09", "8fedde108d6313e0", "aside"], ["2026-12-10", "7382d444669899ff", "aside"], ["2026-12-11", "893be21fee5510a3", "aside"], ["2026-12-12", "7e265542d7e390e8", "aside"], ["2026-12-13", "9db299f86807b4a1", "aside"], ["2026-12-14", "3d2801cc37ed90af", "aside"], ["2026-12-15", "a610d7401242b1a6", "aside"], ["2026-12-16", "39fa0bbd292cd793", "aside"], ["2026-12-17", "8d481023f4d1feaf", "aside"], ["2026-12-19", "d61637578a360400", "aside"], ["2026-12-21", "fb6205b1244dff54", "aside"], ["2026-12-25", "9fa5fc6608cea2d3", "aside"], ["2026-12-27", "642fa239aa1d3453", "aside"], ["2026-12-28", "173d2ef3dc15ac19", "aside"], ["2026-12-29", "4417b3771cbd4d66", "aside"], ["2026-12-30", "4fe78bb54b844247", "aside"], ["2027-01-01", "6c41389ea41dce74", "aside"]], lightning: [["2026-12-09", "ae04729a8215517f", "aside"], ["2026-12-10", "6309e1e091066e42", "aside"], ["2026-12-11", "e35560adcb923e7f", "aside"], ["2026-12-12", "41789630d0ebe566", "aside"], ["2026-12-13", "a63c35b83704b17e", "aside"], ["2026-12-14", "17b89c060b7e2981", "aside"], ["2026-12-15", "d640867aaf9f63ca", "aside"], ["2026-12-16", "b2aad1fe9fef3dc7", "aside"], ["2026-12-17", "85af4e78e7a50fb2", "aside"], ["2026-12-19", "ba94dd12aa28c90e", "aside"], ["2026-12-21", "e7ffa073ca498a84", "aside"], ["2026-12-28", "34022dcd1a53940e", "aside"], ["2026-12-29", "2dd63b80dcccc746", "aside"], ["2026-12-30", "1d3cf23d12ff455f", "aside"], ["2027-01-01", "f0a166842113bdf9", "aside"]], sponsored: [["2026-12-10", "051c2e146f95d833", "aside"], ["2026-12-11", "ea5ef9f8260cd41f", "aside"], ["2026-12-12", "8d970f2552396ed0", "aside"], ["2026-12-13", "2e65df5fb5a2a4e5", "aside"], ["2026-12-14", "f406acfef02c52b4", "aside"], ["2026-12-15", "d75354de705d04ca", "aside"], ["2026-12-16", "623ab183de67ca32", "aside"], ["2026-12-17", "efa527c7d00aef7f", "aside"], ["2026-12-19", "e4f3f50a317184f7", "aside"], ["2026-12-21", "e1736ea52740ae15", "aside"], ["2026-12-28", "d40a5a9af3f054e1", "aside"], ["2026-12-29", "b9bf871f221c3608", "aside"], ["2026-12-30", "4aaef093010e47a1", "aside"], ["2027-01-01", "0f56d1c715398f0f", "aside"]], onramp: [["2026-12-10", "ee6760e7d0497840", "aside"], ["2026-12-11", "c044da90b1c722a3", "aside"], ["2026-12-12", "4d8a9e6fb60dc01c", "aside"], ["2026-12-13", "4d71aa37cbb24bde", "aside"], ["2026-12-14", "8754cdab5c66dc85", "aside"], ["2026-12-15", "4cf91b0bfe7e4a54", "aside"], ["2026-12-16", "6fcfc7e1692af23e", "aside"], ["2026-12-17", "ea8f68027651e6fd", "aside"], ["2026-12-19", "6a6bf02118166ac2", "aside"], ["2026-12-21", "442eb74c5e56e1bf", "aside"], ["2026-12-28", "089b65783630b612", "aside"], ["2026-12-29", "d214357084f0a421", "aside"], ["2026-12-30", "5c3163895fbca365", "aside"], ["2027-01-01", "d8061312c2011783", "aside"]], "form-inbox": [["2026-12-11", "6102e971f8f65cd5", "aside"], ["2026-12-12", "3ce99543c3714ad6", "aside"], ["2026-12-13", "7f7cda8da43b6212", "aside"], ["2026-12-14", "e16ab9a9afb928cd", "aside"], ["2026-12-15", "fb734ede27a3dc12", "aside"], ["2026-12-16", "fe89e4f3cfd8790f", "aside"], ["2026-12-17", "9928c17c5d5a72fd", "aside"], ["2026-12-19", "22904edfdceb87aa", "aside"], ["2026-12-21", "3dca331dd57029cc", "aside"], ["2026-12-28", "cf6fb40371e89177", "aside"], ["2026-12-29", "f246d5a6a9d4c730", "aside"], ["2026-12-30", "8aedfae8de959b99", "aside"], ["2027-01-01", "7123c1bc4b2cbda3", "aside"]], "blocking-domains": [["2026-12-11", "69fd3e44cf1f197e", "aside"], ["2026-12-12", "c1d722c688812af6", "aside"], ["2026-12-13", "2fbdc60b40b36c49", "aside"], ["2026-12-14", "a9ff2f0761b2bbd2", "aside"], ["2026-12-15", "9261a8c7f2092c23", "aside"], ["2026-12-16", "f5d551169d545d55", "aside"], ["2026-12-17", "db1893b8a5a2e679", "aside"], ["2026-12-19", "37a61fb8ce2fe886", "aside"], ["2026-12-21", "2d9d8a5bc9b1f630", "aside"], ["2026-12-28", "9563b8f91a90320f", "aside"], ["2026-12-29", "9aa3cd24877ab68f", "aside"], ["2026-12-30", "540b8955c8d8192c", "aside"], ["2027-01-01", "383dc276ed9ce202", "aside"]], "x-reply-watch": [["2026-12-14", "4cda4ec2918b8f22", "aside"], ["2026-12-15", "d761c5a5c62ce1cd", "aside"], ["2026-12-16", "bf72300de3b8ae0b", "aside"], ["2026-12-17", "2154e4cc0ef7ab8e", "aside"], ["2026-12-19", "861542304eb2b9c0", "aside"], ["2026-12-21", "f561ef412bd2d044", "aside"], ["2026-12-28", "27b0f03f62f969f9", "aside"], ["2026-12-29", "c56b13b9325ba669", "aside"], ["2026-12-30", "8a9b664371b1ddb7", "aside"], ["2027-01-01", "25f5adff61ca78af", "aside"]], a2a: [["2026-12-28", "7c59301a9f578607"], ["2026-12-29", "5c374f6d50719507"], ["2026-12-30", "2a59758a7273df0b"], ["2027-01-01", "9755fa966d212e2d"]], "page-speed": [["2026-12-15", "f2b7d0639fdaa903", "aside"], ["2026-12-16", "5bd320e44a40bbcf", "aside"], ["2026-12-17", "0dd7a0fba7ce7056", "aside"], ["2026-12-19", "090f38219a4f7f65", "aside"], ["2026-12-21", "6fef4e15d9cf9291", "aside"], ["2026-12-28", "43ac698e40dca837", "aside"], ["2026-12-29", "9814da5b85c7e063", "aside"], ["2026-12-30", "ede301698ecd24e0", "aside"], ["2027-01-01", "925e4f734eb51d1a", "aside"]], "buyer-origin": [["2026-12-16", "37d7ec3e94ecf97e", "aside"], ["2026-12-17", "e2582e62407c4fa1", "aside"], ["2026-12-19", "76d03cf840da3b84", "aside"], ["2026-12-21", "126308c093f35cfb", "aside"], ["2026-12-28", "a3d54b01ebfa3c41", "aside"], ["2026-12-29", "69c48241aa667c8d", "aside"], ["2026-12-30", "3a6c5b18c4e12022", "aside"], ["2027-01-01", "f355c87bc4a66fbf", "aside"]], "seller-ads": [["2026-12-17", "df021bf6533dbd6c", "aside"], ["2026-12-19", "403f55f3b5023cb9", "aside"], ["2026-12-21", "cbf8efa9e90c09fd", "aside"], ["2026-12-22", "128ceba181bb305b"], ["2026-12-27", "2c4bfcf306972fcb"], ["2026-12-28", "c9dc697437818995", "aside"], ["2026-12-29", "0707e0d09b8392df", "aside"], ["2026-12-30", "a1226ee4f1c44419", "aside"], ["2026-12-30", "c9a3d61c847ce841", "aside", "rev2"], ["2027-01-01", "1748d7e246c34238", "aside"]], "sponsored-seller-ads": [["2026-12-17", "691b3daf2534c150", "aside"], ["2026-12-19", "203cb80eca3a1f16", "aside"], ["2026-12-21", "8cf375e636ddf0b3", "aside"], ["2026-12-22", "d2f750fb8a4cb33c"], ["2026-12-27", "56064083d7c60787"], ["2026-12-28", "2e34bfb891429b0f", "aside"], ["2026-12-29", "779c01c05094e858", "aside"], ["2026-12-30", "76522ba2c18e01a3", "aside"], ["2026-12-30", "966bd15a688870c3", "aside", "rev2"], ["2027-01-01", "e652d56fe37c472a", "aside"]], "credits-seller-ads": [["2026-12-25", "c66fee0ef01b4ee5", "aside"], ["2026-12-27", "c850d2f7bf2225f8", "aside"], ["2026-12-28", "d16ee42d4cf83d60", "aside"], ["2026-12-29", "8e1abe875387065a", "aside"], ["2026-12-30", "3a73f26c165cc9d1", "aside"], ["2026-12-30", "af2a5c5a5fd62621", "aside", "rev2"], ["2027-01-01", "36beacc87d07db88", "aside"]], "credits-crypto": [["2026-12-25", "b20da6de2de9c02d", "aside"], ["2026-12-27", "e1ebafb2c04a0ace"], ["2026-12-28", "40047b1a83cf2e8c", "aside"], ["2026-12-29", "4f68f5b2b95bb5d4", "aside"], ["2026-12-30", "e03b6acf68b5e87a", "aside"], ["2027-01-01", "fcadab7c6e6dfa9f", "aside"]], "demand-text": [["2026-12-28", "9233539e54a2acf4", "aside"], ["2026-12-29", "2c3ec01ca7bdbfc4", "aside"], ["2026-12-30", "a8dc341566faccbe", "aside"], ["2027-01-01", "1a09bde420b53db7", "aside"]], "last-answer": [["2026-12-28", "b56d0ba51f0b1044", "aside"], ["2026-12-29", "af609820c93644a8", "aside"], ["2026-12-30", "82de835a5b030170", "aside"], ["2027-01-01", "626e030a4bd79b34", "aside"]], "wallet-pay": [["2026-12-28", "4c600cc868e7b072", "aside"], ["2026-12-29", "c1f6cf2a74e5de3e", "aside"], ["2026-12-30", "7e826d99b893472d", "aside"], ["2027-01-01", "2cff6231eef01cf5", "aside"]], newsletter: [["2026-12-28", "f1ee621c86f19960", "aside"], ["2026-12-29", "caaae1783511d25e", "aside"], ["2026-12-30", "4df5b7fbf3ccb3f7", "aside"], ["2027-01-01", "8eb3c6f83ed8870e", "aside"]] },
  dpa: { "free-preview": [["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "free-preview-request-board": [["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "request-board": [["2026-11-25", "f2425114421ddfba"], ["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], off: [["2026-11-25", "f2425114421ddfba"], ["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], on: [["2026-11-25", "f2425114421ddfba"], ["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], credits: [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "bot-auth": [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "upstream-key": [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], referral: [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "on-referral": [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], lightning: [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], sponsored: [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], onramp: [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "form-inbox": [["2026-12-11", "e3452506c752bee1", "aside"], ["2026-12-14", "e040d026628fee8d", "aside"], ["2026-12-16", "13fdd674c6f26aa7", "aside"], ["2026-12-17", "ac985048be9d1cd3", "aside"], ["2026-12-28", "51c7baa6ff792b7c", "aside"], ["2027-01-01", "11abe86a6c463409", "aside"]], "blocking-domains": [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "x-reply-watch": [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], a2a: [["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "page-speed": [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "buyer-origin": [["2026-11-30", "4d9081a64430a054", "aside"], ["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "seller-ads": [["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "sponsored-seller-ads": [["2026-12-16", "a9b6120c9fee704e", "aside"], ["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "credits-seller-ads": [["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "credits-crypto": [["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "demand-text": [["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "62990672f0ae7293", "aside"], ["2027-01-01", "5774042248157e23", "aside"]], "last-answer": [["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], "wallet-pay": [["2026-12-17", "1b45c3452b503cdc", "aside"], ["2026-12-28", "4c9a7e2008c2fdcd", "aside"], ["2027-01-01", "d9ee4b7f586b7286", "aside"]], newsletter: [["2026-12-28", "b37bc52aebd385de", "aside"], ["2027-01-01", "420c18c74b13e36b", "aside"]] },
};
{
  process.env.UPSTREAM_KEY_TEST_FIXTURE = "1";
  const { termsPage } = await import("../src/terms.js");
  const { privacyPage } = await import("../src/privacy.js");
  const { dpaPage } = await import("../src/dpa.js");
  // Reports of child sexual exploitation have their own address on both pages
  // (the trusted-flagger channel), beside the general abuse address.
  for (const [page, html] of [["terms", termsPage("https://agent402.tools")], ["privacy", privacyPage("https://agent402.tools")]]) {
    ok(/Report child sexual exploitation to\s+<a href="mailto:safety@agent402\.tools">safety@agent402\.tools<\/a>\./.test(html) && html.includes('href="mailto:help@agent402.tools"'), `${page}: names safety@agent402.tools for child sexual exploitation reports, beside help@`);
  }
  const SWITCHES = ["CREDITS_SALES", "MCP_OAUTH", "WEB_BOT_AUTH", "UPSTREAM_KEY"];
  // The /privacy item about a buyer's own key is written from the served
  // catalog (the tools that take one), so the render is handed a catalog that
  // holds one: without it the item is empty and its text is pinned by nothing.
  // No served tool takes one, so the render is handed the test fixture's
  // (src/upstream-key.js, the UPSTREAM_KEY_TEST_FIXTURE seam, set before the
  // pages import that module).
  const { configureUpstreamKeys, upstreamKeyPrivacyItem, UPSTREAM_KEY_FIXTURE_SLUG } = await import("../src/upstream-key.js");
  configureUpstreamKeys({ catalog: { a: { slug: UPSTREAM_KEY_FIXTURE_SLUG, price: "$0.005" }, b: { slug: "hash", price: "$0.001" } } });
  // The renders pinned. Besides every switch off and the four above on
  // together: each of the three that add text by themselves alone (the
  // connector sign-in is sold only with credits, so it has no render of its
  // own), and the referral channel (src/referral-gate.js referralOffered: all
  // eight settings usable), alone and beside the four. A paragraph one
  // switch shows and another hides is in a render here, so its text cannot
  // change under a date that stays.
  const REFERRAL_ON = { REFERRAL_PAY_TO: "0x00000000000000000000000000000000000000a1", REFERRAL_FACILITATOR_URL: "https://facilitator.example", REFERRAL_SIGNER_KEY: `0x${"11".repeat(32)}`, REFERRAL_SLUGS: "hash", REFERRAL_SETUP_URL: "https://setup.example/.well-known/referral", REFERRAL_COMMISSION_BPS: "default:1000", REFERRAL_MERCHANT_ID: "1", REFERRAL_PAYOUT_ADDRESS: "0x00000000000000000000000000000000000000b2" };
  const ALL_ON = Object.fromEntries(SWITCHES.map((k) => [k, "on"]));
  // Lightning on (src/lightning-config.js lightningAnyEnabled: the MPP method
  // with its wallet, network, challenge secret and store; the test wallet and
  // the memory store stand in): /terms and /privacy print Lightning sentences
  // only then, as production does.
  const LIGHTNING_ON = { MPP_LIGHTNING: "on", LIGHTNING_WALLET_MNEMONIC: "test-fake:legal-dates", LIGHTNING_MEMORY_STORE: "on", LIGHTNING_NETWORK: "mainnet", MPP_SECRET_KEY: "legal-dates-test-secret-not-real" };
  // Sponsored listings on (src/sponsored-listing-copy.js): the /terms ranking
  // item and the /privacy offers item, which carry SPONSORED_TERMS_DATE.
  // Seller ads on (src/seller-ads-copy.js): the same /terms item and their own
  // /privacy item, which carry SELLER_ADS_TERMS_DATE, alone and beside the sponsored listings.
  // The Onramp link on (src/onramp-session.js onrampConfig: all three
  // settings set): /privacy and /terms describe it only then.
  const ONRAMP_ON = { CDP_ONRAMP_PROJECT_ID: "legal-dates-project", CDP_ONRAMP_API_KEY_ID: "legal-dates-key-id", CDP_ONRAMP_API_KEY_SECRET: "legal-dates-not-a-secret" };
  // Form inboxes while they may hold data (src/form-inbox-copy.js: FORM_INBOX
  // on with its key): the /privacy item and retention sentence, the /terms
  // item and the /dpa clauses, which carry FORM_INBOX_TERMS_DATE.
  const FORM_INBOX_ON = { FORM_INBOX: "on", FORM_INBOX_KEY: "ab".repeat(32) };
  // The newsletter on (src/newsletter-form.js newsletterOn): its /privacy
  // sentences (src/newsletter-copy.js), under NEWSLETTER_TERMS_DATE.
  const NEWSLETTER_ON = { NEWSLETTER: "on", EMAIL_FROM: "news@example.test", RESEND_API_KEY: "legal-dates-not-a-key", COMPANY_POSTAL_ADDRESS: "1 Test Road", NEWSLETTER_SECRET: "legal-dates-test-secret-not-real" };
  // Buyer origin sources loaded (src/buyer-origin.js buyerOriginOn: read once
  // at boot, so each render loads the setting it is given): /privacy names the
  // sales ledger's buyer-origin label only then; /terms and /dpa unchanged.
  const BUYER_ORIGIN_ON = { BUYER_ORIGIN_SOURCES: JSON.stringify([{ label: "legal-dates", hosts: ["example.test"] }]) };
  const { loadBuyerOriginSources, buyerOriginOn } = await import("../src/buyer-origin.js");
  const VARIANTS = { off: {}, "free-preview": { SELLER_FREE_PREVIEW: "on" }, "free-preview-request-board": { SELLER_FREE_PREVIEW: "on", REQUEST_BOARD: "on" }, "request-board": { REQUEST_BOARD: "on" }, on: ALL_ON, credits: { CREDITS_SALES: "on" }, "bot-auth": { WEB_BOT_AUTH: "on" }, "upstream-key": { UPSTREAM_KEY: "on" }, referral: REFERRAL_ON, "on-referral": { ...ALL_ON, ...REFERRAL_ON }, "demand-text": { DEMAND_TEXT_SHOWN_SINCE: "2026-12-28T00:00:00Z" }, lightning: LIGHTNING_ON, sponsored: { SPONSORED_LISTINGS: "on" }, "seller-ads": { SELLER_ADS: "on" }, "sponsored-seller-ads": { SPONSORED_LISTINGS: "on", SELLER_ADS: "on" }, "credits-seller-ads": { CREDITS_SALES: "on", SELLER_ADS: "on" }, "credits-crypto": { CREDITS_SALES: "on", CREDITS_CRYPTO: "on" }, onramp: ONRAMP_ON, "form-inbox": FORM_INBOX_ON, "blocking-domains": { BLOCKING_DOMAINS: "on" }, "x-reply-watch": { X_REPLY_WATCH: "on" }, "wallet-pay": { WALLET_PAY_BUTTON: "on" }, "last-answer": { CREDITS_SALES: "on", CREDITS_LAST_ANSWER: "on" }, a2a: { A2A_ENDPOINT: "on" }, "page-speed": { CF_WEB_ANALYTICS_TOKEN: "0123456789abcdef0123456789abcdef" }, "buyer-origin": BUYER_ORIGIN_ON, newsletter: NEWSLETTER_ON };
  const VARIANT_KEYS = [...SWITCHES, "REQUEST_BOARD", "SELLER_FREE_PREVIEW", "A2A_ENDPOINT", "DEMAND_TEXT_SHOWN_SINCE", ...Object.keys(REFERRAL_ON), ...Object.keys(LIGHTNING_ON), ...Object.keys(ONRAMP_ON), ...Object.keys(FORM_INBOX_ON), ...Object.keys(NEWSLETTER_ON), "BLOCKING_DOMAINS", "BLOCKING_DOMAINS_MIN_CALLERS", "SPONSORED_LISTINGS", "SELLER_ADS", "CREDITS_CRYPTO", "CREDITS_PERSONAL_US", "CREDITS_PERSONAL_ALL", "CREDITS_STARTER_BALANCE", "X_REPLY_WATCH", "X_REPLY_WATCH_KEEP_DAYS", "WALLET_PAY_BUTTON", "CREDITS_LAST_ANSWER", "CF_WEB_ANALYTICS_TOKEN", "BUYER_ORIGIN_SOURCES", "STATE_DATABASE_URL", "NODE_ENV", "FREE_MODE"];
  const keep = Object.fromEntries(VARIANT_KEYS.map((k) => [k, process.env[k]]));
  const { referralOffered } = await import("../src/referral-gate.js");
  const { lightningAnyEnabled } = await import("../src/lightning-config.js");
  const texts = {}; // page -> variant -> the main text rendered
  // Main's history, where git and main are at hand (a shallow checkout has none).
  // A shallow checkout (a CI lane's) has no origin/main: it is brought in once, refs only, before main is called absent
  // (scripts/lib/legal-dates-history.js). The three cases, with the reader and the fetch handed in (no network):
  {
    const SRC = 'x\nconst RENDERED = {\n  terms: { off: [["2026-01-01", "aaaa"]] },\n};\ny', calls = [];
    const at = mainHistory({ show: () => { calls.push("show"); return SRC; }, fetch: () => { calls.push("fetch"); } });
    ok(at.how === "main at hand" && at.main.terms.off[0][1] === "aaaa" && calls.join() === "show", "control: with main in the checkout its history is read and nothing is fetched");
    let n = 0; calls.length = 0;
    const got = mainHistory({ show: () => { calls.push("show"); if (n++ === 0) throw new Error("no such ref"); return SRC; }, fetch: () => { calls.push("fetch"); } });
    ok(got.how === "main fetched" && got.main.terms.off[0][0] === "2026-01-01" && calls.join() === "show,fetch,show", "control: without it main is fetched once and read again");
    ok(fetchMainArgs(true).includes("--depth=1") && !fetchMainArgs(false).some((x) => /^--depth/.test(x)) && fetchMainArgs(false).at(-1) === "+refs/heads/main:refs/remotes/origin/main", "control: the fetch is shallow only in a checkout that is already shallow, so a full clone keeps its history");
    calls.length = 0;
    const none = mainHistory({ show: () => { calls.push("show"); throw new Error("no such ref"); }, fetch: () => { calls.push("fetch"); throw new Error("offline"); } }), noneCalls = calls.join();
    const odd = mainHistory({ show: () => "no table here", fetch: () => { calls.push("fetch-odd"); } });
    ok(none.how === "main not at hand" && none.main === null && noneCalls === "show,fetch,show" && odd.main === null && odd.how === "main not at hand", "control: a fetch that fails is swallowed, tried once, and main is then not at hand; so is a main whose file holds no table");
  }
  const { main, how: mainHow } = mainHistory();
  console.log(`note - main's history: ${mainHow}`);
  // The text a reader sees in the page's main content: scripts, styles, tags
  // and the shared site chrome (header, nav, footer) set aside.
  const mainText = (html, { footer = true } = {}) => {
    const m = /<main[\s\S]*?<\/main>/.exec(String(html));
    let main = m ? m[0] : String(html);
    // The shell's own trail (added to a page that renders none) and section tabs are chrome too.
    main = main.replace(/<div class="ml-crumb-auto">[\s\S]*?<\/nav><\/div>/g, "").replace(/<nav class="ml-tabs"[\s\S]*?<\/nav>/g, "");
    // The arrow the shell puts after an off-site link (.ml-out, aria-hidden) is decoration, not text.
    main = main.replace(/<span class="ml-out" aria-hidden="true">[^<]*<\/span>/g, "");
    if (!footer) main = main.replace(/<footer\b[\s\S]*?<\/footer>/g, "");
    return stripTags(stripScripts(main)).replace(/\s+/g, " ").trim();
  };
  const renderHash = (html, aside = false) => createHash("sha256").update(mainText(html, { footer: !aside }).replace(DATE_LINE, "last updated <date>.")).digest("hex").slice(0, 16);
  /** Why a history's order is refused, or null (scripts/lib/legal-dates-history.js), read against today unless a day is given. */
  // The day a revision main does not hold yet must carry is the real calendar's, on purpose: a run whose clock
  // is moved ahead reads it back from the move the preload really made (globalThis.__clockShiftMs,
  // scripts/lib/clock-shift-preload.js), never from CLOCK_SHIFT_DAYS: the variable can be set with no
  // preload loaded, and then the clock is not moved at all.
  const REAL_TODAY = new Date(Date.now() - (Number(globalThis.__clockShiftMs) || 0)).toISOString().slice(0, 10);
  const orderRefusal = (rows, mainRows = null, today = REAL_TODAY) => orderRefusalOn(rows, mainRows, today);
  // Controls for the same-day revision, on histories of their own.
  {
    const d = "2026-12-30", order = (rows, mainRows) => orderRefusal(rows, mainRows, d), held = [["2026-12-29", "aaaa", "aside"], [d, "bbbb", "aside"]], revised = [...held, [d, "cccc", "aside", REV]];
    ok(order(revised, held) === null && order(revised, null) === null && rewrittenIn({ p: { v: held } }, { p: { v: revised } }).length === 0 && rewrittenIn({ p: { v: revised } }, { p: { v: revised } }).length === 0, "control: one tagged same-day revision appended after the row main holds is accepted, before and after main holds it too");
    const rewrote = [held[0], [d, "xxxx", "aside"], [d, "cccc", "aside", REV]];
    ok(rewrittenIn({ p: { v: held } }, { p: { v: rewrote } }).join() === `p v ${d} (aside)` && order(rewrote, held) !== null && rewrittenIn({ p: { v: held } }, { p: { v: [held[0], [d, "cccc", "aside"]] } }).length === 1 && rewrittenIn({ p: { v: revised } }, { p: { v: [...held, [d, "dddd", "aside", REV]] } }).join() === `p v ${d} (aside) (${REV})`, "control: a rewritten row of main is still refused, with a revision after it or in its place, and so is a rewritten revision");
    ok(order([...revised, [d, "dddd", "aside", REV]], held) !== null && order([...revised, [d, "dddd", "aside", "rev3"]], held) !== null && order([...revised, [d, "dddd", "aside"]], held) !== null, "control: a second revision on the same date is refused, under any marker or none");
    ok(order([...held, [d, "cccc", "aside"]], held) !== null && order([...held, [d, "cccc"]], held) !== null && order([["2026-12-29", "aaaa"], ["2026-12-29", "aaa2", "aside"]], null) === null, "control: a same-date row without the marker is refused (the footer re-pin of an untagged row is the one older exception)");
    ok(order([...held, [d, "bbbb", "aside", REV]], held) !== null && order([...held, [d, "cccc", undefined, REV]], held) !== null && order([...held, ["2026-12-31", "cccc", "aside", REV]], held) !== null && order([[d, "cccc", "aside", REV]], null) !== null && order([held[0], [d, "new1", "aside"], [d, "cccc", "aside", REV]], held) !== null, "control: a revision needs another hash, the same tag, the same date and a row before it that main already holds");
    // The day itself: a revision main does not hold yet is a change made today, so it carries today's date (UTC).
    const TODAY_MSG = /a new same-day revision must carry today's date \(UTC\)/, old = "2026-12-20", oldHeld = [["2026-12-19", "aaaa", "aside"], [old, "bbbb", "aside"]], oldRevised = [...oldHeld, [old, "cccc", "aside", REV]];
    ok(TODAY_MSG.test(orderRefusal(oldRevised, oldHeld, d) || "") && TODAY_MSG.test(orderRefusal(oldRevised, null, d) || "") && orderRefusal(oldRevised, oldRevised, d) === null && orderRefusal(oldRevised, oldHeld, old) === null && TODAY_MSG.test(orderRefusal(revised, held, "2026-12-31") || "") && orderRefusal(revised, revised, "2027-03-01") === null, "control: a same-day revision under a past date is refused unless main already holds that very row; with main not at hand, any revision not dated today is refused");
  }
  const offRenders = {}; // page -> the off render (rendered first)
  for (const variant of Object.keys(VARIANTS)) {
    for (const k of VARIANT_KEYS) delete process.env[k];
    Object.assign(process.env, VARIANTS[variant]);
    loadBuyerOriginSources(process.env, { log() {}, warn() {} });
    ok(buyerOriginOn() === (variant === "buyer-origin"), `${variant}: buyer origin sources read ${variant === "buyer-origin" ? "loaded" : "unloaded"} for this render`);
    ok(referralOffered() === /referral/.test(variant), `${variant}: the referral channel reads ${/referral/.test(variant) ? "offered" : "not offered"} for this render`);
    ok(lightningAnyEnabled() === (variant === "lightning") && (variant !== "lightning" || /a bitcoin payment over Lightning, /.test(mainText(termsPage("https://agent402.tools")))), `${variant}: Lightning reads ${variant === "lightning" ? "on, and /terms prints its sentence" : "off"} for this render`);
    if (VARIANTS[variant].UPSTREAM_KEY === "on") {
      const item = mainText(upstreamKeyPrivacyItem());
      ok(item.length > 100 && mainText(privacyPage("https://agent402.tools")).includes(item), `privacy (${variant}): the render that is pinned holds the item about a buyer's own key (${item.length} characters)`);
    } else ok(upstreamKeyPrivacyItem() === "" , `privacy (${variant}): no item about a buyer's own key`);
    for (const [page, fn] of [["terms", termsPage], ["privacy", privacyPage], ["dpa", dpaPage]]) {
      const html = fn("https://agent402.tools");
      const printed = (html.match(DATE_LINE) || [])[1];
      (texts[page] ||= {})[variant] = mainText(html, { footer: false });
      const rows = RENDERED[page][variant];
      const last = rows.at(-1);
      const aside = last[2] === "aside";
      const h = renderHash(html, aside);
      if (variant === "off") offRenders[page] = html;
      const repin = (r, i) => repinOf(rows, i);
      const refused = orderRefusal(rows, main ? main[page]?.[variant] || [] : null);
      ok(refused === null, `${page} (${variant}): the history's dates only move forward (a same-date row only re-pins an untagged one with the footer aside, or is the one tagged same-day revision of a row main holds)${refused ? `: ${refused}` : ""}`);
      // A re-pin is read against the current render while it is the newest
      // row. Once a later dated row follows it, nothing here can recompute
      // its text, so it must be a row main's history already holds, hash and
      // all: a re-pin added below a newer row (or one whose hash was edited)
      // is refused.
      for (const [i, r] of rows.entries()) {
        if (!repin(r, i)) continue;
        if (i !== rows.length - 1) {
          if (main) {
            const held = (main[page]?.[variant] || []).some((x) => x[0] === r[0] && x[1] === r[1] && x[2] === r[2]);
            ok(held, `${page} (${variant}): the ${r[0]} re-pin is followed by a later row, so main's history must already hold it unchanged`);
          } else console.log(`note - ${page} (${variant}): the ${r[0]} re-pin is followed by a later row; main's history, which must hold it, is not in this checkout`);
          continue;
        }
        const offRow = RENDERED[page].off.find((x) => x[0] === r[0] && !x[2]);
        const off = offRenders[page];
        ok(Boolean(offRow && off) && renderHash(off) === offRow[1] && renderHash(off, true) === r[1], `${page} (${variant}): the ${r[0]} re-pin with the footer aside is the off text that date pinned, unchanged`);
      }
      ok(last[0] === printed && last[1] === h, `${page} (${variant}): the rendered text is the one pinned to the date it prints (prints ${printed}, hash ${h}; pinned ${last[0]} ${last[1]}). A changed text needs a new date and a new row, never a new hash under an old date`);
    }
  }
  for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  loadBuyerOriginSources(process.env, { log() {}, warn() {} });
  // Buyer origin (src/buyer-origin.js): /privacy says a paid sale keeps a source label only while sources are loaded.
  ok(/a short name of our own for the site or client it came from/.test(texts.privacy["buyer-origin"]) && Object.keys(VARIANTS).filter((v) => v !== "buyer-origin").every((v) => !/a short name of our own for the site or client/.test(texts.privacy[v])) && texts.terms["buyer-origin"] === texts.terms.off && texts.dpa["buyer-origin"] === texts.dpa.off, "privacy: the buyer-origin sentence shows only while sources are loaded; /terms and /dpa unchanged");
  // Controls: each added render is a different page from the ones beside it,
  // so its pin holds text the others do not.
  ok(/Referral links\./.test(texts.terms.referral) && !/Referral links\./.test(texts.terms.off) && !/Referral links\./.test(texts.terms.on) && /Referral links\./.test(texts.terms["on-referral"]) && /referral link/i.test(texts.privacy.referral) && !/referral link/i.test(texts.privacy.off), "control: the referral renders carry the referral text, and the others none of it");
  ok(/api\/onramp-session/.test(texts.privacy.onramp) && /Coinbase's own page to buy USDC/.test(texts.terms.onramp) && !/onramp-session/.test(texts.privacy.off) && !/Coinbase's own page/.test(texts.terms.off) && !/onramp-session/.test(texts.privacy.on) && !/Coinbase's own page/.test(texts.terms.on) && /Link account on your computer/.test(texts.privacy.off), "control: the Onramp link is described only while its three settings are set, and the local card sentence in every render");
  ok(/Form inboxes/.test(texts.terms["form-inbox"]) && /Form inboxes/.test(texts.privacy["form-inbox"]) && /form inbox/.test(texts.dpa["form-inbox"]) && ["off", "on", "credits", "sponsored"].every((v) => !/form inbox/i.test(texts.terms[v]) && !/form inbox/i.test(texts.privacy[v]) && !/form inbox/i.test(texts.dpa[v])), "control: only the form-inbox render describes form inboxes, on all three pages");
  // The paid demand report's notice (src/demand-text-notice.js) prints on /privacy only while its date is recorded.
  ok(/can appear in a paid report about what agents ask for/.test(texts.privacy["demand-text"]) && Object.keys(VARIANTS).filter((v) => v !== "demand-text").every((v) => !/paid report about what agents ask for/.test(texts.privacy[v])), "the demand report's notice is on /privacy only in its own render");
  // The page-speed beacon (src/cdn-rum.js): its /privacy item only while
  // CF_WEB_ANALYTICS_TOKEN holds a site token. /terms and /dpa unchanged: it
  // measures visits to our own site, where we are the controller, so it is no
  // sub-processor of the addendum (src/dpa.js dpaSubprocessors).
  ok(/Cloudflare Web Analytics/.test(texts.privacy["page-speed"]) && Object.keys(VARIANTS).filter((v) => v !== "page-speed").every((v) => !/Cloudflare Web Analytics|measures how fast the page loads/.test(texts.privacy[v])) && texts.terms["page-speed"] === texts.terms.off && texts.dpa["page-speed"] === texts.dpa.off && !/Cloudflare Web Analytics/.test(texts.dpa["page-speed"]), "control: only the page-speed render carries the beacon item, on /privacy alone (never a /dpa sub-processor)");
  // The newsletter: described on /privacy only while it is on; /terms and /dpa unchanged.
  ok(["once a week", "sent through Resend", "within 3 days", "we delete the list within 30 days", "never quotes a request", "within 14 days of the signup", "except the providers that send our mail and store our data", "never adds you to the list", "for email alerts and the newsletter"].every((w) => texts.privacy.newsletter.includes(w)) && Object.keys(VARIANTS).filter((v) => v !== "newsletter").every((v) => !/newsletter/i.test(texts.privacy[v])), "control: only the newsletter render describes the newsletter, on /privacy");
  // The seller free preview link (src/seller-free-preview-legal.js): its /terms paragraph and /privacy item only while
  // SELLER_FREE_PREVIEW=on, under FREE_PREVIEW_PRIVACY_DATE, alone and beside the request board; /dpa unchanged. Off, /terms is the off text.
  {
    const TERMS = "A free preview link is an address a seller names on its own site and says is a free preview. When we looked, we saw no payment request we recognize. We cannot tell whether it is free or safe, it may answer others differently or change later, its content is the seller's own, not ours, we may stop showing it at any time, and showing it is not an endorsement and changes no ranking or routing. A seller that names one confirms that it runs the site and may show the page.";
    const words = await import("../src/seller-free-preview-copy.js"), withIt = ["free-preview", "free-preview-request-board"];
    ok(words.FREE_PREVIEW_TERMS === TERMS && words.FREE_PREVIEW_PRIVACY_DATE === "2026-12-30", "the free preview's /terms paragraph is the approved text, dated by the piece's own constant");
    ok(withIt.every((v) => texts.terms[v].includes(TERMS) && texts.privacy[v].includes(words.FREE_PREVIEW_PRIVACY) && texts.dpa[v] === texts.dpa.off) && Object.keys(VARIANTS).filter((v) => !withIt.includes(v)).every((v) => !/free preview/i.test(texts.terms[v]) && !/free preview/i.test(texts.privacy[v])), "control: only the free-preview renders carry the free preview's paragraph on /terms and its item on /privacy; /dpa is unchanged");
    ok(texts.terms["free-preview"].replace(` ${TERMS}`, "") === texts.terms.off && texts.terms["free-preview-request-board"].replace(` ${TERMS}`, "") === texts.terms["request-board"], "the paragraph is all the switch adds to /terms: without it the text is the off text (and the request board's, beside it)");
  }
  // The request board (src/request-board-legal.js): its /privacy and /terms items only while REQUEST_BOARD=on, under REQUEST_BOARD_TERMS_DATE; /dpa unchanged.
  ok(/Request board\. When you post a request we store/.test(texts.privacy["request-board"]) && /Request board\. The board is a list\./.test(texts.terms["request-board"]) && Object.keys(VARIANTS).filter((v) => !/request-board/.test(v)).every((v) => !/Request board\./.test(texts.privacy[v]) && !/Request board\./.test(texts.terms[v])) && texts.dpa["request-board"] === texts.dpa.off, "control: only the request-board render carries the request board's text, on /privacy and /terms");
  // The X reply watch (src/x-reply-watch.js): its /privacy item only while X_REPLY_WATCH=on, under its own date; /terms and /dpa unchanged.
  ok(/read the public replies to our own posts on X/.test(texts.privacy["x-reply-watch"]) && Object.keys(VARIANTS).filter((v) => v !== "x-reply-watch").every((v) => !/replies to our own posts on X/.test(texts.privacy[v])) && texts.terms["x-reply-watch"] === texts.terms.off && texts.dpa["x-reply-watch"] === texts.dpa.off, "control: only the x-reply-watch render carries the reply watch item, on /privacy alone");
  // A run's answer shown again (src/credits-last-answer.js): its /privacy sentence only while CREDITS_LAST_ANSWER=on.
  ok(/your browser keeps the run's random id, the tool, its price and the time/.test(texts.privacy["last-answer"]) && Object.keys(VARIANTS).filter((v) => v !== "last-answer").every((v) => !/the run's random id/.test(texts.privacy[v])) && texts.terms["last-answer"] === texts.terms.credits && texts.dpa["last-answer"] === texts.dpa.credits, "privacy: what the browser keeps of a run is said only while it is kept; /terms and /dpa unchanged");
  // A run from a page (src/credits-start.js): what the server keeps of it, in every render, held to the code's own times.
  {
    const { PRESS_NOTED_MS, KEPT_FILE_MS } = await import("../src/credits-start.js"), { IDEM_TTL_MS } = await import("../src/idempotency-store.js");
    ok(Object.values(texts.privacy).every((x) => /we keep the answer for up to 10 minutes \(a file\s+for about three\), so the same run can show it again\. For 24 hours we also keep a one-way hash of the run/.test(x)) && PRESS_NOTED_MS === 24 * 3600_000 && KEPT_FILE_MS === 3 * 60_000 && IDEM_TTL_MS === 10 * 60_000, "privacy: the record of a run from a page is in every render, with the times the code keeps");
    const { wishRetentionDays } = await import("../src/demand-notices.js"); // how long src/search-counts.js keeps a day
    ok(Object.values(texts.privacy).every((x) => /We delete each day's numbers after 180 days;/.test(x)) && wishRetentionDays() === 180, "privacy: a day's search counts are said to go after the days the code keeps them");
  }
  // Pay with your wallet (src/wallet-pay.js): its /privacy sentence only while WALLET_PAY_BUTTON=on, under its own date; /terms and /dpa unchanged.
  ok(/your browser keeps that signed payment and the input you sent/.test(texts.privacy["wallet-pay"]) && Object.keys(VARIANTS).filter((v) => v !== "wallet-pay").every((v) => !/browser wallet on a tool page/.test(texts.privacy[v])) && texts.terms["wallet-pay"] === texts.terms.off && texts.dpa["wallet-pay"] === texts.dpa.off, "privacy: what the browser keeps for a wallet payment is said only while the button is on; terms and dpa unchanged");
  // The A2A endpoint's tasks (src/a2a-legal.js): on /privacy and /terms only while A2A_ENDPOINT=on; /dpa unchanged.
  ok(/A task sent with a payment or a credits key also keeps one-way hashes made from that payment or key and your\s+input, so we can recognize the same message if you send it again\./.test((await import("node:fs")).readFileSync(new URL("../src/a2a-legal.js", import.meta.url), "utf8")), "/privacy (A2A) names the one-way hashes a paid task keeps");
  ok(/keeps its result or error, unless our answer says it was not kept\.\s+While it waits for payment it also keeps your input\.[^<]*You can read a task for up to 30 minutes after it is made or paid for; we delete it within 35\.[^<]*one paid from a credits key also needs that key\.[^<]*Nightly backups leave tasks out/.test(texts.privacy.a2a) && (texts.terms.a2a.match(/a task at the A2A endpoint: up to 30 minutes, unless our answer says it was not kept, and deleted within 35\)/g) || []).length === 2 && texts.dpa.a2a === texts.dpa.off && Object.keys(VARIANTS).filter((v) => v !== "a2a").every((v) => !/A2A\) endpoint|the A2A endpoint/.test(texts.privacy[v] + texts.terms[v])), "what an A2A task keeps is said on /privacy and /terms only while the endpoint is served");
  // The blocking-domains record (src/blocking-domains-copy.js): its /privacy item only while BLOCKING_DOMAINS=on; /terms and /dpa unchanged.
  ok(/Domains where a page blocks our tools/.test(texts.privacy["blocking-domains"]) && /is published or shared/.test(texts.privacy["blocking-domains"]) && !/\/api\/blocking-domains|__operator/.test(texts.privacy["blocking-domains"]) && Object.keys(VARIANTS).filter((v) => v !== "blocking-domains").every((v) => !/blocking-domains|Sites that block our tools/.test(texts.privacy[v])) && texts.terms["blocking-domains"] === texts.terms.off && texts.dpa["blocking-domains"] === texts.dpa.off, "control: only the blocking-domains render names the record, on /privacy alone");
  // Credits on sale beside seller ads: /terms carries both texts, each under a
  // date of its own (CREDITS_SALES_TERMS_DATE, SELLER_ADS_TERMS_DATE), and
  // prints the latest of the two and the page's own date, so the printed date is
  // never earlier than any of the three texts.
  {
    const { CREDITS_SALES_TERMS_DATE, USDC_REFUND_SENTENCE } = await import("../src/credits-sales.js");
    const { SELLER_ADS_TERMS_DATE } = await import("../src/seller-ads-copy.js");
    const both = texts.terms["credits-seller-ads"], own = RENDERED.terms.off.at(-1)[0], later = [own, CREDITS_SALES_TERMS_DATE, SELLER_ADS_TERMS_DATE].sort().at(-1);
    ok(both.includes(USDC_REFUND_SENTENCE) && texts.terms.credits.includes(USDC_REFUND_SENTENCE) && !texts.terms["seller-ads"].includes(USDC_REFUND_SENTENCE) && both !== texts.terms.credits && both !== texts.terms["seller-ads"], "control: the credits and seller-ads render carries the credits refund text and the seller-ads text, which neither render alone does");
    ok(RENDERED.terms["credits-seller-ads"].at(-1)[0] === later && later <= TODAY, `terms (credits-seller-ads): the page prints the latest of its own date and the two texts' (${later})`);
  }
  // Where the credits checkouts read location to decide a payment method
  // (src/credits-crypto-region.js; the sentences are in src/privacy.js and
  // carry CREDITS_SALES_TERMS_DATE). While CREDITS_CRYPTO offers the USDC
  // method, /privacy says the visitor's location and the billing locations on
  // record decide whether it is offered; while credits are on sale it says a
  // top-up billed in New York leaves that state's code on the balance. The
  // render with the method on offer is pinned as "credits-crypto".
  {
    const DECIDES = "Whether payment in USDC is offered at a credits checkout follows where you connect from and the billing state or ZIP code on record for your account's balances.";
    const READS = "to decide whether payment in USDC is offered at a credits checkout, for the tax record each sale keeps";
    const MARK = "A top-up billed in New York leaves that state's code on the balance's record, kept until that record is reduced as Retention describes, because the payment methods a checkout offers can depend on the billing locations on record for an account.";
    const sold = (v) => VARIANTS[v].CREDITS_SALES === "on";
    const all = Object.keys(VARIANTS);
    ok(texts.privacy["credits-crypto"].includes(DECIDES) && texts.privacy["credits-crypto"].includes(READS) && all.filter((v) => v !== "credits-crypto").every((v) => !texts.privacy[v].includes(DECIDES) && !/payment in USDC is offered/.test(texts.privacy[v])), "privacy: only the render with the USDC method on offer says location decides whether it is offered, for the visitor's location and the billing locations on record");
    ok(all.every((v) => texts.privacy[v].includes(MARK) === sold(v)) && all.filter(sold).length >= 4, "privacy: every render with credits on sale says a top-up billed in New York leaves the state's code on the balance, and no other render does");
    ok(![DECIDES, READS, MARK].some((t) => /\u2014/.test(t)) && texts.terms["credits-crypto"] === texts.terms.credits && texts.dpa["credits-crypto"] === texts.dpa.off, "control: the sentences carry no em dash, and /terms and /dpa read the same with the USDC method on offer");
    // With personal use sold everywhere the page said location decides "only"
    // the personal-use rule: not while it also decides the USDC method.
    const keepEnv = Object.fromEntries(VARIANT_KEYS.map((k) => [k, process.env[k]]));
    const personal = (env) => { for (const k of VARIANT_KEYS) delete process.env[k]; Object.assign(process.env, { CREDITS_SALES: "on", CREDITS_PERSONAL_US: "on", CREDITS_PERSONAL_ALL: "on" }, env); return mainText(privacyPage("https://agent402.tools"), { footer: false }); };
    const withCrypto = personal({ CREDITS_CRYPTO: "on" }), without = personal({});
    for (const [k, v] of Object.entries(keepEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    ok(/and decide that personal-use credits are not sold in a region under U\.S\. sanctions\./.test(withCrypto) && !/decide only/.test(withCrypto) && withCrypto.includes(DECIDES) && /and decide only that personal-use credits are not sold in a region under U\.S\. sanctions\./.test(without) && !without.includes(DECIDES), "privacy: location is said to decide only the personal-use rule while the USDC method is off, and both while it is on");
  }
  // A printed date moves only with the text: no render's history holds the
  // same text under two dates (a same-date re-pin changes the hashing, never
  // the date).
  {
    const moved = [];
    for (const [page, vs] of Object.entries(RENDERED)) for (const [v, rows] of Object.entries(vs)) rows.forEach((r, i) => { if (i > 0 && rows[i - 1][1] === r[1] && (rows[i - 1][2] || "") === (r[2] || "") && rows[i - 1][0] !== r[0]) moved.push(`${page} ${v} ${rows[i - 1][0]} -> ${r[0]}`); });
    ok(moved.length === 0, `no render's date moved under a text that stayed the same${moved.length ? `: ${moved.join(", ")}` : ""}`);
  }
  // The sanctions screen reads a paying address, which a Lightning payment does not name
  // (src/lightning-rail.js): /terms scopes the screen by rail and says so only while Lightning is on.
  ok(/screen the paying wallet's address against U\.S\. sanctions lists on each crypto rail whose payment names one\./.test(texts.terms.off) && /on each crypto rail whose payment names one; a bitcoin payment over Lightning names no paying address, so it is not screened that way\./.test(texts.terms.lightning) && !/names no paying address/.test(texts.terms.off), "control: /terms scopes the wallet screen to rails that name a paying address, and names Lightning only while it is on");
  ok(texts.terms.credits !== texts.terms.off &&texts.terms.credits !== texts.terms.on && texts.privacy["upstream-key"] !== texts.privacy.off && texts.privacy["upstream-key"] !== texts.privacy.on && texts.terms["on-referral"] !== texts.terms.on && texts.terms["on-referral"] !== texts.terms.referral, "control: a render with one switch on is neither the all-off page nor the all-on one");
  // Main's history, where git and main are at hand: every row main holds is
  // here unchanged, matched on its date AND its tag (a same-date re-pin is a
  // second row at that date, never a rewrite of the first).
  if (main) {
    const rewritten = rewrittenIn(main, RENDERED);
    ok(rewritten.length === 0, `no row of main's history was rewritten or dropped${rewritten.length ? `: ${rewritten.join(", ")}` : ""}`);
  } else {
    console.log("note - main's history is not in this checkout; the append-only rows above still hold the date to the text");
  }
}
// /dpa (src/dpa.js) prints DPA_DATE. The addendum grants specific prior
// authorization to the sub-processors it lists (SCC clause 9(a) option 1), and
// that list is read live from /trust (trustSubprocessors) plus the mailbox
// row: a sub-processor added, removed or changed there would read on /dpa as
// already authorized. So the page's source, its sub-processor list and its
// rendered text are pinned to DPA_DATE: any change fails here until the date
// moves (after the written request the addendum promises) and the pins with it.
const DPA_PIN = { date: "2027-01-01", sha: "85c1e25e135a4d81", subs: "717fee618e712196" };
{
  const DPA_DATE_RE = /DPA_DATE = "(\d{4}-\d{2}-\d{2})"/;
  const src = readFileSync(new URL("../src/dpa.js", import.meta.url), "utf8");
  const date = (src.match(DPA_DATE_RE) || [])[1];
  ok(date === DPA_PIN.date && date <= TODAY, `src/dpa.js: DPA_DATE ${date}, pinned ${DPA_PIN.date}, not after today (${TODAY} UTC)`);
  const h = createHash("sha256").update(src.replace(DPA_DATE_RE, 'DPA_DATE = "<date>"')).digest("hex").slice(0, 16);
  ok(h === DPA_PIN.sha, `src/dpa.js: text unchanged since ${DPA_PIN.date} (hash ${h}; if you changed the addendum, bump DPA_DATE and set date + sha here)`);
  const { dpaSubprocessors } = await import("../src/dpa.js");
  const subs = createHash("sha256").update(JSON.stringify(dpaSubprocessors().map((r) => [r.category, r.name, r.gets]))).digest("hex").slice(0, 16);
  ok(subs === DPA_PIN.subs, `/dpa sub-processors unchanged since ${DPA_PIN.date} (hash ${subs}; a new or changed sub-processor is asked for in writing first, then DPA_DATE and this pin move)`);
}
{
  const { CREDITS_SALES_TERMS_DATE } = await import("../src/credits-sales.js");
  ok(/^\d{4}-\d{2}-\d{2}$/.test(CREDITS_SALES_TERMS_DATE) && CREDITS_SALES_TERMS_DATE <= TODAY, `the credits sales text date ${CREDITS_SALES_TERMS_DATE} is a day not after today`);
}
// Turning on a switch that adds text moves the date of every page it adds to,
// to the day it was turned on, with no constant to edit (src/legal-switch-days.js).
{
  const D = await import("../src/legal-switch-days.js");
  const { withXReplyWatchDate } = await import("../src/x-reply-watch.js");
  const { withFormInboxDate } = await import("../src/form-inbox-copy.js");
  const { creditsTermsVersion } = await import("../src/credits-sales.js");
  const at = (d) => Date.parse(`${d}T09:00:00Z`);
  const KEY = { FORM_INBOX_KEY: "ab".repeat(32) };
  const line = "last updated 2027-01-10.", x = (env, today) => withXReplyWatchDate(line, { env, today }).slice(13, 23), f = (env, today) => withFormInboxDate(line, { env, today }).slice(13, 23);
  D.__resetLegalSwitchDaysForTest();
  await D.recordLegalSwitches({ X_REPLY_WATCH: false, FORM_INBOX: false }, { now: at("2027-01-12") });
  ok(x({}, "2027-01-12") === "2027-01-10" && f({}, "2027-01-12") === "2027-01-10", "the first boot with both off moves no date");
  await D.recordLegalSwitches({ X_REPLY_WATCH: true, FORM_INBOX: false }, { now: at("2027-01-15") });
  ok(x({ X_REPLY_WATCH: "on" }, "2027-01-15") === "2027-01-15" && f({}, "2027-01-15") === "2027-01-10", "X_REPLY_WATCH turned on: /privacy is dated that day, the other switch's pages are not");
  ok(D.legalSwitchMoment("X_REPLY_WATCH") === at("2027-01-15") && D.legalSwitchMoment("FORM_INBOX") === null, "the moment a switch went on is kept beside its day, and a switch that is off has none");
  D.__resetLegalSwitchDaysForTest(); // a restart
  await D.recordLegalSwitches({ X_REPLY_WATCH: true, FORM_INBOX: true }, { now: at("2027-01-20") });
  ok(D.legalSwitchMoment("X_REPLY_WATCH") === at("2027-01-15") && D.legalSwitchMoment("FORM_INBOX") === at("2027-01-20"), "a later boot keeps the first moment, and records the switch that moved then");
  ok(x({ X_REPLY_WATCH: "on" }, "2027-01-20") === "2027-01-15" && f({ FORM_INBOX: "on", ...KEY }, "2027-01-20") === "2027-01-20", "a later boot keeps the first day, and dates the switch that moved then");
  ok(x({ X_REPLY_WATCH: "on" }, "2027-01-14") === "2027-01-10", "never a date after today");
  await D.recordLegalSwitches({ X_REPLY_WATCH: false, FORM_INBOX: true }, { now: at("2027-02-01") });
  ok(x({}, "2027-02-01") === "2027-02-01", "turned off, the text is gone and the date says when");
  ok(D.legalSwitchMoment("X_REPLY_WATCH") === null, "and its moment is gone with it");
  // The three rendered pages, and the version a checkout records, on the day FORM_INBOX goes on.
  const { termsPage } = await import("../src/terms.js");
  const { dpaPage } = await import("../src/dpa.js");
  const { privacyPage } = await import("../src/privacy.js");
  D.__resetLegalSwitchDaysForTest();
  Object.assign(process.env, { FORM_INBOX: "on", ...KEY });
  await D.recordLegalSwitches({ X_REPLY_WATCH: true, FORM_INBOX: false }, { now: at("2026-12-01") });
  await D.recordLegalSwitches({ X_REPLY_WATCH: true, FORM_INBOX: true });
  for (const [page, fn] of [["privacy", privacyPage], ["terms", termsPage], ["dpa", dpaPage]]) ok((fn("https://agent402.tools").match(DATE_LINE) || [])[1] === TODAY, `/${page} is dated the day FORM_INBOX is turned on (${TODAY})`);
  ok(creditsTermsVersion() === TODAY, "and a checkout records that version of /terms");
  delete process.env.FORM_INBOX; delete process.env.FORM_INBOX_KEY;
  // SELLER_ADS: the two legal pages and the advertising terms, on the day it goes on and after it goes off.
  {
    const { withSponsoredDate, advertisingTermsPage, adTextsDate } = await import("../src/sponsored-listing-copy.js");
    const { noteSellerAdRecords } = await import("../src/sponsored-switch.js");
    const a = (env, today) => withSponsoredDate(line, { env, today }).slice(13, 23), ON = { SELLER_ADS: "on" };
    D.__resetLegalSwitchDaysForTest();
    await D.recordLegalSwitches({ SELLER_ADS: false }, { now: at("2027-01-12") });
    ok(a({}, "2027-01-12") === "2027-01-10", "SELLER_ADS off at the first boot moves no date");
    await D.recordLegalSwitches({ SELLER_ADS: true }, { now: at("2027-01-18") });
    ok(a(ON, "2027-01-18") === "2027-01-18" && adTextsDate(ON, "2027-01-20") === "2027-01-18" && a(ON, "2027-01-11") === "2027-01-10", "turned on: its pages are dated that day, never after today");
    await D.recordLegalSwitches({ SELLER_ADS: false }, { now: at("2027-02-02") });
    ok(a({}, "2027-02-03") === "2027-02-02", "turned off: the date says when");
    D.__resetLegalSwitchDaysForTest();
    const { sellerAdsPrivacyItem } = await import("../src/seller-ads-copy.js");
    ok(sellerAdsPrivacyItem({}) === "" && advertisingTermsPage("https://x.test", {}) === null, "off with no record held: no item and no terms page");
    noteSellerAdRecords(true);
    ok(/Sellers who advertise their own service/.test(sellerAdsPrivacyItem({})) && /Ads for your own service/.test(advertisingTermsPage("https://x.test", {})), "off while a record is held: the /privacy item and the advertising terms stay");
    noteSellerAdRecords(false);
    // SELLER_ADS_REVIEW changes the advertising terms' text (an ad read before it starts, or started at its
    // payment), so their date follows that switch too: two texts never share one date. /terms, /privacy and
    // /sponsored say nothing of it and keep theirs.
    const { advertisingTermsDate } = await import("../src/sponsored-listing-copy.js");
    const { sellerAdTerms, SELLER_ADS_TERMS_DATE, SELLER_AD_ABROAD_DATE, SELLER_AD_READ_FIRST_DATE, SELLER_AD_TERMS_ITEM_DATE } = await import("../src/seller-ads-copy.js");
    const READ = { SELLER_ADS: "on" }, AT_ONCE = { SELLER_ADS: "on", SELLER_ADS_REVIEW: "off" };
    ok(sellerAdTerms("https://x.test", READ) !== sellerAdTerms("https://x.test", AT_ONCE) && /When your ad starts/.test(sellerAdTerms("https://x.test", READ)), "control: the advertising terms differ with SELLER_ADS_REVIEW");
    D.__resetLegalSwitchDaysForTest();
    // The advertising terms' own words carry SELLER_AD_TERMS_ITEM_DATE from that day on, whatever is switched on; the day before, each setting's own text day.
    const termsDay = (d) => [d, SELLER_AD_TERMS_ITEM_DATE].sort().at(-1), dayBefore = new Date(Date.parse(SELLER_AD_TERMS_ITEM_DATE) - 86_400_000).toISOString().slice(0, 10);
    ok(SELLER_AD_READ_FIRST_DATE >= SELLER_AD_ABROAD_DATE && advertisingTermsDate(READ, "2027-03-01") === termsDay(SELLER_AD_READ_FIRST_DATE) && advertisingTermsDate(AT_ONCE, "2027-03-01") === termsDay(SELLER_AD_ABROAD_DATE) && advertisingTermsDate(READ, dayBefore) === SELLER_AD_READ_FIRST_DATE && advertisingTermsDate(AT_ONCE, dayBefore) === SELLER_AD_ABROAD_DATE, "with no switch day on record, read first carries the day its text was written; started at payment, that text's day; both the day the terms' own words were written, from that day on");
    const pageDay = (h) => /last updated ([\d-]+)\./.exec(withSponsoredDate(h, { env: READ, today: "2027-03-01" }))[1], itemDay = (await import("../src/seller-ads-copy.js")).SELLER_AD_PRIVACY_ITEM_DATE;
    ok(SELLER_AD_TERMS_ITEM_DATE > SELLER_AD_READ_FIRST_DATE && adTextsDate(READ, "2027-03-01") === SELLER_ADS_TERMS_DATE && pageDay("<p>last updated 2026-12-01.</p>") === SELLER_ADS_TERMS_DATE && pageDay("<p>last updated 2026-12-01.</p>Sellers who advertise their own service") === [SELLER_AD_ABROAD_DATE, itemDay].sort().at(-1), "the day the advertising terms' own words were written dates that page alone: /terms, /privacy and /sponsored keep theirs");
    await D.recordLegalSwitches({ SELLER_ADS: true, SELLER_ADS_REVIEW: false }, { now: at("2027-01-18") });
    ok(advertisingTermsDate(AT_ONCE, "2027-03-01") === "2027-01-18", "an ad started at its payment: the advertising terms carry the day SELLER_ADS went on");
    await D.recordLegalSwitches({ SELLER_ADS: true, SELLER_ADS_REVIEW: true }, { now: at("2027-02-02") });
    ok(advertisingTermsDate(READ, "2027-03-01") === "2027-02-02" && advertisingTermsDate(READ, "2027-02-01") === "2027-01-18", "SELLER_ADS_REVIEW turned to read first: the advertising terms are dated that day, never after today");
    ok(a(READ, "2027-03-01") === "2027-01-18" && adTextsDate(READ, "2027-03-01") === "2027-01-18", "/terms, /privacy and /sponsored, which say nothing of it, keep their date");
    await D.recordLegalSwitches({ SELLER_ADS: true, SELLER_ADS_REVIEW: false }, { now: at("2027-02-20") });
    ok(advertisingTermsDate(AT_ONCE, "2027-03-01") === "2027-02-20", "turned back: the date says when");
    ok(advertisingTermsDate({}, "2027-03-01") === adTextsDate({}, "2027-03-01"), "with no seller ad text served the switch dates nothing");
    // Each seller ad terms text is pinned to the date it carries: a change to the terms of an ad started at its
    // payment needs a later SELLER_AD_ABROAD_DATE, a change to the terms of an ad read first a later
    // SELLER_AD_READ_FIRST_DATE, and a new row here (append-only, like the histories above).
    const AD_TERMS = { atOnce: [["2026-12-22", "497288b68086db49"], ["2026-12-27", "330c28545e4ca5c5"], ["2026-12-28", "7f4d3b84c0c60814"]], readFirst: [["2026-12-23", "9db2f8f27cce9bf3"], ["2026-12-27", "9bf755db23324784"], ["2026-12-28", "fe0273ce0ec7e923"]] };
    const termsHash = (env) => createHash("sha256").update(sellerAdTerms("https://agent402.tools", env)).digest("hex").slice(0, 16);
    // The terms' own words (the item "When a payment is returned in full") are pinned to SELLER_AD_TERMS_ITEM_DATE, which the
    // advertising terms ALONE print: a change to them needs a later SELLER_AD_TERMS_ITEM_DATE and a new row here in every
    // variant, and moves no date of /privacy, /terms or /sponsored. Each history starts at the hash its switch's row last pinned.
    const TERMS_ROWS = { atOnce: [["2026-12-28", "7f4d3b84c0c60814"], ["2027-01-01", "6d032d0e1764e5c5"]], readFirst: [["2026-12-28", "fe0273ce0ec7e923"], ["2027-01-01", "402dcc0d8d8cb6eb"]], usdc: [["2026-12-28", "84b028b88677c540"], ["2027-01-01", "bddd97a3ef2b9ed1"]], free: [["2026-12-28", "87e0fe51843ec2b4"], ["2027-01-01", "fbb7ac6925084c83"]] };
    const termsPinned = (variant, earlier, hash) => { const rows = TERMS_ROWS[variant], newest = rows.at(-1); return rows[0][1] === earlier && newest[0] === SELLER_AD_TERMS_ITEM_DATE && newest[1] === hash && rows.every((r, i) => i === 0 || r[0] > rows[i - 1][0]); };
    for (const [variant, env, date] of [["atOnce", AT_ONCE, SELLER_AD_ABROAD_DATE], ["readFirst", READ, SELLER_AD_READ_FIRST_DATE]]) {
      const rows = AD_TERMS[variant], last = rows.at(-1);
      ok(last[0] === date && termsPinned(variant, last[1], termsHash(env)) && rows.every((r, i) => i === 0 || r[0] > rows[i - 1][0]), `the seller ad terms (${variant}) are the text pinned to ${date}, and their own words to ${SELLER_AD_TERMS_ITEM_DATE} (a text change needs a later date and a new row; now ${termsHash(env)})`);
    }
    // The /privacy item's own text is pinned to SELLER_AD_PRIVACY_ITEM_DATE, which /privacy ALONE prints: a change to the
    // item needs a later SELLER_AD_PRIVACY_ITEM_DATE and a new row here, and moves no date of the advertising terms, /terms or
    // /sponsored, and no order's terms date. Each history starts at the hash the row of its switch's texts last pinned.
    const { SELLER_AD_PRIVACY_ITEM_DATE } = await import("../src/seller-ads-copy.js");
    const ITEM_ROWS = { usdc: [["2026-12-28", "46fa06f61875b0ea"], ["2026-12-30", "056c1486731107c1"]], free: [["2026-12-28", "5a7683d0a3258901"], ["2026-12-30", "9431b4579b896486"]] };
    const itemPinned = (variant, earlier, hash) => { const rows = ITEM_ROWS[variant], newest = rows.at(-1); return rows[0][1] === earlier && newest[0] === SELLER_AD_PRIVACY_ITEM_DATE && newest[1] === hash && rows.every((r, i) => i === 0 || r[0] > rows[i - 1][0]); };
    const laterOf = (...d) => d.sort().at(-1);
    // SELLER_ADS_USDC adds text to the advertising terms and to the /privacy item: both are pinned to its own date
    // the same way, both pages print it, and the day the switch moves dates them; /terms, which says nothing of it, stays.
    {
      const { SELLER_AD_USDC_DATE, sellerAdsPrivacyItem: item } = await import("../src/seller-ads-copy.js");
      const USDC = { ...READ, SELLER_ADS_USDC: "on" }, sha = (t) => createHash("sha256").update(t).digest("hex").slice(0, 16);
      const USDC_ROWS = [["2026-12-24", "25a4fad1a1d31258", "f5ebc1ee688c1b19"], ["2026-12-27", "20600646b3e250dd", "74cc21d57864aaee"], ["2026-12-28", "84b028b88677c540", "46fa06f61875b0ea"]], last = USDC_ROWS.at(-1), now = [termsHash(USDC), sha(item(USDC))];
      ok(last[0] === SELLER_AD_USDC_DATE && termsPinned("usdc", last[1], now[0]) && itemPinned("usdc", last[2], now[1]) && now[0] !== termsHash(READ) && now[1] !== sha(item(READ)), `the texts on paying in USDC are pinned to ${SELLER_AD_USDC_DATE} (a text change needs a later date and a new row; now ${now.join(" ")})`);
      const priv = "<p>last updated 2026-12-01.</p>Sellers who advertise their own service", other = "<p>last updated 2026-12-01.</p>";
      const on = (h, env, today) => /last updated ([\d-]+)\./.exec(withSponsoredDate(h, { env, today }))[1];
      D.__resetLegalSwitchDaysForTest();
      ok(advertisingTermsDate(USDC, "2027-03-01") === termsDay(SELLER_AD_USDC_DATE) && advertisingTermsDate(USDC, dayBefore) === SELLER_AD_USDC_DATE && on(priv, USDC, "2027-03-01") === laterOf(SELLER_AD_USDC_DATE, SELLER_AD_PRIVACY_ITEM_DATE) && on(priv, READ, "2027-03-01") === laterOf(SELLER_AD_ABROAD_DATE, SELLER_AD_PRIVACY_ITEM_DATE) && on(priv, READ, SELLER_AD_ABROAD_DATE) === SELLER_AD_ABROAD_DATE && on(other, USDC, "2027-03-01") === SELLER_ADS_TERMS_DATE, "with no switch day on record the advertising terms and /privacy carry the day the USDC text was written; /terms does not");
      await D.recordLegalSwitches({ SELLER_ADS: true, SELLER_ADS_REVIEW: true, SELLER_ADS_USDC: false }, { now: at("2027-01-18") });
      await D.recordLegalSwitches({ SELLER_ADS: true, SELLER_ADS_REVIEW: true, SELLER_ADS_USDC: true }, { now: at("2027-02-10") });
      ok(advertisingTermsDate(USDC, "2027-03-01") === "2027-02-10" && on(priv, USDC, "2027-03-01") === "2027-02-10" && on(other, USDC, "2027-03-01") === "2027-01-18", "SELLER_ADS_USDC turned on: those two are dated that day, and /terms is not");
      await D.recordLegalSwitches({ SELLER_ADS: true, SELLER_ADS_REVIEW: true, SELLER_ADS_USDC: false }, { now: at("2027-02-20") });
      ok(advertisingTermsDate(READ, "2027-03-01") === "2027-02-20" && on(priv, READ, "2027-03-01") === "2027-02-20", "turned off: the date says when");
      D.__resetLegalSwitchDaysForTest();
    }
    // SELLER_ADS_FREE_WEEKS adds text to all four pages (the advertising terms, /privacy, /sponsored, /terms), each pinned to its own date the same way.
    {
      const { SELLER_AD_FREE_DATE, sellerAdsPrivacyItem: item } = await import("../src/seller-ads-copy.js"), { sponsoredPolicyPage, sponsoredTermsItem } = await import("../src/sponsored-listing-copy.js");
      const FREE = { ...READ, SELLER_ADS_FREE_WEEKS: "on", STRIPE_SECRET_KEY: "k", STRIPE_WEBHOOK_SECRET: "w", EMAIL_FROM: "a@b.test", RESEND_API_KEY: "r" }, NOT = { ...FREE, SELLER_ADS_FREE_WEEKS: "" }, sha = (t) => createHash("sha256").update(t).digest("hex").slice(0, 16);
      const policy = (env) => /<div class="sl-body">[\s\S]*?<\/div>/.exec(sponsoredPolicyPage("https://x.test", env))[0], texts = (env) => [termsHash(env), sha(item(env)), sha(policy(env)), sha(sponsoredTermsItem(env))];
      const FREE_ROWS = [["2026-12-27", "7532d8aa283d5bb9", "28452ad669a681f1", "2fdfd4e95164940f", "be33f0c15a0baf89"], ["2026-12-28", "87e0fe51843ec2b4", "5a7683d0a3258901", "2fdfd4e95164940f", "be33f0c15a0baf89"]], last = FREE_ROWS.at(-1), now = texts(FREE), without = texts(NOT);
      ok(last[0] === SELLER_AD_FREE_DATE && now.every((h, i) => (i === 0 ? termsPinned("free", last[1], h) : i === 1 ? itemPinned("free", last[2], h) : h === last[i + 1]) && h !== without[i]), `the texts on a free week are pinned to ${SELLER_AD_FREE_DATE} (a text change needs a later date and a new row; now ${now.join(" ")})`);
      ok(!/free week|Free ads|place free/i.test(sellerAdTerms("https://x.test", NOT) + item(NOT) + policy(NOT) + sponsoredTermsItem(NOT)), "with the switch off and no free ad on record no page speaks of one");
      const terms = "<p>last updated 2026-12-01.</p>", on = (env, today) => /last updated ([\d-]+)\./.exec(withSponsoredDate(terms, { env, today }))[1];
      D.__resetLegalSwitchDaysForTest();
      ok(advertisingTermsDate(FREE, "2027-03-01") === termsDay(SELLER_AD_FREE_DATE) && advertisingTermsDate(FREE, dayBefore) === SELLER_AD_FREE_DATE && on(FREE, "2027-03-01") === SELLER_AD_FREE_DATE && on(NOT, "2027-03-01") === SELLER_ADS_TERMS_DATE, "the pages carry the day that text was written while they say it");
      await D.recordLegalSwitches({ SELLER_ADS_FREE_WEEKS: false }, { now: at("2027-01-18") });
      await D.recordLegalSwitches({ SELLER_ADS_FREE_WEEKS: true }, { now: at("2027-02-25") });
      ok(advertisingTermsDate(FREE, "2027-03-01") === "2027-02-25" && on(FREE, "2027-03-01") === "2027-02-25", `and the day the switch went on (${advertisingTermsDate(FREE, "2027-03-01")}, ${on(FREE, "2027-03-01")})`);
      D.__resetLegalSwitchDaysForTest();
    }
    const today = new Date().toISOString().slice(0, 10);
    ok(advertisingTermsPage("https://x.test", READ).includes(`last updated ${advertisingTermsDate(READ, today)}.`) && advertisingTermsPage("https://x.test", AT_ONCE).includes(`last updated ${advertisingTermsDate(AT_ONCE, today)}.`), "the advertising terms page prints that date for the setting it is rendered for");
  }
  D.__resetLegalSwitchDaysForTest();
  ok(/startLegalSwitchDays\(\{ X_REPLY_WATCH: xReplyWatchOn\(\), FORM_INBOX: formInboxDataServed\(\), SELLER_ADS: sellerAdsMode\(\) !== "off", SELLER_ADS_REVIEW: sellerAdsReadFirst\(\), SELLER_ADS_USDC: sellerAdsUsdc\(\), SELLER_AD_VAT_REGISTER: vatRegisterAsked\(\), SELLER_ADS_FREE_WEEKS: sellerAdsFreeWeeks\(\), CREDITS_MPP_PURCHASE: creditsApiPurchaseOn\(\), NEWSLETTER: newsletterOn\(\), SELLER_WEEKLY_NOTE: weeklyNoteOn\(\), SELLER_FIRST_SALE_MAIL: firstSaleMailOn\(\), WALLET_PAY_BUTTON: Boolean\(walletPayPrivacySentence\(\)\), CREDITS_LAST_ANSWER: Boolean\(lastAnswerPrivacySentence\(\)\), A2A_ENDPOINT: a2aEnabled\(\), REQUEST_BOARD: requestBoardOn\(\), SELLER_FREE_PREVIEW_TERMS: freePreviewOn\(\) \}\)/.test(serverSource()), "the server records each switch at boot");
  ok(/termsDate: \(\) => advertisingTermsDate\(\),/.test(serverSource()), "an ad's order keeps the date of the advertising terms it was made under");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
