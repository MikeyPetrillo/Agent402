// Monitor scheduler test - offline, stubbed report pipeline / probes /
// EDGAR / email, injected clock. Proves the cost + delivery invariants:
//   - first sight = welcome report + email; a quiet domain is re-probed FREE
//     daily and never regenerated; the 30-day full re-run fires on schedule;
//   - a fingerprint change triggers a full re-run with the diff in the email,
//     bounded by the 12h anti-flap gap (alert-only, no paid re-run inside it);
//   - a TLS certificate inside the alert window alerts ONCE per certificate;
//   - fund: manager resolved once, latest 13F accession polled cheaply, a NEW
//     accession = one full report + "filing" email, the same accession = nothing;
//     the accession only advances after a SUCCESSFUL report;
//   - failure = backoff, no email, retried later; per-tick paid cap defers;
//   - canceled subs are not processed; reports are served by id; the shared
//     lock makes a second owner skip; state persists across instances.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createMonitorScheduler, describeDomainChanges, DOMAIN_CHECK_MS, DOMAIN_FULL_MS, MIN_FULL_GAP_MS, MAX_FULL_PER_TICK, LOCK_STALE_MS, MAX_FULL_PER_SUB_30D } from "../src/monitor-scheduler.js";
import { MONITOR_PRODUCTS } from "../src/stripe-subscriptions.js";
import { rmSync } from "node:fs";
import { join } from "node:path";

const STORE = join("/tmp", `test-monitors-${process.pid}.json`);
try { rmSync(STORE); } catch { /* first run */ }

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? "ok" : "NOT OK") + " - " + m); };
const HOUR = 3600_000, DAY = 24 * HOUR;

// --- stubs -----------------------------------------------------------------
let clock = Date.parse("2026-09-01T12:00:00Z");
const now = () => clock;
const active = new Map(); // subId -> rec
const subs = { listActive: () => [...active.values()].filter((r) => r.status === "active"), get: (id) => active.get(id) || null };

const calls = { generate: [], probe: [], filing: [], resolve: [], mail: [] };
let generateFail = false;
const generate = async (kind, slug, input) => {
  calls.generate.push({ kind, slug, input });
  if (generateFail) throw new Error("upstream 502 (not charged)");
  return { report: `# Report ${kind} ${JSON.stringify(input)}\n\nbody`, title: `T:${kind}`, sources: [{ title: "s", url: "https://x" }], tables: [] };
};
let signals = { grade: "B", composite: 82, assessed: ["email auth", "security headers", "TLS"], spf: "present:~all:valid=true", dmarc: "p=none:pct=100:valid=true", dkim: ["s1:2048"], mx: 2, headers: ["strict-transport-security"], tls_issuer: "R3", tls_valid_to: "2026-12-01", tls_days_remaining: 90 };
const fpOf = (s) => { const { tls_days_remaining: _d, tls_issuer: _i, tls_valid_to: _v, ...rest } = s; return JSON.stringify(rest); };
let probeFail = false;
const probeDomain = async (domain) => { calls.probe.push(domain); if (probeFail) throw new Error("all probes failed"); return { domain, signals: { ...signals }, fingerprint: fpOf(signals) }; };
const normDomain = (t) => { const d = String(t).toLowerCase(); if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw new Error("bad domain"); return d; };
let accession = "0001-26-000001";
const latestFiling = async ({ cik }) => { calls.filing.push(cik); return { cik, managerName: "FUND X", accessionNumber: accession, filedDate: "2026-08-14", reportDate: "2026-06-30" }; };
const resolveManager = async (a) => { calls.resolve.push(a); return { cik: "0001067983", name: "FUND X" }; };
const notify = async (m) => { calls.mail.push(m); return true; };
let recallItems = [{ recallNumber: "D-1", firm: "Acme", classification: "Class II", product: "Losartan", reason: "impurity", recallInitiated: "2026-08-01" }];
const probeRecalls = async (q) => { calls.recalls = (calls.recalls || 0) + 1; return { query: q, items: recallItems, ids: recallItems.map((x) => x.recallNumber).sort(), fingerprint: "" }; };
let ipoRows = [{ stage: "priced", name: "Newco", accessionNumber: "A-1" }];
const probeIpos = async () => { calls.ipos = (calls.ipos || 0) + 1; return { rows: ipoRows, ids: ipoRows.map((r) => r.accessionNumber) }; };
let form4 = [{ accessionNumber: "F-1", filedDate: "2026-08-01", displayNames: ["COOK TIM (CIK 1)"] }];
const probeInsiderFilings = async () => { calls.form4 = (calls.form4 || 0) + 1; return { filings: form4, ids: form4.map((f) => f.accessionNumber).sort() }; };

const mk = (opts = {}) => createMonitorScheduler({ subs, generate, probeDomain, normDomain, latestFiling, resolveManager, notify, probeRecalls, probeIpos, probeInsiderFilings, baseUrl: "https://agent402.tools", storePath: STORE, now, ownerId: "A", log: () => {}, sleep: async () => {}, manageUrlFor: (id) => `https://agent402.tools/monitors/manage?report=${id}&k=TOKEN`, ...opts });
let sch = mk();

ok(Object.values(MONITOR_PRODUCTS).every((p) => p.slug && p.kind), "every monitor product names the report slug it runs");

// --- domain: welcome ---------------------------------------------------------
active.set("sub_d", { subId: "sub_d", status: "active", product: "domain-monitor", target: "Example.com", email: "d@x.com", customer: "cus_d" });
let r = await sch.tick();
ok(r.full === 1 && calls.generate.length === 1 && calls.generate[0].slug === "domain-audit" && calls.generate[0].input === "Example.com", "first sight: one full domain report via the domain-audit slug");
ok(calls.mail.length === 1 && calls.mail[0].reason === "welcome" && /\/m\/[A-Za-z0-9_-]{10,}$/.test(calls.mail[0].reportUrl) && calls.mail[0].to === "d@x.com", "welcome email carries a /m/<id> report link");
const welcomeId = calls.mail[0].reportUrl.split("/m/")[1];
const view = sch.reportView(welcomeId);
ok(view && view.status === "done" && view.kind === "domain" && view.monitor.reason === "welcome" && !JSON.stringify(view).includes("manage"), "the report is served by id with monitor context and NO portal bearer in the JSON");
ok(calls.mail[0].manageUrl === `https://agent402.tools/monitors/manage?report=${welcomeId}&k=TOKEN`, "the keyed manage link rides only in the email");
ok(calls.mail[0].priceCents === MONITOR_PRODUCTS["domain-monitor"].price && calls.mail[0].priceCents > 0, "the welcome email is handed the product's monthly price, so it can state the renewal terms");
ok(sch.subIdOfReport(welcomeId) === "sub_d" && sch.reportView("nope") === null, "report id resolves to its subscription; unknown id is null");


// --- domain: quiet day = free probe, no regen ----------------------------------
clock += DOMAIN_CHECK_MS + 1;
r = await sch.tick();
ok(r.checked === 1 && r.full === 0 && calls.generate.length === 1 && calls.probe.length === 2, "a day later: free re-probe, no paid regeneration on an unchanged fingerprint");
clock += HOUR;
r = await sch.tick();
ok(r.skip === 1 && calls.probe.length === 2, "inside the check interval: nothing probed");

// --- domain: change -> full re-run + diff email ---------------------------------
signals = { ...signals, dmarc: "p=reject:pct=100:valid=true", grade: "A", composite: 91 };
clock += DOMAIN_CHECK_MS;
r = await sch.tick();
ok(r.full === 1 && calls.generate.length === 2, "a fingerprint change triggers a paid full re-run");
let m = calls.mail[calls.mail.length - 1];
ok(m.reason === "change" && m.changes.some((c) => /DMARC/.test(c)) && m.changes.some((c) => /grade B.*-> A/.test(c)), "the change email lists what changed (DMARC + grade)");

// --- domain: flap inside the 12h gap -> alert only, no paid re-run -----------------
// The change full ran just now; 1h later another change must NOT buy a re-run.
signals = { ...signals, headers: [] };
clock += HOUR;
r = await sch.tick({ force: true, subId: "sub_d" });
ok(r.alert === 1 && r.full === 0 && calls.generate.length === 2, "a change inside the anti-flap gap is an ALERT (no paid re-run)");
m = calls.mail[calls.mail.length - 1];
ok(m.reason === "change" && /removed strict-transport-security/.test(m.changes.join(" ")), "the alert-only email still says what changed");
// A paid re-run that FAILS after a detected change keeps the old baseline so the
// retry re-detects the change (and the retry is due after the backoff, not a day).
clock += MIN_FULL_GAP_MS + DOMAIN_CHECK_MS;
signals = { ...signals, mx: 5 };
generateFail = true;
r = await sch.tick();
ok(r.error === 1 && calls.generate.length === 3, "a failing paid re-run after a change is an error");
generateFail = false; clock += HOUR + 1;
r = await sch.tick();
m = calls.mail[calls.mail.length - 1];
ok(r.full === 1 && m.reason === "change" && /MX records: 2 -> 5/.test(m.changes.join(" ")), "the retry (after the 1h backoff) re-detects the change and delivers it");

// --- domain: TLS expiring alerts once per certificate ----------------------------
// Wait out the gap + check interval so the full can run; keep fingerprint stable.
clock += MIN_FULL_GAP_MS + DOMAIN_CHECK_MS;
signals = { ...signals, tls_days_remaining: 10 };
r = await sch.tick();
ok(r.full === 1, "a certificate inside the alert window triggers a full re-run (gap satisfied)");
m = calls.mail[calls.mail.length - 1];
ok(m.reason === "tls-expiring" && /expires in 10 days/.test(m.changes[0]), "the TLS-expiry email names the days remaining");
clock += DOMAIN_CHECK_MS;
signals = { ...signals, tls_days_remaining: 9 };
const before = calls.mail.length;
r = await sch.tick();
ok(r.checked === 1 && calls.mail.length === before, "the same expiring certificate does not alert again the next day");
signals = { ...signals, tls_days_remaining: 89, tls_valid_to: "2027-03-01" };
clock += DOMAIN_CHECK_MS;
const mailsBeforeRenew = calls.mail.length;
r = await sch.tick();
ok(r.checked === 1 && calls.mail.length === mailsBeforeRenew, "a certificate RENEWAL alone is not a paid change (CDN rotation is noise) but re-arms the expiry alert");
signals = { ...signals, tls_days_remaining: 7 };
clock += DOMAIN_CHECK_MS;
r = await sch.tick();
m = calls.mail[calls.mail.length - 1];
ok(m.reason === "tls-expiring" && /expires in 7 days/.test(m.changes[0]), "...so the NEW certificate nearing expiry alerts again");
signals = { ...signals, tls_days_remaining: 80, tls_valid_to: "2027-06-01" };

// --- domain: 30-day scheduled full --------------------------------------------------
clock += DOMAIN_FULL_MS + 1;
r = await sch.tick();
m = calls.mail[calls.mail.length - 1];
ok(r.full === 1 && m.reason === "scheduled", "30 days after the last full report: a scheduled re-run + email");

// --- domain: probe failure = backoff, no email; recovers later ---------------------
probeFail = true; clock += DOMAIN_CHECK_MS;
const mails = calls.mail.length;
r = await sch.tick();
ok(r.error === 1 && calls.mail.length === mails, "a failed probe is an error with no email");
clock += 10 * 60_000;
r = await sch.tick();
ok(r.skip === 1, "backoff: not retried 10 minutes later");
probeFail = false; clock += HOUR;
r = await sch.tick();
ok(r.checked === 1 && sch.status().subs[0].failures === 0, "after the backoff it retries and a success clears the failure count");

// --- fund ----------------------------------------------------------------------------
active.set("sub_f", { subId: "sub_f", status: "active", product: "fund-monitor", target: "Berkshire Hathaway", email: "f@x.com", customer: "cus_f" });
clock += HOUR;
r = await sch.tick();
const fg = calls.generate.filter((g) => g.kind === "fund");
ok(fg.length === 1 && fg[0].slug === "fund-report" && fg[0].input.cik === "0001067983" && calls.resolve.length === 1, "fund first sight: manager resolved ONCE, full report run with the pinned CIK");
m = calls.mail[calls.mail.length - 1];
ok(m.reason === "welcome" && m.to === "f@x.com", "fund welcome email sent");
clock += DAY + 1;
r = await sch.tick();
ok(calls.generate.filter((g) => g.kind === "fund").length === 1 && calls.filing.length === 2 && calls.resolve.length === 1, "same accession a day later: cheap filing check only, no report, no re-resolve");
accession = "0001-26-000002"; clock += DAY + 1;
generateFail = true;
r = await sch.tick();
ok(calls.generate.filter((g) => g.kind === "fund").length === 2 && sch.status().subs.find((s) => s.subId === "sub_f").accession === "0001-26-000001", "a new accession triggers a report; on failure the accession does NOT advance (retry later)");
generateFail = false; clock += HOUR + 1;
r = await sch.tick();
const fs = sch.status().subs.find((s) => s.subId === "sub_f");
m = calls.mail[calls.mail.length - 1];
ok(fs.accession === "0001-26-000002" && m.reason === "filing" && /0001-26-000002/.test(m.changes[0]), "the retry succeeds, the accession advances, the 'filing' email names it");

// --- cancel stops processing ----------------------------------------------------------
active.get("sub_f").status = "canceled";
clock += DAY + 1; accession = "0001-26-000003";
r = await sch.tick();
ok(calls.generate.filter((g) => g.kind === "fund").length === 3 && r.active === 1, "a canceled subscription is not processed");

// --- per-tick paid cap defers ---------------------------------------------------------
for (let i = 0; i < MAX_FULL_PER_TICK + 3; i++) active.set(`sub_b${i}`, { subId: `sub_b${i}`, status: "active", product: "domain-monitor", target: `d${i}.example.com`, email: null });
const g0 = calls.generate.length;
r = await sch.tick();
ok(calls.generate.length - g0 === MAX_FULL_PER_TICK && r.deferred >= 3, `at most ${MAX_FULL_PER_TICK} paid reports per tick; the rest are deferred`);
r = await sch.tick();
ok(calls.generate.length - g0 === MAX_FULL_PER_TICK + 3, "the deferred welcome reports run on the next tick");
for (let i = 0; i < MAX_FULL_PER_TICK + 3; i++) active.delete(`sub_b${i}`);

// --- invalid target never loops -------------------------------------------------------
active.set("sub_bad", { subId: "sub_bad", status: "active", product: "domain-monitor", target: "not a domain", email: "b@x.com" });
const gb = calls.generate.length, mb = calls.mail.length;
await sch.tick();
ok(calls.generate.length === gb && calls.mail.length === mb && sch.status().subs.find((s) => s.subId === "sub_bad").nextAttemptAt, "an invalid target is skipped (no report, no email) and parked");
active.delete("sub_bad");

// --- Stripe status re-verified before a PAID run ------------------------------------------
active.set("sub_s", { subId: "sub_s", status: "active", product: "domain-monitor", target: "s.example.com", email: "s@x.com" });
const statusSch = mk({ refreshStatus: async () => "canceled" });
const gS = calls.generate.length, mS = calls.mail.length;
r = await statusSch.tick({ force: true, subId: "sub_s" });
ok(calls.generate.length === gS && calls.mail.length === mS && r.full === 0, "a sub Stripe now reports canceled gets NO paid run and no email even though the local store says active");
const statusSch2 = mk({ refreshStatus: async () => null });
r = await statusSch2.tick({ force: true, subId: "sub_s" });
ok(calls.generate.length === gS + 1, "an unreadable Stripe status proceeds on the stored status (fail-open for delivery, the stored status is still verified-paid)");
active.delete("sub_s");

// --- per-sub 30-day paid cap -------------------------------------------------------------------
active.set("sub_c", { subId: "sub_c", status: "active", product: "domain-monitor", target: "c.example.com", email: "c@x.com" });
let capSignals = { ...signals };
const capProbe = async (d) => ({ domain: d, signals: { ...capSignals }, fingerprint: fpOf(capSignals) });
const capSch = mk({ probeDomain: capProbe });
await capSch.tick({ force: true, subId: "sub_c" }); // welcome
let fulls = 1;
for (let i = 0; i < 12; i++) {
  clock += MIN_FULL_GAP_MS + 1;
  capSignals = { ...capSignals, mx: 10 + i };
  const rr = await capSch.tick({ force: true, subId: "sub_c" });
  fulls += rr.full || 0;
}
const capRow = capSch.status().subs.find((x) => x.subId === "sub_c");
ok(fulls === MAX_FULL_PER_SUB_30D && capRow.capReached === true && capRow.fullsLast30d === MAX_FULL_PER_SUB_30D, `a flapping target is capped at ${MAX_FULL_PER_SUB_30D} paid runs per 30 days; further changes are alert-only`);
active.delete("sub_c");

// The cap holds when alert-only runs outnumber paid ones: the run log is kept
// by age, so no paid run inside the window is pushed out of the count. A
// target that changes at every check, checked every 13 hours for 61 days.
{
  active.set("sub_c2", { subId: "sub_c2", status: "active", product: "domain-monitor", target: "c2.example.com", email: null });
  let k = 0;
  const paidAt = [];
  const flapSch = mk({ probeDomain: async (dm) => { const s = { ...signals, mx: 100 + (++k) }; return { domain: dm, signals: s, fingerprint: fpOf(s) }; }, generate: async (kind) => { paidAt.push(clock); return { report: `r ${kind}` }; } });
  const start = clock;
  for (let h = 0; h < 61 * 24; h += 13) { clock = start + h * HOUR; await flapSch.tick({ force: true, subId: "sub_c2" }); }
  let worst = 0;
  for (const t of paidAt) worst = Math.max(worst, paidAt.filter((x) => x > t - 30 * DAY && x <= t).length);
  const runs = flapSch._store().subs.sub_c2.runs;
  ok(worst <= MAX_FULL_PER_SUB_30D && paidAt.length > MAX_FULL_PER_SUB_30D, `alert-heavy target: at most ${MAX_FULL_PER_SUB_30D} paid runs in any 30 days (worst ${worst}, ${paidAt.length} over 61 days)`);
  ok(runs.length > 24 && runs.every((x) => Date.parse(x.at) >= clock - 31 * DAY), `the run log is trimmed by age, not count (${runs.length} kept, none older than 31 days)`);
  active.delete("sub_c2");
}

// A subscription record without its own id is never run: such records would
// share one state entry, so one would be served and the rest billed for
// nothing. The tick skips them, says so loudly, and runs the rest.
{
  const logs = [];
  const noIdSch = mk({ log: (s) => logs.push(s) });
  const g0 = calls.generate.length;
  active.set("noid_1", { status: "active", product: "domain-monitor", target: "n1.example.com", email: "n1@x.com" });
  active.set("noid_2", { subId: undefined, status: "active", product: "domain-monitor", target: "n2.example.com", email: "n2@x.com" });
  active.set("sub_ok", { subId: "sub_ok", status: "active", product: "domain-monitor", target: "ok.example.com", email: "ok@x.com" });
  const rr = await noIdSch.tick();
  const st = noIdSch._store().subs;
  ok(!Object.hasOwn(st, "undefined") && !Object.hasOwn(st, "null"), "no scheduler state is keyed by a missing id");
  const ran = calls.generate.slice(g0).map((x) => x.input);
  ok(ran.some((x) => x === "ok.example.com") && !ran.some((x) => /^n[12]\./.test(x)) && rr.noId === 2, `records without an id are not run; the one with an id is (${rr.noId} skipped; ran ${ran.join(", ")})`);
  ok(logs.some((l) => /ALERT: 2 active subscription record\(s\) without a subscription id/.test(l)), "the skip is logged as an alert");
  ok(noIdSch.status().withoutId === 2, "the status view counts them");
  active.delete("noid_1"); active.delete("noid_2"); active.delete("sub_ok");
}

// End to end: two subscriptions recorded by the webhook alone (no thanks
// page) are each served under their own id in one tick.
{
  const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
  const SP = join("/tmp", `test-monitors-subs-${process.pid}.json`);
  const RP = join("/tmp", `test-monitors-runs-${process.pid}.json`);
  for (const f of [SP, RP]) { try { rmSync(f); } catch { /* first run */ } }
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  const ws = createStripeSubscriptions({ stripe: { subscriptions: { retrieve: async (id) => ({ id, status: "active" }) }, webhooks: { constructEvent: (b) => JSON.parse(b.toString()) } }, baseUrl: "https://agent402.tools", storePath: SP });
  for (const [id, t] of [["sub_wa", "wa.example.com"], ["sub_wb", "wb.example.com"]]) {
    await ws.handleWebhook(Buffer.from(JSON.stringify({ id: `evt_${id}`, type: "checkout.session.completed", data: { object: { mode: "subscription", subscription: id, customer: `cus_${id}`, customer_details: { email: `${id}@x.com` }, metadata: { product: "domain-monitor", target: t } } } })), "sig");
  }
  const g0 = calls.generate.length;
  const wsch = mk({ subs: ws, storePath: RP, refreshStatus: ws.refreshStatus });
  const rr = await wsch.tick();
  const inputs = calls.generate.slice(g0).map((x) => x.input).sort();
  ok(rr.full === 2 && inputs.join() === "wa.example.com,wb.example.com" && Object.keys(wsch._store().subs).sort().join() === "sub_wa,sub_wb", `webhook-only subscriptions each get their welcome report under their own id (${inputs.join(", ")})`);
  for (const f of [SP, RP, SP + ".webhooks.json"]) { try { rmSync(f); } catch { /* ignore */ } }
}

// --- the rail's cancel path and a promotion's prices ride to every email -------
{
  const P = join("/tmp", `test-monitors-billing-${process.pid}.json`);
  try { rmSync(P); } catch { /* first run */ }
  const bsch = mk({ storePath: P, billingFor: (subId) => (subId === "sub_mw" ? { rail: "mpp", manageUrl: "https://agent402.tools/api/mpp/monitors/sub_mw?token=T", cancelUrl: "https://agent402.tools/api/mpp/monitors/sub_mw/cancel?token=T" } : { rail: "card" }) });
  active.set("sub_mw", { subId: "sub_mw", status: "active", product: "domain-monitor", target: "mw.example.com", email: "mw@x.com" });
  active.set("sub_pc", { subId: "sub_pc", status: "active", product: "domain-monitor", target: "pc.example.com", email: "pc@x.com", firstPeriodCents: 250, renewalCents: 500, signedReceipts: [{ receipt: "aa.bb.c1", statement: "{\"period\":\"in_1\"}", settlement: "in_1" }, { receipt: "aa.bb.c2", statement: "{\"period\":\"in_2\"}", settlement: "in_2" }] });
  const m0 = calls.mail.length;
  await bsch.tick({ force: true, subId: "sub_mw" });
  await bsch.tick({ force: true, subId: "sub_pc" });
  const mw = calls.mail.slice(m0).find((x) => x.to === "mw@x.com");
  const pc = calls.mail.slice(m0).find((x) => x.to === "pc@x.com");
  ok(mw && mw.rail === "mpp" && mw.cancelUrl.endsWith("/cancel?token=T") && mw.manageUrl === "https://agent402.tools/api/mpp/monitors/sub_mw?token=T", "a wallet subscriber's welcome email is handed its rail, its status link and its cancel endpoint");
  ok(pc && pc.rail === "card" && pc.firstPeriodCents === 250 && pc.renewalCents === 500 && /\/monitors\/manage\?report=/.test(pc.manageUrl), "a card subscriber's welcome email is handed the first-period and renewal prices read at checkout, and the keyed manage link");
  ok(pc.signedReceipt?.receipt === "aa.bb.c2" && pc.signedReceipt.statement === "{\"period\":\"in_2\"}" && !("signedReceipt" in mw), "the latest paid period's signed receipt rides to the email with its statement; a subscription with none gets none");
  active.delete("sub_mw"); active.delete("sub_pc");
  try { rmSync(P); } catch { /* ignore */ }
}

// --- failure notice (once): at the welcome run's first failure, else at the fifth in a row -------
active.set("sub_p", { subId: "sub_p", status: "active", product: "fund-monitor", target: "Nonexistent Fund", email: "p@x.com" });
const failSch = mk({ resolveManager: async () => { const e = new Error("Could not confidently resolve"); e.statusCode = 404; throw e; } });
const mP = calls.mail.length;
clock += DAY + 1; await failSch.tick({ force: true, subId: "sub_p" });
const firstMails = calls.mail.slice(mP).filter((x) => x.reason === "problem");
ok(firstMails.length === 1 && firstMails[0].to === "p@x.com" && /Could not confidently resolve/.test(firstMails[0].changes[0]), "a welcome run that fails tells the subscriber at its FIRST failure (with the manage link): the thanks page promised a first report within minutes");
for (let i = 0; i < 6; i++) { clock += DAY + 1; await failSch.tick({ force: true, subId: "sub_p" }); }
const pMails = calls.mail.slice(mP).filter((x) => x.reason === "problem");
ok(pMails.length === 1, "...and is told ONCE, not every day");
ok(firstMails[0].withTerms === true && firstMails[0].priceCents === MONITOR_PRODUCTS["fund-monitor"].price && firstMails[0].manageUrl === "https://agent402.tools/monitors#manage", "the first-run failure notice carries the renewal terms, the price and the page that emails a manage link (no report has been delivered yet)");
active.delete("sub_p");
// A monitor whose welcome report was delivered is told at the fifth failure in a row, once.
active.set("sub_w", { subId: "sub_w", status: "active", product: "domain-monitor", target: "w.example.com", email: "w@x.com" });
const laterSch = mk();
clock += HOUR; await laterSch.tick({ force: true, subId: "sub_w" });
const mW = calls.mail.length;
ok(calls.mail[mW - 1].reason === "welcome" && calls.mail[mW - 1].to === "w@x.com", "its welcome report was delivered");
probeFail = true;
for (let i = 0; i < 4; i++) { clock += DAY + 1; await laterSch.tick({ force: true, subId: "sub_w" }); }
ok(calls.mail.slice(mW).filter((x) => x.reason === "problem").length === 0, "four failures after a delivered report send no notice (the backoff retries quietly)");
clock += DAY + 1; await laterSch.tick({ force: true, subId: "sub_w" });
clock += DAY + 1; await laterSch.tick({ force: true, subId: "sub_w" });
const wMails = calls.mail.slice(mW).filter((x) => x.reason === "problem");
ok(wMails.length === 1 && wMails[0].to === "w@x.com", "the fifth consecutive failure tells the subscriber once");
ok(!wMails[0].withTerms, "control: a failure notice after a delivered report does not repeat the purchase terms");
probeFail = false;
active.delete("sub_w");

// --- recall watch: welcome, free daily probe, paid run only on a NEW recall number ------------
active.set("sub_r", { subId: "sub_r", status: "active", product: "recall-monitor", target: "losartan", email: "r@x.com" });
clock += HOUR;
r = await sch.tick({ force: true, subId: "sub_r" });
let rg = calls.generate.filter((g) => g.kind === "recall");
ok(r.full === 1 && rg.length === 1 && rg[0].slug === "recall-report" && rg[0].input.query === "losartan" && rg[0].input.allowEmpty === true, "recall first sight: welcome report via recall-report (allowEmpty for a quiet term)");
ok(calls.mail[calls.mail.length - 1].reason === "welcome", "recall welcome email");
clock += DAY + 1; const rc = calls.recalls;
r = await sch.tick({ force: true, subId: "sub_r" });
ok(calls.recalls === rc + 1 && calls.generate.filter((g) => g.kind === "recall").length === 1, "a day later with the same recall numbers: free probe only, no paid run");
recallItems = [...recallItems, { recallNumber: "D-2", firm: "Beta Pharma", classification: "Class I", product: "Losartan 50mg", reason: "NDMA above limit", recallInitiated: "2026-09-10" }];
clock += DAY + 1;
r = await sch.tick({ force: true, subId: "sub_r" });
m = calls.mail[calls.mail.length - 1];
ok(r.full === 1 && m.reason === "recall" && /Beta Pharma/.test(m.changes[0]) && /Class I/.test(m.changes[0]), "a NEW recall number triggers a paid re-run + a 'recall' email naming the new record");
active.delete("sub_r");

// --- ipo watch: weekly deterministic digest, no email on an empty week ------------------------
active.set("sub_i", { subId: "sub_i", status: "active", product: "ipo-monitor", target: "all", email: "i@x.com" });
clock += HOUR;
r = await sch.tick({ force: true, subId: "sub_i" });
const ig = calls.generate.filter((g) => g.kind === "ipo");
ok(r.full === 1 && ig.length === 1 && ig[0].slug === "ipo-report" && ig[0].input.days === 7 && ig[0].input.keyword === "", "ipo first sight: welcome digest for the whole market (keyword '' for target 'all')");
clock += DAY; r = await sch.tick({ subId: "sub_i" });
ok(r.skip === 1 && calls.generate.filter((g) => g.kind === "ipo").length === 1, "inside the week: nothing runs");
ipoRows = []; clock += 7 * DAY;
const mi = calls.mail.length;
r = await sch.tick({ subId: "sub_i" });
ok(r.checked === 1 && calls.mail.length === mi, "an empty week: checked, no digest, no email");
ipoRows = [{ stage: "registration", name: "Later Inc", accessionNumber: "A-2" }]; clock += 7 * DAY;
r = await sch.tick({ subId: "sub_i" });
m = calls.mail[calls.mail.length - 1];
ok(r.full === 1 && m.reason === "digest" && /1 new registration/.test(m.changes[0]), "a week with filings: digest run + 'digest' email with the counts");

// --- research watch: the product IS the weekly re-run (no cheap probe) ------------------------
active.set("sub_q", { subId: "sub_q", status: "active", product: "research-monitor", target: "Which US airlines hedge jet fuel and how?", email: "q@x.com" });
clock += HOUR;
r = await sch.tick({ force: true, subId: "sub_q" });
let qg = calls.generate.filter((g) => g.kind === "research");
m = calls.mail[calls.mail.length - 1];
ok(r.full === 1 && qg.length === 1 && qg[0].slug === "research" && qg[0].input === "Which US airlines hedge jet fuel and how?" && m.reason === "welcome", "research first sight: welcome run with the question as the input");
clock += 3 * DAY; r = await sch.tick({ subId: "sub_q" });
ok(r.skip === 1 && calls.generate.filter((g) => g.kind === "research").length === 1, "inside the week: nothing runs, nothing is emailed");
clock += 5 * DAY; r = await sch.tick({ subId: "sub_q" });
m = calls.mail[calls.mail.length - 1];
ok(r.full === 1 && calls.generate.filter((g) => g.kind === "research").length === 2 && m.reason === "scheduled" && /Weekly re-run/.test(m.changes[0]), "a week later: a fresh paid run + 'scheduled' email");
for (let w = 0; w < 2; w++) { clock += 7 * DAY; await sch.tick({ subId: "sub_q" }); }
const qBefore = calls.generate.filter((g) => g.kind === "research").length;
clock += 7 * DAY; r = await sch.tick({ subId: "sub_q" });
ok(qBefore === 4 && r.checked === 1 && calls.generate.filter((g) => g.kind === "research").length === 4, "the 30-day cap holds a 5th weekly run (checked, not full) until old runs age out");

active.delete("sub_i");

// --- insider watch: welcome, daily free probe, paid run only on a NEW Form 4 accession ----------
active.set("sub_n", { subId: "sub_n", status: "active", product: "insider-monitor", target: "AAPL", email: "n@x.com" });
clock += HOUR;
r = await sch.tick({ force: true, subId: "sub_n" });
const ng = calls.generate.filter((g) => g.kind === "insider");
ok(r.full === 1 && ng.length === 1 && ng[0].slug === "insider-report" && ng[0].input.ticker === "AAPL", "insider first sight: welcome report via insider-report");
clock += DAY + 1; r = await sch.tick({ force: true, subId: "sub_n" });
ok(calls.generate.filter((g) => g.kind === "insider").length === 1, "same Form 4 set a day later: probe only");
form4 = [...form4, { accessionNumber: "F-2", filedDate: "2026-09-12", displayNames: ["LEVINSON ART (CIK 2)"] }]; clock += DAY + 1;
r = await sch.tick({ force: true, subId: "sub_n" });
m = calls.mail[calls.mail.length - 1];
ok(r.full === 1 && m.reason === "filing" && /LEVINSON ART/.test(m.changes[0]), "a NEW Form 4 accession triggers a paid re-run + 'filing' email naming the filer");
active.delete("sub_n");

// --- lock: a second owner skips while held; stale lock is reclaimed --------------------
const other = mk({ ownerId: "B" });
// Simulate A holding the lock: write it directly via a tick that is interrupted is hard; instead set the lock in the file.
import("node:fs").then(() => {});
{
  const fs = await import("node:fs");
  const j = JSON.parse(fs.readFileSync(STORE, "utf8"));
  j.lock = { owner: "A", at: clock };
  fs.writeFileSync(STORE, JSON.stringify(j));
  r = await other.tick();
  ok(r.skipped === "locked", "a second replica skips while another holds a fresh lock");
  j.lock = { owner: "A", at: clock - LOCK_STALE_MS - 1 };
  fs.writeFileSync(STORE, JSON.stringify(j));
  r = await other.tick();
  ok(r.skipped !== "locked", "a stale lock is reclaimed");
}

// --- persistence across instances ---------------------------------------------------------
const again = mk({ ownerId: "C" });
ok(again.reportView(welcomeId)?.title === "T:domain" && again.status().subs.find((s) => s.subId === "sub_d")?.lastReportId, "a fresh instance reads reports + per-sub state from the shared store");

// --- describeDomainChanges unit ------------------------------------------------------------
const d = describeDomainChanges({ grade: "B", composite: 80, spf: "present", dmarc: "missing", dkim: [], mx: 1, headers: ["a"], tls_issuer: "X", tls_valid_to: "1" }, { grade: "B", composite: 80, spf: "present", dmarc: "missing", dkim: [], mx: 1, headers: ["a", "b"], tls_issuer: "X", tls_valid_to: "2" });
ok(d.length === 2 && /added b/.test(d[0]) && /renewed/.test(d[1]), "describeDomainChanges reports header additions and renewals, nothing else");
ok(describeDomainChanges(null, { grade: "A" }).length === 0, "no baseline = no changes described");

// --- a free first month (a 100% promotion code) is a trial: notice before the first charge ---
{
  const { buildMonitorEmail } = await import("../src/email.js");
  const store2 = join("/tmp", `test-monitors-trial-${process.pid}.json`);
  try { rmSync(store2); } catch { /* first run */ }
  const t0 = Date.parse("2026-10-01T12:00:00Z");
  let tclock = t0;
  const recs = new Map([
    ["sub_free", { subId: "sub_free", status: "active", product: "domain-monitor", target: "free.example", email: "f@example.com", firstPeriodCents: 0, renewalCents: 500, createdAt: new Date(t0).toISOString(), currentPeriodEnd: Math.floor((t0 + 30 * DAY) / 1000) }],
    ["sub_paid", { subId: "sub_paid", status: "active", product: "domain-monitor", target: "paid.example", email: "p@example.com", createdAt: new Date(t0).toISOString(), currentPeriodEnd: Math.floor((t0 + 30 * DAY) / 1000) }],
  ]);
  const mail = [];
  const s2 = createMonitorScheduler({ subs: { listActive: () => [...recs.values()], get: (id) => recs.get(id) || null }, generate, probeDomain, normDomain, latestFiling, resolveManager, notify: async (m) => { mail.push(m); return true; }, probeRecalls, probeIpos, probeInsiderFilings, baseUrl: "https://agent402.tools", storePath: store2, now: () => tclock, ownerId: "T", log: () => {}, sleep: async () => {} });
  const trial = () => mail.filter((m) => m.reason === "trial-ending");
  tclock = t0 + 20 * DAY; await s2.tick();
  ok(trial().length === 0, "no trial notice ten days before the first charge (outside the seven-day lead)");
  tclock = t0 + 24 * DAY; await s2.tick();
  ok(trial().length === 1 && trial()[0].to === "f@example.com" && trial()[0].renewsOn === "2026-10-31" && trial()[0].priceCents === 500, `a free first month gets one notice six days before the first full charge (${JSON.stringify(trial().map((m) => [m.to, m.renewsOn]))})`);
  tclock = t0 + 25 * DAY; await s2.tick();
  ok(trial().length === 1, "the notice is sent once");
  ok(!mail.some((m) => m.reason === "trial-ending" && m.to === "p@example.com"), "a subscriber who paid the first month gets no trial notice");
  const e = buildMonitorEmail({ ...trial()[0] });
  ok(/free month/i.test(e.subject) && /ends on 2026-10-31/.test(e.text) && /\$5\.00 a month/.test(e.text) && /renews each month until you cancel/i.test(e.text) && /cancel/i.test(e.text), "the notice states the date, the monthly price after the free month and how to cancel");
  try { rmSync(store2); } catch { /* ignore */ }
}

// --- the yearly reminder, the terms notice, and no price change to give notice of ---
{
  const { buildMonitorEmail } = await import("../src/email.js");
  const { readFileSync } = await import("node:fs");
  const store3 = join("/tmp", `test-monitors-notices-${process.pid}.json`);
  try { rmSync(store3); } catch { /* first run */ }
  const t0 = Date.parse("2026-01-10T12:00:00Z");
  let tclock = t0, mailOn = true, termsDay;
  const recs = new Map([
    ["sub_card", { subId: "sub_card", status: "active", product: "domain-monitor", target: "card.example", email: "c@example.com", createdAt: new Date(t0).toISOString() }],
    ["sub_promo", { subId: "sub_promo", status: "active", product: "domain-monitor", target: "promo.example", email: "o@example.com", firstPeriodCents: 100, renewalCents: 700, createdAt: new Date(t0).toISOString() }],
    ["sub_wallet", { subId: "sub_wallet", status: "active", product: "domain-monitor", target: "wallet.example", email: "w@example.com", createdAt: new Date(t0 + 100 * DAY).toISOString() }],
    ["sub_nomail", { subId: "sub_nomail", status: "active", product: "domain-monitor", target: "quiet.example", createdAt: new Date(t0).toISOString() }],
  ]);
  const mail = [];
  const mk3 = (ownerId) => createMonitorScheduler({ subs: { listActive: () => [...recs.values()], get: (id) => recs.get(id) || null }, generate, probeDomain, normDomain, latestFiling, resolveManager, notify: async (m) => { if (!mailOn) return false; mail.push(m); return true; }, probeRecalls, probeIpos, probeInsiderFilings, baseUrl: "https://agent402.tools", storePath: store3, now: () => tclock, ownerId, log: () => {}, sleep: async () => {},
    billingFor: (id) => (id === "sub_wallet" ? { rail: "mpp", manageUrl: "https://agent402.tools/api/mpp/monitors/sub_wallet?token=t", cancelUrl: "https://agent402.tools/api/mpp/monitors/sub_wallet/cancel?token=t" } : null), termsNoticeDate: () => termsDay });
  let s3 = mk3("N1");
  const of = (reason) => mail.filter((m) => m.reason === reason);
  tclock = t0 + 300 * DAY; await s3.tick();
  ok(of("renewal-reminder").length === 0 && of("terms-updated").length === 0, "no yearly reminder in a subscription's first 300 days, and no terms notice while no day is set");
  tclock = t0 + 352 * DAY; mailOn = false; await s3.tick();
  ok(of("renewal-reminder").length === 0, "mail off: the reminder is not recorded as sent");
  mailOn = true; await s3.tick();
  const r1 = of("renewal-reminder");
  ok(r1.length === 2 && r1.some((m) => m.to === "c@example.com" && m.priceCents === 500) && r1.some((m) => m.to === "o@example.com" && m.priceCents === 700), `13 days before the anniversary each year-old subscription gets one reminder at its renewal price, on the tick after mail returns (${JSON.stringify(r1.map((m) => [m.to, m.priceCents]))})`);
  ok(!r1.some((m) => m.to === undefined || m.to === "w@example.com"), "a younger subscription and one with no email get none");
  tclock += DAY; await s3.tick(); tclock += 30 * DAY; await s3.tick();
  s3 = mk3("N2"); await s3.tick();
  ok(of("renewal-reminder").length === 2, "one reminder a year: not again the next day, a month later, or from a fresh instance reading the store");
  tclock = t0 + (365 + 100 - 10) * DAY; await s3.tick();
  ok(of("renewal-reminder").length === 3 && of("renewal-reminder")[2].to === "w@example.com" && of("renewal-reminder")[2].rail === "mpp", "the wallet subscription's reminder follows its own start date");
  tclock = t0 + (2 * 365 - 5) * DAY; await s3.tick();
  ok(of("renewal-reminder").filter((m) => m.to === "c@example.com").length === 2, "the second year's reminder is sent before the second anniversary");
  const e = buildMonitorEmail({ ...r1.find((m) => m.to === "c@example.com") });
  ok(/yearly reminder/i.test(e.subject) && /card\.example/.test(e.text) && /\$5 a month, billed in advance/.test(e.text) && /renews each month until you cancel/i.test(e.text) && /Cancel anytime online/.test(e.text) && /Manage or cancel/.test(e.text) && /no partial refund/.test(e.text), "the reminder names the monitor, the price and period, and how to cancel");
  const ew = buildMonitorEmail({ ...of("renewal-reminder")[2] });
  ok(/POST request to https:\/\/agent402\.tools\/api\/mpp\/monitors\/sub_wallet\/cancel/.test(ew.text), "a wallet subscriber's reminder gives its own cancel endpoint");
  // The terms notice.
  const before = mail.length;
  for (const bad of ["soon", "2027-13-40", "2099-01-01", ""]) { termsDay = bad; await s3.tick(); }
  ok(mail.length === before, "a terms day that is not a calendar day, or is after today, sends nothing");
  termsDay = new Date(t0 + 50 * DAY).toISOString().slice(0, 10); await s3.tick();
  const tn = of("terms-updated");
  ok(tn.length === 2 && tn.every((m) => m.termsDate === termsDay && m.reportUrl === "https://agent402.tools/terms") && !tn.some((m) => m.to === "w@example.com"), `each subscription that began before the day is told once; one that began after it is not (${JSON.stringify(tn.map((m) => m.to))})`);
  await s3.tick(); s3 = mk3("N3"); await s3.tick();
  ok(of("terms-updated").length === 2, "the same day is never sent twice");
  termsDay = new Date(t0 + 400 * DAY).toISOString().slice(0, 10); await s3.tick();
  ok(of("terms-updated").length === 5, "a later day is a new notice, now to all three");
  const et = buildMonitorEmail({ ...tn[0] });
  ok(/terms/i.test(et.subject) && et.text.includes(`changed on ${tn[0].termsDate}`) && /price of your subscription does not change/.test(et.text) && /Read the terms: https:\/\/agent402\.tools\/terms/.test(et.text) && !/Open the report/.test(et.text) && /cancel/i.test(et.text) && /Read the terms →/.test(et.html), "the terms notice names the day, says the price is kept, links the terms and says how to cancel");
  // "The price of an active subscription does not change" (/terms): nothing updates one.
  const subSrc = ["../src/stripe-subscriptions.js", "../src/monitor-scheduler.js", "../src/mpp-subscriptions.js", "../src/mpp-subscribe-route.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
  ok(!/subscriptions\.update\s*\(|subscriptionItems\.|prices\.(create|update)\s*\(/.test(subSrc), "no subscription module updates a live subscription or its price, so there is no price change to give notice of");
  try { rmSync(store3); } catch { /* ignore */ }
}

// A manage link that cannot be made (the signer throws) never costs the
// subscriber the report email: it goes out with the page that emails a link.
{
  const store3 = join("/tmp", `test-monitors-nolink-${process.pid}.json`);
  try { rmSync(store3); } catch { /* first run */ }
  const mail3 = [], logged = [];
  const s3 = createMonitorScheduler({
    subs: { listActive: () => [{ subId: "sub_nolink", status: "active", product: "domain-monitor", target: "example.org", email: "n@example.com", customer: "cus_n" }], get: () => null },
    generate, probeDomain, normDomain, latestFiling, resolveManager, probeRecalls, probeIpos, probeInsiderFilings,
    notify: async (m) => { mail3.push(m); return true; }, baseUrl: "https://agent402.tools", storePath: store3, now, ownerId: "N", log: (l) => logged.push(String(l)), sleep: async () => {},
    manageUrlFor: () => { throw new ReferenceError("signer is not defined"); },
  });
  const r3 = await s3.tick();
  ok(r3.full === 1 && mail3.length === 1 && mail3[0].reason === "welcome" && mail3[0].to === "n@example.com", `a signer that throws still delivers the welcome email (${mail3.length} sent, full ${r3.full})`);
  ok(mail3[0]?.manageUrl === "https://agent402.tools/monitors#manage", `...carrying the page that emails a manage link (${mail3[0]?.manageUrl})`);
  ok(logged.some((l) => /manage link for a report could not be made/.test(l)), "...and the failure is logged");
  try { rmSync(store3); } catch { /* ignore */ }
}

try { rmSync(STORE); } catch { /* ignore */ }
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
