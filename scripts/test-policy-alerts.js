#!/usr/bin/env node
// Policy change alerts (src/policy-alerts.js, src/tools/policy-alert-kit.js),
// offline: the site read is a stub of policy-finder's answer, the store a file
// document of its own, the receiver a recorded send.
//   1. an alert reads the site once and keeps the values it watches; a site
//      with no readable page refuses it (nothing kept);
//   2. the checker reads an alert again only when its check is due, at most
//      CHECKS_PER_TURN a turn, and delivers one signed POST per change with
//      from, to and the quote; a check that sees no change sends nothing;
//   3. a check whose site reads no page changes nothing and is tried again;
//   4. the registrant's cap and the free cancel come from the shared store;
//   5. the catalog entry: wallet-only, a lasting effect, an example on a
//      documentation host that reads, stores and sends nothing.
//
//   node scripts/test-policy-alerts.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJsonDocument } from "../src/json-document.js";
import { createPolicyAlerts, CHECK_EVERY_MS, CHECKS_PER_TURN, EVENT_POLICY_CHANGED, POLICY_ALERT_DAYS, valuesOf } from "../src/policy-alerts.js";
import { verifySignature, SIGNATURE_HEADER, maxPerRegistrant } from "../src/price-webhooks.js";
import { POLICY_ALERT_TOOLS } from "../src/tools/policy-alert-kit.js";
import { hasLastingEffect } from "../src/lasting-effect-slugs.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const dir = mkdtempSync(join(tmpdir(), "policy-alerts-"));
const KEY = "a-signing-key-for-the-test";
const HOOK = "https://hooks.buyer.test/h";
const SITE = "https://www.resort.test/";
let n = 0;
const field = (value, quote = "q") => ({ value, state: value === null ? "not_posted" : "posted", quote, url: `${SITE}policies/` });

function rig() {
  const file = join(dir, `s${++n}.json`);
  const doc = createJsonDocument({ name: null, file, log: () => {} });
  const r = { clock: { t: Date.UTC(2026, 11, 10, 12) }, sent: [], reads: [], fee: "$20", blocked: false, file };
  r.pa = createPolicyAlerts({
    doc, now: () => r.clock.t, env: { PRICE_WEBHOOK_SIGNING_KEY: KEY }, baseUrl: () => "https://tools.test", log: () => {}, deliveriesOn: () => true, settleRetryDelaysMs: [], attemptTimeoutMs: 200,
    checkUrl: async () => {}, send: async (url, init) => { r.sent.push({ url, ...init }); return { status: 200 }; },
    read: async (input) => {
      r.reads.push(input.url);
      if (r.blocked) throw Object.assign(new Error("No page could be read"), { statusCode: 422 });
      if (r.unreached) return { current: { resortFee: { value: null, state: "not_on_pages_read", quote: null, url: null }, checkIn: field({ time: "4:00 pm" }) }, pagesFound: [{ url: SITE }] };
      return { current: { resortFee: field({ amount: r.fee }, `A resort fee of ${r.fee} applies.`), checkIn: field({ time: "4:00 pm" }) }, pagesFound: [{ url: `${SITE}policies/` }] };
    },
  });
  r.alert = (o = {}, who = `payer:${++n}`) => r.pa.register({ site: SITE, topics: "lodging", url: HOOK, ...o }, { registrant: who });
  r.next = async (ms = CHECK_EVERY_MS) => { r.clock.t += ms; return r.pa.run(); };
  return r;
}
setInterval(() => {}, 1_000);

try {
  { // 1. made: one read, the values watched shown
    const r = rig();
    const a = await r.alert();
    ok(a.untrustedContent === true, "the answer marks the site's own words it shows (watching) untrustedContent");
    ok(a.registered === true && r.reads.length === 1 && a.watching?.resortFee?.amount === "$20" && a.site === SITE && Date.parse(a.expiresAt) - r.clock.t === POLICY_ALERT_DAYS * 86_400_000, `an alert reads the site once and shows what it watches (${JSON.stringify(a).slice(0, 200)})`);
    r.blocked = true;
    let e = null; try { await r.alert({ site: "https://other.test/" }); } catch (x) { e = x; }
    ok(e?.statusCode === 422, "a site with no readable page refuses the alert");
    r.blocked = false;
    let bad = null; try { await r.alert({ topics: ["hovercraft"] }); } catch (x) { bad = x; }
    ok(bad?.statusCode === 400 && r.reads.length === 2, "an unknown topic is the caller's 400 before any read");

    // 2. not due: nothing read
    const before = r.reads.length;
    const written = statSync(r.file).mtimeMs;
    await new Promise((res) => setTimeout(res, 20)); // a write now would carry a later mtime
    await r.next(60_000);
    ok(r.reads.length === before && r.sent.length === 0, "a check that is not due reads nothing");
    ok(statSync(r.file).mtimeMs === written, "and writes nothing (no due alert, nothing to sweep: the document is left as it is)");
    // due, no change: read, nothing sent
    const quiet = await r.next(CHECK_EVERY_MS);
    ok(r.reads.length === before + 1 && r.sent.length === 0 && quiet.checked.changed === 0 && JSON.parse(readFileSync(r.file, "utf8")).queue.length === 0, `a due check with no change sends nothing and queues nothing (${JSON.stringify(quiet.checked)})`);
    // change: one signed POST with from, to and the quote
    r.fee = "$25";
    await r.next(CHECK_EVERY_MS);
    const post = r.sent[0];
    const body = post ? JSON.parse(post.body) : null;
    const sig = post?.headers?.[SIGNATURE_HEADER];
    ok(r.sent.length === 1 && body.type === EVENT_POLICY_CHANGED && body.site === SITE && body.changes.length === 1 && body.changes[0].field === "resortFee" && body.changes[0].from.amount === "$20" && body.changes[0].to.amount === "$25" && /\$25/.test(body.changes[0].quote), `one POST names the field that moved, from, to and the quote (${post?.body?.slice(0, 220)})`);
    ok(body.untrustedContent === true, "each delivery marks the changes it quotes untrustedContent");
    ok(verifySignature(a.secret, sig, post.body, { now: r.clock.t }) === true && !verifySignature(a.secret, sig, `${post.body} `, { now: r.clock.t }), "the POST is signed with the alert's secret (and a changed body fails)");
    // the new value is the baseline: the next check sends nothing
    await r.next(CHECK_EVERY_MS);
    ok(r.sent.length === 1, "the changed value becomes the baseline: no repeat POST");
    // 3. a check that reads nothing changes nothing
    r.blocked = true; r.fee = "$30";
    await r.next(CHECK_EVERY_MS);
    ok(r.sent.length === 1, "a check that reads no page sends nothing");
    r.blocked = false;
    await r.next(CHECK_EVERY_MS);
    ok(r.sent.length === 2 && JSON.parse(r.sent[1].body).changes[0].from.amount === "$25", "the next check that reads sees the change from the last value read");
    // 4. cancel, free, by id and secret
    const gone = await r.pa.unsubscribe({ id: a.id, secret: a.secret });
    const reads = r.reads.length;
    await r.next(CHECK_EVERY_MS);
    ok(gone.removed === true && r.reads.length === reads, "a cancelled alert is never read again");
  }

  { // a field the check did not reach is no change, and its baseline is kept
    const r = rig();
    await r.alert();
    r.unreached = true;
    await r.next(CHECK_EVERY_MS);
    ok(r.sent.length === 0, "a field not on the pages read this check sends nothing");
    r.unreached = false;
    await r.next(CHECK_EVERY_MS);
    ok(r.sent.length === 0, "read again with the same value: still nothing (its baseline was kept)");
    r.fee = "$22";
    await r.next(CHECK_EVERY_MS);
    ok(r.sent.length === 1 && JSON.parse(r.sent[0].body).changes[0].from.amount === "$20", "control: a real change after it is sent, from the kept baseline");
  }

  { // at most CHECKS_PER_TURN alerts a turn
    const r = rig();
    for (let i = 0; i < CHECKS_PER_TURN + 2; i++) await r.alert({ site: `https://www.s${i}.test/` });
    const made = r.reads.length;
    await r.next(CHECK_EVERY_MS);
    ok(r.reads.length - made === CHECKS_PER_TURN, `one turn reads at most ${CHECKS_PER_TURN} alerts (${r.reads.length - made})`);
    await r.next(60_000);
    ok(r.reads.length - made === CHECKS_PER_TURN + 2, "the rest are read on the next turn");
  }

  { // the registrant's cap
    const r = rig();
    const who = "payer:cap";
    for (let i = 0; i < maxPerRegistrant(); i++) await r.alert({ site: `https://www.c${i}.test/` }, who);
    let e = null; try { await r.alert({ site: "https://www.one-more.test/" }, who); } catch (x) { e = x; }
    ok(e?.statusCode === 409, `a registrant holds at most ${maxPerRegistrant()}`);
  }

  { // valuesOf keeps a conflict as both values
    const v = valuesOf({ f: { conflict: true, values: [{ value: { a: 1 } }, { value: { a: 2 } }] }, g: { value: null } });
    ok(JSON.stringify(v) === '{"f":{"conflict":[{"a":1},{"a":2}]},"g":null}', "a conflict is watched as both values");
  }

  { // 5. the catalog entry
    const def = POLICY_ALERT_TOOLS[0];
    ok(WALLET_ONLY_SLUGS.has(def.slug) && !FREE_TIER_SLUGS.has(def.slug) && hasLastingEffect(def.slug), "wallet-only and a lasting effect");
    const r = rig();
    const out = await r.pa.register({ ...def.discovery.input }, { registrant: "payer:doc" });
    ok(out.registered === false && out.delivers === false && r.reads.length === 1 && out.watching?.resortFee?.amount === "$20" && r.sent.length === 0 && !existsSync(r.file), `the published example is a documentation host: the site is read for what it watches, nothing stored or sent (${r.reads.length} read)`);
    // A site with nothing readable refuses the example too (src/tools/source-field.js's rule): uncharged.
    r.blocked = true;
    let e = null; try { await r.pa.register({ ...def.discovery.input }, { registrant: "payer:doc" }); } catch (x) { e = x; }
    ok(e?.statusCode >= 400 && e.statusCode < 600, `a documentation-host alert over a site with no readable page is refused (${e?.statusCode})`);
    r.blocked = false;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
