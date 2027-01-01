// A changelog entry about something a switch sells reads that switch: the
// /changelog page and /changelog.xml show it only while the switch is on,
// and CHANGELOG.md scopes its text to a server that sets it.
//   - /api/transcribe-long (TRANSCRIBE_LONG=on, src/tools/stt-kit.js
//     sttLongEnabled) has an entry, and that entry carries the switch;
//   - with the switch unset (and with a junk value) neither surface (the page
//     with its archive, and the feed) names
//     the route; with it on, both do;
//   - every item that names a switched route sits in an entry that reads
//     the switch, so a later item cannot sell it unconditionally;
//   - the markdown item names the switch.
//
//   node scripts/test-changelog-switched.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { readChangelogMd } from "./lib/changelog-md.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

delete process.env.TRANSCRIBE_LONG;
const changelogModule = await import("../src/changelog.js");
const { CHANGELOG_ENTRIES, changelogRss } = changelogModule;
const { renderedChangelogText } = await import("./lib/changelog-text.js");
// /changelog holds the recent entries and /changelog/archive every older one:
// an entry is on the site when it is on either page.
const changelogPage = (base) => renderedChangelogText(changelogModule, base);
const { sttLongEnabled } = await import("../src/tools/stt-kit.js");

// Each switched route and the switch function that sells it.
const { creditsSalesEnabled, creditsConnectorOn, creditsPromoCodesOn, creditsCryptoOn, creditsApiPurchaseOn } = await import("../src/credits-sales.js");
const { webBotAuthEnabled } = await import("../src/web-bot-auth.js");
const { tempoOusdShown } = await import("../src/changelog.js");
const { upstreamKeyEnabled, upstreamKeyAnyTool, UPSTREAM_KEY_TOOLS } = await import("../src/upstream-key.js");
const { jobNotifyEnabled } = await import("../src/job-notify.js");
const cashcat = await import("../src/cashcat-accept.js");
const { contractorReportEnabled } = await import("../src/contractor-report-switch.js");
const { sponsoredListingsEnabled, sellerAdsShown, sellerAdsUsdc, sellerAdsFreeWeeks } = await import("../src/sponsored-switch.js");
const { burnEnabled } = await import("../src/tools/video-join-kit.js");
const { formInboxOffered } = await import("../src/form-inbox-copy.js");
const { batchJobsEnabled } = await import("../src/tools/batch-kit.js");
const { freePreviewOn } = await import("../src/seller-free-preview-copy.js");
const { firstSaleMailOn } = await import("../src/seller-first-sale-copy.js");
const { requestBoardOn, requestBoardBuyOn, requestBoardOffersOn } = await import("../src/request-board-switch.js");
// `offs`: values that leave the switch off (default: unset, empty, off, yes);
// `also`: settings the switch needs beside it, set for every render.
const SWITCHED = [
  { route: "/api/transcribe-long", env: "TRANSCRIBE_LONG", on: "on", fn: sttLongEnabled },
  // Credit sales (also needs the private table, which this suite's import provides).
  { route: "/credits/account", env: "CREDITS_SALES", on: "on", fn: creditsSalesEnabled, offs: [undefined, "", "off", "no"] },
  { route: "/mcp/credits", env: "MCP_OAUTH", on: "on", fn: creditsConnectorOn, also: { CREDITS_SALES: "on" } },
  // Unset or empty now reads as usdc,ousd (src/tempo-currencies.js), so only a list without ousd leaves it off.
  { route: "OUSD", env: "TEMPO_CURRENCY", on: "usdc,ousd", fn: tempoOusdShown, offs: ["usdc", "pathusd", "usdc,pathusd"], also: { TEMPO_API_KEY: "test-key", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD" } },
  { route: "Visa CLI", env: "WEB_BOT_AUTH", on: "on", fn: webBotAuthEnabled },
  // Bring your own key (src/upstream-key.js): off by default.
  // Job-done notices (src/job-notify.js): off unless JOB_NOTIFY=on exactly.
  { route: "one signed POST", env: "JOB_NOTIFY", on: "on", fn: jobNotifyEnabled, offs: [undefined, "", "off", "yes", "ON"] },
  // Buying credits by an emailed code (the 2026-11-30 "Credits by code" entry).
  { route: "six-digit code emailed to you", env: "CREDITS_SALES", on: "on", fn: creditsSalesEnabled, offs: [undefined, "", "off", "no"] },
  // The credits spend view, sold with credits.
  { route: "/credits/spend", env: "CREDITS_SALES", on: "on", fn: creditsSalesEnabled, offs: [undefined, "", "off", "no"] },
  { route: "CREDITS_PROMO_CODES", env: "CREDITS_PROMO_CODES", on: "on", fn: creditsPromoCodesOn, also: { CREDITS_SALES: "on" } },
  // The federal contractor report (src/contractor-report-switch.js): off unless CONTRACTOR_REPORT=on.
  { route: "contractor-report", env: "CONTRACTOR_REPORT", on: "on", fn: contractorReportEnabled },
  // Sponsored listings (src/sponsored-listing.js): off unless SPONSORED_LISTINGS=on exactly.
  { route: "/sponsored", env: "SPONSORED_LISTINGS", on: "on", fn: sponsoredListingsEnabled, offs: [undefined, "", "off", "yes", "ON"] },
  // The request board (src/request-board-switch.js): each stage off unless its own switch is on exactly; the second and third need the first.
  { route: "/marketplace/requests", env: "REQUEST_BOARD", on: "on", fn: requestBoardOn, offs: [undefined, "", "off", "yes", "ON"] },
  { route: "board.post", env: "REQUEST_BOARD", on: "on", fn: requestBoardOn, offs: [undefined, "", "off", "yes", "ON"] },
  { route: "We never hold money between a buyer and a seller", env: "REQUEST_BOARD_BUY", on: "on", fn: requestBoardBuyOn, also: { REQUEST_BOARD: "on" }, offs: [undefined, "", "off", "yes", "ON"] },
  { route: "Board answers bought", env: "REQUEST_BOARD_OFFERS", on: "on", fn: requestBoardOffersOn, also: { REQUEST_BOARD: "on" }, offs: [undefined, "", "off", "yes", "ON"] },
  // Seller ads (src/seller-ads.js): off unless SELLER_ADS=on exactly.
  { route: "/sell/ads", env: "SELLER_ADS", on: "on", fn: sellerAdsShown, offs: [undefined, "", "off", "yes", "ON"] },
  { route: "we read each paid ad before it starts", env: "SELLER_ADS", on: "on", fn: sellerAdsShown, offs: [undefined, "", "off", "yes", "ON"] },
  { route: "different paying wallets the site had", env: "SELLER_ADS", on: "on", fn: sellerAdsShown, offs: [undefined, "", "off", "yes", "ON"] },
  // A free week by invitation (sellerAdsFreeWeeks): its switch, ads on sale with their keys, and ads read first.
  { route: "a seller with an invitation code from us", env: "SELLER_ADS_FREE_WEEKS", on: "on", fn: sellerAdsFreeWeeks, also: { SELLER_ADS: "on", STRIPE_SECRET_KEY: "sk_test_stub", STRIPE_WEBHOOK_SECRET: "whsec_stub", EMAIL_FROM: "ads@agent402.test", RESEND_API_KEY: "re_stub" }, offs: [undefined, "", "off", "yes", "ON"] },
  { route: "private page gives its open rate", env: "SELLER_ADS", on: "on", fn: sellerAdsShown, offs: [undefined, "", "off", "yes", "ON"] },
  // USDC on a seller ad's checkout (sellerAdsUsdc): both switches, and ads read first.
  { route: "the checkout for a seller ad can also take USDC", env: "SELLER_ADS_USDC", on: "on", fn: sellerAdsUsdc, also: { SELLER_ADS: "on" }, offs: [undefined, "", "off", "yes", "ON"] },
  // USDC on the credits checkouts: its refunds and where it is not offered.
  { route: "paid in USDC is refunded in USDC", env: "CREDITS_CRYPTO", on: "on", fn: creditsCryptoOn, also: { CREDITS_SALES: "on" } },
  { route: "a checkout opened from New York", env: "CREDITS_CRYPTO", on: "on", fn: creditsCryptoOn, also: { CREDITS_SALES: "on" } },
  // A credits top-up paid from a wallet (creditsApiPurchaseOn): the switch and all it needs.
  { route: "/api/credits/purchases", env: "CREDITS_MPP_PURCHASE", on: "on", fn: creditsApiPurchaseOn, also: { CREDITS_SALES: "on", MPP_SECRET_KEY: "test-secret", STATE_DATABASE_URL: "postgres://x", DATABASE_URL: "postgres://x", REDIS_URL: "redis://x", TEMPO_API_KEY: "test-key", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD" } },
  // Burned-in captions on video-join (src/tools/video-join-kit.js): off unless VIDEO_JOIN_BURN=on.
  // Form inboxes (src/form-inbox-switch.js): the switch with its key, sold only while credits are on sale.
  { route: "form-inbox", env: "FORM_INBOX", on: "on", fn: formInboxOffered, also: { FORM_INBOX_KEY: "cd".repeat(32), CREDITS_SALES: "on" }, offs: [undefined, "", "off", "yes", "ON", "closing"] },
  // The same switch for the 2026-12-21 masking entry, which names form inboxes in words, not by the slug.
  { route: "mask more split spellings", env: "FORM_INBOX", on: "on", fn: formInboxOffered, also: { FORM_INBOX_KEY: "cd".repeat(32), CREDITS_SALES: "on" }, offs: [undefined, "", "off"] },
  { route: "into the picture", env: "VIDEO_JOIN_BURN", on: "on", fn: burnEnabled, offs: [undefined, "", "off", "yes"] },
  // Batch calls (src/tools/batch-kit.js): off unless BATCH_JOBS=on exactly.
  { route: "BATCH_JOBS", env: "BATCH_JOBS", on: "on", fn: batchJobsEnabled, offs: [undefined, "", "off", "yes", "ON"] },
  // A seller's free preview link (src/seller-free-preview-copy.js): off unless SELLER_FREE_PREVIEW=on.
  { route: "SELLER_FREE_PREVIEW", env: "SELLER_FREE_PREVIEW", on: "on", fn: freePreviewOn, offs: [undefined, "", "off", "yes"] },
  // The first purchase email (src/seller-first-sale-copy.js): its own switch, on only beside the weekly note and its mail settings.
  { route: "SELLER_FIRST_SALE_MAIL", env: "SELLER_FIRST_SALE_MAIL", on: "on", fn: firstSaleMailOn, also: { SELLER_WEEKLY_NOTE: "on", EMAIL_FROM: "a@site.test", RESEND_API_KEY: "k", COMPANY_POSTAL_ADDRESS: "1 Road", NEWSLETTER_SECRET: "s".repeat(32), BASE_URL: "https://agent402.tools" }, offs: [undefined, "", "off", "yes"] },
];

for (const s of SWITCHED) {
  const prior = Object.fromEntries(Object.keys(s.also || {}).map((k) => [k, process.env[k]]));
  Object.assign(process.env, s.also || {});
  const entries = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes(s.route)));
  ok(entries.length > 0, `the changelog has an entry for ${s.route}`);
  ok(entries.every((e) => e.shownWhen === s.fn), `every entry that names ${s.route} is shown only while ${s.env} is on (shownWhen)`);
  ok(entries.every((e) => e.items.filter((i) => i.includes(s.route)).every((i) => i.includes(`${s.env}=${s.on}`))), `each item that names ${s.route} names the switch, so CHANGELOG.md reads true with it off`);

  const render = () => ({ page: changelogPage("https://example.test"), rss: changelogRss("https://example.test") });
  for (const v of s.offs || [undefined, "", "off", "yes"]) {
    if (v === undefined) delete process.env[s.env]; else process.env[s.env] = v;
    const { page, rss } = render();
    ok(!page.includes(s.route) && !rss.includes(s.route), `${s.env}=${v === undefined ? "(unset)" : JSON.stringify(v)}: /changelog and /changelog.xml do not name ${s.route}`);
  }
  process.env[s.env] = s.on;
  const { page, rss } = render();
  ok(page.includes(s.route) && rss.includes(s.route), `${s.env}=${s.on}: /changelog and /changelog.xml name ${s.route}`);
  delete process.env[s.env];
  for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

// Bring your own key: its entry reads upstreamKeyAnyTool (the switch AND a
// tool that takes a key). With the switch on and no such tool (this build
// lists none outside the test fixture seam), nothing names the header.
{
  const entries = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes("X-Agent402-Upstream-Key")));
  ok(entries.length > 0 && entries.every((e) => e.shownWhen === upstreamKeyAnyTool), "every entry that names X-Agent402-Upstream-Key is shown only while a route takes a key (upstreamKeyAnyTool)");
  const prev = process.env.UPSTREAM_KEY;
  process.env.UPSTREAM_KEY = "on";
  const page = changelogPage("https://example.test"), rss = changelogRss("https://example.test");
  ok(Object.keys(UPSTREAM_KEY_TOOLS).length === 0 && upstreamKeyEnabled() && !upstreamKeyAnyTool() && !page.includes("X-Agent402-Upstream-Key") && !rss.includes("X-Agent402-Upstream-Key"), "UPSTREAM_KEY=on with no tool that takes a key: /changelog and /changelog.xml do not name the header");
  if (prev === undefined) delete process.env.UPSTREAM_KEY; else process.env.UPSTREAM_KEY = prev;
}

// The CASHCAT accept is a boot-gated state (src/cashcat-accept.js), not a
// bare variable: every entry that names CASHCAT reads cashcatAcceptOn, the
// page and feed name it only while the accept is on, and the markdown item
// names ROBINHOOD_CASHCAT_ACCEPT=on.
{
  const entries = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes("CASHCAT")));
  ok(entries.length > 0 && entries.every((e) => e.shownWhen === cashcat.cashcatAcceptOn), `every entry that names CASHCAT is shown only while the accept is on (${entries.length})`);
  cashcat.setCashcatAccept();
  const offPage = changelogPage("https://example.test"), offRss = changelogRss("https://example.test");
  ok(!offPage.includes("CASHCAT") && !offRss.includes("CASHCAT"), "accept off: /changelog and /changelog.xml do not name CASHCAT");
  cashcat.setCashcatAccept({ quoter: { quote: async () => null }, treasury: "0x000000000000000000000000000000000000dEaD" });
  const onPage = changelogPage("https://example.test"), onRss = changelogRss("https://example.test");
  ok(onPage.includes("CASHCAT") && onRss.includes("CASHCAT"), "accept on: /changelog and /changelog.xml name CASHCAT");
  cashcat.setCashcatAccept();
  const mdText = readChangelogMd();
  const at = mdText.indexOf("accept in CASHCAT");
  const para = at >= 0 ? mdText.slice(mdText.lastIndexOf("\n- ", at), mdText.indexOf("\n- ", at + 1)) : "";
  ok(para.replace(/\s+/g, " ").includes("ROBINHOOD_CASHCAT_ACCEPT=on"), "the CHANGELOG.md CASHCAT item names ROBINHOOD_CASHCAT_ACCEPT=on");
}

// Durable copies of large kept answers (src/idempotency-durable.js) have no
// single X=on variable: they are made while the four IDEM_LARGE_S3_* bucket
// settings and REDIS_URL are set and IDEM_LARGE_DURABLE is not off
// (keptAnswerCopiesOn). Every item that says what such a server does reads
// that predicate and opens with the scope sentence, the page and feed carry
// the entry only while the copies are configured, and the Operations item
// that tells a self-hosting operator the settings exist is in an entry with
// no switch, shown either way.
{
  const { keptAnswerCopiesOn } = await import("../src/idempotency-durable.js");
  const SCOPE = "On a server that keeps encrypted copies of large kept answers (the `IDEM_LARGE_S3_*` settings), ";
  const SCOPE_WORDS = "On a server that keeps encrypted copies of large kept answers";
  const TITLE = "Large kept answers after a restart";
  const OPS = "A self-hosted server can keep an encrypted copy of each kept answer over 1 MB";
  const DOES = ["can be sent again after the server restarts", "a refund of the charge is recorded and held for review", "the refund lookup reads `held`"];
  const scoped = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes(SCOPE_WORDS)));
  ok(scoped.length === 1 && scoped[0].title === TITLE && scoped[0].shownWhen === keptAnswerCopiesOn, `the "${TITLE}" entry is shown only while durable copies are configured (keptAnswerCopiesOn)`);
  ok(scoped.length === 1 && scoped[0].items.length === 3 && scoped[0].items.every((i) => i.replace(/^[A-Za-z ]+: /, "").startsWith(SCOPE)), "each of its items opens with the scope sentence that names the IDEM_LARGE_S3_* settings");
  const doing = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => DOES.some((w) => i.includes(w))));
  ok(DOES.every((w) => CHANGELOG_ENTRIES.some((e) => e.items.some((i) => i.includes(w)))) && doing.every((e) => e.shownWhen === keptAnswerCopiesOn), `every item that says what the copies do sits in an entry that reads keptAnswerCopiesOn (${doing.length})`);
  const ops = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes(OPS)));
  ok(ops.length === 1 && ops[0].shownWhen === undefined && ops[0].items.find((i) => i.includes(OPS)).includes("`IDEM_LARGE_S3_*`") && !ops[0].items.some((i) => i.includes(SCOPE_WORDS)), "the Operations item that names the IDEM_LARGE_S3_* settings is in an entry with no switch, apart from the scoped items");
  const KEYS = ["REDIS_URL", "IDEM_LARGE_DURABLE", "IDEM_LARGE_S3_ENDPOINT", "IDEM_LARGE_S3_BUCKET", "IDEM_LARGE_S3_KEY_ID", "IDEM_LARGE_S3_SECRET"];
  const prior = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const BUCKET = { IDEM_LARGE_S3_ENDPOINT: "https://storage.example.test", IDEM_LARGE_S3_BUCKET: "kept", IDEM_LARGE_S3_KEY_ID: "id", IDEM_LARGE_S3_SECRET: "not-a-secret" };
  const STORE = { REDIS_URL: "redis://store.example.test:6379" };
  const renderWith = (env) => { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, env); return { on: keptAnswerCopiesOn(), page: changelogPage("https://example.test"), rss: changelogRss("https://example.test") }; };
  const OFFS = [
    ["nothing set", {}],
    ["the bucket and no shared store", BUCKET],
    ["a shared store and no bucket", STORE],
    ["a bucket setting missing", { ...BUCKET, ...STORE, IDEM_LARGE_S3_SECRET: "" }],
    ["an endpoint that is not https", { ...BUCKET, ...STORE, IDEM_LARGE_S3_ENDPOINT: "http://storage.example.test" }],
    ["IDEM_LARGE_DURABLE=off", { ...BUCKET, ...STORE, IDEM_LARGE_DURABLE: "off" }],
  ];
  for (const [label, env] of OFFS) {
    const r = renderWith(env);
    ok(!r.on && !r.page.includes(SCOPE_WORDS) && !r.rss.includes(SCOPE_WORDS) && !r.page.includes(TITLE) && !r.rss.includes(TITLE), `${label}: /changelog and /changelog.xml do not carry the durable-copy entry`);
    ok(r.page.includes(OPS) && r.rss.includes(OPS), `${label}: both surfaces still carry the Operations item about the settings`);
  }
  const on = renderWith({ ...BUCKET, ...STORE });
  ok(on.on && on.page.includes(SCOPE_WORDS) && on.rss.includes(SCOPE_WORDS) && on.page.includes(TITLE) && on.rss.includes(TITLE), "the bucket and a shared store set: /changelog and /changelog.xml carry the durable-copy entry");
  ok(on.page.includes(OPS) && on.rss.includes(OPS), "the bucket and a shared store set: both surfaces carry the Operations item too");
  for (const k of KEYS) { if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k]; }
  // CHANGELOG.md is static: each item of the group is scoped, so it reads true on a server with no bucket.
  const mdText = readChangelogMd();
  const at = mdText.indexOf(`(${TITLE})`);
  const group = at >= 0 ? mdText.slice(at, mdText.indexOf("\n### ", at)) : "";
  const mdItems = group.split("\n").filter((l) => l.startsWith("- "));
  ok(mdItems.length === 3 && mdItems.every((l) => l.startsWith(`- ${SCOPE}`)), `each CHANGELOG.md item of the durable-copy group opens with the scope sentence (${mdItems.length})`);
  const opsAt = mdText.indexOf(OPS);
  ok(opsAt >= 0 && opsAt < at, "CHANGELOG.md carries the Operations item in the release's main group, above the durable-copy group");
}

// The connector page's by-use price needs both metering switches.
{
  const WORDS = "for a tool charged by use", KEYS = ["METERED_MEDIA", "GATEWAY_METERED_BILLING"];
  const prior = KEYS.map((k) => process.env[k]);
  const shown = (media, meter) => { process.env.METERED_MEDIA = media; process.env.GATEWAY_METERED_BILLING = meter; return changelogPage("https://example.test").includes(WORDS); };
  ok(shown("on", "on") && !shown("on", "off") && !shown("off", "on") && !shown("", ""), "the connector page's by-use price line shows only while both metering switches are on");
  KEYS.forEach((k, i) => { if (prior[i] === undefined) delete process.env[k]; else process.env[k] = prior[i]; });
}

// BNB Chain needs its switch and a token: its entries read the rail's own state.
{
  const { bnbRailEnabled } = await import("../src/bnb-rail.js");
  const entries = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes("BNB Chain") && i.includes("BNB_RAIL")));
  ok(entries.length > 0 && entries.every((e) => e.shownWhen === bnbRailEnabled), `every entry that offers BNB Chain is shown only while the rail is on (${entries.length})`);
}

// The Onramp link route (src/onramp-session.js) is registered only while its
// own key is set: every entry that names it reads that key, neither surface
// names it without the key, both do with it, and the CHANGELOG.md item names
// the key's settings.
{
  const { onrampConfig, ONRAMP_SESSION_PATH, ONRAMP_ENV } = await import("../src/onramp-session.js");
  const entries = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes(ONRAMP_SESSION_PATH)));
  ok(entries.length > 0 && entries.every((e) => typeof e.shownWhen === "function"), `every entry that names ${ONRAMP_SESSION_PATH} is switch-gated (${entries.length})`);
  const prior = Object.fromEntries(Object.values(ONRAMP_ENV).map((k) => [k, process.env[k]]));
  for (const k of Object.values(ONRAMP_ENV)) delete process.env[k];
  const off = `${changelogPage("https://example.test")}\n${changelogRss("https://example.test")}`;
  ok(onrampConfig() === null && !off.includes(ONRAMP_SESSION_PATH), `no Onramp key: /changelog and /changelog.xml do not name ${ONRAMP_SESSION_PATH}`);
  process.env[ONRAMP_ENV.project] = "test-project";
  process.env[ONRAMP_ENV.keyId] = "test-key-id";
  const partial = `${changelogPage("https://example.test")}\n${changelogRss("https://example.test")}`;
  ok(!partial.includes(ONRAMP_SESSION_PATH), `a partial Onramp key (no secret): neither surface names ${ONRAMP_SESSION_PATH}`);
  process.env[ONRAMP_ENV.keySecret] = "test-secret";
  ok(changelogPage("https://example.test").includes(ONRAMP_SESSION_PATH) && changelogRss("https://example.test").includes(ONRAMP_SESSION_PATH), `Onramp key set: /changelog and /changelog.xml name ${ONRAMP_SESSION_PATH}`);
  for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const at = readChangelogMd().indexOf(ONRAMP_SESSION_PATH);
  const para = at >= 0 ? readChangelogMd().slice(readChangelogMd().lastIndexOf("\n- ", at), readChangelogMd().indexOf("\n- ", at + 1)).replace(/\s+/g, " ") : "";
  ok(Object.values(ONRAMP_ENV).every((k) => para.includes(k)), "the CHANGELOG.md Onramp item names the key's three settings");
}

// The markdown carries the same item, scoped to the switch.
const md = readChangelogMd(); // CHANGELOG.md, then CHANGELOG-archive.md
for (const s of SWITCHED) {
  const at = md.indexOf(s.route);
  ok(at >= 0, `CHANGELOG.md has the ${s.route} item`);
  const para = at >= 0 ? md.slice(md.lastIndexOf("\n- ", at), md.indexOf("\n- ", at + 1)) : "";
  ok(para.replace(/\s+/g, " ").includes(`${s.env}=${s.on}`), `the CHANGELOG.md item names ${s.env}=${s.on}`);
}

// Entries about something only a switched server offers carry that switch:
// the MPP offer gate, MPP subscriptions and wallet sign-in.
{
  const { mppSubscriptionsEnabled } = await import("../src/mpp-subscriptions.js");
  const { walletSignInEnabled } = await import("../src/wallet-sign-in.js");
  const { creditsSalesEnabled: salesOn } = await import("../src/credits-sales.js");
  for (const [title, fn] of [["A front door for paying by card", salesOn], ["x402 by default for python-httpx clients", null], ["Wallet subscriptions for monitors", mppSubscriptionsEnabled], ["Wallet subscription renewals retried", mppSubscriptionsEnabled], ["Wallet sign-in", walletSignInEnabled]]) {
    const e = CHANGELOG_ENTRIES.find((x) => x.title === title);
    ok(e && typeof e.shownWhen === "function" && (fn === null || e.shownWhen === fn), `the "${title}" entry is shown only while its switch reads on (shownWhen)`);
  }
}

const render = () => `${changelogPage("https://example.test")}\n${changelogRss("https://example.test")}`;

// Calls paid before they run (settle-first, on unless GATEWAY_SETTLE_FIRST=off,
// src/settle-first-copy.js settleFirstCopyOn): every item that names it or its
// resend bound sits in an entry that reads the switch, neither surface names
// either with the switch off, both do with it on, and each CHANGELOG.md item
// is scoped to a server that leaves the switch on.
{
  const { settleFirstCopyOn, SETTLE_FIRST_MARK } = await import("../src/settle-first-copy.js");
  const RESEND = "sent again at most twice";
  const naming = CHANGELOG_ENTRIES.filter((x) => x.items.some((i) => i.includes(SETTLE_FIRST_MARK) || i.includes(RESEND)));
  ok(naming.length > 0 && naming.every((x) => x.shownWhen === settleFirstCopyOn), `every entry that says calls are ${SETTLE_FIRST_MARK} or names the resend bound is shown only while settle-first is on (shownWhen)`);
  const was = process.env.GATEWAY_SETTLE_FIRST;
  process.env.GATEWAY_SETTLE_FIRST = "off";
  const off = render();
  ok(!off.includes(SETTLE_FIRST_MARK) && !off.includes(RESEND), "GATEWAY_SETTLE_FIRST=off: /changelog and /changelog.xml name neither the settle-first rule nor its resend bound");
  delete process.env.GATEWAY_SETTLE_FIRST;
  const on = render();
  ok(on.includes(SETTLE_FIRST_MARK) && on.includes(RESEND), "settle-first on (the default): both surfaces name the rule and the bound");
  if (was === undefined) delete process.env.GATEWAY_SETTLE_FIRST; else process.env.GATEWAY_SETTLE_FIRST = was;
  const mdItems = md.split(/\n(?:- |#)/).map((i) => i.split("\n\n")[0].replace(/\s+/g, " ").trim()).filter((i) => !i.startsWith("#") && (i.includes(SETTLE_FIRST_MARK) || i.includes(RESEND)));
  const unscoped = mdItems.filter((i) => !i.startsWith("On a server that does not set `GATEWAY_SETTLE_FIRST=off`,"));
  ok(mdItems.length >= 2 && unscoped.length === 0, `each CHANGELOG.md item about it opens "On a server that does not set \`GATEWAY_SETTLE_FIRST=off\`" (${unscoped.map((i) => JSON.stringify(i.slice(0, 60))).join(", ") || mdItems.length + " items"})`);
}

const mdItemAt = (needle) => {
  const at = md.indexOf(needle);
  return at >= 0 ? md.slice(md.lastIndexOf("\n- ", at), md.indexOf("\n- ", at + 1)).replace(/\s+/g, " ") : "";
};

// The returning-wallet price (RETURNING_WALLET_PRICE=on, src/returning-wallet.js):
// its entry reads the switch, every item that names the header or a setting
// of it sits in that entry, and neither surface names the header with the
// switch unset or set to anything but "on".
{
  const { returningWalletEnabled, WALLET_HINT_HEADER } = await import("../src/returning-wallet.js");
  const title = "A lower price for a returning wallet";
  const e = CHANGELOG_ENTRIES.find((x) => x.title === title);
  ok(e && e.shownWhen === returningWalletEnabled, `the "${title}" entry is shown only while RETURNING_WALLET_PRICE is on (shownWhen)`);
  const naming = CHANGELOG_ENTRIES.filter((x) => x.items.some((i) => i.includes(WALLET_HINT_HEADER) || i.includes("RETURNING_WALLET_") || i.includes("returningWalletPrice")));
  ok(naming.length > 0 && naming.every((x) => x.shownWhen === returningWalletEnabled), "every item that names the wallet header or a returning-wallet setting sits in an entry that reads the switch");
  ok(e?.items[0].includes("RETURNING_WALLET_PRICE=on") && mdItemAt(WALLET_HINT_HEADER).includes("RETURNING_WALLET_PRICE=on"), "the item names RETURNING_WALLET_PRICE=on on the page and in CHANGELOG.md");
  for (const v of [undefined, "", "off", "yes"]) {
    if (v === undefined) delete process.env.RETURNING_WALLET_PRICE; else process.env.RETURNING_WALLET_PRICE = v;
    const out = render();
    ok(!out.includes(WALLET_HINT_HEADER) && !out.includes(title), `RETURNING_WALLET_PRICE=${v === undefined ? "(unset)" : JSON.stringify(v)}: /changelog and /changelog.xml do not name ${WALLET_HINT_HEADER}`);
  }
  process.env.RETURNING_WALLET_PRICE = "on";
  ok(changelogPage("https://example.test").includes(WALLET_HINT_HEADER) && changelogRss("https://example.test").includes(WALLET_HINT_HEADER), `RETURNING_WALLET_PRICE=on: /changelog and /changelog.xml name ${WALLET_HINT_HEADER}`);
  delete process.env.RETURNING_WALLET_PRICE;
}

// The named speech and transcription models (NAMED_AUDIO_MODELS,
// src/speech-additions.js): each entry is shown only while this server serves
// such a model on the routes it is about, which takes the switch AND the
// model's admission. The cost rows installed here are derived from each
// route's own price and cap (no rate is typed).
{
  const U = await import("../src/upstream-costs.js");
  const A = await import("../src/speech-additions.js");
  const G = await import("../src/tools/llm-gateway-kit.js");
  const S = await import("../src/tools/stt-kit.js");
  const { namedSpeechShown, namedTranscriptionShown, elevenV3ConversationalShown, ELEVEN_V3_CONVERSATIONAL, newerTranscribersShown, NEWER_TRANSCRIBERS } = await import("../src/changelog.js");
  const EXAMPLE = JSON.parse(readFileSync(new URL("../docs/example-upstream-costs.json", import.meta.url), "utf8"));
  const speechPrice = Number(G.LLM_GATEWAY_TOOLS.find((t) => t.slug === "v1-audio-speech").price.replace("$", ""));
  const speechRows = Object.fromEntries(A.SPEECH_ADDITIONS.map((m) => [m.id, 0.5 * A.ADDITION_MARGIN * speechPrice / G.SPEECH_MAX_CHARS]));
  const sttRows = Object.fromEntries(A.STT_ADDITIONS.map((m) => [m.id, 0.5 * A.ADDITION_MARGIN * S.STT_TIERS.transcribe.priceUsd / S.STT_TIERS.transcribe.maxMinutes]));
  const install = ({ speech = {}, stt = {} } = {}) => U.setUpstreamCostsForTest({ ...EXAMPLE, speech: { "your/speech-model": EXAMPLE.speech["your/speech-model"], ...speech }, sttPerMinute: { "gpt-transcribe": EXAMPLE.sttPerMinute["gpt-transcribe"], ...stt } });
  const SPEECH = "Named speech models", STT = "Named transcription models";
  const speech = CHANGELOG_ENTRIES.find((x) => x.title === SPEECH), stt = CHANGELOG_ENTRIES.find((x) => x.title === STT);
  ok(speech && speech.shownWhen === namedSpeechShown && stt && stt.shownWhen === namedTranscriptionShown, "the named speech and transcription entries each read whether this server serves such a model (shownWhen)");
  const naming = CHANGELOG_ENTRIES.filter((x) => x.items.some((i) => i.includes("NAMED_AUDIO_MODELS")));
  const LENGTH = "Named speech model length";
  const length = CHANGELOG_ENTRIES.find((x) => x.title === LENGTH);
  ok(A.SPEECH_ADDITIONS.some((m) => m.id === ELEVEN_V3_CONVERSATIONAL) && length && length.shownWhen === elevenV3ConversationalShown, `the "${LENGTH}" entry reads whether this server serves ${ELEVEN_V3_CONVERSATIONAL} (shownWhen)`);
  const NEWER = "Newer named transcription models";
  const newer = CHANGELOG_ENTRIES.find((x) => x.title === NEWER);
  ok(newer && newer.shownWhen === newerTranscribersShown && NEWER_TRANSCRIBERS.every((id) => A.STT_ADDITIONS.some((m) => m.id === id)), `the "${NEWER}" entry reads whether this server serves one of its models (shownWhen)`);
  ok(naming.length === 4 && naming.every((x) => x === speech || x === stt || x === length || x === newer), "every item that names NAMED_AUDIO_MODELS sits in one of those four entries");
  ok(mdItemAt("microsoft/mai-transcribe-2.5, cohere/transcribe-2").includes("NAMED_AUDIO_MODELS"), "the CHANGELOG.md newer-transcribers item is scoped to a server that lists them in NAMED_AUDIO_MODELS");
  ok(mdItemAt("`elevenlabs/eleven-v3-conversational` takes").includes("NAMED_AUDIO_MODELS"), "the CHANGELOG.md length item is scoped to a server that lists the model in NAMED_AUDIO_MODELS");
  ok(mdItemAt("`POST /v1/audio/speech`, each").includes("NAMED_AUDIO_MODELS") && mdItemAt("URL transcribe").includes("NAMED_AUDIO_MODELS"), "both CHANGELOG.md items are scoped to a server that lists the models in NAMED_AUDIO_MODELS");
  const shown = () => { const out = render(); return { speech: out.includes(SPEECH), stt: out.includes(STT), length: out.includes(LENGTH) }; };
  const state = (want, m) => { const got = shown(); want = { length: want.speech, ...want }; ok(got.speech === want.speech && got.stt === want.stt && got.length === want.length, `${m}: speech entry ${want.speech ? "shown" : "hidden"}, transcription entry ${want.stt ? "shown" : "hidden"} (got ${JSON.stringify(got)})`); };

  process.env.OPENROUTER_TTS_ENABLED = "true";
  delete process.env.NAMED_AUDIO_MODELS;
  install({ speech: speechRows, stt: sttRows });
  state({ speech: false, stt: false }, "switch unset, rows present");
  process.env.NAMED_AUDIO_MODELS = "off";
  state({ speech: false, stt: false }, "switch off, rows present");
  process.env.NAMED_AUDIO_MODELS = "all";
  install();
  state({ speech: false, stt: false }, "switch on, no row");
  install({ speech: speechRows });
  state({ speech: true, stt: false }, "switch on, speech rows only");
  install({ stt: sttRows });
  state({ speech: false, stt: true }, "switch on, transcription rows only");
  install({ speech: speechRows, stt: sttRows });
  state({ speech: true, stt: true }, "switch on, every row");
  process.env.NAMED_AUDIO_MODELS = A.STT_ADDITIONS[0].id;
  state({ speech: false, stt: true }, "switch names one transcription model");
  ok(!render().includes(NEWER), `switch names ${A.STT_ADDITIONS[0].id} only: the "${NEWER}" entry is hidden`);
  process.env.NAMED_AUDIO_MODELS = NEWER_TRANSCRIBERS[1];
  ok(render().includes(NEWER) && render().includes(STT), `switch names ${NEWER_TRANSCRIBERS[1]} only, with its row: the "${NEWER}" entry is shown`);
  install({ speech: speechRows, stt: Object.fromEntries(Object.entries(sttRows).filter(([id]) => !NEWER_TRANSCRIBERS.includes(id))) });
  ok(!render().includes(NEWER), `switch names ${NEWER_TRANSCRIBERS[1]}, no row for it: the "${NEWER}" entry is hidden`);
  install({ speech: speechRows, stt: sttRows });
  const otherSpeech = A.SPEECH_ADDITIONS.find((m) => m.id !== ELEVEN_V3_CONVERSATIONAL);
  if (otherSpeech) { process.env.NAMED_AUDIO_MODELS = otherSpeech.id; state({ speech: true, stt: false, length: false }, `switch names ${otherSpeech.id} only`); }
  process.env.NAMED_AUDIO_MODELS = ELEVEN_V3_CONVERSATIONAL;
  state({ speech: true, stt: false, length: true }, `switch names ${ELEVEN_V3_CONVERSATIONAL} only`);
  process.env.NAMED_AUDIO_MODELS = "all";
  delete process.env.OPENROUTER_TTS_ENABLED;
  state({ speech: false, stt: true }, "the speech route not served");
  delete process.env.NAMED_AUDIO_MODELS;
}

// gpt-6.3-astra is served on premium only while the cost table carries its own
// row (ROW_GATED_IDS), and its changelog entry reads the same gate.
{
  const U = await import("../src/upstream-costs.js");
  const { gpt63AstraShown, GPT_6_3_ASTRA } = await import("../src/changelog.js");
  const EXAMPLE = JSON.parse(readFileSync(new URL("../docs/example-upstream-costs.json", import.meta.url), "utf8"));
  const TITLE = "GPT-6.3 Astra on premium";
  const entry = CHANGELOG_ENTRIES.find((x) => x.title === TITLE);
  ok(entry && entry.shownWhen === gpt63AstraShown, `the "${TITLE}" entry reads the premium tier's row gate (shownWhen)`);
  U.setUpstreamCostsForTest(EXAMPLE);
  ok(EXAMPLE.models.some(([p]) => p === GPT_6_3_ASTRA) && render().includes(TITLE), `with its row: the "${TITLE}" entry is shown`);
  U.setUpstreamCostsForTest({ ...EXAMPLE, models: EXAMPLE.models.filter(([p]) => p !== GPT_6_3_ASTRA) });
  ok(!render().includes(TITLE) && render().includes("Judgment retry times"), `without its row: the "${TITLE}" entry is hidden, and the entries beside it are not`);
  U.setUpstreamCostsForTest(EXAMPLE);
}

// Tempo fee sponsorship (TEMPO_GAS_SPONSORSHIP=on with the sponsor key,
// src/tempo-charge-sponsor.js): every item that names the switch sits in one
// entry that reads it, and neither surface shows that entry while it is off.
{
  const title = "Tempo network fees paid by the server";
  const e = CHANGELOG_ENTRIES.find((x) => x.title === title);
  ok(e && typeof e.shownWhen === "function", `the "${title}" entry carries a switch (shownWhen)`);
  const naming = CHANGELOG_ENTRIES.filter((x) => x.items.some((i) => i.includes("TEMPO_GAS_SPONSOR")));
  ok(naming.length === 1 && naming[0] === e && e.items.every((i) => i.includes("TEMPO_GAS_SPONSORSHIP=on")) && mdItemAt("TEMPO_GAS_SPONSORSHIP").includes("TEMPO_GAS_SPONSORSHIP=on"), "every item that names TEMPO_GAS_SPONSORSHIP sits in that entry and names the switch, on the page and in CHANGELOG.md");
  const saved = { sw: process.env.TEMPO_GAS_SPONSORSHIP, key: process.env.TEMPO_SUBSCRIPTION_FEE_PAYER_KEY };
  for (const v of [undefined, "", "off", "yes"]) {
    if (v === undefined) delete process.env.TEMPO_GAS_SPONSORSHIP; else process.env.TEMPO_GAS_SPONSORSHIP = v;
    ok(!render().includes(title), `TEMPO_GAS_SPONSORSHIP=${v === undefined ? "(unset)" : JSON.stringify(v)}: /changelog and /changelog.xml do not show the sponsorship entry`);
  }
  process.env.TEMPO_GAS_SPONSORSHIP = "on";
  delete process.env.TEMPO_SUBSCRIPTION_FEE_PAYER_KEY;
  ok(!render().includes(title), "TEMPO_GAS_SPONSORSHIP=on with no sponsor key: the entry is not shown");
  for (const [k, v] of [["TEMPO_GAS_SPONSORSHIP", saved.sw], ["TEMPO_SUBSCRIPTION_FEE_PAYER_KEY", saved.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  // The spend floor for a paid day is a returning-wallet setting: its entry reads that switch.
  const floor = CHANGELOG_ENTRIES.find((x) => x.items.some((i) => i.includes("RETURNING_WALLET_MIN_DAY_SPEND_USD")));
  const { returningWalletEnabled } = await import("../src/returning-wallet.js");
  ok(floor && floor.shownWhen === returningWalletEnabled && !render().includes(floor.title), "the paid-day spend floor entry reads RETURNING_WALLET_PRICE and is hidden while it is off");
}

// The stock history entry: shown only while a stock provider serves stock-history.
{
  const { stockHistoryShown } = await import("../src/changelog.js");
  // Older entries record stock-history's earlier history and stay; the entry
  // that offers today's DBEQ bars is the one that must read the switch.
  const naming = CHANGELOG_ENTRIES.filter((x) => x.items.some((i) => i.includes("DBEQ")));
  ok(naming.length > 0 && naming.every((x) => x.shownWhen === stockHistoryShown), "every entry that names the DBEQ stock history reads the stock provider switch (shownWhen)");
  const saved = { p: process.env.STOCK_DATA_PROVIDER, k: process.env.DATABENTO_API_KEY };
  const page = () => `${changelogPage("https://example.test")}\n${changelogRss("https://example.test")}`;
  delete process.env.STOCK_DATA_PROVIDER; delete process.env.DATABENTO_API_KEY;
  ok(!page().includes("DBEQ"), "STOCK_DATA_PROVIDER unset: /changelog and /changelog.xml do not name the DBEQ stock history");
  process.env.STOCK_DATA_PROVIDER = "databento"; process.env.DATABENTO_API_KEY = "test-key";
  ok(page().includes("DBEQ"), "control: with the provider on and its key set, the stock history entry renders");
  for (const [k, v] of [["STOCK_DATA_PROVIDER", saved.p], ["DATABENTO_API_KEY", saved.k]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

// The 2026-12-02 entries about features that ship off: each reads the switch
// that sells it, each of its items is scoped to a server that sets it (so
// CHANGELOG.md reads true with it off), and with every switch at its default
// (off here) neither /changelog nor /changelog.xml names the entry.
{
  const { mppSessionsConfigured } = await import("../src/mpp-sessions.js");
  const { offerSigningEnabled } = await import("../src/offer-signing.js");
  const { lightningAnyEnabled } = await import("../src/lightning-config.js");
  const { noLongerOffered } = await import("../src/changelog.js");
  const { contractorReportEnabled } = await import("../src/contractor-report-switch.js");
  const { rugcheckEnabled } = await import("../src/rugcheck-switch.js");
  const OFF = [
    ["MPP session payments", mppSessionsConfigured, "TEMPO_SESSION_OPERATOR_KEY"],
    ["Signed offers", offerSigningEnabled, "OFFER_SIGNING_KEY"],
    ["Lightning payments", lightningAnyEnabled, "MPP_LIGHTNING=on"],
    ["Lightning listed with the other payment options", lightningAnyEnabled, "MPP_LIGHTNING=on"],
    ["Pay in bitcoin over Lightning", lightningAnyEnabled, "MPP_LIGHTNING=on"],
    ["Site climate report and weather watch", noLongerOffered, "WEATHER_CARD_PRODUCTS=on"],
    ["Federal contractor report", contractorReportEnabled, "CONTRACTOR_REPORT=on"],
    ["Solana token safety from the chain", rugcheckEnabled, "RUGCHECK_TOOLS=on"],
  ];
  const out = render();
  for (const [title, fn, setting] of OFF) {
    const e = CHANGELOG_ENTRIES.find((x) => x.title === title);
    ok(e && e.shownWhen === fn, `the "${title}" entry is shown only while its switch reads on (shownWhen)`);
    ok(e && e.items.length > 0 && e.items.every((i, k) => /^[A-Za-z ]+: On (a|such a) server/.test(i) && (k > 0 || i.includes(setting))), `each "${title}" item is scoped to a server that sets its switch (${setting})`);
    ok(md.includes(setting), `CHANGELOG.md names ${setting}`);
    ok(!fn() && !out.includes(setting), `switch off: /changelog and /changelog.xml do not name ${setting}`);
  }
  // Control: a switch turned on shows its entry, so the off reads above can see one.
  for (const [env, setting] of [["CONTRACTOR_REPORT", "CONTRACTOR_REPORT=on"]]) {
    const was = process.env[env];
    process.env[env] = "on";
    const on = render();
    const title = OFF.find((r) => r[2] === setting)[0];
    ok(on.includes(title) && on.includes("On this site, contractor-report") && !on.includes(setting), `control: ${env}=on: /changelog and /changelog.xml show "${title}" as on here, not as another server's setting`);
    if (was === undefined) delete process.env[env]; else process.env[env] = was;
  }
}

// An item that opens "On a server that sets X" is read by a visitor of this
// server: where X is on it says "On this site,"; where it is off, and in
// CHANGELOG.md, it keeps its words.
{
  const { itemHere } = changelogModule;
  const item = "Site: On a server that sets `A2A_ENDPOINT=on`, a thing is there.", was = process.env.A2A_ENDPOINT;
  delete process.env.A2A_ENDPOINT;
  ok(itemHere(item) === item, "switch off: the item keeps its words");
  process.env.A2A_ENDPOINT = "on";
  ok(itemHere(item) === "Site: On this site, a thing is there.", "switch on: it says the feature is on here");
  ok(/On this site, an A2A 1\.0 client/.test(render()) && !/On a server that sets <code>A2A_ENDPOINT=on/.test(render()), "...on the page and in the feed");
  ok(CHANGELOG_ENTRIES.some((e) => e.items.some((x) => x.includes("On a server that sets `A2A_ENDPOINT=on`"))), "the entries themselves are not changed");
  if (was === undefined) delete process.env.A2A_ENDPOINT; else process.env.A2A_ENDPOINT = was;
}

// Control: an entry with no switch is always shown.
ok(CHANGELOG_ENTRIES.some((e) => !e.shownWhen) && changelogPage("https://example.test").includes(CHANGELOG_ENTRIES.find((e) => !e.shownWhen).title.replace(/&/g, "&amp;").replace(/'/g, "&#39;").slice(0, 20)), "control: an entry without a switch renders");

{
  const { awsListingNamed } = await import("../src/aws-presence.js");
  // The listing's entry points are switched by AWS_MARKETPLACE_LISTING_URL: an
  // entry that names the listing switch is shown only while it is set. Older
  // entries that name the long-standing /aws/start page are not about the listing.
  const entries = CHANGELOG_ENTRIES.filter((e) => e.items.some((i) => i.includes("AWS_MARKETPLACE_LISTING_URL")));
  ok(entries.length > 0 && entries.every((e) => e.shownWhen === awsListingNamed), `every entry that names the listing switch is shown only while the listing is named (${entries.length})`);
  const off = changelogPage("https://example.test") + changelogRss("https://example.test");
  ok(!off.includes("AWS_MARKETPLACE_LISTING_URL") && !off.includes("link to the AWS Marketplace listing"), "listing not named (gate off in this process): /changelog and /changelog.xml do not offer the listing");
  ok(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").includes("`AWS_MARKETPLACE_LISTING_URL`"), "the CHANGELOG.md item names AWS_MARKETPLACE_LISTING_URL");
}
// The Solana relay was removed before it shipped: no entry or CHANGELOG.md
// group names its route or its switch.
{
  const all = CHANGELOG_ENTRIES.flatMap((e) => e.items).join("\n") + "\n" + readChangelogMd();
  ok(!all.includes("/api/solana-relay") && !all.includes("SOLANA_RPC_RELAY") && !all.includes("AGENT402_SOLANA_RELAY"), "no changelog line names the removed Solana relay");
}
console.log(`\ntest-changelog-switched: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
