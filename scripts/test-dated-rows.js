// Dated rows: data that runs out, a path that switches itself off on a date,
// a renewal. Each row's date is read from the constant that holds it
// (scripts/lib/dated-rows.js). Every row is graded on both sides of each of
// its thresholds, then against today: a calendar within FAIL_DAYS of its end
// fails, anything within WARN_DAYS (or a gate whose date has passed) is
// printed as a warning (an annotation under GitHub Actions).
//
//   node scripts/test-dated-rows.js
//   DATED_ROWS_NOW=2027-10-15 node scripts/test-dated-rows.js
// The second form grades the rows as of that day (an ISO date or time).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { datedRows, verdictOf, endOf, DAY_MS, WARN_DAYS, FAIL_DAYS, ACCOUNT_ROWS } from "./lib/dated-rows.js";

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.log(`FAIL - ${m}`); } };

const rows = await datedRows();
const KINDS = ["data-ends", "gate", "renewal"];
ok(rows.length >= 10 && rows.every((r) => r.id && KINDS.includes(r.kind) && r.action && Number.isFinite(endOf(r.date))), `every row has an id, a kind, a readable date and an action (${rows.length} rows)`);
ok(new Set(rows.map((r) => r.id)).size === rows.length, "row ids are unique");
ok(WARN_DAYS > FAIL_DAYS && FAIL_DAYS > 0, `the warning (${WARN_DAYS} days) comes before the failure (${FAIL_DAYS} days)`);

// Both sides of every threshold, for every row.
for (const r of rows) {
  const end = endOf(r.date);
  const v = (t) => verdictOf(r, t).verdict;
  if (r.kind === "gate") {
    ok(v(end - 1) === "ok" && v(end) === "warn" && v(end + 400 * DAY_MS) === "warn", `${r.id}: quiet until ${r.date}, reported for removal from then, never failed`);
  } else if (r.kind === "data-ends") {
    ok(v(end - WARN_DAYS * DAY_MS - 1) === "ok" && v(end - WARN_DAYS * DAY_MS) === "warn", `${r.id}: warned from ${WARN_DAYS} days before ${r.date}`);
    ok(v(end - FAIL_DAYS * DAY_MS - 1) === "warn" && v(end - FAIL_DAYS * DAY_MS) === "fail" && v(end + DAY_MS) === "fail", `${r.id}: failed from ${FAIL_DAYS} days before ${r.date}`);
  } else {
    ok(v(end - WARN_DAYS * DAY_MS - 1) === "ok" && v(end - WARN_DAYS * DAY_MS) === "warn" && v(end + 400 * DAY_MS) === "warn", `${r.id}: warned from ${WARN_DAYS} days before ${r.date}, never failed`);
  }
}
ok(verdictOf({ id: "x", kind: "data-ends", date: "not a date", action: "a" }, 0).verdict === "fail", "a row whose date cannot be read fails");

// The calendars: every exchange has a row, its date is the last day the tool
// answers as covered, and the day after is answered as not covered.
{
  const { EXCHANGES, daySchedule } = await import("../src/tools/exchange-calendars.js");
  const next = (iso) => new Date(Date.parse(iso + "T00:00:00Z") + DAY_MS).toISOString().slice(0, 10);
  for (const ex of Object.values(EXCHANGES)) {
    const row = rows.find((r) => r.id === `exchange calendar ${ex.id}`);
    ok(row?.kind === "data-ends" && row.date === ex.coverage[1], `${ex.id}: its row ends on the calendar's last covered day (${ex.coverage[1]})`);
    ok(daySchedule(ex, ex.coverage[1]).covered === true && daySchedule(ex, next(ex.coverage[1])).covered === false, `${ex.id}: ${ex.coverage[1]} is answered, the next day is answered as not covered`);
    // The closure tables reach the last covered year: a calendar whose
    // coverage was moved without its data would answer open on a holiday.
    const lastYear = ex.coverage[1].slice(0, 4);
    ok(Object.keys(ex.closed).some((d) => d.startsWith(lastYear)), `${ex.id}: closures are listed for ${lastYear}, the last covered year`);
  }
  const soonest = rows.filter((r) => r.kind === "data-ends").sort((a, b) => endOf(a.date) - endOf(b.date))[0];
  ok(verdictOf(soonest, endOf(soonest.date) - 60 * DAY_MS).verdict === "warn", `the first calendar to end (${soonest.id}, ${soonest.date}) is warned 60 days ahead`);
}

// The gates: each dated constant is one the code reads, and the path it
// gates is on before the date and off from it.
{
  const claims = await import("../src/settlement-claims.js");
  const e = Date.parse(claims.LEGACY_CLAIM_ENDS);
  ok(claims.legacyClaimActive(e - 1) && !claims.legacyClaimActive(e), "gate: the settlement claim's earlier name is on before its date and off from it");
  const holidays = await import("../src/tools/holiday-source.js");
  ok(rows.some((r) => r.kind === "gate" && r.date === holidays.V3_END_OF_LIFE), "gate: the holiday source's end-of-life date has a row");
  const gw = await import("../src/tools/llm-gateway-kit.js");
  const scheduled = Object.entries(gw.RETIRING_MODELS).filter(([, x]) => x.asItselfUntil && Date.parse(x.until) > Date.parse("2026-12-01T00:00:00Z"));
  try {
    for (const [id, x] of scheduled) {
      const at = Date.parse(x.until + "T00:00:00Z");
      gw.setRetiringClockForTest(() => at - 1);
      const before = gw.canonicalModel(id);
      gw.setRetiringClockForTest(() => at);
      const after = gw.canonicalModel(id);
      ok(before === id && after === x.use, `gate: ${id} is served as itself until ${x.until} and by ${x.use} from it (${before} / ${after})`);
    }
    const withRows = Object.entries(gw.RETIRING_MODELS).filter(([, x]) => x.asItself);
    for (const [id, x] of withRows) {
      const at = Date.parse(x.until + "T00:00:00Z");
      gw.setRetiringClockForTest(() => at - 1);
      const on = x.asItself.flex ? gw.flexEligible(id) : Boolean(gw.reasoningProfile(id));
      gw.setRetiringClockForTest(() => at);
      const off = x.asItself.flex ? gw.flexEligible(id) : Boolean(gw.reasoningProfile(id));
      ok(on && !off && rows.some((r) => r.kind === "gate" && r.id.startsWith(`model ${id},`)), `gate: ${id}'s served-as-itself rows apply until ${x.until} and not from it, and have a row`);
    }
  } finally { gw.setRetiringClockForTest(null); }
  const llm = await import("../src/tools/llm-kit.js");
  for (const [id, x] of Object.entries(llm.RETIRING).filter(([, y]) => Date.parse(y.until) > Date.parse("2026-12-01T00:00:00Z"))) {
    const at = Date.parse(x.until + "T00:00:00Z");
    ok(llm.retiredSuccessor(id, at - 1) === null && llm.retiredSuccessor(id, at) === x.use, `gate: ${id} (proxy) is served as itself until ${x.until} and by ${x.use} from it`);
  }
}
ok(ACCOUNT_ROWS.every((r) => r.kind === "renewal"), "an account step is a renewal: warned, never failed");

// Today.
const rawNow = (process.env.DATED_ROWS_NOW || "").trim();
const now = rawNow ? Date.parse(rawNow) : Date.now();
if (!Number.isFinite(now)) { console.log(`FAIL - DATED_ROWS_NOW is not a date (${rawNow})`); process.exit(1); }
const annotate = process.env.GITHUB_ACTIONS === "true";
for (const r of rows) {
  const { verdict, text } = verdictOf(r, now);
  if (verdict === "fail") { failed++; console.log(`FAIL - ${text}`); }
  else if (verdict === "warn") console.log(annotate ? `::warning title=Dated row::${text}` : `WARN - ${text}`);
  else { passed++; console.log(`ok - ${text}`); }
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
