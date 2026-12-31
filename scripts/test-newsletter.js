#!/usr/bin/env node
// The newsletter (src/newsletter.js, src/newsletter-routes.js): the switch,
// double opt-in, one answer for every address, unsubscribe and suppression,
// retention, and an issue sent once per reader through refusals, a daily cap,
// a pause and a restart. The routes run on a real Express app with a stub
// sender; nothing leaves this process.
import "./lib/offline-stores.js";
import { stripTags } from "./lib/html-text.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { waitUntil } from "./lib/wait-until.js";
import { createNewsletter, issueCode, buildIssueEmail, draftFromChangelog, PENDING_TTL_MS, CONFIRM_GAP_MS, CONFIRM_MAX_SENDS, RESEND_CLAIM_MS, SUBJECT_MAX, LIST_KEEP_MS, confirmBurst, queueMax, SIGNUP_KEEP_MS, WAIT_MAX_MS } from "../src/newsletter.js";
import { mountNewsletterRoutes, createNetworkDay } from "../src/newsletter-routes.js";
import { newsletterOn, newsletterNeeds, newsletterSecret, newsletterTextServed, newsletterFormHtml, NEWSLETTER_SENT_TEXT, NEWSLETTER_QUEUED_TEXT, NEWSLETTER_LATER_TEXT } from "../src/newsletter-form.js";
import { meantEmail } from "../src/email-typo.js";
import { sendListEmail } from "../src/email.js";
import { buildReceiptEmail } from "../src/credits-account.js";
import { __setLegalSwitchDaysForTest, __resetLegalSwitchDaysForTest } from "../src/legal-switch-days.js";
import { newsletterPrivacyItem, newsletterRetentionSentence, withNewsletterDate } from "../src/newsletter-copy.js";
import { repeatsRequest } from "../src/newsletter-requests.js";
import { BEARER_PAGE_PATH } from "../src/bearer-paths.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const throws = async (fn, status, m) => { try { await fn(); ok(false, `${m} (nothing thrown)`); } catch (e) { ok(e.statusCode === status, `${m} (${e.statusCode ?? e.message})`); } };
const ROOT = mkdtempSync(join(tmpdir(), "a402-newsletter-"));
const DAY = 86_400_000;
let clock = Date.parse("2027-01-04T12:00:00Z");
const logs = [];
let dirs = 0;
/** One newsletter over its own files; `again()` is a restarted process on the same files. */
const WHO = { name: "Example LLC (Site)", postal: "1 Road, Town", contact: "help@site.test" };
function make({ dir = join(ROOT, `d${++dirs}`), on = true, cap = 1000, confirmCap = 100_000, over = {} } = {}) {
  const mail = [], records = []; const state = { answer: () => ({ ok: true, status: 200, code: null }), cap, on, confirmCap, board: [] };
  const nl = createNewsletter({ dir, secret: "test-secret", baseUrl: "https://site.test", on: () => state.on, now: () => clock, log: (m) => logs.push(m), dailyMax: () => state.cap, confirmMax: () => state.confirmCap, asked: () => state.on, sender: () => WHO, board: async () => state.board, onRecords: (h) => records.push(h), gapMs: 0,
    send: async (m) => { mail.push(m); return state.answer(m, mail.length); }, ...over });
  const file = (n) => JSON.parse(readFileSync(join(dir, n), "utf8"));
  return { nl, mail, records, state, dir, file, subs: () => Object.values(file("newsletter.json").subs), again: (o = {}) => make({ dir, cap, ...o }) };
}
const linkOf = (m) => { const u = new URL(/https:\/\/site\.test\/newsletter\/confirm\?\S+/.exec(m.text)[0]); return [u.searchParams.get("id"), u.searchParams.get("k")]; };
/** [id, key] of the unsubscribe link an issue carries for this address. */
const unsubOf = (x, email) => { const u = new URL(x.nl.unsubscribeLink(email)); return [u.searchParams.get("id"), u.searchParams.get("k")]; };
async function join_(x, email) { await x.nl.signup({ email }); await x.nl.idle(); const l = linkOf(x.mail.at(-1)); const r = await x.nl.confirm(...l); if (!r.ok) throw new Error("confirm failed"); return l[0]; }

try {
  // ---- the switch
  const FULL = { NEWSLETTER: "on", EMAIL_FROM: "a@site.test", RESEND_API_KEY: "k", COMPANY_POSTAL_ADDRESS: "1 Road\nTown", NEWSLETTER_SECRET: "s".repeat(32), BASE_URL: "https://agent402.tools" };
  ok(newsletterOn(FULL) && !newsletterOn({}), "on with everything set, off by default");
  for (const k of Object.keys(FULL).filter((x) => x !== "BASE_URL")) ok(!newsletterOn({ ...FULL, [k]: "" }) && newsletterFormHtml({ env: { ...FULL, [k]: "" } }) === "", `off, and no form, without ${k}`);
  ok(newsletterSecret({ POW_SECRET: "x".repeat(40), FREE_ALERTS_SECRET: "x".repeat(40), MPP_SECRET_KEY: "x".repeat(40) }) === "" && newsletterSecret({ NEWSLETTER_SECRET: "short" }) === "" && newsletterNeeds({ ...FULL, NEWSLETTER_SECRET: "" }).join().includes("NEWSLETTER_SECRET"), "links are signed with the newsletter's own key only, and a missing one is named");
  const R = { kind: "purchase", amountUsd: 10, balanceUsd: 10, keyId: "k_1", at: "2027-01-01", paymentIntent: null, accountUrl: "https://site.test/a", termsUrl: "https://site.test/t", termsVersion: "1", newsUrl: "https://site.test/newsletter" };
  ok(!/news/i.test(buildReceiptEmail(R).text + buildReceiptEmail(R).html), "no receipt says a word about the newsletter");
  for (const source of ["footer", "changelog", "blog", "page", "thanks", "balance"]) {
    const f = stripTags(newsletterFormHtml({ source, box: ["thanks", "balance"].includes(source), env: FULL }), "");
    ok(/From Havok Holdings LLC \(Agent402\), 1 Road, Town, help@agent402\.tools\. We email you a link to confirm first\. You can unsubscribe at any time\./.test(f) && /offers from us/.test(f) && !/one.click/i.test(f), `the ${source} form names the sender, its postal address and contact, and the offers`);
  }
  ok(newsletterFormHtml({ env: { ...FULL, COMPANY_POSTAL_ADDRESS: "9 Other St" } }).includes("9 Other St"), "the postal address is the company setting's");
  const boxed = newsletterFormHtml({ source: "thanks", box: true, env: FULL });
  ok(/type="checkbox" name="agree" value="yes" required/.test(boxed) && !/checked/.test(boxed), "the buyer's box is drawn unticked");
  ok(/about once a week/i.test(boxed) && /method="post"/.test(boxed) && !/method="get"/i.test(boxed), "the form says about once a week and posts");
  ok(BEARER_PAGE_PATH.test("/newsletter/confirm") && !BEARER_PAGE_PATH.test("/newsletter"), "the link pages load no analytics; the signup page is an ordinary page");

  // ---- signup, confirm, one answer
  {
    const x = make();
    ok(JSON.stringify(await x.nl.signup({ email: " Ann@Example.com " })) === '{"ok":true,"queued":false,"waits":false}', "a signup is accepted");
    await x.nl.idle();
    ok(x.mail.length === 1 && x.mail[0].to === "ann@example.com" && x.subs()[0].status === "pending", "one confirm email, the address pending");
    ok(!/ann/i.test(x.mail[0].text.match(/https:\S+/)[0]), "no address in the link");
    ok(x.mail[0].text.includes("Example LLC (Site)") && /within 3 days/.test(x.mail[0].text) && !/what agents|offers|new tools/i.test(x.mail[0].text) && /Don't email me again: https/.test(x.mail[0].text) && />Don&#39;t email me again<\/a>/.test(x.mail[0].html), "the confirm email names the sender, promotes nothing and offers never to be mailed again");
    ok(JSON.stringify(await x.nl.signup({ email: "ann@example.com" })) === '{"ok":true,"queued":false,"waits":false}', "a repeat gets the same answer");
    await x.nl.signup({ email: "ann+tag@example.com" }); await x.nl.idle();
    ok(x.mail.length === 1, "...and no second email at once, whatever the spelling");
    for (let i = 0; i < 5; i++) { clock += CONFIRM_GAP_MS; await x.nl.signup({ email: "ann@example.com" }); await x.nl.idle(); }
    ok(/if this address can be added/i.test(NEWSLETTER_SENT_TEXT) && !/11 days|just sent/.test(NEWSLETTER_SENT_TEXT) && /up to 11 days/.test(NEWSLETTER_QUEUED_TEXT) && [NEWSLETTER_QUEUED_TEXT, NEWSLETTER_LATER_TEXT].every((t) => /if this address can be added/i.test(t)), "the answer claims no email that may not have gone");
    ok(/That usually takes minutes, but can take a while\./.test(NEWSLETTER_SENT_TEXT) && [NEWSLETTER_SENT_TEXT, NEWSLETTER_QUEUED_TEXT, NEWSLETTER_LATER_TEXT].every((t) => /We limit repeated requests, so signing up again does not make it faster\./.test(t)), "every answer says the mail can take a while and that repeated requests are limited");
    ok(x.mail.length === CONFIRM_MAX_SENDS, `at most ${CONFIRM_MAX_SENDS} confirm emails per signup (${x.mail.length})`);
    const [id, k] = linkOf(x.mail[0]);
    ok(!(await x.nl.confirm(id, "x".repeat(32))).ok && !(await x.nl.confirm("__proto__", k)).ok && !(await x.nl.unsubscribe(id, k)).ok, "a forged link, a strange id and a confirm key used to unsubscribe are refused");
    ok((await x.nl.confirm(id, k)).ok && (await x.nl.confirm(id, k)).ok && x.subs()[0].status === "active", "the link confirms, twice is fine");
    const n = x.mail.length; clock += DAY;
    ok(JSON.stringify(await x.nl.signup({ email: "ann@example.com" })) === '{"ok":true,"queued":false,"waits":false}', "an address already on the list gets the same answer"); await x.nl.idle();
    ok(x.mail.length === n, "...and no email");
    const u = unsubOf(x, "ann@example.com");
    ok((await x.nl.unsubscribe(...u)).ok && (await x.nl.unsubscribe(...u)).ok, "unsubscribe works, twice is fine");
    ok(x.subs().length === 0 && Object.keys(x.file("newsletter.json").off).length === 1 && !readFileSync(join(x.dir, "newsletter.json"), "utf8").includes("ann"), "the address is gone; a keyed hash stays");
    ok(!(await x.nl.confirm(id, k)).ok, "the old confirm link does not bring it back");
    await join_(x, "ann@example.com");
    ok(Object.keys(x.file("newsletter.json").off).length === 0 && x.subs().length === 1, "only a new confirmed signup lifts the stop");
    for (const e of ["", "nope", "a@b", "a@b..c", "two@x.com,three@x.com", "a b@x.com", "<a@x.com>", `${"a".repeat(250)}@x.com`]) await throws(() => x.nl.signup({ email: e }), 400, `refused as an address: ${JSON.stringify(e).slice(0, 30)}`);
    x.state.on = false;
    await throws(() => x.nl.signup({ email: "b@example.com" }), 503, "off: no signup");
    ok((await x.nl.unsubscribe(...unsubOf(x, "ann@example.com"))).ok, "off: the unsubscribe link still works");
  }
  // ---- retention, a refused confirm email
  {
    const x = make();
    x.state.answer = () => ({ ok: false, status: 500, code: null });
    await x.nl.signup({ email: "late@example.com" }); await x.nl.idle();
    x.state.answer = () => ({ ok: true, status: 200, code: null });
    await x.nl.tick(); ok(x.mail.length === 1 && (await x.nl.stats()).confirmLine.waiting === 1, "a confirm email the provider did not take stays in line");
    clock += CONFIRM_GAP_MS; await x.nl.tick();
    ok(x.mail.length === 2 && x.mail[1].idempotencyKey === x.mail[0].idempotencyKey && x.subs().length === 1, "...and goes out by itself, under the same key");
    const l = linkOf(x.mail[1]);
    clock += PENDING_TTL_MS + 1;
    ok(!(await x.nl.confirm(...l)).ok, "a link past its days does not confirm");
    x.state.on = false; await x.nl.tick();
    ok(x.subs().length === 0, "an unconfirmed address is deleted by the timer, also while off");
  }

  // ---- "Don't email me again"
  {
    const x = make();
    const stopOf = (m) => { const u = new URL(/<([^>]+)>/.exec(m.headers["List-Unsubscribe"])[1]); return [u.searchParams.get("id"), u.searchParams.get("k"), u.pathname]; };
    await x.nl.signup({ email: "never@example.com" }); await x.nl.idle();
    const [id, k, path] = stopOf(x.mail[0]), c = linkOf(x.mail[0]);
    ok(path === "/newsletter/stop" && !x.mail[0].text.split("again: ")[1].includes("never@") && x.mail[0].headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click", "the confirm email carries its own stop link, with no address in it");
    ok(!(await x.nl.stopMail(id, "x".repeat(32))).ok && x.subs().length === 1, "a forged stop link does nothing");
    clock += PENDING_TTL_MS + 1; await x.nl.tick();
    ok(x.subs().length === 0 && (await x.nl.stopMail(id, k)).ok && (await x.nl.stopMail(id, k)).ok, "it works after the signup was deleted, twice is fine");
    clock += DAY; ok(JSON.stringify(await x.nl.signup({ email: "Never+x@example.com" })) === '{"ok":true,"queued":false,"waits":false}', "a later signup gets the same answer"); await x.nl.idle();
    ok(x.mail.length === 1 && x.subs().length === 0 && !readFileSync(join(x.dir, "newsletter.json"), "utf8").includes("never@"), "...and mails and stores nothing");
    ok(!(await x.nl.confirm(...c)).ok, "...and the old confirm link adds nobody");
    const id2 = await join_(x, "two@example.com");
    const s2 = stopOf(x.mail.at(-1));
    ok((await x.nl.stopMail(s2[0], s2[1])).ok && !x.subs().some((s) => s.id === id2), "pressed by someone on the list, it takes them off");
    await throws(() => x.nl.liftStop("nope"), 400, "lifting a block needs one address");
    const lift = await x.nl.liftStop(" Never@Example.com "), n = x.mail.length;
    ok(lift.lifted === true && (await x.nl.liftStop("never@example.com")).lifted === false && x.subs().length === 0 && x.mail.length === n, "the operator lifts a block for someone who asked in writing; nobody is added or mailed by it");
    await join_(x, "never@example.com"); ok(x.subs().length === 1, "...and then they can sign up themselves");
  }
  // ---- the caps on confirm emails
  {
    const x = make({ confirmCap: 30 }), burst = confirmBurst(30);
    const flood = async (n, tag) => { for (let i = 0; i < n; i++) await x.nl.signup({ email: `${tag}${i}@example.com` }); await x.nl.idle(); };
    await flood(60, "a");
    ok(x.mail.length === burst && x.subs().length === 60 && (await x.nl.stats()).confirmLine.waiting === 60 - burst, `sixty at once: ${burst} get a link now and the rest wait in line (${x.mail.length})`);
    await x.nl.signup({ email: "real@example.com" }); await x.nl.idle();
    ok(!x.mail.some((m) => m.to === "real@example.com") && x.subs().some((q) => q.email === "real@example.com" && q.status === "pending"), "a real signup past the cap is kept, unconfirmed");
    const at = x.mail.map(() => clock), start = clock;
    while (!x.mail.some((m) => m.to === "real@example.com") && clock - start < 20 * DAY) { clock += 600_000; const was = x.mail.length; await x.nl.tick(); for (let i = was; i < x.mail.length; i++) at.push(clock); }
    const waited = clock - start, l = linkOf(x.mail.find((m) => m.to === "real@example.com"));
    ok(waited > PENDING_TTL_MS - DAY && waited < 3 * DAY, `its link goes out when its turn comes (${(waited / DAY).toFixed(1)} days)`);
    ok(new Set(x.mail.map((m) => m.to)).size === x.mail.length, "...and nobody in the line got two");
    clock += PENDING_TTL_MS - 60_000;
    ok((await x.nl.confirm(...l)).ok, "...and it works for its whole three days, counted from the link");
    let worst = 0; for (const t of at) worst = Math.max(worst, at.filter((u) => u >= t && u < t + DAY).length);
    ok(worst <= 30, `never more than 30 in 24 hours (${worst})`);
    // A restart between the claim and the send.
    const y = make({ confirmCap: 30 }); let hang; y.nl.stop();
    y.state.answer = () => new Promise((r) => { hang = r; });
    await y.nl.signup({ email: "cut@example.com" }); ok(await waitUntil(() => !!hang), "control: the confirm link's send has begun");
    const y2 = y.again({ confirmCap: 30 }); await y2.nl.tick(); ok(y.mail.length === 1 && y2.mail.length === 0, "a link being sent is not sent by another server");
    clock += CONFIRM_GAP_MS + 1; await y2.nl.tick();
    ok(y2.mail.length === 1 && y2.mail[0].idempotencyKey === y.mail[0].idempotencyKey, "one a restart cut off is sent again, under the same key"); hang({ ok: true, status: 200, code: null }); await y.nl.idle();
    // The provider's own limit: the line waits, the slot is not lost.
    const z = make({ confirmCap: 3 }); z.state.answer = () => ({ ok: false, status: 429, code: "daily_quota_exceeded" });
    for (let i = 0; i < 3; i++) { await z.nl.signup({ email: `z${i}@example.com` }); await z.nl.idle(); }
    clock += CONFIRM_GAP_MS; z.mail.length = 0; z.state.answer = () => ({ ok: true, status: 200, code: null }); await z.nl.tick();
    ok(z.mail.length === 1 && (await z.nl.stats()).confirmLine.waiting === 2, "a send the provider's limit refused gives its slot back and is sent later");
    // The firm limit, and the places.
    const w = make({ confirmCap: 1 }), places = queueMax(1); w.state.answer = () => ({ ok: false, status: 429, code: null });
    for (let i = 0; i < places + 3; i++) { await w.nl.signup({ email: `w${i}@example.com` }); await w.nl.idle(); }
    const st = await w.nl.stats();
    ok(st.confirmLine.waiting === places && st.confirmLine.places === places && st.warnings.some((q) => /NEWSLETTER_CONFIRM_DAILY_MAX/.test(q)), `the line has ${places} places at that cap, and the operator is warned before it is full`);
    ok(queueMax(30) === 200 && queueMax(300) === 2000 && queueMax(30) * (DAY / 20) < WAIT_MAX_MS, "the places grow with the cap, and the last one is mailed inside the limit");
    clock += WAIT_MAX_MS + 1; await w.nl.tick(); ok(w.subs().length === 0, "a signup whose link never went out is deleted");
    const v = make(); await v.nl.signup({ email: "v@example.com" }); await v.nl.idle(); const born = clock;
    for (let i = 0; i < 2; i++) { clock += PENDING_TTL_MS - 1000; await v.nl.signup({ email: "v@example.com" }); await v.nl.idle(); }
    ok(v.mail.length === 3 && v.subs().length === 1, "each new link starts its three days again");
    clock += PENDING_TTL_MS + 1; await v.nl.tick(); ok(v.subs().length === 0 && clock - born < SIGNUP_KEEP_MS && SIGNUP_KEEP_MS < 14 * DAY, "...and nothing unconfirmed is kept 14 days");
    ok(logs.filter((q) => /was not taken/.test(q)).length < 5, "a full line is logged once an hour, not once a signup");
  }
  // ---- how long an issue takes
  {
    const x = make({ cap: 2 }); for (let i = 0; i < 10; i++) await join_(x, `s${i}@example.com`);
    const d = await x.nl.saveDraft({ subject: "Slow", body: "Hi" });
    ok((await x.nl.stats()).issueDays === 5 && !(await x.nl.stats()).warnings.length, "ten readers at two a day: five days, no warning");
    await join_(x, "s10@example.com"); const p = await x.nl.preview(d.id), q = await x.nl.stats();
    ok(q.issueDays === 6 && /takes 6 days/.test(q.warnings[0]) && p.issueDays === 6 && p.warnings.length === 1, "past five days the operator is warned, on the counts and the preview");
    x.state.cap = 500; ok((await x.nl.stats()).issueDays === 1, "a higher cap shortens it");
  }
  // ---- signups from one network
  {
    let t = 0; const n = createNetworkDay({ now: () => t, maxNetworks: 3, perDay: 3, maxDay: 5 });
    for (const d of [1, 2, 3]) { const c = n.check("203.0.113.9"); ok(!c.limited && !c.late, `one network's signup ${d} is taken`); n.note("203.0.113.9"); }
    for (const d of [4, 5]) { const c = n.check("203.0.113.9"); ok(!c.limited && c.late, `an office's signup ${d} is taken too, behind the others`); n.note("203.0.113.9"); }
    ok(n.check("203.0.113.9").limited && n.check("203.0.113.9").retryAfterSeconds === 86400 && !n.check("203.0.113.10").limited, "past the day's ceiling the next signup that day is not, and another network's is");
    for (let i = 0; i < 3; i++) n.note(`2001:db8:1:${i}::1`);
    ok(n.check("2001:db8:1:ffff::9").late, "addresses rotated inside an IPv6 /48 are one network");
    t = DAY; ok(!n.check("203.0.113.9").limited, "a day later there is room again");
    for (let i = 0; i < 9; i++) n.note(`198.51.100.${i}`); ok(n.size() <= 3, "the counters have a ceiling");
  }
  // ---- a network's later signups wait behind everyone else's
  {
    const x = make({ confirmCap: 30 }), burst = confirmBurst(30), half = Math.floor(burst / 2);
    for (let i = 0; i < 30; i++) await x.nl.signup({ email: `late${i}@example.com`, late: true });
    await x.nl.idle();
    ok(x.mail.length === burst - half, `later signups use at most half the burst (${x.mail.length} of ${burst})`);
    await x.nl.signup({ email: "front@example.com" }); await x.nl.idle();
    ok(x.mail.at(-1).to === "front@example.com", "a signup from another network goes before those waiting");
  }
  // ---- a network's later signups hear of a wait only while there is one
  {
    const x = make({ confirmCap: 30 }), day = createNetworkDay(), app = express(), free = { check: () => ({ limited: false }) };
    mountNewsletterRoutes(app, { newsletter: x.nl, express, clientIp: (r) => r.headers["x-ip"] || "1", sameOrigin: () => true, limitedWithRetryAfter: (_r, l) => l.limited, ipLimiter: free, mailboxLimiter: free, linkLimiter: free, networkDay: day, mailboxDigest: (e) => e, page: (t, b) => `<h1>${t}</h1>${b}`, esc: (v) => String(v), changelogEntries: () => [], operatorAuthed: () => false, operatorNotFound: (_q, r) => r.sendStatus(404) });
    const srv = await new Promise((r) => { const l = app.listen(0, "127.0.0.1", () => r(l)); });
    const say = async (email, ip = "1") => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/newsletter`, { method: "POST", headers: { "content-type": "application/json", "x-ip": ip }, body: JSON.stringify({ email }) }); await x.nl.idle(); return { status: r.status, ...(await r.json()) }; };
    try {
      const office = []; for (let i = 0; i < 4; i++) office.push(await say(`desk${i}@example.com`));
      const same = await say("desk0@example.com");
      ok(office.every((r) => r.message === NEWSLETTER_SENT_TEXT) && same.message === NEWSLETTER_SENT_TEXT && x.mail.length === 4, `four people in an office, and one of them again: each link goes at once and nobody is told of a wait (${x.mail.length} links; ${same.message.slice(80, 160)})`);
      for (let i = 4; i < 7; i++) office.push(await say(`desk${i}@example.com`));
      const past = await say("desk0@example.com"), fresh = await say("desk9@example.com");
      ok(office.at(-1).message === NEWSLETTER_LATER_TEXT && past.message === fresh.message, "once its links do wait it is told so, a repeat and a new address alike");
      ok((await say("elsewhere@example.com", "2")).message !== NEWSLETTER_LATER_TEXT, "another network is not told about this one");
      for (let i = 10; i < 60; i++) await say(`bomb${i}@example.com`);
      ok((await say("one-more@example.com")).status === 429 && x.mail.filter((m) => m.to !== "elsewhere@example.com").length <= confirmBurst(30), `one network still cannot spend the day's links (${x.mail.length} sent)`);
      // Two networks send the same number of signups; one of them signed "known" up. Every answer after that is the same.
      const walk = async (ip, probe) => { const said = []; for (let i = 0; i < 23; i++) said.push(await say(`n${ip}-${i}@example.com`, ip)); for (const e of ["known@example.com", probe, `last-${ip}@example.com`, probe, `new-${ip}@example.com`]) said.push(await say(e, ip)); return said.map((r) => JSON.stringify(r)); };
      const knows = await walk("31", "known@example.com"), other = await walk("32", "stranger@example.com");
      ok(knows.join() === other.join() && /"status":429/.test(knows.at(-1)) && knows.at(-2) === knows.at(-1), `about 25 signups in, one network's answers do not tell whether an address signed up (${knows.slice(-5).map((r) => JSON.parse(r).status)} and ${other.slice(-5).map((r) => JSON.parse(r).status)})`);
    } finally { srv.close(); srv.closeAllConnections?.(); }
  }
  // ---- an address entered too often reads what any other does while links wait
  {
    const x = make({ confirmCap: 30 });
    for (let i = 0; i < 40; i++) await x.nl.signup({ email: `many${i}@example.com` });
    await x.nl.idle(); const n = x.subs().length;
    const held = await x.nl.signup({ email: "again@example.com", heldBack: true }); await x.nl.idle();
    const fresh = await x.nl.signup({ email: "again2@example.com" }); await x.nl.idle();
    ok(JSON.stringify(held) === JSON.stringify(fresh) && held.queued === true && x.subs().length === n + 1, "one held back for its mailbox gets the same answer, and only the other is stored");
  }
  // ---- the answer names a wait only while there is one, and never follows the address
  {
    const x = make({ confirmCap: 30 }), burst = confirmBurst(30); let first = null;
    await join_(x, "reader@example.com"); clock += DAY;
    for (let i = 0; i < burst + 3; i++) { const r = await x.nl.signup({ email: `q${i}@example.com` }); await x.nl.idle(); if (r.queued && first === null) first = i; }
    ok(first === burst, `no wait is named until the links run out (${first})`);
    const said = []; for (const email of ["reader@example.com", "q0@example.com", "brand-new@example.com"]) { said.push((await x.nl.signup({ email })).queued); await x.nl.idle(); }
    ok((await x.nl.stats()).confirmLine.waiting > 0 && said.every((q) => q === true), "while links wait, a reader, a repeat and a new address all get the answer that says so");
    clock += 12 * DAY; for (let i = 0; i < 40; i++) await x.nl.tick();
    ok((await x.nl.signup({ email: "calm@example.com" })).queued === false, "once the line is gone, so is the wait"); await x.nl.idle();
  }
  // ---- switched off: the list is kept a month, then deleted
  {
    const x = make(); await join_(x, "stay@example.com"); await join_(x, "left@example.com");
    await x.nl.unsubscribe(...unsubOf(x, "left@example.com"));
    ok(/We have stopped the newsletter/.test(newsletterPrivacyItem({})) && /within 30 days/.test(newsletterRetentionSentence({})) && newsletterTextServed({}) && x.records.join() === "true", "off or on, /privacy describes the newsletter while a record is held");
    x.state.on = false; await x.nl.tick(); clock += LIST_KEEP_MS - 60_000; await x.nl.tick();
    ok(x.subs().length === 1 && (await x.nl.stats()).deletesListAt, "switched off, the list stays for now and its day is shown");
    x.state.on = true; await x.nl.tick(); x.state.on = false; await x.nl.tick(); clock += 120_000; await x.nl.tick();
    ok(x.subs().length === 1, "switched on in between, the time starts again");
    clock += LIST_KEEP_MS; const again = x.again({ on: false }); await again.nl.tick();
    const f = x.file("newsletter.json");
    ok(!Object.keys(f.subs).length && !Object.keys(f.off).length && !Object.keys(f.never).length && LIST_KEEP_MS < 30 * DAY, "then every address and code is deleted, inside 30 days, also after a restart");
    ok(newsletterPrivacyItem({}) === "" && newsletterRetentionSentence({}) === "" && !newsletterTextServed({}) && again.records.at(-1) === false, "...and the text about it goes with them");
    __setLegalSwitchDaysForTest({ NEWSLETTER: { on: false, day: "2027-01-05" }, "newsletter-records": { on: false, day: "2027-02-03" } });
    ok(withNewsletterDate("last updated 2026-12-21.", { env: {}, today: "2027-03-01" }) === "last updated 2027-02-03.", "...and the page's date is the day it went");
    __resetLegalSwitchDaysForTest();
  }
  // ---- no issue repeats a demand board request
  {
    const REQ = "find cheap flights for bob@x.com please", LONG = "I need a tool that can translate handwritten church records from old German into plain English text";
    ok(repeatsRequest(`Asked: **Find cheap flights** for bob@x.com, please!`, [REQ]) && repeatsRequest("They want to Translate handwritten church records from old German into plain words.", [LONG]) && !repeatsRequest("Agents look for flight prices and for old records in English.", [REQ, LONG]) && !repeatsRequest("Our weather api is faster.", ["weather api"]), "a copy is found whatever its case and marks, and so is a long run of one; our own words are not");
    const x = make(); await join_(x, "q@example.com"); x.mail.length = 0; x.state.board = [REQ];
    const d = await x.nl.saveDraft({ subject: "Asked", body: "Agents asked: find cheap flights for bob@x.com please" }), p = await x.nl.preview(d.id);
    ok(p.problems.length === 1 && /our own words/.test(p.problems[0]), "the preview says so");
    await throws(() => x.nl.approve(d.id, d.code), 409, "a copied request is not sent");
    const o = await x.nl.saveDraft({ id: d.id, subject: "Asked", body: "Agents are looking for flight prices." });
    x.state.board = null; await throws(() => x.nl.approve(o.id, o.code), 409, "a board that cannot be read stops it");
    ok(x.mail.length === 0, "nothing went out"); x.state.board = [REQ];
    await x.nl.approve(o.id, o.code); await x.nl.idle(); ok(x.mail.length === 1, "our own words go out");
  }

  // ---- issues
  {
    const x = make();
    const ids = []; for (let i = 0; i < 25; i++) ids.push(await join_(x, `r${i}@example.com`));
    await x.nl.signup({ email: "pending@example.com" }); await x.nl.idle();
    x.mail.length = 0;
    const d = await x.nl.saveDraft({ subject: "New tools", body: "Hello **there**.\n\n## Two\n\n- one [page](https://site.test/x)\n- <b>two</b>" });
    const p = await x.nl.preview(d.id);
    ok(p.readers === 25 && p.status === "draft" && p.code === issueCode(p) && !JSON.stringify(p).includes("@example.com"), "the preview counts confirmed readers and names none");
    ok(p.html.includes("<strong>there</strong>") && p.html.includes('href="https://site.test/x"') && p.html.includes("&lt;b&gt;two") && !p.html.includes("<b>two"), "the text is rendered and escaped");
    await throws(() => x.nl.approve(d.id, undefined), 409, "no code: refused");
    const edited = await x.nl.saveDraft({ id: d.id, subject: "New tools", body: "Hello **there**!" });
    ok(edited.code !== p.code, "one changed character changes the code");
    await throws(() => x.nl.approve(d.id, p.code), 409, "the old code no longer sends");
    ok(x.mail.length === 0, "nothing was sent by a refused approval");
    const t = await x.nl.sendTest(d.id, "me@example.com");
    ok(t.ok && x.mail.length === 1 && x.mail[0].subject.startsWith("[Test] ") && !/unsubscribe\?id=/.test(x.mail[0].text), "a test goes to the one address named and carries no reader's link");
    x.mail.length = 0;
    // The provider's limit, after 7; the server restarts; then a send nobody answered.
    x.state.answer = (_m, n) => (n > 7 ? { ok: false, status: 429, code: "daily_quota_exceeded" } : { ok: true, status: 200, code: null });
    await x.nl.approve(d.id, edited.code); await x.nl.idle();
    let v = (await x.nl.stats()).issues[0];
    ok(v.sent === 7 && v.status === "sending" && v.waiting === 0, `the provider's limit stops the run at 7 and releases the rest (${JSON.stringify([v.sent, v.waiting])})`);
    await throws(() => x.nl.saveDraft({ id: d.id, subject: "x", body: "y" }), 409, "the text is frozen once sending starts");
    await throws(() => x.nl.deleteDraft(d.id), 409, "...and it cannot be deleted");
    const y = x.again();
    y.state.answer = (m) => (m.to === "r12@example.com" ? { ok: false, status: null, code: "timeout" } : m.to === "r13@example.com" ? { ok: false, status: 422, code: "validation_error" } : { ok: true, status: 200, code: null });
    // One reader leaves before the restart picks the issue up again.
    await y.nl.unsubscribe(...unsubOf(y, "r20@example.com"));
    await y.nl.tick();
    v = (await y.nl.stats()).issues[0];
    ok(v.sent === 22 && v.refused === 1 && v.waiting === 1 && v.status === "sending", `after the restart the rest go out; one unanswered send waits (${JSON.stringify([v.sent, v.refused, v.waiting])})`);
    const z = y.again();
    clock += 60_000; await z.nl.tick();
    ok(z.mail.length === 1 && z.mail[0].to === "r12@example.com" && z.mail[0].idempotencyKey === y.mail.find((m) => m.to === "r12@example.com").idempotencyKey, "a second restart repeats only that one, under the same key");
    v = (await z.nl.stats()).issues[0];
    ok(v.status === "sent" && v.sent === 23 && v.refused === 1, "the issue is finished");
    const got = {}; for (const m of [...x.mail.slice(0, 7), ...y.mail.filter((m) => !["r12@example.com", "r13@example.com"].includes(m.to)), ...z.mail]) got[m.to] = (got[m.to] || 0) + 1;
    ok(Object.keys(got).length === 23 && Object.values(got).every((n) => n === 1) && !got["r20@example.com"] && !got["pending@example.com"], "every reader got it once; the one who left and the unconfirmed one got nothing");
    ok(z.mail[0].headers["List-Unsubscribe"].includes("/newsletter/unsubscribe?id=") && z.mail[0].headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click", "each email carries the one-click unsubscribe headers");
    ok(!readFileSync(join(x.dir, "newsletter-issues.json"), "utf8").includes("@example.com"), "the issue record holds no address");
    await throws(() => z.nl.approve(d.id, edited.code), 409, "a sent issue cannot be sent again");
    // The daily cap and a pause.
    const c = z.again({ cap: 10 }); c.state.cap = 10; clock += DAY;
    const e = await c.nl.saveDraft({ subject: "Second", body: "Hi" });
    await c.nl.approve(e.id, e.code); await c.nl.idle(); await c.nl.tick();
    ok(c.mail.length === 10, `the daily cap holds (${c.mail.length})`);
    await c.nl.pause(e.id); clock += DAY; await c.nl.tick();
    ok(c.mail.length === 10, "a paused issue sends nothing the next day");
    await c.nl.approve(e.id, e.code); await c.nl.idle();
    ok(c.mail.length === 20 && new Set(c.mail.map((m) => m.to)).size === 20, "approved again, it goes on where it stopped");
    // A claim too old to repeat safely.
    c.state.cap = 1000; c.state.answer = () => ({ ok: false, status: null, code: "timeout" });
    await c.nl.tick(); const before = c.mail.length; clock += RESEND_CLAIM_MS + 1; await c.nl.tick();
    v = (await c.nl.stats()).issues.find((i) => i.id === e.id);
    ok(c.mail.length === before && v.status === "sent" && v.unknown === 4, `past the provider's day an unanswered send is left alone and counted (${v.unknown})`);
    const both = await c.nl.saveDraft({ subject: "Third", body: "Hi" });
    c.state.on = false;
    await throws(() => c.nl.approve(both.id, both.code), 409, "off: no issue can be sent");
  }
  // ---- the draft from the changelog
  {
    const E = [{ date: "2027-01-09", title: "Nine", items: ["a  b", "c"] }, { date: "2027-01-05", title: "Five", items: ["d"] }, { date: "2027-01-01", title: "One", items: ["e"] }];
    const x = make(); clock = Date.parse("2027-01-10T12:00:00Z");
    const a = await x.nl.draftFrom(E);
    ok(a.ok && a.entries === 2 && a.issue.changelogThrough === "2027-01-09" && a.issue.status === "draft", "the first draft reads the last seven days");
    await join_(x, "one@example.com"); await x.nl.approve(a.issue.id, a.issue.code); await x.nl.idle();
    ok((await x.nl.draftFrom(E)).ok === false, "nothing new since the last issue: no draft");
    ok((await x.nl.draftFrom([{ date: "2027-01-10", title: "Ten", items: ["f"] }, ...E])).entries === 1, "the next draft starts after the last issue sent");
    const long = draftFromChangelog(Array.from({ length: 60 }, (_, i) => ({ date: "2027-01-09", title: `T${i}`, items: ["x".repeat(900)] })), { baseUrl: "https://site.test" });
    ok(long.leftOut > 0 && long.body.length < 20_000 && long.subject.length <= SUBJECT_MAX, "a long stretch is cut to fit and says how many are left out");
    ok(!/<a [^>]*javascript/i.test(buildIssueEmail({ subject: "s", body: '[x](javascript:alert(1)) [y](https://a.b/"onx)', unsubscribeUrl: "https://site.test/u" }).html), "only an https link becomes a link");
  }
  ok(!/\bexample\b/i.test(logs.join("\n")), "no address in any log line");

  // ---- an unsubscribe link of any age ends the signup its address has now
  {
    const x = make(); let n = 0;
    const issue = async () => { clock += DAY; const from = x.mail.length, d = await x.nl.saveDraft({ subject: `Issue ${++n}`, body: "Hi" }); await x.nl.approve(d.id, d.code); await x.nl.idle(); return x.mail.slice(from).filter((m) => m.subject === `Issue ${n}`); };
    const app = express(), free = { check: () => ({ limited: false }) };
    mountNewsletterRoutes(app, { newsletter: x.nl, express, clientIp: () => "1", sameOrigin: () => true, limitedWithRetryAfter: (_r, l) => l.limited, ipLimiter: free, mailboxLimiter: free, linkLimiter: free, mailboxDigest: (e) => e, page: (t, b) => `<h1>${t}</h1>${b}`, esc: (v) => String(v).replace(/&/g, "&amp;"), changelogEntries: () => [], operatorAuthed: () => false, operatorNotFound: (_q, r) => r.sendStatus(404) });
    const srv = await new Promise((r) => { const l = app.listen(0, "127.0.0.1", () => r(l)); });
    const linkIn = (m) => { const u = new URL(/Unsubscribe: (\S+)/.exec(m.text)[1]); return `http://127.0.0.1:${srv.address().port}${u.pathname}${u.search}`; };
    const press = async (url) => { const r = await fetch(`${url}&page=1`, { method: "POST" }); return { status: r.status, text: await r.text() }; };
    try {
      await join_(x, "back@example.com"); await join_(x, "other@example.com");
      const old = linkIn((await issue()).find((m) => m.to === "back@example.com"));
      const first = await press(old);
      ok(first.status === 200 && !x.subs().some((s) => s.email === "back@example.com"), "the link in an issue unsubscribes");
      ok((await issue()).every((m) => m.to !== "back@example.com"), "...and the next issue does not come");
      clock += 400 * DAY; await join_(x, "back@example.com");
      const got = await issue();
      ok(got.some((m) => m.to === "back@example.com"), "control: signed up again, the next issue comes");
      const again = await press(old);
      ok(again.status === 200 && !x.subs().some((s) => s.email === "back@example.com") && Object.keys(x.file("newsletter.json").off).length === 1, "the unsubscribe link of the FIRST issue, 400 days old, ends the new signup");
      ok(!(await issue()).some((m) => m.to === "back@example.com") && x.subs().some((s) => s.email === "other@example.com"), "...so the next issue does not come, and another reader keeps theirs");
      await join_(x, "Back+tag@example.com");
      const click = await fetch(old, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
      ok(click.status === 200 && !x.subs().some((s) => /back/.test(s.email)), "a mail app's one click on the old link ends a newer signup too, however the address was typed");
      await x.nl.signup({ email: "back@example.com" }); await x.nl.idle();
      const pend = linkOf(x.mail.at(-1)); await press(old);
      ok(!x.subs().some((s) => s.email === "back@example.com") && !(await x.nl.confirm(...pend)).ok, "a signup still waiting for its confirm goes with it");
      const nothing = await press(old);
      ok(nothing.text === first.text && nothing.text === again.text && !/delet/i.test(first.text) && /not on the list/.test(first.text), "the page says the same whether or not the address was on the list, and claims no deletion it did not make");
      ok(!/back|example/i.test(old) && !x.subs().some((s) => old.includes(s.id)), "the link holds no address");
      const [oid, ok_] = unsubOf(x, "other@example.com"), before = x.subs().length;
      ok(!(await x.nl.unsubscribe(oid, unsubOf(x, "back@example.com")[1])).ok && !(await x.nl.stopMail(oid, ok_)).ok && x.subs().length === before, "another address's key, and an unsubscribe key used to block mail, are refused");
      const e = make(); ok((await e.nl.unsubscribe(...unsubOf(e, "ghost@example.com"))).ok && e.records.length === 0, "a link pressed after the list was deleted starts no new record");
    } finally { srv.close(); srv.closeAllConnections?.(); }
  }
  // ---- the sender: the one provider that carries newsletters, the key, the address
  {
    const real = globalThis.fetch, calls = [];
    globalThis.fetch = async (url, o) => { calls.push({ url: String(url), o }); return new Response(JSON.stringify({ name: "daily_quota_exceeded" }), { status: 429 }); };
    Object.assign(process.env, { EMAIL_FROM: "news@site.test", RESEND_API_KEY: "rk", ZEPTOMAIL_TOKEN: "zt", COMPANY_POSTAL_ADDRESS: "1 Road, Town" });
    const r = await sendListEmail({ to: "a@example.com", subject: "s", html: "<p>h</p>", text: "t", headers: { "List-Unsubscribe": "<https://x.test>" }, idempotencyKey: "k1" });
    const b = JSON.parse(calls[0].o.body);
    ok(calls.length === 1 && new URL(calls[0].url).host === "api.resend.com" && r.status === 429 && r.code === "daily_quota_exceeded", "a refused newsletter email never falls to the transactional provider");
    ok(calls[0].o.headers["Idempotency-Key"] === "k1" && b.headers["List-Unsubscribe"] && b.html.includes("1 Road, Town") && b.text.includes("1 Road, Town"), "the key, the headers and the postal address are on it");
    process.env.NEWSLETTER_FROM = "Site News <hello@site.test>";
    await sendListEmail({ to: "a@example.com", subject: "s", html: "<p>h</p>", text: "t", replyTo: "help@site.test" }); const b2 = JSON.parse(calls[1].o.body);
    ok(b.from === "news@site.test" && !("reply_to" in b) && b2.from === "Site News <hello@site.test>" && b2.reply_to === "help@site.test", "the newsletter has a sender address of its own when one is set, and answers go to the contact address");
    calls.pop(); delete process.env.NEWSLETTER_FROM;
    delete process.env.COMPANY_POSTAL_ADDRESS;
    ok((await sendListEmail({ to: "a@example.com", subject: "s", html: "h", text: "t" })).code === "unconfigured" && calls.length === 1, "without a postal address nothing is sent");
    globalThis.fetch = real;
    for (const k of ["EMAIL_FROM", "RESEND_API_KEY", "ZEPTOMAIL_TOKEN"]) delete process.env[k];
  }

  // ---- the routes
  {
    const x = make(); const app = express();
    const lim = (n) => { const m = new Map(); return { check: (k) => { const c = (m.get(k) || 0) + 1; m.set(k, c); return { limited: c > n, retryAfterSeconds: 60 }; } }; };
    mountNewsletterRoutes(app, { newsletter: x.nl, express, clientIp: (r) => r.headers["x-ip"] || "1", sameOrigin: (r) => r.headers["sec-fetch-site"] === "same-origin", limitedWithRetryAfter: (res, r) => { if (r.limited) res.set("Retry-After", "60"); return r.limited; },
      ipLimiter: lim(6), networkDay: createNetworkDay({ perDay: 5, maxDay: 5 }), mailboxLimiter: lim(2), linkLimiter: lim(50), mailboxDigest: (e) => e, page: (t, b) => `<h1>${t}</h1>${b}`, esc: (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;"), changelogEntries: () => [], operatorAuthed: (r) => r.headers["x-op"] === "1", operatorNotFound: (_q, res) => res.status(404).json({ error: "not_found" }), log: () => {} });
    const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const B = `http://127.0.0.1:${srv.address().port}`;
    const post = (p, body, h = {}) => fetch(B + p, { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", ...h }, body: typeof body === "string" ? body : JSON.stringify(body) });
    try {
      const a = await post("/api/newsletter", { email: "web@example.com", source: "footer" }), aj = await a.json(); await x.nl.idle();
      const b = await post("/api/newsletter", { email: "web@example.com", source: "footer" }, { "x-ip": "2" }), bj = await b.json();
      const c = await post("/api/newsletter", { email: "web@example.com", source: "footer" }, { "x-ip": "3" }), cj = await c.json(); await x.nl.idle();
      ok(a.status === 200 && b.status === 200 && c.status === 200 && JSON.stringify(aj) === JSON.stringify(bj) && JSON.stringify(aj) === JSON.stringify(cj) && aj.message === NEWSLETTER_SENT_TEXT && x.mail.length === 1, "new, repeated and mailbox-limited signups answer the same");
      ok((await post("/api/newsletter", { email: "bot@example.com", website: "x" })).status === 200 && x.mail.length === 1, "the hidden field: success shown, nothing stored");
      ok((await post("/api/newsletter", { email: "o@example.com" }, { "sec-fetch-site": "cross-site" })).status === 403, "another site cannot post signups");
      ok((await post("/api/newsletter", { email: "buyer@example.com", source: "thanks" })).status === 400 && (await post("/api/newsletter", { email: "buyer@example.com", source: "thanks", agree: "yes" })).status === 200, "a buyer who did not tick the box is not signed up; one who did is");
      ok((await post("/api/newsletter", { email: { a: 1 } }, { "x-ip": "4" })).status === 400, "an address that is not text is refused");
      let last; for (let i = 0; i < 8; i++) last = await post("/api/newsletter", { email: `m${i}@example.com` }, { "x-ip": "9" });
      const slip = await post("/api/newsletter", { email: "Ann@gmial.com" }, { "x-ip": "41" }), sj = await slip.json(), sent0 = x.mail.length;
      ok(slip.status === 400 && /^Did you mean Ann@gmail\.com\?/.test(sj.error) && sj.typed === "Ann@gmial.com" && !x.subs().some((s) => /gmial/.test(s.email)), "a slip in a large provider's name is asked about, and nothing is stored");
      ok((await post("/api/newsletter", { email: "Ann@gmial.com", typed: "Ann@gmial.com" }, { "x-ip": "41" })).status === 200, "...and taken as typed when it is sent again"); await x.nl.idle();
      ok(x.mail.length === sent0 + 1 && ["ann@gmail.com", "ann@mail.com", "ann@gmx.com", "ann@ymail.com", "ann@example.co"].every((e) => meantEmail(e) === ""), "a real address is not questioned");
      const slipPage = await (await post("/newsletter", "email=bo%40gmial.com&source=page", { "content-type": "application/x-www-form-urlencoded", "x-ip": "42" })).text();
      ok(/Did you mean bo@gmail\.com\?/.test(slipPage), "the form without its script asks too");
      ok(last.status === 429 && last.headers.get("retry-after"), "one network is limited, with the wait"); await x.nl.idle();
      ok(x.subs().filter((s) => /^m\d@/.test(s.email)).length === 5, "...and by the day: five mailboxes here, whatever it posts");
      const plain = await post("/newsletter", "email=plain%40example.com&source=page", { "content-type": "application/x-www-form-urlencoded", "x-ip": "5" }); await x.nl.idle();
      ok(plain.status === 200 && /Check your inbox/.test(await plain.text()) && x.mail.at(-1).to === "plain@example.com", "the form works without its script");
      const [id, k] = linkOf(x.mail[0]), q = `id=${id}&k=${k}`;
      const get = await fetch(`${B}/newsletter/confirm?${q}`), gh = await get.text();
      ok(get.status === 200 && /<form method="post" action="\/newsletter\/confirm\?id=/.test(gh) && get.headers.get("cache-control") === "no-store" && /noindex/.test(get.headers.get("x-robots-tag")) && x.subs().find((s) => s.id === id).status === "pending", "opening the link confirms nothing: it shows a button");
      ok((await fetch(`${B}/newsletter/confirm?${q}&page=1`, { method: "POST" })).status === 200 && x.subs().find((s) => s.id === id).status === "active", "the button confirms");
      ok((await fetch(`${B}/newsletter/confirm?id=${id}&k=no`)).status === 400, "a broken link is a 400 page");
      const used = await (await fetch(`${B}/newsletter/confirm?${q}`)).text();
      ok(/already signed up/.test(used) && !/<form/.test(used), "a used confirm link says so before any button");
      { // a link whose signup was stopped, and one that never was: the same page, true for both
        const y = await post("/api/newsletter", { email: "stopyou@example.com" }, { "x-ip": "31" }); await x.nl.idle();
        const m = x.mail.at(-1), [i2, k2] = linkOf(m), su = new URL(/<([^>]+)>/.exec(m.headers["List-Unsubscribe"])[1]);
        const stopped = await (await fetch(`${B}${su.pathname}${su.search}&page=1`, { method: "POST" })).text();
        ok(y.status === 200 && /Changed your mind\? Write to <a href="mailto:[^"]+@[^"]+">/.test(stopped), "after \"Don't email me again\" the page says who to write to");
        const gone = await fetch(`${B}/newsletter/confirm?id=${i2}&k=${k2}`), g1 = await gone.text(), g2 = await (await fetch(`${B}/newsletter/confirm?id=nl_nobody&k=no`)).text();
        ok(gone.status === 400 && !/<form/.test(g1) && g1 === g2 && /a new signup sends nothing: write to/.test(g1), "a cancelled link says so before the press, in the words any broken link gets");
        const again = await (await post("/api/newsletter", { email: "stopyou@example.com" }, { "x-ip": "32" })).json(), other = await (await post("/api/newsletter", { email: "fresh1@example.com" }, { "x-ip": "33" })).json(); await x.nl.idle();
        ok(JSON.stringify(again) === JSON.stringify(other), "a blocked address gets the answer a new one gets");
      }
      const [uid, uk] = unsubOf(x, "web@example.com");
      ok((await fetch(`${B}/newsletter/unsubscribe?id=${uid}&k=${uk}`)).status === 200 && x.subs().some((s) => s.id === id), "opening the unsubscribe link changes nothing");
      for (const p of ["/__operator/newsletter.json", "/__operator/newsletter/issue?id=x"]) ok((await fetch(B + p)).status === 404, `${p.split("?")[0]} is the operator's`);
      for (const p of ["draft", "draft-from-changelog", "delete", "test", "send", "pause", "lift-stop"]) ok((await post(`/__operator/newsletter/${p}`, {})).status === 404, `${p} is the operator's`);
      const op = { "x-op": "1" };
      const d = await (await post("/__operator/newsletter/draft", { subject: "S", body: "B" }, op)).json();
      ok((await post("/__operator/newsletter/send", { id: d.id }, op)).status === 409 && (await post("/__operator/newsletter/send", { id: d.id, confirm: d.code }, op)).status === 200, "send needs the code for the exact text"); await x.nl.idle();
      ok(!(await (await fetch(`${B}/__operator/newsletter.json`, { headers: op })).text()).includes("@"), "the operator's counts hold no address");
      const one = await fetch(`${B}/newsletter/unsubscribe?id=${uid}&k=${uk}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
      ok(one.status === 200 && (await one.json()).ok && !x.subs().some((s) => s.id === id), "a mail app's one click unsubscribes");
      await x.nl.signup({ email: "stopme@example.com" }); await x.nl.idle();
      const s3 = new URL(/<([^>]+)>/.exec(x.mail.at(-1).headers["List-Unsubscribe"])[1]), s3u = `${B}${s3.pathname}${s3.search}`;
      const look = await (await fetch(s3u)).text();
      ok(/Don't email me again<\/button>/.test(look) && x.subs().some((s) => s.email === "stopme@example.com"), "the stop link opens a page with a button and changes nothing");
      ok(/This address is not on the newsletter's list, and we will not email it Agent402 news again\./.test(await (await fetch(`${s3u}&page=1`, { method: "POST" })).text()) && !x.subs().some((s) => s.email === "stopme@example.com"), "its button stops the emails");
      x.state.on = false;
      ok((await fetch(`${B}/newsletter`)).status === 404 && (await post("/api/newsletter", { email: "z@example.com" }, { "x-ip": "8" })).status === 404 && (await fetch(`${B}/newsletter/unsubscribe?id=${uid}&k=${uk}&page=1`, { method: "POST" })).status === 200, "off: no page and no signup, and the unsubscribe link still answers");
      ok(/unless you sign up again/.test(await (await fetch(`${B}/newsletter/unsubscribe?id=${uid}&k=${uk}&page=1`, { method: "POST" })).text()), "the unsubscribed page says a new signup is the way back");
    } finally { srv.close(); srv.closeAllConnections?.(); }
  }
  // ---- a changed secret never mails an address that opted out
  {
    const stopOf = (m) => { const u = new URL(/<([^>]+)>/.exec(m.headers["List-Unsubscribe"])[1]); return [u.searchParams.get("id"), u.searchParams.get("k")]; };
    const OLD = "test-secret", NEW = "a-new-secret";
    const x = make();
    await x.nl.signup({ email: "out@example.com" }); await x.nl.idle();
    const stop = stopOf(x.mail[0]); await x.nl.stopMail(...stop);
    await x.nl.signup({ email: "reader@example.com" }); await x.nl.idle(); await x.nl.confirm(...linkOf(x.mail.at(-1)));
    const unsub = unsubOf(x, "reader@example.com");
    await x.nl.signup({ email: "wait@example.com" }); await x.nl.idle();
    const waiting = linkOf(x.mail.at(-1)), n = x.mail.length;
    // a store from before this change: codes with no key id. On first use they are stamped as the current secret's, once.
    const raw = x.file("newsletter.json"); delete raw.k; delete raw.stamped; writeFileSync(join(x.dir, "newsletter.json"), JSON.stringify(raw));
    const x2 = make({ dir: x.dir }); await x2.nl.stats(); await x2.nl.signup({ email: "poke@example.com" }); await x2.nl.idle();
    const f0 = x2.file("newsletter.json"), kid = Object.values(f0.k || {})[0];
    ok(f0.stamped === true && Object.keys(f0.never).every((c) => f0.k[c] === kid) && /^[A-Za-z0-9_-]{8}$/.test(String(kid)), "codes stored before key ids are stamped as the current secret's");
    const mailed = x2.mail.length;
    // the secret changes, and the old one is not given: nobody new is taken, so nobody who opted out can be mailed
    logs.length = 0;
    const bare = make({ dir: x.dir, over: { secret: NEW } });
    const a1 = await bare.nl.signup({ email: "out@example.com" }); await bare.nl.idle(); await bare.nl.signup({ email: "new@example.com" }); await bare.nl.idle();
    ok(JSON.stringify(a1) === '{"ok":true,"queued":false,"waits":false}' && bare.mail.length === 0 && !bare.subs().some((u) => /^(out|new)@/.test(u.email)), "after a secret change with no previous secret set, a signup gets the usual answer, no mail, and is not kept");
    ok(logs.some((l) => /\[newsletter\] signups are not taken: \d+ stored do-not-email or unsubscribe code\(s\) were made with another secret\. Set NEWSLETTER_SECRET_PREVIOUS/.test(l)) && !logs.some((l) => /@/.test(l)), "a count line names the setting that is missing");
    const st = await bare.nl.stats();
    ok(st.suppressionKeys?.ok === false && st.suppressionKeys.otherKey >= 1 && st.warnings.some((w) => /NEWSLETTER_SECRET_PREVIOUS/.test(w)), "and the operator's view shows the list as failing");
    const f1 = bare.file("newsletter.json");
    ok(Object.keys(f1.never).every((c) => f1.k[c] === kid), "the old codes are not stamped again as the new secret's");
    // with the previous secret set, both are honored
    const y = make({ dir: x.dir, over: { secret: NEW, previousSecret: OLD } });
    const y0 = await y.nl.stats();
    ok(y0.suppressionKeys.ok === true && y0.suppressionKeys.previousKey === Object.keys(y.file("newsletter.json").never).length + Object.keys(y.file("newsletter.json").off).length && y0.suppressionKeys.previousKey >= 1 && y0.warnings.some((w) => new RegExp(`^Previous secret still needed: ${y0.suppressionKeys.previousKey} code\\(s\\)\\. Keep NEWSLETTER_SECRET_PREVIOUS set until this count reads 0\\.$`).test(w)), `setting the previous secret does not clear the notice: it counts the codes still under it (${y0.suppressionKeys.previousKey})`);
    ok(!st.warnings.some((w) => /once this warning is gone/.test(w)), "and no text says to remove it when the warning goes");
    await y.nl.signup({ email: "Out+again@example.com" }); await y.nl.idle();
    const underPrevious = (st) => st.suppressionKeys["previous" + "Key"];
    ok(underPrevious(await y.nl.stats()) + 1 === underPrevious(y0), "a code rewritten under the current secret leaves the count");
    ok(y.mail.length === 0 && !y.subs().some((u) => /^out/.test(u.email)), "with the previous secret set, the address that opted out under it is still not mailed");
    const f2 = y.file("newsletter.json"), kid2 = Object.values(f2.k).find((v) => v !== kid);
    ok(Boolean(kid2) && Object.keys(f2.never).length === 1 && f2.k[Object.keys(f2.never)[0]] === kid2, "and its code, once seen, is rewritten under the current secret");
    ok((await y.nl.stopMail(...stop)).ok && (await y.nl.confirm(...waiting)).ok && (await y.nl.stats()).active === 2, "a stop link and a confirm link signed under the previous secret still work");
    ok((await y.nl.unsubscribe(...unsub)).ok && !y.subs().some((u) => u.email === "reader@example.com"), "and so does an unsubscribe link");
    await y.nl.signup({ email: "fresh@example.com" }); await y.nl.idle();
    ok(y.mail.length === 1 && (await y.nl.stats()).suppressionKeys.ok === true, "new signups are taken, and the list reads as healthy");
    const z = make({ dir: x.dir, over: { secret: NEW } });
    await z.nl.signup({ email: "out@example.com" }); await z.nl.idle();
    ok(z.mail.length === 0 && (await z.nl.stats()).suppressionKeys.ok === false, "an old stop link pressed after the change keeps its code under the old key id, so with the previous secret removed too early signups stop again and nobody is mailed");
    void n; void mailed;
  }
} finally { rmSync(ROOT, { recursive: true, force: true }); }
console.log(`\ntest-newsletter: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
