#!/usr/bin/env node
// The explainers, the guides and three reference pages say each thing once.
//
//   node scripts/test-explainer-page-words.js     (boots its own FREE_MODE server on port 0)
//
// One budget per page, in prose words (scripts/lib/page-words.js, its "main"
// mode: prose in <main>, tables, code and a closed <details> left out). Each
// limit is the page's measured count after its trim, rounded up to the next
// ten plus ten, and every one is under the count the page had before it: the
// restated payment mechanics, the helper lines and the second blurbs that
// were cut do not fit back in. A page that grows past its limit is trimmed
// (payment mechanics live on /how-to-pay, and the others link it in one
// sentence); the limit is not raised to fit new copy. /crawler also holds a
// "visible" budget, since its rules are a table and table cells are reading
// load there.
//
// With TARGET_URL set it reads that server instead (a boot of another revision).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { mainProseWords, visiblePageWords } from "./lib/page-words.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// path: [limit, the count before the trim]
export const PROSE_MAX = {
  "/glossary": [1770, 1970],
  "/101": [1430, 1724],
  "/what-is-x402": [1280, 1619],
  "/how-to-pay": [1700, 1824],
  "/what-is-mpp": [930, 1038],
  "/mpp-marketplace": [830, 872],
  "/guides": [690, 1202],
  "/guides/buying-at-volume": [1870, 1999],
  "/guides/agent-hosts": [1770, 1936],
  "/guides/content-pipeline": [960, 1033],
  "/guides/openclaw-model-provider": [720, 888],
  "/guides/x402-and-mpp": [760, 845],
  "/guides/x402-in-5-minutes": [690, 748],
  "/guides/smart-order-router": [630, 678],
  "/guides/coinbase-business-get-paid-by-agents": [610, 638],
  "/guides/x402-facilitators": [570, 613],
  "/crawler": [1510, 2316],
  "/contribute": [600, 707],
  "/markets": [380, 723],
};
export const VISIBLE_MAX = { "/crawler": [2210, 2345] };

ok(Object.values(PROSE_MAX).concat(Object.values(VISIBLE_MAX)).every(([max, before]) => max % 10 === 0 && max < before), "every limit is under the page's count before its trim");
{
  const page = (inner) => `<nav>site nav</nav><main id="main">${inner}</main><footer>footer words</footer>`;
  ok(mainProseWords(page(`<h1>One two</h1><p>three four</p><table><tr><td>cell cell</td></tr></table><pre>code</pre><details><summary>five</summary><p>closed closed</p></details>`)) === 5, "control: prose counts headings, paragraphs and a closed details' summary, never a table, code or a closed body");
}

let srv = null;
const BASE = process.env.TARGET_URL ? process.env.TARGET_URL.replace(/\/$/, "") : (srv = await bootServer({ stores: "explainer-words", env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } })).url;
try {
  for (const [path, [max]] of Object.entries(PROSE_MAX)) {
    const res = await fetch(BASE + path);
    const html = await res.text();
    const n = res.status === 200 && html.includes("<main") ? mainProseWords(html) : -1;
    ok(n > 150 && n <= max, `${path}: ${n} prose words (at most ${max})`);
    if (VISIBLE_MAX[path]) {
      const v = visiblePageWords(html).bodyWords;
      ok(v > 150 && v <= VISIBLE_MAX[path][0], `${path}: ${v} words a reader sees, table cells included (at most ${VISIBLE_MAX[path][0]})`);
    }
  }
} finally {
  if (srv) await srv.stop();
}
console.log(`\ntest-explainer-page-words: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
