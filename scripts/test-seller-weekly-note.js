#!/usr/bin/env node
// The weekly seller note (src/seller-weekly-note.js, src/seller-weekly-note-copy.js,
// src/seller-weekly-note-routes.js): the switch, the owner-only form, double opt-in,
// what a note holds and what it never holds, the floor, one note a week,
// unsubscribe at once, the listing and proof check, the newsletter's caps, and
// display only. The routes run on a real Express app with a stub sender;
// nothing leaves this process.
import "./lib/offline-stores.js";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { MAILBOX_CONFIRMS_PER_DAY, MAILBOX_CONFIRMS_30_DAYS, createWeeklyNote, mondayOf, weekBefore, FORM_TTL_MS, SELLER_CONFIRMS_PER_DAY, CHECK_GIVE_UP_MS, CHECK_GAP_MS, MAX_MISSES, SEND_HOUR_UTC } from "../src/seller-weekly-note.js";
import { mountWeeklyNoteRoutes } from "../src/seller-weekly-note-routes.js";
import { weeklyNoteOn, weeklyNoteAsked, sellerTopics, topicMisses, buildWeeklyNoteEmail, buildNoteConfirmEmail, NOTE_BANDS, noteBand, NOTE_MAX_TOPICS, NOTE_FORM_TITLE, NOTE_SENT_TEXT, WEEKLY_NOTE_PATH, noteStopHelp } from "../src/seller-weekly-note-copy.js";
import { createNewsletter, OTHER_LIST_DAILY_SHARE, PENDING_TTL_MS, LIST_KEEP_MS, RESEND_CLAIM_MS } from "../src/newsletter.js";
import { createListingActivity, boughtFrom, firstBoughtFrom } from "../src/listing-activity.js";
import { createOwnerPageRoute, createOwnerProof, digestOf } from "../src/seller-owner-proof.js";
import { sellerStatusPage } from "../src/seller-status-page.js";
import { createLimiter } from "../src/rate-limit.js";
import { FIRST_SALE_MIN_AGE_MS, FIRST_SALE_MAX_AGE_MS, FIRST_SALE_CHECK_GAP_MS } from "../src/seller-first-sale.js";
import { firstSaleMailOn, FIRST_SALE_CONSENT, FIRST_SALE_BOX, FIRST_SALE_FINE, FIRST_SALE_CONFIRM, FIRST_SALE_UNSUBSCRIBE, FIRST_SALE_FIELD, buildFirstSaleEmail } from "../src/seller-first-sale-copy.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const refused = async (fn, reason, m) => { try { await fn(); ok(false, `${m} (nothing refused)`); } catch (e) { ok(e.reason === reason, `${m} (${e.reason ?? e.message})`); } };
const ROOT = mkdtempSync(join(tmpdir(), "a402-seller-weekly-note-"));
const DAY = 86_400_000, HOUR = 3_600_000;
// A Wednesday. The Monday after it is 2027-01-11.
const START = Date.parse("2027-01-06T12:00:00Z");
let clock = START;
const A = "https://a.example", B = "https://b.example";
const SECRET = "s".repeat(40), DIGEST = digestOf(SECRET);
const WHO = { name: "Example LLC (Site)", postal: "1 Road, Town", contact: "help@site.test" };
const logs = [];
let dirs = 0;
/** Counts for a week: what the store would hand over. Words a note must never carry are planted beside them. */
const COUNTS = { since: "2026-12-01", days: { "2027-01-04": { weather: [40, 3], "web-search": [9, 12], travel: [0, 50] }, "2027-01-08": { weather: [2, 1], "web-search": [1, 2] }, "2027-01-12": { weather: [0, 99] } } };
function make({ dir = join(ROOT, `d${++dirs}`), over = {} } = {}) {
  const mail = [];
  const state = { on: true, asked: true, answer: () => ({ ok: true, status: 200, code: null }), listed: new Set([A, B]), proof: true, ready: true, confirmLeft: 100, dailyLeft: 100, ads: "https://site.test/guides/advertise-your-x402-api", activity: (seller, w) => ({ ...w, shown: { state: "counted", count: 41 }, opened: { state: "counted", count: 7 }, bought: { state: "counted", count: 1 } }), topics: ["weather", "web-search"], counts: COUNTS, checks: 0, activityAsked: [] };
  const caps = { takeConfirm: async () => (state.confirmLeft > 0 ? (state.confirmLeft--, true) : false), returnConfirm: async () => { state.confirmLeft++; }, takeDaily: async () => (state.dailyLeft > 0 ? (state.dailyLeft--, true) : false), returnDaily: async () => { state.dailyLeft++; } };
  const note = createWeeklyNote({
    dir, secret: "test-secret", baseUrl: "https://site.test", on: () => state.on, asked: () => state.asked, now: () => clock, log: (m) => logs.push(m), sender: () => WHO, caps, gapMs: 0,
    listed: (k) => state.listed.has(k), indexReady: () => state.ready, proofHeld: async () => { state.checks++; return state.proof; },
    activity: async (seller, w) => { state.activityAsked.push([seller, w]); return state.activity(seller, w); }, topicsOf: () => state.topics, searchCounts: async () => state.counts,
    adsUrl: () => state.ads, statusUrl: (k) => `https://site.test/marketplace/seller/${k.replace("https://", "")}`,
    send: async (m) => { mail.push(m); return state.answer(m, mail.length); }, ...over,
  });
  const file = () => JSON.parse(readFileSync(join(dir, "seller-weekly-note.json"), "utf8"));
  return { note, mail, state, dir, file, subs: () => Object.values(file().subs), again: () => make({ dir, over }) };
}
const linkIn = (m, action) => { const u = new URL(new RegExp(`https://site\\.test/marketplace/seller-weekly-note/${action}\\?\\S+`).exec(m.text)[0]); return [u.searchParams.get("id"), u.searchParams.get("k")]; };
/** Signs the seller up through the proven form and presses the confirm button. */
async function join_(x, seller = A, email = "owner@a.example") {
  await x.note.signup({ ...x.note.formFields(seller, DIGEST), email }); await x.note.idle();
  const l = linkIn(x.mail.at(-1), "confirm"), r = await x.note.confirm(...l);
  if (!r.ok) throw new Error("confirm failed");
  return l[0];
}
const monday = (weeks = 1) => Date.parse(`${mondayOf(START)}T00:00:00Z`) + weeks * 7 * DAY + (SEND_HOUR_UTC + 1) * HOUR;

try {
  // ---- the switch
  const FULL = { SELLER_WEEKLY_NOTE: "on", EMAIL_FROM: "a@site.test", RESEND_API_KEY: "k", COMPANY_POSTAL_ADDRESS: "1 Road\nTown", NEWSLETTER_SECRET: "s".repeat(32), BASE_URL: "https://agent402.tools" };
  ok(!weeklyNoteOn({}) && !weeklyNoteAsked({}) && weeklyNoteOn(FULL), "off by default, on with the switch and the mail settings");
  ok(!weeklyNoteOn({ ...FULL, SELLER_WEEKLY_NOTE: "" }) && !weeklyNoteOn({ ...FULL, SELLER_WEEKLY_NOTE: "1" }) && !weeklyNoteOn({ ...FULL, NEWSLETTER: "on", SELLER_WEEKLY_NOTE: undefined }), "only the word on turns it on, and the newsletter's switch does not");
  ok(!weeklyNoteOn({ ...FULL, COMPANY_POSTAL_ADDRESS: "" }) && !weeklyNoteOn({ ...FULL, NEWSLETTER_SECRET: "short" }) && !weeklyNoteOn({ ...FULL, RESEND_API_KEY: "" }), "a missing postal address, link secret or mail provider keeps it off");

  // ---- weeks
  ok(mondayOf(START) === "2027-01-04" && mondayOf(Date.parse("2027-01-10T23:59:59Z")) === "2027-01-04" && mondayOf(Date.parse("2027-01-11T00:00:00Z")) === "2027-01-11", "a week runs Monday to Sunday, UTC");
  ok(JSON.stringify(weekBefore("2027-01-11")) === JSON.stringify({ from: "2027-01-04", to: "2027-01-10" }), "a note reports the whole week before its Monday");

  // ---- topics: the listing's own, a few, counts only, with a floor
  const tools = [{ slug: "weather-now", name: "Weather now", description: "current weather and rain by city" }, { slug: "forecast-rain", name: "Rain forecast", description: "weather outlook" }, { slug: "news-search", name: "News search", description: "web search for news" }, { slug: "thing", name: "Thing", description: "does a thing" }];
  ok(JSON.stringify(sellerTopics(tools)) === JSON.stringify(["weather", "web-search"]), `a listing's topics come from its own routes, most routes first, never "other" (${sellerTopics(tools).join()})`);
  const many = ["weather now", "bitcoin price", "pdf reader", "jwt decode", "uuid maker", "csv tables"].map((name) => ({ slug: name.replace(/ /g, "-"), name, description: name }));
  ok(sellerTopics(many).length === NOTE_MAX_TOPICS && NOTE_MAX_TOPICS === 3 && sellerTopics(null).length === 0, "a listing that names many things still gets three topics at most");
  const week = { from: "2027-01-04", to: "2027-01-10" };
  const m = topicMisses(COUNTS, ["weather", "web-search"], week);
  ok(JSON.stringify(NOTE_BANDS.map((b) => b[1])) === JSON.stringify(["100 or more", "50 to 99", "25 to 49", "10 to 24", "fewer than 10"]), "a topic's count is one of five ranges");
  ok([[0, "fewer than 10"], [1, "fewer than 10"], [9, "fewer than 10"], [10, "10 to 24"], [24, "10 to 24"], [25, "25 to 49"], [49, "25 to 49"], [50, "50 to 99"], [99, "50 to 99"], [100, "100 or more"], [1e6, "100 or more"], [-3, "fewer than 10"], [NaN, "fewer than 10"]].every(([n, b]) => noteBand(n) === b), "each count falls in its range, at every edge");
  ok(m.state === "counted" && m.topics.length === 2 && m.topics[0].band === "fewer than 10" && m.topics[1].band === "10 to 24", `4 reads "fewer than 10" and 14 reads "10 to 24" (${JSON.stringify(m.topics.map((t) => t.band))})`);
  ok(topicMisses({ since: "2026-12-01", days: {} }, ["weather"], week).topics[0].band === "fewer than 10", "nothing at all reads the same as one or nine");
  {
    // Padding by one search inside a range changes nothing anywhere: the prepared data and the whole email are the same.
    const at = (n) => ({ since: "2026-12-01", days: { "2027-01-05": { weather: [3, n] } } });
    const out = (n) => { const mm = topicMisses(at(n), ["weather"], week); const mail = buildWeeklyNoteEmail({ seller: A, activity: { ...week, shown: { state: "counted", count: 1 }, opened: { state: "off" }, bought: { state: "counted", count: 0 } }, misses: mm, statusUrl: "https://site.test/s", unsubscribeUrl: "https://site.test/u", sender: WHO }); return JSON.stringify([mm, mail]); };
    ok(out(10) === out(11) && out(11) === out(24) && out(0) === out(9) && out(50) === out(51) && out(100) === out(5000), "one more search inside a range changes nothing in the data or the email");
    ok(out(9) !== out(10) && out(24) !== out(25) && !/\b(17|1[1-9]|2[0-3])\b/.test(out(17).replace(/2027|2026|January \d+|\d\d:\d\d|#[0-9A-Fa-f]{3,6}|\d+px|1\.55/g, "")), "only a step into the next range shows, and the count itself is nowhere in what is prepared or sent");
  }
  ok(!JSON.stringify(m).includes("travel") && !/\b(40|9|50|99)\b/.test(JSON.stringify(m)) && Object.keys(m.topics[0]).join() === "id,label,band", "only the topics asked for, only the unmatched count of the week: no other topic, matched count, total or day");
  ok(topicMisses(COUNTS, ["travel", "weather", "web-search", "jobs"], week).topics.length === 3 && topicMisses(COUNTS, ["other", "nope"], week).state === "no-topic", "never more than three topics, and never one that is not ours to name");
  ok(topicMisses(null, ["weather"], week).state === "unread" && topicMisses({ since: "2027-01-04", days: {} }, ["weather"], week).state === "partial" && topicMisses({ since: null, days: {} }, ["weather"], week).state === "partial", "counts that could not be read, or began inside the week, give no number");

  // ---- the emails
  const act = { ...week, shown: { state: "counted", count: 1234 }, opened: { state: "counted", count: 1 }, bought: { state: "counted", count: 0 } };
  const mailOf = (o = {}) => buildWeeklyNoteEmail({ seller: A, activity: act, misses: m, statusUrl: "https://site.test/marketplace/seller/a.example", unsubscribeUrl: "https://site.test/u", adsUrl: "https://site.test/guides/advertise-your-x402-api", sender: WHO, ...o });
  const full = mailOf();
  ok(/Shown in answers to searches: 1,234 times/.test(full.text) && /Listing page opened: 1 time\n/.test(full.text) && /Bought by our router: 0 calls/.test(full.text), "the three counts of the seller's own listing");
  ok(/Weather and environment: fewer than 10 searches/.test(full.text) && /Web search and news: 10 to 24 searches/.test(full.text) && /Numbers are shown as ranges and are approximate\./.test(full.text) && !/\b14\b/.test(full.text) && /January 4, 2027 to January 10, 2027, UTC/.test(full.text), "the topic counts and the week");
  ok(/This note never shows what anyone searched for or who searched\./.test(full.text) && /none of our own tools matched\. Searches a buyer asked us not to record are left out\./.test(full.text) && !/no tool/.test(full.text) && /does not change how your listing is ranked or chosen/.test(full.text), "it says what it never shares, and that it changes no ranking");
  ok(full.text.trim().endsWith("Unsubscribe: https://site.test/u") && full.html.includes(`href="https://site.test/u"`) && /Example LLC \(Site\), help@site\.test/.test(full.text), "every note has its unsubscribe link and says who sends it");
  const adLine = full.text.split("\n\n").filter((p) => /\bad\b/i.test(p));
  ok(adLine.length === 1 && adLine[0] === "You can also run a labeled ad for your service. Here is how: https://site.test/guides/advertise-your-x402-api" && full.text.indexOf(adLine[0]) > full.text.indexOf("Your status page"), "one plain line about ads, at the end, with the guide's link");
  ok(!/\bad\b/i.test(mailOf({ adsUrl: null }).text) && !mailOf({ adsUrl: null }).html.includes("advertise"), "no line about ads while the guide is not served");
  for (const [name, mail] of [["weekly note", full], ["confirm email", buildNoteConfirmEmail({ seller: A, url: "https://site.test/c", stopUrl: "https://site.test/s", sender: WHO })]]) {
    const all = `${mail.subject}\n${mail.text}\n${mail.html.replace(/<[^>]+>/g, " ")}`;
    ok(!/[$€£]|\bUSDC?\b|\bprice|\bcents?\b|\bfee\b/i.test(all), `the ${name} names no price`);
    ok(!/\bwallet|0x[0-9a-f]{6}|\bkey\b|\bIP\b|\u2014|\u2013/i.test(all), `the ${name} names no wallet, key or address, and has no dash`);
  }
  const bare = mailOf({ activity: { ...week, shown: { state: "unread" }, opened: { state: "off" }, bought: { state: "partial" } }, misses: { state: "unread" } });
  ok(/Shown in answers to searches: could not be read this week/.test(bare.text) && /Listing page opened: not counted on this server/.test(bare.text) && /no full number yet/.test(bare.text) && /search counts could not be read/.test(bare.text) && !/: 0 /.test(bare.text), "a figure that is not there says so, never a zero");
  ok(/could not place your listing/.test(mailOf({ misses: { state: "no-topic" } }).text) && /not counted a full week/.test(mailOf({ misses: { state: "partial" } }).text), "a listing in no topic, or a first week, gets words and no number");

  // ---- the form: only from a passed owner proof
  {
    const x = make();
    const f = x.note.formFields(A, DIGEST);
    ok(f && f.seller === A && f.digest === DIGEST && f.exp === clock + FORM_TTL_MS && !JSON.stringify(f).includes(SECRET), "a passed proof gets signed form fields that hold the public digest, never the secret");
    ok(x.note.formFields(A, "nope") === null && x.note.formFields(A, undefined) === null, "no digest, no form");
    await refused(() => x.note.signup({ seller: A, digest: DIGEST, exp: f.exp, sig: "x".repeat(32), email: "o@a.example" }), "expired", "a signup without the proven page's signature is refused");
    await refused(() => x.note.signup({ ...f, seller: B, email: "o@a.example" }), "expired", "a form for one listing does not sign another up");
    await refused(() => x.note.signup({ ...f, digest: digestOf("t".repeat(40)), email: "o@a.example" }), "expired", "nor with another digest");
    await refused(() => x.note.signup({ ...f, exp: f.exp + 60_000, email: "o@a.example" }), "expired", "nor with a later end");
    await refused(() => x.note.signup({ ...f, email: "not an address" }), "email", "an address that is not one is refused");
    clock += FORM_TTL_MS + 1;
    await refused(() => x.note.signup({ ...f, email: "o@a.example" }), "expired", "the form is good for half an hour");
    clock = START;
    x.state.listed.delete(A);
    await refused(() => x.note.signup({ ...x.note.formFields(A, DIGEST), email: "o@a.example" }), "expired", "a listing that is gone cannot sign up");
    x.state.listed.add(A); x.state.on = false;
    ok(x.note.formFields(A, DIGEST) === null, "switched off, no form fields are made");
    await refused(() => x.note.signup({ ...f, email: "o@a.example" }), "off", "switched off, a signup is refused");
    await x.note.idle();
    ok(x.mail.length === 0, "none of those sent any mail");
  }

  // ---- double opt-in
  {
    const x = make();
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "Owner@A.example" }); await x.note.idle();
    ok(x.mail.length === 1 && x.mail[0].to === "owner@a.example" && /Confirm the weekly note for a\.example/.test(x.mail[0].subject) && x.state.confirmLeft === 99, "a signup sends one confirm email, on a place of the newsletter's confirm cap");
    ok(x.mail[0].headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click" && /seller-weekly-note\/stop\?/.test(x.mail[0].headers["List-Unsubscribe"]) && !x.mail[0].text.includes("owner@a.example"), "the confirm email has a one-click stop and no address in a link");
    ok(x.subs().length === 1 && x.subs()[0].status === "pending" && x.subs()[0].consent && Object.keys(x.subs()[0]).sort().join() === "confirmSentAt,consent,createdAt,digest,email,id,seller,status", `the store holds the signup and nothing about anyone else (${Object.keys(x.subs()[0]).sort().join()})`);
    {
      const u = make(); clock = monday(1) - HOUR;
      await u.note.signup({ ...u.note.formFields(A, DIGEST), email: "owner@a.example" }); await u.note.idle();
      clock = monday(1);
      ok((await u.note.tick()).sent === 0 && u.mail.length === 1 && u.subs()[0].status === "pending", "an unconfirmed address gets no note");
      clock = START;
    }
    const [id, k] = linkIn(x.mail[0], "confirm");
    ok(await x.note.confirmState(id, k) === "open" && x.subs()[0].status === "pending", "opening the link confirms nothing");
    ok(!(await x.note.confirm(id, "k".repeat(32))).ok && !(await x.note.confirm("sn_aaaaaaaaaaaa", k)).ok, "a link with a wrong signature confirms nothing");
    ok((await x.note.confirm(id, k)).ok && x.subs()[0].status === "active" && await x.note.confirmState(id, k) === "done", "pressing the button confirms");
    // the same address again: nothing more
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "owner@a.example" }); await x.note.idle();
    ok(x.mail.length === 1 && x.subs().length === 1, "a confirmed address asked again gets no second email");
    // another address for the same listing replaces the first on confirm
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "new@a.example" }); await x.note.idle();
    ok(x.subs().length === 2 && (await x.note.confirm(...linkIn(x.mail.at(-1), "confirm"))).ok && x.subs().length === 1 && x.subs()[0].email === "new@a.example", "one address a listing: the one confirmed last");
    // per-listing confirm emails a day
    for (let i = 0; i < 6; i++) { await x.note.signup({ ...x.note.formFields(A, DIGEST), email: `p${i}@a.example` }); await x.note.idle(); }
    ok(x.mail.length === SELLER_CONFIRMS_PER_DAY && x.subs().filter((s) => s.status === "pending").length === 1, `a listing starts at most ${SELLER_CONFIRMS_PER_DAY} confirm emails a day, and holds one unconfirmed address (${x.mail.length})`);
    // an unconfirmed signup is deleted
    clock += PENDING_TTL_MS + 1; await x.note.tick();
    ok(x.subs().length === 1 && x.subs()[0].status === "active", "an unconfirmed signup is deleted within 3 days of its link");
    clock = START;
  }
  // ---- "Don't email me again", and the confirm cap
  {
    const x = make();
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "victim@mail.example" }); await x.note.idle();
    const [code, k] = linkIn(x.mail[0], "stop");
    ok((await x.note.stopMail(code, k)).ok && x.subs().length === 0 && !JSON.stringify(x.file()).includes("victim"), "the stop link deletes the address and keeps a code only");
    await x.note.signup({ ...x.note.formFields(B, DIGEST), email: "Victim+x@mail.example" }); await x.note.idle();
    ok(x.mail.length === 1 && x.subs().length === 0, "no listing's signup mails that mailbox again");
    x.state.confirmLeft = 0;
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "late@a.example" }); await x.note.idle();
    ok(x.mail.length === 1 && x.subs()[0].status === "pending", "with the confirm cap used up, the link waits");
    x.state.confirmLeft = 1; clock += 11 * 60_000; await x.note.tick();
    ok(x.mail.length === 2 && x.mail[1].to === "late@a.example", "and goes out when a place opens");
    x.state.answer = () => ({ ok: false, status: 429, code: "rate_limit_exceeded" });
    x.state.confirmLeft = 1;
    await x.note.signup({ ...x.note.formFields(B, DIGEST), email: "b@b.example" }); await x.note.idle();
    ok(x.mail.length === 3 && x.state.confirmLeft === 1 && x.subs().some((s) => s.seller === B && s.status === "pending" && Number.isFinite(s.want)), "a confirm email the provider never took gives its place back and stays in line");
    clock = START;
  }

  // ---- the weekly note
  {
    const x = make();
    const id = await join_(x);
    ok(x.subs()[0].week === "2027-01-04", "confirmed mid-week, the week under way is not sent");
    ok((await x.note.tick()).sent === 0 && x.mail.length === 1, "nothing in the week of the signup");
    clock = Date.parse("2027-01-11T10:00:00Z");
    ok((await x.note.tick()).stopped === "not-yet" && x.mail.length === 1, `nothing before ${SEND_HOUR_UTC}:00 UTC on Monday`);
    clock = monday(1);
    const r1 = await x.note.tick(), note = x.mail.at(-1);
    ok(r1.sent === 1 && x.mail.length === 2 && note.to === "owner@a.example" && /Your listing last week: a\.example/.test(note.subject), "on Monday the note goes out");
    ok(JSON.stringify(x.state.activityAsked.at(-1)) === JSON.stringify([A, { from: "2027-01-04", to: "2027-01-10" }]) && /Shown in answers to searches: 41 times/.test(note.text) && /Web search and news: 10 to 24 searches/.test(note.text) && /Weather and environment: fewer than 10 searches/.test(note.text), "with the listing's own week and its topics' counts");
    ok(!/travel|Travel|\b14\b/.test(note.text), "and nothing of a topic that is not the listing's, or of another week");
    ok(note.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click" && note.headers["List-Unsubscribe"] === `<${x.note.link(id, "unsubscribe")}>` && note.text.includes(x.note.link(id, "unsubscribe")) && note.replyTo === WHO.contact, "one-click unsubscribe in the headers and the link in the text");
    ok(note.idempotencyKey === `sn-${id}-2027-01-11` && x.state.dailyLeft === 99, "sent under a key for (signup, week), on one of the newsletter's daily sends");
    ok((await x.note.tick()).sent === 0 && (await x.again().note.tick()).sent === 0 && x.mail.length === 2, "one note a week, across ticks and a restart");
    clock = monday(2);
    ok((await x.note.tick()).sent === 1 && x.mail.length === 3, "the next Monday, the next note");
    // the daily cap
    clock = monday(3); x.state.dailyLeft = 0;
    ok((await x.note.tick()).stopped === "daily-cap" && x.mail.length === 3, "with the day's cap used up, nothing is sent");
    x.state.dailyLeft = 5;
    ok((await x.note.tick()).sent === 1 && x.mail.length === 4 && x.state.dailyLeft === 4, "and it goes out when the cap has room");
    // the provider's limit gives the send back
    clock = monday(4); x.state.answer = () => ({ ok: false, status: 429, code: "rate_limit_exceeded" });
    ok((await x.note.tick()).stopped === "provider" && x.state.dailyLeft === 4 && !x.subs()[0].claim, "a send the provider never took is not counted or claimed");
    // no answer: claimed, repeated under the same key inside a day, left alone after it
    x.state.answer = () => ({ ok: false, status: null, code: "timeout" });
    await x.note.tick();
    ok(x.subs()[0].claim?.week === "2027-02-01" && x.subs()[0].week === "2027-01-25", "a send with no answer stays claimed");
    const at = x.subs()[0].claim.at; clock += HOUR; x.state.answer = () => ({ ok: true, status: 200, code: null });
    const before = x.mail.length; await x.note.tick();
    ok(x.mail.length === before + 1 && x.mail.at(-1).idempotencyKey === `sn-${id}-2027-02-01` && x.subs()[0].week === "2027-02-01" && at < clock, "and is sent again under the same key");
    clock = monday(5); x.state.answer = () => ({ ok: false, status: null, code: "timeout" }); await x.note.tick();
    clock += RESEND_CLAIM_MS + HOUR; x.state.answer = () => ({ ok: true, status: 200, code: null });
    const n = x.mail.length; await x.note.tick();
    ok(x.mail.length === n && x.subs()[0].week === "2027-02-08", "a claim older than the provider keeps its key is never sent again");
    // unsubscribe: at once
    clock = monday(7); x.state.answer = () => ({ ok: true, status: 200, code: null });
    const [uid, uk] = [id, new URL(x.note.link(id, "unsubscribe")).searchParams.get("k")];
    ok(!(await x.note.unsubscribe(uid, "z".repeat(32))).ok && x.subs().length === 1, "a link with a wrong signature unsubscribes nobody");
    ok((await x.note.unsubscribe(uid, uk)).ok && x.subs().length === 0 && !JSON.stringify(x.file()).includes("owner@a.example"), "unsubscribing deletes the address at once");
    const n2 = x.mail.length;
    ok((await x.note.tick()).sent === 0 && x.mail.length === n2 && (await x.note.unsubscribe(uid, uk)).ok, "no note after it, and the link is answered the same a second time");
    clock = START;
  }
  // ---- an unsubscribe that lands while a note is being built
  {
    const x = make();
    const id = await join_(x);
    clock = monday(1);
    x.state.activity = (seller, w) => { void x.note.unsubscribe(id, new URL(x.note.link(id, "unsubscribe")).searchParams.get("k")); return { ...w, shown: { state: "counted", count: 1 }, opened: { state: "off" }, bought: { state: "counted", count: 0 } }; };
    const n = x.mail.length; await x.note.tick();
    ok(x.mail.length === n && x.subs().length === 0 && x.state.dailyLeft === 100, "the store is read again before the send: nothing goes out, and the day's cap gets its send back");
    clock = START;
  }
  // ---- the note stops when the listing or the proof is gone
  {
    const x = make();
    await join_(x); await join_(x, B, "owner@b.example");
    clock = monday(1); x.state.proof = false;
    const n = x.mail.length, r = await x.note.tick();
    ok(r.sent === 0 && x.mail.length === n && x.state.checks === 2 && x.subs().every((s) => s.check?.week === "2027-01-11"), "an origin that no longer serves the digest gets no note");
    await x.note.tick();
    ok(x.state.checks === 2, "and is not read again for some hours");
    clock += CHECK_GAP_MS + 1; x.state.proof = true;
    ok((await x.note.tick()).sent === 2 && x.subs().every((s) => !s.check && s.week === "2027-01-11"), "a proof that is back the same day gets its note");
    // gone for whole weeks
    x.state.proof = false;
    for (let w = 2; w < 2 + MAX_MISSES; w++) {
      clock = monday(w); await x.note.tick(); clock += CHECK_GIVE_UP_MS + 1; await x.note.tick();
      if (w < 1 + MAX_MISSES) ok(x.subs().length === 2 && x.subs().every((s) => s.misses === w - 1 && s.week === mondayOf(clock)), `week ${w - 1} without the proof: no note, the address still held`);
    }
    ok(x.subs().length === 0 && x.mail.length === n + 2, `after ${MAX_MISSES} weeks in a row the address is deleted`);
    // delisted
    clock = START; x.state.proof = true;
    const y = make(); await join_(y);
    clock = monday(1); y.state.listed.delete(A);
    const n3 = y.mail.length; await y.note.tick();
    ok(y.mail.length === n3 && y.state.checks === 0, "a listing that is gone gets no note, and its origin is not read");
    y.state.listed.add(A); y.state.ready = false; clock += CHECK_GAP_MS + 1;
    ok((await y.note.tick()).stopped === "index" && y.mail.length === n3, "nothing is judged or sent while the index is still loading");
    y.state.ready = true;
    ok((await y.note.tick()).sent === 1, "listed again, the note goes out");
    clock = START;
  }
  // ---- figures that cannot be built send nothing
  {
    const x = make(); await join_(x);
    clock = monday(1); x.state.activity = () => { throw new Error("no store"); };
    const n = x.mail.length;
    ok((await x.note.tick()).sent === 0 && x.mail.length === n && x.state.dailyLeft === 100, "a week whose numbers cannot be read is not sent, and takes nothing from the cap");
    clock = START;
  }
  // ---- switched off
  {
    const x = make(); await join_(x);
    clock = monday(1); x.state.on = false; x.state.asked = false;
    const n = x.mail.length;
    ok((await x.note.tick()).stopped === "off" && x.mail.length === n && x.subs().length === 1 && Number.isFinite(x.file().offSince), "switched off, nothing is sent");
    const [id] = [x.subs()[0].id];
    ok((await x.note.unsubscribe(id, new URL(x.note.link(id, "unsubscribe")).searchParams.get("k"))).ok && x.subs().length === 0, "an unsubscribe link still works while it is off");
    const y = make(); await join_(y); y.state.on = false; y.state.asked = false;
    await y.note.tick(); clock += LIST_KEEP_MS + 1; await y.note.tick();
    ok(y.subs().length === 0 && Object.keys(y.file().never).length === 0, "and every address is deleted within 30 days of the switch-off");
    clock = START;
  }
  // ---- the store, the logs and the operator's counts hold no address
  {
    const x = make(); await join_(x);
    const s = await x.note.stats();
    ok(s.active === 1 && s.pending === 0 && !/a\.example|owner/.test(JSON.stringify(s)), "the operator's view is counts, with no address and no seller");
    ok(!logs.some((l) => /@|a\.example/.test(l)), "no log line names an address or a seller");
  }

  // ---- the newsletter's own caps, shared
  {
    const dir = join(ROOT, "shared");
    let cap = 4; const confirmCap = 3;
    const nl = createNewsletter({ dir, secret: "test-secret", baseUrl: "https://site.test", on: () => false, asked: () => false, now: () => clock, log: () => {}, dailyMax: () => cap, confirmMax: () => confirmCap, sender: () => WHO, send: async () => ({ ok: true, status: 200, code: null }) });
    const c = nl.sharedCaps;
    ok(OTHER_LIST_DAILY_SHARE === 0.5 && await c.takeDaily() && await c.takeDaily() && !(await c.takeDaily()), "a note takes its sends from the newsletter's daily cap, and never more than half of a day's");
    ok((await nl.stats()).sentToday === 2, "the newsletter counts them as sent today, and the other half is left for an issue");
    await c.returnDaily();
    ok(await c.takeDaily() && !(await c.takeDaily()), "a send given back can be taken again");
    clock += DAY;
    ok(await c.takeDaily(), "the next day has room again");
    // 70 notes due against a day of 60: half go, and an issue still has its half
    clock += DAY; cap = 60;
    let took = 0; for (let i = 0; i < 70; i++) if (await c.takeDaily()) took++;
    ok(took === 30 && (await nl.stats()).sentToday === 30, `70 notes due take 30 of a day's 60 sends, never the newsletter's half (${took})`);
    ok(await c.takeConfirm() && !(await c.takeConfirm()), "a confirm email takes a place of the newsletter's confirm cap (a third at once)");
    await c.returnConfirm();
    ok(await c.takeConfirm(), "and a place given back can be taken again");
    const x = make({ over: { caps: c } });
    await join_(x).then(() => ok(false, "a confirm email went out past the shared cap"), () => ok(x.mail.length === 0, "through the real caps, a confirm email past the cap is not sent"));
    clock = START;
  }

  // ---- real counts: the week's window of a listing's own activity
  {
    let t = Date.parse("2027-01-02T12:00:00Z");
    const rows = [];
    const la = createListingActivity({ env: {}, pg: false, file: join(ROOT, "la.json"), now: () => t, log: () => {}, viewsCounted: () => false, routerRows: async () => rows, isOurs: async () => false, aloneOnHost: () => true });
    const who = (i) => ({ asked: "weather", ua: "acme-agent/1.0", address: `192.0.2.${i}` });
    la.noteShown([{ seller: A }], who(1)); await la.flush(); // Saturday, before the week: counting begins
    for (const [d, n] of [["2027-01-04", 2], ["2027-01-10", 3], ["2027-01-11", 4]]) { t = Date.parse(`${d}T12:00:00Z`); for (let i = 0; i < n; i++) la.noteShown([{ seller: A }, { seller: B }], who(10 + i + n * 10)); await la.flush(); }
    rows.push({ at: Date.parse("2027-01-05T00:00:00Z"), sellerKey: A, charged: true, delivered: true, sellerPaid: true, outsideBuyer: true }, { at: Date.parse("2027-01-11T00:00:00Z"), sellerKey: A, charged: true, delivered: true, sellerPaid: true, outsideBuyer: true }, { at: Date.parse("2027-01-03T23:59:59Z"), sellerKey: A, charged: true, delivered: true, sellerPaid: true, outsideBuyer: true });
    const w = await la.between(A, { from: "2027-01-04", to: "2027-01-10" });
    ok(w.shown.state === "counted" && w.shown.count === 5 && w.opened.state === "off" && w.bought.count === 1, `the window counts its own seven days and no day outside them (${JSON.stringify(w)})`);
    ok((await la.between(A, { from: "2026-12-28", to: "2027-01-03" })).shown.state === "partial", "a week that began before counting did has no number");
    ok(!/192\.0\.2|weather|acme/.test(JSON.stringify(w)), "and holds no caller and no words");
  }

  // ---- the status page and the routes, on their real handlers
  {
    const x = make();
    const record = { origin: A, routable: true, fetchedAt: clock, toolCount: 1, tools: [], networks: [], routerDispatchReason: "listed_only", legend: {} };
    const view = { days: 30, from: "2026-12-08", to: "2027-01-06", shown: { state: "counted", count: 3, since: "2026-12-01" }, opened: { state: "off" }, bought: { state: "counted", count: 0, since: "2026-12-01" }, wallets: { state: "left-out", reason: "not-read" } };
    const proof = createOwnerProof({ readMarker: async (k) => (k === A ? { reputationProof: DIGEST } : null), isIndexed: () => true });
    const app = express();
    const noteFor = (key, digest) => { const f = x.note.formFields(key, digest); return f ? { ...f, from: WHO } : null; };
    app.post(/^\/marketplace\/seller\/(.+)$/, express.urlencoded({ extended: false }), createOwnerPageRoute({ ownerProof: proof, limiter: createLimiter("sn1", { perMin: 30, perHour: 60 }), sellerOf: (req) => ({ "a.example": A, "b.example": B })[req.params[0]] || null, notHeld: (_q, res) => res.redirect(303, "/none"), render: async ({ key, proven, refused: why, digest }) => sellerStatusPage("https://site.test", { ...record, origin: key }, { activity: proven ? { view, note: noteFor(key, digest) } : { refused: why } }) }));
    let same = true, helpAt = WHO.contact;
    mountWeeklyNoteRoutes(app, { note: x.note, express, contact: () => helpAt, clientIp: (req) => req.ip, sameOrigin: () => same, limitedWithRetryAfter: (res, v) => { if (v.limited) res.set("Retry-After", "60"); return v.limited; }, signupLimiter: createLimiter("sn2", { perMin: 30, perHour: 60 }), linkLimiter: createLimiter("sn3", { perMin: 100, perHour: 200 }), page: (title, body) => `<title>${title}</title>${body}`, esc: (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"), operatorAuthed: (req) => req.headers["x-op"] === "yes", operatorNotFound: (_q, res) => res.status(404).send("no") });
    app.use((_q, res) => res.status(404).send("site 404"));
    const srv = app.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const call = async (path, o = {}) => { const r = await fetch(`${base}${path}`, { redirect: "manual", ...o, ...(o.form ? { method: "POST", body: new URLSearchParams(o.form) } : {}) }); return { status: r.status, headers: r.headers, text: await r.text() }; };
    const fieldsIn = (html) => Object.fromEntries([...html.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)">/g)].map((h) => [h[1], h[2].replace(/&amp;/g, "&")]));

    const pub = sellerStatusPage("https://site.test", record, { activity: {} });
    ok(!pub.includes(NOTE_FORM_TITLE) && !pub.includes(WEEKLY_NOTE_PATH), "the public status page says nothing of the note");
    const wrong = await call("/marketplace/seller/a.example", { form: { secret: "x".repeat(40) } });
    ok(wrong.status === 403 && !wrong.text.includes(NOTE_FORM_TITLE) && !wrong.text.includes(WEEKLY_NOTE_PATH), "nor does the answer to a wrong secret");
    const proven = await call("/marketplace/seller/a.example", { form: { secret: SECRET } }), f = fieldsIn(proven.text);
    ok(proven.status === 200 && proven.text.includes(NOTE_FORM_TITLE) && proven.text.includes(`action="${WEEKLY_NOTE_PATH}"`) && /<label for="ss-note-email">/.test(proven.text) && /no-store/.test(proven.headers.get("cache-control")), "the answer to the owner's secret holds the labeled opt-in form, uncached");
    ok(f.seller === A && f.digest === DIGEST && f.sig && !proven.text.includes(SECRET) && /Example LLC \(Site\), 1 Road, Town/.test(proven.text) && /href="\/privacy"/.test(proven.text), "it carries the signed fields, never the secret, and says who sends the note");
    ok(!/[$]|\bwallet needed|\bprice/i.test(proven.text.slice(proven.text.indexOf(NOTE_FORM_TITLE))), "the opt-in words name no price and ask for no wallet");

    same = false;
    ok((await call(WEEKLY_NOTE_PATH, { form: { ...f, email: "o@a.example" } })).status === 403, "a signup from another site is refused");
    same = true;
    const forged = await call(WEEKLY_NOTE_PATH, { form: { ...f, seller: B, email: "o@a.example" } });
    ok(forged.status === 403 && /Enter your secret again/.test(forged.text), "a form changed to name another listing is refused in words");
    ok((await call(WEEKLY_NOTE_PATH, { form: { ...f, email: "nope" } })).status === 400, "a bad address is refused");
    const taken = await call(WEEKLY_NOTE_PATH, { form: { ...f, email: "o@a.example" } }); await x.note.idle();
    ok(taken.status === 200 && taken.text.includes(NOTE_SENT_TEXT) && /noindex/.test(taken.headers.get("x-robots-tag")) && x.mail.length === 1, "the signup is answered in words and the confirm email goes out");
    const [id, k] = linkIn(x.mail[0], "confirm"), q = `?id=${id}&k=${k}`;
    const opened = await call(`${WEEKLY_NOTE_PATH}/confirm${q}`);
    ok(opened.status === 200 && /<button class="btn btn-primary" type="submit">Confirm<\/button>/.test(opened.text) && x.subs()[0].status === "pending", "the link opens a page with a button and confirms nothing");
    ok((await call(`${WEEKLY_NOTE_PATH}/confirm?id=${id}&k=${"k".repeat(32)}`)).status === 400, "a link with a wrong signature gets the one page for every bad link");
    {
      // A damaged unsubscribe or stop link: the page must say how to stop the note, not only how to sign up again.
      const STOP = "To stop the note, use the link at the bottom of any note we sent you, or write to help@site.test and we will stop it.";
      ok(noteStopHelp("help@agent402.tools") === "To stop the note, use the link at the bottom of any note we sent you, or write to help@agent402.tools and we will stop it." && noteStopHelp("") === "", "the hosted service's sentence is the approved one, and no contact means no sentence");
      for (const action of ["unsubscribe", "stop", "confirm"]) {
        const cut = await call(`${WEEKLY_NOTE_PATH}/${action}?id=${id}&k=${k.slice(0, 9)}`);
        ok(cut.status === 400 && cut.text.includes("That link did not work") && cut.text.includes(STOP) && cut.text.includes("To sign up again"), `a damaged ${action} link answers 400 and says how to stop the note`);
      }
      const cutPost = await call(`${WEEKLY_NOTE_PATH}/unsubscribe?id=${id}&k=${k.slice(0, 9)}&page=1`, { method: "POST" });
      ok(cutPost.status === 400 && cutPost.text.includes(STOP), "so does the button behind a damaged link");
      const oneClick = await call(`${WEEKLY_NOTE_PATH}/unsubscribe?id=${id}&k=${k.slice(0, 9)}`, { method: "POST" });
      ok(oneClick.status === 400 && oneClick.text === '{"ok":false}', "a mail app's one click still gets the short JSON answer");
      helpAt = "";
      const bare = await call(`${WEEKLY_NOTE_PATH}/unsubscribe?id=${id}&k=${k.slice(0, 9)}`);
      ok(bare.status === 400 && bare.text.includes("To sign up again") && !bare.text.includes("To stop the note") && !/write to\s+and/.test(bare.text), "with no contact address set the page names none");
      helpAt = WHO.contact;
    }
    const done = await call(`${WEEKLY_NOTE_PATH}/confirm${q}`, { method: "POST" });
    ok(done.status === 200 && /You are signed up/.test(done.text) && x.subs()[0].status === "active" && /already signed up/.test((await call(`${WEEKLY_NOTE_PATH}/confirm${q}`)).text), "the button confirms, and the link then says so");
    const u = new URL(x.note.link(id, "unsubscribe")), uq = `${u.pathname}${u.search}`;
    ok((await call(uq)).status === 200 && x.subs().length === 1, "the unsubscribe link opens a page with a button");
    const one = await call(uq, { method: "POST" });
    ok(one.status === 200 && one.text === `{"ok":true}` && x.subs().length === 0, "a mail app's one click unsubscribes at once");
    ok(/You are unsubscribed/.test((await call(`${uq}&page=1`, { method: "POST" })).text), "the page's button says so in words, again and again");
    const op = await call("/__operator/seller-weekly-note.json", { headers: { "x-op": "yes" } });
    ok(op.status === 200 && JSON.parse(op.text).active === 0 && (await call("/__operator/seller-weekly-note.json")).status === 404, "the operator reads counts; nobody else finds the route");

    // switched off: as if the feature were not there
    x.state.on = false;
    const offPage = await call("/marketplace/seller/a.example", { form: { secret: SECRET } });
    ok(offPage.status === 200 && /Times shown/.test(offPage.text) && !offPage.text.includes(NOTE_FORM_TITLE) && !offPage.text.includes(WEEKLY_NOTE_PATH), "switched off, the proven page shows the numbers and no opt-in");
    ok((await call(WEEKLY_NOTE_PATH, { form: { ...f, email: "o@a.example" } })).text === "site 404" && (await call(`${WEEKLY_NOTE_PATH}/confirm?id=x&k=y`)).text === "site 404" && (await call(`${WEEKLY_NOTE_PATH}/unsubscribe`, { method: "POST" })).text === "site 404", "and the note's routes are the site's 404");
    ok((await call(uq, { method: "POST" })).text === `{"ok":true}`, "but a link from mail already sent still unsubscribes");
    ok((await call(`${WEEKLY_NOTE_PATH}/confirm${q}`)).text === "site 404" && (await call(`${WEEKLY_NOTE_PATH}/confirm${q}`, { method: "POST" })).text === "site 404", "and a signed confirm link is the site's 404 too: off, no link adds an address");
    await new Promise((r) => srv.close(r));
  }

  // ---- attack review: one mailbox named by many listings
  {
    const x = make(); const many = Array.from({ length: 29 }, (_, i) => `https://l${i}.example`); for (const l of many) x.state.listed.add(l);
    const answers = [];
    for (const l of many) { answers.push(await x.note.signup({ ...x.note.formFields(l, DIGEST), email: "Victim@mail.example" })); await x.note.idle(); }
    ok(x.mail.length === MAILBOX_CONFIRMS_PER_DAY && MAILBOX_CONFIRMS_PER_DAY === 2 && answers.every((a) => JSON.stringify(a) === `{"ok":true}`) && x.state.confirmLeft === 100 - MAILBOX_CONFIRMS_PER_DAY, `29 listings naming one mailbox send it ${MAILBOX_CONFIRMS_PER_DAY} links in a day, each answered the same, and take no more of the shared cap (${x.mail.length})`);
    await x.note.signup({ ...x.note.formFields(many[5], DIGEST), email: "victim+tag@mail.example" }); await x.note.idle();
    ok(x.mail.length === MAILBOX_CONFIRMS_PER_DAY, "another spelling of the same mailbox is the same mailbox");
    for (let d = 1; d <= 6; d++) { clock = START + d * DAY; for (const l of many.slice(0, 5)) { await x.note.signup({ ...x.note.formFields(l, DIGEST), email: "victim@mail.example" }); await x.note.idle(); } }
    ok(x.mail.length === MAILBOX_CONFIRMS_30_DAYS && MAILBOX_CONFIRMS_30_DAYS === 6, `and ${MAILBOX_CONFIRMS_30_DAYS} links in 30 days, however many days pass (${x.mail.length})`);
    ok(!JSON.stringify(x.file().boxes).includes("victim") && Object.keys(x.file().boxes).length === 1, "the count is kept under a keyed code, never the address");
    await x.note.signup({ ...x.note.formFields(many[0], DIGEST), email: "other@mail.example" }); await x.note.idle();
    ok(x.mail.at(-1).to === "other@mail.example", "another mailbox is served as before");
    clock = START;
  }
  // ---- attack review: off, an old confirm link adds nobody
  {
    const x = make();
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "owner@a.example" }); await x.note.idle();
    const [id, k] = linkIn(x.mail[0], "confirm");
    x.state.on = false;
    ok(!(await x.note.confirm(id, k)).ok && x.subs()[0].status === "pending" && await x.note.confirmState(id, k) === "gone", "switched off, a confirm link from before stores no active address");
    x.state.on = true;
    ok((await x.note.confirm(id, k)).ok, "switched on again, the same link confirms");
  }
  // ---- attack review: an outage takes one place of the day's cap, not one a try
  {
    const x = make(); const id = await join_(x);
    clock = monday(1); x.state.answer = () => ({ ok: false, status: null, code: "timeout" });
    for (let i = 0; i < 6; i++) { await x.note.tick(); clock += 10 * 60_000; }
    ok(x.mail.length === 7 && x.state.dailyLeft === 99, `six tries of one note during an outage take one daily send (${100 - x.state.dailyLeft})`);
    // ---- and a limit answer after a try with no answer keeps the claim: never a second note for the week
    x.state.answer = () => ({ ok: false, status: 429, code: "rate_limit_exceeded" });
    await x.note.tick();
    ok(x.subs()[0].claim?.week === "2027-01-11" && x.subs()[0].claim.tried === true && x.state.dailyLeft === 99, "a limit answer after an unanswered try keeps the claim and its place");
    clock += RESEND_CLAIM_MS + HOUR; x.state.answer = () => ({ ok: true, status: 200, code: null });
    const n = x.mail.length; await x.note.tick();
    ok(x.mail.length === n && x.subs()[0].week === "2027-01-11" && !x.subs()[0].claim, "past the provider's key window that week's note is never sent again");
    // ---- and so does one after a server died with the note taken and nothing written down
    for (const [status, code] of [[429, "rate_limit_exceeded"], [422, "validation_error"]]) {
      clock = START; const d = make(); await join_(d);
      clock = monday(1); d.state.answer = () => { throw new Error("killed after the provider took it"); };
      await d.note.tick().catch(() => {});
      const tried = d.mail.length; d.state.answer = () => ({ ok: false, status, code });
      for (let i = 0; i < 3; i++) { clock += HOUR; await d.note.tick(); }
      clock += RESEND_CLAIM_MS; d.state.answer = () => ({ ok: true, status: 200, code: null }); const sofar = d.mail.length;
      for (let i = 0; i < 3; i++) { await d.note.tick(); clock += HOUR; }
      ok(tried === 2 && d.mail.length === sofar && d.subs()[0].week === "2027-01-11", `a claim found already made is never given back on a ${status}: one note for the week (${d.mail.length - sofar} more after the key's window)`);
    }
    ok(x.mail.every((m2, i) => i === 0 || m2.idempotencyKey === `sn-${id}-2027-01-11`), "every try carried the one key");
    clock = START;
  }
  // ---- attack review, as the second review left it: one refused send deletes nobody
  {
    const x = make(); await join_(x);
    clock = monday(1); x.state.answer = () => ({ ok: false, status: 422, code: "validation_error" });
    const r = await x.note.tick(), n = x.mail.length;
    ok(r.refused === 1 && r.rejected === 0 && x.subs().length === 1 && (await x.note.tick()).sent === 0 && x.mail.length === n, "a refusal that is not about the address deletes nobody, and is not repeated that week");
    clock = monday(2); x.state.answer = () => ({ ok: true, status: 200, code: null });
    ok((await x.note.tick()).sent === 1 && x.mail.length === n + 1, "the next week's note is sent");
    clock = START;
  }
  // ---- attack review: the deletions run when the switch is on but mail cannot be sent
  {
    const x = make(); await join_(x);
    x.state.on = false; x.state.asked = true; // SELLER_WEEKLY_NOTE=on with a mail setting missing
    await x.note.tick();
    ok(Number.isFinite(x.file().offSince) && x.subs().length === 1, "the clock starts the day notes cannot be sent, whatever the switch says");
    clock += LIST_KEEP_MS + 1; await x.note.tick();
    ok(x.subs().length === 0 && Object.keys(x.file().boxes).length === 0, "and every address and code is deleted within 30 days");
    const y = make(); y.state.listed.add(A);
    await y.note.signup({ ...y.note.formFields(A, DIGEST), email: "p@a.example" }); await y.note.idle();
    y.state.on = false; y.state.asked = true; clock += PENDING_TTL_MS + 1; await y.note.tick();
    ok(y.subs().length === 0, "an unconfirmed address is deleted on time there too");
    clock = START;
  }
  // ---- attack review: mail names the listing's host, never a path seller's own words
  {
    const P = "https://shared.example/Buy-Cheap-Pills-Now/" + "x".repeat(200);
    const c = buildNoteConfirmEmail({ seller: P, url: "https://site.test/c", stopUrl: "https://site.test/s", sender: WHO });
    const w = buildWeeklyNoteEmail({ seller: P, activity: { ...week, shown: { state: "counted", count: 1 }, opened: { state: "off" }, bought: { state: "counted", count: 0 } }, misses: m, statusUrl: "https://site.test/status", unsubscribeUrl: "https://site.test/u", sender: WHO });
    ok(c.subject === "Confirm the weekly note for shared.example" && !/Pills|xxxx/i.test(`${c.subject}${c.text}${c.html}`), "the confirm email, sent to an address the seller chose, names the host alone");
    ok(w.subject === "Your listing last week: shared.example" && !/Pills|xxxx/i.test(`${w.subject}${w.text}${w.html}`), "and so does the weekly note");
  }
  // ---- attack review: the link pages are private pages, in every copy of the list
  {
    const { BEARER_PAGE_PATH } = await import("../src/bearer-paths.js"), { securityHeaders } = await import("../src/security-headers.js");
    const pages = ["confirm", "unsubscribe", "stop"].map((a) => `${WEEKLY_NOTE_PATH}/${a}`);
    ok(pages.every((p2) => BEARER_PAGE_PATH.test(p2)) && !BEARER_PAGE_PATH.test("/marketplace/seller/a.example") && !BEARER_PAGE_PATH.test("/marketplace"), "the confirm, unsubscribe and stop pages are on the private-page list, and no other marketplace page is");
    const copies = ["../assets/js/ga-loader.js", "../assets/js/posthog-loader.js", "../assets/js/cdn-rum-loader.js", "../services/live/public/ga-loader.js"].map((f) => readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8"));
    ok(copies.every((src) => src.includes(BEARER_PAGE_PATH.source)), "every loader carries the same list, character for character");
    const policy = (path) => { const h = {}; securityHeaders()({ path, headers: {}, method: "GET", query: {} }, { setHeader: (k2, v) => { h[k2.toLowerCase()] = v; }, getHeader: (k2) => h[k2.toLowerCase()], set() { return this; }, removeHeader() {} }, () => {}); return h["referrer-policy"]; };
    ok(pages.every((p2) => policy(p2) === "no-referrer"), `those pages send no referrer (${pages.map(policy).join()})`);
  }
  // ---- second review 1: the mailbox limit is a rolling window, and its code expires
  {
    const x = make(); const many = Array.from({ length: 12 }, (_, i) => `https://m${i}.example`); for (const l of many) x.state.listed.add(l);
    const ask = async (i) => { await x.note.signup({ ...x.note.formFields(many[i], DIGEST), email: "victim@mail.example" }); await x.note.idle(); };
    for (let d = 0; d < 4; d++) { clock = START + d * DAY; await ask(d * 3); await ask(d * 3 + 1); await ask(d * 3 + 2); }
    ok(x.mail.length === 6, `a mailbox gets 2 links a day and 6 in any 30 days (${x.mail.length})`);
    clock = START + 2 * DAY + 30 * DAY + HOUR; await x.note.tick();
    ok(Object.keys(x.file().boxes).length === 0, "30 days after the last confirm email counted for the mailbox (an entry that got no mail does not count), its code and its times are deleted");
    await ask(0);
    ok(x.mail.length === 7 && x.mail.at(-1).to === "victim@mail.example", "and the mailbox can be signed up again: a stranger's mails lock nobody out for good");
    clock = START;
  }
  // ---- second review 2: a rejection on our side deletes nobody
  {
    const sellers = Array.from({ length: 10 }, (_, i) => `https://r${i}.example`);
    const fill = async (x) => { for (const [i, l] of sellers.entries()) { x.state.listed.add(l); await join_(x, l, `o${i}@r.example`); } };
    const x = make(); await fill(x);
    clock = monday(1); x.state.answer = () => ({ ok: false, status: 422, code: "validation_error" }); // a bad sender setting: every send refused
    logs.length = 0;
    const r = await x.note.tick();
    ok(x.subs().length === 10 && r.stopped === "rejections" && x.mail.filter((m2) => /last week/.test(m2.subject)).length === 3, `every send refused the same way: the run stops after 3 and nobody is deleted (${x.subs().length} held, stopped ${r.stopped})`);
    ok(logs.some((l) => /\[seller-weekly-note\] stopped: 3 of 3 sends refused/.test(l)) && !logs.some((l) => /@|r\d\.example/.test(l)), "a count line says so, with no address");
    const n = x.mail.length; await x.note.tick();
    ok(x.mail.length === n, "and it is not tried again for some hours");
    clock += CHECK_GAP_MS + 1; x.state.answer = () => ({ ok: true, status: 200, code: null });
    ok((await x.note.tick()).sent === 10, "once the setting is fixed, every seller gets that week's note");
    clock = START;
    // fourth review 2, 3: refused addresses stop nobody else; a strike needs the rest of the week's sends to have gone well
    {
      const fill = async (y, n, bad) => { y.state.dailyLeft = 1e6; y.state.confirmLeft = 1e6; clock = START; for (let i = 0; i < n; i++) { const l = `https://s${i}.example`; y.state.listed.add(l); await join_(y, l, `${i < bad ? "dead" : "fine"}${i}@m.example`); } };
      const refuseDead = (m2) => (/^dead/.test(m2.to) ? { ok: false, status: 422, code: "validation_error" } : { ok: true, status: 200, code: null }), accept = () => ({ ok: true, status: 200, code: null });
      const runWeek = async (y, w) => { clock = monday(w); const r1 = await y.note.tick(); clock += CHECK_GAP_MS + 1; const r2 = await y.note.tick(); return { first: r1, deleted: (r1.rejected || 0) + (r2.rejected || 0) }; };
      // 3 dead among 60 healthy, the dead ones first in line
      const y = make(); await fill(y, 63, 3); y.state.answer = refuseDead;
      const weeks = [];
      for (let w = 1; w <= 6; w++) {
        const from = y.mail.length; if (w === 5) logs.length = 0;
        const r = await runWeek(y, w);
        weeks.push({ got: new Set(y.mail.slice(from).filter((m2) => /last week/.test(m2.subject) && /^fine/.test(m2.to)).map((m2) => m2.to)).size, first: r.first.sent, stopped: r.first.stopped, held: y.subs().length, deleted: r.deleted });
        if (w === 5) ok(logs.some((l) => /\[seller-weekly-note\] deleted 3 addresses the provider refused in 4 separate weeks/.test(l)) && !logs.some((l) => /@|s\d+\.example/.test(l)), "a count line says so, with no address");
      }
      ok(weeks.every((w) => w.got === 60), `3 refused addresses beside 60 healthy sellers: all 60 get their note every week (${weeks.map((w) => w.got).join()})`);
      ok(weeks.slice(1).every((w) => w.first === 60 && w.stopped === null), `from the second week the refused ones are tried last and stop no run (${weeks.map((w) => `${w.first}/${w.stopped}`).join(" ")})`);
      ok(weeks.slice(0, 4).every((w) => w.held === 63) && weeks[4].held === 60 && weeks[4].deleted === 3 && weeks[5].held === 60 && !JSON.stringify(y.file()).includes("dead") && (await y.note.stats()).deletedRefused === 3, `refused in 4 weeks whose other sends went well, the 3 are deleted by week 5, and the operator's view counts them (${weeks.map((w) => w.held).join()})`);
      // a fault of ours that refuses 4 of 20
      const f3 = make(); await fill(f3, 20, 4); f3.state.answer = refuseDead;
      for (let w = 1; w <= 3; w++) await runWeek(f3, w);
      f3.state.answer = accept;
      const back = await runWeek(f3, 4), after = [await runWeek(f3, 5), await runWeek(f3, 6)];
      ok(f3.subs().length === 20 && back.first.sent === 20 && after.every((r) => r.deleted === 0), `4 of 20 refused for three weeks, then accepted: none is deleted, then or later (${f3.subs().length})`);
      const f5 = make(); await fill(f5, 20, 4); f5.state.answer = refuseDead;
      const gone = []; for (let w = 1; w <= 7; w++) gone.push((await runWeek(f5, w)).deleted);
      ok(gone.slice(0, 4).every((n) => n === 0) && gone.every((n) => n <= 1) && gone.join() === "0,0,0,0,1,1,1", `4 of 20 refused for week after week: none before week 5, then at most 1 a week (${gone.join()})`);
      // a strike is undone by an accepted send
      const u = make(); await fill(u, 20, 1); u.state.answer = refuseDead;
      for (let w = 1; w <= 3; w++) await runWeek(u, w);
      u.state.answer = accept; await runWeek(u, 4); u.state.answer = refuseDead;
      const lateGone = []; for (let w = 5; w <= 8; w++) lateGone.push((await runWeek(u, w)).deleted);
      ok(lateGone.join() === "0,0,0,0" && u.subs().length === 20, `an accepted send between them starts the count again (${lateGone.join()})`);
      // a refusal of everything deletes nobody, however long it lasts and however small the list
      for (const size of [63, 2]) {
        const z = make(); await fill(z, size, 0);
        z.state.answer = () => ({ ok: false, status: 422, code: "validation_error" });
        for (let w = 1; w <= 6; w++) for (let k = 0; k < 4; k++) { clock = monday(w) + k * (CHECK_GAP_MS + 1); await z.note.tick(); }
        ok(z.subs().length === size, `every send refused for 6 weeks, ${size} sellers: nobody is deleted (${z.subs().length})`);
        z.state.answer = accept; clock = monday(7);
        const rz = await z.note.tick(); ok(rz.sent === size && z.subs().length === size, `and all get their note once sending works (${size})`);
      }
      clock = START;
    }
    const one = make(); await join_(one);
    clock = monday(3); one.state.answer = () => ({ ok: false, status: 422, code: "validation_error" }); await one.note.tick();
    clock = monday(4); await one.note.tick();
    ok(one.subs().length === 1, "by default no answer of the mail provider is read as being about the recipient, so none deletes an address");
    clock = START;
  }
  // ---- second review 3: the mailbox code is a record that is held
  {
    const seen = [];
    const x = make({ over: { onRecords: (h) => seen.push(h) } });
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "gone@a.example" }); await x.note.idle();
    clock += PENDING_TTL_MS + 1; await x.note.tick();
    ok(x.subs().length === 0 && Object.keys(x.file().boxes).length === 1 && seen.at(-1) === true, "with the signup gone and its code still kept, records are held, so /privacy still describes them");
    clock += 30 * DAY; await x.note.tick();
    ok(Object.keys(x.file().boxes).length === 0 && seen.at(-1) === false, "and not once the code is deleted");
    const L = await import("../src/seller-weekly-note-legal.js");
    ok(L.WEEKLY_NOTE_RETENTION.includes("To limit how many confirm emails one address can be sent, we keep a scrambled code made from the address, with the times we counted, for 30 days after the last confirm email we counted for it."), "the retention text says so");
    clock = START;
  }
  // ---- second review 4: a range's edge proves nothing about one more search
  {
    const at = (n) => ({ since: "2026-12-01", days: { "2027-01-05": { weather: [3, n] } } });
    const band = (n, off) => topicMisses(at(n), ["weather"], week, { jitter: () => off }).topics[0].band;
    const OFFS = [-3, -2, -1, 0, 1, 2, 3];
    ok(band(10, 0) === "10 to 24" && band(10, -3) === "fewer than 10" && band(7, 3) === "10 to 24" && band(2, -3) === "fewer than 10" && band(0, -3) === "fewer than 10", "the count is moved by the offset before it is put in a range, never below nothing");
    let blind = true;
    for (const [edge] of NOTE_BANDS.filter((b) => b[0] > 0)) for (let n = edge - 3; n <= edge + 1; n++) {
      const a = new Set(OFFS.map((o) => band(n, o))), b = new Set(OFFS.map((o) => band(n + 1, o)));
      // whichever range is shown for n is also one that n + 1 shows under some offset, and the other way round
      if (![...a].every((v) => b.has(v)) || ![...b].every((v) => a.has(v))) blind = false;
    }
    ok(blind, "at every edge, each range one count can show is one the next count can show too: a step proves nothing about one search");
    ok(JSON.stringify(topicMisses(at(17), ["weather"], week, { jitter: () => 2 })) === JSON.stringify(topicMisses(at(18), ["weather"], week, { jitter: () => 2 })) && !/\b(17|19)\b/.test(JSON.stringify(topicMisses(at(17), ["weather"], week, { jitter: () => 2 }))), "and neither the count nor the offset leaves the function");
    // the offset the server uses: fixed for a listing, topic and week, within -3..3, and different across them
    const x = make(); const id = await join_(x);
    const offs = new Set(); for (let w = 1; w <= 40; w++) offs.add(x.note.offsetFor(A, "weather", `2027-${String(w).padStart(2, "0")}`));
    ok(x.note.offsetFor(A, "weather", "2027-01-11") === x.again().note.offsetFor(A, "weather", "2027-01-11") && [...offs].every((o) => Number.isInteger(o) && o >= -3 && o <= 3) && offs.size >= 5, `the offset is keyed, fixed per listing, topic and week, and spread over -3 to 3 (${[...offs].sort().join()})`);
    clock = monday(1); x.state.counts = at(10); x.state.topics = ["weather"]; await x.note.tick();
    const shown = /Weather and environment: ([a-z0-9 ]+) searches/.exec(x.mail.at(-1).text)[1];
    ok(shown === noteBand(Math.max(0, 10 + x.note.offsetFor(A, "weather", "2027-01-11"))) && id.length > 0, `the note's range is the offset count's (${shown})`);
    clock = START;
  }
  // ---- second review 5: each list is sure of its half of a day, and may use the other's late
  {
    let cap = 10, other = true;
    const sent = [];
    const mk = (dir) => createNewsletter({ dir, secret: "test-secret", baseUrl: "https://site.test", on: () => true, asked: () => true, now: () => clock, log: () => {}, dailyMax: () => cap, confirmMax: () => 100_000, sender: () => WHO, board: async () => [], gapMs: 0, otherListOn: () => other, send: async (m2) => { sent.push(m2); return { ok: true, status: 200, code: null }; } });
    const issueTo = async (nl, n) => {
      for (let i = 0; i < n; i++) { await nl.signup({ email: `r${i}@read.example` }); await nl.idle(); const u = new URL(/https:\/\/site\.test\/newsletter\/confirm\?\S+/.exec(sent.at(-1).text)[0]); await nl.confirm(u.searchParams.get("id"), u.searchParams.get("k")); }
      const d = await nl.saveDraft({ subject: "News", body: "Hello." }), pv = await nl.preview(d.id);
      sent.length = 0; await nl.approve(d.id, pv.code); await nl.idle(); await nl.tick();
    };
    clock = Date.parse("2027-03-02T09:00:00Z");
    const nl = mk(join(ROOT, "two-sided")); await issueTo(nl, 12);
    ok(sent.length === 5 && (await nl.stats()).sentToday === 5, `in the morning an issue takes its half of the day and leaves the notes theirs (${sent.length} of ${cap})`);
    let took = 0; for (let i = 0; i < 8; i++) if (await nl.sharedCaps.takeDaily()) took++;
    ok(took === 5, `the notes take their half (${took})`);
    clock = Date.parse("2027-03-03T09:00:00Z"); sent.length = 0; await nl.tick();
    ok(sent.length === 5, "the next morning the issue takes its half again");
    clock = Date.parse("2027-03-03T19:00:00Z"); await nl.tick();
    ok(sent.length === 7 && (await nl.stats()).sentToday === 7, `late in the day it may use what the notes left (${sent.length} of 12 readers reached)`);
    took = 0; for (let i = 0; i < 8; i++) if (await nl.sharedCaps.takeDaily()) took++;
    ok(took === 3, `and so may the notes, up to the day's cap (${took})`);
    other = false; clock = Date.parse("2027-03-05T09:00:00Z");
    const solo = mk(join(ROOT, "two-sided-off")); await issueTo(solo, 12);
    ok(sent.length === 10, "with the weekly note off, an issue has the whole day as before");
    clock = START;
  }
  // ---- second review 6: least recently sent first, the rest carried, a stale note skipped and counted
  {
    const x = make(); const five = Array.from({ length: 5 }, (_, i) => `https://q${i}.example`);
    for (const [i, l] of five.entries()) { x.state.listed.add(l); clock = START + i * 60_000; await join_(x, l, `o${i}@q.example`); }
    const got = () => x.mail.filter((m2) => /last week/.test(m2.subject)).map((m2) => m2.to[1]).join("");
    clock = monday(1); x.state.dailyLeft = 2; await x.note.tick();
    ok(got() === "01", `with room for two, the two who waited longest go first (${got()})`);
    clock += DAY; x.state.dailyLeft = 2; await x.note.tick();
    ok(got() === "0123", `the rest are carried to the following days (${got()})`);
    x.state.dailyLeft = 0; clock = monday(1) + 6 * DAY; await x.note.tick();
    clock = monday(2); x.state.dailyLeft = 2; logs.length = 0;
    const r = await x.note.tick();
    ok(got() === "012340" && r.late === 1, `the next week the one never sent goes first, then the one sent longest ago (${got()}), and the note it missed is counted, not sent late (${r.late})`);
    ok(x.mail.at(-2).to === "o4@q.example" && /January 11, 2027 to January 17, 2027/.test(x.mail.at(-2).text) && logs.some((l) => /skipped 1 note more than 6 days late/.test(l)) && (await x.note.stats()).skippedLate === 1, "it gets the new week's note, and a count line and the operator's view say one was skipped");
    await x.note.tick();
    ok((await x.note.stats()).skippedLate === 1, "counted once");
    clock = START;
  }
  // ---- the /trust row
  {
    const { weeklyNoteTrustRows } = await import("../src/seller-weekly-note-legal.js");
    const ONV = { SELLER_WEEKLY_NOTE: "on", EMAIL_FROM: "a@site.test", RESEND_API_KEY: "k", COMPANY_POSTAL_ADDRESS: "1 Road", NEWSLETTER_SECRET: "s".repeat(32), BASE_URL: "https://agent402.tools" };
    ok(weeklyNoteTrustRows({}).length === 0 && JSON.stringify(weeklyNoteTrustRows(ONV)) === JSON.stringify([{ category: "Weekly seller note", name: "Resend", providers: ["Resend"], controllerOnly: true, gets: "The seller's email address and the note's contents: the email with the link to confirm, and each note" }]), "the /trust row is shown only while the note is on, as the newsletter's is");
  }
  // ---- fourth review 1: every stored code says which secret made it
  {
    const dir = join(ROOT, "keyid"), x = make({ dir });
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "one@k.example" }); await x.note.idle();
    const stop = linkIn(x.mail.at(-1), "stop"); await x.note.stopMail(stop[0], stop[1]);
    const f1 = x.file(), id1 = Object.values(f1.boxes)[0].k;
    ok(/^[A-Za-z0-9_-]{8}$/.test(id1) && Object.values(f1.never)[0].k === id1 && !("keyCheck" in f1) && !JSON.stringify(f1).includes("test-secret"), "each mailbox code and each do-not-mail code carries a short id of the secret, and no check value is kept to overwrite");
    const y = make({ dir, over: { secret: "another-secret" } });
    await y.note.signup({ ...y.note.formFields(B, DIGEST), email: "two@k.example" }); await y.note.idle();
    const ks = Object.values(y.file().boxes).map((b) => b.k);
    ok(ks.length === 1 && ks[0] === id1 && y.mail.length === 0, "after the secret changes, the old code keeps its id, and is never taken for the new secret's");
    clock += 31 * DAY; await y.note.tick();
    ok(Object.keys(y.file().boxes).length === 0, "and a code under the old secret still expires on its own clock");
    clock = START;
  }
  // ---- fifth review: a changed secret never mails an address that opted out
  {
    const dir = join(ROOT, "rotate"), OLD = "test-secret", NEW = "a-new-secret";
    const x = make({ dir });
    await x.note.signup({ ...x.note.formFields(A, DIGEST), email: "out@k.example" }); await x.note.idle();
    const stop = linkIn(x.mail.at(-1), "stop"); await x.note.stopMail(...stop);
    for (const l of [A, B]) { await x.note.signup({ ...x.note.formFields(l, DIGEST), email: "lim@k.example" }); await x.note.idle(); }
    const waiting = linkIn(x.mail.at(-1), "confirm");
    ok(x.mail.length === 3, "before the change: one stopped address, and one mailbox at its limit for the day");
    logs.length = 0;
    const oldId = Object.values(x.file().never)[0].k;
    const bare = make({ dir, over: { secret: NEW } }); bare.state.listed.add("https://c.example");
    const a1 = await bare.note.signup({ ...bare.note.formFields("https://c.example", DIGEST), email: "out@k.example" }); await bare.note.idle();
    await bare.note.signup({ ...bare.note.formFields("https://c.example", DIGEST), email: "new@k.example" }); await bare.note.idle();
    ok(JSON.stringify(a1) === '{"ok":true}' && bare.mail.length === 0 && !bare.subs().some((u) => u.seller === "https://c.example"), "after a secret change with no previous secret set, a signup gets the usual answer, no mail, and is not kept");
    ok(logs.some((l) => /\[seller-weekly-note\] signups are not taken: \d+ stored code\(s\) were made with another secret\. Set NEWSLETTER_SECRET_PREVIOUS/.test(l)) && !logs.some((l) => /@/.test(l)), "a count line names the setting that is missing");
    const st = await bare.note.stats();
    ok(st.suppressionKeys?.ok === false && st.suppressionKeys.otherKey === 3 && /NEWSLETTER_SECRET_PREVIOUS/.test(st.warnings.join(" ")), "and the operator's view shows the list as failing");
    const y = make({ dir, over: { secret: NEW, previousSecret: OLD } }); y.state.listed.add("https://c.example");
    const y0 = await y.note.stats();
    ok(y0.suppressionKeys.ok === true && y0.suppressionKeys.previousKey === 3 && y0.warnings.join("|") === "Previous secret still needed: 3 code(s). Keep NEWSLETTER_SECRET_PREVIOUS set until this count reads 0." && !st.warnings.some((w) => /once this warning is gone/.test(w)), "setting the previous secret does not clear the notice: it counts the codes still under it, and says to keep it until that reads 0");
    await y.note.signup({ ...y.note.formFields("https://c.example", DIGEST), email: "Out+x@k.example" }); await y.note.idle();
    ok((await y.note.stats()).suppressionKeys.previousKey === 1, "codes rewritten under the current secret leave the count");
    await y.note.signup({ ...y.note.formFields("https://c.example", DIGEST), email: "lim@k.example" }); await y.note.idle();
    ok(y.mail.length === 0, "with the previous secret set, the stopped address and the mailbox at its limit are still not mailed");
    const f = y.file(), newId = Object.values(f.never)[0].k;
    ok(Object.keys(f.never).length === 1 && newId !== oldId && Object.values(f.boxes).every((b) => b.k === newId) && Object.keys(f.boxes).length === 2, "and each code, once seen, is rewritten under the current secret");
    ok((await y.note.stopMail(...stop)).ok && (await y.note.confirm(...waiting)).ok && y.subs().some((u) => u.status === "active"), "a stop link and a confirm link signed under the previous secret still work");
    const un = linkIn({ text: x.note.link(y.subs().find((u) => u.status === "active").id, "unsubscribe") }, "unsubscribe");
    ok((await y.note.unsubscribe(...un)).ok && !y.subs().some((u) => u.status === "active"), "and so does an unsubscribe link");
    await y.note.signup({ ...y.note.formFields("https://c.example", DIGEST), email: "fresh@k.example" }); await y.note.idle();
    const y9 = await y.note.stats();
    ok(y.mail.length === 1 && y9.suppressionKeys.ok === true && y9.suppressionKeys.previousKey === 1 && y9.warnings.length === 1, "new signups are taken; the old stop link pressed with no signup on file left one code under the previous secret, and the count says so");
    const z = make({ dir, over: { secret: NEW } }); z.state.listed.add("https://d.example");
    await z.note.signup({ ...z.note.formFields("https://d.example", DIGEST), email: "out@k.example" }); await z.note.idle();
    ok(z.mail.length === 0 && (await z.note.stats()).suppressionKeys.ok === false, "an old stop link pressed after the change keeps its code under the old key id, so with the previous secret removed too early signups stop again and nobody is mailed");
    clock = START;
  }
  // ---- fourth review 4: a mailbox at its limit is answered like any other, and the usual answer gives a way on
  {
    const x = make(); const ls = Array.from({ length: 4 }, (_, i) => `https://k${i}.example`); for (const l of ls) x.state.listed.add(l);
    const C = await import("../src/seller-weekly-note-copy.js");
    const got = []; for (const l of ls.slice(0, 3)) got.push(await x.note.signup({ ...x.note.formFields(l, DIGEST), email: "me@box.example" }));
    await x.note.idle();
    ok(x.mail.length === 2 && got.every((a) => JSON.stringify(a) === '{"ok":true}'), "a signup held back by the mailbox's limit is answered exactly as one that sends a link");
    ok(NOTE_SENT_TEXT.endsWith("Look in spam too. If no email arrives within an hour, try another address or try again later.") && !("NOTE_LATER_TEXT" in C) && !("NOTE_LATER_TITLE" in C), "the usual answer tells everyone what to do if no email comes, and there is no other answer");
    const express2 = (await import("express")).default, app = express2();
    mountWeeklyNoteRoutes(app, { note: x.note, express: express2, clientIp: (req) => req.ip, sameOrigin: () => true, limitedWithRetryAfter: () => false, signupLimiter: { check: () => ({ limited: false }) }, linkLimiter: { check: () => ({ limited: false }) }, page: (title, body) => `<h1>${title}</h1>${body}`, esc: (v) => String(v), operatorAuthed: () => false, operatorNotFound: (_q, res) => res.status(404).end() });
    const srv = app.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
    const post = async (form) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}${WEEKLY_NOTE_PATH}`, { method: "POST", body: new URLSearchParams(form) }); return { status: r.status, text: await r.text() }; };
    const full = await post({ ...x.note.formFields(ls[3], DIGEST), email: "me@box.example" }), fine = await post({ ...x.note.formFields(ls[3], DIGEST), email: "other@box.example" });
    ok(full.status === 200 && fine.status === 200 && full.text === fine.text && !/Not right now/.test(full.text), "the page for a mailbox at its limit is the same page, byte for byte");
    await new Promise((r) => srv.close(r));
    clock = START;
  }
  // ---- the line about the forms that take an address
  {
    const { addressFormsWords } = await import("../src/newsletter-copy.js");
    const NOTE = { SELLER_WEEKLY_NOTE: "on", EMAIL_FROM: "a@site.test", RESEND_API_KEY: "k", COMPANY_POSTAL_ADDRESS: "1 Road", NEWSLETTER_SECRET: "s".repeat(32), BASE_URL: "https://agent402.tools" };
    const flat = (e) => addressFormsWords(e).replace(/\n/g, " ");
    ok(flat({ ...NOTE, NEWSLETTER: "on" }) === "Free email alerts, the newsletter and the weekly seller note are the forms that take an address, and each says so where you enter it", "with both on, the line names the newsletter and the weekly seller note");
    ok(flat(NOTE) === "Free email alerts and the weekly seller note are the forms that take an address, and each says so where you enter it", "with the note alone, it names the two");
    ok(addressFormsWords({ ...NOTE, SELLER_WEEKLY_NOTE: "", NEWSLETTER: "on" }) === "Free email\nalerts and the newsletter are the forms that take an address, and each\nsays so where you enter it" && addressFormsWords({}) === "Free email\nalerts are the form that takes an address, and it\nsays so where you enter it", "the two texts served before are unchanged, line breaks and all");
    ok([NOTE, { ...NOTE, NEWSLETTER: "on" }].every((e) => /^Free email\nalerts[^\n]+, and each\nsays so where you enter it$/.test(addressFormsWords(e))), "the new ones break where the old ones do");
  }
  // ---- the consent words on /privacy
  {
    const { newsletterConsentWords } = await import("../src/newsletter-copy.js");
    const NOTE = { SELLER_WEEKLY_NOTE: "on", EMAIL_FROM: "a@site.test", RESEND_API_KEY: "k", COMPANY_POSTAL_ADDRESS: "1 Road", NEWSLETTER_SECRET: "s".repeat(32), BASE_URL: "https://agent402.tools" };
    (await import("../src/newsletter-form.js")).noteNewsletterRecords(false); // earlier blocks left newsletter records held in this process
    const J = (e) => JSON.stringify(newsletterConsentWords(e));
    ok(J({ ...NOTE, NEWSLETTER: "on" }) === JSON.stringify({ what: "for email alerts, the newsletter and the weekly seller note", where: "in every alert, every issue and every note" }), "with both on, the consent words name the note");
    ok(J(NOTE) === JSON.stringify({ what: "for email alerts and the weekly seller note", where: "in every alert and every note" }), "with the note alone, they name the two");
    ok(J({ ...NOTE, SELLER_WEEKLY_NOTE: "", NEWSLETTER: "on" }) === JSON.stringify({ what: "for email alerts and the newsletter", where: "in every alert and every issue" }) && J({}) === JSON.stringify({ what: "for email alerts", where: "in every alert" }), "the two served before are unchanged");
  }
  // ---- /privacy and /terms: the approved words, only while the note is on or its records are held
  {
    const { privacyPage } = await import("../src/privacy.js"), { termsPage } = await import("../src/terms.js");
    const L = await import("../src/seller-weekly-note-legal.js");
    // The page's text as a real HTML parser reads it (jsdom), not tags cut out by a pattern: a pattern can leave markup behind.
    const { JSDOM } = await import("jsdom");
    const text = (html) => new JSDOM(String(typeof html === "string" ? html : html.body)).window.document.documentElement.textContent.replace(/\s+/g, " ");
    const withEnv = (vars, fn) => { const was = {}; for (const [k, v] of Object.entries(vars)) { was[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; } try { return fn(); } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
    const ON = { SELLER_WEEKLY_NOTE: "on", EMAIL_FROM: "a@site.test", RESEND_API_KEY: "k", COMPANY_POSTAL_ADDRESS: "1 Road", NEWSLETTER_SECRET: "s".repeat(32) };
    const read = (vars) => withEnv(vars, () => ({ privacy: text(privacyPage("https://agent402.tools")), terms: text(termsPage("https://agent402.tools")) }));
    const off = read({ SELLER_WEEKLY_NOTE: undefined }), on = read(ON);
    ok(!/weekly seller note/i.test(off.privacy) && !/weekly seller note/i.test(off.terms) && off.privacy.includes("and they can appear in a paid report. Add record=false"), "switched off, /privacy and /terms say nothing of the note and the search-count sentence is as it was");
    ok(on.privacy.includes(`Weekly seller note. ${L.WEEKLY_NOTE_PRIVACY}`) && on.privacy.includes(L.WEEKLY_NOTE_RETENTION), "on, /privacy holds the approved item and the approved retention text, word for word");
    ok(on.privacy.includes(`We keep only those numbers, never your words or anything about who searched, and they can appear in a paid report or a weekly seller note. ${L.WEEKLY_NOTE_SEARCHERS} Add record=false`), "and the search-count sentence names the note, with the line for people who search after it");
    ok(on.terms.includes(`Listed sellers are independent.`) && on.terms.includes(`The weekly seller note. ${L.WEEKLY_NOTE_TERMS}`) && on.terms.indexOf(L.WEEKLY_NOTE_TERMS) > on.terms.lastIndexOf("The published index") && on.terms.indexOf(L.WEEKLY_NOTE_TERMS) < on.terms.lastIndexOf("Copyright complaints"), "on, /terms holds the approved sentence in the section on the published index");
    const draft = readFileSync(fileURLToPath(new URL("../src/seller-weekly-note-legal.js", import.meta.url)), "utf8");
    ok(L.WEEKLY_NOTE_TERMS === "The weekly seller note is free and optional, its numbers are counts and not a promise of sales, and asking for it or stopping it does not change how a listing is ranked, routed or listed." && draft.includes("It is sent through Resend."), "the terms sentence is the approved one");
    L.noteWeeklyNoteRecords(true);
    const held = read({ SELLER_WEEKLY_NOTE: undefined });
    L.noteWeeklyNoteRecords(false);
    ok(held.privacy.includes(L.WEEKLY_NOTE_PRIVACY) && !held.terms.includes(L.WEEKLY_NOTE_TERMS), "switched off with an address still held, /privacy keeps the text until the records are gone, and /terms does not");
    const dated = (vars, today) => withEnv(vars, () => /last updated (\d{4}-\d{2}-\d{2})\./.exec(L.withWeeklyNoteDate("x, last updated 2026-01-01.", { today }))[1]);
    ok(dated(ON, "2027-01-05") === L.WEEKLY_NOTE_TERMS_DATE && dated({ SELLER_WEEKLY_NOTE: undefined }, "2027-01-05") === "2026-01-01" && dated(ON, "2026-06-01") === "2026-01-01", "the page's date is at least the day the text was approved while it is served, never a date after today");
  }
  // ==== the first purchase email (src/seller-first-sale.js) ====
  const FIRST_ENV = { ...FULL, SELLER_FIRST_SALE_MAIL: "on" };
  ok(!firstSaleMailOn({}) && !firstSaleMailOn(FULL) && firstSaleMailOn(FIRST_ENV) && !firstSaleMailOn({ ...FIRST_ENV, SELLER_WEEKLY_NOTE: "" }) && !firstSaleMailOn({ ...FIRST_ENV, SELLER_FIRST_SALE_MAIL: "1" }) && !firstSaleMailOn({ ...FIRST_ENV, RESEND_API_KEY: "" }), "the first purchase email is off by default, and on only by its own word beside a weekly note that can send");
  const ME = "0xours", THEM = "0xbuyer";
  const saleRow = (at, o = {}) => ({ at, sellerKey: A, charged: true, delivered: true, sellerPaid: true, payer: THEM, ...o });
  /** A note whose purchases come from router rows through the real listing activity. */
  function makeFirst(o = {}) {
    const st = { first: true, rows: [], reads: 0, throwRows: false, isOurs: async (p) => p === ME };
    const la = createListingActivity({ env: {}, pg: false, file: join(ROOT, `fla${++dirs}.json`), now: () => clock, log: () => {}, routerRows: async () => { st.reads++; if (st.throwRows) throw new Error("no record"); return st.rows; }, isOurs: (p) => st.isOurs(p), aloneOnHost: () => true });
    const over = { firstSaleOn: () => st.first, firstBought: (s) => la.firstBought(s), ...(o.over || {}) };
    const x = make({ over });
    const firsts = () => x.mail.filter((m2) => /^Our router bought from your listing/.test(m2.subject));
    const fs = () => x.subs()[0]?.firstSale;
    return Object.assign(x, { st, la, firsts, fs, again2: () => make({ dir: x.dir, over }) });
  }
  async function joinFirst(x, seller = A, email = "owner@a.example", firstSale = true) {
    await x.note.signup({ ...x.note.formFields(seller, DIGEST), email, firstSale }); await x.note.idle();
    const l = linkIn(x.mail.at(-1), "confirm"); if (!(await x.note.confirm(...l)).ok) throw new Error("confirm failed");
    return l[0];
  }
  const bought = (x, o = {}) => { const at = clock; x.st.rows.push(saleRow(at, o)); clock += FIRST_SALE_MIN_AGE_MS + 60_000; return at; };
  {
    // exactly once: ticks, a restart, two servers on one store
    const x = makeFirst(); const id = await joinFirst(x);
    ok(x.fs().state === "watching" && x.fs().since === clock && x.fs().v === FIRST_SALE_CONSENT && x.subs()[0].consent !== FIRST_SALE_CONSENT, "a ticked box, once confirmed, is kept with its own consent version and the time it began");
    ok(x.mail[0].text.includes(FIRST_SALE_CONFIRM) && x.mail[0].html.includes(FIRST_SALE_CONFIRM), "the confirm email names it");
    await x.note.tick(); ok(x.firsts().length === 0 && x.st.reads > 0, "no purchase, no email");
    clock += HOUR; x.st.rows.push(saleRow(clock)); await x.note.tick();
    ok(x.firsts().length === 0 && x.fs().state === "watching", "a purchase younger than 10 minutes waits");
    clock += FIRST_SALE_MIN_AGE_MS + 1; const before = x.state.dailyLeft, other = x.again2();
    await Promise.all([x.note.tick(), other.note.tick()]); await x.note.tick(); await x.again2().note.tick();
    const all = [...x.firsts(), ...other.mail], m1 = all[0];
    ok(all.length >= 1 && all.every((m2) => m2.idempotencyKey === `snf-${id}`) && x.fs().state === "sent" && !x.fs().claim && Number.isFinite(x.fs().endedAt), `sent under one key for the signup, so ticks, a restart and two servers make one email (${all.length} send under ${m1.idempotencyKey})`);
    ok(x.state.dailyLeft + other.state.dailyLeft === before + 100 - all.length || x.state.dailyLeft === before - 1, "it takes a place of the newsletter's daily sends");
    const n = x.firsts().length; x.st.rows.push(saleRow(clock)); clock += DAY; await x.note.tick();
    ok(x.firsts().length === n && x.fs().state === "sent", "a second purchase sends nothing");
    const all1 = `${m1.subject}\n${m1.text}\n${m1.html.replace(/<[^>]+>/g, " ")}`;
    ok(m1.subject === "Our router bought from your listing: a.example" && /on January 6, 2027, UTC\. Your listing answered and you were paid\./.test(m1.text) && /This email is sent once\./.test(m1.text) && /first our record shows since you confirmed this address\./.test(m1.text) && /in the last 30 days, enter your secret on your status page:/.test(m1.text) && m1.text.includes("https://site.test/marketplace/seller/a.example") && m1.replyTo === WHO.contact, "it says the listing's host, the day, that it answered and was paid, and that it is sent once");
    ok(!/0x|\bwallet|\bUSDC?\b|[$€£]|\bprice|\bnetwork|\btool\b|\btask|\bkey\b|rank higher|more purchases|\d\d:\d\d|\u2014|\u2013/i.test(all1) && !all1.includes(THEM), "and no buyer, wallet, tool, task, amount, network, time of day or advice");
    ok(m1.headers["List-Unsubscribe"] === `<${x.note.link(id, "unsubscribe")}>` && m1.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click" && m1.text.includes(`Unsubscribe: ${x.note.link(id, "unsubscribe")}`) && /Unsubscribe also stops the weekly note/.test(m1.text), "with the one unsubscribe link, in the headers and the text, that says it stops both");
    ok(JSON.stringify((await x.note.stats()).firstSale) === JSON.stringify({ enabled: true, watching: 0, sent: 1, had: 0, late: 0, gaveUp: 0, unknown: 0 }), "the operator's view counts it, and holds no address or seller");
    ok(!/Pills/.test(JSON.stringify(buildFirstSaleEmail({ seller: "https://shared.example/Buy-Pills", boughtAt: clock, statusUrl: "https://site.test/s", unsubscribeUrl: "https://site.test/u", sender: WHO }))), "a path seller is named by its host alone");
    clock = START;
  }
  // one store, two servers, strictly in turn: the claim alone keeps it to one
  {
    const x = makeFirst(); await joinFirst(x); bought(x); await x.note.tick(); const y = x.again2(); await y.note.tick();
    ok(x.firsts().length === 1 && y.mail.length === 0, "a server that starts after the send sends nothing"); clock = START;
  }
  // what counts is the status page's own rule
  {
    const at = START + HOUR, cases = [["our own run", { internal: true }, 0], ["our credits key or wallet", { payer: ME }, 0], ["a buyer we could not check", { payer: "0xunread" }, 0], ["no buyer named", { payer: null }, 0], ["an uncharged call", { charged: false }, 0], ["an undelivered call", { delivered: false }, 0], ["an unpaid seller", { sellerPaid: false }, 0], ["another seller", { sellerKey: B }, 0], ["an outside buyer", {}, 1], ["a buyer recorded as outside", { payer: null, outsideBuyer: true }, 1], ["a row by host alone", { sellerKey: undefined, seller: "a.example" }, 1]];
    for (const [what, o, want] of cases) {
      const x = makeFirst(); x.st.isOurs = async (p) => (p === "0xunread" ? null : p === ME); await joinFirst(x);
      clock = at; x.st.rows.push(saleRow(at, o)); clock += HOUR; await x.note.tick();
      const count = await boughtFrom(x.st.rows, A, { from: 0, isOurs: x.st.isOurs, aloneOnHost: true }), first = await firstBoughtFrom(x.st.rows, [A], { isOurs: x.st.isOurs, aloneOnHost: () => true });
      ok(x.firsts().length === want && count === want && first.has(A) === Boolean(want), `${what}: ${want ? "one email" : "no email"}, as the status page counts it (${count})`);
      clock = START;
    }
    const rows = [saleRow(9), saleRow(5), saleRow(7), saleRow(3, { payer: ME }), saleRow(1, { sellerKey: B })], f = await firstBoughtFrom(rows, [A, B, "not a url"], { isOurs: async (p) => p === ME });
    ok(f.get(A) === 5 && f.get(B) === 1 && f.size === 2 && [...f.values()].every((v) => typeof v === "number"), "firstBought answers the earliest time per seller and nothing else");
    ok((await firstBoughtFrom([saleRow(5, { sellerKey: undefined, seller: "a.example" })], [A, `${A}/x`], { isOurs: async () => false, aloneOnHost: () => false })).size === 0, "a row by host alone counts for nobody on a shared host");
  }
  // not asked, not confirmed, or asked for with the switch off
  {
    const x = makeFirst(); await joinFirst(x, A, "owner@a.example", false); bought(x); await x.note.tick();
    ok(x.firsts().length === 0 && !x.fs() && !x.mail[0].text.includes(FIRST_SALE_CONFIRM) && x.st.reads === 0, "without the tick nothing is sent, the confirm email says nothing of it, and the record is not read"); clock = START;
    const y = makeFirst(); await y.note.signup({ ...y.note.formFields(A, DIGEST), email: "p@a.example", firstSale: true }); await y.note.idle(); bought(y); await y.note.tick();
    ok(y.firsts().length === 0 && y.subs()[0].status === "pending", "a ticked signup that was never confirmed gets nothing"); clock = START;
    const z = makeFirst(); z.st.first = false; await joinFirst(z); bought(z); z.st.first = true; await z.note.tick();
    ok(z.firsts().length === 0 && !z.fs() && !z.mail[0].text.includes(FIRST_SALE_CONFIRM), "a tick sent while the switch is off is not kept"); clock = START;
    // ticked, then the switch goes off before the button is pressed
    const w = makeFirst(); await w.note.signup({ ...w.note.formFields(A, DIGEST), email: "o@a.example", firstSale: true }); await w.note.idle(); w.st.first = false;
    ok((await w.note.confirm(...linkIn(w.mail[0], "confirm"))).ok && !w.fs(), "nor one confirmed while it is off");
  }
  // switch off after the confirm: nothing; and the weekly note's own mail is byte for byte what it was
  {
    const x = makeFirst(); await joinFirst(x); x.st.first = false; bought(x); await x.note.tick();
    ok(x.firsts().length === 0 && x.fs().state === "watching" && (await x.note.stats()).firstSale.enabled === false, "switched off, nothing is sent");
    clock = START;
    const p = make(), q = makeFirst(); await join_(p); await joinFirst(q, A, "owner@a.example", false); clock = monday(1); await p.note.tick(); await q.note.tick();
    const flat = (m2) => JSON.stringify(m2).replace(/sn_[A-Za-z0-9_-]{12}|k=[A-Za-z0-9_-]{32}|id=[A-Za-z0-9_-]+/g, "");
    ok(p.mail.length === 2 && q.mail.length === 2 && p.mail.every((m2, i) => flat(m2) === flat(q.mail[i])), "the weekly note's confirm email and note are the same bytes with the switch on or off");
    clock = START;
  }
  // bought from before: never; and an unticked weekly signup can add it later
  {
    const x = makeFirst(); x.st.rows.push(saleRow(clock - DAY)); 
    ok(await x.note.firstSaleOpen(A) === false && await x.note.firstSaleOpen(B) === true, "the box is not offered to a listing our record shows was bought from");
    x.st.throwRows = true; ok(await x.note.firstSaleOpen(B) === false, "nor while the record cannot be read"); x.st.throwRows = false;
    x.st.first = false; ok(await x.note.firstSaleOpen(B) === false, "nor while the switch is off"); x.st.first = true;
    await joinFirst(x); bought(x); await x.note.tick(); await x.note.tick();
    ok(x.firsts().length === 0 && x.fs().state === "had", "a listing bought from before it asked gets no email, then or later"); clock = START;
    const y = makeFirst(); await joinFirst(y, A, "owner@a.example", false); y.subs(); clock = monday(1); await y.note.tick(); const week = y.subs()[0].week, sent = y.mail.length;
    await y.note.signup({ ...y.note.formFields(A, DIGEST), email: "owner@a.example", firstSale: true }); await y.note.idle();
    ok(y.mail.length === sent + 1 && !y.subs().find((s) => s.status === "active").firstSale && y.mail.at(-1).text.includes(FIRST_SALE_CONFIRM), "a confirmed address that ticks the box later is asked to confirm it");
    await y.note.confirm(...linkIn(y.mail.at(-1), "confirm")); await y.note.tick();
    ok(y.subs().length === 1 && y.fs().state === "watching" && y.subs()[0].week === week && y.mail.filter((m2) => /last week/.test(m2.subject)).length === 1, "and keeps its place in the week: no second note"); clock = START;
  }
  // unsubscribe and "Don't email me again", landing between the first read and the claim
  for (const how of ["unsubscribe", "stopMail"]) {
    let x; const hook = { proofHeld: async () => { const s = x.subs()[0]; if (how === "unsubscribe") await x.note.unsubscribe(s.id, new URL(x.note.link(s.id, "unsubscribe")).searchParams.get("k")); else await x.note.stopMail(...linkIn(x.mail[0], "stop")); return true; } };
    x = makeFirst({ over: hook }); await joinFirst(x); bought(x); await x.note.tick();
    ok(x.firsts().length === 0 && x.subs().length === 0 && x.state.dailyLeft === 100, `${how} that lands before the claim wins: nothing goes out and the day's place goes back`); clock = START;
  }
  // failure bounds
  {
    const x = makeFirst(); const id = await joinFirst(x); bought(x); x.state.answer = () => ({ ok: false, status: 503, code: null });
    await x.note.tick(); clock += HOUR; await x.note.tick();
    ok(x.firsts().length === 2 && x.firsts().every((m2) => m2.idempotencyKey === `snf-${id}`) && x.firsts()[0].text === x.firsts()[1].text && x.state.dailyLeft === 99 && x.fs().claim.tried, "a 5xx is tried again under the same key with the same words, on one place of the day's cap");
    x.state.answer = () => ({ ok: false, status: 429, code: "rate_limit_exceeded" }); await x.note.tick();
    ok(x.fs().claim?.tried === true && x.state.dailyLeft === 99, "a limit answer after an unanswered try keeps the claim");
    clock += RESEND_CLAIM_MS; x.state.answer = () => ({ ok: true, status: 200, code: null }); const n = x.firsts().length; for (let i = 0; i < 5; i++) { await x.note.tick(); clock += HOUR; }
    ok(x.firsts().length === n && x.fs().state === "unknown" && !x.fs().claim, "past the provider's key window it ends as unknown and is never sent again"); clock = START;
    for (const [status, code, want] of [[429, "rate_limit_exceeded", "unknown"], [422, "validation_error", "unknown"]]) {
      const d = makeFirst(); await joinFirst(d); bought(d); d.state.answer = () => { throw new Error("killed after the provider took it"); }; await d.note.tick().catch(() => {});
      ok(d.firsts().length === 1 && d.fs().claim && !d.fs().claim.tried, "a server that dies with the email taken leaves a claim with no try written down");
      d.state.answer = () => ({ ok: false, status, code }); for (let i = 0; i < 25; i++) { clock += HOUR; await d.note.tick(); }
      const n2 = d.firsts().length; d.state.answer = () => ({ ok: true, status: 200, code: null }); for (let i = 0; i < 3; i++) { clock += HOUR; await d.note.tick(); }
      ok(d.firsts().length === n2 && d.fs().state === want, `refused with a ${status} until the provider forgot the key: never sent a second time (${d.firsts().length - n2} more, ${d.fs().state})`); clock = START;
    }
    const y = makeFirst(); await joinFirst(y); bought(y); y.state.answer = () => ({ ok: false, status: 429, code: "rate_limit_exceeded" }); await y.note.tick();
    ok(y.fs().state === "watching" && !y.fs().claim && y.state.dailyLeft === 100, "a 429 before any other try gives the claim and the day's place back");
    y.state.answer = () => ({ ok: true, status: 200, code: null }); await y.note.tick(); ok(y.firsts().length === 2 && y.fs().state === "sent", "and it goes out on a later run"); clock = START;
    const z = makeFirst(); await joinFirst(z); bought(z); z.state.answer = () => ({ ok: false, status: 422, code: "validation_error" }); for (let i = 0; i < 4; i++) { await z.note.tick(); clock += HOUR; }
    ok(z.firsts().length === 1 && z.fs().state === "gave-up" && z.state.dailyLeft === 100, "any other refusal is final after one try"); clock = START;
    const l = makeFirst(); await joinFirst(l); bought(l); clock += FIRST_SALE_MAX_AGE_MS + DAY; await l.note.tick(); l.st.rows.push(saleRow(clock)); clock += HOUR; await l.note.tick();
    ok(l.firsts().length === 0 && l.fs().state === "late", "a purchase more than 3 days old is never mailed about, nor is the one after it"); clock = START;
    const c = makeFirst(); await joinFirst(c); bought(c); c.state.dailyLeft = 0; await c.note.tick(); ok(c.firsts().length === 0 && c.fs().state === "watching" && !c.fs().claim, "with the day's cap used up it waits"); c.state.dailyLeft = 1; await c.note.tick(); ok(c.firsts().length === 1, "and goes out when there is room"); clock = START;
  }
  // the weekly note of the same run goes on whatever fails here
  for (const what of ["firstBought", "send"]) {
    const x = makeFirst(); await joinFirst(x); clock = monday(1) - HOUR; bought(x); clock = monday(1);
    if (what === "firstBought") x.st.throwRows = true; else x.state.answer = (m2) => { if (/^Our router bought from your listing/.test(m2.subject)) throw new Error("boom"); return { ok: true, status: 200, code: null }; };
    const r = await x.note.tick();
    ok(r.sent === 1 && x.fs().state === "watching", `a ${what} that throws leaves the weekly note of the same run sent`); clock = START;
  }
  // the listing or the proof is gone, or the index is not loaded
  {
    const x = makeFirst(); await joinFirst(x); bought(x); x.state.ready = false; await x.note.tick(); ok(x.firsts().length === 0 && !x.fs().hold, "nothing is judged while the index is loading"); x.state.ready = true;
    x.state.proof = false; await x.note.tick(); const checks = x.state.checks; await x.note.tick();
    ok(x.firsts().length === 0 && x.state.checks === checks && x.fs().state === "watching" && x.state.dailyLeft === 100, "a proof that changed sends nothing, and the origin is not read again for some hours");
    clock += FIRST_SALE_CHECK_GAP_MS + 1; x.state.proof = true; x.state.listed.delete(A); await x.note.tick(); ok(x.firsts().length === 0, "nor does a listing that is gone");
    clock += FIRST_SALE_CHECK_GAP_MS + 1; x.state.listed.add(A); await x.note.tick(); ok(x.firsts().length === 1, "and one that is back within the 3 days gets it"); clock = START;
  }
  // the box, the pages and the form field, on the real routes
  {
    const x = makeFirst(), record = { origin: A, routable: true, fetchedAt: clock, toolCount: 1, tools: [], networks: [], routerDispatchReason: "listed_only", legend: {} };
    const view = { days: 30, from: "2026-12-08", to: "2027-01-06", shown: { state: "off" }, opened: { state: "off" }, bought: { state: "counted", count: 0, since: "2026-12-01" }, wallets: { state: "left-out", reason: "not-read" } };
    const pageOf = async () => sellerStatusPage("https://site.test", record, { activity: { view, note: { ...x.note.formFields(A, DIGEST), from: WHO, firstSale: await x.note.firstSaleOpen(A) } } });
    const drawn = await pageOf(), box = new RegExp(`<input type="checkbox" name="${FIRST_SALE_FIELD}" value="1">`);
    ok(box.test(drawn) && !/checkbox"[^>]*checked/.test(drawn) && drawn.includes(FIRST_SALE_BOX) && drawn.includes(FIRST_SALE_FINE), "the form holds its own box, unticked, and says it is sent once and names no buyer");
    x.st.first = false; const off = await pageOf(); ok(!box.test(off) && !off.includes(FIRST_SALE_BOX) && !off.includes(FIRST_SALE_FINE), "and not while the switch is off"); x.st.first = true;
    const app = express(), free = { check: () => ({ limited: false }) };
    mountWeeklyNoteRoutes(app, { note: x.note, express, clientIp: (req) => req.ip, sameOrigin: () => true, limitedWithRetryAfter: () => false, signupLimiter: free, linkLimiter: free, page: (title, body) => `<h1>${title}</h1>${body}`, esc: (v) => String(v), operatorAuthed: () => false, operatorNotFound: (_q, res) => res.status(404).end() });
    const srv = app.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
    const at = (p, o) => fetch(`http://127.0.0.1:${srv.address().port}${p}`, o).then((r) => r.text()), linkPath = (id, action) => { const u = new URL(x.note.link(id, action)); return `${u.pathname}${u.search}`; };
    await at(WEEKLY_NOTE_PATH, { method: "POST", body: new URLSearchParams({ ...x.note.formFields(A, DIGEST), email: "o@a.example", [FIRST_SALE_FIELD]: "1" }) }); await x.note.idle();
    const id = x.subs()[0].id;
    ok(x.fs()?.state === "asked" && (await at(linkPath(id, "confirm"))).includes(FIRST_SALE_CONFIRM), "the posted box is kept, and the page behind the link says what it adds");
    await at(linkPath(id, "confirm"), { method: "POST" });
    ok(x.fs().state === "watching" && (await at(linkPath(id, "unsubscribe"))).includes(`<h1>${FIRST_SALE_UNSUBSCRIBE.heading}</h1><p>${FIRST_SALE_UNSUBSCRIBE.ask}`) && (await at(`${linkPath(id, "unsubscribe")}&page=1`, { method: "POST" })).includes(FIRST_SALE_UNSUBSCRIBE.done) && x.subs().length === 0, "the unsubscribe page says it stops both, and does");
    await at(WEEKLY_NOTE_PATH, { method: "POST", body: new URLSearchParams({ ...x.note.formFields(B, DIGEST), email: "o2@b.example" }) }); await x.note.idle();
    const id2 = x.subs()[0].id; ok(!x.fs() && !(await at(linkPath(id2, "confirm"))).includes(FIRST_SALE_CONFIRM), "without the box, the confirm page says nothing of it");
    x.st.first = false; ok((await at(linkPath(id2, "unsubscribe"))).includes("stop the weekly note about your listing."), "switched off, the unsubscribe page is as it was");
    await new Promise((r) => srv.close(r));
  }
  // the legal pages, the trust row and the date
  {
    const L = await import("../src/seller-weekly-note-legal.js"), T = "x, last updated 2026-01-01.", day = (env, o = {}) => /updated (\S+)\./.exec(L.withWeeklyNoteDate(T, { env, today: "2027-01-05", ...o }))[1];
    ok(L.weeklyNotePrivacyItem(FIRST_ENV).includes(L.FIRST_SALE_PRIVACY.split("\"")[0]) && !L.weeklyNotePrivacyItem(FULL).includes("first purchase") && L.firstSaleBuyersSentence(FIRST_ENV).includes(L.FIRST_SALE_BUYERS) && L.firstSaleBuyersSentence(FULL) === "" && L.weeklyNoteTermsParagraph(FIRST_ENV).includes(L.FIRST_SALE_TERMS) && !L.weeklyNoteTermsParagraph(FULL).includes("first purchase"), "/privacy and /terms gain its sentences only while it is on");
    const { newsletterConsentWords: consent } = await import("../src/newsletter-copy.js"), news = { ...FIRST_ENV, NEWSLETTER: "on" };
    ok(consent(FIRST_ENV).what === "for email alerts, the weekly seller note and the first purchase email" && consent(FIRST_ENV).where === "in every alert, every note and the first purchase email" && !/first purchase/.test(JSON.stringify(consent(FULL))), "the consent item names the first purchase email only while it is on");
    ok(consent(news).what === "for email alerts, the newsletter, the weekly seller note and the first purchase email" && consent(news).where === "in every alert, every issue, every note and the first purchase email", "and beside the newsletter when that is on too");
    ok(/and the first purchase email$/.test(L.weeklyNoteTrustRows(FIRST_ENV)[0].gets) && /and each note$/.test(L.weeklyNoteTrustRows(FULL)[0].gets), "and so does the /trust row");
    ok(day(FIRST_ENV) === L.FIRST_SALE_TERMS_DATE && day(FULL) === L.WEEKLY_NOTE_TERMS_DATE && day({}) === "2026-01-01" && day(FIRST_ENV, { today: "2026-12-30" }) === L.WEEKLY_NOTE_TERMS_DATE, "the date is at least the day each text was written while it is served, never after today");
    L.noteWeeklyNoteRecords(true, true); const kept = L.weeklyNotePrivacyItem({}); L.noteWeeklyNoteRecords(false, false);
    ok(kept.includes("first purchase") && L.weeklyNotePrivacyItem({}) === "", "switched off with a choice still held, /privacy keeps the sentence until the record is gone");
  }
  // booted: the real wiring, from the server's own call record to the box, and the pages a reader sees
  {
    const { bootServer } = await import("./lib/boot-server.js"), { createServer } = await import("node:http"), { writeFileSync } = await import("node:fs"), { legRowOf } = await import("../src/router-calls.js");
    const L = await import("../src/seller-weekly-note-legal.js"), HOST = "api.first-sale-test.dev", SELLER = `https://${HOST}`, calls = join(ROOT, "router-calls.ndjson");
    const origin = createServer((req, res) => (req.url === "/.well-known/agent402-owner" ? res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ reputationProof: DIGEST })) : res.writeHead(404).end()));
    await new Promise((r) => origin.listen(0, "127.0.0.1", r));
    writeFileSync(calls, "");
    const srv = await bootServer({ stores: "first-sale-live", timeoutMs: 120_000, args: ["--import", "./scripts/lib/free-preview-boot-preload.mjs"], env: { ...FIRST_ENV, BASE_URL: "https://agent402.tools", FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", ROUTER_CALLS_FILE: calls, FREE_PREVIEW_TEST_SELLER: SELLER, FREE_PREVIEW_TEST_PORT: String(origin.address().port) } });
    try {
      const text = async (p, o) => (await fetch(`${srv.url}${p}`, o)).text(), flat = (h) => h.replace(/\s+/g, " ");
      const until = Date.now() + 60_000; while ((await fetch(`${srv.url}/api/index?seller=${HOST}`)).status !== 200 && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
      const proven = () => text(`/marketplace/seller/${HOST}`, { method: "POST", body: new URLSearchParams({ secret: SECRET }) });
      const first = await proven();
      ok(first.includes(NOTE_FORM_TITLE) && first.includes(FIRST_SALE_BOX), "booted: a proven listing with no purchase on record is offered the box");
      ok(!(await text(`/marketplace/seller/${HOST}`)).includes(FIRST_SALE_BOX), "booted: the public page is not");
      writeFileSync(calls, `${JSON.stringify(legRowOf({ at: Date.now() - HOUR, seller: SELLER, chain: "eip155:8453" }))}\n`);
      const after = await proven();
      ok(after.includes(NOTE_FORM_TITLE) && !after.includes(FIRST_SALE_BOX), "booted: once the router's record holds a purchase from it, the box is gone and the weekly form stays");
      const [privacy, terms, trust, log] = (await Promise.all(["/privacy", "/terms", "/trust", "/changelog"].map((p) => text(p)))).map(flat);
      ok(privacy.includes(L.FIRST_SALE_PRIVACY) && privacy.includes(`Backups below). ${L.FIRST_SALE_BUYERS}</li>`) && terms.includes(L.FIRST_SALE_TERMS) && trust.includes("and the first purchase email") && log.includes("SELLER_FIRST_SALE_MAIL"), "booted: /privacy, /terms, /trust and the changelog name it while it is on");
      const sell = await text("/sell"), { SELL_NOTE } = await import("../src/seller-weekly-note-copy.js"), { SELL_FIRST_SALE } = await import("../src/seller-first-sale-copy.js");
      ok(sell.includes('<div id="weekly-note" class="sl-manage"') && sell.includes(SELL_NOTE) && sell.includes(SELL_FIRST_SALE), "booted: /sell names both emails while they are on");
      const { sellPage } = await import("../src/sell.js"), offSell = sellPage("https://agent402.tools");
      ok(!offSell.includes(SELL_NOTE) && !offSell.includes(SELL_FIRST_SALE), "and neither while they are off");
    } finally { await srv.stop(); await new Promise((r) => origin.close(r)); }
  }
  // ---- display only
  {
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    const users = readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".js") && /from "(?:\.\.?\/)+seller-weekly-note(?:-copy|-routes)?\.js"/.test(readFileSync(join(root, f), "utf8"))).sort();
    ok(users.join() === "changelog.js,newsletter-copy.js,sell.js,seller-first-sale-copy.js,seller-status-page.js,seller-weekly-note-legal.js,seller-weekly-note-routes.js,seller-weekly-note.js,server.js", `only the server, the status page, /sell, the changelog and the legal text (with the privacy line about forms, newsletter-copy.js) read it: no ranking, router, reputation or listing does (${users.join()})`);
    const core = readFileSync(join(root, "seller-weekly-note.js"), "utf8") + readFileSync(join(root, "seller-weekly-note-copy.js"), "utf8") + readFileSync(join(root, "seller-first-sale.js"), "utf8") + readFileSync(join(root, "seller-first-sale-copy.js"), "utf8");
    const firstUsers = readdirSync(root, { recursive: true }).filter((f) => f.endsWith(".js") && /from "(?:\.\.?\/)+seller-first-sale(?:-copy)?\.js"/.test(readFileSync(join(root, f), "utf8"))).sort();
    ok(firstUsers.join() === "changelog.js,newsletter-copy.js,sell.js,seller-first-sale.js,seller-status-page.js,seller-weekly-note-legal.js,seller-weekly-note-routes.js,seller-weekly-note.js,server.js", `nor does any of them read the first purchase email (${firstUsers.join()})`);
    ok(!/from "\.\/(wish|demand-radar|demand-text|find|router-calls|sales-ledger|payer|x402-index)\.js"/.test(core), "and it imports no module that holds a search's words, a buyer or a payment");
  }
} catch (e) { ok(false, `the suite threw: ${String(e?.stack || e).slice(0, 800)}`); } finally { rmSync(ROOT, { recursive: true, force: true }); }

console.log(`\ntest-seller-weekly-note: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
