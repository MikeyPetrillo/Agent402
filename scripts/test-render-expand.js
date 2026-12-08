// render's expand option against port-0 fixtures in real Chromium.
//
//   1. expandInput and withExpanded (pure): absent means false, a value that
//      is not a boolean is a 400, the revealed panels are appended under
//      their control labels, `expanded` carries the counts.
//   2. (control) without expand, the hidden text is not in the answer and
//      there is no `expanded` field.
//   3. with expand: a details accordion, an aria tab set, an aria-expanded
//      FAQ answer, a "View more" button that loads its text by script, a
//      modal closed by its close control and a native dialog closed by Escape
//      are all read, each under its control's label; a button whose name only
//      contains the words ("Preview more") is not clicked.
//   4. what may never happen: a link to another origin is not followed, a
//      script navigation is refused and the page stays, a form submit is not
//      clicked, a new window is not opened, and a click whose fetch targets
//      127.0.0.1 on another port is blocked (that server sees no request).
//   5. bounds: the click cap and the time budget end the expansion with
//      truncated: true.
// "Public" is localhost and "private" is 127.0.0.1: the network guard is
// pointed at the fixture through the test seam, and the in-process egress
// proxy honors that guard. Needs Playwright's Chromium; under CI a missing
// browser fails, it never skips.
//
//   node scripts/test-render-expand.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { __test, renderArticle } from "../src/tools/render.js";
import { expandPage, expandInput, withExpanded, EXPAND_LIMITS, EXPAND_WORDS } from "../src/tools/render-expand.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// ---- 1. pure parts -----------------------------------------------------------
ok(expandInput(undefined) === false && expandInput(false) === false && expandInput("false") === false && expandInput("") === false, "expand absent or false reads false");
ok(expandInput(true) === true && expandInput("true") === true, "expand true or \"true\" reads true");
{
  let err = null;
  try { expandInput("yes"); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && /"expand"/.test(err.message), `a non-boolean expand is a 400 naming the field (${err?.statusCode} ${err?.message})`);
}
{
  const a = { url: "u", markdown: "Body", wordCount: 1, rendered: true, untrustedContent: true };
  const w = withExpanded(a, { clicks: 2, skipped: 1, skippedReasons: { "leaves-origin": 1 }, truncated: false, panels: [{ label: "Hotel information", kind: "tab", text: "Check-in age 21" }] });
  ok(w !== a && a.markdown === "Body", "withExpanded returns a new object and leaves the article as it was");
  ok(/## Revealed content\n\n### Hotel information\n\nCheck-in age 21/.test(w.markdown), "a panel is appended under its control's label");
  ok(JSON.stringify(w.expanded) === JSON.stringify({ clicks: 2, panels: 1, skipped: 1, skippedReasons: { "leaves-origin": 1 }, truncated: false }), `expanded carries clicks, panels, skipped and truncated (${JSON.stringify(w.expanded)})`);
  ok(w.wordCount === w.markdown.split(/\s+/).filter(Boolean).length, "wordCount counts the revealed text too");
  ok(withExpanded(a, { panels: [] }).markdown === "Body", "no panel, no revealed section");
}
ok(EXPAND_LIMITS.maxClicks === 60 && EXPAND_WORDS.includes("view more") && EXPAND_WORDS.includes("hotel information"), "the click cap and the word list are the published ones");

// ---- 2..5. real Chromium -----------------------------------------------------
let chromiumOk = true, launchErr = null;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); } catch (e) { chromiumOk = false; launchErr = e; }
if (process.env.RENDER_EGRESS_PROXY_URL) {
  ok(false, "run without RENDER_EGRESS_PROXY_URL: this suite drives the in-process proxy");
} else if (!chromiumOk) {
  const msg = `Playwright Chromium is not available (${String(launchErr?.message || launchErr).split("\n")[0]})`;
  if (process.env.CI) ok(false, msg); else console.log(`SKIP - ${msg}`);
} else {
  const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });
  // The internal address a click must never reach (it would answer any origin).
  const internalHits = [];
  const internal = await listen((req, res) => { internalHits.push(req.url); res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" }); res.end("INTERNAL-SECRET"); });
  // Another origin (another port of the public name): a link there is never followed.
  const awayHits = [];
  const away = await listen((req, res) => { awayHits.push(`${req.method} ${req.url}`); res.writeHead(200, { "content-type": "text/html" }); res.end("<html><body><article><h1>AWAY PAGE</h1><p>AWAY-TEXT away page body.</p></article></body></html>"); });
  const AWAY = `http://localhost:${away.address().port}`;
  const INTERNAL = `http://127.0.0.1:${internal.address().port}`;
  const mainHits = [];
  const intro = "<h1>Seaside Test Resort</h1><p>The Seaside Test Resort sits on a quiet stretch of beach with rooms and suites for families, couples and groups traveling together.</p><p>Every room has a view of the water and a short walk to the pool, the boardwalk and the restaurants nearby.</p>";
  const page = `<!doctype html><html><head><title>Seaside Test Resort</title></head><body><main><article>${intro}
<details><summary>Pet policy</summary><p>DETAILS-PETS: no pets are allowed in any room.</p></details>
<div class="tabs"><div role="tablist">
  <button role="tab" id="t1" aria-selected="true" aria-controls="p1">Overview</button>
  <button role="tab" id="t2" aria-selected="false" aria-controls="p2">Hotel information</button>
</div>
<div role="tabpanel" id="p1">TAB-OVERVIEW: the resort overview.</div>
<div role="tabpanel" id="p2" hidden>TAB-INFO: minimum check-in age is 21.</div></div>
<h2>Questions</h2>
<button id="q1" type="button" aria-expanded="false" aria-controls="a1">Is parking free?</button>
<div id="a1" hidden>ACCORDION-PARKING: self-parking is 18 dollars per day.</div>
<button id="vm" type="button">View more</button><div id="vmout"></div>
<button id="rd" type="button">Room details</button>
<div id="modal" role="dialog" aria-modal="true" style="display:none"><p>MODAL-ROOM: whirlpool tub and private balcony, sleeps 3.</p><button type="button" aria-label="Close" id="mclose">x</button></div>
<button id="am" type="button">Amenities</button>
<dialog id="dlg"><p>DIALOG-AMEN: outdoor pool and fitness room.</p></dialog>
<button id="fq" type="button">FAQs</button>
<div id="esc" role="dialog" style="display:none"><p>ESCAPE-FAQ: the pool opens at 9.</p></div>
<button id="pv" type="button">Preview more</button><div id="pvout"></div>
<button id="sm" type="button">Show more</button><div id="smout"></div>
<button id="sa" type="button">See all</button>
<a href="${AWAY}/followed">Read more</a>
<a href="/other-page">Policies</a>
<a href="#faq" target="_blank">FAQ</a>
<form action="${AWAY}/submitted" method="post"><button>More details</button></form>
</article></main>
<script>
const $ = (id) => document.getElementById(id);
for (const t of document.querySelectorAll('[role=tab]')) t.addEventListener('click', () => {
  for (const o of document.querySelectorAll('[role=tab]')) { o.setAttribute('aria-selected', String(o === t)); $(o.getAttribute('aria-controls')).hidden = o !== t; }
});
$('q1').addEventListener('click', () => { const open = $('q1').getAttribute('aria-expanded') === 'true'; $('q1').setAttribute('aria-expanded', String(!open)); $('a1').hidden = open; });
$('vm').addEventListener('click', async () => { const r = await fetch('/more'); $('vmout').textContent = await r.text(); });
$('rd').addEventListener('click', () => { $('modal').style.display = 'block'; });
$('mclose').addEventListener('click', () => { $('modal').style.display = 'none'; });
$('am').addEventListener('click', () => $('dlg').showModal());
$('fq').addEventListener('click', () => { $('esc').style.display = 'block'; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('esc').style.display = 'none'; });
$('pv').addEventListener('click', () => { $('pvout').textContent = 'WRONG-MATCH: clicked a control whose name only contains the words'; });
$('sm').addEventListener('click', async () => { try { const r = await fetch('${INTERNAL}/secret'); $('smout').textContent = await r.text(); } catch { $('smout').textContent = 'fetch refused'; } });
$('sa').addEventListener('click', () => { location.href = '${AWAY}/scripted'; });
</script></body></html>`;
  // Many controls, each revealing its own line: for the click cap and the budget.
  const many = (n, slow) => `<!doctype html><html><head><title>Many</title></head><body><article>${intro}
${Array.from({ length: n }, (_, i) => `<button type="button" id="b${i}">Show more</button><div id="o${i}"></div>`).join("\n")}
</article><script>for (let i = 0; i < ${n}; i++) document.getElementById('b' + i).addEventListener('click', async () => {
  document.getElementById('o' + i).textContent = ${slow} ? await (await fetch('/slow-text?' + i)).text() : 'MANY-' + i;
});</script></body></html>`;
  const main = await listen((req, res) => {
    mainHits.push(`${req.method} ${req.url}`);
    const html = (b) => { res.writeHead(200, { "content-type": "text/html" }); res.end(b); };
    if (req.url === "/page") return html(page);
    if (req.url === "/more") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("VIEWMORE-LOADED: the suite sleeps 3."); }
    if (req.url === "/many") return html(many(80, false));
    if (req.url === "/slow") return html(many(40, true));
    if (req.url.startsWith("/slow-text?")) { setTimeout(() => { res.writeHead(200, { "content-type": "text/plain" }); res.end(`SLOW-${req.url.split("?")[1]}`); }, 1_000); return; }
    if (req.url === "/other-page") return html("<html><body><p>OTHER-PAGE</p></body></html>");
    res.writeHead(404); res.end();
  });
  const PUB = `http://localhost:${main.address().port}`;
  try {
    __test.setNetworkGuard({ assertPublicUrl: async (u) => new URL(u), hostIsPublic: async (h) => h === "localhost" });

    // 2. control
    const plain = await renderArticle(`${PUB}/page`);
    const plainMd = String(plain.markdown || "");
    ok(/Seaside Test Resort sits/.test(plainMd), "(control) the page renders without expand");
    ok(!/VIEWMORE-LOADED/.test(plainMd) && !/Revealed content/.test(plainMd), "(control) without expand no control is clicked: the script-loaded text is not there");
    ok(!("expanded" in plain), "(control) without expand there is no expanded field");

    // 3. expand
    const t0 = Date.now();
    const r = await renderArticle(`${PUB}/page`, { expand: true });
    const ms = Date.now() - t0;
    const md = String(r.markdown || "");
    const under = (label, marker) => new RegExp(`### ${label}\\n\\n[^#]*${marker}`).test(md);
    ok(under("Pet policy", "DETAILS-PETS"), "a closed details element is opened and read under its summary");
    ok(under("Hotel information", "TAB-INFO"), "a tab is clicked and its panel read under the tab's label");
    ok(under("Overview", "TAB-OVERVIEW"), "the selected tab's panel is read too");
    ok(under("Is parking free\\?", "ACCORDION-PARKING"), "an aria-expanded FAQ answer is read under its question");
    ok(under("View more", "VIEWMORE-LOADED"), "a View more button's script-loaded text is read under its label");
    ok(under("Room details", "MODAL-ROOM"), "a room modal is read under the button that opened it");
    ok(under("Amenities", "DIALOG-AMEN"), "a native dialog is read under the button that opened it");
    ok(under("FAQs", "ESCAPE-FAQ"), "a dialog with no close control is read under its button");
    ok(!/WRONG-MATCH/.test(md), "a control whose name only contains the words is not clicked (whole words)");
    ok(r.rendered === true && r.untrustedContent === true, "the answer keeps rendered and untrustedContent");
    const x = r.expanded || {};
    ok(Number.isInteger(x.clicks) && x.clicks >= 6 && x.clicks <= EXPAND_LIMITS.maxClicks, `expanded.clicks counts the clicks (${x.clicks})`);
    ok(x.panels >= 7, `expanded.panels counts the panels read (${x.panels})`);
    ok(x.truncated === false, `a page inside every bound is not truncated (${JSON.stringify(x)})`);
    console.log(`  expanded: ${JSON.stringify(x)} in ${ms} ms`);

    // 4. what may never happen
    ok(awayHits.length === 0, `no request reaches another origin: the off-origin link, the script navigation and the form are not followed (${JSON.stringify(awayHits)})`);
    ok(!/AWAY-TEXT|AWAY PAGE/.test(md) && /Seaside Test Resort sits/.test(md), "the answer is still the page itself");
    ok(x.skippedReasons?.["leaves-origin"] >= 1, `the off-origin link is skipped as leaves-origin (${JSON.stringify(x.skippedReasons)})`);
    ok(x.skippedReasons?.["navigates"] >= 1, "a same-origin link to another page is skipped as navigates");
    ok(x.skippedReasons?.["submits-form"] >= 1, "a form's submit button is skipped as submits-form");
    ok(x.skippedReasons?.["new-window"] >= 1, "a link that opens a new window is skipped as new-window");
    ok(x.skippedReasons?.["navigation-refused"] >= 1, "a script navigation is refused while expanding");
    ok(x.skipped === Object.values(x.skippedReasons || {}).reduce((a, b) => a + b, 0), "skipped is the sum of its reasons");
    ok(internalHits.length === 0, `a click whose fetch targets 127.0.0.1 on another port is blocked: that server sees no request (${JSON.stringify(internalHits)})`);
    ok(!/INTERNAL-SECRET/.test(md), "the internal answer is nowhere in the text");
    ok(mainHits.includes("GET /more"), "(control) a click's fetch to the page's own origin is made");
    ok(!mainHits.includes("GET /other-page"), "the same-origin link to another page is not followed");

    // Dialogs are read as dialogs and closed again, one at a time.
    const direct = await __test.withPage(`${PUB}/page`, async (p, { cdp }) => {
      const e = await expandPage(p, { cdp, budgetMs: 20_000 });
      const after = await p.evaluate(() => ({ modal: getComputedStyle(document.getElementById("modal")).display, dialog: document.getElementById("dlg").open, escapeOnly: getComputedStyle(document.getElementById("esc")).display }));
      return { e, after };
    });
    const dialogs = direct.e.panels.filter((q) => q.kind === "dialog").map((q) => q.label);
    ok(dialogs.includes("Room details") && dialogs.includes("Amenities") && dialogs.includes("FAQs"), `both dialogs are read as dialogs (${JSON.stringify(dialogs)})`);
    ok(direct.after.modal === "none" && direct.after.dialog === false && direct.after.escapeOnly === "none", `each dialog is closed after it is read: Escape, then its close control (${JSON.stringify(direct.after)})`);
    ok(!direct.e.skippedReasons["dialog-left-open"], "no dialog is left open");

    // 5. bounds, through the pool directly with smaller limits
    const capped = await __test.withPage(`${PUB}/many`, (p, { cdp }) => expandPage(p, { cdp, budgetMs: 20_000, limits: { maxClicks: 5 } }));
    ok(capped.clicks === 5 && capped.truncated === true, `the click cap stops the expansion with truncated: true (${capped.clicks} clicks, truncated ${capped.truncated})`);
    const full = await renderArticle(`${PUB}/many`, { expand: true });
    ok(full.expanded.clicks <= EXPAND_LIMITS.maxClicks && full.expanded.truncated === true, `80 controls stop at the default cap or the budget (${full.expanded.clicks} clicks, truncated ${full.expanded.truncated})`);
    const b0 = Date.now();
    const timed = await __test.withPage(`${PUB}/slow`, (p, { cdp }) => expandPage(p, { cdp, budgetMs: 2_500 }));
    const took = Date.now() - b0;
    ok(timed.truncated === true && timed.clicks >= 1 && timed.clicks <= 4, `the time budget ends the expansion (${timed.clicks} clicks, truncated ${timed.truncated})`);
    ok(timed.panels.some((p) => /SLOW-0/.test(p.text)), "a click waits for its own request to answer before its panel is read");
    ok(took < 2_500 + EXPAND_LIMITS.settleMaxMs + 8_000, `inside its budget plus one settle and the page load (${took} ms)`);
    const none = await __test.withPage(`${PUB}/page`, (p, { cdp }) => expandPage(p, { cdp, budgetMs: 500 }));
    ok(none.clicks === 0 && none.truncated === true, "with less than the minimum time left nothing is clicked and the answer says truncated");
  } finally {
    __test.setNetworkGuard(null);
    main.close(); away.close(); internal.close();
  }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
