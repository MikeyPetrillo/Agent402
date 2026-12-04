// browser-session: multi-step sessions in real Chromium against a port-0
// fixture site.
//
//   1. input validation (pure): actions, the first step is goto, http(s) only;
//   2. the public guard refuses every internal spelling before a page opens;
//   3. steps: goto, click (selector and text), type (+ Enter), wait, extract
//      (text, links, table), screenshot, each answering the page's state;
//      typed text is never echoed; password fields are refused;
//   4. ownership: another owner's step reads as an unknown session (404, the
//      same text as a random id); the owner reads 410 once it ended;
//   5. egress: a redirect to 127.0.0.1 or 169.254.169.254, a frame, an image
//      and a pop-up aimed at a private host never reach it; a refused hop
//      ends the session with a 400; downloads never land;
//   6. bounds: idle, lifetime and step caps (410 after), one step at a time
//      (409), the per-owner cap replaces the owner's own oldest idle session,
//      a full server frees the caller's own idle session (or one past the
//      idle timeout), never another payer's, or answers 503 with Retry-After;
//   7. a hang-up during a step closes the page;
//   8. the kit: no owner answers 403, FREE_MODE binds to the client address,
//      a session opened by an answer that was not a delivered 200 is closed;
//   9. catalog facts: identity-bound, lasting effect, wallet-only, robots-gated.
//
// "Public" is the name localhost and "private" is 127.0.0.1 for sections 3-8:
// the network guard is pointed at the fixture through render's test seam, and
// the in-process egress proxy honors that guard. Needs Playwright's Chromium;
// under CI a missing browser fails, it never skips.
//
//   node scripts/test-browser-session.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { EventEmitter } from "node:events";
import { __test as renderTest, NAVIGATION_REFUSED } from "../src/tools/render.js";
import { runSessionStep, sweepSessions, sensitiveField, __test as T, BROWSER_SESSION_LIMITS } from "../src/tools/browser-session.js";
import { robotsRefusal } from "../src/tools/robots-gate.js";
import { browserSessionInput, makeBrowserSessionHandler, browserSessionOwner, ownerKeyOf, BROWSER_SESSION_TOOLS } from "../src/tools/browser-session-kit.js";
import { isIdentityBoundRoute } from "../src/payments.js";
import { hasLastingEffect } from "../src/lasting-effect-slugs.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { ROBOTS_GATED_SLUGS } from "../src/tools/robots-gate.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const outcome = async (fn) => { try { return { value: await fn() }; } catch (e) { return { error: e }; } };
const A = ownerKeyOf("wallet:0x" + "a".repeat(40));
const B = ownerKeyOf("wallet:0x" + "b".repeat(40));
const C = ownerKeyOf("wallet:0x" + "c".repeat(40));
const D = ownerKeyOf("wallet:0x" + "d".repeat(40));
const step = (ownerKey, sessionId, input, opts) => {
  const { step: st, close } = browserSessionInput({ ...input, ...(sessionId ? { sessionId } : {}) });
  return runSessionStep({ ownerKey, sessionId, step: st, close }, opts);
};

// ---- 1. input validation ----------------------------------------------------
{
  const refused = (input) => { try { browserSessionInput(input); return null; } catch (e) { return e.statusCode; } };
  ok(refused({ action: "goto", url: "https://example.com" }) === null, "a goto with an https URL opens");
  ok(refused({ action: "click", selector: "a" }) === 400, "a new session must start with goto");
  ok(refused({ action: "fly" }) === 400, "an unknown action is refused");
  for (const u of ["file:///etc/passwd", "data:text/html,<h1>x</h1>", "chrome://settings", "javascript:alert(1)", "ftp://example.com/"]) {
    ok(refused({ action: "goto", url: u }) === 400, `goto ${u.split(":")[0]}: is refused before any browser work`);
  }
  const sid = "bs_" + "x".repeat(32);
  ok(refused({ sessionId: sid, action: "click", selector: "a", text: "b" }) === 400, "click takes exactly one of selector or text");
  ok(refused({ sessionId: sid, action: "click" }) === 400, "click needs selector or text");
  ok(refused({ sessionId: "nope", action: "screenshot" }) === 400, "a malformed sessionId is refused");
  ok(refused({ sessionId: sid, action: "wait", selector: "#x", timeoutMs: 999999 }) === 400, "wait timeout is bounded");
  ok(refused({ sessionId: sid, action: "type", selector: "#q", text: "x".repeat(2001) }) === 400, "typed text is bounded");
  ok(refused({ sessionId: sid, action: "extract", what: "images" }) === 400, "extract reads text, links or table only");
  // Fields marked or recognized as a password, one-time code or payment card.
  for (const f of [{ type: "password" }, { type: " PASSWORD " }, { autocomplete: "cc-number" }, { autocomplete: "billing cc-exp" }, { autocomplete: "cc-name" }, { autocomplete: "one-time-code" }, { autocomplete: "new-password" },
    { words: ["cardnumber"] }, { words: ["card_number"] }, { words: ["Card number"] }, { words: ["ccnum"] }, { words: ["CVV"] }, { words: ["cvc2"] }, { words: ["Security code"] }, { words: ["exp-date"] }, { words: ["Expiry"] }, { words: ["Expiration date"] },
    { words: ["MM/YY"] }, { words: ["Credit card"] }, { words: ["user_password"] }, { words: ["Passcode"] }, { words: ["One-time code"] }, { words: ["otp"] }, { words: ["Verification code"] }]) {
    ok(sensitiveField(f) === true, `a field ${JSON.stringify(f)} is refused`);
  }
  for (const f of [{ type: "text", words: ["q", "Search"] }, { type: "email", autocomplete: "email", words: ["email"] }, { words: ["city", "Expected arrival"] }, { words: ["export"] }, { words: ["card title"] }, { words: ["topic"] }, { words: ["passenger name"] }, {}]) {
    ok(sensitiveField(f) === false, `CONTROL a field ${JSON.stringify(f)} is typed into`);
  }
}

// ---- 9. catalog facts (no browser) ------------------------------------------
{
  const def = BROWSER_SESSION_TOOLS[0];
  ok(def.slug === "browser-session" && isIdentityBoundRoute(def), "browser-session is identity-bound (EVM exact only, refused on unsigned rails)");
  ok(hasLastingEffect("browser-session"), "browser-session has a lasting effect (no hang-up forgiveness, no implicit replay)");
  ok(WALLET_ONLY_SLUGS.has("browser-session"), "browser-session is wallet-only");
  ok(ROBOTS_GATED_SLUGS.includes("browser-session"), "a goto passes the robots gate");
  ok(def.modelBacked !== true && /no model/i.test(def.description), "not model-backed, and says so");
  ok(/CAPTCHA/.test(def.description) && /stays blocked/.test(def.description), "the description says CAPTCHAs and bot detection are not evaded");
  ok(/fields marked or recognized as a password, a one-time code or a payment card \(by type, autocomplete, name, id, label, aria-label or placeholder\)/.test(def.description) && /robots\.txt/.test(def.description), "the description says which fields it refuses and that every navigation reads robots.txt");
  // /terms and /privacy say what a session does with cookies, robots and what it holds.
  const { termsPage } = await import("../src/terms.js");
  const { privacyPage } = await import("../src/privacy.js");
  const flat = (h) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const terms = flat(termsPage("https://agent402.tools")), privacy = flat(privacyPage("https://agent402.tools"));
  ok(/A browser session keeps the cookies the site itself sets for the life of that session only, then discards them\./.test(terms) && /In a browser session the same check runs before every page the session opens, by a goto, a click or a submitted form\./.test(terms),
    "/terms scopes \"without cookies\" for sessions and says robots.txt is read before every page a session opens");
  const L = BROWSER_SESSION_LIMITS;
  ok(privacy.includes(`after ${L.idleMs / 60000} minutes without a step, or at ${L.lifetimeMs / 60000} minutes at most`) && privacy.includes(`for ${L.tombstoneMs / 60000} minutes`) && /tied to a hash of the paying wallet/.test(privacy) && /Typed text is never logged or echoed/.test(privacy) && /a screenshot included, is kept like any paid answer/.test(privacy),
    "/privacy names what a session holds and for how long, from the session's own limits");
}

let chromiumOk = true, launchErr = null;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); } catch (e) { chromiumOk = false; launchErr = e; }
if (process.env.RENDER_EGRESS_PROXY_URL) {
  ok(false, "run without RENDER_EGRESS_PROXY_URL: this suite drives the in-process proxy");
} else if (!chromiumOk) {
  const msg = `Playwright Chromium is not available (${String(launchErr?.message || launchErr).split("\n")[0]})`;
  if (process.env.CI) ok(false, msg); else console.log(`SKIP - ${msg}`);
} else {
  // ---- 2. the public guard (real) refuses every internal spelling -----------
  for (const u of ["http://127.0.0.1/", "http://0x7f000001/", "http://2130706433/", "http://017700000001/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/", "http://localhost/", "http://nonexistent-zz9.invalid/"]) {
    const r = await outcome(() => step(A, null, { action: "goto", url: u }));
    ok(r.error?.statusCode === 400, `goto ${u} is refused with 400 (${r.error ? r.error.statusCode : "200"})`);
  }
  ok(T.sessions.size === 0, "no session opened for a refused URL");

  const privHits = [];
  const priv = http.createServer((req, res) => { privHits.push(req.url); res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>PRIVATE</h1>"); });
  await new Promise((r) => priv.listen(0, "127.0.0.1", r));
  const privPort = priv.address().port;
  const PRIV = `http://127.0.0.1:${privPort}`;
  const typedSeen = [];
  const pub = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    const html = (body, title = "Fixture") => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`); };
    if (u.pathname === "/") return html(`<h1>Home</h1><p>Welcome to the fixture.</p><a id="next" href="/two">Second page</a> <a href="/form">Form</a> <a href="https://elsewhere.test/x">Out</a>
      <table id="t"><thead><tr><th>Name</th><th>Qty</th></tr></thead><tbody><tr><td>Apple</td><td>3</td></tr><tr><td>Pear</td><td>5</td></tr></tbody></table>
      <a id="to-loop" href="/to-loopback">loop</a> <a id="to-meta" href="/to-metadata">meta</a> <a id="dl" href="/file.bin" download>dl</a>
      <script>setTimeout(()=>{const d=document.createElement('div');d.id='late';d.textContent='Arrived';document.body.appendChild(d);},300)</script>`, "Home");
    if (u.pathname === "/two") return html("<h1>Second</h1><p>Second page text.</p>", "Second");
    if (u.pathname === "/form") return html(`<form action="/submitted" method="get"><input id="q" name="q" type="text"><input id="pw" name="pw" type="password"><input id="otp" autocomplete="one-time-code"><button type="submit">Go</button></form>`, "Form");
    if (u.pathname === "/submitted") { typedSeen.push(u.searchParams.get("q")); return html("<p>Submitted</p>", "Submitted"); }
    if (u.pathname === "/to-loopback") { res.writeHead(302, { location: `${PRIV}/via-redirect` }); return res.end(); }
    if (u.pathname === "/to-metadata") { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); return res.end(); }
    if (u.pathname === "/embeds") return html(`<h1>Embeds</h1><iframe src="${PRIV}/frame"></iframe><img src="${PRIV}/img.png"><script>window.open("${PRIV}/popup");</script>`, "Embeds");
    if (u.pathname === "/to-data") return html(`<h1>Data</h1><a id="d" href="data:text/html,<h1>inline</h1>">d</a><a id="f" href="file:///etc/passwd">f</a>`, "Data");
    if (u.pathname === "/file.bin") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=x.bin" }); return res.end(Buffer.alloc(1024)); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => pub.listen(0, "127.0.0.1", r));
  const PUB = `http://localhost:${pub.address().port}`;
  renderTest.setNetworkGuard({
    assertPublicUrl: async (raw) => {
      const u = new URL(raw);
      if (u.hostname !== "localhost") throw Object.assign(new Error("URL host could not be resolved, or resolves to a private address"), { statusCode: 400 });
      return u;
    },
    hostIsPublic: async (h) => h === "localhost",
  });
  try {
    // ---- 3. steps ----------------------------------------------------------
    const open = await outcome(() => step(A, null, { action: "goto", url: `${PUB}/` }));
    const sid = open.value?.session?.id;
    ok(open.value && /^bs_[A-Za-z0-9_-]{32}$/.test(sid || "") && open.value.session.opened === true, `goto opens a session with an unguessable id (${open.error?.message || sid})`);
    ok(open.value?.page?.title === "Home" && open.value.page.status === 200 && /Welcome to the fixture/.test(open.value.page.textPreview), "the answer carries the page state (title, status, text preview)");

    const links = await outcome(() => step(A, sid, { action: "extract", what: "links" }));
    ok(links.value?.step?.links?.some((l) => l.text === "Second page" && /\/two$/.test(l.href)) && links.value.step.linksPartial?.complete === true, `extract links (${links.error?.message || links.value?.step?.links?.length})`);
    const table = await outcome(() => step(A, sid, { action: "extract", what: "table", selector: "#t" }));
    ok(JSON.stringify(table.value?.step?.headers) === '["Name","Qty"]' && JSON.stringify(table.value?.step?.rows) === '[["Apple","3"],["Pear","5"]]', `extract table (${table.error?.message || JSON.stringify(table.value?.step)})`);
    const wait = await outcome(() => step(A, sid, { action: "wait", selector: "#late", timeoutMs: 5000 }));
    ok(wait.value?.step?.found === true, `wait for a selector that appears later (${wait.error?.message || "found"})`);
    const miss = await outcome(() => step(A, sid, { action: "wait", selector: "#never", timeoutMs: 300 }));
    ok(miss.error?.statusCode === 422 && T.sessions.has(sid), "a selector that never appears answers 422 and leaves the session open");
    const shot = await outcome(() => step(A, sid, { action: "screenshot" }));
    ok(shot.value && Buffer.from(shot.value.step.pngBase64, "base64").subarray(0, 8).toString("hex") === "89504e470d0a1a0a", `screenshot returns a PNG (${shot.error?.message || shot.value?.step?.bytes})`);
    const click = await outcome(() => step(A, sid, { action: "click", text: "Second page" }));
    ok(click.value?.step?.navigated === true && click.value.page.title === "Second", `click by text navigates (${click.error?.message || click.value?.page?.title})`);
    const back = await outcome(() => step(A, sid, { action: "goto", url: `${PUB}/form` }));
    ok(back.value?.page?.title === "Form", "goto inside an open session");
    const secret = "typed-value-zq81";
    const pw = await outcome(() => step(A, sid, { action: "type", selector: "#pw", text: secret }));
    ok(pw.error?.statusCode === 422 && /password/.test(pw.error.message) && !pw.error.message.includes(secret), "typing into a password field is refused (422) without echoing the text");
    const otp = await outcome(() => step(A, sid, { action: "type", selector: "#otp", text: "123456" }));
    ok(otp.error?.statusCode === 422 && T.sessions.has(sid), "a one-time-code field is refused too; the session stays open");
    const typed = await outcome(() => step(A, sid, { action: "type", selector: "#q", text: secret, submit: true }));
    ok(typed.value?.step?.typedChars === secret.length && typed.value.step.submitted === true && typed.value.page.title === "Submitted" && typedSeen.includes(secret), `type + Enter submits the form (${typed.error?.message || typed.value?.page?.title})`);
    ok(typed.value && !JSON.stringify(typed.value.step).includes(secret), "the step result never echoes the typed text");
    const sel = await outcome(() => step(A, sid, { action: "goto", url: `${PUB}/` }).then(() => step(A, sid, { action: "click", selector: "#next" })));
    ok(sel.value?.page?.title === "Second", "click by CSS selector");
    const txt = await outcome(() => step(A, sid, { action: "extract", what: "text" }));
    ok(/Second page text/.test(txt.value?.step?.text || "") && txt.value.step.textPartial?.complete === true, "extract text");

    // ---- 4. ownership --------------------------------------------------------
    const stepsBefore = T.sessions.get(sid)?.steps;
    const other = await outcome(() => step(B, sid, { action: "screenshot" }));
    const unknown = await outcome(() => step(B, "bs_" + "Z".repeat(32), { action: "screenshot" }));
    ok(other.error?.statusCode === 404 && unknown.error?.statusCode === 404 && other.error.message === unknown.error.message, "another payer's step on the session reads exactly like an unknown id (404)");
    ok(T.sessions.has(sid) && T.sessions.get(sid).steps === stepsBefore, `the refused step ran nothing in the owner's session (steps ${T.sessions.get(sid)?.steps})`);

    // ---- 5. egress ------------------------------------------------------------
    await step(A, sid, { action: "goto", url: `${PUB}/` });
    const loop = await outcome(() => step(A, sid, { action: "click", selector: "#to-loop" }));
    ok(loop.error?.statusCode === 400 && loop.error.message === NAVIGATION_REFUSED, `a click that redirects to 127.0.0.1 answers 400 (${loop.error ? `${loop.error.statusCode} ${loop.error.message}` : "200"})`);
    ok(!T.sessions.has(sid), "the refused navigation ended the session");
    const after = await outcome(() => step(A, sid, { action: "screenshot" }));
    const afterOther = await outcome(() => step(B, sid, { action: "screenshot" }));
    ok(after.error?.statusCode === 410 && afterOther.error?.statusCode === 404, "the owner reads 410 after it ended; another payer still reads 404");
    const meta = await outcome(async () => { const o = await step(A, null, { action: "goto", url: `${PUB}/` }); return step(A, o.session.id, { action: "click", selector: "#to-meta" }); });
    ok(meta.error?.statusCode === 400, `a redirect to 169.254.169.254 answers 400 (${meta.error?.statusCode || 200})`);
    const direct = await outcome(() => step(A, null, { action: "goto", url: `${PUB}/to-loopback` }));
    ok(direct.error?.statusCode === 400 && T.sessions.size === 0, "a goto that redirects to a private host answers 400 and opens nothing");
    const emb = await outcome(() => step(A, null, { action: "goto", url: `${PUB}/embeds` }));
    ok(emb.value?.page?.title === "Embeds", `a page with a private frame, image and pop-up loads (${emb.error?.message || "200"})`);
    await new Promise((r) => setTimeout(r, 500));
    const dataPage = await outcome(() => step(A, emb.value.session.id, { action: "goto", url: `${PUB}/to-data` }));
    const dclick = await outcome(() => step(A, emb.value.session.id, { action: "click", selector: "#d" }));
    ok(dataPage.value && (dclick.error?.statusCode === 400 || /^https?:/.test(dclick.value?.page?.url || "")), `a data: link never leaves the session on a data: page (${dclick.error?.statusCode || dclick.value?.page?.url})`);
    const reopen = T.sessions.has(emb.value.session.id) ? emb.value.session.id : (await step(A, null, { action: "goto", url: `${PUB}/to-data` })).session.id;
    const fclick = await outcome(() => step(A, reopen, { action: "click", selector: "#f" }));
    ok(fclick.error?.statusCode === 400 || /^https?:/.test(fclick.value?.page?.url || ""), `a file: link never leaves the session on a file: page (${fclick.error?.statusCode || fclick.value?.page?.url})`);
    const dlSession = (await step(A, null, { action: "goto", url: `${PUB}/` })).session.id;
    const dl = await outcome(() => step(A, dlSession, { action: "click", selector: "#dl" }));
    ok(dl.value?.page?.title === "Home" || dl.error?.statusCode === 422, `a download link leaves the page where it is (${dl.error?.message || dl.value?.page?.title})`);
    ok(privHits.length === 0, `the private host is never reached (hits: ${JSON.stringify(privHits)})`);
    await T.reset();

    // ---- 6. bounds --------------------------------------------------------------
    let clock = Date.now();
    T.setNow(() => clock);
    const s1 = (await step(A, null, { action: "goto", url: `${PUB}/two` })).session.id;
    clock += BROWSER_SESSION_LIMITS.idleMs + 1;
    const idle = await outcome(() => step(A, s1, { action: "screenshot" }));
    ok(idle.error?.statusCode === 410 && /idle/.test(idle.error.message) && !T.sessions.has(s1), `a step after the idle timeout answers 410 (${idle.error?.statusCode})`);
    const s2 = (await step(A, null, { action: "goto", url: `${PUB}/two` })).session.id;
    for (let i = 0; i < 3; i++) { clock += BROWSER_SESSION_LIMITS.idleMs - 1000; await step(A, s2, { action: "extract" }); }
    clock = T.sessions.get(s2).expiresAt + 1;
    const life = await outcome(() => step(A, s2, { action: "extract" }));
    ok(life.error?.statusCode === 410 && /lifetime/.test(life.error.message), `a step after the session lifetime answers 410 even when it was never idle (${life.error?.statusCode})`);
    T.setNow(null);
    T.setLimits({ maxSteps: 3 });
    const s3 = (await step(A, null, { action: "goto", url: `${PUB}/two` })).session.id;
    await step(A, s3, { action: "extract" });
    const last = await step(A, s3, { action: "extract" });
    ok(last.session.closed === true && last.session.closedReason === "steps" && last.session.stepsLeft === 0, "the last allowed step answers and closes the session");
    const over = await outcome(() => step(A, s3, { action: "extract" }));
    ok(over.error?.statusCode === 410, "a step past the step cap answers 410");
    T.setLimits(null);
    const s4 = (await step(A, null, { action: "goto", url: `${PUB}/` })).session.id;
    const [w1, w2] = await Promise.all([outcome(() => step(A, s4, { action: "wait", selector: "#never", timeoutMs: 1500 })), (async () => { await new Promise((r) => setTimeout(r, 200)); return outcome(() => step(A, s4, { action: "screenshot" })); })()]);
    ok(w2.error?.statusCode === 409 && w2.error.retryAfter > 0 && w1.error?.statusCode === 422, `one step at a time: a second concurrent step answers 409 with Retry-After (${w2.error?.statusCode})`);
    await T.reset();

    T.setLimits({ maxPerOwner: 1, maxSessions: 2, evictGraceMs: 60_000 });
    const a1 = (await step(A, null, { action: "goto", url: `${PUB}/two` })).session.id;
    const a2 = await step(A, null, { action: "goto", url: `${PUB}/two` });
    ok(!T.sessions.has(a1) && a2.step.replacedSessionIds?.[0] === a1, "a wallet at its cap gives up its own least recently used idle session, not a refusal");
    const b1 = (await step(B, null, { action: "goto", url: `${PUB}/two` })).session.id;
    const full = await outcome(() => step(C, null, { action: "goto", url: `${PUB}/two` }));
    ok(full.error?.statusCode === 503 && full.error.retryAfter >= 1 && T.sessions.size === 2, `a full server with no session idle past the grace answers 503 with Retry-After (${full.error?.statusCode} ${full.error?.retryAfter})`);
    // Past the grace, a full pool never closes ANOTHER payer's idle session:
    // the new payer is answered busy and both sessions stay.
    T.setLimits({ maxPerOwner: 2, maxSessions: 2, evictGraceMs: 0 });
    const d1 = await outcome(() => step(D, null, { action: "goto", url: `${PUB}/two` }));
    ok(d1.error?.statusCode === 503 && d1.error.retryAfter >= 1 && T.sessions.has(a2.session.id) && T.sessions.has(b1), `a new payer at a full pool answers 503 with Retry-After and closes nobody's session (${d1.error?.statusCode})`);
    const stillA = await step(A, a2.session.id, { action: "extract" });
    ok(stillA.session?.closed !== true, "the other payer's session still takes its next step");
    // The caller's own idle session gives its slot up.
    const a3 = await outcome(() => step(A, null, { action: "goto", url: `${PUB}/two` }));
    ok(a3.value?.session?.opened === true && !T.sessions.has(a2.session.id) && T.sessions.has(b1), "at a full pool a payer's own idle session is the one that gives its slot up");
    ok(T.tombstones.get(a2.session.id)?.reason === "evicted", "the evicted session's owner will read why it ended");
    // Another payer's session is reclaimed only once past the idle timeout.
    T.setLimits({ maxPerOwner: 2, maxSessions: 2, evictGraceMs: 0, idleMs: 0 });
    const d2 = await outcome(() => step(D, null, { action: "goto", url: `${PUB}/two` }));
    // The 15 s sweep may run during this step and end the other idle ones too.
    ok(d2.value?.session?.opened === true && T.sessions.size <= 2 && (!T.sessions.has(b1) || !T.sessions.has(a3.value.session.id)), "a session past the idle timeout (ended by the published limits) is reclaimed for a new payer");

    // An address owner key (FREE_MODE: two people behind one address share
    // it) gives up none of its sessions as the caller's own: at its cap or at
    // a full pool a newcomer is answered busy and the live session stays; one
    // past the idle timeout is replaced.
    {
      const F = ownerKeyOf("free-mode:198.51.100.7");
      const shared = (sessionId, input) => {
        const { step: st, close } = browserSessionInput({ ...input, ...(sessionId ? { sessionId } : {}) });
        return runSessionStep({ ownerKey: F, sharedOwner: true, sessionId, step: st, close });
      };
      let clock = Date.now();
      T.setNow(() => clock);
      T.setLimits({ maxPerOwner: 1, maxSessions: 4, evictGraceMs: 0 });
      const first = (await shared(null, { action: "goto", url: `${PUB}/two` })).session.id;
      clock += 1000;
      const second = await outcome(() => shared(null, { action: "goto", url: `${PUB}/two` }));
      ok(second.error?.statusCode === 429 && second.error.retryAfter >= 1 && T.sessions.has(first), `an address at its cap is answered 429 with Retry-After and its other session stays open (${second.error?.statusCode} ${second.error?.retryAfter})`);
      const stillFirst = await shared(first, { action: "extract" });
      ok(stillFirst.session?.closed !== true, "the first caller's session still takes its next step");
      clock += BROWSER_SESSION_LIMITS.idleMs + 1;
      const third = await outcome(() => shared(null, { action: "goto", url: `${PUB}/two` }));
      ok(third.value?.session?.opened === true && !T.sessions.has(first), "a session of the address past the idle timeout is replaced");
      await T.reset();
      T.setLimits({ maxPerOwner: 2, maxSessions: 2, evictGraceMs: 0 });
      clock = Date.now(); T.setNow(() => clock);
      const f1 = (await shared(null, { action: "goto", url: `${PUB}/two` })).session.id;
      const b2 = (await step(B, null, { action: "goto", url: `${PUB}/two` })).session.id;
      clock += 1000;
      const full = await outcome(() => shared(null, { action: "goto", url: `${PUB}/two` }));
      ok(full.error?.statusCode === 503 && T.sessions.has(f1) && T.sessions.has(b2), `at a full pool an address's idle session inside the idle timeout is not evicted for it (${full.error?.statusCode})`);
      // (control) a wallet's own idle session still gives its slot up at once.
      const own = await outcome(() => step(B, null, { action: "goto", url: `${PUB}/two` }));
      ok(own.value?.session?.opened === true && !T.sessions.has(b2) && T.sessions.has(f1), "(control) a wallet's own idle session still gives its slot up");
      T.setNow(null);
    }
    T.setLimits(null);
    await T.reset();

    // ---- 7. hang-up closes the page ---------------------------------------------
    const h = (await step(A, null, { action: "goto", url: `${PUB}/` })).session.id;
    const page = T.sessions.get(h).handle.page;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const hung = await outcome(() => step(A, h, { action: "wait", selector: "#never", timeoutMs: 10_000 }, { signal: ac.signal }));
    ok(hung.error?.statusCode === 499 && !T.sessions.has(h) && page.isClosed(), `a hang-up during a step answers 499 and closes the page (${hung.error?.statusCode}, closed ${page.isClosed()})`);
    ok(T.tombstones.get(h)?.reason === "caller-disconnected", "the hang-up is the recorded reason");

    // ---- 7b. the worker placement: the main service's hang-up reaches the page --
    {
      process.env.RENDER_WORKER_TOKEN = "test-worker-token-" + process.pid;
      const { app } = await import("../worker/server.js");
      const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
      process.env.RENDER_WORKER_URL = `http://127.0.0.1:${srv.address().port}`;
      const { runOnWorker } = await import("../src/worker-client.js");
      try {
        const viaWorker = (ownerKey, sessionId, input, opts) => {
          const { step: st, close } = browserSessionInput({ ...input, ...(sessionId ? { sessionId } : {}) });
          return runOnWorker("browser-session", { ownerKey, sessionId, step: st, close }, opts);
        };
        const w = await outcome(() => viaWorker(A, null, { action: "goto", url: `${PUB}/` }));
        const wid = w.value?.session?.id;
        ok(w.value?.page?.title === "Home" && T.sessions.has(wid), `the worker opens a session (${w.error?.message || wid})`);
        const wOther = await outcome(() => viaWorker(B, wid, { action: "screenshot" }));
        ok(wOther.error?.statusCode === 404, "on the worker, another owner's step reads 404");
        const wpage = T.sessions.get(wid)?.handle?.page;
        const wac = new AbortController();
        setTimeout(() => wac.abort(), 400);
        await outcome(() => viaWorker(A, wid, { action: "wait", selector: "#never", timeoutMs: 10_000 }, { signal: wac.signal }));
        const deadline = Date.now() + 5000;
        while (T.sessions.has(wid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
        ok(!T.sessions.has(wid) && wpage?.isClosed() && T.tombstones.get(wid)?.reason === "caller-disconnected", "a canceled worker call closes the session's page on the worker");
      } finally {
        delete process.env.RENDER_WORKER_URL;
        delete process.env.RENDER_WORKER_TOKEN;
        srv.close();
      }
    }

    // ---- 8. the kit ---------------------------------------------------------------
    {
      const noOwner = makeBrowserSessionHandler({ ownerOf: () => null, assertRobotsAllow: async () => {} });
      const r = await outcome(() => noOwner({ action: "goto", url: `${PUB}/` }, {}));
      ok(r.error?.statusCode === 403 && T.sessions.size === 0, "no signed payer answers 403 before any browser work");
      ok(browserSessionOwner({ ip: "203.0.113.9", headers: {} }, { FREE_MODE: "true" }) === "free-mode:203.0.113.9", "FREE_MODE binds the session to the client address");
      ok(browserSessionOwner({ ip: "203.0.113.9", headers: {} }, {}) === null, "a paid deployment with no signed payer has no owner");
      {
        const seen = [];
        const spy = makeBrowserSessionHandler({ ownerOf: (rq) => browserSessionOwner(rq, rq.env), assertRobotsAllow: async () => {}, call: async (c) => { seen.push(c); return { session: { id: "x", opened: false } }; } });
        await spy({ action: "goto", url: `${PUB}/` }, { ip: "203.0.113.9", headers: {}, env: { FREE_MODE: "true" } });
        await spy({ action: "goto", url: `${PUB}/` }, { headers: {}, env: {} }).catch(() => {});
        ok(seen[0]?.sharedOwner === true && seen.length === 1, "the kit marks a FREE_MODE address owner as shared");
        const wallet = makeBrowserSessionHandler({ ownerOf: () => "wallet:0xabc", assertRobotsAllow: async () => {}, call: async (c) => { seen.push(c); return { session: { id: "y", opened: false } }; } });
        await wallet({ action: "goto", url: `${PUB}/` }, { headers: {} });
        ok(seen[1] && seen[1].sharedOwner === undefined, "a signed payer's owner is not shared");
      }
      let robotsRead = null;
      const handler = makeBrowserSessionHandler({ ownerOf: () => "wallet:0xabc", assertRobotsAllow: async (u) => { robotsRead = u; } });
      const res = Object.assign(new EventEmitter(), { statusCode: 200, writableEnded: false });
      const out = await handler({ action: "goto", url: `${PUB}/two` }, { res, headers: {} });
      ok(robotsRead === `${PUB}/two` && out.untrustedContent === true && T.sessions.has(out.session.id), "the kit reads robots for a goto and marks the answer untrusted");
      res.statusCode = 402; res.writableEnded = true; res.emit("finish");
      await new Promise((r2) => setTimeout(r2, 300));
      ok(!T.sessions.has(out.session.id) && T.tombstones.get(out.session.id)?.reason === "not-delivered", "a session opened by an answer that ended non-200 (settlement refused) is closed");
      const res2 = Object.assign(new EventEmitter(), { statusCode: 200, writableEnded: false });
      const out2 = await handler({ action: "goto", url: `${PUB}/two` }, { res: res2, headers: {} });
      res2.writableEnded = true; res2.emit("finish"); res2.emit("close");
      await new Promise((r2) => setTimeout(r2, 100));
      ok(T.sessions.has(out2.session.id), "(control) a delivered 200 keeps the session open");
      const res3 = Object.assign(new EventEmitter(), { statusCode: 200, writableEnded: false });
      const out3 = await handler({ action: "goto", url: `${PUB}/two` }, { res: res3, headers: {} });
      res3.emit("close");
      await new Promise((r2) => setTimeout(r2, 300));
      ok(!T.sessions.has(out3.session.id), "a session whose opening answer was never delivered (connection closed) is closed");
    }

    // ---- 10. concurrent opens hold exactly the limits ------------------------------
    {
      await T.reset();
      T.setLimits({ evictGraceMs: 600_000 });
      const owners = [A, B, C, D];
      const tries = await Promise.all(Array.from({ length: 12 }, (_, i) => outcome(() => step(owners[i % 4], null, { action: "goto", url: `${PUB}/two` }))));
      const opened = tries.filter((x) => x.value?.session?.opened);
      const perOwner = owners.map((o) => [...T.sessions.values()].filter((x) => x.ownerKey === o).length);
      ok(opened.length === BROWSER_SESSION_LIMITS.maxSessions && T.sessions.size === BROWSER_SESSION_LIMITS.maxSessions && perOwner.every((n) => n <= BROWSER_SESSION_LIMITS.maxPerOwner),
        `12 concurrent opens give exactly ${BROWSER_SESSION_LIMITS.maxSessions} sessions, at most ${BROWSER_SESSION_LIMITS.maxPerOwner} per wallet (opened ${opened.length}, held ${T.sessions.size}, per wallet ${perOwner.join("/")})`);
      ok(tries.filter((x) => x.error).every((x) => [429, 503].includes(x.error.statusCode) && x.error.retryAfter >= 1), `the others answer busy with Retry-After (${[...new Set(tries.filter((x) => x.error).map((x) => x.error.statusCode))].join(",")})`);
      const sameOwner = await Promise.all(Array.from({ length: 6 }, () => outcome(() => step(A, null, { action: "goto", url: `${PUB}/two` }))));
      ok([...T.sessions.values()].filter((x) => x.ownerKey === A).length <= BROWSER_SESSION_LIMITS.maxPerOwner && T.sessions.size <= BROWSER_SESSION_LIMITS.maxSessions, `six concurrent opens by one wallet keep it at its cap (${[...T.sessions.values()].filter((x) => x.ownerKey === A).length}, ${sameOwner.filter((x) => x.value).length} answered)`);
      T.setLimits(null);
      await T.reset();
    }

    // ---- 11. a hang-up while the page opens leaves no session ------------------------
    {
      const { openGuardedSessionPage } = await import("../src/tools/render.js");
      let ctx = null;
      T.setOpenPage(async (o) => { const h = await openGuardedSessionPage(o); ctx = h.context; await new Promise((r) => setTimeout(r, 400)); return h; });
      const hac = new AbortController();
      setTimeout(() => hac.abort(), 100);
      const r = await outcome(() => step(A, null, { action: "goto", url: `${PUB}/two` }, { signal: hac.signal }));
      T.setOpenPage(null);
      let ctxOpen = true;
      try { await ctx.newPage(); } catch { ctxOpen = false; }
      ok(r.error?.statusCode === 499 && T.sessions.size === 0 && ctxOpen === false, `a hang-up while the page opens answers 499, holds no session and closes the page (${r.error?.statusCode}, ${T.sessions.size} held, context open ${ctxOpen})`);
      // The kit: a connection already closed when the answer comes back.
      const handler = makeBrowserSessionHandler({ ownerOf: () => "wallet:0xabc", assertRobotsAllow: async () => {} });
      const res = Object.assign(new EventEmitter(), { statusCode: 200, writableEnded: false, destroyed: false });
      const p = handler({ action: "goto", url: `${PUB}/two` }, { res, headers: {} });
      res.destroyed = true; // closed while the page opened; its close event went to nobody yet
      const out = await p;
      await new Promise((r2) => setTimeout(r2, 300));
      ok(!T.sessions.has(out.session.id), "a session whose connection was already gone when its answer returned is closed");
      await T.reset();
    }

    // ---- 12. one deadline over the whole step; a stuck session is reclaimed -----------
    {
      const spin = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<!doctype html><title>t</title><body>x<script>addEventListener('load',()=>setTimeout(()=>{for(;;){}},50))</script></body>"); });
      await new Promise((r) => spin.listen(0, "127.0.0.1", r));
      // Each bound alone: the step deadline with reads that would wait a
      // minute, then the read bound with a step deadline of a minute.
      for (const [label, limits] of [["the step deadline", { stepDeadlineMs: 3000, readTimeoutMs: 60_000 }], ["each read's own bound", { stepDeadlineMs: 60_000, readTimeoutMs: 1000 }]]) {
        T.setLimits({ ...limits, settleMs: 500, closeTimeoutMs: 2000 });
        const t0 = Date.now();
        const r = await Promise.race([outcome(() => step(A, null, { action: "goto", url: `http://localhost:${spin.address().port}/` })), new Promise((res) => setTimeout(() => res({ hung: true }), 15_000))]);
        const took = Date.now() - t0;
        ok(!r.hung && took < 8000 && [...T.sessions.values()].every((x) => !x.busy), `${label}: a page that busy-loops after load answers in time (${r.hung ? "hung" : `${r.error?.statusCode || 200} in ${took} ms`}) and leaves no session busy`);
        T.setLimits(null);
        await T.reset();
      }
      spin.close();
      await T.reset();
      // A session still marked busy far past the deadline is reclaimed.
      const fake = { id: "bs_" + "S".repeat(32), ownerKey: A, createdAt: 0, lastUsed: Date.now(), expiresAt: Date.now() + 600_000, steps: 1, busy: true, stepStartedAt: Date.now() - BROWSER_SESSION_LIMITS.stepDeadlineMs - BROWSER_SESSION_LIMITS.stuckGraceMs - 1, closed: false, handle: null };
      T.sessions.set(fake.id, fake);
      await sweepSessions();
      ok(!T.sessions.has(fake.id) && T.tombstones.get(fake.id)?.reason === "stuck", "the sweeper reclaims a session busy past its deadline");
      const fresh = { ...fake, id: "bs_" + "F".repeat(32), stepStartedAt: Date.now() };
      T.sessions.set(fresh.id, fresh);
      await sweepSessions();
      ok(T.sessions.has(fresh.id), "(control) a session busy inside its deadline is kept");
      T.sessions.delete(fresh.id);
    }

    // ---- 13. bounds hold where the page cannot rewrite them -----------------------------
    {
      const N = 5_000_000;
      const tamper = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        const rows = Array.from({ length: 400 }, (_, i) => `<tr>${Array.from({ length: 40 }, () => `<td>${"c".repeat(400)}</td>`).join("")}</tr>`).join("");
        const links = Array.from({ length: 400 }, (_, i) => `<a href="/l${i}">${"t".repeat(300)}</a>`).join("");
        res.end(`<!doctype html><title>${"T".repeat(1000)}</title><body><p>hi</p>${links}<table>${rows}</table><script>
          const big = 'a'.repeat(${N});
          Object.defineProperty(HTMLElement.prototype, 'innerText', { get(){ return big; } });
          const S = String.prototype.slice; String.prototype.slice = function(a,b){ return String(this); };
          Array.prototype.slice = function(){ return this; };
          Array.from = function(x){ return Array.prototype.concat.apply([], Array(50).fill(Array.prototype.map.call(x, (v) => v))); };
        </script></body>`);
      });
      await new Promise((r) => tamper.listen(0, "127.0.0.1", r));
      const rss0 = process.memoryUsage().rss;
      const o = await step(A, null, { action: "goto", url: `http://localhost:${tamper.address().port}/` });
      const L = BROWSER_SESSION_LIMITS;
      ok(o.page.textPreview.length <= L.textPreviewChars && o.page.title.length <= 300, `the state read is cut where the page cannot reach (${o.page.textPreview.length} preview, ${o.page.title.length} title)`);
      ok(o.page.textPreview.startsWith("hi") && !/^a{50}/.test(o.page.textPreview), `the page's rewritten innerText is not what is read: the isolated world reads the real text (${JSON.stringify(o.page.textPreview.slice(0, 20))})`);
      const t = await step(A, o.session.id, { action: "extract", what: "table" });
      ok(t.step.rows.length <= L.maxTableRows && t.step.rows.every((r) => r.length <= L.maxTableCols && r.every((c) => c.length <= L.maxCellChars)) && t.step.rowsPartial?.complete === false, `table rows, columns and cells stay in bounds (${t.step.rows.length} rows, ${t.step.rows[0]?.length} cols)`);
      const l = await step(A, o.session.id, { action: "extract", what: "links" });
      ok(l.step.links.length <= L.maxLinks && l.step.links.every((x) => x.text.length <= 200 && x.href.length <= 2000), `links stay in bounds (${l.step.links.length})`);
      const x = await step(A, o.session.id, { action: "extract", what: "text" });
      ok(x.step.text.length <= L.maxTextChars, `extract text stays in bounds (${x.step.text.length})`);
      const bytes = JSON.stringify([o, t, l, x]).length;
      ok(bytes < 3_000_000 && process.memoryUsage().rss - rss0 < 300e6, `the answers stay small (${bytes} bytes; rss +${Math.round((process.memoryUsage().rss - rss0) / 1e6)} MB)`);
      tamper.close();
      await T.reset();
    }

    // ---- 13b. Node cuts every field again, whatever the read returned -----------------
    {
      const huge = "z".repeat(3_000_000);
      const many = Array.from({ length: 5000 }, () => ({ text: huge.slice(0, 50_000), href: `https://x.test/${huge.slice(0, 50_000)}` }));
      const fakePage = {
        url: () => `https://x.test/${huge}`, goto: async () => ({ status: () => 200 }), waitForLoadState: async () => {}, viewportSize: () => ({ width: 1280, height: 800 }),
        locator: () => ({ count: async () => 1, first() { return this; } }),
        evaluate: async (fn, arg) => {
          const src = String(fn);
          if (/textPreview/.test(src)) return { title: huge, textChars: 9, textPreview: huge };
          if (/a\[href\]/.test(src)) return { links: many, matched: 5000 };
          if (/maxCell/.test(src)) return { headers: Array(500).fill(huge.slice(0, 10_000)), rows: Array.from({ length: 2000 }, () => Array(500).fill(huge.slice(0, 10_000))), matched: 2000 };
          return { text: huge, chars: 1 };
        },
      };
      T.setOpenPage(async () => ({ page: fakePage, nav: { assertAllowed: async () => {} }, cdp: null, context: { close: async () => {} } }));
      try {
        const L = BROWSER_SESSION_LIMITS;
        const o = await step(A, null, { action: "goto", url: `${PUB}/` });
        ok(o.page.textPreview.length === L.textPreviewChars && o.page.title.length === 300 && o.page.url.length <= 2000, `Node cuts the state read (${o.page.textPreview.length}, ${o.page.title.length}, ${o.page.url.length})`);
        const x = await step(A, o.session.id, { action: "extract", what: "text" });
        ok(x.step.text.length === L.maxTextChars && x.step.textChars >= x.step.text.length, `Node cuts extracted text (${x.step.text.length})`);
        const l = await step(A, o.session.id, { action: "extract", what: "links" });
        ok(l.step.links.length === L.maxLinks && l.step.links.every((k) => k.text.length <= 200 && k.href.length <= 2000), `Node cuts the links (${l.step.links.length})`);
        const t = await step(A, o.session.id, { action: "extract", what: "table" });
        ok(t.step.rows.length === L.maxTableRows && t.step.headers.length === L.maxTableCols && t.step.rows.every((r) => r.length === L.maxTableCols && r.every((c) => c.length <= L.maxCellChars)), `Node cuts the table (${t.step.rows.length} x ${t.step.rows[0]?.length})`);
      } finally {
        T.setOpenPage(null);
        await T.reset();
      }
    }

    // ---- 14. robots.txt on every main-frame navigation ----------------------------------
    {
      const hits = [];
      const site = http.createServer((req, res) => {
        hits.push(req.url);
        const html = (b, t = "R") => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<!doctype html><title>${t}</title><body>${b}</body>`); };
        if (req.url === "/") return html(`<a id="b" href="/blocked/page">blocked</a><a id="ok" href="/open">open</a><a id="rd" href="/to-blocked">redirect</a><form action="/blocked/search"><input id="q" name="q"></form>`, "Robots home");
        if (req.url === "/open") return html("open", "Open");
        if (req.url === "/to-blocked") { res.writeHead(302, { location: "/blocked/landing" }); return res.end(); }
        return html("blocked content", "Blocked");
      });
      await new Promise((r) => site.listen(0, "127.0.0.1", r));
      const ORIG = `http://localhost:${site.address().port}`;
      const read = [];
      T.setRobots(async (u) => { read.push(u); const p = new URL(u).pathname; if (p.startsWith("/blocked")) throw robotsRefusal({ robotsUrl: `${new URL(u).origin}/robots.txt`, rule: "Disallow: /blocked" }); return { allowed: true }; });
      try {
        const o = await step(A, null, { action: "goto", url: `${ORIG}/` });
        const sidR = o.session.id;
        ok(read.includes(`${ORIG}/`), "the session's own goto is read against robots.txt");
        const c = await outcome(() => step(A, sidR, { action: "click", selector: "#b" }));
        ok(c.error?.statusCode === 403 && c.error.robotsDisallowed === true && /still open/.test(c.error.message) && T.sessions.has(sidR) && !hits.includes("/blocked/page"), `a click onto a disallowed path answers 403, is never requested and keeps the session (${c.error?.statusCode} ${c.error?.message?.slice(0, 80)})`);
        const typedR = await outcome(() => step(A, sidR, { action: "type", selector: "#q", text: "x", submit: true }));
        ok(typedR.error?.statusCode === 403 && T.sessions.has(sidR) && !hits.some((h) => h.startsWith("/blocked/search")), `a typed submit onto a disallowed path answers 403 and is never requested (${typedR.error?.statusCode} ${typedR.error?.message?.slice(0, 120)})`);
        const g = await outcome(() => step(A, sidR, { action: "goto", url: `${ORIG}/blocked/x` }));
        ok(g.error?.statusCode === 403 && T.sessions.has(sidR) && !hits.includes("/blocked/x"), `a goto onto a disallowed path inside a session answers 403 (${g.error?.statusCode})`);
        const fine = await outcome(() => step(A, sidR, { action: "click", selector: "#ok" }));
        ok(fine.value?.page?.title === "Open", `(control) after a refusal the session navigates to an allowed path (${fine.error?.statusCode} ${fine.error?.message?.slice(0, 120) || fine.value?.page?.title})`);
        await step(A, sidR, { action: "goto", url: `${ORIG}/` });
        const rd = await outcome(() => step(A, sidR, { action: "click", selector: "#rd" }));
        ok(rd.error?.statusCode === 403 && !T.sessions.has(sidR) && T.tombstones.get(sidR)?.reason === "robots-refused", `a redirect onto a disallowed path answers 403 and ends the session (${rd.error?.statusCode}, ${T.tombstones.get(sidR)?.reason})`);
      } finally {
        T.setRobots(null);
        site.close();
        await T.reset();
      }
    }

    // ---- 15. card fields beyond the marked ones; typed text never logged ----------------
    {
      const form = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Pay</title><body><form>
          <input id="cn" name="cardnumber"><label for="lbl">Card number</label><input id="lbl" name="f2">
          <label>CVV <input id="wrapped" name="f3"></label><input id="exp" placeholder="MM/YY"><input id="sec" aria-label="Security code">
          <input id="city" name="city"></form></body>`);
      });
      await new Promise((r) => form.listen(0, "127.0.0.1", r));
      const o = await step(A, null, { action: "goto", url: `http://localhost:${form.address().port}/` });
      for (const sel of ["#cn", "#lbl", "#wrapped", "#exp", "#sec"]) {
        const r = await outcome(() => step(A, o.session.id, { action: "type", selector: sel, text: "4242424242424242" }));
        ok(r.error?.statusCode === 422 && /marked or recognized as a password, a one-time code or a payment card/.test(r.error.message) && !r.error.message.includes("4242"), `typing into ${sel} is refused (${r.error?.statusCode})`);
      }
      const logged = [];
      const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
      for (const k of Object.keys(orig)) console[k] = (...a) => { logged.push(a.map(String).join(" ")); };
      let okCity;
      try { okCity = await outcome(() => step(A, o.session.id, { action: "type", selector: "#city", text: "secret-city-zq9" })); } finally { Object.assign(console, orig); }
      ok(okCity.value?.step?.typedChars === 15, `(control) an ordinary field is typed into (${okCity.error?.message || "typed"})`);
      ok(!logged.some((l) => l.includes("secret-city-zq9")) && !JSON.stringify(okCity.value).includes("secret-city-zq9"), "the typed text is never logged or echoed");
      form.close();
      await T.reset();
    }
  } finally {
    renderTest.setNetworkGuard(null);
    await T.reset();
    T.stopSweeper();
    pub.close();
    priv.close();
  }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
