// No list of unknown length is spread into Math.max, Math.min, push, unshift,
// String.fromCharCode or String.fromCodePoint.
//
// Why: a spread puts every element on the call stack, and past roughly a
// hundred thousand elements the call throws a RangeError (a reconcile of 130k
// file sales once never loaded; a timing suite broke CI the same way). Lists
// that grow with data are read with maxOf, minOf, pushAll and unshiftAll
// (src/spread-safe.js, copied to mcp/, services/live/lib/ and scripts/lib/), which give the
// same answers with a loop. This scan reads every tracked source and script
// and fails a spread argument to those calls unless it is provably small:
//   - an array literal with no spread inside it, alone or followed by .map,
//     .filter or .slice (its length is the literal's), or
//   - an entry in ALLOW below with the reason its list is bounded.
// A listed entry that no longer exists fails too. Comments are not read.
//
//   node scripts/test-no-unbounded-spread.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

/** "file|call|spread expression (first 60 characters)" -> why the list is small. */
export const ALLOW = {
  "src/integration-pages.js|.push|(await toolMessages(msg))": "sample code printed on a page: one message per tool call of one model turn",
  "src/quickstart.js|.push|(await toolMessages(message))": "sample code printed on a page: one message per tool call of one model turn",
  "src/pages.js|.push|(evmOnly && tool.longRunning && !hasOnly ? [[` over x402 wit": "a conditional written in place that yields one pair or none",
  "tollbooth/features.test.js|Math.max|g.stats().agents.unmatched.map((r) => r.userAgent.length)": "the unmatched list is capped by the tollbooth (a few dozen rows)",
  "tollbooth/settings.js|Math.max|rows.map((s) => s.env.length)": "one row per setting in the package's own table (a few dozen)",
  "mcp/test.js|Math.max|fixed": "one number per catalog tool (500+ tools, far under the limit)",
  "openclaw/test-real-install.js|Math.max|paid.map((s) => s.chars)": "one entry per paid prompt in one test install (a handful)",
  "scripts/doc-links.js|.push|md(\"wiki\")": "the markdown files of the wiki tree (a few hundred at most)",
  "scripts/doc-links.js|.push|md(\"docs\")": "the markdown files of the docs tree (a few hundred at most)",
  "scripts/gen-listing-readings.js|String.fromCodePoint|cps": "the code points of one named character reference (one or two)",
  "scripts/gen-third-party-notices.js|.push|LGPL_NOTICE": "a fixed notice text's lines",
  "scripts/gen-third-party-notices.js|.push|IJG_NOTICE": "a fixed notice text's lines",
  "scripts/gen-third-party-notices.js|.push|readFileSync(join(ROOT, \"scripts/lib/libpg-query-notice.txt\"": "the lines of one committed notice file",
  "scripts/gen-third-party-notices.js|.push|published.map(declared)": "one line per published package of this repo (about ten)",
  "scripts/gen-third-party-notices.js|.push|tracked(\"*pyproject.toml\").map(pyDeps)": "one entry per Python project file in this repo (a handful)",
  "scripts/gen-third-party-notices.js|.push|[...notes].sort().map((n) => ` ${n}`)": "one line per distinct license note (a few dozen)",
  "scripts/lib/ci-workflow.js|.push|body.map((b) => (b.trim() === \"\" ? \"\" : pad + b))": "the lines of one workflow step's script block",
  "scripts/lib/gif-file.js|.push|bytes.slice(i, i + 255)": "one GIF data sub-block, at most 255 bytes by the format",
  "scripts/render-film.js|.push|call.layers": "the layers of one film scene (a handful)",
  "scripts/render-film.js|.push|ctx.tools.map((_, i) => ({ id: `c${i}`, from: t3 + 0.2 + i *": "one cue per tool a film scene shows (a handful)",
  "scripts/render-film.js|.push|ctx.chains.map((_, i) => ({ id: `ch${i}`, from: t4 + 0.2 + i": "one cue per chain a film scene shows (a handful)",
  "scripts/test-image.js|.push|part": "one test image chunk's bytes from a small fixture",
  "scripts/test-image.js|.push|blobs": "the parts of one small fixture image",
  "scripts/test-lookback-stats.js|.push|CANDLE(k)": "one fixture candle's fields",
  "scripts/test-pack-copy-modes.js|.push|(c.steps || [])": "the steps of one skill pack's copy (under ten)",
  "scripts/test-phone-ux.js|Math.max|[...d.children].map((e) => e.getBoundingClientRect().bottom)": "the children of one page element, read inside the browser page where no module can be imported",
  "scripts/test-price-prose.js|.push|(c.steps || []).map((w, i) => [`page step ${i + 1}`, w])": "the steps of one skill pack's copy (under ten)",
  "scripts/test-receipt-streams.js|.push|(tail ? [tail] : [])": "zero or one element, by the conditional",
  "scripts/test-seller-text-readers.js|.push|sellers.flatMap((s) => [`/api/index?seller=${s.host}`, `/api": "a few routes per fixture seller (under a dozen sellers)",
  "scripts/test-a11y-controls.js|Math.min|grounds(el, el.parentElement).map((g) => ratio(col, g))": "the backgrounds behind one element, read inside the browser page where no module can be imported",
  "scripts/test-a11y-controls.js|Math.min|grounds(box, box.parentElement).map((g) => ratio(col, g))": "the backgrounds behind one element, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.max|window.__long": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.max|ls.map((x) => x.bottom)": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.max|gaps": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.max|ends": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.max|cols": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.min|cols": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.max|ls.map((x) => x.top)": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.max|w": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-phone-ux.js|Math.min|w.slice(0, -1)": "one block's lines, boxes or timings, read inside the browser page where no module can be imported",
  "scripts/test-sticky-chrome.js|Math.max|links.map((a) => a.getBoundingClientRect().right)": "the links of one header, read inside the browser page where no module can be imported",
  "scripts/test-sticky-chrome.js|Math.max|right": "the links of one header, read inside the browser page where no module can be imported",
  "scripts/test-wrap-quality.js|Math.max|lines.map((l) => l.w)": "the lines of one text block, read inside the browser page where no module can be imported",
  "scripts/test-wrap-quality.js|Math.max|kids.map((c) => c.getBoundingClientRect().right)": "the cards of one grid, read inside the browser page where no module can be imported",
  "src/script-page.js|.push|r.pages": "text of the example script the page prints for a reader (one crawl page of at most 20 results per call), not code this server runs",
  "src/tools/page-images.js|.push|fromSrcset(img.getAttribute(\"srcset\"))": "the candidates of one srcset attribute, read inside the browser page where no module can be imported",
  "src/tools/page-images.js|.push|fromSrcset(s.getAttribute(\"srcset\"))": "the candidates of one srcset attribute, read inside the browser page where no module can be imported",
  "src/tools/page-images.js|.push|fromSrcset(value)": "the candidates of one srcset attribute, read inside the browser page where no module can be imported",
  "workers/status-probe/src/index.js|Math.min|ages": "one age per status source of one component (a handful); the Worker bundles alone, so it keeps no shared module",
  "workers/status-probe/src/index.js|.push|batch": "one page of the issue list, at most ISSUE_LIST_PAGE rows",
};

const CALL = /(Math\.max|Math\.min|\.push|\.unshift|String\.fromCharCode|String\.fromCodePoint)\(/g;
/** When a string, comment or regex literal starts at `j`, the index of its
 *  last character; otherwise -1. A slash after a value (a name, a number, a
 *  closing bracket) is division, not a regex. */
function skipToken(t, j) {
  const c = t[j];
  if (c === '"' || c === "'" || c === "`") {
    for (let k = j + 1; k < t.length; k++) { if (t[k] === "\\") { k++; continue; } if (t[k] === c) return k; }
    return t.length - 1;
  }
  if (c !== "/") return -1;
  if (t[j + 1] === "/") { const e = t.indexOf("\n", j); return e < 0 ? t.length - 1 : e - 1; }
  if (t[j + 1] === "*") { const e = t.indexOf("*/", j + 2); return e < 0 ? t.length - 1 : e + 1; }
  let p = j - 1; while (p >= 0 && /\s/.test(t[p])) p--;
  if (p >= 0 && /[\w$)\]]/.test(t[p])) return -1;
  let cls = false;
  for (let k = j + 1; k < t.length; k++) {
    const ck = t[k];
    if (ck === "\\") { k++; continue; }
    if (ck === "\n") return -1;
    if (cls) { if (ck === "]") cls = false; continue; }
    if (ck === "[") cls = true; else if (ck === "/") return k;
  }
  return -1;
}
/** Index just past the bracket group that opens at `i`, or -1. */
function closeOf(t, i) {
  let d = 0;
  for (let j = i; j < t.length; j++) {
    const c = t[j];
    const sk = skipToken(t, j); if (sk >= 0) { j = sk; continue; }
    if ("([{".includes(c)) d++;
    else if (")]}".includes(c)) { d--; if (d === 0) return j + 1; }
  }
  return -1;
}
/** Whether a spread expression is an array literal (no spread in it), alone or with .map/.filter/.slice after it. */
export function provablySmall(expr) {
  const e = expr.trim();
  if (!e.startsWith("[")) return false;
  const end = closeOf(e, 0);
  if (end < 0 || /\.\.\./.test(e.slice(0, end))) return false;
  const rest = e.slice(end).trim();
  return rest === "" || /^\.(?:map|filter|slice)\(/.test(rest);
}
/** The spread arguments of the listed calls in one source text: [{ call, expr, line }]. */
export function spreadSites(t) {
  const out = [];
  // Comment spans, from one pass that steps over strings and regex literals.
  const spans = [];
  for (let i = 0; i < t.length; i++) {
    const k = skipToken(t, i);
    if (k < 0) continue;
    if (t[i] === "/" && (t[i + 1] === "/" || t[i + 1] === "*")) spans.push([i, k]);
    i = k;
  }
  const inComment = (at) => spans.some(([a, b]) => at >= a && at <= b);
  for (const m of t.matchAll(CALL)) {
    if (inComment(m.index)) continue;
    let i = m.index + m[0].length, depth = 0, argStart = i;
    for (; i < t.length; i++) {
      const c = t[i];
      const sk = skipToken(t, i); if (sk >= 0) { i = sk; continue; }
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) { if (depth === 0) break; depth--; }
      else if (c === "," && depth === 0) argStart = i + 1;
      else if (depth === 0 && t.startsWith("...", i) && t.slice(argStart, i).trim() === "") {
        let j = i + 3, d = 0;
        for (; j < t.length; j++) {
          const cj = t[j];
          const sk = skipToken(t, j); if (sk >= 0) { j = sk; continue; }
          if ("([{".includes(cj)) d++; else if (")]}".includes(cj)) { if (d === 0) break; d--; } else if (cj === "," && d === 0) break;
        }
        out.push({ call: m[1], expr: t.slice(i + 3, j).replace(/\s+/g, " ").trim(), line: t.slice(0, m.index).split("\n").length });
        i = j - 1;
      }
    }
  }
  return out;
}

// Controls: the reader finds each written form and passes the small ones.
ok(spreadSites("const hi = Math.max(...rows.map((r) => r.ts));").length === 1 && spreadSites("out.push(...more);").length === 1
  && spreadSites("Math.min(0, ...xs)").length === 1 && spreadSites("String.fromCharCode(...bytes)").length === 1,
  "control: a spread into each listed call is read, first argument or later");
ok(spreadSites("// lowest ts was taken with Math.min(...spread)\nconst y = 1;").length === 0 && spreadSites("/** target.push(...list) without spreading */\nconst z = 1;").length === 0 && spreadSites("const lo = minOf(xs);").length === 0,
  "control: a comment and a helper call are not read");
ok(provablySmall("[a, b]") && provablySmall("[DB_FILE, `${DB_FILE}-wal`].map((f) => f.length)") && !provablySmall("[...set]") && !provablySmall("[...set].map((x) => x)") && !provablySmall("rows"),
  "control: an array literal (alone or mapped) is small; a literal holding a spread and a bare list are not");

// The helpers answer as the spread forms do, on a list the spread form cannot read.
const H = await import("./lib/spread-safe.js");
const same = (a, b) => Object.is(a, b);
ok(same(H.maxOf([]), Math.max()) && same(H.minOf([]), Math.min()) && same(H.maxOf([3, "7", 2]), Math.max(3, "7", 2)) && Number.isNaN(H.maxOf([1, NaN, 2])) && same(H.minOf(new Set([4, -1])), -1),
  "maxOf and minOf answer as Math.max and Math.min (empty, coercion, NaN, any iterable)");
const big = Array.from({ length: 300_000 }, (_, i) => i);
let threw = false; try { Math.max(...big); } catch { threw = true; }
const arr = [1]; H.pushAll(arr, big); const self = [1, 2]; H.pushAll(self, self); const un = [9]; H.unshiftAll(un, [1, 2]);
ok(threw && H.maxOf(big) === 299_999 && H.minOf(big) === 0 && arr.length === 300_001 && arr[300_000] === 299_999 && self.join() === "1,2,1,2" && un.join() === "1,2,9",
  "on 300k elements the spread throws and the helpers answer; pushAll appends in order (itself included), unshiftAll prepends in order");
const copy = readFileSync(join(ROOT, "src/spread-safe.js"), "utf8");
ok(["mcp/spread-safe.js", "services/live/lib/spread-safe.js", "scripts/lib/spread-safe.js"].every((f) => readFileSync(join(ROOT, f), "utf8") === copy), "the mcp, live-service and scripts copies equal src/spread-safe.js");

// The scan.
const SELF = "scripts/test-no-unbounded-spread.js";
const files = execFileSync("git", ["ls-files", "src", "mcp", "services", "scripts", "workers", "client", "tollbooth", "adapters", "openclaw"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter((f) => /\.m?js$/.test(f) && f !== SELF && !/(^|\/)(generated|node_modules)\//.test(f));
const bad = [], seen = new Set();
let read = 0;
for (const f of files) {
  for (const s of spreadSites(readFileSync(join(ROOT, f), "utf8"))) {
    read++;
    if (provablySmall(s.expr)) continue;
    const key = `${f}|${s.call}|${s.expr.slice(0, 60)}`;
    if (Object.hasOwn(ALLOW, key)) { seen.add(key); continue; }
    bad.push(`${f}:${s.line} ${s.call}(...${s.expr.slice(0, 60)})`);
  }
}
ok(files.length > 1000 && read >= 10, `the scan read the trees (${files.length} files, ${read} spread arguments)`);
ok(bad.length === 0, `no list of unknown length is spread into these calls${bad.length ? `; use maxOf, minOf, pushAll or unshiftAll (src/spread-safe.js), or list the site in ALLOW with why its list is small:\n  ${bad.join("\n  ")}` : ""}`);
const gone = Object.keys(ALLOW).filter((k) => !seen.has(k));
ok(gone.length === 0, `every allowed site still exists${gone.length ? `; gone: ${gone.join(" | ")}` : ""}`);
ok(Object.values(ALLOW).every((v) => typeof v === "string" && v.length >= 20), "every allowed site says why its list is small");

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed (unbounded spread)`);
process.exit(fail ? 1 : 0);
