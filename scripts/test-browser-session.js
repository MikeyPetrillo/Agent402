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
//      a full server evicts past the grace or answers 503 with Retry-After;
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
import { runSessionStep, __test as T, BROWSER_SESSION_LIMITS } from "../src/tools/browser-session.js";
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
    if (u.pathname === "/submitted") { typedSeen.push(u.searchParams.get("q")); return html(`<p>Got ${String(u.searchParams.get("q") || "").length} chars</p>`, "Submitted"); }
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
    await step(B, null, { action: "goto", url: `${PUB}/two` });
    const full = await outcome(() => step(C, null, { action: "goto", url: `${PUB}/two` }));
    ok(full.error?.statusCode === 503 && full.error.retryAfter >= 1 && T.sessions.size === 2, `a full server with no session idle past the grace answers 503 with Retry-After (${full.error?.statusCode} ${full.error?.retryAfter})`);
    T.setLimits({ maxPerOwner: 1, maxSessions: 2, evictGraceMs: 0 });
    const d1 = await outcome(() => step(D, null, { action: "goto", url: `${PUB}/two` }));
    ok(d1.value?.session?.opened === true && T.sessions.size === 2, "past the grace the idle-longest session is evicted for a new payer");
    ok(T.tombstones.get(a2.session.id)?.reason === "evicted", "the evicted session's owner will read why it ended");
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
