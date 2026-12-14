#!/usr/bin/env node
// HTML parsing runs in the worker pool (src/tools/html-pool.js), not on the
// main thread: while a page that takes seconds to parse is in a worker, the
// main thread keeps answering; a parse past the time limit is stopped with a
// 503 and the pool recovers; a full queue answers 503; large pages run one at
// a time; a tool's own 400s stay 400s; idle workers never hold the process
// open. Each scenario is its own process (scripts/lib/html-pool-driver.js)
// because the pool reads its limits from the environment at load. Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DRIVER = fileURLToPath(new URL("./lib/html-pool-driver.js", import.meta.url));

function scenario(name, env = {}, { waitMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [DRIVER, JSON.stringify({ scenario: name })], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const killer = setTimeout(() => p.kill("SIGKILL"), waitMs);
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("close", (code, signal) => {
      clearTimeout(killer);
      const last = out.trim().split("\n").pop();
      let result;
      try { result = JSON.parse(last); } catch { result = { error: `exit ${code} ${signal || ""}: ${err.slice(-300)}` }; }
      resolve({ result, code, signal, wallMs: Date.now() - t0 });
    });
  });
}

// ---- the main thread stays available during a slow parse ---------------------------
{
  const { result: r } = await scenario("responsive", { HTML_PARSE_TIMEOUT_MS: "60000" });
  ok(r.ok === true, `a deeply nested page still converts when it finishes in time (${JSON.stringify(r)})`);
  ok(r.parseMs > 500, `the page is slow to parse (${r.parseMs} ms), so the next check means something`);
  ok(r.worstLagMs < 250, `the main thread never stalled more than 250 ms while it parsed (worst ${r.worstLagMs} ms)`);
}

// ---- a parse past the limit is stopped and the pool recovers ------------------------
{
  const { result: r } = await scenario("timeout", { HTML_PARSE_TIMEOUT_MS: "1000" });
  ok(r.slow?.ok === false && r.slow.status === 503, `a parse past the limit answers 503 (${JSON.stringify(r.slow)})`);
  ok(/took longer than 1 s/.test(r.slow?.message || ""), "the refusal says it was stopped for time");
  ok(r.elapsedMs < 3000, `it is stopped near the limit, not when the parse would end (${r.elapsedMs} ms)`);
  ok(r.after?.ok === true, "the next call is served by a fresh worker");
}

// ---- a fresh worker's module loads are not counted against the time limit -------------------
// The limit bounds the parse. A worker's first job waits on its thread start and
// its jsdom and tool loads, which on a busy host can outlast a short limit; that
// wait sits under its own backstop (LOAD_TIMEOUT_MS in src/tools/html-pool.js).
{
  const { result: r } = await scenario("slowLoad", { HTML_PARSE_TIMEOUT_MS: "1000" });
  ok(r.ok === true && r.chars > 0, `a worker that loads for 1.5 s still answers under a 1 s limit (${JSON.stringify(r)})`);
  ok(r.elapsedMs >= 1500, `the job waited for the load (${r.elapsedMs} ms)`);
}

// ---- a tool's own errors keep their status --------------------------------------------
{
  const { result: r } = await scenario("errors");
  ok(r.missing?.ok === false && r.missing.status === 400 && /html/.test(r.missing.message), `a missing input is still a 400 with its message (${JSON.stringify(r.missing)})`);
  ok(r.badSelector?.ok === false && r.badSelector.status === 400, `an invalid selector is still a 400 (${JSON.stringify(r.badSelector)})`);
  ok(r.fine?.ok === true && r.fine.chars > 0, "a normal call answers");
}

// ---- a full queue is a 503, not an unbounded backlog ------------------------------------
{
  const { result: r } = await scenario("queue", { HTML_POOL_MAX: "1", HTML_POOL_QUEUE_MAX: "1", HTML_PARSE_TIMEOUT_MS: "1500" });
  const statuses = (r.results || []).map((x) => (x.ok ? 200 : x.status));
  ok(r.state?.busy === 1 && r.state?.queued === 1, `one job runs and one waits (${JSON.stringify(r.state)})`);
  ok(statuses.filter((s) => s === 503).length >= 1 && /busy/.test((r.results || []).find((x) => !x.ok && /busy/.test(x.message))?.message || ""), `the job past the queue limit is refused as busy (${JSON.stringify(statuses)})`);
}

// ---- large pages run one at a time; a small job is not held behind them -------------------
{
  const { result: r } = await scenario("large");
  ok(r.state?.largeInFlight === 1, `only one large page is parsed at once (${JSON.stringify(r.state)})`);
  ok((r.results || []).every((x) => x.ok === true), "all three finish");
}

// ---- jsdom's optional canvas backend is not installed where jsdom resolves it ----------------
// jsdom requires its canvas peer at load whenever it can resolve it, so a hoisted
// copy (pdf-parse and pdfjs-dist bring @napi-rs/canvas) would load a native Skia
// module in every HTML worker and give each <img src> a native image. The workers
// never draw, so the lockfile must keep the peer off jsdom's resolution path. Read
// from the lockfile, so it holds for the image's install whatever a parent folder
// of a local checkout holds.
{
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")).packages || {};
  const jsdomPaths = Object.keys(lock).filter((p) => /(^|\/)node_modules\/jsdom$/.test(p) && !lock[p].dev);
  ok(jsdomPaths.length >= 1, `jsdom is a production dependency in the lockfile (${jsdomPaths.join(", ")})`);
  for (const at of jsdomPaths) {
    const peers = Object.keys(lock[at].peerDependencies || {});
    ok(peers.length > 0, `${at} declares its optional canvas peer (${peers.join(", ") || "none"})`);
    for (const peer of peers) {
      // Node's walk from jsdom's own folder up to the root.
      const candidates = [];
      for (let dir = at; ; ) {
        candidates.push(`${dir}/node_modules/${peer}`);
        const i = dir.lastIndexOf("/node_modules/");
        if (i < 0) break;
        dir = dir.slice(0, i);
      }
      candidates.push(`node_modules/${peer}`);
      const hit = [...new Set(candidates)].filter((c) => lock[c]);
      ok(hit.length === 0, `${at} cannot resolve its canvas peer ${peer} (${hit.join(", ") || "not on its path"})`);
    }
  }
}

// ---- markup nested past the bound is refused, not parsed until the time limit --------------
{
  const { htmlNestingDepth, HTML_MAX_NESTING } = await import("../src/tools/html-nesting.js");
  const { JSDOM, VirtualConsole } = await import("jsdom");
  const quiet = new VirtualConsole(); // a soup's style text is not a stylesheet; say nothing of it
  // What a parser builds: the deepest element under <html>, a template's content included.
  const built = (html) => {
    const dom = new JSDOM(html, { virtualConsole: quiet });
    let max = 0;
    const todo = [[dom.window.document.documentElement, 1]];
    while (todo.length) { const [el, k] = todo.pop(); if (k > max) max = k; for (const c of el.children) todo.push([c, k + 1]); if (el.content) for (const c of el.content.children) todo.push([c, k + 1]); }
    dom.window.close();
    return max;
  };
  // The one-pass figure against the parser, on generated tag soup: start
  // tags, stray and missing end tags, self-closing marks and short runs
  // repeated many times, over the elements whose parsing rules differ
  // (paragraphs, lists, tables, selects, templates, formatting, svg and
  // math, raw text, frameset, plaintext). The pass reads none of these pages
  // deeper than the parser builds it, so a refusal on its figure is not a
  // refusal of markup a parser would have kept shallow.
  const TAGS = ["div", "span", "section", "p", "li", "ul", "ol", "table", "tr", "td", "th", "tbody", "caption", "a", "b", "i", "font", "h2", "form", "button", "select", "option", "svg", "g", "path", "math", "mi", "br", "img", "pre", "blockquote", "dl", "dt", "dd", "template", "textarea", "script", "style", "title", "nobr", "em", "center", "details", "summary", "label", "noscript", "object", "iframe", "foreignObject", "desc", "annotation-xml", "col", "colgroup", "frameset", "body", "html", "head", "marquee", "applet", "plaintext", "xmp", "input", "optgroup", "hr", "ruby", "rt", "b", "i", "a", "nobr", "em", "b", "div", "div", "p", "span", "col", "frameset", "template"];
  const over = [];
  let deepest = 0, pages = 0;
  for (const start of [20261201, 77, 4242, 31337]) {
    let seed = start;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
    const token = () => { const tag = TAGS[rnd(TAGS.length)]; const kind = rnd(10); return kind < 6 ? `<${tag}${rnd(8) ? "" : " /"}>` : kind < 9 ? `</${tag}>` : "t"; };
    for (let k = 0; k < 150; k++) {
      const parts = [];
      for (let j = 2 + rnd(12); j > 0; j--) {
        if (rnd(3)) parts.push(token());
        else { const run = Array.from({ length: 1 + rnd(4) }, token); for (let r = 2 + rnd(12); r > 0; r--) pushAll(parts, run); }
      }
      const html = parts.join("");
      const floor = htmlNestingDepth(html, { stopAt: Infinity });
      const real = built(html);
      pages++;
      deepest = Math.max(deepest, floor);
      if (floor > real) over.push(`${floor} > ${real}: ${html.slice(0, 240)}`);
    }
  }
  ok(over.length === 0 && deepest >= 20, `on ${pages} pages of tag soup the one-pass depth never passes what the parser builds (deepest read ${deepest}; ${over.slice(0, process.env.NESTING_DEBUG ? 40 : 2).join(" || ") || "none over"})`);
  const fixed = {
    "<p><font color=red>x x300": "<p><font color=red>x".repeat(300), "<p><span>x x300": "<p><span>x".repeat(300), "<a name=x> x300": "<a name=x>".repeat(300), "<li><div>x x300": "<ul>" + "<li><div>x".repeat(300), "<li><b>x x300": "<ul>" + "<li><b>x".repeat(300),
    "<td><div>x x300": "<table><tr>" + "<td><div>x".repeat(300), "<table><div> x300": "<table><div>".repeat(300), "<select><option><div> x300": "<select>" + "<option><div>".repeat(300), "<b><div></b> x300": "<b><div></b>".repeat(300),
    "paths in an svg": "<svg>" + "<path d='M0 0'/>".repeat(900) + "</svg>", "a script that writes tags": "<script>" + "w('<div>');".repeat(900) + "</script>", "a comment of tags": "<!--" + "<div>".repeat(900) + "-->", "tags in an attribute": '<div title="<div><div><div>">x</div>'.repeat(300), "an apostrophe in an unquoted value": "<div title=don't>x</div>".repeat(300),
  };
  const wrong = Object.entries(fixed).filter(([, html]) => htmlNestingDepth(html) > 8 || htmlNestingDepth(html) > built(html));
  ok(wrong.length === 0, `markup that only looks nested (missing end tags, tags in attributes, scripts and comments) reads shallow (${wrong.map(([k]) => k).join(", ") || `${Object.keys(fixed).length} of ${Object.keys(fixed).length}`})`);
  const real = { "600 nested blocks": "<div>".repeat(600), "600 nested lists": "<ul><li>".repeat(600), "600 nested formatting elements": "<b>".repeat(600), "600 nested cells": "<table><tr><td>".repeat(600), "600 nested spans in one block": "<div>" + "<span>".repeat(600) };
  const missed = Object.entries(real).filter(([, html]) => htmlNestingDepth(html) <= HTML_MAX_NESTING || built(html) <= HTML_MAX_NESTING);
  ok(missed.length === 0, `markup that is nested past the bound reads past it (${missed.map(([k]) => k).join(", ") || `${Object.keys(real).length} of ${Object.keys(real).length}`})`);
  ok(htmlNestingDepth("<div>".repeat(600)) === HTML_MAX_NESTING + 1 && htmlNestingDepth("<div>".repeat(500) + "</div>".repeat(500) + "<div>".repeat(500)) === 500 && htmlNestingDepth("") === 0 && htmlNestingDepth(null) === 0, "the pass stops one past the bound and closes what an end tag closes");
  const t0 = oursMs();
  htmlNestingDepth("<div>".repeat(511) + "</zz>".repeat(900_000));
  htmlNestingDepth(("<div class='x' data-y=\"1\"><p>hello <b>w</b></p></div>\n").repeat(90_000));
  htmlNestingDepth("<i>".repeat(500) + "<span></i>".repeat(400_000));
  htmlNestingDepth("<div>".repeat(500) + "<b></div><p>".repeat(300_000));
  const passMs = Math.round(oursMs() - t0);
  ok(passMs < 3000, `the pass is linear in the text: four pages of 3 to 5 MB take ${passMs} ms`);

  const { result: r } = await scenario("nesting", { HTML_PARSE_TIMEOUT_MS: "6000" });
  ok(r.deepDivs?.ok === false && r.deepDivs.status === 400 && /more than 512 levels deep/.test(r.deepDivs.message) && r.deepDivs.ms < 3000, `20,000 nested blocks are refused 400 before the parse (${JSON.stringify(r.deepDivs)})`);
  ok(r.deepMarkdown?.ok === false && r.deepMarkdown.status === 400 && r.deepMarkdown.ms < 3000, `html-to-markdown refuses deep nesting 400, not a 503 at the time limit (${JSON.stringify(r.deepMarkdown)})`);
  ok(r.deepBold?.ok === false && r.deepBold.status === 400 && /more than 512 levels deep/.test(r.deepBold.message) && r.deepBold.ms < 3000, `30,000 nested formatting elements are refused the same way, not parsed into a stack overflow (${JSON.stringify(r.deepBold)})`);
  ok(r.atBound?.ok === true && r.boldWithin?.ok === true, `markup within the bound still converts: 500 nested blocks, and 2,000 paragraphs each leaving a bold open (${JSON.stringify([r.atBound, r.boldWithin]).slice(0, 200)})`);
}

// ---- idle workers never hold the process open ----------------------------------------------
{
  const { result: r, code, signal, wallMs } = await scenario("exits", {}, { waitMs: 20_000 });
  ok(r.ok === true && code === 0 && !signal, `a process that used the pool exits on its own (exit ${code}, ${wallMs} ms)`);
}

console.log(`\ntest-html-pool: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
