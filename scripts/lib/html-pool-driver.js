// One process for scripts/test-html-pool.js: loads the real HTML tools (which
// parse in the HTML worker pool), runs one named scenario from argv (JSON:
// { scenario }) under the pool settings the parent put in the environment, and
// prints its result as the last JSON line. The parent passes data only.
import { HTML_TOOLS } from "../../src/tools/html-kit.js";
import { htmlPoolState, __setHtmlWorkerForTest } from "../../src/tools/html-pool.js";
import { fileURLToPath } from "node:url";
import { oursMs } from "./ours-clock.js";

const strip = HTML_TOOLS.find((t) => t.slug === "html-strip");
// Blocks nested as deep as the tools read (src/tools/html-nesting.js), many
// times over: slow to parse (a few seconds here) and under the large-page size.
const DEEP = ("<div>".repeat(500) + "x" + "</div>".repeat(500)).repeat(170);
const LARGE = "<p>" + "a".repeat(1_200_000) + "</p>";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const outcome = (p) => p.then((r) => ({ ok: true, chars: r.chars }), (e) => ({ ok: false, status: e.statusCode, message: String(e.message) }));

// Largest gap between 20 ms timer ticks while `p` runs: how long the main
// thread was unavailable to anything else.
async function lagWhile(p) {
  let last = oursMs(), worst = 0, done = false;
  const tick = setInterval(() => { const n = oursMs(); worst = Math.max(worst, n - last - 20); last = n; }, 20);
  const r = await p.finally(() => { done = true; });
  clearInterval(tick);
  return { r, worstLagMs: Math.round(worst), done };
}

const { scenario } = JSON.parse(process.argv[2] || "{}");
async function run() {
  switch (scenario) {
    case "responsive": {
      const t0 = performance.now();
      const { r, worstLagMs } = await lagWhile(outcome(strip.handler({ html: DEEP })));
      return { ...r, worstLagMs, parseMs: Math.round(performance.now() - t0) };
    }
    case "timeout": {
      const t0 = performance.now();
      const slow = await outcome(strip.handler({ html: DEEP }));
      const elapsedMs = Math.round(performance.now() - t0);
      const after = await outcome(strip.handler({ html: "<p>still works</p>" }));
      return { slow, elapsedMs, after };
    }
    // A fresh worker whose loads outlast the time limit (a busy host) still
    // answers: the limit runs from "started", not from the thread's spawn.
    case "slowLoad": {
      __setHtmlWorkerForTest(fileURLToPath(new URL("./slow-load-html-worker.js", import.meta.url)));
      const t0 = performance.now();
      const r = await outcome(strip.handler({ html: "<p>loaded late</p>", loadMs: 1500 }));
      return { ...r, elapsedMs: Math.round(performance.now() - t0) };
    }
    case "errors": {
      const missing = await outcome(strip.handler({}));
      const badSelector = await outcome(strip.handler({ html: "<p>x</p>", selector: "p[" }));
      const fine = await outcome(strip.handler({ html: "<h1>T</h1><p>a</p>" }));
      return { missing, badSelector, fine };
    }
    case "queue": {
      const jobs = [strip.handler({ html: DEEP }), strip.handler({ html: DEEP }), strip.handler({ html: DEEP })].map(outcome);
      await sleep(50);
      const state = htmlPoolState();
      return { state, results: await Promise.all(jobs) };
    }
    case "large": {
      const a = outcome(strip.handler({ html: LARGE }));
      const b = outcome(strip.handler({ html: LARGE }));
      const small = outcome(strip.handler({ html: "<p>small</p>" }));
      await sleep(30);
      const state = htmlPoolState();
      return { state, results: await Promise.all([a, b, small]) };
    }
    // Markup nested past the bound: refused before the parse (plain
    // elements), after a stack overflow or at the time limit (formatting
    // elements), and never when the depth is within the bound.
    case "nesting": {
      const md = (await import("../../src/tools/kit.js")).KIT.find((t) => t.slug === "html-to-markdown");
      const timed = async (p) => { const t0 = performance.now(); const r = await outcome(p); return { ...r, ms: Math.round(performance.now() - t0) }; };
      const deepDivs = await timed(strip.handler({ html: "<div>".repeat(20_000) + "x" }));
      const deepMarkdown = await timed(md.handler({ html: "<section>".repeat(9_000) + "x" }));
      const deepBold = await timed(md.handler({ html: "<b>".repeat(30_000) + "x" }));
      const atBound = await timed(strip.handler({ html: "<div>".repeat(500) + "x" + "</div>".repeat(500) }));
      const boldWithin = await timed(md.handler({ html: "<p><b>bold".repeat(2_000) }));
      return { deepDivs, deepMarkdown, deepBold, atBound, boldWithin, state: htmlPoolState() };
    }
    // One job, then return without process.exit: the parent checks that idle
    // workers never hold the process open.
    case "exits": return outcome(strip.handler({ html: "<p>bye</p>" }));
    default: return { error: `unknown scenario ${scenario}` };
  }
}

const result = await run();
console.log(JSON.stringify(result));
if (scenario !== "exits") process.exit(0);
