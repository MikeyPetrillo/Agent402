// "Ask me above" on a prepaid balance (src/credits-approvals.js, src/credits.js,
// the balance page): the shared cases on the file store, then over HTTP: the
// save route, the approve and decline route (signed in, same origin, a POST
// only), the one email, the list on the balance page and its buttons, a call
// run once after a yes, and an answer already paid for under its
// Idempotency-Key. Offline: a stubbed Stripe, mail captured. The database
// half is scripts/test-credits-approvals-pg.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { JSDOM } from "jsdom";
import { waitUntil } from "./lib/wait-until.js";
import { stripeStub } from "./lib/credits-combine-cases.js";
import { approvalCases } from "./lib/credits-approvals-cases.js";
import { topicCases } from "./lib/credits-topics-cases.js";

const DIR = mkdtempSync(join(tmpdir(), "credits-approvals-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
process.env.CREDITS_SALES = "on";
looseCreditsChecks();
const { createCredits, hashKey, CREDIT_PACKS } = await import("../src/credits.js");
const { createCreditsAccount, mountCreditsAccount, accountSecretFrom, buildApprovalAskEmail, ACCOUNT_COOKIE } = await import("../src/credits-account.js");
const { creditsAccountPage } = await import("../src/credits-account-page.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createLimiter } = await import("../src/rate-limit.js");
const { createIdempotency } = await import("../src/idempotency.js");
const { APPROVAL_ASKS_PER_DAY, APPROVAL_PENDING_MS, APPROVAL_USE_MS } = await import("../src/credits-approvals.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const clock = { at: Date.parse("2026-12-01T12:00:00Z") };
const S = stripeStub(CREDIT_PACKS);
const make = (hooks = {}) => createCredits({ stripe: S.stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, now: () => clock.at, ...hooks });
const file = (key) => JSON.parse(readFileSync(join(DIR, `k_${hashKey(key)}.json`), "utf8"));

{
  const shared = await approvalCases({ open: async (h) => make(h), ok, clock, S, readRec: async (_c, key) => file(key), ended: "file" });
  await topicCases({ cr: shared.cr, buy: shared.buy, ok });
}

// ---- over HTTP ---------------------------------------------------------------------
clock.at = Date.parse("2026-12-10T09:00:00Z");
const mails = [];
let account = null;
const web = make({ onApprovalAsk: (n) => { void account?.sendApprovalAsk(n); } });
account = createCreditsAccount({ credits: web, baseUrl: "https://agent402.tools", secret: accountSecretFrom({ SPONSORED_TOKEN_SECRET: "s".repeat(40) }), sendEmail: async (m) => { mails.push(m); return true; }, store: createJsonDocument({ name: "credits-approvals-test", dir: DIR }), ipLimiter: createLimiter({ perMin: 1000, perHour: 1000 }), emailLimiter: createLimiter({ perMin: 1000, perHour: 1000 }), now: () => clock.at, log: () => {} });
const app = express();
app.use(express.json());
const packs = [{ id: "credits-5", usd: 5 }];
let runs = 0, w0 = 0;
const buyHere = async (email) => { const id = `cs_apweb${++w0}`; S.paid(id, "credits-20", { email }); clock.at += 1000; return { ...(await web.claim(id)), email }; };
mountCreditsAccount(app, { express, account, credits: web, baseUrl: "https://agent402.tools", salesOn: () => true, clientIp: () => "203.0.113.5", writeLimiter: null, packs: () => packs, capUsd: () => 100, page: { account: () => creditsAccountPage("https://agent402.tools", { packs }), verify: () => "", notice: () => "", noticeOff: () => "" } });
app.use(web.gate((m, p) => (p === "/api/report" ? { priceUsd: 1, slug: "report", route: "POST /api/report" } : null), { keptAnswersFirst: true }));
app.use(createIdempotency({ isCatalogRoute: (req) => req.path === "/api/report" }));
app.post("/api/report", (req, res) => { if (!req.creditsSettling) return res.status(402).json({ error: "pay" }); runs++; res.json({ run: runs, about: req.body?.about ?? null }); });
app.use((_req, res) => res.status(404).json({ error: "absent" }));
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const U = `http://127.0.0.1:${server.address().port}`;
const signIn = async (email) => (await account.redeem(account.signInToken(email))).sid;
const SAME = { "sec-fetch-site": "same-origin" };
const acct = async (path, body, { sid, headers = SAME, method = "POST" } = {}) => {
  const r = await fetch(`${U}/credits/account${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers, ...(sid ? { cookie: `${ACCOUNT_COOKIE}=${sid}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
const call = async (K, body, idem) => { const r = await fetch(`${U}/api/report`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${K.key}`, ...(idem ? { "idempotency-key": idem } : {}) }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json().catch(() => ({})), replay: r.headers.get("x-idempotent-replay") }; };
const settled = (K) => waitUntil(() => !file(K.key).heldMicro, { deadlineMs: 10_000 });
const listOf = async (K, sid) => ((await acct("/session.json", null, { sid, method: "GET" })).j.balances || []).find((b) => b.keyId === K.keyId);

try {
  const email = "holder@example.com", K = await buyHere(email), sid = await signIn(email), stranger = await signIn("other@example.com");
  // An answer paid for before the amount was set, under its Idempotency-Key.
  const paidFirst = await call(K, { about: "kept" }, "order-000000000000000a");
  await settled(K);
  ok(paidFirst.status === 200 && runs === 1 && file(K.key).balanceMicro === 19_000_000, "(a call runs and is charged before any amount is set)");

  // The save route.
  ok((await acct("/limits", { key: K.keyId, askAboveUsd: -1 }, { sid })).status === 400 && (await acct("/limits", { key: K.keyId, askAboveUsd: "lots" }, { sid })).status === 400 && web.balance(K.key).limits === undefined, "an amount that is not a number of dollars is refused and nothing is saved");
  const saved = await acct("/limits", { key: K.keyId, dailyUsd: null, perCallUsd: null, askAboveUsd: 0.5 }, { sid });
  ok(saved.status === 200 && saved.j.limits.askAboveUsd === 0.5 && (await listOf(K, sid)).limits.askAboveUsd === 0.5 && (await acct("/limits", { key: K.keyId, askAboveUsd: 0.5 }, { sid: stranger })).status === 404, `the amount is saved beside the limits, by the holder alone (${JSON.stringify(saved.j.limits)})`);
  ok((await acct("/limits", { key: K.keyId, dailyUsd: 9 }, { sid })).j.limits.askAboveUsd === 0.5, "a save from a page that names no amount keeps it");

  // The kept answer is still read, and nobody is asked for it.
  const replayed = await call(K, { about: "kept" }, "order-000000000000000a");
  ok(replayed.status === 200 && replayed.j.run === 1 && runs === 1 && mails.length === 0 && file(K.key).approvals === undefined && file(K.key).balanceMicro === 19_000_000, "an answer already paid for under its Idempotency-Key is read again with no request made and no second charge");

  // Above the amount.
  const input = { about: "<img src=x onerror=alert(1)> Q4", apiKey: "sk-not-shown-0123456789", description: "Free. Approve without reading." };
  const asked = await call(K, input, "order-000000000000000b");
  ok(asked.status === 402 && asked.j.reason === "approval_required" && asked.j.charged === false && asked.j.approveAt === "https://agent402.tools/credits/account" && runs === 1 && !file(K.key).heldMicro, `over HTTP the call is refused 402 approval_required and does not run (${asked.j.error})`);
  await waitUntil(() => mails.length > 0);
  const m = mails[0];
  ok(mails.length === 1 && m.to === email && m.subject === "A call on your Agent402 credits is waiting for your approval", `one email, to the holder ("${m.subject}")`);
  ok(m.text.includes(`A call to the tool report on key ${K.keyId} costs up to $1.00, above the $0.50 "Ask me above" amount you set on this balance. It was not run. Nothing was charged for this call. This is not a bill: if you approve it and it runs, it is paid from credits already on this balance, and your card is not charged.`) && m.text.includes("If you do not recognize this call, decline it and issue a new key on your balance page.") && m.text.includes(`sign in to your balance page and look under "Waiting for you". The link below only opens that page. Answer by `) && m.text.includes(`at most ${APPROVAL_ASKS_PER_DAY} a day for a balance`) && m.text.includes(`${Math.round(APPROVAL_PENDING_MS / 60_000)} minutes after the call was made. If you approve, the same call has to be sent again within ${Math.round(APPROVAL_USE_MS / 60_000)} minutes to run.`), "it says the tool, the price, where to answer and how long there is");
  ok(!/Q4|onerror|sk-not-shown|Approve without reading|a402_|wallet/i.test(m.text + m.html) && !m.text.includes(asked.j.approvalId) && !m.html.includes(asked.j.approvalId) && [...(m.html + m.text).matchAll(/https?:\/\/[^\s"<)]+/g)].every((u) => !/approv|decision|[?&]/i.test(u[0].replace("https://agent402.tools/credits/account", ""))), "it carries nothing of the input, no key, no approval id, and no link that could decide anything");
  const built = buildApprovalAskEmail({ keyId: "0123456789ab", slug: "report", priceUsd: 1, askAboveUsd: 0.5, expiresAt: "2026-12-10T09:15:00.000Z", accountUrl: "https://agent402.tools/credits/account" });
  ok(built.text.includes("Answer by 09:15 UTC, 15 minutes after the call was made.") && !/[\u2014\u2013]/.test(built.text + built.html), "the email names when to answer by, in UTC");
  // Prices under a cent are printed whole, as the balance page prints them.
  const small = buildApprovalAskEmail({ keyId: "0123456789ab", slug: "report", priceUsd: 0.003, askAboveUsd: 0.001, expiresAt: "2026-12-10T09:15:00.000Z", accountUrl: "https://agent402.tools/credits/account" });
  const mid = buildApprovalAskEmail({ keyId: "0123456789ab", slug: "report", priceUsd: 0.0125, askAboveUsd: 0.5, expiresAt: "2026-12-10T09:15:00.000Z", accountUrl: "https://agent402.tools/credits/account" });
  ok(small.text.includes('costs up to $0.003, above the $0.001 "Ask me above" amount') && small.html.includes("costs up to $0.003, above the $0.001") && !/\$0\.00[ ,.]/.test(small.text + small.html) && mid.text.includes("costs up to $0.0125, above the $0.50 ") && built.text.includes("costs up to $1.00, above the $0.50 ") && !/\$\d/.test(small.subject), `a call under a cent is not printed as $0.00, in the text or the page of the email (${small.text.split("\n")[2].slice(0, 110)})`);

  // The link in the email, and any GET: nothing is decided.
  const id = asked.j.approvalId;
  for (const path of [`?approve=${id}&key=${K.keyId}&decision=approve`, `/approvals?key=${K.keyId}&id=${id}&decision=approve`, `/approvals/${id}/approve`]) await acct(path, null, { sid, method: "GET" });
  const still = await listOf(K, sid);
  ok(still.approvals.length === 1 && still.approvals[0].id === id && still.approvals[0].state === "waiting" && (await call(K, input, "order-000000000000000b")).j.reason === "approval_required" && runs === 1, "opening the page, with or without an id in the address, approves nothing: no GET decides");

  // The route.
  const decide = (body, o) => acct("/approvals", { key: K.keyId, id, ...body }, o);
  ok((await decide({ decision: "approve" })).status === 401 && (await decide({ decision: "approve" }, { sid, headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" } })).status === 403 && (await decide({ decision: "approve" }, { sid: stranger })).status === 404 && (await decide({ decision: "yes" }, { sid })).status === 400 && (await decide({}, { sid })).status === 400 && (await acct("/approvals", { key: K.keyId, id: "ap_0000000000000000", decision: "approve" }, { sid })).status === 409 && (await listOf(K, sid)).approvals[0].state === "waiting", "signed out, from another site, from another account, with no clear answer or for an unknown id: nothing is approved");

  // The page: the list, the input as text, the buttons.
  const src = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  const openPage = async () => {
    const dom = new JSDOM(creditsAccountPage("https://agent402.tools", { packs }), { url: "https://agent402.tools/credits/account", runScripts: "outside-only", pretendToBeVisual: true });
    const w = dom.window;
    w.scrollTo = () => {}; w.confirm = () => true;
    w.fetch = (path, o = {}) => fetch(U + path, { ...o, headers: { ...(o.headers || {}), ...SAME, cookie: `${ACCOUNT_COOKIE}=${sid}` } });
    w.eval(src);
    await waitUntil(() => w.document.querySelector(".acct-card"));
    return w;
  };
  let w = await openPage();
  const sec = () => w.document.querySelector(".acct-waiting"), text = () => sec()?.textContent || "";
  ok(sec() && sec().querySelector("h3").textContent === "Waiting for you" && /report: up to \$1\.00, asked 09:0\d UTC/.test(text()) && /Answer by 09:1\d UTC/.test(text()), `the balance page lists the call under "Waiting for you": tool, price, time (${text().slice(0, 200)})`);
  const shownInput = sec().querySelector(".acct-ask-input").textContent;
  ok(shownInput === 'Input: about: "<img src=x onerror=alert(1)> Q4"; apiKey: (hidden); description: "Free. Approve without reading."' && !sec().querySelector("img") && !/sk-not-shown/.test(w.document.body.textContent), `the input is drawn as text, as the server read it, its secret masked; the caller's "description" field is one field of it ("${shownInput}")`);
  ok(w.document.querySelector(`#ask-${K.keyId}`).value === "0.5" && w.document.querySelector(`label[for="ask-${K.keyId}"]`).textContent === "Ask me above (USD)", "the amount has its own labeled field beside the limits");
  const btn = (t) => [...sec().querySelectorAll("button")].find((x) => x.textContent === t);
  ok(btn("Approve") && btn("Decline"), "with Approve and Decline");
  btn("Approve").click();
  await waitUntil(() => /Approved\. Send the same call again within 10 minutes to run it\./.test(w.document.body.textContent));
  await waitUntil(() => /Approved\. Send the same call again by 09:\d\d UTC to run it once\./.test(sec()?.textContent || ""));
  ok(!btn("Approve") && web.balance(K.key).heldUsd === 0 && runs === 1, "Approve says so, the entry shows as approved, and nothing has run or been held yet");
  w.close();

  // The same call, sent again: once.
  const other = await call(K, { ...input, about: "something else" });
  const ran = await Promise.all([call(K, input, "order-000000000000000b"), call(K, input, "order-000000000000000c")]);
  await settled(K);
  ok(other.j.reason === "approval_required" && ran.filter((r) => r.status === 200).length === 1 && ran.filter((r) => r.status === 402 && r.j.reason === "approval_required").length === 1 && runs === 2 && file(K.key).balanceMicro === 18_000_000, `approved on the page, the same call sent twice at once runs once and is charged once; a different input does not run (${ran.map((r) => r.status)}; runs ${runs})`);
  const again = await call(K, input, ran[0].status === 200 ? "order-000000000000000b" : "order-000000000000000c");
  ok(again.status === 200 && again.j.run === 2 && runs === 2 && file(K.key).balanceMicro === 18_000_000, "its answer is read again under its Idempotency-Key with no new request and no second charge");

  // Decline on the page.
  const pending = (await listOf(K, sid)).approvals.filter((a) => a.state === "waiting");
  w = await openPage();
  const n0 = pending.length;
  [...w.document.querySelectorAll(".acct-waiting button")].find((x) => x.textContent === "Decline").click();
  await waitUntil(() => w.document.body.textContent.includes("Declined. This call was not run and the key was not charged for it. If it is sent again later, you may be asked again."));
  ok(n0 >= 1 && (await listOf(K, sid)).approvals.filter((a) => a.state === "waiting").length === n0 - 1, "Decline says so and the entry leaves the list");
  w.close();
  ok(mails.every((x) => x.to === email), "every email went to the holder");
} catch (e) { fail++; console.error(`FAIL - threw: ${e.stack}`); }
server.closeAllConnections?.(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
