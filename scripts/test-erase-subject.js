#!/usr/bin/env node
// scripts/erase-subject.js must remove an address from every file store that
// holds one, because /privacy promises erasure on request. Fixtures live in a
// scratch data root; the script runs as a child exactly as an operator runs it,
// with no state database (the file backend). The database backend is
// scripts/test-erase-subject-pg.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = process.env.ERASE_SUBJECT_SCRIPT || join(here, "erase-subject.js");
const root = mkdtempSync(join(tmpdir(), "erase-subject-"));
let failed = 0;
const ok = (c, m) => { if (c) console.log("  ok", m); else { failed++; console.error("  FAIL", m); } };
const W = (f, o) => { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), JSON.stringify(o)); };
const R = (f) => JSON.parse(readFileSync(join(root, f), "utf8"));
const who = "Erase.Me@example.com";
const failKey = createHash("sha256").update("erase.me@example.com").digest("hex").slice(0, 24);
const otherKey = createHash("sha256").update("keep@example.com").digest("hex").slice(0, 24);
const env = { ...process.env, DATABASE_URL: "", STATE_DATABASE_URL: "", NEWSLETTER_SECRET: "n".repeat(32) };

W("free-alerts.json", { alerts: { a1: { email: "erase.me@example.com", kind: "insider" }, a2: { email: "keep@example.com" } } });
W("followups.json", { seqs: { s1: { email: "erase.me@example.com" }, s2: { email: "keep@example.com" } } });
// The code as src/seller-weekly-note-code.js makes it, worked out here by hand: a keyed hash of the mailbox, whose "+tag" is folded away.
const { createHmac: noteHmac } = await import("node:crypto");
const weeklyNoteMailboxCode = (secret, email) => noteHmac("sha256", secret).update(`seller-weekly-note-mailbox:${email.toLowerCase().replace(/\+[^@]*@/, "@")}`).digest("base64url").slice(0, 32);
const KID = (secret) => noteHmac("sha256", secret).update("seller-weekly-note-key-id").digest("base64url").slice(0, 8);
const NOTE_SECRET = "n".repeat(32), noteCode = weeklyNoteMailboxCode(NOTE_SECRET, "Erase.Me+tag@example.com"), keepCode = weeklyNoteMailboxCode(NOTE_SECRET, "keep@example.com");
W("seller-weekly-note.json", { subs: { sn_1: { email: "erase.me@example.com", seller: "https://a.example", status: "active" }, sn_2: { email: "keep@example.com", seller: "https://b.example", firstSale: { v: "x", state: "watching", since: 1 } }, sn_3: { email: "Erase.Me@example.com", seller: "https://c.example", status: "active", firstSale: { v: "x", state: "watching", since: 1 } }, sn_4: { email: "erase.me@example.com", seller: "https://d.example", status: "active", firstSale: { v: "x", state: "watching", since: 1, claim: { at: 2, tried: true } } } }, never: { [noteCode]: { at: 5, k: KID(NOTE_SECRET) } }, boxes: { [noteCode]: { at: [1], k: KID(NOTE_SECRET) }, [keepCode]: { at: [1], k: KID(NOTE_SECRET) } } });
W("wallet-digest.json", { subs: { d1: { email: "erase.me@example.com", payer: "0xabc", kind: "wallet" }, d2: { email: "keep@example.com", payer: "0xdef" } } });
W("stripe-subscriptions.json", { sub_1: { email: "erase.me@example.com", status: "active" } });
W("mpp-subscriptions.json", { mpp_1: { subId: "mpp_1", email: "Erase.Me@example.com", status: "active", payer: "0xAbC" }, mpp_2: { subId: "mpp_2", email: "keep@example.com" }, "tempo:sub:1": { amount: "1", lookupKey: "k" } });
W("credits/k_aaa.json", { keyId: "k1", balanceMicro: 500, email: "erase.me@example.com" });
W("credits/k_bbb.json", { keyId: "k2", balanceMicro: 700, email: "keep@example.com" });
W("human-checkout/_failures.json", { [failKey]: [1], [otherKey]: [2] });

const dry = spawnSync(process.execPath, [script, who, "--dry", "--data-root", root], { encoding: "utf8", env });
ok(dry.status === 0, `dry run exits 0 (${dry.status}) ${dry.stderr.slice(0, 200)}`);
ok(Boolean(R("wallet-digest.json").subs.d1), "dry run leaves the digest record in place");
ok(R("mpp-subscriptions.json").mpp_1.email === "Erase.Me@example.com" && R("credits/k_aaa.json").email === "erase.me@example.com" && Boolean(R("human-checkout/_failures.json")[failKey]), "dry run leaves every new store unchanged");
ok(/mpp-subscriptions\.json: 1 record\(s\) would be/.test(dry.stdout) && /credits: 1 key record\(s\) would be/.test(dry.stdout) && /_failures: 1 failure counter\(s\) would be deleted/.test(dry.stdout), "dry run reports per store what would be removed");

const run = spawnSync(process.execPath, [script, who, "--data-root", root], { encoding: "utf8", env });
ok(run.status === 0, `erase exits 0 (${run.status}) ${run.stderr.slice(0, 200)}`);
const alerts = R("free-alerts.json").alerts, seqs = R("followups.json").seqs, subs = R("wallet-digest.json").subs;
ok(!alerts.a1 && Boolean(alerts.a2), "free alert for the address deleted, others kept");
ok(!seqs.s1 && Boolean(seqs.s2), "follow-up sequence deleted, others kept");
ok(!subs.d1 && Boolean(subs.d2), "weekly digest subscription deleted, others kept");
ok(!R("seller-weekly-note.json").subs.sn_1 && Boolean(R("seller-weekly-note.json").subs.sn_2), "weekly seller note signup deleted, others kept");
{ const left = R("seller-weekly-note.json").subs; ok(!left.sn_3 && !left.sn_4 && left.sn_2.firstSale.state === "watching", "with it goes the choice of the first purchase email, waiting or claimed for a send; another seller's stays"); }
ok(!R("seller-weekly-note.json").boxes[noteCode] && Boolean(R("seller-weekly-note.json").boxes[keepCode]), "the weekly seller note's code for the mailbox is deleted too, others kept");
ok(R("stripe-subscriptions.json").sub_1.email === null && R("stripe-subscriptions.json").sub_1.status === "active", "subscription record keeps billing history without the address");
const mpp = R("mpp-subscriptions.json");
ok(mpp.mpp_1.email === null && mpp.mpp_1.status === "active" && mpp.mpp_1.payer === "0xAbC" && mpp.mpp_2.email === "keep@example.com" && mpp["tempo:sub:1"].lookupKey === "k", "MPP subscription keeps the record without the address; the wallet's case and other records are untouched");
ok(R("credits/k_aaa.json").email === null && R("credits/k_aaa.json").balanceMicro === 500 && R("credits/k_bbb.json").email === "keep@example.com", "credit key keeps its balance without the address; other keys untouched");
const fx = R("human-checkout/_failures.json");
ok(!fx[failKey] && Boolean(fx[otherKey]), "card-checkout failure counter for the address deleted, others kept");
ok(/wallet-digest\.json: 1 subscription/.test(run.stdout), "report names the digest store");
ok(R("seller-weekly-note.json").never[noteCode].at === 5 && /seller-weekly-note\.json: the "Don't email me again" code for this address is kept on purpose, so that we never mail the address again/.test(run.stdout) && /would be kept/.test(dry.stdout), "the do-not-mail code is kept, and the report says so and why");
{
  // A code can be found only with the secret that made it: without it, or with codes made under another, the run must not look complete.
  const r2 = mkdtempSync(join(tmpdir(), "erase-note-")), OLD = "o".repeat(32), oldCode = weeklyNoteMailboxCode(OLD, who);
  const body = (boxes, never = {}) => ({ subs: {}, never, boxes });
  const put = (b) => writeFileSync(join(r2, "seller-weekly-note.json"), JSON.stringify(b)), get = () => JSON.parse(readFileSync(join(r2, "seller-weekly-note.json"), "utf8"));
  const go = (secret) => spawnSync(process.execPath, [script, who, "--data-root", r2], { encoding: "utf8", env: { ...env, NEWSLETTER_SECRET: secret } });
  put(body({ [noteCode]: { at: [1], k: KID(NOTE_SECRET) } }));
  const none = go("");
  ok(none.status !== 0 && /seller-weekly-note\.json mailbox code: NOT CHECKED/.test(none.stdout) && /NEWSLETTER_SECRET/.test(none.stdout) && Boolean(get().boxes[noteCode]), `without the secret the run fails and names the setting it needs (${none.status})`);
  const wrong = go("w".repeat(32));
  ok(wrong.status !== 0 && /NOT CHECKED/.test(wrong.stdout) && /1 stored code\(s\) were made with another secret/.test(wrong.stdout) && Boolean(get().boxes[noteCode]), `with another secret it fails and says how many codes it could not check (${wrong.status})`);
  // the secret was changed, and a sign-up since then stored a code under the new one: the old code is still there
  put(body({ [oldCode]: { at: [1], k: KID(OLD) }, [keepCode]: { at: [2], k: KID(NOTE_SECRET) } }));
  const mixed = go(NOTE_SECRET);
  ok(mixed.status !== 0 && /NOT CHECKED/.test(mixed.stdout) && /1 stored code\(s\) were made with another secret/.test(mixed.stdout) && Boolean(get().boxes[oldCode]), `after a secret change, a code under the old secret makes the run fail, not report "0 deleted" and exit 0 (${mixed.status})`);
  put(body({ [noteCode]: { at: [1], k: KID(NOTE_SECRET) }, [oldCode]: { at: [1], k: KID(OLD) } }, { [oldCode]: { at: 1, k: KID(OLD) } }));
  const part = go(NOTE_SECRET);
  ok(part.status !== 0 && !get().boxes[noteCode] && Boolean(get().boxes[oldCode]) && /2 stored code\(s\) were made with another secret/.test(part.stdout), "what the current secret can find is deleted, and the run still fails for the rest");
  put(body({ [noteCode]: { at: [1] } }));
  ok(go(NOTE_SECRET).status !== 0, "a code stored with no id cannot be checked either");
  put(body({ [noteCode]: { at: [1], k: KID(NOTE_SECRET) } }));
  const right = go(NOTE_SECRET);
  ok(right.status === 0 && !get().boxes[noteCode], "with every code under the current secret, the code is deleted and the run exits 0");
  put(body({}));
  ok(go("").status === 0, "with no code stored there is nothing to check, and no secret is needed");
  rmSync(r2, { recursive: true, force: true });
}

{
  // Seller ads (src/seller-ads.js): an unpaid order goes, with what was kept of its failed payment; a paid, running or
  // ended one keeps what /privacy says is kept, each printed with its id, why and until when. Nothing stays unmentioned.
  const r3 = mkdtempSync(join(tmpdir(), "erase-ads-")), adsFile = join(r3, "seller-ads.json"), DAY = 86_400_000, now = Date.now();
  const iso = (t) => new Date(t).toISOString(), day = (t) => iso(t).slice(0, 10), plusYears = (t, y) => { const d = new Date(t); d.setUTCFullYear(d.getUTCFullYear() + y); return d.getTime(); };
  const order = (id, over = {}) => ({ id, token: "t".repeat(43), status: "draft", createdAt: iso(now - DAY), seller: "seller.example", url: "https://api.seller.example/v1/run", origin: "https://api.seller.example", host: "api.seller.example", method: "POST", name: "Run", text: "Runs one job.", legalName: "Erase Me Ltd", country: "US", email: "Erase.Me@example.com", agreedAt: iso(now - DAY), termsDate: "2026-12-28", record: { v: 1 }, sessions: {}, refunds: [], ...over });
  const paid = (id, over = {}) => order(id, { status: "ended", reason: "finished", pi: `pi_${id}`, paidCents: 4900, billing: { country: "US", postalCode: "94107" }, check: { ok: true, at: iso(now - 40 * DAY) }, startsAt: iso(now - 40 * DAY), endsAt: iso(now - 10 * DAY), endedAt: iso(now - 10 * DAY), ...over });
  const ads = {
    ad_000000000001: order("ad_000000000001", { payTry: { outcome: "declined", at: iso(now - 3_600_000), n: 2 }, holds: { h1: iso(now) } }),
    ad_000000000002: paid("ad_000000000002"),
    ad_000000000003: paid("ad_000000000003", { endedAt: iso(now - 100 * DAY), endsAt: iso(now - 100 * DAY) }),
    ad_000000000004: paid("ad_000000000004", { endedAt: iso(now - 100 * DAY), reason: "ended_by_us", refunds: [{ key: "r1", state: "approval", cents: 1200 }] }),
    ad_000000000005: paid("ad_000000000005", { status: "active", reason: undefined, endedAt: undefined, endsAt: iso(now + 20 * DAY), payTry: { outcome: "expired", at: iso(now - 41 * DAY), n: 1 } }),
    ad_000000000006: paid("ad_000000000006", { endedAt: iso(plusYears(now, -7) - 2 * DAY) }),
    ad_000000000007: order("ad_000000000007", { sessionId: "cs_1", payingSession: "cs_1", payingUntil: iso(now + 3_600_000) }),
    ad_000000000008: paid("ad_000000000008", { email: "keep@example.com", legalName: "Keep Inc" }),
    ad_000000000009: order("ad_000000000009", { email: "keep@example.com", legalName: "Keep Inc", payTry: { outcome: "blocked", at: iso(now), n: 1 } }),
    ad_00000000000a: paid("ad_00000000000a", { email: undefined, legalName: "Somebody Else GmbH", endedAt: iso(now - 200 * DAY) }),
    ad_00000000000b: paid("ad_00000000000b", { status: "waiting", reason: undefined, endedAt: undefined, invite: "inv_1", publishAgreed: { at: iso(now), text: "yes" }, pi: undefined, billing: undefined }),
  };
  const putAds = (b) => writeFileSync(adsFile, JSON.stringify({ ads: b, invites: { inv_1: { id: "inv_1" } } })), getAds = () => JSON.parse(readFileSync(adsFile, "utf8")).ads;
  const previews = join(r3, "seller-free-previews.json");
  writeFileSync(previews, JSON.stringify({ v: 1, entries: { "https://api.seller.example": { url: "https://api.seller.example/preview", namedAt: now, ok: true }, "https://other.example": { url: "https://other.example/demo", namedAt: now, ok: true } } }));
  writeFileSync(join(r3, "seller-weekly-note.json"), JSON.stringify({ subs: { sn_1: { email: "erase.me@example.com", seller: "https://note.seller.example", status: "active" } }, never: {}, boxes: {} }));
  const go = (...extra) => spawnSync(process.execPath, [script, who, "--data-root", r3, ...extra], { encoding: "utf8", env: { ...env, SELLER_ADS_FILE: adsFile, SELLER_FREE_PREVIEW_FILE: previews } });
  const section = (out, name) => { const lines = out.split("\n"), from = lines.findIndex((l) => l.startsWith(name)); if (from < 0) return null; const rest = lines.slice(from + 1), end = rest.findIndex((l) => !l.startsWith(" - ")); return rest.slice(0, end < 0 ? rest.length : end); };
  putAds(ads);
  const before = readFileSync(adsFile, "utf8");
  const dryAds = go("--dry");
  ok(readFileSync(adsFile, "utf8") === before && /seller-ads: 1 unpaid order\(s\) would be deleted/.test(dryAds.stdout) && /would be kept/.test(section(dryAds.stdout, "KEPT")?.join("\n") || ""), "a dry run changes no ad order and says what would be deleted and kept");
  const first = go(), left = getAds(), kept = section(first.stdout, "KEPT") || [], unchecked = section(first.stdout, "NOT CHECKED");
  const line = (id) => kept.find((l) => l.includes(id)) || "";
  ok(!left.ad_000000000001 && /seller-ads: 1 unpaid order\(s\) deleted \(with what was kept of 1 payment that did not go through\)/.test(first.stdout), "an unpaid order of the address is deleted, with its payTry");
  ok(left.ad_000000000002.email === "Erase.Me@example.com" && left.ad_000000000002.legalName === "Erase Me Ltd" && /ad_000000000002 \(ended\)/.test(line("ad_000000000002")) && line("ad_000000000002").includes("legal name") && line("ad_000000000002").includes("billing country and postal code") && line("ad_000000000002").includes("payment and refund references") && line("ad_000000000002").includes("tax and accounting records") && line("ad_000000000002").includes(`until ${day(plusYears(now - 10 * DAY, 7))}`) && line("ad_000000000002").includes(`email: kept until ${day(now - 10 * DAY + 90 * DAY)}`) && /\/privacy/.test(line("ad_000000000002")), `an ended ad keeps what /privacy says, and the run prints its id, what is kept, why and until when (${line("ad_000000000002").slice(0, 400)})`);
  ok(!("email" in left.ad_000000000003) && left.ad_000000000003.legalName === "Erase Me Ltd" && /email: deleted now/.test(line("ad_000000000003")), "an email whose 90 days after the ad's end have passed is deleted by this run, and the rest is kept and printed");
  ok(left.ad_000000000004.email === "Erase.Me@example.com" && /email: kept until its open refund is sent and we have emailed about it/.test(line("ad_000000000004")), "an ended ad with a refund still open keeps the email until the refund is sent, and says so");
  ok(left.ad_000000000005.email === "Erase.Me@example.com" && !("payTry" in left.ad_000000000005) && /ad_000000000005 \(active\)/.test(line("ad_000000000005")) && /until 7 years after the ad ends/.test(line("ad_000000000005")) && /email: kept until 90 days after the ad ends/.test(line("ad_000000000005")) && /erased: what was kept of a payment that did not go through/.test(line("ad_000000000005")), "a running ad keeps its record, loses a failed-payment note /privacy keeps only until payment, and is printed");
  ok(!left.ad_000000000006 && /seller-ads: 1 order\(s\) past the 7 years its record is kept deleted/.test(first.stdout), "an order past its 7 years is deleted");
  ok(Boolean(left.ad_000000000007) && first.status === 1 && unchecked.some((l) => l.includes("ad_000000000007") && /payment is being confirmed/.test(l)), `an unpaid order whose payment is being confirmed is left, named under NOT CHECKED, and the run exits 1 (${first.status})`);
  ok(JSON.stringify(left.ad_000000000008) === JSON.stringify(ads.ad_000000000008) && JSON.stringify(left.ad_000000000009) === JSON.stringify(ads.ad_000000000009) && JSON.stringify(left.ad_00000000000a) === JSON.stringify(JSON.parse(JSON.stringify(ads.ad_00000000000a))) && !kept.some((l) => /ad_00000000000[89a]/.test(l)), "another person's orders are untouched and unnamed");
  ok(kept.some((l) => /seller-ads: 1 paid order\(s\) hold no email any more/.test(l) && /cannot tell/.test(l)), "paid orders whose email is already deleted are counted: the run says it cannot tell whose they are");
  ok(/ad_00000000000b \(waiting\)/.test(line("ad_00000000000b")) && line("ad_00000000000b").includes("the invitation it used") && line("ad_00000000000b").includes("our record of the ad and of what you agreed to") && !line("ad_00000000000b").includes("billing country"), "a free ad is printed with what /privacy says is kept for it");
  ok(kept.some((l) => /sanctions records/.test(l) && /at least 10 years/.test(l)), "it says a sanctions match of a kept order stays in the sanctions records");
  ok(kept.some((l) => /(?:^|\s)seller-free-previews (\S+): /.exec(l)?.[1] === "https://api.seller.example" && /seller removes it/.test(l)) && !kept.some((l) => l.includes("other.example")) && JSON.parse(readFileSync(previews, "utf8")).entries["https://api.seller.example"], "a free preview link of a seller origin tied to the address is kept and printed, with when it goes");
  ok(kept.some((l) => /receipt log/.test(l) && /kept by decision/.test(l) && /400 days/.test(l)), "the receipt log's hashes are kept by decision, and the run prints that line");
  // With nothing left that needs a second look: exit 0, both sections printed, NOT CHECKED empty.
  const b2 = getAds(); delete b2.ad_000000000007; putAds(b2);
  const second = go();
  ok(second.status === 0 && /^KEPT/m.test(second.stdout) && JSON.stringify(section(second.stdout, "NOT CHECKED")) === JSON.stringify([" - (nothing)"]) && section(second.stdout, "KEPT").some((l) => l.includes("ad_000000000002")), `a run that leaves only what /privacy keeps exits 0 and still prints each kept order (${second.status})`);
  const none = spawnSync(process.execPath, [script, "nobody@example.com", "--data-root", r3], { encoding: "utf8", env: { ...env, SELLER_ADS_FILE: adsFile, SELLER_FREE_PREVIEW_FILE: previews } });
  ok(none.status === 0 && /seller-ads: 0 unpaid order\(s\) deleted/.test(none.stdout) && /^KEPT/m.test(none.stdout) && /^NOT CHECKED/m.test(none.stdout), "an address with no order: 0, and both sections are still printed");
  // AN OPEN CARD PAGE IS CLOSED FIRST. An unpaid order deleted while its card page is open could still be paid, and
  // that payment would be owed back (src/seller-ads.js claim). The page is closed at the card processor before the
  // order goes; while the processor does not say it is closed, the order is left and named.
  {
    const { eraseSubjectAds, subjectCardPages, closeCardPage, openCardPage } = await import("../src/seller-ad-erase.js");
    const mine = (e) => String(e || "").toLowerCase() === "erase.me@example.com";
    const fixture = () => ({
      ad_00000000000c: order("ad_00000000000c", { sessionId: "cs_open", checkoutUrl: "https://checkout.stripe.test/cs_open", checkoutUntil: iso(now + 20 * 60_000) }),
      ad_00000000000d: order("ad_00000000000d", { sessionId: "cs_paid", checkoutUrl: "https://checkout.stripe.test/cs_paid" }),
      ad_00000000000e: order("ad_00000000000e", { sessionId: "cs_closed", closedSession: "cs_closed" }),
      ad_00000000000f: order("ad_00000000000f", { sessionId: "cs_failed", failedSession: "cs_failed", payTry: { outcome: "declined", at: iso(now), n: 1 } }),
      ad_000000000010: order("ad_000000000010", { sessionId: "cs_done", sessions: { cs_done: { outcome: "refused" } } }),
      ad_000000000011: order("ad_000000000011", { sessionId: "cs_lapsed" }),
      ad_000000000012: order("ad_000000000012", { sessionId: "cs_down" }),
      ad_000000000013: order("ad_000000000013", { sessionId: "cs_theirs", email: "keep@example.com" }),
      ad_000000000014: order("ad_000000000014", { sessionId: "cs_complete" }),
      ad_000000000015: order("ad_000000000015"),
    });
    // The suites' fake Stripe: an open page expires when asked; one no longer open refuses, and is read instead.
    const calls = [];
    const state = { cs_open: { status: "open", payment_status: "unpaid" }, cs_paid: { status: "complete", payment_status: "paid" }, cs_lapsed: { status: "expired", payment_status: "unpaid" }, cs_complete: { status: "complete", payment_status: "unpaid" } };
    const stripe = { checkout: { sessions: {
      expire: async (id) => { calls.push(`expire ${id}`); const s = state[id]; if (!s) throw new Error("connection lost"); if (s.status !== "open") throw Object.assign(new Error("only open sessions can be expired"), { type: "StripeInvalidRequestError" }); s.status = "expired"; return { id, ...s }; },
      retrieve: async (id) => { calls.push(`retrieve ${id}`); const s = state[id]; if (!s) throw new Error("connection lost"); return { id, ...s }; },
    } } };
    const a0 = fixture(), open = subjectCardPages(a0, mine);
    ok(JSON.stringify(open.map((p) => p.session)) === JSON.stringify(["cs_open", "cs_paid", "cs_lapsed", "cs_down", "cs_complete"]) && openCardPage(a0.ad_00000000000e) === null && openCardPage(a0.ad_00000000000f) === null && openCardPage(a0.ad_000000000010) === null && openCardPage(a0.ad_000000000015) === null, `the card pages to close are this person's unpaid orders' pages that nothing stored says are closed, failed or decided (${open.map((p) => p.session).join(", ")})`);
    const pages = new Map();
    for (const p of open) pages.set(p.session, await closeCardPage(stripe, p.session));
    ok(pages.get("cs_open") === "closed" && state.cs_open.status === "expired" && calls[0] === "expire cs_open", "an open page is expired at the processor, and reads closed only once the processor says expired");
    ok(pages.get("cs_paid") === "paid" && pages.get("cs_complete") === "confirming" && pages.get("cs_lapsed") === "closed" && pages.get("cs_down") === "unread", `a page paid first reads paid, a completed one confirming, one that had run out closed, and one the processor does not answer for unread (${[...pages.values()].join(", ")})`);
    ok(!calls.some((c) => /cs_theirs|cs_closed|cs_failed|cs_done/.test(c)), "no other person's page, and no page already known closed, is touched at the processor");
    const out = eraseSubjectAds(a0, mine, { pages });
    ok(!a0.ad_00000000000c && !a0.ad_000000000011 && out.pagesClosed === 2 && !a0.ad_00000000000e && !a0.ad_00000000000f && !a0.ad_000000000010 && !a0.ad_000000000015 && out.drafts === 6, `orders whose page is closed are deleted, with those that held no open page (${out.drafts} deleted, ${out.pagesClosed} page(s) closed first)`);
    ok(Boolean(a0.ad_00000000000d) && Boolean(a0.ad_000000000012) && Boolean(a0.ad_000000000014) && JSON.stringify(out.pageLeft) === JSON.stringify([{ id: "ad_00000000000d", state: "paid" }, { id: "ad_000000000012", state: "unread" }, { id: "ad_000000000014", state: "confirming" }]) && Boolean(a0.ad_000000000013), `an order whose page was paid, is being confirmed or could not be read is left and named (${JSON.stringify(out.pageLeft)})`);
    // A page opened after the pages were closed (the update ran again on a newer copy) is not in the map: left, never deleted unasked.
    const a1 = { ad_00000000000c: order("ad_00000000000c", { sessionId: "cs_newer" }) }, o1 = eraseSubjectAds(a1, mine, { pages });
    ok(Boolean(a1.ad_00000000000c) && o1.drafts === 0 && o1.pageLeft[0]?.state === "unread", "a page opened since the pages were closed is left for another run");
    // CONTROL: without the map (the old behavior, and a dry run on a copy) the same order is deleted with its page open.
    const a2 = fixture(), o2 = eraseSubjectAds(a2, mine);
    ok(!a2.ad_00000000000c && !a2.ad_00000000000d && o2.openPages === 5 && o2.pageLeft.length === 0, `control: with no pages read, the same orders are deleted with their pages open (${o2.openPages}), which is what the run no longer does`);
    // The script itself, as an operator runs it: with no key to close a page it deletes nothing that could still be paid.
    putAds(fixture());
    const noKeyEnv = { ...env, SELLER_ADS_FILE: adsFile, SELLER_FREE_PREVIEW_FILE: previews, STRIPE_SECRET_KEY: "" };
    const dryPages = spawnSync(process.execPath, [script, who, "--data-root", r3, "--dry"], { encoding: "utf8", env: noKeyEnv });
    ok(/seller-ads: 9 unpaid order\(s\) would be deleted/.test(dryPages.stdout) && /seller-ads: 5 of those unpaid order\(s\) hold a card page that may still be open; it would be closed at the card processor first/.test(dryPages.stdout) && Object.keys(getAds()).length === 10, "a dry run closes no page and says how many it would close first");
    const noKey = spawnSync(process.execPath, [script, who, "--data-root", r3], { encoding: "utf8", env: noKeyEnv }), after = getAds(), nc = section(noKey.stdout, "NOT CHECKED") || [];
    ok(noKey.status === 1 && ["ad_00000000000c", "ad_00000000000d", "ad_000000000011", "ad_000000000012", "ad_000000000014"].every((id) => after[id] && nc.some((l) => l.includes(id) && /STRIPE_SECRET_KEY is not set/.test(l))) && /seller-ads: 4 unpaid order\(s\) deleted/.test(noKey.stdout) && !after.ad_00000000000e && !after.ad_000000000015 && Boolean(after.ad_000000000013), `with no key to close a page, each order whose page may be open is left and named under NOT CHECKED, the rest are deleted, and the run exits 1 (${noKey.status})`);
    const src = readFileSync(script, "utf8");
    ok(src.indexOf("pages.set(p.session, stripe ? await closeCardPage(stripe, p.session) : \"no-key\")") > 0 && src.indexOf("pages.set(p.session") < src.indexOf("out = eraseSubjectAds(body.ads, matches, { pages })") && /newStripeClient\(key, \{ maxNetworkRetries: 1, timeout: 20_000 \}\)/.test(src), "the script closes the pages through the pinned Stripe client, with a time limit, before the update that deletes");
  }
  writeFileSync(adsFile, "{ not json");
  const broken = go();
  ok(broken.status === 1 && /seller-ads: FAILED/.test(broken.stdout), `an ad store that cannot be read fails the run (${broken.status})`);
  const head = readFileSync(script, "utf8").split("\n");
  ok(head[6] === "// The privacy policy promises deletion on request. This walks the stores listed below," && ["seller-weekly-note.json", "seller-free-previews", "request-board", "seller-ads", "newsletter.json", "receipt log"].every((w) => head.slice(0, 70).join("\n").includes(w)), "the header says it walks the stores listed below, and the list names every one");
  rmSync(r3, { recursive: true, force: true });
}

{
  // The newsletter keeps its own do-not-mail codes (src/newsletter.js: `off` after an unsubscribe, `never` after
  // "Don't email me again"), keyed hashes of the mailbox with a short id of their secret in `k`. They stay on
  // purpose, so the run prints each under KEPT, and says NOT CHECKED when it cannot look.
  const r4 = mkdtempSync(join(tmpdir(), "erase-news-")), SEC = "n".repeat(32), OLD = "o".repeat(32);
  const code = (sec, email) => noteHmac("sha256", sec).update(`newsletter-mailbox:${email.toLowerCase()}`).digest("base64url").slice(0, 32);
  const kid = (sec) => noteHmac("sha256", sec).update("newsletter-key-id").digest("base64url").slice(0, 8);
  const file = join(r4, "newsletter.json"), put = (b) => writeFileSync(file, typeof b === "string" ? b : JSON.stringify(b)), text = () => readFileSync(file, "utf8");
  const go = (secret, ...extra) => spawnSync(process.execPath, [script, who, "--data-root", r4, ...extra], { encoding: "utf8", env: { ...env, NEWSLETTER_SECRET: secret } });
  const keptPart = (out) => out.slice(out.indexOf("KEPT ("), out.indexOf("NOT CHECKED (")), notPart = (out) => out.slice(out.indexOf("NOT CHECKED ("));
  const mine = code(SEC, who), theirs = code(SEC, "keep@example.com");
  const store = (off, never, k) => ({ subs: {}, off, never, k, stamped: true });
  put(store({ [mine]: 5, [theirs]: 6 }, {}, { [mine]: kid(SEC), [theirs]: kid(SEC) }));
  let before = text(), r = go(SEC);
  ok(r.status === 0 && /newsletter\.json: the unsubscribe code for this address is kept on purpose, only so that we do not mail it again unless the person signs up again/.test(keptPart(r.stdout)) && !/Don't email me again/.test(keptPart(r.stdout).split("\n").filter((l) => /newsletter\.json/.test(l)).join()) && text() === before && /would be kept/.test(keptPart(go(SEC, "--dry").stdout)), `an unsubscribe code of the address is printed under KEPT with why, and stays (${r.status})`);
  put(store({ [theirs]: 6 }, { [mine]: 7 }, { [mine]: kid(SEC), [theirs]: kid(SEC) }));
  before = text(); r = go(SEC);
  ok(r.status === 0 && /newsletter\.json: the "Don't email me again" code for this address is kept on purpose, so that no later signup mails the address/.test(keptPart(r.stdout)) && text() === before, `a "Don't email me again" code of the address is printed under KEPT, and stays (${r.status})`);
  r = go("");
  ok(r.status !== 0 && /newsletter\.json do-not-mail codes: NOT CHECKED/.test(notPart(r.stdout)) && /NEWSLETTER_SECRET/.test(notPart(r.stdout)) && text() === before, `without the secret the run fails and says the codes were not checked (${r.status})`);
  r = go("w".repeat(32));
  ok(r.status !== 0 && /newsletter\.json do-not-mail codes: NOT CHECKED \(2 stored code\(s\) were made with another secret/.test(notPart(r.stdout)) && !/newsletter\.json: the/.test(keptPart(r.stdout)), `with another secret it fails and says how many codes it could not check (${r.status})`);
  // after a change of secret: the address's code under the old one is found when the old one is given as the previous secret
  put(store({ [code(OLD, who)]: 5 }, {}, { [code(OLD, who)]: kid(OLD) }));
  const mixed = go(SEC), both = spawnSync(process.execPath, [script, who, "--data-root", r4], { encoding: "utf8", env: { ...env, NEWSLETTER_SECRET: SEC, NEWSLETTER_SECRET_PREVIOUS: OLD } });
  ok(mixed.status !== 0 && /NOT CHECKED \(1 stored code/.test(notPart(mixed.stdout)) && both.status === 0 && /newsletter\.json: the unsubscribe code for this address is kept on purpose/.test(keptPart(both.stdout)), `a code made under the previous secret is not checked without it and found with it (${mixed.status}, ${both.status})`);
  // control: only someone else's codes, all under this secret
  put(store({ [theirs]: 6 }, { [code(SEC, "other@example.com")]: 8 }, { [theirs]: kid(SEC), [code(SEC, "other@example.com")]: kid(SEC) }));
  r = go(SEC);
  ok(r.status === 0 && !/newsletter\.json/.test(keptPart(r.stdout)) && !/newsletter/.test(notPart(r.stdout)) && /newsletter\.json do-not-mail codes: none for this address/.test(r.stdout), `control: with only other people's codes nothing is printed as kept and the run passes (${r.status})`);
  // a store that cannot be read is NOT CHECKED, never a clean report
  put("{ not json");
  r = go(SEC);
  ok(r.status !== 0 && /newsletter\.json do-not-mail codes: NOT CHECKED \(the store could not be read/.test(notPart(r.stdout)), `a store that cannot be read is said to be not checked, and the run fails (${r.status})`);
  ok(/newsletter\.json\s+off\[code\], never\[code\]/.test(readFileSync(script, "utf8")), "the header's list of stores names the newsletter's do-not-mail codes");
  rmSync(r4, { recursive: true, force: true });
}

const again = spawnSync(process.execPath, [script, who, "--dry", "--data-root", root], { encoding: "utf8", env });
ok(again.status === 0 && !/: [1-9]\d* /.test(again.stdout), "a second dry run finds nothing left");

rmSync(root, { recursive: true, force: true });
if (failed) { console.error(`test-erase-subject: ${failed} failed`); process.exit(1); }
console.log("test-erase-subject: all passed");
