// The balance page's code sign-in and the purchase it leads to
// (src/credits-account.js, src/email-code.js, src/credits.js): an emailed
// six-digit code typed on the same page signs in the browser that asked for
// it (single use, a short life, its own tries, a per-network lockout, the
// same answer for every well-formed address, no code in any URL or log); a
// pack chosen before signing in rides the sign-in, by code or by link, and
// leads to that pack's checkout once; and the key of a checkout made on the
// balance page is shown once on the thanks page to the browser that paid,
// also when the payment webhook claimed the session first, and never to a
// request without that browser's nonce. Offline: file backend, a stubbed
// Stripe, mail captured; limits read back from the suite's random table.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { guardsTable } from "./lib/credits-guards-table.js";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import express from "express";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";

const DIR = mkdtempSync(join(tmpdir(), "credits-code-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
process.env.CREDITS_SALES = "on";
delete process.env.CREDITS_BALANCE_MAX_USD;
looseCreditsChecks();

const { createCredits, CREDIT_PACKS, REVEAL_KEEP_MS, REVEAL_SWEEP_MS } = await import("../src/credits.js");
const { createCreditsAccount, mountCreditsAccount, accountSecretFrom, SIGN_IN_ANSWER, SIGN_IN_TTL_MS, ACCOUNT_COOKIE, CODE_COOKIE, REVEAL_COOKIE } = await import("../src/credits-account.js");
const { createJsonDocument } = await import("../src/json-document.js");
const { createLimiter } = await import("../src/rate-limit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const G = guardsTable().mcpOAuth;
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");

// ---- Stripe stub ------------------------------------------------------------
let clock = Date.parse("2026-11-30T12:00:00Z");
const sessions = {}, creates = [];
let made = 0, lastId = null;
const stripe = {
  checkout: { sessions: {
    create: async (a) => { creates.push(a); const id = `cs_code${++made}`; lastId = id; sessions[id] = { id, mode: "payment", payment_status: "open", metadata: { ...a.metadata }, customer_details: { email: a.customer_email } }; return { id, url: `https://checkout.stripe.com/c/${id}` }; },
    retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; },
  } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: 2000, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const pay = (id) => { sessions[id].payment_status = "paid"; sessions[id].payment_intent = `pi_${id}`; };
const credLog = [];
// The store's own timers are captured as it is made (a fake clock for them):
// the test fires the reveal sweep's interval itself, with no take and no
// account sweep, so a store that stops arming it fails here.
const revealTimers = [];
const cr = (() => {
  const real = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...rest) => { const t = real(fn, ms, ...rest); if (ms === REVEAL_SWEEP_MS) revealTimers.push(fn); return t; };
  try { return createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: (m) => credLog.push(String(m)), now: () => clock, tagSecret: accountSecretFrom("sk_test_fixture") }); }
  finally { globalThis.setInterval = real; }
})();
ok(revealTimers.length === 1, `the credits store arms one reveal sweep every ${REVEAL_SWEEP_MS} ms (${revealTimers.length})`);

// ---- the account, mail and logs captured ------------------------------------
const mail = [], logs = [];
const store = createJsonDocument({ name: "credits-code-test", file: join(DIR, "_account.json"), log: () => {} });
const acct = createCreditsAccount({ credits: cr, baseUrl: "https://agent402.tools", secret: accountSecretFrom("sk_test_fixture"), sendEmail: async (m) => { mail.push(m); return true; }, store,
  ipLimiter: createLimiter("cc-ip", { perMin: 10_000, perHour: 10_000 }), emailLimiter: createLimiter("cc-email", { perMin: 10_000, perHour: 10_000 }), now: () => clock, log: (m) => logs.push(String(m)), sweepEveryMs: 0 });
const codeOf = (m) => /\b(\d{6})\b/.exec(m?.text || "")?.[1] || null;
const otherCode = (c) => String((Number(c) + 1) % 1_000_000).padStart(6, "0");

const app = express();
app.use(express.json());
const pageOf = (name) => (...a) => `<html>${name}:${a.join("|")}</html>`;
const packs = () => Object.entries(CREDIT_PACKS).map(([id, p]) => ({ id, usd: p.cents / 100 }));
mountCreditsAccount(app, { express, account: acct, credits: cr, baseUrl: "https://agent402.tools", salesOn: () => true, clientIp: (req) => String(req.headers["x-test-ip"] || "198.51.100.1"),
  page: { account: pageOf("account"), verify: pageOf("verify"), notice: pageOf("notice"), noticeOff: pageOf("noticeOff") }, writeLimiter: createLimiter("cc-w", { perMin: 10_000, perHour: 10_000 }), packs, capUsd: () => 100 });
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const B = `http://127.0.0.1:${server.address().port}`;
const SAME = { "sec-fetch-site": "same-origin" };
const req = (path, { method = "GET", body, headers = {}, form = false } = {}) => fetch(`${B}${path}`, { method, redirect: "manual", headers: { ...(body !== undefined ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" } : {}), ...headers }, body: body === undefined ? undefined : form ? new URLSearchParams(body).toString() : JSON.stringify(body) });
const cookiesOf = (r) => r.headers.getSetCookie();
const cookieNamed = (r, name) => cookiesOf(r).find((c) => c.startsWith(`${name}=`)) || "";
const pair = (c) => c.split(";")[0];

// Ask for a code from one browser; answers the browser's code cookie and the code mailed.
async function ask(email, { ip = "198.51.100.1", pack } = {}) {
  const before = mail.length;
  const r = await req("/credits/account/sign-in", { method: "POST", body: { email, ...(pack ? { pack } : {}) }, headers: { ...SAME, "x-test-ip": ip } });
  const body = await r.json();
  await waitUntil(() => mail.length > before, { stepMs: 10 });
  return { status: r.status, body, cookie: pair(cookieNamed(r, CODE_COOKIE)), setCookie: cookieNamed(r, CODE_COOKIE), code: codeOf(mail[before]), mail: mail[before] };
}
const typeCode = (cookie, code, ip = "198.51.100.1") => req("/credits/account/sign-in/code", { method: "POST", body: { code }, headers: { ...SAME, cookie, "x-test-ip": ip } });

// ---- (1) the request: the same answer for every well-formed address ------------
{
  // A known address (it holds a balance) and an unknown one.
  creates.length = 0;
  const known = await cr.createCheckout("credits-20", { email: "holder@x.com" });
  pay(known.id);
  await cr.claim(known.id);
  const a = await ask("holder@x.com"), b = await ask("nobody@x.com");
  ok(a.status === 200 && b.status === 200 && JSON.stringify(a.body) === JSON.stringify(b.body) && a.body.message === SIGN_IN_ANSWER, "a known and an unknown address get the same answer body");
  const shape = (c) => c.replace(/=[A-Za-z0-9_-]{43};/, "=<id>;");
  ok(a.setCookie && shape(a.setCookie) === shape(b.setCookie) && new RegExp(`^${CODE_COOKIE}=[A-Za-z0-9_-]{43}; Path=/credits/account; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SIGN_IN_TTL_MS / 1000)}; Secure$`).test(a.setCookie), `both get the same code cookie, scoped, HttpOnly, SameSite=Strict (${shape(a.setCookie)})`);
  ok(/^\d{6}$/.test(a.code || "") && /^\d{6}$/.test(b.code || ""), "every address is mailed a six-digit code");
  ok(!/\d{6}/.test(a.mail.subject) && !/a402_/.test(a.mail.text + a.mail.html), "the code is not in the subject and the email carries no key");
  const links = [a.mail, b.mail].flatMap((m) => (m.text.match(/https?:\/\/\S+/g) || []));
  ok(links.length >= 2 && links.every((u) => !u.includes(a.code) && !u.includes(b.code)), "no code is in any URL the email carries");
  const malformed = await req("/credits/account/sign-in", { method: "POST", body: { email: "not-an-email" }, headers: SAME });
  ok(malformed.status === 400 && !cookieNamed(malformed, CODE_COOKIE), "a malformed address is refused and gets no code cookie");
  ok((await req("/credits/account/sign-in/code", { method: "POST", body: { code: a.code }, headers: { cookie: a.cookie } })).status === 403, "a code typed from another site is refused");

  // ---- (2) the right code signs in, once --------------------------------------
  const right = await typeCode(a.cookie, a.code);
  const sess = cookieNamed(right, ACCOUNT_COOKIE);
  ok(right.status === 200 && new RegExp(`^${ACCOUNT_COOKIE}=[A-Za-z0-9_-]{43}; Path=/credits/account; HttpOnly; SameSite=Strict; Max-Age=\\d+; Secure$`).test(sess), "the right code signs in with the same session cookie as the link");
  ok(/Max-Age=0/.test(cookieNamed(right, CODE_COOKIE)), "and clears the code cookie");
  const sj = await (await req("/credits/account/session.json", { headers: { cookie: pair(sess) } })).json();
  ok(sj.email === "holder@x.com" && sj.balances.length === 1 && !sj.continuePack, "the session reads the address the code was mailed to");
  const twice = await typeCode(a.cookie, a.code);
  ok(twice.status === 400 && (await twice.json()).restart === true, "the same code cannot sign in twice");
  // Another browser (its own cookie) cannot use a code mailed to the first.
  ok((await typeCode(b.cookie.replace(/=.*/, `=${"A".repeat(43)}`), b.code)).status === 400, "a code typed from a browser that did not ask for it signs nobody in");
  ok((await typeCode("", b.code)).status === 400, "a code with no code cookie signs nobody in");

  // Nothing logged carries a code.
  const codes = [a.code, b.code];
  ok(![...logs, ...credLog].some((l) => codes.some((c) => l.includes(c))), "no log line carries a code");
}

// ---- (3) a wrong code is counted; its tries run out --------------------------
{
  const c = await ask("tries@x.com", { ip: "203.0.113.10" });
  const wrong = otherCode(c.code);
  const answers = [];
  // Each try from its own network, so the per-code bound is what refuses, not a lockout.
  for (let i = 0; i < G.emailCodeTries; i++) answers.push((await typeCode(c.cookie, wrong, `2001:db8:5:${i + 1}::1`)).status);
  ok(answers.every((s) => s === 400), `each wrong code is refused (${G.emailCodeTries} tries)`);
  const after = await typeCode(c.cookie, c.code, "2001:db8:6:1::1");
  ok(after.status === 400 && (await after.json()).restart === true, "once its tries are spent the right code no longer works");
}

// ---- (4) the network's lockout across codes -------------------------------------
{
  const ip = "192.0.2.77";
  // Fresh codes, each left one try short of spent, until the network has
  // sent its bound of wrong codes; then the right code of the last one.
  let wrongs = 0, lockedSeen = false;
  for (let round = 0; round <= G.failsPerEmail; round++) {
    const c = await ask(`lock${round}@x.com`, { ip });
    for (let i = 0; i < G.emailCodeTries - 1 && wrongs < G.failsPerEmail; i++) { await typeCode(c.cookie, otherCode(c.code), ip); wrongs++; }
    if (wrongs >= G.failsPerEmail) {
      const r = await typeCode(c.cookie, c.code, ip);
      lockedSeen = r.status === 429 && Boolean(r.headers.get("retry-after"));
      break;
    }
  }
  ok(lockedSeen, `past the network's bound even the right code is refused 429 with Retry-After (${wrongs} wrong codes)`);
  const elsewhere = await ask("lock-other@x.com", { ip: "192.0.2.200" });
  ok((await typeCode(elsewhere.cookie, elsewhere.code, "192.0.2.200")).status === 200, "another network still signs in");
}

// ---- (5) an expired code --------------------------------------------------------
{
  const c = await ask("late@x.com", { ip: "203.0.113.50" });
  clock += SIGN_IN_TTL_MS + 1;
  const r = await typeCode(c.cookie, c.code, "203.0.113.50");
  ok(r.status === 400 && (await r.json()).restart === true, "a code past its life signs nobody in");
}

// ---- (6) the pack chosen before signing in leads to its checkout, once -----------
{
  const c = await ask("buyer@x.com", { ip: "203.0.113.60", pack: "credits-50" });
  const r = await typeCode(c.cookie, c.code, "203.0.113.60");
  const C = pair(cookieNamed(r, ACCOUNT_COOKIE));
  const sj = await (await req("/credits/account/session.json", { headers: { cookie: C } })).json();
  ok(sj.continuePack === "credits-50", `signed in by code, the session names the chosen pack (${sj.continuePack})`);
  creates.length = 0;
  const buy = await req("/credits/account/buy", { method: "POST", body: { pack: sj.continuePack }, headers: { ...SAME, cookie: C } });
  const bj = await buy.json();
  ok(buy.status === 200 && /^https:\/\/checkout\.stripe\.com\//.test(bj.url) && creates.length === 1 && creates[0].line_items[0].price_data.unit_amount === CREDIT_PACKS["credits-50"].cents && creates[0].customer_email === "buyer@x.com", "the checkout opens for that pack, bound to the signed-in email");
  const sj2 = await (await req("/credits/account/session.json", { headers: { cookie: C } })).json();
  ok(!sj2.continuePack, "the chosen pack is asked for once");
  // By link: the pack rides the token.
  const tok = acct.signInToken("linker@x.com", clock, "credits-20");
  const v = await req("/credits/account/verify", { method: "POST", body: { t: tok }, form: true, headers: SAME });
  const L = pair(cookieNamed(v, ACCOUNT_COOKIE));
  const lj = await (await req("/credits/account/session.json", { headers: { cookie: L } })).json();
  ok(v.status === 303 && lj.continuePack === "credits-20", "signed in by the emailed link, the session names the chosen pack too");
  ok(typeof lj.payPhrase === "string" && /^card/.test(lj.payPhrase), `the session names how credits are paid (${lj.payPhrase})`);
  const linkMail = c.mail.text.match(/https?:\/\/\S+verify\?t=\S+/)?.[0] || "";
  const claims = acct.readToken(decodeURIComponent(linkMail.split("t=")[1] || ""));
  ok(claims?.p === "credits-50", "the emailed link carries the chosen pack");
  // A made-up pack is carried as nothing.
  const d = await ask("odd@x.com", { ip: "203.0.113.61", pack: "credits-<script>" });
  const dr = await typeCode(d.cookie, d.code, "203.0.113.61");
  const dj = await (await req("/credits/account/session.json", { headers: { cookie: pair(cookieNamed(dr, ACCOUNT_COOKIE)) } })).json();
  ok(!dj.continuePack, "a pack that is not on sale is not carried");
  // The page's script opens that checkout when the session names a pack.
  const js = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  ok(/s\.continuePack/.test(js) && /post\("\/sign-in\/code"/.test(js) && /if \(chosenPack\) b\.pack = chosenPack/.test(js), "the page script sends the pack with the email, types the code and opens the chosen pack's checkout");
  // The sign-in page names the pack being bought, only for a pack on sale now
  // (the list the server renders on the page), and how it is paid. The page
  // script is run against the real page's attributes.
  {
    const vm = await import("node:vm");
    const { creditsAccountPage } = await import("../src/credits-account-page.js");
    const html = creditsAccountPage("https://x.test", { packs: [{ id: "credits-20", usd: 20 }, { id: "credits-50", usd: 50 }], payPhrase: "card or crypto (USDC)" });
    const unesc = (v) => String(v).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const attr = (name) => unesc((html.match(new RegExp(`id="app"[^>]*\\b${name}="([^"]*)"`)) || [])[1] || "");
    const runAs = async (search) => {
      const h1 = { textContent: "Your credits balance" }, lede = { textContent: "Buy credits..." };
      const app = { hasAttribute: (n) => n === "data-api", getAttribute: (n) => ({ "data-api": "/credits/account", "data-packs": attr("data-packs"), "data-pay": attr("data-pay") })[n] ?? null, appendChild() {}, set textContent(_v) {} };
      const document = { getElementById: (id) => (id === "app" ? app : null), querySelector: (q) => (q === ".page-head h1" ? h1 : q === ".page-head .lede" ? lede : null), createElement: () => ({ setAttribute() {}, appendChild() {}, addEventListener() {} }), createTextNode: () => ({}) };
      const ctx = { document, window: {}, location: { search }, URLSearchParams, fetch: async () => ({ status: 401, json: async () => ({}) }), console };
      vm.runInNewContext(js, ctx);
      await new Promise((r) => setTimeout(r, 20));
      return { h1: h1.textContent, lede: lede.textContent };
    };
    const listed = await runAs("?pack=credits-20");
    ok(listed.h1 === "Buy $20 of credits" && listed.lede === "Sign in with your email, then pay by card or crypto. No password and no crypto needed.", `a pack on sale names its price and the pay phrase the server rendered (${listed.h1} ${listed.lede})`);
    for (const id of ["credits-999", "credits-3", "credits-100"]) {
      const r = await runAs(`?pack=${id}`);
      ok(r.h1 === "Your credits balance" && !/Buy \$/.test(r.h1), `a pack id not on sale (${id}) leaves the heading as it is (${r.h1})`);
    }
    ok(!/pay by card\b/.test(js) && !/card that paid/.test(js) && !/to your card/.test(js), "the balance page script never says card only");
  }
}

// ---- (7) the thanks page reveal, when the webhook claims first ---------------------
{
  const c = await ask("reveal@x.com", { ip: "203.0.113.70" });
  const C = pair(cookieNamed(await typeCode(c.cookie, c.code, "203.0.113.70"), ACCOUNT_COOKIE));
  creates.length = 0;
  const buy = await req("/credits/account/buy", { method: "POST", body: { pack: "credits-20" }, headers: { ...SAME, cookie: C } });
  const rc = cookieNamed(buy, REVEAL_COOKIE);
  const nonce = /^[^=]+=([A-Za-z0-9_-]{43});/.exec(rc)?.[1];
  ok(nonce && /; Path=\/credits; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/.test(rc), `the checkout sets the reveal cookie, HttpOnly, SameSite=Lax, scoped to /credits (${rc.replace(/=[A-Za-z0-9_-]{43}/, "=<nonce>")})`);
  const { REVEAL_COOKIE_MS } = await import("../src/credits-figures.js");
  ok(new RegExp(`; Max-Age=${REVEAL_COOKIE_MS / 1000}; `).test(rc), `the reveal cookie lasts REVEAL_COOKIE_MS, the life /privacy states (${REVEAL_COOKIE_MS / 1000} s)`);
  const made = creates[0];
  ok(made.metadata.credits_reveal === sha(nonce) && !JSON.stringify(made).includes(nonce), "the checkout carries only the nonce's digest");
  const id = lastId;
  pay(id);
  const hook = await cr.claim(id);
  ok(hook.status === "claimed" && !hook.key && hook.keyId, "the webhook claims first: the key is minted and not answered to it");

  const sealed = JSON.stringify(JSON.parse(readFileSync(join(DIR, "_reveals.json"), "utf8")));
  ok(!/a402_/.test(sealed), "the kept key is sealed, never stored as text");
  const none = await cr.claim(id);
  const other = await cr.claim(id, { reveal: "B".repeat(43) });
  ok(none.status === "claimed" && !none.key && other.status === "claimed" && !other.key, "a claim without the nonce, or with another browser's, never gets the key");
  const mine = await cr.claim(id, { reveal: nonce });
  ok(mine.status === "minted" && /^a402_/.test(mine.key || "") && mine.keyId === hook.keyId && (await cr.balance(mine.key))?.balanceUsd === 20, "the browser that paid gets the working key, once");
  const again = await cr.claim(id, { reveal: nonce });
  ok(again.status === "claimed" && !again.key, "a second read with the nonce gets nothing");
  ok(!Object.keys(JSON.parse(readFileSync(join(DIR, "_reveals.json"), "utf8"))).includes(id), "the sealed key is erased once shown");
  // The same browser buys again: its nonce is kept, so two tabs both reveal.
  const buy2 = await req("/credits/account/buy", { method: "POST", body: { pack: "credits-20" }, headers: { ...SAME, cookie: `${C}; ${REVEAL_COOKIE}=${nonce}` } });
  ok(buy2.status === 200 && cookieNamed(buy2, REVEAL_COOKIE).includes(nonce), "a second purchase from the same browser keeps its nonce");
  // The thanks page first: the key is answered directly and nothing is kept.
  const id2 = lastId;
  pay(id2);
  const first = await cr.claim(id2, { reveal: nonce });
  const late = await cr.claim(id2);
  ok(first.status === "minted" && /^a402_/.test(first.key) && late.status === "claimed" && !late.key && !Object.keys(JSON.parse(readFileSync(join(DIR, "_reveals.json"), "utf8"))).includes(id2), "when the thanks page claims first it gets the key and nothing is kept for later");
  // A kept key lapses.
  const buy3 = await req("/credits/account/buy", { method: "POST", body: { pack: "credits-20" }, headers: { ...SAME, cookie: `${C}; ${REVEAL_COOKIE}=${nonce}` } });
  ok(buy3.status === 200, "a third purchase opens checkout");
  const id3 = lastId;
  pay(id3);
  await cr.claim(id3);
  clock += REVEAL_KEEP_MS + 1;
  const lapsed = await cr.claim(id3, { reveal: nonce });
  ok(lapsed.status === "claimed" && !lapsed.key, "a kept key past its life is not shown");
  const keptIds = () => Object.keys(JSON.parse(readFileSync(join(DIR, "_reveals.json"), "utf8")));
  ok(!keptIds().includes(id3), "the take that finds a lapsed reveal deletes it");
  // The buying browser never comes back: nothing takes the reveal and no
  // other reveal is written, yet the sweep deletes it once it lapses.
  const fireRevealTimer = async () => { for (const fn of revealTimers) fn(); await new Promise((r) => setImmediate(r)); };
  const sweepWith = (by) => (by === "credits" ? cr.sweepReveals() : by === "account" ? acct.sweep() : fireRevealTimer());
  for (const sweepBy of ["credits", "account", "timer"]) {
    const buyN = await cr.createCheckout("credits-20", { email: `lapse-${sweepBy}@x.com`, revealDigest: sha(nonce) });
    ok(Boolean(buyN?.id), `a purchase whose browser never returns opens checkout (${sweepBy} sweep)`);
    const idN = buyN.id;
    pay(idN);
    await cr.claim(idN);
    ok(keptIds().includes(idN), `the webhook's claim keeps the sealed key (${sweepBy} sweep)`);
    const exp = Number(JSON.parse(readFileSync(join(DIR, "_reveals.json"), "utf8"))[idN]?.exp);
    ok(exp > clock && exp + REVEAL_SWEEP_MS <= clock + REVEAL_KEEP_MS, `it lapses one sweep interval before REVEAL_KEEP_MS, so the timer deletes it inside the time /privacy states (${sweepBy} sweep)`);
    await sweepWith(sweepBy);
    ok(keptIds().includes(idN), `a sweep inside its life keeps it (${sweepBy} sweep)`);
    clock += REVEAL_KEEP_MS + 1;
    await sweepWith(sweepBy);
    ok(!keptIds().includes(idN), `the ${sweepBy} sweep deletes a lapsed reveal nobody took`);
  }
  // A purchase started elsewhere (no reveal digest) is answered as before.
  creates.length = 0;
  const plain = await cr.createCheckout("credits-20", { email: "plain@x.com" });
  pay(plain.id);
  const pm = await cr.claim(plain.id);
  ok(pm.status === "minted" && /^a402_/.test(pm.key) && !creates[0].metadata.credits_reveal, "a checkout with no reveal digest mints to its first claimer, as before");
  ok(existsSync(join(DIR, "_reveals.json")), "the reveals are kept beside the key records");
  // The thanks page reads its own route with this browser's cookie.
  const thanks = readFileSync(new URL("../assets/js/credits-thanks.js", import.meta.url), "utf8");
  const srv = serverSource();
  ok(/fetch\("\/credits\/thanks\/claim\?session=" \+ encodeURIComponent\(id\), \{ credentials: "same-origin" \}\)/.test(thanks) && /app\.get\("\/credits\/thanks\/claim", claimRoute\(true\)\)/.test(srv) && /reveal: readCreditsCookie\(req, REVEAL_COOKIE\)/.test(srv), "the thanks page claims through /credits/thanks/claim, which presents the reveal cookie");
}

server.close();
acct.stopSweep();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
