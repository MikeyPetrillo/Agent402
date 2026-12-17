#!/usr/bin/env node
// github-repo on the Software Heritage archive (src/tools/swh-repo.js,
// src/tools/enrich-kit.js), driven with the archive stubbed at fetch:
//   - the answer keeps github-repo's shape (the published example's keys),
//     fills what the archive holds, and gives null with a named reason in
//     `unavailable` (its fields and the reason) for every field it does not hold;
//   - no person's name or email from the archive's metadata reaches the answer
//     (its terms, 3.1), though the stub sends both;
//   - attribution is on the answer and in the description; the only host read
//     is the archive's; upstreamHosts names it;
//   - a repository the archive has not visited is 404; an archive 5xx is 502;
//   - the pace: a call past the hourly reads answers 503 with Retry-After and
//     makes no read; the archive's own low remaining count or its 429 holds
//     every call until its reset; reads free up after an hour.
// No network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ENRICH_TOOLS } from "../src/tools/enrich-kit.js";
import { createSwhPace, _setSwhPaceForTest, SWH_HOST, SWH_READS_PER_CALL, SWH_READS_PER_HOUR, UNAVAILABLE } from "../src/tools/swh-repo.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const tool = ENRICH_TOOLS.find((t) => t.slug === "github-repo");
const SNAP = "0dff15a1994d9f1cf316066f95f630a9319e88a4", REV = "43fca52d28a422c8be48fd489cbd4f2d6152bab6";
const API = `https://${SWH_HOST}/api/1`;
const ORIGIN = "https://github.com/expressjs/express";
const PERSON = "Jane Example", EMAIL = "jane@example.com";

function stub({ visit = 200, remaining = "650", status429 = false, retryAfter = null, metaStatus = 200, revStatus = 200 } = {}) {
  const seen = [];
  const json = (status, body, extra = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-ratelimit-limit": "700", "x-ratelimit-remaining": remaining, "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800), ...extra } });
  const fn = async (url) => {
    const u = String(url);
    seen.push(u);
    if (status429) return json(429, { error: "rate" }, retryAfter === null ? {} : { "retry-after": retryAfter });
    if (u === `${API}/origin/${ORIGIN}/visit/latest/?require_snapshot=true`) {
      if (visit === 404) return json(404, { exception: "NotFoundExc" });
      if (visit >= 500) return json(visit, { error: "down" });
      return json(200, { origin: ORIGIN, visit: 212, date: "2026-11-29T15:35:14.351000+00:00", status: "full", snapshot: SNAP, type: "git" });
    }
    if (u === `${API}/snapshot/${SNAP}/?branches_count=1&target_types=alias`) return json(200, { id: SNAP, branches: { HEAD: { target: "refs/heads/master", target_type: "alias", target_url: `${API}/revision/${REV}/` } } });
    if (u === `${API}/origin/${ORIGIN}/intrinsic-metadata/`) {
      if (metaStatus === 404) return json(404, { exception: "NotFoundExc" });
      return json(200, { name: "express", description: "Fast, unopinionated, minimalist web framework", url: "https://expressjs.com/", license: "https://spdx.org/licenses/MIT", version: "5.3.0", keywords: ["api", "web", "framework"], programmingLanguage: "JavaScript", author: [{ name: PERSON, email: EMAIL }], contributor: [{ name: PERSON, email: EMAIL }], maintainer: { name: PERSON, email: EMAIL } });
    }
    if (u === `${API}/revision/${REV}/`) {
      if (revStatus !== 200) return json(revStatus, { error: "x" });
      return json(200, { id: REV, committer_date: "2026-11-02T15:15:26-05:00", author: { fullname: `${PERSON} <${EMAIL}>`, email: EMAIL }, committer: { fullname: `${PERSON} <${EMAIL}>`, email: EMAIL }, message: "commit message", directory: "697a8f753f84d52149bce47e75228d3d6ef4ed77" });
    }
    return json(404, { exception: "NotFoundExc" });
  };
  return { fn, seen };
}
async function call(input, opts) {
  const s = stub(opts);
  const real = globalThis.fetch;
  globalThis.fetch = s.fn;
  try { return { out: await tool.handler(input), seen: s.seen }; }
  catch (e) { return { err: e, seen: s.seen }; }
  finally { globalThis.fetch = real; }
}

// ---- the definition -------------------------------------------------------------
ok(tool && tool.price === "$0.005" && tool.route === "POST /api/github-repo", "github-repo keeps its slug, route and price");
ok(JSON.stringify(tool.upstreamHosts) === JSON.stringify([SWH_HOST]), "upstreamHosts names the archive host only");
ok(/Software Heritage archive \(archive\.softwareheritage\.org\)/.test(tool.description), "the description names the source");
ok(!/api\.github\.com|stargazers|Bring your own/i.test(tool.description), "the description names no GitHub API read and offers no own key");
const example = tool.discovery.output.example;

// ---- an archived repository ----------------------------------------------------------
_setSwhPaceForTest(createSwhPace());
{
  const { out, seen, err } = await call({ owner: "expressjs", repo: "express" });
  ok(!err, `a repository the archive holds is answered (${err?.message || "ok"})`);
  ok(JSON.stringify(Object.keys(out).sort()) === JSON.stringify([...Object.keys(example), "untrustedContent"].sort()), "the answer has exactly the published example's fields and the marker");
  ok(out.defaultBranch === "master" && out.pushedAt === "2026-11-02T20:15:26.000Z" && out.asOf === "2026-11-29T15:35:14.351Z", `branch, last commit (UTC) and asOf from the archive (${out.defaultBranch}, ${out.pushedAt}, ${out.asOf})`);
  ok(out.license === "MIT" && out.description.startsWith("Fast") && out.homepage === "https://expressjs.com/" && out.version === "5.3.0" && out.language === "JavaScript" && out.topics.join(",") === "api,web,framework", "license (SPDX), description, homepage, version, language and keywords from the archive's metadata");
  const NULLS = ["stars", "forks", "watchers", "openIssues", "languages", "createdAt", "archived", "fork"];
  ok(NULLS.every((k) => out[k] === null), "every field the archive does not hold is null");
  ok(JSON.stringify(out.unavailable?.fields) === JSON.stringify(NULLS) && typeof out.unavailable.reason === "string" && out.unavailable.reason.length > 10 && Object.keys(out.unavailable).join() === "fields,reason", "and unavailable lists exactly those fields, with the reason");
  ok(JSON.stringify(out.unavailable) === JSON.stringify(UNAVAILABLE) && JSON.stringify(example.unavailable) === JSON.stringify(UNAVAILABLE), "the published example carries the same list and reason");
  ok(out.source === "Software Heritage" && /archive\.softwareheritage\.org/.test(out.attribution) && out.archiveUrl === `https://${SWH_HOST}/browse/origin/?origin_url=${encodeURIComponent(ORIGIN)}`, "the answer credits the archive and links its page");
  const text = JSON.stringify(out);
  ok(!text.includes(PERSON) && !text.includes(EMAIL) && !text.includes("commit message"), "no person's name or email (and no commit message) from the archive reaches the answer");
  ok(text.includes("express") && text.includes("MIT"), "control: the answer does carry the archive's other fields");
  ok(seen.length === SWH_READS_PER_CALL && seen.every((u) => new URL(u).host === SWH_HOST), `four reads, every one on the archive host (${seen.length})`);
}
{
  const { out } = await call({ owner: "expressjs", repo: "express" }, { metaStatus: 404, revStatus: 500 });
  ok(out === undefined, "an archive error on a later read is not hidden");
  const r = await call({ owner: "expressjs", repo: "express" }, { metaStatus: 404 });
  ok(r.out && r.out.description === null && r.out.license === null && r.out.defaultBranch === "master" && r.out.topics.length === 0, "no metadata file in the archive: those fields are null, the rest stand");
}
{
  const { err, seen } = await call({ owner: "expressjs", repo: "express" }, { visit: 404 });
  ok(err?.statusCode === 404 && /not in the Software Heritage archive/.test(err.message) && seen.length === 1, "a repository the archive has not visited is 404 after one read");
  const down = await call({ owner: "expressjs", repo: "express" }, { visit: 503 });
  ok(down.err?.statusCode === 502, `an archive 5xx is 502 (${down.err?.statusCode})`);
}

// ---- the pace -----------------------------------------------------------------------
{
  let t = 1_000_000;
  const p = createSwhPace({ perHour: 8, now: () => t });
  _setSwhPaceForTest(p);
  ok(!(await call({ owner: "expressjs", repo: "express" })).err, "pace: the first call has room");
  ok(!(await call({ owner: "expressjs", repo: "express" })).err && p.used() === 8, `pace: the second call has room (8 reads made, ${p.used()})`);
  const third = await call({ owner: "a", repo: "b" }, { visit: 404 });
  ok(third.err?.statusCode === 503 && Number.isInteger(third.err.retryAfter) && third.err.retryAfter > 0 && third.seen.length === 0, `pace: past the hour's reads a call answers 503 with Retry-After and reads nothing (${third.err?.retryAfter})`);
  t += 3_600_001;
  ok(!(await call({ owner: "a", repo: "b" }, { visit: 404 })).err?.retryAfter, "pace: an hour later the reads are free again");
  ok(p.used() === 1, `pace: a call that stops at a first-read 404 counts one read, not ${SWH_READS_PER_CALL} (${p.used()})`);
  ok(SWH_READS_PER_HOUR < 700, `pace: the default hourly reads (${SWH_READS_PER_HOUR}) sit under the archive's anonymous quota`);
}
{ // reads not made are given back: a 404 call leaves room for a full one
  const t = 2_000_000;
  const p = createSwhPace({ perHour: SWH_READS_PER_CALL + 1, now: () => t });
  _setSwhPaceForTest(p);
  const miss = await call({ owner: "a", repo: "b" }, { visit: 404 });
  ok(miss.err?.statusCode === 404 && miss.seen.length === 1 && p.used() === 1, `pace: a first-read 404 counts the one read it made (${p.used()})`);
  const full = await call({ owner: "expressjs", repo: "express" });
  ok(!full.err && full.seen.length === SWH_READS_PER_CALL && p.used() === SWH_READS_PER_CALL + 1, `pace: so a full call still has room after it (${full.err?.message || p.used()})`);
  const over = await call({ owner: "a", repo: "b" }, { visit: 404 });
  ok(over.err?.statusCode === 503 && over.seen.length === 0, "control: the hour is then full and the next call reads nothing");
}
{
  let t = Date.now();
  _setSwhPaceForTest(createSwhPace({ now: () => t }));
  await call({ owner: "a", repo: "b" }, { visit: 404, remaining: "5" });
  const held = await call({ owner: "a", repo: "b" }, { visit: 404 });
  ok(held.err?.statusCode === 503 && held.seen.length === 0 && held.err.retryAfter > 0, `pace: the archive's low remaining count holds the next call before any read (${held.err?.retryAfter})`);
  _setSwhPaceForTest(createSwhPace({ now: () => t }));
  const limited = await call({ owner: "a", repo: "b" }, { status429: true });
  ok(limited.err?.statusCode === 503 && Number.isInteger(limited.err.retryAfter) && limited.err.retryAfter > 1700 && limited.err.retryAfter <= 1800, `pace: the archive's 429 is a retryable 503 with Retry-After from the pace's wait (${limited.err?.retryAfter})`);
  const after = await call({ owner: "a", repo: "b" }, { visit: 404 });
  ok(after.err?.statusCode === 503 && after.seen.length === 0, "and holds the next call");
  _setSwhPaceForTest(createSwhPace({ now: () => t }));
  const told = await call({ owner: "a", repo: "b" }, { status429: true, retryAfter: "42" });
  ok(told.err?.statusCode === 503 && told.err.retryAfter === 42, `pace: the archive's own Retry-After is passed on (${told.err?.retryAfter})`);
  _setSwhPaceForTest(createSwhPace({ now: () => t }));
  const fine = await call({ owner: "a", repo: "b" }, { visit: 404, remaining: "600" });
  const next = await call({ owner: "a", repo: "b" }, { visit: 404 });
  ok(fine.err?.statusCode === 404 && next.err?.statusCode === 404, "control: a healthy remaining count holds nothing");
}
_setSwhPaceForTest(null);

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
