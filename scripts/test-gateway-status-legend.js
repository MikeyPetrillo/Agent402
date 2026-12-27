// /api/gateway-status carries a legend: one sentence per status word, words
// only, from one table (src/gateway-status-legend.js).
//
// What this pins:
//  - every word any field can read (STATUS_FIELD_WORDS) has a legend line, and
//    every legend line is a word some field reads (no stale lines);
//  - every word the handler's own comments name in a word list ("ok / low /
//    unknown") has a line;
//  - each line is one sentence with no figure and no em dash;
//  - on a booted server, every top-level field of the public and the operator
//    answer is in the tables, every word the public answer holds is named for
//    its field, and `legend` is exactly the lines of the words the answer holds;
//  - controls: a word or a field the tables lack is reported.
//
//   node scripts/test-gateway-status-legend.js
import "./lib/file-mode.js"; // file backends: never the caller's database or Redis
import { pushAll } from "./lib/spread-safe.js";
import { serverSource } from "./lib/server-source.js";
import { bootServer } from "./lib/boot-server.js";
import { STATUS_FIELD_WORDS, STATUS_WORD_LEGEND, NON_WORD_FIELDS, WORD_KEYS, legendFor, unexplainedWords, wordsIn } from "../src/gateway-status-legend.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- the tables ----
const fieldWords = new Set();
for (const [field, row] of Object.entries(STATUS_FIELD_WORDS)) {
  for (const [pos, words] of Object.entries(row)) {
    ok(pos === "" || WORD_KEYS.includes(pos), `${field}: word position ${JSON.stringify(pos)} is a word key`);
    for (const w of words) fieldWords.add(w);
  }
}
const noLine = [...fieldWords].filter((w) => !Object.hasOwn(STATUS_WORD_LEGEND, w));
ok(noLine.length === 0, `every word a field can read has a legend line${noLine.length ? `: missing ${noLine.join(", ")}` : ""}`);
const stale = Object.keys(STATUS_WORD_LEGEND).filter((w) => !fieldWords.has(w));
ok(stale.length === 0, `every legend line is a word some field reads${stale.length ? `: unused ${stale.join(", ")}` : ""}`);
const badLines = Object.entries(STATUS_WORD_LEGEND).filter(([, s]) => typeof s !== "string" || /\d/.test(s) || /—/.test(s) || !/^[A-Z][^.]*\.$/.test(s));
ok(badLines.length === 0, `each line is one sentence with no figure and no em dash${badLines.length ? `: ${badLines.map((x) => x[0]).join(", ")}` : ""}`);

// ---- the handler's own word lists ----
{
  const src = serverSource();
  const a = src.indexOf('app.get("/api/gateway-status"');
  const region = src.slice(a, src.indexOf("\n});", a));
  // Slash-separated runs in the comments that are not status words.
  const NOT_WORDS = new Set(["needed", "sanctions-name", "sanctions-wallet"]);
  const named = new Set();
  for (const line of region.split("\n")) {
    const m = /^\s*\/\/(.*)$/.exec(line);
    if (!m) continue;
    for (const seq of m[1].matchAll(/\b[a-z][a-z_-]*(?:\s+\/\s+[a-z][a-z_-]*)+/g)) for (const w of seq[0].split(/\s+\/\s+/)) if (!NOT_WORDS.has(w)) named.add(w);
  }
  ok(named.size >= 30, `the handler's comments name ${named.size} words in word lists (sanity: the reader is not blind)`);
  const unnamed = [...named].filter((w) => !Object.hasOwn(STATUS_WORD_LEGEND, w));
  ok(unnamed.length === 0, `every word the handler's comments list has a legend line${unnamed.length ? `: missing ${unnamed.join(", ")}` : ""}`);
}

// ---- controls ----
ok(unexplainedWords({ toolFailures: { status: "exploding" } }).join() === "toolFailures.status=exploding", "control: a word the tables lack is reported");
ok(unexplainedWords({ brandNewField: { status: "ok" } }).join() === "brandNewField.status=ok", "control: a field the tables lack is reported");
ok(unexplainedWords({ upstreamCaps: "reached", status: "low", refundsOwed: { status: "owed", ledger: "owed", card: "none" } }).length === 0, "control: words the tables name are not reported");
ok(JSON.stringify(legendFor({ upstreamCaps: "reached", xDataSpend: { day: "2026-01-01", status: "ok" } })) === JSON.stringify({ ok: STATUS_WORD_LEGEND.ok, reached: STATUS_WORD_LEGEND.reached }), "legendFor gives the lines of the words held, never a non-word value");

// ---- a booted server ----
const TOKEN = "legend-test-operator-token-0123456789";
let srv = null;
try {
  srv = await bootServer({
    stores: "gateway-status-legend",
    timeoutMs: 90_000,
    env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", AGENT402_OPERATOR_TOKEN: TOKEN, SOR_EVM_CHAINS: "" },
  });
} catch (e) {
  ok(false, `server booted on port 0 (${String(e?.message || e).slice(-800)})`);
}
if (srv) {
  try {
    const pub = await (await fetch(`${srv.url}/api/gateway-status`)).json();
    const op = await (await fetch(`${srv.url}/api/gateway-status`, { headers: { "X-Operator-Token": TOKEN } })).json();
    const known = (k) => Object.hasOwn(STATUS_FIELD_WORDS, k) || NON_WORD_FIELDS.includes(k);
    const pubUnknown = Object.keys(pub).filter((k) => !known(k));
    ok(pubUnknown.length === 0, `every public field is in the tables${pubUnknown.length ? `: ${pubUnknown.join(", ")}` : ""}`);
    const opUnknown = Object.keys(op).filter((k) => !known(k));
    ok(opUnknown.length === 0, `every operator field is in the tables${opUnknown.length ? `: ${opUnknown.join(", ")}` : ""}`);
    const holdsWordKey = (o) => Boolean(o) && typeof o === "object" && Object.entries(o).some(([k, x]) => (typeof x === "string" && WORD_KEYS.includes(k)) || holdsWordKey(x));
    ok(holdsWordKey({ a: [{ status: "ok" }] }) && !holdsWordKey({ a: [{ kind: "key" }] }), "control: a string at a word position is found at any depth");
    // The operator's list of tools this server cannot run is a count and rows,
    // listed as carrying no status word: it holds none at a word position, and
    // the public answer does not carry it.
    ok(op.toolRequirements && Number.isInteger(op.toolRequirements.unavailable) && Array.isArray(op.toolRequirements.requirements) && !holdsWordKey(op.toolRequirements) && !("toolRequirements" in pub), `the operator's tool requirements hold a count and rows and no status word, and are not on the public answer (${op.toolRequirements?.unavailable} unavailable)`);
    const words = wordsIn(pub);
    ok(words.length >= 60, `the public answer holds ${words.length} words (sanity: the walk is not blind)`);
    const unexplained = unexplainedWords(pub);
    ok(unexplained.length === 0, `every word the public answer holds is named for its field${unexplained.length ? `: ${unexplained.join(", ")}` : ""}`);
    // The operator view's own words: each field's top-level word positions.
    const opBad = [];
    for (const [field, v] of Object.entries(op)) {
      const row = STATUS_FIELD_WORDS[field];
      if (!row) continue;
      if (typeof v === "string") { if (!(row[""] || []).includes(v)) opBad.push(`${field}=${v}`); continue; }
      for (const pos of WORD_KEYS) if (v && typeof v[pos] === "string" && !(row[pos] || []).includes(v[pos])) opBad.push(`${field}.${pos}=${v[pos]}`);
    }
    ok(opBad.length === 0, `every word the operator answer holds at a field's word position is named for it${opBad.length ? `: ${opBad.join(", ")}` : ""}`);
    ok(JSON.stringify(pub.legend) === JSON.stringify(legendFor(pub)), "the public legend is exactly the lines of the words the answer holds");
    ok(pub.legend && Object.keys(pub.legend).length >= 5 && Object.values(pub.legend).every((s) => !/\d/.test(s)), `the public legend has ${Object.keys(pub.legend || {}).length} lines and no figure`);
    ok(op.legend && typeof op.legend.ok === "string", "the operator answer carries the legend too");
  } finally { await srv.stop?.(); }
}

// Every word src/refunds-owed-word.js can emit, from every source it reads,
// is named for refundsOwed: each status the ledger reports, a card refund
// noticed, aging, overdue and pending, and an unread card or AWS record.
{
  const { refundsOwedWord, OWED_REFUND_OVERDUE_DAYS } = await import("../src/refunds-owed-word.js");
  const { legendFor: lf, FIELD_WORD_LEGEND: fwl } = await import("../src/gateway-status-legend.js");
  const now = Date.parse("2026-12-09T12:00:00Z");
  const ago = (ms) => new Date(now - ms).toISOString();
  const H = 3600_000, D = 86_400_000;
  const seen = new Set(), seenCard = new Set();
  const cases = [];
  for (const ledger of ["ok", "owed", "aging", "overdue", "stuck", "unknown"]) cases.push({ ledger: { status: ledger }, card: [] });
  for (const card of [null, [{ at: ago(20 * 60_000) }], [{ at: ago(60 * H) }], [{ at: ago((OWED_REFUND_OVERDUE_DAYS + 1) * D) }], [{ at: ago(20 * 60_000), pending: true }]]) cases.push({ ledger: { status: "ok" }, card });
  for (const aws of [{ status: "owed" }, { status: "aging" }, { status: "unknown" }, { status: "none" }]) cases.push({ ledger: { status: "ok" }, card: [], aws });
  const bad = [];
  for (const c of cases) {
    const w = refundsOwedWord({ ...c, now });
    seen.add(w.status); seenCard.add(w.cardWord);
    const body = { refundsOwed: { status: w.status, ledger: c.ledger.status, card: w.cardWord, ...(c.aws ? { aws: c.aws.status === "unknown" ? "unknown" : c.aws.status === "none" ? "none" : "owed" } : {}) } };
    const un = unexplainedWords(body);
    if (un.length) pushAll(bad, un);
    const legend = lf(body);
    if (!legend[w.status]) bad.push(`no sentence for ${w.status}`);
    if (w.status === "overdue" && legend["refundsOwed.overdue"] !== fwl.refundsOwed.overdue) bad.push("overdue lacks the refunds sentence");
  }
  ok(["ok", "owed", "aging", "overdue", "stuck", "unknown"].every((x) => seen.has(x)) && ["none", "pending", "refused", "unknown"].every((x) => seenCard.has(x)),
    `the cases reach every refundsOwed word (${[...seen].sort().join(",")}; card ${[...seenCard].sort().join(",")})`);
  ok(bad.length === 0, `every word refundsOwedWord emits is named for refundsOwed, and overdue carries its refunds sentence (${bad.join(", ") || "all"})`);
  ok(!/\d/.test(fwl.refundsOwed.overdue) && /review/.test(fwl.refundsOwed.overdue), "the refunds overdue sentence names the review and no figure");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
