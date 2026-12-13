#!/usr/bin/env node
// Every scheduled callback (setImmediate, setTimeout, setInterval) in the index
// module and the server either runs under contained() (src/contained-turn.js),
// so a throw inside it is counted and never reaches the fatal uncaughtException
// handler, or sits on the allowlist below with the reason it may stay bare: a
// callback that touches only this process's own state (a counter sweep, a
// boot timer, the shutdown deadline), never data another party wrote.
//
// Excluded by rule, not by the list: a promise resolver (`setImmediate(r)`,
// `(r) => setImmediate(r)`, `setTimeout(() => r(x), ms)`, `setTimeout(resolve, ms)`)
// does no work of its own. A `.setTimeout(` member call (a socket's, a
// server's) is not a scheduled callback.
//
// A stale allowlist entry (one that matches no site) fails too, so the list
// never outlives the code it excuses.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { indexSource, serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("FAIL -", m); } };

const FILES = ["src/x402-index.js", "src/server.js", "src/referral-book.js"];
const RESOLVERS = new Set(["r", "res", "resolve", "ok", "done"]);
// Each entry: the file, the start of the callback's text (whitespace folded)
// and why it may run bare. Match is by prefix on the folded argument text.
const ALLOW = [
  { file: "src/referral-book.js", arg: "() => { missedDeadline(item); resolve(false); }", reason: "a queued book change's own deadline: marks this module's own queue item and resolves its own promise" },
  { file: "src/x402-index.js", arg: "() => { const now = performance.now(); worst = Math.max(worst, now - last - everyMs);", reason: "the warm start's loop-hold sampler over its own numbers (two locals); unref'd and cleared when the warm start ends" },
  { file: "src/x402-index.js", arg: "() => reject(Object.assign(new Error(\"injection screen wait\")", reason: "the injection screen job's wait deadline: rejects its own race promise with a fixed error, which cannot throw; unref'd and cleared when the race ends" },
  { file: "src/x402-index.js", arg: "closeBgTurn", reason: "closes the shared background turn: sets one module boolean, which cannot throw" },
  { file: "src/x402-index.js", arg: "() => reject(Object.assign(new Error(\"injection screen wait\")", reason: "the injection prescreen's wait bound: rejects this module's own race promise (a settled promise ignores it), unref'd and cleared in its finally" },
  { file: "src/x402-index.js", arg: "crawlLanePump", reason: "hands the next waiting crawl slice its turn: a queue of this module's own resolvers; the slice itself runs as a promise continuation, whose throw is a rejection" },
  { file: "src/server.js", arg: "revenueTick", reason: "revenue snapshot of our own wallets, run through runAsJob with its rejection caught" },
  { file: "src/server.js", arg: "() => { _mppSubs.sweepStaleCanaries()", reason: "our own subscription canaries; an async sweep whose rejection is caught" },
  { file: "src/server.js", arg: "() => { _humanCheckout.recoverAbandoned()", reason: "our own card checkout claims; async, rejection caught" },
  { file: "src/server.js", arg: "() => { const now = Date.now(); for (const [sid, s] of operatorSessions)", reason: "sweeps our own operator session map" },
  { file: "src/server.js", arg: "() => { try { resetShedCounters(); }", reason: "resets our own shed counters inside its own try" },
  { file: "src/server.js", arg: "() => { regLimiter.sweep(); }", reason: "sweeps our own registration limiter map" },
  { file: "src/server.js", arg: "() => { mppRegLimiter.sweep(); }", reason: "sweeps our own MPP registration limiter map" },
  { file: "src/server.js", arg: "() => powChallengeLimit.sweep()", reason: "sweeps our own proof-of-work challenge counters" },
  { file: "src/server.js", arg: "() => { warmLazyDeps()", reason: "loads our own packages ahead of their first caller; async, rejection caught" },
  { file: "src/server.js", arg: "() => { const now = performance.now(), drift = now - last - 100;", reason: "boot loop-lag sampler over its own numbers" },
  { file: "src/server.js", arg: "() => { clearInterval(lag);", reason: "boot loop-lag report over its own numbers" },
  { file: "src/server.js", arg: "() => httpServer.closeIdleConnections()", reason: "shutdown: closes our own idle sockets" },
  { file: "src/server.js", arg: "finish", reason: "shutdown: the drain's own finish step" },
  { file: "src/server.js", arg: "() => process.exit(code)", reason: "shutdown: the hard exit deadline" },
];

// The first argument of a call whose opening paren sits at `open`: scanned
// with brackets balanced and strings, templates and comments skipped, to the
// comma or close paren at depth zero.
function firstArg(text, open) {
  let i = open + 1, depth = 0;
  const start = i;
  while (i < text.length) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    if (c === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i) + 2; continue; }
    if (c === '"' || c === "'") { i = skipString(text, i); continue; }
    if (c === "`") { i = skipTemplate(text, i); continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") { if (depth === 0) return text.slice(start, i); depth--; }
    else if (c === "," && depth === 0) return text.slice(start, i);
    i++;
  }
  return text.slice(start);
}
function skipString(text, i) {
  const q = text[i++];
  while (i < text.length && text[i] !== q) { if (text[i] === "\\") i++; i++; }
  return i + 1;
}
function skipTemplate(text, i) {
  i++;
  while (i < text.length && text[i] !== "`") {
    if (text[i] === "\\") { i += 2; continue; }
    if (text[i] === "$" && text[i + 1] === "{") {
      i += 2;
      let d = 1;
      while (i < text.length && d) {
        if (text[i] === '"' || text[i] === "'") { i = skipString(text, i); continue; }
        if (text[i] === "`") { i = skipTemplate(text, i); continue; }
        if (text[i] === "{") d++; else if (text[i] === "}") d--;
        i++;
      }
      continue;
    }
    i++;
  }
  return i + 1;
}
const fold = (s) => s.replace(/\s+/g, " ").trim();
const IDENT = /^[A-Za-z_$][\w$]*$/;
// `() => r(x)`, `(a) => resolve(fallback())`, `function () { r(); }`: one call
// to a resolver and nothing else.
function isResolverLiteral(arg) {
  const m = arg.match(/^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*([\s\S]*)$/) || arg.match(/^(?:async\s+)?function\s*[\w$]*\s*\([^)]*\)\s*([\s\S]*)$/);
  if (!m) return false;
  let body = m[1].trim();
  if (body.startsWith("{") && body.endsWith("}")) body = body.slice(1, -1).trim().replace(/;$/, "").trim();
  const call = body.match(/^([A-Za-z_$][\w$]*)\(/);
  return !!call && RESOLVERS.has(call[1]) && body.endsWith(")") && firstArgEnds(body, call[1].length);
}
// The resolver call spans the whole body (not `r(a); other()`).
function firstArgEnds(body, open) { let d = 0; for (let i = open; i < body.length; i++) { const c = body[i]; if (c === "(") d++; else if (c === ")") { d--; if (d === 0) return i === body.length - 1; } } return false; }
const isFunctionLiteral = (arg) => /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(arg);

// Every scheduled-callback site in `text`, classified: contained, resolver (by
// rule), allowed (by the list, with the entry used) or bare (a problem).
function audit(text, file, allow = ALLOW) {
  const wrappedNames = new Set([...text.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*contained\(/g)].map((m) => m[1]));
  const re = /(^|[^.\w$])(setImmediate|setTimeout|setInterval)\(/g;
  const out = { sites: 0, wrapped: 0, resolvers: 0, allowed: 0, bare: [], used: new Set() };
  let m;
  while ((m = re.exec(text))) {
    const open = m.index + m[0].length - 1;
    // Inside a comment or a string: skipped by position (the keyword's own).
    if (inCommentOrString(text, m.index + m[1].length)) continue;
    out.sites++;
    const arg = fold(firstArg(text, open));
    const line = text.slice(0, m.index).split("\n").length;
    const where = `${file}:${line} ${m[2]}(${arg.slice(0, 70)}${arg.length > 70 ? "..." : ""})`;
    if (/^contained\(/.test(arg)) { out.wrapped++; continue; }
    if (IDENT.test(arg)) {
      if (RESOLVERS.has(arg)) { out.resolvers++; continue; }
      if (wrappedNames.has(arg)) { out.wrapped++; continue; }
    } else if (isFunctionLiteral(arg) && isResolverLiteral(arg)) { out.resolvers++; continue; }
    const entry = allow.find((a) => a.file === file && arg.startsWith(a.arg));
    if (entry) { out.used.add(entry); out.allowed++; continue; }
    out.bare.push(where);
    if (process.env.CONTAINED_SITES_DEBUG) console.log("bare:", where);
  }
  return out;
}
const used = new Set();
for (const file of FILES) {
  // server.js is read with its moved src/server/ modules inlined at their markers.
  const text = file === "src/server.js" ? serverSource() : readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const a = audit(text, file);
  for (const where of a.bare) ok(false, `${where}: a scheduled callback that is neither contained() nor allowlisted with a reason`);
  for (const e of a.used) used.add(e);
  ok(a.sites > 0 && a.wrapped > 0, `${file}: ${a.sites} scheduled-callback sites read (${a.wrapped} contained, ${a.resolvers} promise resolvers by rule, ${a.allowed} allowlisted with a reason)`);
}
// The rule itself, on text of its own: a bare literal, a bare identifier and an
// unwrapped name fail; the wrapped, resolver and allowlisted forms pass.
{
  const sample = `
const a = contained("a", () => work());
setImmediate(a);
setTimeout(contained("b", function tick() { work(); }), 5);
setInterval(() => { sweep(); }, 10);
await new Promise((r) => setImmediate(r));
await new Promise((resolve) => setTimeout(() => resolve(fallback()), 5));
const p = new Promise((ok) => setTimeout(ok, 1));
setImmediate(function drain() { work(); });
setTimeout(revenueTick, 4);
server.setTimeout(5000);
// setImmediate(() => commented());
const s = "setTimeout(() => inString(), 1)";
`;
  const r = audit(sample, "sample.js", [{ file: "sample.js", arg: "() => { sweep(); }", reason: "own counters" }]);
  ok(r.sites === 8 && r.wrapped === 2 && r.resolvers === 3 && r.allowed === 1 && r.bare.length === 2 && /drain/.test(r.bare[0]) && /revenueTick/.test(r.bare[1]),
    `the rule classifies a sample: ${r.sites} sites, ${r.wrapped} contained, ${r.resolvers} resolvers, ${r.allowed} allowed, bare: ${r.bare.map((w) => w.split(" ").slice(1).join(" ")).join(" | ")}`);
  // The real drain with its wrapper taken off is caught.
  const index = indexSource();
  const stripped = index.replace('const drainSlice = contained("route-index-drain", () => {', "const drainSlice = (() => {");
  ok(stripped !== index && audit(stripped, "src/x402-index.js").bare.some((w) => /setImmediate\(drainSlice\)/.test(w)), "the drain's setImmediate(drainSlice) is reported bare once its contained() wrapper is removed");
}
function inCommentOrString(text, at) {
  const lineStart = text.lastIndexOf("\n", at) + 1;
  const before = text.slice(lineStart, at);
  if (/^\s*(\/\/|\*|\/\*)/.test(before)) return true;
  // A backtick or quote opened on this line before the site and not closed.
  let q = null;
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; }
    else if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "/" && before[i + 1] === "/") return true;
  }
  return q !== null;
}
for (const a of ALLOW) ok(used.has(a), `allowlist entry still names a site: ${a.file} ${a.arg.slice(0, 50)} (${a.reason.slice(0, 40)})`);
ok(ALLOW.every((a) => typeof a.reason === "string" && a.reason.length >= 12), "every allowlist entry carries a reason");
// The wrapper itself: a throw inside is counted, the callback's return is kept, a rejection is counted too.
{
  const { contained, containedTurnsSummary, _resetContainedTurnsForTest, noteContainedThrow } = await import("../src/contained-turn.js");
  const lines = [];
  let now = 1_000_000;
  _resetContainedTurnsForTest({ log: (l) => lines.push(l), now: () => now });
  const f = contained("unit", (a, b) => { if (a === "throw") throw new TypeError("poison " + b); return a + b; });
  ok(f(1, 2) === 3 && f("throw", "x") === undefined && f("throw", "y") === undefined, "a contained callback returns its value, and a throw inside it returns undefined instead of escaping");
  let s = containedTurnsSummary();
  ok(s.total === 2 && s.byName.unit.count === 2 && s.byName.unit.lastMessage === "poison y", `throws are counted by name with the last message (${s.total}, ${s.byName.unit?.lastMessage})`);
  ok(lines.length === 1 && /\[contained-turn\] unit: poison x/.test(lines[0]), `the first throw is logged, the second inside the same minute is not (${lines.length} line)`);
  now += 60_001; f("throw", "z");
  ok(lines.length === 2, "a throw a minute later is logged again");
  const g = contained("async-unit", async () => { throw new Error("later"); });
  const p = g();
  ok(p && typeof p.then === "function", "an async callback's promise is returned");
  await p.catch(() => {});
  await new Promise((r) => setImmediate(r));
  s = containedTurnsSummary();
  ok(s.byName["async-unit"]?.count === 1 && s.byName["async-unit"].lastMessage === "later", "a rejection of the returned promise is counted under the name");
  for (let i = 0; i < 260; i++) noteContainedThrow(`n${i}`, new Error("x"));
  s = containedTurnsSummary();
  ok(s.names <= 200 && s.overflow > 0 && s.total === 2 + 1 + 1 + 260, `the name map is bounded (${s.names} names, ${s.overflow} past the bound, ${s.total} total)`);
  ok(containedTurnsSummary().byName.unit.lastMessage.length <= 160 && (() => { noteContainedThrow("unit", new Error("m".repeat(500))); return containedTurnsSummary().byName.unit.lastMessage.length === 160; })(), "a message is bounded to 160 characters");
  _resetContainedTurnsForTest();
}
// The public word: `repeating` only when one name threw in each of three or
// more consecutive minutes, read at that minute or the one after it.
{
  const { noteContainedThrow, containedTurnsStatus, containedTurnsSummary, _resetContainedTurnsForTest } = await import("../src/contained-turn.js");
  const MIN = 60_000;
  let now = 10 * MIN + 5_000;
  _resetContainedTurnsForTest({ log: () => {}, now: () => now });
  const word = () => containedTurnsStatus().status;
  ok(word() === "ok", "no throws: ok");
  noteContainedThrow("loop", new Error("x"));
  ok(word() === "ok", "a single throw never trips the word");
  for (let i = 0; i < 40; i++) noteContainedThrow("loop", new Error("x"));
  ok(word() === "ok", "forty throws inside one minute are still one minute: ok");
  now += MIN; noteContainedThrow("loop", new Error("x"));
  ok(word() === "ok", "two consecutive minutes: ok");
  now += 2 * MIN; noteContainedThrow("loop", new Error("x")); // minute 13: a gap at 12
  ok(word() === "ok", "two minutes with a gap between them: ok");
  now += MIN; noteContainedThrow("loop", new Error("x")); // 14
  ok(word() === "ok", "minutes 13 and 14 after the gap: still two in a row, ok");
  now += MIN; noteContainedThrow("loop", new Error("x")); // 15
  ok(word() === "repeating" && containedTurnsStatus({ full: true }).repeating.join() === "loop", `three consecutive minutes (13, 14, 15): repeating, naming the turn (${JSON.stringify(containedTurnsStatus({ full: true }))})`);
  ok(containedTurnsSummary().byName.loop.consecutiveMinutes === 3 && containedTurnsSummary().status === "repeating", "the operator summary carries the run length and the word");
  now += MIN - 5_000 + 1_000; // the top of minute 16, before its tick lands
  ok(word() === "repeating", "the word holds through the turn of the minute, before that minute's tick");
  now += 2 * MIN; // minute 18, nothing since 15
  ok(word() === "ok", "two quiet minutes later the word returns to ok");
  noteContainedThrow("other", new Error("y")); now += MIN; noteContainedThrow("other", new Error("y")); now += MIN; noteContainedThrow("loop", new Error("x"));
  ok(word() === "ok", "two names alternating never add up to one repeating name");
  _resetContainedTurnsForTest();
}
// A slow loop (one tick every 30 minutes) never throws in adjacent minutes:
// its word comes from its runs. Three throwing runs in a row trip it; a clean
// run clears it; a burst of throwing runs inside one minute does not.
{
  const { contained, containedTurnsStatus, _resetContainedTurnsForTest } = await import("../src/contained-turn.js");
  let now = Date.UTC(2026, 10, 5, 0, 0, 0);
  _resetContainedTurnsForTest({ log: () => {}, now: () => now });
  let fails = true;
  const tick = contained("slow-loop", () => { if (fails) throw new Error("tick failed"); });
  const word = () => containedTurnsStatus().status;
  tick(); now += 30 * 60_000; tick();
  ok(word() === "ok", "two throwing runs 30 minutes apart: ok");
  now += 30 * 60_000; tick();
  ok(word() === "repeating" && containedTurnsStatus({ full: true }).repeating.join() === "slow-loop", "three throwing runs in a row, 30 minutes apart: repeating");
  now += 20 * 60_000;
  ok(word() === "repeating", "...and it holds between ticks");
  fails = false; now += 10 * 60_000; tick();
  ok(word() === "ok", "a clean run clears it");
  fails = true;
  const asyncTick = contained("async-loop", async () => { if (fails) throw new Error("async tick failed"); });
  for (let i = 0; i < 3; i++) { asyncTick(); await new Promise((r) => setImmediate(r)); now += 60 * 60_000; }
  ok(word() === "repeating", "three rejected async runs an hour apart: repeating");
  fails = false; asyncTick(); await new Promise((r) => setImmediate(r));
  ok(word() === "ok", "a resolved async run clears it");
  fails = true; now = Date.UTC(2026, 10, 5, 6, 0, 0);
  const burst = contained("drain-burst", () => { if (fails) throw new Error("poison"); });
  for (let i = 0; i < 10; i++) { burst(); now += 1000; }
  ok(word() === "ok", "ten throwing runs inside one minute (one poison listing per run): ok");
  const stopped = contained("stopped-loop", () => { throw new Error("gone"); });
  for (let i = 0; i < 3; i++) { stopped(); now += 30 * 60_000; }
  ok(word() === "repeating", "a loop with three throwing runs reads repeating");
  now += 2 * 60 * 60_000;
  ok(word() === "ok", "...and lapses to ok two hours after its last run if it is never scheduled again");
  _resetContainedTurnsForTest();
}

// --- the brokenListings word: distinct origins in a rolling window ------------
// ok / widespread on /api/gateway-status (src/x402-index.js): widespread only
// when the origins whose listings broke inside the window reach the floor AND
// the share of the indexed origins. One seller's bad data never trips it.
{
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "a402-broken-word-"));
  process.env.X402_INDEX_CRAWL = "off";
  process.env.INDEX_CACHE_FILE = join(dir, "cache.json");
  process.env.REMOVED_ORIGINS_FILE = join(dir, "removed-origins.json");
  const x = await import("../src/x402-index.js");
  const w = x.brokenListingsWord;
  ok(w(19, 100) === "ok" && w(20, 100) === "widespread", "the floor: 19 origins of 100 read ok, 20 read widespread");
  ok(w(25, 1000) === "ok" && w(50, 1000) === "widespread", "the share: 25 of 1,000 indexed (2.5%) read ok, 50 (5%) read widespread");
  ok(w(1, 1) === "ok" && w(0, 0) === "ok", "one broken origin is never widespread, however few are indexed");
  const seed = Array.from({ length: 200 }, (_, i) => [`https://seller-${i}.example`, { manifest: { name: `s${i}` }, tools: [], fetchedAt: 1, error: null, history: [1] }]);
  x.__testSeedCache(seed);
  x._resetBrokenListingsForTest();
  const t0 = Date.UTC(2026, 10, 5, 12, 0, 0);
  const word = (now) => x.brokenListingsStatus({ now }).status;
  for (let i = 0; i < 500; i++) x._noteBrokenListingForTest("https://one-bad-seller.example", t0 + i);
  ok(word(t0 + 1000) === "ok", "one seller whose rows throw 500 times is one origin: ok");
  for (let i = 0; i < 18; i++) x._noteBrokenListingForTest(`https://seller-${i}.example`, t0 + 2000);
  ok(word(t0 + 3000) === "ok" && x.brokenListingsStatus({ full: true, now: t0 + 3000 }).origins === 19, "19 distinct origins of 200 indexed: ok");
  x._noteBrokenListingForTest("https://seller-18.example", t0 + 4000);
  ok(word(t0 + 5000) === "widespread", "the 20th distinct origin (10% of 200 indexed): widespread");
  const full = x.brokenListingsStatus({ full: true, now: t0 + 5000 });
  ok(full.origins === 20 && full.indexedOrigins >= 200 && full.windowMinutes === 15 && full.widespreadMin === 20 && full.widespreadShare === 0.05, `the operator view carries the counts and the rule (${JSON.stringify(full)})`);
  ok(Object.keys(x.brokenListingsStatus({ now: t0 + 5000 })).join() === "status", "the public view is the word alone");
  ok(word(t0 + 15 * 60_000) === "widespread", "...and it holds inside the window");
  ok(word(t0 + 4000 + 15 * 60_000 + 1) === "ok", "...and lapses to ok once the window passes the breaks");
  x._noteBrokenListingForTest("https://one-bad-seller.example", t0 + 20 * 60_000);
  ok(word(t0 + 20 * 60_000) === "ok", "a seller breaking again later is one origin in the new window");
  x._resetBrokenListingsForTest();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\ntest-contained-turns-sites: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
