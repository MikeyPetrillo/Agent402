// Repository facts from the Software Heritage archive, for github-repo
// (src/tools/enrich-kit.js).
//
// SOURCE AND TERMS. archive.softwareheritage.org's public API, keyless. Its
// terms of use (https://www.softwareheritage.org/legal/api-terms-of-use/):
// 3.2, metadata "is considered factual, not covered by copyright, and may be
// freely used, as long as you comply with article 3.1"; 3.1, no systematic
// use of personal information; 2.1, no massive extraction; 2.2, quotas may
// not be circumvented. So:
//   - only factual fields are read and returned (default branch, last commit
//     time, archive date, and from the archive's intrinsic metadata the
//     description, homepage, license, keywords, language and version); the
//     metadata's people (author, contributor, maintainer, with their names and
//     emails) are never read into the answer (3.1);
//   - one repository per call, four reads at most (2.1);
//   - every read is paced under the anonymous quota (2.2), below.
// Every answer names the archive and links its page for the repository.
//
// THE PACE. Shared by every call in this process: at most SWH_READS_PER_HOUR
// reads in any rolling hour (below the anonymous quota, which the API's
// X-RateLimit-Limit header reported as 700 an hour on 2026-12-05). A call
// starts only when the hour has room for all of its reads, so it either has
// room or makes none; the reads it did not make (a repository the archive has
// not visited stops after one) are given back when it ends, so the hour
// counts the reads actually made. When the archive reports few reads left
// (X-RateLimit-Remaining at or under SWH_REMAINING_FLOOR) or answers 429,
// no call starts until its reset. A call refused by the pace answers 503 with
// Retry-After before any read (a 5xx: never charged); the archive's own 429
// answers 503 with Retry-After too, from the archive's Retry-After header when
// it sends one, else the pace's wait.
//
// FIELDS THE ARCHIVE DOES NOT HOLD (stars, forks, watchers, open issues, the
// language byte mix, creation time, the archived and fork flags) are null,
// and `unavailable` names each with the reason.
import { upstreamFetch, bodyUnderDeadline } from "../upstream-deadline.js";
import { ssrfDispatcher } from "./fetch-guard.js";
import { sourceFieldMissing } from "./source-field.js";

export const SWH_HOST = "archive.softwareheritage.org";
export const SWH_API = `https://${SWH_HOST}/api/1`;
export const SWH_SOURCE = "Software Heritage";
export const SWH_ATTRIBUTION = "Repository facts from the Software Heritage archive (archive.softwareheritage.org), used under its API terms of use; stars, forks, watchers and open issues are not held there.";
export const SWH_READS_PER_HOUR = 600;
export const SWH_REMAINING_FLOOR = 20;
export const SWH_READS_PER_CALL = 4;
const HOUR_MS = 3_600_000;
const TIMEOUT_MS = 10_000;

export const UNAVAILABLE_REASONS = Object.freeze({
  stars: "not in the archive: star counts are kept only by the hosting site",
  forks: "not in the archive: fork counts are kept only by the hosting site",
  watchers: "not in the archive: watcher counts are kept only by the hosting site",
  openIssues: "not in the archive: issues are kept only by the hosting site",
  languages: "not in the archive's metadata: no language byte mix is published",
  createdAt: "not in the archive: the repository's creation time is kept only by the hosting site",
  archived: "not in the archive: the archived flag is kept only by the hosting site",
  fork: "not in the archive: the fork flag is kept only by the hosting site",
});

const bad = (message, statusCode, extra) => Object.assign(new Error(message), { statusCode }, extra || {});

/** The process-wide pace. `now` is a test seam. */
export function createSwhPace({ perHour = SWH_READS_PER_HOUR, now = () => Date.now() } = {}) {
  const reads = []; // start times, oldest first
  let holdUntil = 0;
  const prune = (t) => { while (reads.length && reads[0] <= t - HOUR_MS) reads.shift(); };
  return {
    /**
     * Reserve `n` reads now, or throw a 503 with Retry-After seconds. Returns
     * `release(k)`, which gives back `k` of them that were not made.
     */
    reserve(n) {
      const t = now();
      prune(t);
      if (t < holdUntil) throw bad("The Software Heritage archive asked for a pause - retry shortly", 503, { retryAfter: Math.max(1, Math.ceil((holdUntil - t) / 1000)) });
      if (reads.length + n > perHour) {
        const freeAt = reads[reads.length + n - perHour - 1] + HOUR_MS;
        throw bad("Reads of the Software Heritage archive are at this server's hourly pace - retry shortly", 503, { retryAfter: Math.max(1, Math.ceil((freeAt - t) / 1000)) });
      }
      for (let i = 0; i < n; i++) reads.push(t);
      let held = n;
      return (k) => {
        for (let give = Math.min(Math.max(0, Math.floor(k) || 0), held); give > 0; give--) {
          const i = reads.lastIndexOf(t);
          if (i < 0) break;
          reads.splice(i, 1);
          held--;
        }
      };
    },
    /** Seconds until the archive's own hold ends (0 when none). */
    holdSeconds() { const t = now(); return t < holdUntil ? Math.max(1, Math.ceil((holdUntil - t) / 1000)) : 0; },
    /** Read the archive's own rate headers after each answer. */
    observe(status, headers) {
      const remaining = Number(headers?.get?.("x-ratelimit-remaining"));
      const reset = Number(headers?.get?.("x-ratelimit-reset"));
      const resetMs = Number.isFinite(reset) && reset > 0 ? reset * 1000 : now() + 60_000;
      if (status === 429 || (Number.isFinite(remaining) && remaining <= SWH_REMAINING_FLOOR)) holdUntil = Math.max(holdUntil, Math.min(resetMs, now() + HOUR_MS));
    },
    used() { prune(now()); return reads.length; },
  };
}
let pace = createSwhPace();
export function _setSwhPaceForTest(p) { pace = p || createSwhPace(); }

// The archive's Retry-After: delta seconds or an HTTP date; null when absent
// or unreadable. Held to one hour, like the pace's own hold.
function retryAfterHeader(headers) {
  const v = String(headers?.get?.("retry-after") ?? "").trim();
  if (!v) return null;
  const secs = /^\d{1,9}$/.test(v) ? Number(v) : (Date.parse(v) - Date.now()) / 1000;
  return Number.isFinite(secs) ? Math.min(3600, Math.max(1, Math.ceil(secs))) : null;
}

async function swhGet(path, { fetchImpl, made } = {}) {
  const url = `${SWH_API}${path}`;
  const ctx = { label: SWH_SOURCE, step: "lookup", timeoutMs: TIMEOUT_MS, tag: "[swh]", ...(fetchImpl ? { fetchImpl } : {}) };
  if (made) made.n++;
  const res = await upstreamFetch(url, { headers: { Accept: "application/json", "User-Agent": "Agent402/1.0 (+https://agent402.tools)" }, dispatcher: ssrfDispatcher, redirect: "error" }, ctx);
  pace.observe(res.status, res.headers);
  if (res.status === 429) {
    try { await res.arrayBuffer(); } catch { /* drained */ }
    throw bad(`${SWH_SOURCE} rate limit reached - retry shortly`, 503, { retryAfter: retryAfterHeader(res.headers) ?? (pace.holdSeconds() || 60) });
  }
  if (res.status === 404) { try { await res.arrayBuffer(); } catch { /* drained */ } return null; }
  if (!res.ok) throw bad(`${SWH_SOURCE} error (HTTP ${res.status})`, 502);
  try { return await bodyUnderDeadline(res.json(), ctx); } catch (err) {
    if (err?.statusCode) throw err;
    throw bad(`${SWH_SOURCE} returned non-JSON`, 502);
  }
}

const str = (v, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const HEX40 = /^[0-9a-f]{40}$/;
function spdxOf(v) {
  const one = Array.isArray(v) ? v[0] : v;
  const s = typeof one === "string" ? one : typeof one?.["@id"] === "string" ? one["@id"] : typeof one?.identifier === "string" ? one.identifier : null;
  if (!s) return null;
  const m = /spdx\.org\/licenses\/([A-Za-z0-9.+-]{1,64})/.exec(s);
  return m ? m[1] : /^[A-Za-z0-9.+-]{1,64}$/.test(s) ? s : null;
}
function languageOf(v) {
  const one = Array.isArray(v) ? v[0] : v;
  return str(typeof one === "string" ? one : one?.name, 60);
}
function utc(s) {
  const t = Date.parse(String(s ?? ""));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** github-repo's answer for https://github.com/<owner>/<repo>, from the archive. */
export async function swhRepoFacts(owner, repo, { fetchImpl } = {}) {
  const release = pace.reserve(SWH_READS_PER_CALL);
  const made = { n: 0 };
  try { return await swhFacts(owner, repo, { fetchImpl, made }); }
  finally { release(SWH_READS_PER_CALL - made.n); }
}
async function swhFacts(owner, repo, { fetchImpl, made }) {
  const origin = `https://github.com/${owner}/${repo}`;
  const visit = await swhGet(`/origin/${origin}/visit/latest/?require_snapshot=true`, { fetchImpl, made });
  if (visit === null) throw bad(`Repository ${owner}/${repo} is not in the Software Heritage archive (it holds public repositories it has visited)`, 404);
  if (typeof visit !== "object" || !/^[0-9a-f]{40}$/.test(String(visit.snapshot || ""))) throw sourceFieldMissing(SWH_SOURCE, '"snapshot"');
  const [snap, meta] = await Promise.all([
    swhGet(`/snapshot/${visit.snapshot}/?branches_count=1&target_types=alias`, { fetchImpl, made }),
    swhGet(`/origin/${origin}/intrinsic-metadata/`, { fetchImpl, made }),
  ]);
  const head = snap?.branches?.HEAD;
  const branchRef = typeof head?.target === "string" ? head.target : null;
  const defaultBranch = branchRef ? branchRef.replace(/^refs\/heads\//, "").slice(0, 200) : null;
  const revId = /\/revision\/([0-9a-f]{40})\/?$/.exec(String(head?.target_url || ""))?.[1] || null;
  const rev = revId && HEX40.test(revId) ? await swhGet(`/revision/${revId}/`, { fetchImpl, made }) : null;
  const m = meta && typeof meta === "object" ? meta : {};
  const homepage = str(m.url, 300);
  const out = {
    fullName: `${owner}/${repo}`,
    description: str(m.description),
    stars: null, forks: null, watchers: null, openIssues: null,
    license: spdxOf(m.license),
    topics: (Array.isArray(m.keywords) ? m.keywords : []).map((k) => str(k, 60)).filter(Boolean).slice(0, 20),
    language: languageOf(m.programmingLanguage),
    languages: null,
    pushedAt: utc(rev?.committer_date),
    createdAt: null,
    defaultBranch,
    archived: null, fork: null,
    homepage: homepage && /^https?:\/\//i.test(homepage) ? homepage : null,
    version: str(m.version, 60),
    url: origin,
    archiveUrl: `https://${SWH_HOST}/browse/origin/?origin_url=${encodeURIComponent(origin)}`,
    asOf: utc(visit.date),
    unavailable: { ...UNAVAILABLE_REASONS },
    source: SWH_SOURCE,
    attribution: SWH_ATTRIBUTION,
  };
  return out;
}
