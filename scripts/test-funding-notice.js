#!/usr/bin/env node
// The early mail for a wallet running low (src/funding-notice.js), offline:
// one mail per wallet per low-soon stretch, one across containers, a failed
// send tried again, nothing sent off our own site or with no mail provider,
// and /api/gateway-status starts it without waiting for it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.log(`FAIL - ${m}`); } };
for (const k of ["EMAIL_FROM", "ZEPTOMAIL_TOKEN", "RESEND_API_KEY", "BASE_URL", "FUNDING_RUNWAY_DAYS"]) delete process.env[k];
const { noteFundingReading, __resetFundingRunwayForTest } = await import("../src/funding-runway.js");
const { sendFundingNotice, fundingNoticeMail, __resetFundingNoticeForTest, FUNDING_NOTICE_CHECK_MS } = await import("../src/funding-notice.js");
const { SKIP_UPDATE } = await import("../src/json-document.js");

const H = 3_600_000, NOW = Date.UTC(2026, 11, 20, 12);
const drain = (key, at, from, perHour = 0.25) => { for (let i = 0; i <= 24; i++) noteFundingReading(key, from - perHour * i, 2, { now: at - (24 - i) * H }); };
const store = () => { const st = { body: null, doc: () => ({ async update(m) { const next = m(structuredClone(st.body)); if (next !== SKIP_UPDATE) st.body = next; return { ok: true, body: st.body }; } }) }; return st; };
const mails = [];
let up = true;
const deps = (st) => ({ enabled: () => true, send: async (m) => { if (up) mails.push(m); return up; }, doc: st.doc });

{
  const st = store();
  __resetFundingRunwayForTest(); __resetFundingNoticeForTest(deps(st));
  noteFundingReading("solana", 500, 2, { now: NOW });
  drain("base", NOW, 16); // 10 left, 6 a day, line 2: 1.3 days
  const sent = await sendFundingNotice({ now: NOW });
  ok(sent.join() === "base" && mails.length === 1 && mails[0].subject === "Agent402 wallet running low: base", `a wallet that turns low-soon is mailed, a steady one is not (${sent.join()})`);
  ok(/Wallet "base": balance 10 USD\. At the current spend of 6 USD a day it reaches its low mark of 2 USD\. Days left before then: about 1\.3\./.test(mails[0].text), `the mail names the wallet, its balance, line and days left (${mails[0].text.split("\n")[0]})`);
  ok((await sendFundingNotice({ now: NOW + 60_000 })).length === 0 && (await sendFundingNotice({ now: NOW + FUNDING_NOTICE_CHECK_MS })).length === 0 && mails.length === 1, "no second mail while it stays low-soon");
  __resetFundingNoticeForTest(deps(st));
  ok((await sendFundingNotice({ now: NOW + 2 * FUNDING_NOTICE_CHECK_MS })).length === 0, "nor from another container or after a restart: the mark is shared");
  // Topped up well past the line: ok, so the next low stretch mails again.
  noteFundingReading("base", 400, 2, { now: NOW + H });
  await sendFundingNotice({ now: NOW + H });
  ok(Object.keys(st.body.mailed).length === 0, "a recovered wallet loses its mark");
  const later = NOW + 48 * H;
  drain("base", later, 16);
  ok((await sendFundingNotice({ now: later })).join() === "base" && mails.length === 2, "and is mailed again the next time it runs low");
}
{
  const st = store();
  __resetFundingRunwayForTest(); __resetFundingNoticeForTest(deps(st));
  drain("tempo", NOW, 16);
  up = false;
  const warn = console.warn; console.warn = () => {};
  const a = await sendFundingNotice({ now: NOW });
  console.warn = warn; up = true;
  const b = await sendFundingNotice({ now: NOW + FUNDING_NOTICE_CHECK_MS });
  ok(a.length === 0 && b.join() === "tempo", "a send that failed is tried again at the next look");
}
{
  const st = store(); let sends = 0;
  __resetFundingRunwayForTest(); drain("base", NOW, 16);
  __resetFundingNoticeForTest({ doc: st.doc, send: async () => { sends++; return true; } });
  ok((await sendFundingNotice({ now: NOW })).length === 0 && sends === 0, "with no mail provider nothing is sent");
  process.env.EMAIL_FROM = "a@b.example"; process.env.RESEND_API_KEY = "x"; process.env.BASE_URL = "https://someone.example";
  ok((await sendFundingNotice({ now: NOW })).length === 0 && sends === 0, "a self-hosted copy never mails our mailbox");
  process.env.BASE_URL = "https://agent402.tools";
  ok((await sendFundingNotice({ now: NOW })).join() === "base" && sends === 1, "control: our own site with a provider does");
  __resetFundingNoticeForTest({ enabled: () => true, send: async () => { sends++; return true; }, doc: () => ({ update: async () => ({ ok: false }) }) });
  ok((await sendFundingNotice({ now: NOW })).length === 0 && sends === 1, "a store that does not answer sends nothing rather than a mail a minute");
}
ok(!/<script>/i.test(fundingNoticeMail([{ key: "<script>", balance: 1, line: 1, unit: "USD", daysLeft: 1, spendPerDay: 1 }]).html), "the html is escaped");
ok(/app\.get\("\/api\/gateway-status"[\s\S]{0,600}\n {2}void sendFundingNotice\(\);/.test(serverSource()), "a read of /api/gateway-status starts the look and does not wait for it");

console.log(`\ntest-funding-notice: ${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
