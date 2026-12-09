// Find-miss shapes a catalog tool answers (scripts/fixtures/find-misses.json,
// neutral rewordings): each must rank its tool first AND read as served, by the same condition
// /api/find uses before it records a find-miss wish (no rows, a top score
// under the weak floor, or a top hit that misses the query's rarest word).
// A booted free-mode server with the real catalog; port 0, its own stores.
// The capability gaps that must stay misses are private (scripts/lib/stand-in-find-gaps.js:
// FIND_MISSES_GAPS_FILE, else made-up stand-in tasks, so every check runs everywhere).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { loadFindGaps, defaultFindGapsFile } from "./lib/stand-in-find-gaps.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { cases, gaps: committedGaps } = JSON.parse(readFileSync(join(ROOT, "scripts", "fixtures", "find-misses.json"), "utf8"));
const { gaps, source: gapsSource } = loadFindGaps();
// The weak floor /api/find reads (FIND_WEAK_SCORE in src/server.js), read from
// the answer's own field when it carries one.
const FIND_WEAK_SCORE = 3;

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// The private list's default place is derived from the checkout and the home
// folder, never a machine's path typed in the source.
ok(defaultFindGapsFile({ root: "/srv/a.b/repo", home: "/home/x" }) === "/home/x/.claude/projects/-srv-a-b-repo/private/fixtures/find-misses-gaps.json"
  && !/\/(?:Users|home)\/[a-z]/.test(readFileSync(join(ROOT, "scripts", "lib", "stand-in-find-gaps.js"), "utf8")), "the private gap list's default place is derived, not typed");
ok(Array.isArray(cases) && cases.length >= 50, `fixture has cases (${cases?.length})`);
const seen = new Set();
for (const c of cases) {
  const tops = [].concat(c.top);
  ok(typeof c.q === "string" && c.q.trim() && tops.length && tops.every((t) => typeof t === "string" && t), `case is { q, top }: ${JSON.stringify(c).slice(0, 80)}`);
  ok(!seen.has(c.q), `case "${c.q}" is listed once`);
  seen.add(c.q);
}

const srv = await bootServer({ stores: "find-misses", env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" } });
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const live = new Set((pricing.endpoints || []).map((e) => e.slug));
  for (const c of cases) {
    const tops = [].concat(c.top);
    ok(tops.every((t) => live.has(t)), `${tops.join(", ")} are live catalog tools`);
    const r = await fetch(`${srv.url}/api/find?q=${encodeURIComponent(c.q)}&k=3`);
    const j = await r.json();
    const top = j.results?.[0];
    const floor = Number.isFinite(j.weakScore) ? j.weakScore : FIND_WEAK_SCORE;
    ok(r.status === 200 && tops.includes(top?.slug), `"${c.q}" ranks ${tops.join(" or ")} first (got ${(j.results || []).map((x) => x.slug).join(",") || "none"})`);
    if (c.lead) {
      const second = j.results?.[1]?.score ?? 0;
      ok((top?.score ?? 0) >= c.lead * second, `"${c.q}" leads the runner-up by ${c.lead} times at least (${Math.round(top?.score ?? 0)} vs ${Math.round(second)})`);
    }
    // A multi-step task answered by a plan sketch is not recorded as a miss
    // (computeFind returns the sketch first), the same reading here.
    const miss = !j.plan && (!j.count || (top?.score ?? 0) < floor || j.rarestTermCovered === false);
    ok(!miss && !j.weakMatches, `"${c.q}" reads as served (count ${j.count}, score ${Math.round(top?.score ?? 0)}, rarest ${j.rarestTerm} covered ${j.rarestTermCovered})`);
  }
  // A question about how to call a tool names no task: the live answer is a
  // worked sample with no rows and no wish hint, so it is not recorded as a miss.
  for (const q of ["simple example of how to use this tool", "how to use this tool"]) {
    const j = await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent(q)}`)).json();
    ok(j.count === 0 && j.usageQuestion?.sample?.slug === "csv-to-json" && live.has("csv-to-json") && !("hint" in j) && !j.weakMatches, `"${q}" answers a worked sample, not a miss (${JSON.stringify(j.usageQuestion?.sample?.slug)}, hint ${j.hint})`);
  }
  // Real gaps stay misses: the nearby tool that ranks first does not do the operation.
  ok(committedGaps === undefined, "the committed fixture names no capability gap (they are private)");
  ok(gaps.length >= 5, `${gapsSource} gap list (${gaps.length})`);
  for (const q of gaps) {
    const j = await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent(q)}&k=3`)).json();
    const top = j.results?.[0];
    const floor = Number.isFinite(j.weakScore) ? j.weakScore : FIND_WEAK_SCORE;
    // A plan records each step that has no strong match as its own need.
    const miss = j.plan ? j.plan.steps.some((st) => st.match !== "strong") : (!j.count || (top?.score ?? 0) < floor || j.rarestTermCovered === false);
    ok(miss, `gap "${q}" stays a miss (top ${top?.slug || "none"}, rarest ${j.rarestTerm} covered ${j.rarestTermCovered}${j.plan ? ", plan" : ""})`);
  }
  // A room that is not a place to stay never reads as the room-types pack
  // (NOT_LODGING_ROOMS, src/find.js), and the rooms of a hotel or rental still
  // do: the named list and its controls.
  for (const q of ["book a hospital room", "reserve a conference room", "conference room booking", "escape room near me", "set up a chat room"]) {
    const j = await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent(q)}&k=3`)).json();
    const top = j.results?.[0];
    const miss = !j.plan && (!j.count || (top?.score ?? 0) < FIND_WEAK_SCORE || j.rarestTermCovered === false);
    ok(!(top?.slug === "skill-room-types" && !miss), `"${q}" does not read as served by the room-types pack (top ${top?.slug || "none"}, covered ${j.rarestTermCovered})`);
  }
  for (const q of ["hotel room types", "room types on a hotel page", "list the rooms of a rental", "room amenities for a hotel"]) {
    const j = await (await fetch(`${srv.url}/api/find?q=${encodeURIComponent(q)}&k=3`)).json();
    const top = j.results?.[0];
    ok(top?.slug === "skill-room-types" && j.rarestTermCovered !== false && !j.weakMatches, `CONTROL "${q}" is served by the room-types pack (top ${top?.slug || "none"}, covered ${j.rarestTermCovered})`);
  }
} finally {
  await srv.stop();
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
