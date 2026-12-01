// Monitor renewal terms and the "Already subscribed? Manage or cancel" path.
// Proves: every Subscribe button on /monitors has the renewal sentence and a
// /terms link beside it; the subscription Checkout Session carries the same
// sentence as custom_text.submit.message; the manage-link route answers the
// same for a known and an unknown email, sends exactly one email for a known
// one and none otherwise, and returns 429 past its per-IP and per-address
// limits; server.js mounts the route and verifies the signed sub link.
// Manage links expire: a link works for MANAGE_LINK_DAYS from its issue, a
// valid one opens the portal in one redirect, an expired one renders the page
// whose one action emails a fresh link to the address on file (the same
// answer whatever the link names, one send per subscription inside the
// limit, never the address on the page), and a link from before the expiry
// existed is honored until NO_EXPIRY_LINKS_END_MS. The clock is injected.
// The last section boots the real server and reads both routes over HTTP.
// Offline (stubbed Stripe, stubbed sender), port 0, in CI.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStripeSubscriptions, RENEWAL_TERMS, renewalCheckoutMessage, MONITOR_PRODUCTS } from "../src/stripe-subscriptions.js";
import { monitorsPage } from "../src/monitors-page.js";
import { createHmac } from "node:crypto";
import { createManageLinkHandler, createManageOpenHandler, createFreshLinkHandler, readManageLink, MANAGE_LINK_ANSWER, FRESH_LINK_ANSWER, MANAGE_LINK_DAYS, MANAGE_LINK_TTL_MS, NO_EXPIRY_LINKS_END_MS, subManageMessage, reportManageMessage, manageExpiryAt, mailOffAnswer } from "../src/monitor-manage-link.js";
import { bootServer } from "./lib/boot-server.js";
import { createLimiter } from "../src/rate-limit.js";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok - " + m); } else { fail++; console.error("NOT OK - " + m); } };

// ---- 1. the renewal line beside every Subscribe button ------------------------
const html = monitorsPage("https://agent402.tools");
const cards = html.split('<div class="pcard').slice(1);
ok(cards.length === Object.keys(MONITOR_PRODUCTS).length && cards.length > 0, `one card per monitor product (${cards.length})`);
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
ok(/renews each month until you cancel/i.test(RENEWAL_TERMS) && /cancel anytime from the manage link/i.test(RENEWAL_TERMS), "the renewal sentence says it renews monthly until canceled and how to cancel");
ok(cards.every((c) => {
  const btn = c.indexOf("data-sub=");
  const renew = c.indexOf('<p class="renew">');
  return btn > 0 && renew > btn && c.slice(renew).startsWith(`<p class="renew">${esc(RENEWAL_TERMS)} <a href="/terms">Terms</a></p>`);
}), "every card states the renewal terms with a /terms link right after its Subscribe button");
ok(/<form class="manage-form" method="post" action="\/monitors\/manage-link">/.test(html) && /id="manage"/.test(html) && /Already subscribed\? Manage or cancel/.test(html),
  "/monitors carries the Already subscribed form, posting to /monitors/manage-link");
ok(!/\u2014/.test(html), "no em dash on /monitors");
{
  // The wallet path (MPP) is offered only where the server mounts it.
  const on = monitorsPage("https://agent402.tools", null, { wallet: true });
  ok(!/id="wallet"|\/api\/mpp\/monitors|href="#wallet"|card or wallet/.test(html), "wallet path off: /monitors offers the card checkout only");
  ok(/<section class="manage" id="wallet">/.test(on) && (on.match(/https:\/\/[^\s"'<>&]+/g) || []).some((u) => u === "https://agent402.tools/api/mpp/monitors/subscribe") && on.includes('href="#wallet"') && /beyond your card or wallet/.test(on),
    "wallet path on: /monitors shows the wallet subscribe request beside the card checkout");
  ok(on.indexOf('id="wallet"') > on.indexOf('class="products"') && on.indexOf('id="wallet"') < on.indexOf('id="manage"'), "the wallet section sits after the cards and before manage");
  ok(Object.keys(MONITOR_PRODUCTS).every((k) => on.includes(`<code>${k}</code>`)), "every product name is listed for the wallet request");
  ok(!/\u2014/.test(on), "no em dash in the wallet section");
}

// ---- 2. the Checkout Session states the same terms ------------------------------
const STORE = join(tmpdir(), `test-manage-link-${process.pid}.json`);
for (const f of [STORE, STORE + ".webhooks.json"]) { try { rmSync(f); } catch { /* first run */ } }
const sessions = {
  cs_a: { id: "cs_a", mode: "subscription", payment_status: "paid", status: "complete", subscription: "sub_a", customer: "cus_a", customer_details: { email: "Known@Example.com" }, metadata: { product: "domain-monitor", target: "example.com" } },
  cs_c: { id: "cs_c", mode: "subscription", payment_status: "paid", status: "complete", subscription: "sub_c", customer: "cus_c", customer_details: { email: "gone@example.com" }, metadata: { product: "domain-monitor", target: "gone.example" } },
};
const subStatus = { sub_a: "active", sub_c: "canceled" };
let created = null;
const stripe = {
  checkout: { sessions: {
    create: async (args) => { created = args; return { id: "cs_new", url: "https://checkout.stripe.com/pay/cs_new" }; },
    retrieve: async (id) => { if (!sessions[id]) throw new Error("No such session"); return sessions[id]; },
  } },
  subscriptions: { retrieve: async (id) => ({ id, status: subStatus[id] || "active" }) },
  billingPortal: { sessions: { create: async () => { throw new Error("the manage-link route must never mint a portal"); } } },
};
const subs = createStripeSubscriptions({ stripe, baseUrl: "https://agent402.tools", storePath: STORE });
await subs.createCheckout("domain-monitor", "example.com");
const msg = created?.custom_text?.submit?.message;
const { monitorRenewalStatement, termsAcceptanceMessage } = await import("../src/checkout-consent.js");
const dm = MONITOR_PRODUCTS["domain-monitor"];
ok(typeof msg === "string" && msg.startsWith(monitorRenewalStatement(dm.price, "https://agent402.tools")) && msg.includes(RENEWAL_TERMS), "the subscription Checkout Session states the renewal terms with the monthly price above the pay button");
ok(msg === `${monitorRenewalStatement(dm.price, "https://agent402.tools")} ${renewalCheckoutMessage("https://agent402.tools")}` && msg.length <= 1200, `the message is the shared one, within Stripe's 1200-character limit (${msg?.length})`);
ok(msg.includes(`$${(dm.price / 100).toFixed(2)} a month`) && /If a promotion code lowers the first month, every later month is \$/.test(msg), "the renewal statement names the monthly price and the price after any promotional first month");
ok(/\[Terms of Service\]\(https:\/\/agent402\.tools\/terms\)/.test(msg) && /\(https:\/\/agent402\.tools\/monitors#manage\)/.test(msg), "the message links the terms and the manage form");
ok(created.consent_collection?.terms_of_service === "required" && created.custom_text?.terms_of_service_acceptance?.message === termsAcceptanceMessage("https://agent402.tools") && /the courts that decide a dispute and the class-action waiver\]\(https:\/\/agent402\.tools\/terms#disputes\)/.test(created.custom_text.terms_of_service_acceptance.message), "the Terms checkbox is required, and its line names arbitration and the class waiver with a link");
{
  const ar = (created.custom_fields || []).find((f) => f.key === "autorenew");
  ok(ar && ar.optional === false && ar.type === "dropdown" && ar.dropdown.options.length === 1 && ar.dropdown.options[0].label.includes(`$${(dm.price / 100).toFixed(2)}`) && ar.dropdown.options[0].label.length <= 100 && ar.label.custom.length <= 50, "a separate, required automatic-renewal consent names the monthly price (within Stripe's field limits)");
  const sn = (created.custom_fields || []).find((f) => f.key === "startnow");
  ok(sn && sn.optional === false, "the monitor checkout takes the required start-now choice (the withdrawal acknowledgment)");
  const { buildMonitorEmail } = await import("../src/email.js");
  const { START_NOW_CONFIRMATION } = await import("../src/checkout-consent.js");
  const base = { reason: "welcome", label: "Domain monitor", target: "example.com", reportUrl: "https://agent402.tools/m/r1", manageUrl: "https://agent402.tools/monitors/manage?report=r1&k=x", priceCents: dm.price };
  ok(buildMonitorEmail({ ...base, startNow: true }).text.includes(START_NOW_CONFIRMATION) && !buildMonitorEmail(base).text.includes(START_NOW_CONFIRMATION) && !buildMonitorEmail({ ...base, reason: "scheduled", startNow: true }).text.includes(START_NOW_CONFIRMATION), "the welcome email confirms the start-now choice, only when made and only on the welcome");
}
// An account with no Terms URL in its public details: Stripe refuses the
// checkbox, and the session is made again with a required terms dropdown, so
// no buyer is turned away for a dashboard setting.
{
  const calls = [];
  const refusing = { ...stripe, checkout: { sessions: { ...stripe.checkout.sessions, create: async (args) => { calls.push(args); if (args.consent_collection?.terms_of_service) throw new Error("You cannot collect consent to your terms of service unless a URL is set in the Stripe Dashboard. Update your public details at https://dashboard.stripe.com/settings/public."); return { id: "cs_fb", url: "https://checkout.stripe.com/pay/cs_fb" }; } } } };
  const subsFb = createStripeSubscriptions({ stripe: refusing, baseUrl: "https://agent402.tools", storePath: STORE + ".fb" });
  const r = await subsFb.createCheckout("domain-monitor", "example.com");
  const second = calls[1] || {};
  ok(r.id === "cs_fb" && calls.length === 2 && !second.consent_collection?.terms_of_service && second.custom_fields?.some((f) => f.key === "terms" && f.optional === false) && second.custom_fields?.some((f) => f.key === "autorenew") && second.custom_fields?.some((f) => f.key === "startnow") && second.custom_fields.length <= 3, "with no Terms URL set, the session is made with a required terms dropdown and keeps the renewal and start-now consents");
}
// The consent is kept with the subscription when it is provisioned.
{
  const { consentRecordOf } = await import("../src/checkout-consent.js");
  const c = consentRecordOf({ id: "cs_x", created: 1_800_000_000, consent: { terms_of_service: "accepted" }, custom_fields: [{ key: "autorenew", dropdown: { value: "agreed" } }] }, { priceCents: 500 });
  ok(c.terms === "accepted" && c.autoRenew === "agreed" && c.autoRenewPriceCents === 500 && c.session === "cs_x", "the consent record holds the terms, the renewal consent and the price agreed to");
}

// ---- 3. the manage-link route -----------------------------------------------------
await subs.recordFromSession("cs_a");
await subs.recordFromSession("cs_c");
ok(subs.get("sub_a")?.status === "active" && subs.get("sub_c")?.status === "canceled", "fixtures: one active and one canceled subscription");
ok((await subs.findManageableByEmail("known@example.com")).map((r) => r.subId).join() === "sub_a", "findManageableByEmail matches case-insensitively and returns the subscription id");
ok((await subs.findManageableByEmail("gone@example.com")).length === 0, "a canceled subscription is not offered a manage link");

const sent = [];
const send = async (m) => { sent.push(m); return true; };
const app = express();
app.use(express.json());
app.post("/monitors/manage-link", express.urlencoded({ extended: false }), createManageLinkHandler({
  findSubs: (e) => subs.findManageableByEmail(e), send,
  linkFor: (subId, exp) => `https://agent402.tools/monitors/manage?sub=${subId}&exp=${exp}&k=SIGNED(${subManageMessage(subId, exp)})`,
  labelOf: (p) => MONITOR_PRODUCTS[p]?.label || "monitor",
  ipLimiter: createLimiter("t-manage-ip", { perMin: 6, perHour: 40 }),
  emailLimiter: createLimiter("t-manage-email", { perMin: 2, perHour: 5 }),
  clientIp: (req) => String(req.get("x-test-ip") || "ip0"),
  page: (title, body) => `<h1>${title}</h1>${body}`,
}));
const srv = app.listen(0, "127.0.0.1");
await new Promise((r) => srv.once("listening", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const post = (email, ip, { form = false } = {}) => fetch(`${base}/monitors/manage-link`, {
  method: "POST",
  headers: form ? { "content-type": "application/x-www-form-urlencoded", "x-test-ip": ip } : { "content-type": "application/json", accept: "application/json", "x-test-ip": ip },
  body: form ? `email=${encodeURIComponent(email)}` : JSON.stringify({ email }),
});
const settle = async (n) => { for (let i = 0; i < 50 && sent.length < n; i++) await new Promise((r) => setTimeout(r, 10)); await new Promise((r) => setTimeout(r, 50)); };

const rUnknown = await post("nobody@example.com", "ip1");
const bUnknown = await rUnknown.text();
await settle(1);
ok(sent.length === 0, "an unknown email triggers no send");
const rKnown = await post("KNOWN@example.com", "ip2");
const bKnown = await rKnown.text();
await waitUntil(() => sent.length >= 1, { stepMs: 10 }); await new Promise((r) => setTimeout(r, 50));
ok(rUnknown.status === 200 && rKnown.status === 200 && bKnown === bUnknown, "a known and an unknown email get the same status and the same body");
ok(JSON.parse(bKnown).message === MANAGE_LINK_ANSWER, "the answer is the fixed no-discovery sentence");
ok(sent.length === 1, `a known email triggers exactly one send (${sent.length})`);
ok(sent[0]?.to === "known@example.com" && /sub=sub_a&exp=\d+&k=SIGNED\(sub:sub_a:\d+\)/.test(sent[0]?.text || "") && sent[0].html.includes("sub=sub_a"),
  "the email goes to that address and carries a signed manage link for its subscription");
ok(!/sub_c/.test(sent[0]?.text || ""), "the canceled subscription is not in the email");
const exp = Number((sent[0]?.text.match(/exp=(\d+)/) || [])[1]);
ok(MANAGE_LINK_DAYS === 30 && MANAGE_LINK_TTL_MS === 30 * 86_400_000, "a manage link works for 30 days");
ok(exp > Date.now() / 1000 + 29 * 86400 && exp < Date.now() / 1000 + 31 * 86400, "the link expires in 30 days");
ok(MANAGE_LINK_ANSWER.includes("works for 30 days") && /Each link works for 30 days\./.test(sent[0]?.text || ""), "the answer and the email state the 30 days");
const rCanceled = await post("gone@example.com", "ip3");
await settle(2);
ok(rCanceled.status === 200 && (await rCanceled.text()) === bUnknown && sent.length === 1, "an email whose only subscription is canceled gets the same answer and no send");
const rForm = await post("nobody@example.com", "ip4", { form: true });
ok(rForm.status === 200 && /Check your email/.test(await rForm.text()), "a plain form post (no script) gets an HTML answer");
const rBad = await post("not-an-email", "ip5");
ok(rBad.status === 400, "a malformed address is a 400");

// Per-IP: 6 a minute.
const codes = [];
for (let i = 0; i < 7; i++) codes.push((await post(`x${i}@example.com`, "ip-burst")).status);
ok(codes.slice(0, 6).every((c) => c === 200) && codes[6] === 429, `the 7th request from one IP in a minute is 429 (${codes.join(",")})`);
// Per-address: 2 a minute, from any IP.
const eCodes = [];
for (let i = 0; i < 3; i++) eCodes.push((await post("target@example.com", `rot-${i}`)).status);
ok(eCodes[0] === 200 && eCodes[1] === 200 && eCodes[2] === 429, `the 3rd request for one address in a minute is 429 across IPs (${eCodes.join(",")})`);
await settle(2);
ok(sent.length === 1, "no request after the first known one sent anything");
srv.close();

// ---- 4. server.js wiring -------------------------------------------------------------
const server = serverSource();
ok(/app\.post\("\/monitors\/manage-link", express\.urlencoded\([^)]*\), createManageLinkHandler\(\{/.test(server), "server.js mounts the manage-link handler with a form body parser");
ok(/findSubs: \(email\) => \(_subs \? _subs\.findManageableByEmail\(email\)/.test(server) && /send: faSendEmail,/.test(server), "server.js looks up stored subscriptions and sends through the existing email sender");
ok(/linkFor: \(subId, exp\) => `\$\{BASE_URL\}\/monitors\/manage\?sub=\$\{encodeURIComponent\(subId\)\}&exp=\$\{exp\}&k=\$\{_manageToken\(subManageMessage\(subId, exp\)\)\}`/.test(server),
  "the emailed link is signed with the existing manage-token key over the subscription id and expiry");
const manageRoute = server.slice(server.indexOf('app.get("/monitors/manage"'), server.indexOf('app.get("/m/:reportId"'));
ok(/app\.get\("\/monitors\/manage", createManageOpenHandler\(\{\s*tokenOk: _manageTokenOk,/.test(manageRoute) && !/Date\.now\(\)/.test(manageRoute), "/monitors/manage is the shared handler over the manage-token check: it refuses an expired or unsigned sub link before any portal, on the module's clock");
ok(/app\.post\("\/monitors\/manage\/fresh", express\.urlencoded\([^)]*\), createFreshLinkHandler\(\{/.test(server) && server.indexOf('app.post("/monitors/manage/fresh"') < server.indexOf("if (_subs) {\n  app.post(\"/api/subscribe\""), "server.js mounts the fresh-link action with a form body parser, with or without Stripe");
ok(/const exp = manageExpiryAt\(Date\.now\(\)\);\s*return `\$\{BASE_URL\}\/monitors\/manage\?report=\$\{encodeURIComponent\(reportId\)\}&exp=\$\{exp\}&k=\$\{_manageToken\(reportManageMessage\(reportId, exp\)\)\}`/.test(server), "the link in a monitor email is signed over the report id and an expiry set when the email is built");
ok(!/_manageToken\(reportId\)/.test(server), "no link is issued over the bare report id any more");
ok(!/2027-01-02|NO_EXPIRY_LINKS_END_MS/.test(server) && (readFileSync(new URL("../src/monitor-manage-link.js", import.meta.url), "utf8").match(/Date\.parse\("/g) || []).length === 1, "the end of the no-expiry links is one constant in the module");
ok(!subManageMessage("abc", 1).match(/^[A-Za-z0-9_-]{10,64}$/), "a sub-link message can never be a report id (so a report token never verifies as one)");

ok(!reportManageMessage("abcdefghij", 1).match(/^[A-Za-z0-9_-]{10,64}$/) && reportManageMessage("x", 1) !== subManageMessage("x", 1), "a report-link message is neither a bare report id nor a sub-link message");

// ---- 5. expiry, the expired page and the fresh-link action (injected clock) ----------
{
  const KEY = "test-manage-key";
  const sign = (m) => createHmac("sha256", KEY).update(String(m)).digest("base64url").slice(0, 32);
  const tokenOk = (m, k) => sign(m) === k;
  const DAY = 86_400_000;
  const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
  let clock = T0;
  const now = () => clock;
  // Two delivered reports of the active subscription, one of the canceled
  // one, and one whose subscription is not stored at all.
  const reports = { rep_active_0001: "sub_a", rep_active_0002: "sub_a", rep_cancel_0001: "sub_c", rep_orphan_0001: "sub_missing" };
  const SUPPORT = "help@agent402.tools";
  let mail = true, portals = [];
  const sent5 = [];
  const mk = (limits = { perMin: 1, perHour: 2 }) => {
    const a = express();
    const tag = `t-fresh-${Math.random()}`;
    const linkFor = (subId, exp) => `https://agent402.tools/monitors/manage?sub=${subId}&exp=${exp}&k=${sign(subManageMessage(subId, exp))}`;
    a.get("/monitors/manage", createManageOpenHandler({
      tokenOk, now, subIdOfReport: async (id) => reports[id] || null,
      customerOfSub: async (subId) => subs.get(subId)?.customer || null,
      customerOfSession: async (id) => (id === "cs_a" ? "cus_a" : null),
      portal: async (customer) => { portals.push(customer); return { url: `https://billing.stripe.test/p/${customer}` }; },
      limited: () => false, page: (title, body) => `<h1>${title}</h1>${body}`, mailOn: () => mail, supportEmail: SUPPORT,
    }));
    a.post("/monitors/manage/fresh", express.urlencoded({ extended: false }), createFreshLinkHandler({
      tokenOk, now, subIdOfReport: async (id) => reports[id] || null, manageableSub: (subId) => subs.manageableById(subId),
      send: async (m) => { sent5.push(m); return true; }, linkFor, labelOf: (p) => MONITOR_PRODUCTS[p]?.label || "monitor",
      ipLimiter: createLimiter(`${tag}-ip`, { perMin: 6, perHour: 40 }), subLimiter: createLimiter(`${tag}-sub`, limits), emailLimiter: createLimiter(`${tag}-email`, { perMin: 5, perHour: 9 }),
      clientIp: (req) => String(req.get("x-test-ip") || "ip0"), page: (title, body) => `<h1>${title}</h1>${body}`, mailOn: () => mail, supportEmail: SUPPORT,
    }));
    return a;
  };
  const srv5 = mk().listen(0, "127.0.0.1");
  await new Promise((r) => srv5.once("listening", r));
  const B5 = `http://127.0.0.1:${srv5.address().port}`;
  const open = (qs) => fetch(`${B5}/monitors/manage?${qs}`, { redirect: "manual" });
  const reportLink = (id, issuedAt) => { const exp = manageExpiryAt(issuedAt); return `report=${id}&exp=${exp}&k=${sign(reportManageMessage(id, exp))}`; };
  const subLink = (id, issuedAt) => { const exp = manageExpiryAt(issuedAt); return `sub=${id}&exp=${exp}&k=${sign(subManageMessage(id, exp))}`; };
  const legacyLink = (id) => `report=${id}&k=${sign(id)}`;
  const fresh = (qs, ip, base = B5) => fetch(`${base}/monitors/manage/fresh`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-test-ip": ip }, body: qs });
  const settle5 = async (n) => { for (let i = 0; i < 50 && sent5.length < n; i++) await new Promise((r) => setTimeout(r, 10)); await new Promise((r) => setTimeout(r, 60)); };
  ok(typeof subs.manageableById === "function" && (await subs.manageableById("sub_a"))?.email && (await subs.manageableById("sub_c")) === null && (await subs.manageableById("sub_missing")) === null, "manageableById returns an active subscription and nothing for a canceled or unknown one");

  // A valid link is one redirect from the portal, whichever bearer it is.
  const issued = reportLink("rep_active_0001", T0);
  let r = await open(issued);
  ok(r.status === 302 && r.headers.get("location") === "https://billing.stripe.test/p/cus_a" && portals.length === 1, `a valid report link redirects straight to the portal (${r.status} ${r.headers.get("location")})`);
  r = await open(subLink("sub_a", T0));
  ok(r.status === 302 && r.headers.get("location") === "https://billing.stripe.test/p/cus_a", "a valid sub link redirects straight to the portal");
  r = await open("session=cs_a");
  ok(r.status === 302 && r.headers.get("location") === "https://billing.stripe.test/p/cus_a", "the thanks page's session bearer still opens the portal");
  // The clock decides: the last second of day 30 opens the portal, the next one does not.
  const expMs = manageExpiryAt(T0) * 1000;
  ok(expMs - T0 === 30 * DAY, "a link issued now expires exactly 30 days later");
  clock = expMs - 1000;
  r = await open(issued);
  ok(r.status === 302 && /billing\.stripe\.test/.test(r.headers.get("location") || ""), "one second before its expiry the link still opens the portal");
  portals = [];
  clock = expMs;
  r = await open(issued);
  const expiredHtml = await r.text();
  ok(r.status === 410 && portals.length === 0, `at its expiry the link opens no portal (${r.status})`);
  ok(/<form method="post" action="\/monitors\/manage\/fresh">/.test(expiredHtml) && /<button[^>]*type="submit">Send me a fresh link<\/button>/.test(expiredHtml), "the expired page has one action: send me a fresh link");
  ok(["report", "exp", "k"].every((n) => new RegExp(`<input type="hidden" name="${n}" value="[A-Za-z0-9_-]+">`).test(expiredHtml)), "the form posts the expired link's own bearer back");
  ok(!/known@example\.com|example\.com|cus_a|sub_a/i.test(expiredHtml) && /address on file/.test(expiredHtml), "the expired page names neither the address, the customer nor the subscription");
  ok(r.headers.get("cache-control") === "no-store" && /noindex/.test(r.headers.get("x-robots-tag") || ""), "the expired page is never cached or indexed");
  const expiredOther = await (await open(reportLink("rep_orphan_0001", T0))).text();
  ok(expiredOther.replace(/value="[^"]*"/g, "") === expiredHtml.replace(/value="[^"]*"/g, ""), "an expired link of a subscription that does not exist opens the same page");
  r = await open(subLink("sub_a", T0));
  ok(r.status === 410 && /name="sub" value="sub_a"/.test(await r.text()), "an expired sub link opens the same page with its own bearer");
  // A link nobody signed never reaches the page, expired or not.
  r = await open(issued.replace(/k=.*/, "k=" + "A".repeat(32)));
  ok(r.status === 302 && r.headers.get("location") === "/monitors", "an expired link with a wrong signature goes back to /monitors (no page)");
  r = await open(issued.replace(/exp=\d+/, `exp=${manageExpiryAt(clock)}`));
  ok(r.status === 302 && r.headers.get("location") === "/monitors" && portals.length === 0, "moving the expiry forward breaks the signature (the expiry is signed)");
  r = await open(`sub=sub_a&exp=${manageExpiryAt(clock)}&k=${sign(reportManageMessage("sub_a", manageExpiryAt(clock)))}`);
  ok(r.status === 302 && r.headers.get("location") === "/monitors#manage", "a report-keyed token never verifies as a sub link");

  // The fresh-link action: one answer for every link, one send for a real one.
  const bodies = [];
  let res = await fresh(issued, "f1");
  bodies.push([res.status, await res.text()]);
  await settle5(1);
  ok(res.status === 200 && bodies[0][1].includes(FRESH_LINK_ANSWER.replace(/'/g, "&#39;")) && sent5.length === 1, `an expired link's action answers the fixed sentence and sends one email (${sent5.length})`);
  ok(sent5[0]?.to === "known@example.com" && !/known@example\.com/i.test(bodies[0][1]), "the email goes to the address on file, which the answer never shows");
  const mailed = (sent5[0]?.text.match(/https:\/\/agent402\.tools\/monitors\/manage\?(\S+)/) || [])[1] || "";
  const mailedExp = Number((mailed.match(/exp=(\d+)/) || [])[1]);
  ok(mailedExp === manageExpiryAt(clock) && /^sub=sub_a&/.test(mailed) && /Each link works for 30 days\./.test(sent5[0].text) && /expired manage link/.test(sent5[0].text), "the fresh link is keyed to the subscription and expires 30 days after this send");
  portals = [];
  r = await open(mailed);
  ok(r.status === 302 && portals.join() === "cus_a", "the fresh link opens the portal in one redirect (cancel stays one click away)");
  for (const [qs, ip] of [[reportLink("rep_orphan_0001", T0), "f2"], [reportLink("rep_cancel_0001", T0), "f3"], [issued.replace(/k=.*/, "k=" + "B".repeat(32)), "f4"], [subLink("sub_missing", T0), "f5"], [reportLink("rep_unknown_0001", T0), "f6"]]) {
    res = await fresh(qs, ip);
    bodies.push([res.status, await res.text()]);
  }
  await settle5(2);
  ok(bodies.every(([st, b]) => st === 200 && b === bodies[0][1]), "a link of a missing, canceled or unknown subscription, and one with a wrong signature, get the same status and body");
  ok(sent5.length === 1, `...and none of them sends anything (${sent5.length})`);
  // Per subscription: a second ask inside the limit sends nothing, from any
  // address and through any link of the same subscription, and reads the same.
  res = await fresh(reportLink("rep_active_0002", T0), "f7");
  const again = [res.status, await res.text()];
  res = await fresh(subLink("sub_a", T0), "f8");
  const again2 = [res.status, await res.text()];
  await settle5(2);
  ok(again[0] === 200 && again[1] === bodies[0][1] && again2[1] === bodies[0][1] && sent5.length === 1, `a second and third ask for the same subscription, by another link and another address, read the same and send nothing (${sent5.length})`);
  res = await fresh("report=rep_active_0001", "f9");
  ok(res.status === 400, "a post with no token is a 400");
  const ipCodes = [];
  for (let i = 0; i < 7; i++) ipCodes.push((await fresh(reportLink("rep_orphan_0001", T0), "f-burst")).status);
  ok(ipCodes.slice(0, 6).every((c) => c === 200) && ipCodes[6] === 429, `the 7th ask from one address in a minute is 429 (${ipCodes.join(",")})`);

  // Links from before the expiry existed: honored to the constant, then expired.
  ok(Number.isFinite(NO_EXPIRY_LINKS_END_MS) && new Date(NO_EXPIRY_LINKS_END_MS).toISOString() === "2027-01-02T00:00:00.000Z", "the no-expiry links end on one date");
  portals = [];
  clock = NO_EXPIRY_LINKS_END_MS - 1;
  r = await open(legacyLink("rep_active_0001"));
  ok(r.status === 302 && portals.join() === "cus_a", "a link with no expiry opens the portal until that date");
  clock = NO_EXPIRY_LINKS_END_MS;
  r = await open(legacyLink("rep_active_0001"));
  const legacyHtml = await r.text();
  ok(r.status === 410 && portals.length === 1 && /Send me a fresh link/.test(legacyHtml) && /name="report" value="rep_active_0001"/.test(legacyHtml) && !/name="exp"/.test(legacyHtml), "from that date it reads as expired and offers a fresh link");
  r = await open(`report=rep_active_0001&k=${"C".repeat(32)}`);
  ok(r.status === 302 && r.headers.get("location") === "/monitors", "an unsigned link with no expiry is refused on either side of the date");
  {
    // Its fresh-link action works like any other (a new limiter set: the first send above used this subscription's allowance).
    const srv6 = mk().listen(0, "127.0.0.1");
    await new Promise((rr) => srv6.once("listening", rr));
    const before = sent5.length;
    res = await fresh(legacyLink("rep_active_0001"), "g1", `http://127.0.0.1:${srv6.address().port}`);
    await settle5(before + 1);
    ok(res.status === 200 && sent5.length === before + 1 && sent5[before].to === "known@example.com" && Number((sent5[before].text.match(/exp=(\d+)/) || [])[1]) === manageExpiryAt(clock), "an expired no-expiry link emails a fresh 30-day link to the address on file");
    srv6.close();
  }
  ok(readManageLink({ report: ["a", "b"], k: "x" }, { tokenOk, now: clock }).state === "unsigned" && readManageLink({}, { tokenOk, now: clock }).kind === null, "a repeated or missing field is never a bearer");

  // Mail off: the page and the action say where to write, and send nothing.
  mail = false;
  const before = sent5.length;
  r = await open(legacyLink("rep_active_0001"));
  const offHtml = await r.text();
  ok(r.status === 410 && !/<form/.test(offHtml) && offHtml.includes(`<a href="mailto:${SUPPORT}">${SUPPORT}</a>`) && /cannot send email right now/.test(offHtml), "mail off: the expired page has no action and says to write to support");
  res = await fresh(legacyLink("rep_active_0001"), "h1");
  const offBody = await res.text();
  await settle5(before + 1);
  ok(res.status === 503 && offBody.includes(mailOffAnswer(SUPPORT)) && sent5.length === before, "mail off: the action answers the support sentence and sends nothing");
  mail = true;
  srv5.close();
}

// ---- 6. the real server: both routes mounted and answering ---------------------------
{
  const SECRET = "manage-secret-for-this-suite";
  const signReal = (m) => createHmac("sha256", `${SECRET}:monitor-manage`).update(String(m)).digest("base64url").slice(0, 32);
  let srv = null;
  try {
    srv = await bootServer({ stores: "manage-link", timeoutMs: 90_000, env: {
      FREE_MODE: "true", STRIPE_SECRET_KEY: "sk_test_manage_link", STRIPE_WEBHOOK_SECRET: "", MONITOR_MANAGE_SECRET: SECRET,
      EMAIL_FROM: "", ZEPTOMAIL_TOKEN: "", RESEND_API_KEY: "", GA_MEASUREMENT_ID: "G-TEST1234",
      X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", SOLANA_LEADERBOARD: "off",
    } });
  } catch (e) { ok(false, `the server boots (${String(e?.message || e).slice(0, 300)})`); }
  if (srv) {
    const past = Math.floor(Date.now() / 1000) - 60, future = manageExpiryAt(Date.now());
    const expired = `report=rep_real_00001&exp=${past}&k=${signReal(reportManageMessage("rep_real_00001", past))}`;
    let r = await fetch(`${srv.url}/monitors/manage?${expired}`, { redirect: "manual" });
    const html6 = await r.text();
    const mounted = r.status !== 404;
    ok(mounted, `the server mounts /monitors/manage with a Stripe key (${r.status})`);
    if (mounted) {
      ok(r.status === 410 && /This link has expired/.test(html6) && /help@agent402\.tools/.test(html6) && !/<form method="post" action="\/monitors\/manage\/fresh">/.test(html6), `an expired signed link opens the expired page; with no mail provider it says to write to support (${r.status})`);
      ok(!html6.includes("/js/ga-loader.js") && r.headers.get("cache-control") === "no-store", "that page carries no analytics loader and is not cached");
      r = await fetch(`${srv.url}/monitors/manage?report=rep_real_00001&exp=${past}&k=${"A".repeat(32)}`, { redirect: "manual" });
      ok(r.status === 302 && r.headers.get("location") === "/monitors", "CONTROL: the same link with a wrong signature is redirected, so the page above was reached by the signature");
      r = await fetch(`${srv.url}/monitors/manage?report=rep_real_00001&exp=${future}&k=${signReal(reportManageMessage("rep_real_00001", future))}`, { redirect: "manual" });
      ok(r.status === 302 && r.headers.get("location") === "/monitors", "a valid link whose subscription is not stored goes back to /monitors");
    }
    r = await fetch(`${srv.url}/monitors/manage/fresh`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: expired });
    const body6 = await r.text();
    ok(r.status === 503 && body6.includes("help@agent402.tools") && /cannot send email right now/.test(body6), `the fresh-link action is mounted; with no mail provider it answers the support sentence (${r.status})`);
    await srv.stop();
  }
}

for (const f of [STORE, STORE + ".webhooks.json"]) { try { rmSync(f); } catch { /* gone */ } }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
