// The private weekly rank record (scripts/bazaar-rank-record.js) and its job
// in .github/workflows/listing-rank-record.yml.
//
//   - eighteen fixed queries; a position is our first route's place, counted
//     only for our exact host and a path our catalog lists; a partial reply
//     with none of ours is unreadable, never absent;
//   - a drop: present then absent, out of the top 5, or 3 places or more;
//     a query not read this run is never a drop and keeps its last reading;
//   - the record is sealed (AES-256-GCM): another key or a changed byte cannot
//     open it, and the sealed text holds no query or position in the clear;
//   - the fetcher, against a stub: positions read, an unreadable query counted
//     apart, nothing printed but counts;
//   - the job: fixed issue title and text, the secret only in the record
//     step, the artifact and cache hold the sealed file only.
//
//   node scripts/test-bazaar-rank-record.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const R = await import("./bazaar-rank-record.js");
const { TITLE_RE } = await import("./lib/monitor-issue-text.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

ok(R.RANK_QUERIES.length === 18 && new Set(R.RANK_QUERIES).size === 18, "eighteen distinct queries");
for (const q of ["web search", "scrape url to markdown", "pdf to markdown", "weather", "crypto price", "llm chat completion", "x tweet search", "wallet portfolio"]) ok(R.RANK_QUERIES.includes(q), `the query "${q}" is measured`);

const routes = new Set(["/api/search", "/api/weather-current"]);
const res = (...urls) => ({ resources: urls.map((u) => ({ resource: u })) });
ok(R.positionIn(res("https://x.example/a", "https://agent402.tools/api/search"), routes).position === 2, "position: our first route's 1-based place");
ok(R.positionIn(res("https://agent402.tools/api/unknown", "https://agent402.tools.evil.example/api/search", "https://x.example/agent402.tools/api/search"), routes).position === null, "a path we do not list, a look-alike host or our host in a path is not ours");
ok(R.positionIn({ ...res("https://x.example/a"), partialResults: true }, routes).ok === false, "a partial reply without ours is unreadable, not absent");
ok(R.positionIn({ ...res("https://agent402.tools/api/search"), partialResults: true }, routes).position === 1, "a partial reply with ours proves the position");
ok(R.positionIn({}, routes).ok === false, "a reply without resources is unreadable");

ok(R.dropped(3, null) && R.dropped(4, 6) && R.dropped(8, 11) && R.dropped(1, 4) && R.dropped(1, 3) === false, "drop: absent now, out of the top 5, or 3 places down");
ok(!R.dropped(null, null) && !R.dropped(null, 9) && !R.dropped(9, 10) && !R.dropped(6, 4), "CONTROL: absent before, one place down outside the top 5, or a rise is no drop");
const rows = [{ query: "weather", ok: true, position: null }, { query: "web search", ok: true, position: 2 }, { query: "twitter", ok: false, reason: "timeout" }];
ok(R.verdict({ weather: 4, "web search": 2, twitter: 1 }, rows) === "drop", "verdict: a read query that dropped");
ok(R.verdict({ weather: null, "web search": 2, twitter: 1 }, rows) === "none", "verdict: an unread query (twitter) never counts as a drop");
ok(R.verdict(null, rows) === "unknown" && R.verdict({ other: 1 }, rows) === "unknown", "verdict: no record, or nothing read both times, is unknown");
const next = R.nextRecord({ v: 1, positions: { twitter: 7, weather: 4 } }, rows, "2026-12-10T00:00:00Z");
ok(next.positions.twitter === 7 && next.positions.weather === null && next.positions["web search"] === 2, "the next record keeps an unread query's last reading");

const KEY = "rank-record-test-key";
const sealed = R.seal(next, KEY);
ok(JSON.stringify(R.open(sealed, KEY)) === JSON.stringify(next), "seal and open round-trip");
ok(R.open(sealed, "another key") === null, "another key cannot open it");
const b = Buffer.from(sealed, "base64"); b[b.length - 1] ^= 1;
ok(R.open(b.toString("base64"), KEY) === null, "a changed byte cannot be opened");
ok(!/weather|search|twitter/.test(Buffer.from(sealed, "base64").toString("latin1")), "the sealed text holds no query in the clear");
ok(R.open("garbage", KEY) === null && R.open("", KEY) === null, "garbage opens as nothing");

// The fetcher against a stub.
{
  const calls = [];
  const fetchImpl = async (url) => {
    const q = new URL(url).searchParams.get("query");
    calls.push(q);
    if (q === "twitter") return { ok: false, status: 503, json: async () => ({}) };
    if (q === "weather") return { ok: true, json: async () => res("https://x.example/w", "https://agent402.tools/api/weather-current") };
    return { ok: true, json: async () => res("https://x.example/a") };
  };
  const got = await R.measureRanks(["weather", "twitter", "web search"], routes, { fetchImpl, sleep: async () => {}, pauseMs: 0 });
  ok(got[0].ok && got[0].position === 2, "fetcher: weather read at 2");
  ok(!got[1].ok && got[1].reason === "HTTP 503", "fetcher: a 5xx query is unread with its class");
  ok(got[2].ok && got[2].position === null, "fetcher: web search read as absent");
  ok(R.coverageLine(got) === "Rank queries measured: 2 of 3.\n", "coverage says counts only");
}

// The job.
{
  const wf = readFileSync(join(ROOT, ".github", "workflows", "listing-rank-record.yml"), "utf8");
  const job = wf.slice(wf.indexOf("jobs:"));
  ok(job.length > 100 && /timeout-minutes: \d+/.test(job) && /cron: /.test(wf), "the weekly job exists with a timeout");
  const title = (job.match(/TITLE: "([^"]+)"/) || [])[1];
  ok(TITLE_RE.test(title || "") && !/bazaar|cdp|coinbase/i.test(title), `fixed issue title (${title})`);
  ok(/node scripts\/check-issue\.js --title "\$TITLE"\n/.test(job) && !/--body-file/.test(job), "the issue is filed through check-issue.js with its fixed text");
  ok((job.match(/secrets\.BAZAAR_RANK_RECORD_KEY/g) || []).length === 1 && /id: record\n\s+env:\n\s+BAZAAR_RANK_RECORD_KEY/.test(job), "the key is handed to the record step only");
  ok(/path: out\/record\.enc/.test(job) && /path: \.rank-record\n/.test(job) && !/positions|coverage\.md\s*$/.test(job.split("upload-artifact")[1].split("\n- name")[0]), "artifact and cache hold the sealed file only");
  ok(!/cat out\/(drop|status)\.txt >> "\$GITHUB_STEP_SUMMARY"/.test(job) && /persist-credentials: false/.test(job), "nothing but the coverage line reaches the summary; no stored credentials");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
