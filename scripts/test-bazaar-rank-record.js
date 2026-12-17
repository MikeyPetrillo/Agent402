// The private daily rank record (scripts/bazaar-rank-record.js) and its job
// in .github/workflows/listing-rank-record.yml. Offline: every read is a stub.
//
//   - twenty fixed queries; a position is our first route's place, counted
//     only for our exact host and a path our catalog lists, beside the number
//     of results; a partial reply with none of ours, an empty one or one of
//     another shape is unread, never absent;
//   - a drop: in the top five within a week, then absent two days running;
//     one absent day, an unread day between, or a lower place is none;
//   - a search unread three days in a row is its own finding, never a drop;
//   - the record is sealed (AES-256-GCM): another key or a changed byte cannot
//     open it, the sealed text holds no query or position in the clear, the
//     earlier weekly record still opens, and old days leave;
//   - the fetcher: one read at a time with a pause between, our User-Agent, a
//     search that keeps failing is left alone, the second search is asked
//     only when its address is set;
//   - the job: daily, fixed issue titles and text, the secrets only in the
//     record step, the artifact and cache hold the sealed file only.
//
//   node scripts/test-bazaar-rank-record.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const R = await import("./bazaar-rank-record.js");
const { LISTING_CHECK_UA, SEARCH_URL } = await import("./bazaar-rank-monitor.js");
const { TITLE_RE } = await import("./lib/monitor-issue-text.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

ok(R.RANK_QUERIES.length === 20 && new Set(R.RANK_QUERIES).size === 20, "twenty distinct queries");
for (const q of ["text to video", "animate a photo", "generate an image", "image from text", "edit an image", "ai chat", "llm inference", "web search", "scrape a web page", "transcribe audio", "wallet balance", "stablecoin peg", "onchain sql", "funding rates", "text to speech", "company financials"]) ok(R.RANK_QUERIES.includes(q), `the query "${q}" is measured`);

const routes = new Set(["/api/search", "/api/weather-current"]);
const res = (...urls) => ({ resources: urls.map((u) => ({ resource: u })) });
const at2 = R.positionIn(res("https://x.example/a", "https://agent402.tools/api/search", "https://y.example/b"), routes);
ok(at2.position === 2 && Object.keys(at2).sort().join() === "ok,position", "position: our first route's 1-based place, and nothing else of the reply");
ok(R.positionIn(res("https://agent402.tools/api/unknown", "https://agent402.tools.evil.example/api/search", "https://x.example/agent402.tools/api/search"), routes).position === null, "a path we do not list, a look-alike host or our host in a path is not ours");
ok(R.positionIn({ results: [{ name: "a", url: "https://x.example/a" }, { name: "b", url: "https://agent402.tools/api/search?q=1" }] }, routes).position === 2, "a results list whose rows carry url is read the same way");
ok(R.positionIn({ ...res("https://x.example/a"), partialResults: true }, routes).ok === false, "a partial reply without ours is unread, not absent");
ok(R.positionIn({ ...res("https://agent402.tools/api/search"), partialResults: true }, routes).position === 1, "a partial reply with ours proves the position");
for (const [name, body] of Object.entries({ "no list": {}, "null": null, "an error body": { error: "x" }, "an empty list": { resources: [] }, "rows without an address": { results: [{ name: "a" }] } })) ok(R.positionIn(body, routes).ok === false, `unread, never absent: ${name}`);

// The rules, on records built a day at a time. A day is our place, null for
// absent, undefined for a day the search was not read.
const DAY = 86_400_000, START = Date.parse("2027-01-01T07:53:00Z");
const iso = (i) => new Date(START + i * DAY).toISOString();
const history = (days, source = "first") => days.reduce((rec, p, i) => R.nextRecord(rec, { [source]: [p === undefined ? { query: "web search", ok: false, reason: "timeout" } : { query: "web search", ok: true, position: p }] }, iso(i)), null);
const drop = (days) => R.dropped(history(days), "first", "web search");
ok(drop([3, null, null]) && drop([5, null, null, null]), "drop: in the top five, then absent two days running, and it stays one while absent");
ok(drop([3, 8, null, null]), "drop: a slide out of the top five on the way to absent is still a drop");
ok(!drop([3, null]), "one absent day is no drop");
ok(!drop([3, null, null, 9]), "back in the results: no drop");
ok(!drop([3, 9, 12]), "a lower place is no drop");
ok(!drop([6, null, null]) && !drop([null, null, null]), "never in the top five: no drop");
ok(!drop([3, null, undefined, null]), "absent, unread, absent is not two days running");
ok(!drop([3, undefined, undefined, undefined]), "a search that cannot be read is never a drop");
ok(drop([3, null, null, undefined]), "an unread day does not clear a drop");
ok(!drop([3, ...Array(R.LOOKBACK_DAYS).fill(9), null, null]), "in the top five longer ago than the look-back: no drop");
const out = (days) => R.unread(history(days), "first");
ok(out([3, undefined, undefined, undefined]) && !out([3, undefined, undefined]) && !out([undefined, undefined, undefined, 4]), "unread: three days in a row, not two, and one read day clears it");
{
  const part = (n) => [0, 1, 2].reduce((rec, i) => R.nextRecord(rec, { first: R.RANK_QUERIES.map((query, k) => (k < n ? { query, ok: true, position: 1 } : { query, ok: false, reason: "HTTP 503" })) }, iso(i)), null);
  ok(R.unread(part(9), "first") && !R.unread(part(10), "first"), "a search that answers under half its queries counts as unread that day");
  const two = R.nextRecord(history([3, null, null]), { second: [{ query: "web search", ok: false, reason: "timeout" }] }, iso(2));
  const f = R.findings(two, ["first", "second"]);
  ok(f.drops.length === 1 && f.drops[0].source === "first" && !f.unread.length, "each search is judged on its own readings");
  ok(R.findings(two, ["second"]).drops.length === 0, "a search no longer asked raises nothing");
  ok(R.dropWord(history([3, null, null]), ["first"]) === "drop" && R.dropWord(history([3, 3, 3]), ["first"], ["web search"]) === "none" && R.dropWord(history([null, null]), ["first"], ["web search"]) === "unknown", "the word: drop, none, and unknown while the record is too short to clear an issue");
}
{
  const same = R.nextRecord(history([3]), { first: [{ query: "web search", ok: false, reason: "timeout" }] }, iso(0));
  ok(Object.keys(same.days).length === 1 && same.days["2027-01-01"].first.q["web search"] === 3, "a second run on a day keeps a reading it could not make again");
  const long = history(Array(R.KEEP_DAYS + 5).fill(2));
  ok(Object.keys(long.days).length === R.KEEP_DAYS, `the record keeps ${R.KEEP_DAYS} days`);
}

const KEY = "rank-record-test-key";
const rec = history([3, null]);
const sealed = R.seal(rec, KEY);
ok(JSON.stringify(R.open(sealed, KEY)) === JSON.stringify(rec), "seal and open round-trip");
ok(R.open(sealed, "another key") === null, "another key cannot open it");
const b = Buffer.from(sealed, "base64"); b[b.length - 1] ^= 1;
ok(R.open(b.toString("base64"), KEY) === null, "a changed byte cannot be opened");
ok(!/search|first|days/.test(Buffer.from(sealed, "base64").toString("latin1")), "the sealed text holds no query in the clear");
ok(R.open("garbage", KEY) === null && R.open("", KEY) === null, "garbage opens as nothing");
{
  const old = R.open(R.seal({ v: 1, at: iso(0), positions: { "web search": 2, weather: null } }, KEY), KEY);
  ok(old?.days["2027-01-01"].first.q["web search"] === 2 && old.days["2027-01-01"].first.q.weather === null, "the earlier weekly record opens as that day's readings");
}

// The fetcher and a whole run, against stubs.
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
{
  const calls = [];
  const fetchImpl = async (url) => {
    const q = new URL(url).searchParams.get("query");
    calls.push(q);
    if (q === "twitter") return reply({}, 503);
    return reply(q === "weather" ? res("https://x.example/w", "https://agent402.tools/api/weather-current") : res("https://x.example/a"));
  };
  const pauses = [];
  const got = await R.measureRanks(["weather", "twitter", "web search"], routes, { fetchImpl, sleep: async (ms) => { pauses.push(ms); } });
  ok(got[0].ok && got[0].position === 2 && !("count" in got[0]), "fetcher: weather read at 2");
  ok(!got[1].ok && got[1].reason === "HTTP 503", "fetcher: a 5xx query is unread with its class");
  ok(got[2].ok && got[2].position === null, "fetcher: web search read as absent");
  ok(pauses.filter((ms) => ms === R.PAUSE_MS).length >= 3, "fetcher: a pause follows each query");
  ok(R.coverageLine("first", got) === "First search. Queries measured: 2 of 3. Not measured: HTTP 503 (1).\n", "coverage says counts and reason classes only");
  let n = 0;
  const dead = await R.measureRanks(R.RANK_QUERIES, routes, { fetchImpl: async () => { n++; return reply({}, 403); }, sleep: async () => {} });
  ok(n === R.STOP_AFTER_FAILURES && dead.length === R.RANK_QUERIES.length && dead.every((r) => !r.ok), `a search that refuses is left alone after ${R.STOP_AFTER_FAILURES} tries, every query unread`);
}
{
  const SECOND = "https://second.example/v1/search", SCHEDULED = { GITHUB_EVENT_NAME: "schedule", GITHUB_RUN_ATTEMPT: "1" };
  const world = ({ first, second }) => {
    const seen = [];
    let open = 0, most = 0;
    const fetchImpl = async (url, init = {}) => {
      seen.push({ url, init });
      most = Math.max(most, ++open);
      await null;
      open--;
      if (url.endsWith("/api/pricing")) return reply({ endpoints: [...routes].map((path) => ({ path })) });
      const f = url.startsWith(SEARCH_URL) ? first : second;
      return f ? reply(f) : reply({}, 500);
    };
    return { seen, fetchImpl, most: () => most };
  };
  const ours = res("https://x.example/a", "https://agent402.tools/api/search"), none = res("https://x.example/a");
  const env = { BAZAAR_RANK_RECORD_KEY: KEY };
  const day = async (i, prevText, w, e = env) => R.run({ env: e, prevText, fetchImpl: w.fetchImpl, sleep: async () => {}, now: () => START + i * DAY });

  const w0 = world({ first: ours });
  const d0 = await day(0, null, w0);
  ok(d0.status === "measured" && d0.drop === "unknown" && d0.unread === "none" && d0.record, "run: a first day is measured and proves nothing yet");
  ok(w0.seen.every((c) => c.url.startsWith(SEARCH_URL) || c.url === "https://agent402.tools/api/pricing") && w0.seen.length === 21, "run: with no second address, only the first search is asked");
  ok(w0.most() === 1 && w0.seen.every((c) => c.init.headers["user-agent"] === LISTING_CHECK_UA && c.init.signal), "run: one read at a time, each with a timeout and our User-Agent");
  ok(/^Agent402\S* \(\+https:\/\/agent402\.tools\/[a-z]+\)$/.test(LISTING_CHECK_UA), "the User-Agent names us and our page, nobody else");
  const d1 = await day(1, d0.record, world({ first: none }));
  const d2 = await day(2, d1.record, world({ first: none }));
  ok(d1.drop !== "drop" && d2.drop === "drop", "run: the second absent day is a drop, the first is not");
  const back = await day(3, d2.record, world({ first: ours }));
  ok(back.drop === "none", "run: back in the results clears it");
  let prev = d0.record, last;
  for (const i of [1, 2, 3]) { last = await day(i, prev, world({})); prev = last.record; if (i < 3) ok(last.unread === "none" && last.drop !== "drop", `run: failing day ${i} pages nothing`); }
  ok(last.status === "unmeasured" && last.unread === "unread" && last.drop === "none", "run: the third failing day is an unread search, not a drop");
  const w2 = world({ first: ours, second: { results: [{ url: "https://agent402.tools/api/search" }] } });
  const both = await day(0, null, w2, { ...env, ...SCHEDULED, RANK_SECOND_SEARCH_URL: SECOND });
  const posts = w2.seen.filter((c) => c.url === SECOND);
  ok(posts.length === 20 && posts.every((c) => c.init.method === "POST" && c.init.redirect === "error" && Object.keys(JSON.parse(c.init.body)).join() === "query"), "run: the second search is asked by POST with the query alone, no redirect followed");
  ok(R.open(both.record, KEY).days["2027-01-01"].second.q["web search"] === 1 && !/count/.test(JSON.stringify(R.open(both.record, KEY))), "run: the second search's place is recorded, no count");
  ok(!("second" in R.sourcesFor({ RANK_SECOND_SEARCH_URL: "http://second.example" })) && !("second" in R.sourcesFor({})), "an address that is not https, or none, asks nothing");
  const keyless = await day(0, null, world({ first: ours }), {});
  ok(keyless.record === null && keyless.drop === "unknown" && keyless.unread === "unknown", "with no key nothing is kept and nothing pages");
  const blind = await R.run({ env, prevText: d2.record, fetchImpl: async () => reply({}, 500), sleep: async () => {}, now: () => START + 3 * DAY });
  ok(blind.status === "unmeasured" && blind.drop === "unknown" && blind.unread === "unknown" && blind.catalog === "unknown", "our own catalog unread for a day: nothing is opened or closed");
  {
    // It stays unread: the third day pages, a read day clears it, the searches' own days are kept.
    const noCatalog = { fetchImpl: async () => reply({}, 500) };
    let p = d0.record; const words = [];
    for (const i of [1, 2, 3, 4]) { const r = await day(i, p, noCatalog); p = r.record; words.push(`${r.catalog}/${r.drop}/${r.unread}`); }
    ok(words.join(" ") === "unknown/unknown/unknown unknown/unknown/unknown unread/unknown/unknown unread/unknown/unknown", `our own catalog unread three days running pages as its own finding (${words.join(" ")})`);
    const read = await day(5, p, world({ first: ours }));
    ok(read.catalog === "none" && R.open(read.record, KEY).days["2027-01-01"].first.q["web search"] === 2, "a day it is read clears it, and no reading was lost");
    ok((await day(0, null, noCatalog, {})).record === null, "with no key an unread catalog keeps nothing");
  }
  {
    // A lost record mid-outage or mid-drop never closes the open issue.
    let p = null; const u = [], dr = [];
    for (const i of [0, 1, 2]) { const r = await day(i, p, world({})); p = r.record; u.push(r.unread); }
    ok(u.join() === "unknown,unknown,unread", `a record begun again mid-outage says unknown until it can tell (${u})`);
    p = null;
    for (const i of [0, 1, 2, 3, 4]) { const r = await day(i, p, world({ first: none })); p = r.record; dr.push(r.drop); }
    ok(dr.every((w) => w === "unknown"), `a record begun again while we are absent never says none (${dr})`);
    // One query never ours does not hold an issue this record opened.
    const part = (pos) => ({ first: [{ query: "web search", ok: true, position: pos }, { query: "ai chat", ok: true, position: null }] });
    const rec = [3, null, null, 2].reduce((r, pos, i) => R.nextRecord(r, part(pos), iso(i)), null);
    ok(R.dropWord(rec, ["first"], ["web search", "ai chat"]) === "none", "a drop this record raised is cleared by the return, whatever else was never ours");
  }
  {
    // The second search: each query once a day at the most.
    const e = { ...env, ...SCHEDULED, RANK_SECOND_SEARCH_URL: SECOND };
    const asked = async (prevText, ev, w = world({ first: ours })) => { const r = await day(0, prevText, w, ev); return { r, n: w.seen.filter((c) => c.url === SECOND).length }; };
    const down = await asked(null, e);
    ok(down.n === R.STOP_AFTER_FAILURES, `a failing second search is asked once per query, never again (${down.n} requests)`);
    ok((await asked(down.r.record, e)).n === 0 && (await asked(both.record, e)).n === 0, "no second run on a day it was asked");
    ok((await asked(null, { ...e, GITHUB_EVENT_NAME: "workflow_dispatch" })).n === 0 && (await asked(null, { ...e, GITHUB_RUN_ATTEMPT: "2" })).n === 0, "a run by hand or a re-run never asks it, a lost record included");
  }
  ok([d0, d1, d2, both].every((r) => !R.RANK_QUERIES.some((q) => r.coverage.includes(q)) && !/position|absent|top/i.test(r.coverage)), "the summary names no query and no position");
}

// The job.
{
  const wf = readFileSync(join(ROOT, ".github", "workflows", "listing-rank-record.yml"), "utf8");
  const job = wf.slice(wf.indexOf("jobs:"));
  const tmin = Number((job.match(/timeout-minutes: (\d+)/) || [])[1]);
  ok(R.WORST_CASE_MS + 3 * 60_000 <= tmin * 60_000, `the script's worst case plus setup fits timeout-minutes (${tmin})`);
  ok(/cron: "\d+ \d+ \* \* \*"/.test(wf), "the job runs daily");
  const titles = [...job.matchAll(/TITLE: "([^"]+)"/g)].map((m) => m[1]);
  ok(titles.length === 3 && new Set(titles).size === 3 && titles.every((t) => TITLE_RE.test(t) && !/bazaar|cdp|coinbase/i.test(t)), `fixed issue titles (${titles.join("; ")})`);
  ok((job.match(/node scripts\/check-issue\.js --title "\$TITLE"\n/g) || []).length === 3 && !/--body-file/.test(job), "each issue is filed through check-issue.js with its fixed text");
  ok((job.match(/secrets\.BAZAAR_RANK_RECORD_KEY/g) || []).length === 1 && (job.match(/secrets\.RANK_SECOND_SEARCH_URL/g) || []).length === 1 && /id: record\n\s+env:\n\s+BAZAAR_RANK_RECORD_KEY.*\n\s+RANK_SECOND_SEARCH_URL/.test(job), "the secrets are handed to the record step only");
  ok(/path: out\/record\.enc/.test(job) && /path: \.rank-record\n/.test(job) && !/positions|coverage\.md\s*$/.test(job.split("upload-artifact")[1].split("\n- name")[0]), "artifact and cache hold the sealed file only");
  ok(!/cat out\/(drop|status|unread|catalog)\.txt >> "\$GITHUB_STEP_SUMMARY"/.test(job) && /persist-credentials: false/.test(job), "nothing but the coverage line reaches the summary; no stored credentials");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
