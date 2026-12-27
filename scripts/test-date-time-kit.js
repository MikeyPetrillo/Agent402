// Date-time-kit tests — all deterministic (no network). Validates input
// rejection + correct computation for every tool.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { DATE_TIME_TOOLS } from "../src/tools/date-time-kit.js";

const h = (slug) => DATE_TIME_TOOLS.find((t) => t.slug === slug).handler;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- timezone-convert ---
{
  const r = await h("timezone-convert")({ datetime: "2026-06-23T14:00:00Z", from: "UTC", to: "America/New_York" });
  ok(r.to.formatted.includes("10:00:00"), "tz-convert UTC→ET shows 10:00");
  ok(r.utc === "2026-06-23T14:00:00.000Z", "tz-convert preserves UTC");
}
try { await h("timezone-convert")({ datetime: "2026-01-01", from: "Fake/Zone", to: "UTC" }); ok(false, "tz-convert rejects bad tz"); }
catch (e) { ok(e.statusCode === 400, "tz-convert rejects bad tz"); }

try { await h("timezone-convert")({ datetime: "", from: "UTC", to: "UTC" }); ok(false, "tz-convert rejects empty datetime"); }
catch (e) { ok(e.statusCode === 400, "tz-convert rejects empty datetime"); }

// --- date-format ---
{
  const r = await h("date-format")({ datetime: "1719100800" });
  ok(r.iso === "2024-06-23T00:00:00.000Z", "date-format unix→ISO");
  ok(r.unix === 1719100800, "date-format unix roundtrip");
  ok(r.dayOfWeek === "Sunday", "date-format dayOfWeek=Sunday");
}
{
  const r = await h("date-format")({ datetime: "2026-12-25T00:00:00Z" });
  ok(r.date === "2026-12-25", "date-format ISO→date-only");
  ok(r.dayOfWeek === "Friday", "date-format Christmas 2026 is Friday");
}
try { await h("date-format")({ datetime: "not-a-date" }); ok(false, "date-format rejects bad input"); }
catch (e) { ok(e.statusCode === 400, "date-format rejects bad input"); }

// --- a numeric date with two readings: answered month first, and said so ---
{
  const r = await h("date-format")({ datetime: "03/04/2026 UTC" });
  const a = r.ambiguousDates?.[0];
  ok(r.date === "2026-03-04" && a?.readAs === "2026-03-04" && a.otherReading === "2026-04-03" && a.field === "datetime" && /YYYY-MM-DD/.test(a.note) && /day\/month\/year, send 2026-04-03/.test(a.note), `date-format keeps its reading and names the other one (${JSON.stringify(a)})`);
  for (const s of ["2026-03-04", "March 4 2026", "05/05/2026", "03/25/2026", "1719100800", "2026/03/04"]) ok(!("ambiguousDates" in (await h("date-format")({ datetime: s }))), `control: ${s} has one reading and adds nothing`);
  const z = await h("timezone-convert")({ datetime: "03/04/2026 10:00", from: "America/New_York", to: "UTC" });
  ok(z.utc === "2026-03-04T15:00:00.000Z" && z.ambiguousDates?.length === 1, `timezone-convert reads a natural date in the source zone and says it was ambiguous (${z.utc})`);
  let err = null; try { await h("timezone-convert")({ datetime: "13/04/2026 10:00", from: "UTC", to: "UTC" }); } catch (e) { err = e; }
  ok(err?.statusCode === 400, "a date that cannot be read is the caller's 400");
}
{
  const { KIT } = await import("../src/tools/kit.js"), { KIT2 } = await import("../src/tools/kit2.js"), { CALENDAR_TOOLS } = await import("../src/tools/calendar-kit.js");
  const all = [...KIT, ...KIT2, ...CALENDAR_TOOLS, ...DATE_TIME_TOOLS];
  const D = "03/04/2026";
  const cases = { "time-convert": { value: D }, "cron-next": { expr: "0 9 * * 1", from: D }, "date-diff": { from: D, to: "2026-06-01" }, "business-days": { from: "2026-03-01", to: "2026-06-01", holidays: [D] }, age: { birthdate: D, asOf: "2026-06-01" }, "relative-time": { time: D, from: "2026-06-01" }, "add-time": { date: D, duration: "1d" }, "iso-week": { date: D }, "epoch-convert": { date: D }, "day-of-year": { date: D } };
  for (const [slug, input] of Object.entries(cases)) {
    const t = all.find((x) => x.slug === slug);
    const r = await t.handler(input);
    const plain = await t.handler(JSON.parse(JSON.stringify(input).replaceAll(D, "2026-03-04")));
    ok(r.ambiguousDates?.length === 1 && r.ambiguousDates[0].readAs === "2026-03-04" && !("ambiguousDates" in plain) && t.discovery.output.optional?.ambiguousDates, `${slug} says so too, declares the field, and adds nothing for an ISO date`);
  }
}

// --- cron-next: no expression holds the process ---
{
  // In a process of its own with a deadline: a loop that never ends would hang this one.
  const ask = (list) => {
    const code = `import * as K from ${JSON.stringify(new URL("../src/tools/kit.js", import.meta.url).href)};
      const t = Object.values(K).flatMap((v) => (Array.isArray(v) ? v : [])).find((x) => x?.slug === "cron-next");
      const out = []; for (const expr of JSON.parse(process.argv[1])) { try { out.push((await t.handler({ expr, count: 3, from: "2026-01-01T00:00:00Z" })).next); } catch (e) { out.push(e.statusCode || String(e)); } }
      console.log("ANSWER" + JSON.stringify(out)); process.exit(0);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(list)], { encoding: "utf8", timeout: 60_000 });
    return JSON.parse(/ANSWER(.*)/.exec(r.stdout || "")?.[1] || "null");
  };
  const zero = ["*/0 * * * *", "5-10/0 * * * *", "* */0 * * *", "* * */00 * *", "* * * 3/0 *", "* * * * */0", "1,*/0 * * * *"];
  ok(JSON.stringify(ask(zero)) === JSON.stringify(zero.map(() => 400)), "a cron step of zero is refused in every field");
  const D = (d) => `2026-01-${d}T09:00:00.000Z`;
  const week = ask(["0 9 * * */7", "0 9 * * 7", "0 9 * * 0", "0 9 * * 5-7", "0 9 * * 1-7", "0 9 * * 8", "0 9 30 2 *", `${"1,".repeat(600)}1 * * * *`]);
  ok(JSON.stringify(week) === JSON.stringify([[D("04"), D("11"), D("18")], [D("04"), D("11"), D("18")], [D("04"), D("11"), D("18")], [D("02"), D("03"), D("04")], [D("01"), D("02"), D("03")], 400, [], 400]), `weekday 7 is Sunday, alone, in a range and as a step (${JSON.stringify(week)?.slice(0, 200)})`);
}

// --- summary ---
console.log(`\n=== date-time-kit: ${pass}/${pass + fail} PASS ===`);
if (fail) { console.error(`${fail} test(s) FAILED`); process.exit(1); }
console.log("date-time-kit PASS");
