// status-probe — Cloudflare Worker that observes agent402.tools from OUTSIDE
// production on a cron trigger, and records what it saw on /api/status/probe.
//
// Why this exists: /status is only as good as its observer, and the observer
// was a single GitHub Actions schedule. GitHub delivers a "*/15" cron roughly
// once an HOUR (measured 2026-07-27: 60-72 min gaps, plus a 3.3h stall), so a
// perfectly healthy production kept reading "degraded" — every component past
// its 45-minute staleness threshold with nobody looking. The heartbeat now
// re-probes within each run, which covers routine throttling, but nothing
// covers GitHub simply not running for hours. This does: Cloudflare cron
// triggers are a completely independent scheduler on independent infra, so a
// GitHub outage and a Cloudflare outage are not the same event.
//
// PAID-CALL, AND WHAT IT STILL DOES NOT HOLD: this Worker also walks the
// proof-of-work path end to end (challenge, solve, call, check the payload),
// and it does so WITHOUT POW_SECRET. It walks a probe challenge, NOT the one a
// buyer is issued: lower difficulty, shorter TTL, a marked token with its own
// verify branch. The GitHub heartbeat walks the buyer's, and /status judges
// paid-call per observer, so this Worker's success never clears a failure the
// heartbeat saw on the buyer's path (stateFromSources in src/status-store.js). The heartbeat marks its own
// call as internal by minting an X-Heartbeat-Token from that secret; copying it
// onto a second platform would widen what a leak of this Worker can forge, so
// it stays on GitHub. Instead the Worker presents STATUS_PROBE_TOKEN - the
// credential it already holds for /api/status/probe - when it ASKS for the
// challenge. For that one pure-CPU slug the server answers with a low-difficulty
// challenge whose signed token is marked as the probe's, and the call it unlocks
// is booked as internal exactly like the heartbeat's. The token opens nothing
// else: no other slug, no paid route, no operator surface. Without that, 288
// synthetic calls a day would read as outside free-tier demand on /revenue.
//
// Deploy: see README.md. Requires the STATUS_PROBE_TOKEN secret.
import { planTitleAdoption, currentTitleFor } from "./previous-issue-titles.js";
import { REOPEN_WINDOW_MS, reopenCandidate } from "./reopen-window.js";
import { pushAlertUrl, pushEvents, sendPushAlert } from "./push-alert.js";

const REQUIRED_NETWORK = "eip155:8453"; // Base is always expected in the offer
const CATALOG_FLOOR = 400; // matches the heartbeat + sync-count floor

/** Fetch with a hard timeout so one hung endpoint can't stall the whole run.
 *  A redirect is never followed unless the caller asks (`redirect: "follow"`):
 *  the answer read is the one the probed address gave. Followed, a redirect
 *  would be graded as the page it led to, a POST behind a 301 would arrive as
 *  a GET, and the token header a probe carries would go to wherever the
 *  redirect pointed. A 3xx therefore reads as that check's failure. */
async function grab(url, init = {}, ms = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { redirect: "manual", ...init, signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

export const DEFAULT_PROD = "https://agent402.tools";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The origin a run probes, from the PROD variable. Plain http is read as
 *  https (the probe's token never leaves in the clear, and no check starts on
 *  the address that only redirects), except to a loopback host, which is a
 *  local stub. Anything that is not an http(s) URL reads as the default. */
export function probeTarget(raw) {
  let u;
  try { u = new URL(String(raw || DEFAULT_PROD)); } catch { return DEFAULT_PROD; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return DEFAULT_PROD;
  if (u.username || u.password) return DEFAULT_PROD;
  if (u.protocol === "http:" && !LOOPBACK_HOSTS.has(u.hostname)) u.protocol = "https:";
  return u.origin + u.pathname.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// paid-call: the proof-of-work path, end to end.
//
// CPU AND SUBREQUEST BUDGET. This Worker is sized to the tightest Workers
// limits: 10 ms of CPU and 50 subrequests per invocation. Exceeding the CPU
// limit kills the whole run - every other observation and every alarm with
// it. So the work this check may do is bounded before it starts, not
// discovered afterwards:
//
//  - The server hands a STATUS_PROBE_TOKEN holder a 4-bit challenge (16 hashes
//    expected; PROBE_POW_DIFFICULTY in src/pow.js). A normal free-tier
//    challenge is 16 bits (65,536 expected, hundreds of milliseconds of CPU).
//    Anything above PAID_CALL_MAX_DIFFICULTY is REFUSED, never solved: it is
//    what an older server, or one without the token set, hands back, and
//    solving it would blow the limit. A refused challenge is reported as NOT
//    OBSERVED, never as an outage - the paid path may be perfectly healthy.
//  - One solve stops after SOLVE_CAP_FACTOR x the expected hashes (256 at 4
//    bits). An honest solve needs more about once in nine million attempts
//    (e^-16), and that case is also "not observed".
//  Measured 2026-09-28 with crypto.subtle.digest, the call this Worker makes:
//  inside workerd (the Workers runtime) about 2.5-4.5 us of CPU per hash, and
//  about 10 us in Node 22. So the expected solve is 16 hashes, about 0.05 ms
//  (0.16 ms at Node's cost), and the hard cap of 256 hashes is about 1.1 ms
//  (2.6 ms at Node's cost) - at least 3.8x under the 10 ms limit even at the
//  slower figure. The rest of a run is mostly parsing /api/pricing (about
//  1.5 ms) and /api/status (about 0.3 ms). scripts/test-status-probe-worker.js
//  pins the arithmetic so raising either knob fails a test with the reason.
//  - Two subrequests per attempt (challenge + call); the worst case for a whole
//    run is counted in that test and stays at least ten under the limit of 50.
const PAID_CALL_SLUG = "hash";
const PAID_CALL_UA = "agent402-status-probe/1.0";
export const PAID_CALL_MAX_DIFFICULTY = 4;
export const SOLVE_CAP_FACTOR = 16;
const enc = new TextEncoder();

function leadingZeroBits(buf) {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) { bits += 8; continue; }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

const hexOf = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const errText = (e) => String(e?.message || e).slice(0, 60);

/**
 * Find a nonce so sha256("<challenge>:<nonce>") has `difficulty` leading zero
 * bits - the same rule src/pow.js verifies. Returns null past `maxHashes`.
 */
export async function solvePow(challenge, difficulty, maxHashes) {
  for (let n = 0; n < maxHashes; n++) {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`${challenge}:${n}`)));
    if (leadingZeroBits(d) >= difficulty) return { nonce: n, hashes: n + 1 };
  }
  return null;
}

/**
 * One paid-call observation. Returns {ok, detail} when it observed the path,
 * or {skip} when it could not observe it honestly (no token, a challenge too
 * hard to solve inside the CPU limit, an unlucky solve) - a skip records nothing.
 */
export async function checkPaidCall(prod, token) {
  if (!token) return { skip: "no STATUS_PROBE_TOKEN" };
  let c;
  try {
    const r = await grab(`${prod}/api/pow/challenge?slug=${PAID_CALL_SLUG}`, {
      headers: { "X-Operator-Token": token, "User-Agent": PAID_CALL_UA },
    });
    if (!r.ok) return { ok: false, detail: `challenge ${r.status}` };
    c = await r.json();
  } catch (e) {
    return { ok: false, detail: `challenge ${errText(e)}` };
  }
  const difficulty = Number(c?.difficulty);
  if (typeof c?.challenge !== "string" || typeof c?.token !== "string" || c?.slug !== PAID_CALL_SLUG || !Number.isInteger(difficulty) || difficulty < 0) {
    return { ok: false, detail: "challenge unreadable" };
  }
  if (difficulty > PAID_CALL_MAX_DIFFICULTY) {
    return { skip: `challenge is ${difficulty} bits and this Worker solves at most ${PAID_CALL_MAX_DIFFICULTY}: the server did not honour the probe token (STATUS_PROBE_TOKEN unset or different on the server, or a server that predates the probe challenge)` };
  }
  const cap = SOLVE_CAP_FACTOR * 2 ** difficulty;
  const solved = await solvePow(c.challenge, difficulty, cap);
  if (!solved) return { skip: `no nonce within ${cap} hashes` };
  // Unique per call, so the answer cannot come from any cache, and the Worker
  // can check it against its own digest of the same bytes.
  const text = `status-probe ${c.challenge}`;
  const want = hexOf(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  try {
    const r = await grab(`${prod}/api/${PAID_CALL_SLUG}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": PAID_CALL_UA, "X-Pow-Solution": `${c.token}:${solved.nonce}` },
      body: JSON.stringify({ text }),
    });
    if (r.status !== 200) {
      const why = r.headers.get("x-pow-error");
      return { ok: false, detail: `call ${r.status}${why ? ` (${why.slice(0, 60)})` : ""}` };
    }
    // The unlock is the thing under test: a 200 that did not come through the
    // proof-of-work gate is not an observation of that gate.
    if (r.headers.get("x-pow-accepted") !== "true") return { ok: false, detail: "call 200 without X-Pow-Accepted" };
    const j = await r.json();
    if (j?.hex !== want) return { ok: false, detail: "payload is not the hash of what was sent" };
    return { ok: true, detail: null };
  } catch (e) {
    return { ok: false, detail: `call ${errText(e)}` };
  }
}

// The unpaid-quote budget's 429 (src/unpaid-quote-budget.js) carries this
// reason. This Worker reads production from Cloudflare's shared addresses, so
// other callers on that address can spend the budget the paywall read counts
// against: that refusal says nothing about the paywall. It is re-read once
// after its Retry-After, capped at PAYWALL_BUDGET_WAIT_MAX_MS (the hour-long
// Retry-After is never waited out), and a second budget refusal leaves
// paywall and rails unobserved for this run: not recorded, never a failure,
// never a page. Any other non-402 fails as before.
export const UNPAID_QUOTE_BUDGET_REASON = "unpaid-quote-budget";
export const PAYWALL_BUDGET_WAIT_MAX_MS = 10_000;
/** True when `r` is the unpaid-quote budget's 429 (reads a clone of the body). */
export async function isBudgetRefusal(r) {
  if (r?.status !== 429) return false;
  try { return (await r.clone().json())?.reason === UNPAID_QUOTE_BUDGET_REASON; } catch { return false; }
}
const budgetWaitMs = (r) => {
  const ra = Number(r.headers.get("retry-after"));
  return Math.min(PAYWALL_BUDGET_WAIT_MAX_MS, Number.isFinite(ra) && ra > 0 ? ra * 1000 : PAYWALL_BUDGET_WAIT_MAX_MS);
};

/**
 * Observe production. Returns { components, fails, paidCall, paywall } where components
 * maps the /status component keys to {ok, detail}. Any thrown error is a failed
 * check, never a failed run: an observation we could not make must be recorded
 * as a failure or not at all, never silently as success.
 *
 * `paidCallToken` switches the paid-call check on. Absent, the check does not
 * run and paid-call is never claimed; present but empty, it is skipped.
 */
export async function probe(prod, opts = {}) {
  const sleep = opts.sleep || ((ms) => new Promise((res) => setTimeout(res, ms)));
  const components = {};
  const fails = [];
  let paywall = { observed: true };
  const mark = (key, ok, detail) => {
    components[key] = { ok, detail: ok ? null : detail || "failed" };
    if (!ok) fails.push(`${key}(${detail || "failed"})`);
  };

  // api — is it serving at all
  try {
    const r = await grab(`${prod}/health`);
    mark("api", r.ok, r.ok ? null : `health ${r.status}`);
  } catch (e) {
    mark("api", false, `health ${String(e?.message || e).slice(0, 60)}`);
  }

  // catalog — every route still mounted and advertised
  try {
    const r = await grab(`${prod}/api/pricing`);
    const j = await r.json();
    const n = Array.isArray(j?.endpoints) ? j.endpoints.length : 0;
    mark("catalog", n >= CATALOG_FLOOR, `${n} endpoints`);
  } catch (e) {
    mark("catalog", false, String(e?.message || e).slice(0, 60));
  }

  // mcp — the connector agents actually attach to
  try {
    const r = await grab(`${prod}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cf-status-probe", version: "1" } },
      }),
    });
    const body = await r.text();
    mark("mcp", body.includes('"agent402"'), `mcp ${r.status}`);
  } catch (e) {
    mark("mcp", false, String(e?.message || e).slice(0, 60));
  }

  // paywall + rails — one unpaid request answers both. The paywall must be
  // ENGAGED (402, not 200: a 200 here is silent revenue loss), and the 402's
  // accepts must still carry Base, because a rail dropping out of the offer
  // loses that chain's revenue with no error anywhere.
  try {
    const readPaywall = () => grab(`${prod}/api/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com" }),
    });
    let r = await readPaywall();
    if (await isBudgetRefusal(r)) {
      await sleep(budgetWaitMs(r));
      r = await readPaywall();
    }
    if (await isBudgetRefusal(r)) {
      paywall = { observed: false, reason: "unpaid-quote budget refused the read twice" };
      throw Object.assign(new Error("budget"), { budgetSkip: true });
    }
    const is402 = r.status === 402;
    mark("paywall", is402, `paywall ${r.status}`);
    if (!is402) {
      mark("rails", false, "no 402 to read the offer from");
    } else {
      const hdr = r.headers.get("payment-required") || "";
      let nets = [];
      try {
        const decoded = JSON.parse(atob(hdr));
        nets = (decoded?.accepts || []).map((a) => a?.network).filter(Boolean);
      } catch {
        /* fall through to the unparsed branch below */
      }
      if (!nets.length) mark("rails", false, "offer unparsed");
      else mark("rails", nets.includes(REQUIRED_NETWORK), `base missing: ${nets.join(",").slice(0, 80)}`);
    }
  } catch (e) {
    if (!e?.budgetSkip) {
      mark("paywall", false, String(e?.message || e).slice(0, 60));
      mark("rails", false, "paywall probe threw");
    }
  }

  let paidCall = null;
  if (Object.hasOwn(opts, "paidCallToken")) {
    const r = await checkPaidCall(prod, opts.paidCallToken);
    if (r.skip) paidCall = { observed: false, reason: r.skip };
    else {
      mark("paid-call", r.ok, r.detail);
      paidCall = { observed: true };
    }
  }

  return { components, fails, paidCall, paywall };
}

/**
 * Probe with one retry: a deploy switchover blip lasts seconds, but a recorded
 * failure ambers the whole day's bar on /status - which reads as "currently
 * degraded" against a perfectly healthy service (2026-07-29: 6 of 7 amber days
 * traced to single probes landing inside deploy restarts). Only a failure that
 * SURVIVES the pause is recorded; a real outage fails both attempts and is
 * recorded exactly as before. The first attempt's failure still goes to the
 * worker log, so the blip itself is never invisible.
 */
export async function observe(prod, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retryDelayMs = 20000, ...probeOpts } = {}) {
  const first = await probe(prod, { sleep, ...probeOpts });
  if (!first.fails.length) return { ...first, retried: false };
  await sleep(retryDelayMs);
  const second = await probe(prod, { sleep, ...probeOpts });
  console.log(`status-probe: first attempt FAILS ${first.fails.join(" ")} - after ${retryDelayMs}ms retry: ${second.fails.length ? `FAILS ${second.fails.join(" ")}` : "clean (transient blip, not recorded as down)"}`);
  return { ...second, retried: true };
}

/** POST the observation. Returns true only if production accepted it. */
async function record(prod, token, components, url) {
  const r = await grab(`${prod}/api/status/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Operator-Token": token },
    body: JSON.stringify({ source: "cloudflare-cron", ts: Date.now(), url, components }),
  }, 20000);
  return r.ok;
}
// ---------------------------------------------------------------------------
// Alarms.
//
// heartbeat.yml carries eighteen alarm checks and is their only observer, but
// GitHub does not deliver its schedule: measured 2026-08-30, "*/15" produced
// gaps of 2-12 hours and a gentler "9,39" produced ONE run in 9.8 hours. At a
// five-hour cadence a drained wallet or a dead database goes unseen for hours
// and a resolved alarm stays open long after the operator fixed it.
//
// This Worker's five-minute Cloudflare cron IS honored, so it also runs every
// check that reads a word on /api/gateway-status (plus settlement freshness
// from /api/status). The rest stay on heartbeat.yml alone: the rail offer
// (/api/rails), the Bazaar validation, the canary burner and the PayAI and CDP
// quota watches (third-party reads), and serving health (operator token).
//
// The credential is a fine-grained PAT scoped to this one repository with
// "Issues: Read and write" and NOTHING else. Deliberately not Actions: an
// Actions token can dispatch ANY workflow in the repo - deploy.yml deploys
// production, announce.yml posts as the company, paid-canary/tempo-volume/
// refund/algorand-external-buy spend real money - and GitHub has no per-workflow
// scoping. An issues-only token cannot deploy, post, or spend.
//
// Two rules keep this from being worse than no alarm:
//   1. TITLES MATCH heartbeat.yml EXACTLY, and an open issue is found by title
//      before anything is created. The two observers therefore coordinate:
//      whichever runs first opens or closes, and neither ever duplicates.
//   2. A bad reading is CONFIRMED by a second read 30s later before it opens
//      anything. Production has no volume, so deploys overlap and a new
//      container takes traffic before the old one stops, but a reading taken
//      while containers swap, or while a fresh container's pools initialize,
//      can still look like an outage. When production was volume-backed every
//      deploy had a 60-90s no-container window, and a reading inside it filed
//      #1057 on a healthy service. A real fault fails both reads.
//
// This Worker never COMMENTS on an issue its open list already holds. It runs
// 288 times a day; the heartbeat's "still low" comment would be 288 comments a
// day. Open and closed is the whole state that matters, and heartbeat.yml
// still comments when it runs. The one comment it makes is in place of a new
// issue: when a workflow opened or reopened the check's issue after this run
// read its list (freshOpenIssues), the run comments there once instead of
// filing a second number; the next run finds the issue in its list.
// What a public issue says: that a scheduled check needs review, and when the
// probe saw it. Which check, reading or upstream is in the title's check name
// and this Worker's own log, never in the issue body.
export const NEUTRAL_ISSUE_TEXT = "A scheduled check reported a result that needs review.";
export const neutralIssueBody = (now) => `${NEUTRAL_ISSUE_TEXT} Observed by the status probe at ${now}, confirmed by a second reading. This issue closes when the check next passes, or by hand after review.`;
export const neutralIssueComment = (now) => `${NEUTRAL_ISSUE_TEXT} Observed again by the status probe at ${now}, confirmed by a second reading.`;
const ISSUES_REPO = "MikeyPetrillo/Agent402";
const CONFIRM_DELAY_MS = 30000;
// Issue opens and closes per run (one subrequest each); the rest wait a run.
export const MAX_ISSUE_WRITES = 15;

async function gh(path, token, init = {}) {
  return grab(`https://api.github.com${path}`, {
    // The issues API answers a moved repository with a redirect on its own host.
    redirect: "follow",
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "agent402-status-probe",
      "X-GitHub-Api-Version": "2026-03-10",
      ...(init.headers || {}),
    },
  }, 15000);
}

const TOPUP = "Balances are deliberately not published on /api/gateway-status; read the wallet directly to see the number.";

// Each alarm answers "bad" (open it), "good" (close it) or "quiet" (do neither).
// "quiet" is the important one: an unreadable or unconfigured leg must never
// page AND must never close a real alarm, so anything that is not an explicit
// verdict leaves the current state exactly as it is.
// The body of a public failure-word issue: the word and where the detail is.
// PAYWALL NOT OBSERVED. A caller that spends the unpaid-quote budget from
// this Worker's shared address keeps every paywall read here unobserved, and
// an unobserved read is (rightly) never a failure, so without this the
// paywall check could stay blind indefinitely with nothing paging. The count
// of consecutive unobserved runs is kept where every run already writes:
// each observed run records a paywall row on /api/status/probe, so the age of
// the newest paywall row on /api/status (the youngest of the component's
// sources[] rows, whatever each one read; current.ageMs only without them,
// since current names an outage row over a fresher operational one) is the
// time since any observer last saw the paywall. This run's read unobserved and that age at
// least PAYWALL_UNOBSERVED_PAGE_AFTER_RUNS runs (less half a run, for cron
// jitter) pages; this run's read observed closes; anything else (no reading,
// a store with no paywall row yet) does neither. At the 5-minute cron, three
// runs is about 15 minutes.
export const PROBE_CADENCE_MS = 5 * 60_000; // wrangler.toml: crons = ["*/5 * * * *"]
export const PAYWALL_UNOBSERVED_PAGE_AFTER_RUNS = 3;
export const PAYWALL_UNOBSERVED_TITLE = "Scheduled check needs review: paywall-read";
/** Milliseconds since any observer last recorded a paywall row, or NaN when unknown. */
export function paywallNewestAgeMs(c) {
  const comp = Array.isArray(c?.status?.components) ? c.status.components.find((x) => x?.key === "paywall") : null;
  const rows = Array.isArray(comp?.current?.sources) ? comp.current.sources : [];
  const ages = rows.map((r) => r?.ageMs).filter((a) => typeof a === "number" && Number.isFinite(a) && a >= 0);
  if (ages.length) return Math.min(...ages);
  const a = comp?.current?.ageMs;
  return typeof a === "number" && Number.isFinite(a) ? a : NaN;
}
export function paywallUnobservedVerdict(c) {
  const observed = c?.probe?.paywallObserved;
  if (observed === true) return "good";
  if (observed !== false) return "quiet";
  const age = paywallNewestAgeMs(c);
  if (!Number.isFinite(age)) return "quiet";
  return age >= (PAYWALL_UNOBSERVED_PAGE_AFTER_RUNS - 0.5) * PROBE_CADENCE_MS ? "bad" : "quiet";
}

// SCHEDULED CHECKS. GitHub starts the repository's schedules late or not at
// all; scheduled-checks.yml starts the ones that were dropped, riding the
// completion of the others. This Worker keeps the only clock that does not
// depend on GitHub's, so it reads when that workflow last succeeded and pages
// when that is too long ago. One read a run, of a public repository.
// The longest quiet stretch of every schedule together was 5.5 h (2026-12-17).
export const CATCH_UP_TITLE = "Scheduled check needs review: scheduled-runs-clock";
export const CATCH_UP_MAX_AGE_MS = 12 * 3_600_000;
const CATCH_UP_RUNS = "/actions/workflows/scheduled-checks.yml/runs?branch=main&status=success&per_page=1";
/** { ageMs } since the last successful catch-up run (Infinity: none yet), or { error } when it could not be read. */
export async function readCatchUp(token, now = Date.now()) {
  try {
    const r = await gh(`/repos/${ISSUES_REPO}${CATCH_UP_RUNS}`, token);
    if (!r.ok) return { error: `runs read ${r.status}` };
    const j = await r.json();
    if (!Array.isArray(j?.workflow_runs)) return { error: "runs read had no list" };
    if (!j.workflow_runs.length) return { ageMs: Infinity };
    const t = Date.parse(j.workflow_runs[0]?.created_at || "");
    return Number.isFinite(t) ? { ageMs: Math.max(0, now - t) } : { error: "run had no time" };
  } catch (e) { return { error: String(e?.message || e).slice(0, 80) }; }
}
export function catchUpVerdict(c) {
  const age = c?.probe?.catchUp?.ageMs;
  if (typeof age !== "number" || Number.isNaN(age)) return "quiet";
  return age > CATCH_UP_MAX_AGE_MS ? "bad" : "good";
}

const failureWordBody = (field, word) =>
  `/api/gateway-status reports ${field}.status=${word}. The detail is on the operator endpoint, /__operator/tool-failures.json (operator token). Auto-closes when the word is ok.`;

export const ALARMS = [
  {
    title: "Scheduled check needs review: gateway-credits",
    verdict: ({ gateway: b }) => (b.status === "low" ? "bad" : b.status === "ok" ? "good" : "quiet"),
    body: () =>
      "The OpenRouter balance behind the /v1 gateway is below the low-water mark (OPENROUTER_LOW_CREDITS_USD) OR the production key's own monthly USD limit has under 25% left (OPENROUTER_LOW_KEY_LIMIT_FRACTION). Either ceiling stops the gateway: upstream refuses, we answer 502, settlement is canceled, so x402 buyers are NOT charged but every /v1 sale is lost until it is topped up. Auto top-up is on for this account, so a low balance means a refill did not land (declined card, or auto top-up switched off): check https://openrouter.ai/settings/credits. Raise the key limit: https://openrouter.ai/settings/keys (key: Agent402).",
  },
  {
    title: "Scheduled check needs review: gateway-credits-read",
    // A balance we cannot READ is its own alarm once it persists: "unknown"
    // never paged, which is exactly how a dead alarm stays dead.
    verdict: ({ gateway: b }) =>
      b.status === "unknown" && Number(b.unknownForMinutes || 0) >= 180 ? "bad" : b.status && b.status !== "unknown" ? "good" : "quiet",
    body: ({ gateway: b }) =>
      `/api/gateway-status has reported status=unknown for ${Number(b.unknownForMinutes || 0)} minutes: neither OpenRouter /credits nor /key answered readably with the production key. The low-balance alarm is blind while this lasts. Check the key (https://openrouter.ai/settings/keys), OpenRouter status, and the server log for fetch errors.`,
  },
  {
    title: "Scheduled check needs review: buyer-wallet",
    verdict: ({ gateway: b }) => lowOk(b.upstreamBuyer?.status),
    body: () =>
      "The x402 upstream spending wallet (X402_UPSTREAM_BUYER_KEY) is below the low-water mark (UPSTREAM_BUYER_LOW_USD). When it empties, route-execute external buys and seller-payability refuse (x402 buyers are not charged, but those paths go dark). attest signs from the same wallet but pays Base gas in ETH, which this alarm reads nothing about. Top up: send USDC on Base to the upstream buyer address (see CLAUDE.md env docs).",
  },
  // The same wallet on each other chain SOR_EVM_CHAINS enables: one word for
  // all of them ("off" with none enabled never pages). Titles match
  // heartbeat.yml's exactly.
  {
    title: "Scheduled check needs review: evm-buyer-wallets",
    verdict: ({ gateway: b }) => {
      const s = b.upstreamBuyerEvm?.status;
      return s === "low" ? "bad" : s === "ok" || s === "off" ? "good" : "quiet";
    },
    body: () =>
      "The x402 spending wallet (X402_UPSTREAM_BUYER_KEY) is below the low-water mark (UPSTREAM_BUYER_LOW_USD_<CHAIN>, else UPSTREAM_BUYER_LOW_USD) on at least one chain SOR_EVM_CHAINS enables; the operator view of /api/gateway-status names which. External routing on that chain refuses 503 while it reads low (x402 buyers are not charged). Top up: send that chain's stablecoin to the spending wallet address on that chain.",
  },
  {
    title: "Scheduled check needs review: evm-buyer-wallets-read",
    // A balance we cannot read is its own alarm once it persists, so a dead
    // RPC never silences the low alarm above.
    verdict: ({ gateway: b }) => {
      const e = b.upstreamBuyerEvm;
      if (!e?.status) return "quiet";
      if (e.status === "unknown") return Number(e.unknownForMinutes || 0) >= 60 ? "bad" : "quiet";
      return "good";
    },
    body: () =>
      "/api/gateway-status has reported upstreamBuyerEvm.status=unknown for an hour or more: the spending wallet's balance could not be read on at least one chain SOR_EVM_CHAINS enables, so the low-balance alarm for that chain is blind. Check that chain's RPC (EVM_RPC_<chain id>) and the server log. Auto-closes on the next readable read.",
  },
  {
    title: "Scheduled check needs review: buyer-wallet-trend",
    // The route-execute tiers that spend from that wallet also settle into it,
    // so a healthy trend is flat or rising. A low-water alarm fires after the
    // money is gone; this fires on the first unexplained dollar. A manual
    // withdrawal trips it too, deliberately.
    verdict: ({ gateway: b }) => (b.upstreamBuyer?.trend === "draining" ? "bad" : b.upstreamBuyer?.trend === "ok" ? "good" : "quiet"),
    body: () =>
      "The x402 upstream spending wallet has fallen below its high-water mark across several consecutive reads.\n\nThe route-execute tiers are SELF-FUNDING: they settle into this wallet and each charges more than it can spend, so their traffic can only raise the balance. A sustained fall means one of:\n\n1. A manual withdrawal - close this issue if that was you.\n2. seller-payability or attest, which spend from this wallet without settling into it (seller-payability probes external sellers; attest pays Base gas in ETH). A slow trickle from those is expected and sits inside the tolerance; a sustained fall is not.\n3. Upstream spend whose revenue never arrived: a buyer's payment verified and then failed to settle, which is the drain the per-payer ceiling in src/external-spend-guard.js bounds. Check /__operator/stats and the route-execute receipts.\n4. Something we do not understand, which is why this alarm exists.\n\n" + TOPUP,
  },
  {
    title: "Scheduled check needs review: algorand-buyer-wallet",
    verdict: ({ gateway: b }) => lowOk(b.upstreamBuyerAvm?.status),
    body: () =>
      "The Algorand x402 spending wallet (ALGORAND_UPSTREAM_BUYER_MNEMONIC) behind the SOR's Algorand external routing is below the low-water mark (ALGORAND_UPSTREAM_BUYER_LOW_USD, default $0.50) - or not yet opted in to USDC ASA 31566704 (check /api/gateway-status upstreamBuyerAvm.optedIn). When it empties, Algorand external routing fails 502 (x402 buyers are not charged, but the path goes dark). Top up: send USDC on Algorand to the AVM spending wallet address (see CLAUDE.md env docs).",
  },
  {
    title: "Scheduled check needs review: tempo-buyer-wallet",
    verdict: ({ gateway: b }) => lowOk(b.upstreamBuyerTempo?.status),
    body: () =>
      "The Tempo (MPP) spending wallet (TEMPO_UPSTREAM_BUYER_KEY) behind the SOR's Tempo external leg is below the low-water mark (TEMPO_UPSTREAM_BUYER_LOW_USD, default $0.50). It is funded in USDC.e on Tempo. When it empties, MPP external routing goes dark (a pull buyer is not charged on Tempo; a push transfer sent before the call is recorded as owed and repaid). Top up with fund-tempo-fee-payer.yml (token=usdc) or directly.",
  },
  {
    title: "Scheduled check needs review: subscription-gas-sponsor",
    // Watches the token the sponsor pays fees in (src/tempo-sponsor-fee-token.js:
    // mppx's own order, PathUSD while the wallet holds only PathUSD), never a
    // token mppx passes over. An empty sponsor fails activations loudly but
    // sends RENEWALS to past_due - existing subscribers are served for free
    // until their grace window ends.
    verdict: ({ gateway: b }) => lowOk(b.subscriptionFeePayer?.status),
    body: () =>
      "The Tempo subscription gas sponsor (TEMPO_SUBSCRIPTION_FEE_PAYER_KEY) is below the low-water mark (TEMPO_SUBSCRIPTION_FEE_PAYER_LOW_USD, default $0.25) in the token it pays sponsored fees in (the asset /api/gateway-status names; PathUSD while it holds only PathUSD; mppx pays from USDC.e or OUSD first when the wallet holds them). An empty sponsor fails subscription activations loudly (402, nobody charged) but sends RENEWALS to past_due, so existing subscribers keep being served for free until their grace window ends. Top up with fund-tempo-fee-payer.yml and token=pathusd.",
  },
  {
    title: "Scheduled check needs review: subscription-gas-sponsor-limit",
    // Our own 24 h ceiling on sponsored subscription sends: while it holds,
    // renewals are refused before broadcast and go past_due, so it pages.
    verdict: ({ gateway: b }) => {
      const w = b.subscriptionFeePayer?.ceiling;
      return w === "reached" ? "bad" : w === "ok" ? "good" : "quiet";
    },
    body: () =>
      "The Tempo subscription gas sponsor reached its rolling 24 h ceiling (MPP_SUB_SPONSOR_DAILY_MAX_TX or MPP_SUB_SPONSOR_DAILY_MAX_USD, src/tempo-sponsor-ceiling.js): every sponsored send is refused before broadcast until the window rolls, so activations fail 402 (nobody charged) and RENEWALS go past_due, which means existing subscribers are served for free until their grace window ends. The server log names the knob that refused. Read the sponsored-send pattern before raising the knob on Railway; the issue closes when subscriptionFeePayer.ceiling reads ok.",
  },
  {
    // The two Postgres pools src/db-status.js probes: `leads` (DATABASE_URL)
    // and `analytics` (ANALYTICS_DATABASE_URL, else DATABASE_URL). They can be
    // one database or two; the title names the probes, not two containers,
    // and matches heartbeat.yml's.
    title: "Scheduled check needs review: analytics-store",
    verdict: ({ gateway: b }) => {
      const leads = b.databases?.leads?.status;
      const analytics = b.databases?.analytics?.status;
      if (leads === "unreachable" || analytics === "unreachable") return "bad";
      if (leads === "ok" && analytics === "ok") return "good";
      return "quiet";
    },
    body: ({ gateway: b }) =>
      `A Postgres database is unreachable from production (leads=${DB_WORDS.has(b.databases?.leads?.status) ? b.databases.leads.status : "unknown"}, analytics=${DB_WORDS.has(b.databases?.analytics?.status) ? b.databases.analytics.status : "unknown"}, per /api/gateway-status; "leads" is the DATABASE_URL database by its historical name). The app keeps serving - the tool-call analytics simply stop being recorded - so this does not show as an outage anywhere else. Check the Postgres services in the Railway project (a stopped container looks exactly like this; the platform's own image updates restart them). The app boot log carries a [leads-db]/[analytics-db] probe line naming the failing family/port.`,
  },
  {
    title: "Scheduled check needs review: operator-auth",
    verdict: ({ gateway: b }) => (b.operatorAuth?.status === "elevated" ? "bad" : b.operatorAuth?.status === "ok" ? "good" : "quiet"),
    body: ({ gateway: b }) =>
      `/api/gateway-status reports operatorAuth.status=elevated: ${b.operatorAuth?.failures1h ?? "?"} wrong operator credentials in the last hour (threshold OPERATOR_AUTH_FAIL_ALERT). The per-IP limiter caps each source; this is the aggregate. If it persists, rotate AGENT402_OPERATOR_TOKEN on Railway and in Actions secrets. Auto-closes when the rate drops.`,
  },
  {
    // MPP session payments (src/mpp-sessions.js): the word is present only
    // while the switch is set. attention pages; ok, and the word's absence on
    // a status document that was read, clear.
    title: "Scheduled check needs review: mpp-sessions",
    verdict: ({ gateway: b }) => {
      const w = b.mppSessions?.status;
      if (w === "attention") return "bad";
      return w === "ok" || (b.mppSessions === undefined && b.tweetQueue !== undefined) ? "good" : "quiet";
    },
    body: () => "/api/gateway-status reports mppSessions.status=attention: session channels need a look (a sweep overdue or failing, settlements failing, the operator's fee funds low, spend withdrawn before it was captured, signing halted, or the switch set without the rest of its configuration). The operator view of /api/gateway-status lists the reasons, and the server log carries a [mpp-session] line for each. A payer's close request matures 900 seconds after it is made, so a sweep that stays down loses unsettled spend. Auto-closes when the word is ok.",
  },
  {
    // The server posts the approved tweet queue itself (src/tweet-queue.js),
    // and a post that fails loses an approved slot for good unless someone
    // looks. One word on /api/gateway-status: these six page, ok and off
    // clear, and retrying (a post waiting for its one retry) does neither.
    title: "Scheduled check needs review: post-queue",
    verdict: ({ gateway: b }) => {
      const w = b.tweetQueue?.status;
      if (TWEET_QUEUE_BAD.has(w)) return "bad";
      return w === "ok" || w === "off" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => {
      const w = TWEET_QUEUE_BAD.has(b.tweetQueue?.status) ? b.tweetQueue.status : "unknown";
      return `/api/gateway-status reports tweetQueue.status=${w}. The server posts the approved queue (Railway TWEET_QUEUE) one item per clock hour; nothing else posts it.

- in_doubt: a post may not have reached X, and its one retry has been used (or its window closed, or the process died mid-post). Read /__operator/tweet-queue.json for the ids and hours, check the account on X, and if a post did not land re-queue its text under a new id. Removing the old id from TWEET_QUEUE clears this.
- refused: X answered 401/402/403 (credentials or the API balance). The queue pauses and retries; items older than the catch-up window are dropped.
- held: a due post names an image that is not stored, cannot be read, was refused by X or could not be uploaded. It never goes out without its picture; the other items post. Read images on /__operator/tweet-queue.json and store the image again (scripts/tweet-image.js) inside the catch-up window.
- lost: X rejected a post outright, or a post with an image aged out of its window unsent. It is not sent again: re-queue it under a new id and remove the old id from TWEET_QUEUE, which clears this.
- no_credentials: one of X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET is missing on Railway.
- halted: TWEET_QUEUE is not a JSON array, the queue's state (a database document, or a file without a database) cannot be read, or no state store is configured. Nothing posts until it is fixed.

The server log carries a [tweet-queue] line for every outcome (ids and status codes, never text). TWEET_QUEUE_POSTING=off stops posting and closes this issue. Auto-closes when the word is ok.`;
    },
  },
  {
    // Our own upstream caps (src/upstream-cap-refusals.js): "reached" while a
    // cap refused a call within the last hour. Never charged, but a buyer was
    // turned away, so it pages; ok clears; unknown does neither. Same title as
    // heartbeat.yml.
    title: "Scheduled check needs review: upstream-caps",
    verdict: ({ gateway: b }) => (b.upstreamCaps === "reached" ? "bad" : b.upstreamCaps === "ok" ? "good" : "quiet"),
    body: () => "/api/gateway-status reports upstreamCaps=reached: one of this server's own upstream caps refused a call within the last hour (answered 503 before any settle point). /__operator/upstream-caps.json names the cap and the tool. Auto-closes when the word is ok.",
  },
  {
    // Arc settlements Circle left pending (src/circle-pending.js): unresolved
    // (kept, needs an operator) and full page; ok and off clear;
    // near_capacity and unknown do neither. Same title as heartbeat.yml.
    title: "Scheduled check needs review: arc-settlements",
    verdict: ({ gateway: b }) => {
      const w = b.circlePending?.status;
      if (w === "unresolved" || w === "full") return "bad";
      return w === "ok" || w === "off" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => {
      const w = b.circlePending?.status === "full" ? "full" : "unresolved";
      return `/api/gateway-status reports circlePending.status=${w}. unresolved: an Arc settlement Circle reported as pending could not be resolved from its /status after repeated reads or within seven days; it is kept, never dropped. Look its paymentId up with Circle and on the Arc explorer, then book a refund if it settled. full: the pending book reached its bound and refused a new entry (the server log names it). Auto-closes when the word is ok.`;
    },
  },
  {
    // Circle Gateway batched settlements Gateway answered settlement_pending
    // (src/gateway-nanopayments.js): the resolver reads each entry every ten
    // minutes and books a settled, unserved one as an owed debt (refundsOwed
    // covers it from there). unresolved (an entry still waiting past its
    // bound) and full page; ok and off clear; pending, near_capacity and
    // unknown do neither. Same title as heartbeat.yml.
    title: "Scheduled check needs review: gateway-settlements",
    verdict: ({ gateway: b }) => {
      const w = b.gatewayPending?.status;
      if (w === "unresolved" || w === "full") return "bad";
      return w === "ok" || w === "off" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => {
      const w = b.gatewayPending?.status === "full" ? "full" : "unresolved";
      return `/api/gateway-status reports gatewayPending.status=${w}. unresolved: a batched payment Circle Gateway answered as pending is still waiting past its bound; the resolver reads it every ten minutes and keeps it until Gateway reports it settled or failed. Read it on /__operator/gateway-pending.json and look its nonce up in Gateway's transfer history. full: the pending book reached its bound and refused a new entry (the server log names it). A settled, unserved entry becomes an owed refund (refundsOwed). Auto-closes when the word is ok.`;
    },
  },
  {
    // Settlements that failed naming a transaction or an authorization, on an
    // EVM chain, Solana or Algorand (src/late-settlements.js): the reconcile pass reads each on chain and
    // books a landed, unserved one as an owed debt (refundsOwed covers it).
    // unresolved (kept for a human, or outside the book) and full page; ok
    // and near_capacity clear (an operator resolution can leave the book near
    // its bound); unknown does neither. Same title as heartbeat.yml.
    title: "Scheduled check needs review: late-settlements",
    verdict: ({ gateway: b }) => {
      const w = b.lateSettlements?.status;
      if (w === "unresolved" || w === "full") return "bad";
      return w === "ok" || w === "near_capacity" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => {
      const w = b.lateSettlements?.status === "full" ? "full" : "unresolved";
      return `/api/gateway-status reports lateSettlements.status=${w}. unresolved: a failed settlement that named a transaction or an authorization, on an EVM chain, Solana or Algorand, could not be proven landed or absent within a day (or the reads kept failing) and is kept, never dropped; or a booking sits in the journal outside the book; or a booking could not be recorded anywhere in the last day. Unresolved entries are read on chain again every few hours and close themselves once the chain answers. Read them on /__operator/refunds.json (unconfirmedSettlements) and look each transaction up on the chain's explorer, then clear each one with POST /__operator/late-settlements: action resolve, the entry key, an outcome (booked_owed writes the refund debt, paid needs the refund transaction, dismissed when nothing moved to us) and a note saying what was checked. An unrecorded booking (the server log names it) is cleared with action acknowledge_unrecorded and a note. full: the book holds its bound of open entries, and new bookings wait in the journal until there is room (the server log names each). Auto-closes when the word is ok or near_capacity.`;
    },
  },
  {
    // A buyer paid and got an error. The server keeps the log and publishes one
    // word (chargedFailures on /api/gateway-status, 402 refusals excluded); the
    // charged-failure workflow ran every 4-6 h in practice (measured
    // 2026-10-02), so this Worker pages within minutes. Title matches that
    // workflow's exactly; this Worker is the one that CLOSES it, when the
    // server's window reads clear.
    title: "Scheduled check needs review: charged-failure",
    verdict: ({ gateway: b }) => (b.chargedFailures?.status === "recent" ? "bad" : b.chargedFailures?.status === "ok" ? "good" : "quiet"),
    body: ({ gateway: b }) =>
      `/api/gateway-status reports chargedFailures.status=recent: at least one paid call in the last ${Number(b.chargedFailures?.windowHours) || 6} h settled on chain and then answered an error, so a buyer paid and got nothing. The itemised rows (slug, status, time) are on /__operator/stats -> chargedFailures; each is also a debt in the refund ledger (/__operator/refunds.json). Fix the failing tool, then run the refund job for the owed rows. Auto-closes when the window reads clear.`,
  },
  {
    // A sanctions event that needs a report (sanctionsReport on
    // /api/gateway-status, src/sanctions-events.js): due pages until an
    // operator marks it filed, and attention (the regional block is on and
    // cannot fire) pages until the CDN settings are set; clear closes;
    // unknown or absent does neither.
    title: "Scheduled check needs review: sanctions-report",
    verdict: ({ gateway: b }) => {
      const w = b.sanctionsReport?.status;
      if (w === "due" || w === "attention") return "bad";
      return w === "clear" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => (b.sanctionsReport?.status === "attention"
      ? "/api/gateway-status reports sanctionsReport.status=attention: the regional sanctions block is on but cannot prove a request came through the CDN, so it refuses nothing. Set CDN_PROXY and CDN_ORIGIN_SECRET (the boot log names it). Auto-closes when the word reads clear."
      : "/api/gateway-status reports sanctionsReport.status=due: an event in the private sanctions store needs a report within ten business days. Read /__operator/sanctions-events.json, file it as the private procedure says, then mark it filed (POST /__operator/sanctions-events/filed). Auto-closes when the word reads clear."),
  },
  {
    // A child-safety event awaiting review (childSafetyReport on
    // /api/gateway-status, operator-only: answered to this Worker's probe
    // token, src/child-safety-events.js): pending (under a day
    // old) and due (older) page until an operator marks it; clear closes;
    // unknown or absent does neither. Same title as heartbeat.yml.
    title: "Scheduled check needs review: child-safety-report",
    verdict: ({ gateway: b }) => {
      const w = b.childSafetyReport?.status;
      if (w === "pending" || w === "due") return "bad";
      return w === "clear" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => `/api/gateway-status reports childSafetyReport.status=${b.childSafetyReport?.status === "due" ? "due" : "pending"}: an event in the private child-safety store awaits review. Read /__operator/child-safety-events.json, follow the private procedure, then mark it (POST /__operator/child-safety-events/mark: reported with the report id, or not-reportable with a reason). Auto-closes when the word reads clear.`,
  },
  {
    // The form inbox retention sweep (formInboxSweep on /api/gateway-status,
    // operator-only: answered to this Worker's probe token, src/form-inbox.js):
    // stale (rows exist and no sweep finished recently) pages; ok clears;
    // unknown or absent does neither. Same title as heartbeat.yml.
    title: "Scheduled check needs review: form-inbox-retention",
    verdict: ({ gateway: b }) => {
      const w = b.formInboxSweep?.status;
      if (w === "stale") return "bad";
      return w === "ok" ? "good" : "quiet";
    },
    body: () => "/api/gateway-status reports formInboxSweep.status=stale: form inboxes hold submissions and the retention sweep has not finished recently, so submissions may outlive their stated retention. Read the server log for the form-inbox sweep and its lease, fix the cause, and confirm a sweep runs. Auto-closes when the word is ok.",
  },
  {
    // Owed refunds and unspent credit balances an unclaimed-property report
    // lists (unclaimedReport on /api/gateway-status, operator-only: answered
    // to this Worker's probe token, src/refund-dormancy.js):
    // due (listed from July 1, not yet remitted, its report's November 1 due
    // date still ahead) and overdue (one was first listed by a report whose
    // due date has passed, an earlier year's included) page; ok clears;
    // unknown or absent does neither. Same title as heartbeat.yml.
    title: "Scheduled check needs review: unclaimed-report",
    verdict: ({ gateway: b }) => {
      const w = b.unclaimedReport?.status;
      if (w === "due" || w === "overdue") return "bad";
      return w === "ok" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => (b.unclaimedReport?.status === "overdue"
      ? "/api/gateway-status reports unclaimedReport.status=overdue: an owed refund or an unspent credit balance was listed by an unclaimed-property report whose November 1 due date has passed (it may be an earlier year's report) and is not recorded as remitted. File that report late and pay the state, then record each one with its report reference and a note: refunds with POST /__operator/refunds/update action remit, credit balances with POST /__operator/credits/remit (/__operator/refunds/dormant.json lists them). refund-run holds these refunds meanwhile. Auto-closes when the word is ok."
      : "/api/gateway-status reports unclaimedReport.status=due: an owed refund or an unspent credit balance has had no activity for three years by the last June 30 cutoff, and its unclaimed-property report is due before that year's November 1. Read /__operator/refunds/dormant.json, file the report and pay the state, then record each one with its report reference and a note: refunds with POST /__operator/refunds/update action remit, credit balances with POST /__operator/credits/remit. refund-run holds these refunds meanwhile. Auto-closes when the word is ok."),
  },
  {
    // One outside seller's relayed failures reaching several distinct buyers
    // in a short window (sellerFaults on /api/gateway-status, operator-only:
    // answered to this Worker's probe token, src/tool-failure-monitor.js):
    // spreading pages; ok clears; unknown or absent (a read without the
    // token) does neither. The seller is named on the operator view only,
    // never here.
    title: "Scheduled check needs review: seller-faults",
    verdict: ({ gateway: b }) => {
      const w = b.sellerFaults?.status;
      if (w === "spreading") return "bad";
      return w === "ok" ? "good" : "quiet";
    },
    body: () => "/api/gateway-status reports sellerFaults.status=spreading: one outside seller's relayed failures reached several buyers in a short window. Read the operator view of /api/gateway-status for the seller and decide whether the router keeps buying from it. Auto-closes when the word is ok.",
  },
  {
    // Money we owe a buyer (refundsOwed on /api/gateway-status). The refund
    // job is dispatched by hand, so a debt can sit unpaid with nothing else
    // noticing (2026-10-06: 44 debts to one buyer, found by reading the
    // ledger). owed (any buyer's debt past a short grace), aging, overdue (a
    // buyer's refund owed past five days, before the seven-day review the
    // copy promises) and stuck page; ok clears; unknown or absent does neither.
    title: "Scheduled check needs review: refunds",
    verdict: ({ gateway: b }) => {
      const w = b.refundsOwed?.status;
      if (w === "owed" || w === "aging" || w === "overdue" || w === "stuck") return "bad";
      return w === "ok" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => refundsOwedBody(b.refundsOwed),
  },
  {
    // The live revenue read (revenueLive on /api/gateway-status): stale means a
    // snapshot is past its period plus grace, or still misses an offered rail
    // past the grace (2026-11-06: a deploy adopted a saved copy without a newly
    // offered rail). stale pages; fresh and due clear; cold or absent does neither.
    title: "Scheduled check needs review: revenue-read",
    verdict: ({ gateway: b }) => {
      const w = b.revenueLive?.status;
      if (w === "stale") return "bad";
      return w === "fresh" || w === "due" ? "good" : "quiet";
    },
    body: () => "/api/gateway-status reports revenueLive.status=stale: the live revenue snapshot (/api/revenue asOf) is past its refresh period and grace, or misses a rail that is offered. Read /api/revenue freshness and the server log for the scan; a failed scan retries after a short backoff. Auto-closes when the word reads fresh or due.",
  },
  {
    // The stock token swap reader (stockTokenHistory on /api/gateway-status,
    // src/stock-swap-reader.js): stalled (no advance for a long while while
    // it is on) pages; ok and behind (backfilling, or a little past its lag,
    // still advancing) clear; off, unknown or absent do neither.
    title: "Scheduled check needs review: stock-history-reader",
    verdict: ({ gateway: b }) => {
      const w = b.stockTokenHistory?.status;
      if (w === "stalled") return "bad";
      return w === "ok" || w === "behind" ? "good" : "quiet";
    },
    body: () => "/api/gateway-status reports stockTokenHistory.status=stalled: the stock token swap reader has stored no advance for a long while. Read the server log for its [stock-swap-reader] lines (a lane refusal, the keyed lane's daily ceiling, the day's read budget, the lease). It resumes from its stored range. Auto-closes when the word reads ok or behind.",
  },
  {
    // A prepaid credits purchase refused by the daily limit or the EU/UK tax
    // ID rule issues no key and is refunded by card; a refund that failed is
    // owed by hand (creditsRefunds on /api/gateway-status), as is a refund a
    // key holder asked for that could not be sent. owed pages; ok
    // clears; unknown or absent does neither.
    title: "Scheduled check needs review: credits-refund",
    verdict: ({ gateway: b }) => {
      const w = b.creditsRefunds?.status;
      if (w === "owed") return "bad";
      return w === "ok" ? "good" : "quiet";
    },
    body: () => `/api/gateway-status reports creditsRefunds.status=owed: a credits purchase was refused (the daily purchase limit, or an EU or UK billing address without a VAT number), issued no key, and its automatic card refund failed. Read the session ids on /__operator/credits.json (refusalsToRefund), refund each payment in the Stripe dashboard, then POST /__operator/credits/refusal-refunded {"session":"cs_..."}. The same word reads owed when a key holder asked for the unspent balance back and the card refund could not be sent: the key ids are on /__operator/credits.json (refundRequestsOwed); refund each in the Stripe dashboard and the charge.refunded webhook records it. It also reads owed when a card dispute closed with an outcome that is neither won nor lost: those are on /__operator/credits.json (disputesToReview); read each in Stripe, then POST /__operator/credits/dispute-reviewed {"keyId":"...","paymentIntent":"pi_...","outcome":"won" or "lost"}. And it reads owed while a refund of a payment made in USDC waits for approval: those are on /__operator/credits.json (refundApprovalsOwed for a key holder's request, refusalsAwaitingApproval for a refused purchase); approve each with POST /__operator/credits/refund-approve {"keyId":"...","live":true} or POST /__operator/credits/refusal-refund {"session":"cs_...","live":true} (either one without "live" answers what waits and sends nothing).

Auto-closes when nothing is owed.`,
  },
  {
    // A credits top-up paid from a wallet (CREDITS_MPP_PURCHASE; the word is
    // absent while the switch is off). attention: a payment settled and its
    // credit is not written, an amount to repay by hand is not yet in the
    // refund ledger, a purchase is still settling long after its payment
    // could last land, the sanctions lists cannot be read, or the 12-month
    // total for California passed its mark. missing: the switch is on and
    // the route lacks something it needs, so it sells nothing. Both page; ok
    // and off clear; unknown or absent does neither.
    title: "Scheduled check needs review: credits-top-up",
    verdict: ({ gateway: b }) => {
      const w = b.creditsPurchases?.status;
      if (w === "attention" || w === "missing") return "bad";
      return w === "ok" || w === "off" ? "good" : "quiet";
    },
    body: () => `/api/gateway-status reports creditsPurchases.status=attention or missing: the credits top-up paid from a wallet needs a person. Read /__operator/credits-purchases.json. Its alarms name what stands: settled-not-credited (a payment settled and the credit is not on the key yet; the sweep retries each minute), owed-not-booked (an amount to repay by hand is not yet in the refund ledger), settling-past-validity (a purchase still settling long after its payment could last land: read the chain for its transaction), screen-unavailable (the sanctions lists cannot be read, so no top-up is sold), california-12-month-total (the rolling total for keys billed in California passed its mark). missing lists what the route needs before it sells (the challenge secret, the state database, the shared store, the Tempo method). Repayments are sent by hand with the refund job, never automatically.

Auto-closes when the word reads ok or off.`,
  },
  {
    // Money writes (sales, refund debts, checkout finals, subscription and
    // decide records) kept on the container's local disk because the
    // state database has not taken them (ledgerDeadLetter on
    // /api/gateway-status, src/ledger-mirror.js). stuck and local (the
    // journals live in Redis but an entry sits on the container's disk)
    // page; none and off clear; pending (the replay is working) and unknown
    // do neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: ledger-rows",
    verdict: ({ gateway: b }) => {
      const w = b.ledgerDeadLetter?.status;
      if (w === "stuck" || w === "local") return "bad";
      return w === "none" || w === "off" ? "good" : "quiet";
    },
    body: ({ gateway: b } = {}) =>
      `/api/gateway-status reports ledgerDeadLetter.status=${b?.ledgerDeadLetter?.status === "local" ? "local" : "stuck"}. local: the journals live in Redis but a money write sits on the container's local disk because Redis did not take it (check the Redis service). stuck: a money write (a sale, a refund debt, a card report's final record, a subscription record, a decide write or an outbound payment record) has waited on the container's local disk for the state database longer than LEDGER_DEAD_LETTER_STUCK_MINUTES (default 20). Each journal's replay retries on a timer; while it cannot land them they exist only on that container, so do not redeploy or restart it until they land. Check stateDb on the same endpoint, the Postgres service on Railway, and the [sales-ledger] / [refund-ledger] / [human-checkout] / [subscriptions] / [decide] / [outbound-ledger] log lines (a row the database refuses is named there). The operator read of /api/gateway-status has the counts per journal. Auto-closes when the word is none.`,
  },
  {
    // Recipients our spending wallets paid for the first time
    // (outboundDestinations on /api/gateway-status,
    // src/outbound-destinations.js). burst (more first-time recipients
    // inside the window than the threshold) pages; ok and new (a first buy
    // from a newly proven seller is expected) clear; unknown does neither.
    // Title matches heartbeat.yml's.
    title: "Scheduled check needs review: outbound-payments",
    verdict: ({ gateway: b }) => {
      const w = b.outboundDestinations?.status;
      if (w === "burst") return "bad";
      return w === "ok" || w === "new" ? "good" : "quiet";
    },
    body: () =>
      "/api/gateway-status reports outboundDestinations.status=burst: inside the last OUTBOUND_NEW_DEST_WINDOW_H hours (default 24) our spending wallets paid more recipients for the first time than OUTBOUND_NEW_DEST_BURST (default 10). A normal day reaches a few at most (a seller the router has just proven, a payability probe, the unproven lane). Read /__operator/outbound-destinations.json for the chain, recipient, origin and time of each first sighting, and match them against the proven-seller pool and the route-execute receipts of the same hours; a run of recipients no seller in the pool names is a wallet or a router being steered. The operator read of /api/gateway-status has the counts. Auto-closes when the word is ok or new.",
  },
  {
    // Tool and upstream failures (src/tool-failure-monitor.js): degraded and
    // failing page, ok clears, unknown does neither. Titles match
    // heartbeat.yml's. The issues are public: a body carries the word and the
    // operator endpoint only, never a slug, an upstream or a facilitator.
    title: "Scheduled check needs review: tool-failures",
    verdict: ({ gateway: b }) => wordVerdict(b.toolFailures?.status, ["degraded", "failing"], ["ok"]),
    body: ({ gateway: b }) => failureWordBody("toolFailures", b.toolFailures?.status === "failing" ? "failing" : "degraded"),
  },
  {
    title: "Scheduled check needs review: upstream-health",
    verdict: ({ gateway: b }) => wordVerdict(b.upstreamHealth?.status, ["degraded", "failing"], ["ok"]),
    body: ({ gateway: b }) => failureWordBody("upstreamHealth", b.upstreamHealth?.status === "failing" ? "failing" : "degraded"),
  },
  {
    // Our own limit passed on one upstream for several callers while others
    // answered (src/unanswered-rule.js): neutral, no claim the upstream failed.
    title: "Scheduled check needs review: upstream-health (b)",
    verdict: ({ gateway: b }) => wordVerdict(b.upstreamHealth?.status, ["unanswered"], ["ok"]),
    body: () => failureWordBody("upstreamHealth", "unanswered"),
  },
  {
    // Settle refusals (refused) and a facilitator in its settle cool-down
    // (demoted, src/settle-demotion.js).
    title: "Scheduled check needs review: facilitator-funds",
    verdict: ({ gateway: b }) => wordVerdict(b.facilitatorFunds?.status, ["refused", "demoted"], ["ok"]),
    body: ({ gateway: b }) => failureWordBody("facilitatorFunds", b.facilitatorFunds?.status === "demoted" ? "demoted" : "refused"),
  },
  {
    // A facilitator's settlement signer short of gas before it starts
    // refusing (low, src/facilitator-gas.js). Title matches heartbeat.yml's.
    // A Solana fee payer short of SOL reads facilitatorFunds=low too, and
    // solanaFeePayer low or empty pages here even while a refusal outranks
    // low on facilitatorFunds.
    title: "Scheduled check needs review: facilitator-funds (b)",
    verdict: ({ gateway: b }) => (["low", "empty"].includes(b.solanaFeePayer?.status) ? "bad" : wordVerdict(b.facilitatorFunds?.status, ["low"], ["ok"])),
    body: () => `${failureWordBody("facilitatorFunds", "low")} low means a settlement signer's gas runway is under the floor (relayersLow); solanaFeePayer reads low or empty when a Solana fee payer's runway is short. A balance our checker could not read reads unknown and pages under its own title only once that has held for hours; the operator detail counts it (relayersUnread).`,
  },
  {
    // A settlement signer's balance our checker could not read, held past
    // FACILITATOR_UNREAD_PAGE_HOURS (alert=sustained beside unknown,
    // src/tool-failure-monitor.js). A short spell of unknown pages nothing;
    // a read balance (ok or low) closes it. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: facilitator-funds (c)",
    verdict: ({ gateway: b }) => (b.facilitatorFunds?.status === "unknown" && b.facilitatorFunds?.alert === "sustained" ? "bad" : ["ok", "low"].includes(b.facilitatorFunds?.status) ? "good" : "quiet"),
    body: () => `${failureWordBody("facilitatorFunds", "unknown")} unknown with alert=sustained means our checker has not read a settlement signer's balance for longer than FACILITATOR_UNREAD_PAGE_HOURS (default 6), so its gas runway is not known; the operator detail counts it (relayersUnread, unreadSince). Closes when the balance reads again (ok or low).`,
  },
  {
    // Close-only: the issue opened under this title before it was renamed
    // (above) closes once the word reads ok, low or unknown (the two titles
    // above take over those states, so it never stays open beside them).
    // Never opens: the verdict is "good" or "quiet", never "bad". Title
    // matches heartbeat.yml's.
    title: "Scheduled check needs review: facilitator-funds (d)",
    verdict: ({ gateway: b }) => (["ok", "low", "unknown"].includes(b.facilitatorFunds?.status) ? "good" : "quiet"),
    body: () => failureWordBody("facilitatorFunds", "low"),
  },
  {
    // The settle breaker refused a buyer that had settled a call in its
    // window (buyerRefusals, src/gateway-settle-breaker.js): refusing pages,
    // ok clears, unknown does neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: buyer-refusals",
    verdict: ({ gateway: b }) => wordVerdict(b.buyerRefusals?.status, ["refusing"], ["ok"]),
    body: () => `${failureWordBody("buyerRefusals", "refusing")} refusing means a wallet, Tempo sender, credits key or address that had settled at least one call inside the breaker's window was then refused for its settle failures; the operator detail has the count, the server log the [gateway-breaker] line.`,
  },
  {
    // Distinct buyers whose /v1 payments verified and then failed to settle
    // reached the breaker's count inside one window, or one buyer's runs were
    // served and then refused at settlement past its own count (settleFailures,
    // src/gateway-settle-breaker.js): burst pages, ok clears, unknown does
    // neither. No request is refused for it. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: settle-failures",
    verdict: ({ gateway: b }) => wordVerdict(b.settleFailures?.status, ["burst"], ["ok"]),
    body: () => "/api/gateway-status reports settleFailures.status=burst. The detail is on the operator read of /api/gateway-status (operator token). Auto-closes when the word is ok. burst means one of these happened inside one breaker window: the number of distinct buyers whose /v1 payments verified, were served and then failed to settle reached GATEWAY_SETTLE_BREAKER_GLOBAL_MAX; one buyer's /v1 failures read refusing on GATEWAY_SETTLE_BREAKER_MULTI_NETWORK_MIN networks; or one buyer's paid calls, on any paid route, were served and then refused at settlement past that buyer's refusing count (GATEWAY_SETTLE_BREAKER_OVERRUN_ALARM runs beyond it). The word holds for one window after that. No request is refused for it. The server log has the [gateway-breaker] line, which says which.",
  },
  {
    // Report and media runs that spent upstream and then did not settle
    // reached the composite guard's count inside one window
    // (unsettledReports, src/composite-spend-guard.js): burst pages, ok
    // clears, unknown does neither. No request is refused for it. Title
    // matches heartbeat.yml's.
    title: "Scheduled check needs review: unsettled-reports",
    verdict: ({ gateway: b }) => wordVerdict(b.unsettledReports?.status, ["burst"], ["ok"]),
    body: () => "/api/gateway-status reports unsettledReports.status=burst. The detail is on the operator read of /api/gateway-status (operator token). Auto-closes when the word is ok. burst means the number of report or media runs that spent upstream and then did not settle (a failed settlement, or a 5xx after the run) reached COMPOSITE_GUARD_GLOBAL_MAX_FAILS inside one guard window, each buyer counted for at most its own per-buyer limit; the word holds for COMPOSITE_GUARD_GLOBAL_PAUSE_MS after that. No request is refused for it. The server log has the [composite-guard] line.",
  },
  {
    // Batches that ran and were not paid for reached their budget over 24
    // hours (unpaidBatches, src/gateway-settle-breaker.js): burst pages, ok
    // clears, unknown does neither. No request is refused for it. Title
    // matches heartbeat.yml's.
    title: "Scheduled check needs review: unpaid-batches",
    verdict: ({ gateway: b }) => wordVerdict(b.unpaidBatches?.status, ["burst"], ["ok"]),
    body: () => "/api/gateway-status reports unpaidBatches.status=burst. The detail is on the operator read of /api/gateway-status (operator token), under settleFailures.settleFirst.batchMeter. Auto-closes when the word is ok. burst means the batches that ran in the last 24 hours and were not paid for reached GATEWAY_SETTLE_FIRST_BUDGET_USD; it clears as they pass out of the 24 hours. No request is refused for it.",
  },
  {
    // Our own relayer settling Robinhood Chain sales in the listed
    // facilitator's place (its signer read dry) for longer than
    // ROBINHOOD_RELAYER_FIRST_ALERT_HOURS (robinhoodSettler,
    // src/robinhood-order.js): relayer pages, ok and off clear, unknown does
    // neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: robinhood-settler",
    verdict: ({ gateway: b }) => wordVerdict(b.robinhoodSettler?.status, ["relayer"], ["ok", "off"]),
    body: () => `${failureWordBody("robinhoodSettler", "relayer")} relayer means the listed Robinhood Chain facilitator's settlement signer has read dry for longer than ROBINHOOD_RELAYER_FIRST_ALERT_HOURS (default 6), so our own relayer settles every Robinhood sale first and pays its gas; the operator detail (robinhoodOrder) names the facilitator and since when.`,
  },
  {
    // The CASHCAT accept on Robinhood Chain (cashcatQuote,
    // src/cashcat-accept.js): stale, refused and paused page, ok and off clear,
    // unknown does neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: cashcat-quote",
    verdict: ({ gateway: b }) => wordVerdict(b.cashcatQuote?.status, ["stale", "refused", "paused"], ["ok", "off"]),
    body: ({ gateway: b } = {}) => `/api/gateway-status reports cashcatQuote.status=${b?.cashcatQuote?.status === "refused" ? "refused" : b?.cashcatQuote?.status === "paused" ? "paused" : "stale"}. The detail is on the operator read of /api/gateway-status (operator token). Auto-closes when the word is ok or off. stale means ROBINHOOD_CASHCAT_ACCEPT is on and no current pool quote has held for 15 minutes, so the CASHCAT accept is out of every 402 (USDG is unchanged); refused means the switch is on and the boot gate refused it; paused means failed CASHCAT settles spent the gas breaker's bound for everyone, so the CASHCAT accept is out of every 402 until the window moves past them (USDG is unchanged). The server log has the [cashcat] line.`,
  },
  {
    // The Lightning wallet (src/lightning-rail.js), only while a Lightning
    // surface is on: attention (mints failing) and unavailable (the wallet did
    // not load) page, ok clears; absent or unknown does neither.
    title: "Scheduled check needs review: lightning-wallet",
    verdict: ({ gateway: b }) => wordVerdict(b.lightning?.status, ["attention", "unavailable"], ["ok"]),
    body: ({ gateway: b } = {}) => `/api/gateway-status reports lightning.status=${b?.lightning?.status === "unavailable" ? "unavailable" : "attention"}. The detail is on the operator read of /api/gateway-status (operator token). Auto-closes when the word is ok. unavailable means a Lightning surface is switched on and the wallet did not load (its SDK package missing, or the seed refused), so Lightning is out of every 402; attention means invoices have failed to mint for ten minutes with none minted, so Lightning is out of those 402s. Every other way to pay is unchanged. The server log has the [lightning] line.`,
  },
  {
    // The BTC/USD rate Lightning prices at (src/btc-usd-rate.js): stale pages,
    // fresh clears; absent or unknown does neither.
    title: "Scheduled check needs review: lightning-rate",
    verdict: ({ gateway: b }) => wordVerdict(b.lightningRate?.status, ["stale"], ["fresh"]),
    body: () => `/api/gateway-status reports lightningRate.status=stale: no current BTC/USD rate, so Lightning is out of every 402 until one is read (every other way to pay is unchanged). The operator read names the last error. Auto-closes when the word is fresh.`,
  },
  {
    // The Lightning receive wallet's balance (src/lightning-rail.js):
    // sweep_due pages (past LIGHTNING_SWEEP_HIGH_USD), ok clears.
    title: "Scheduled check needs review: lightning-balance",
    verdict: ({ gateway: b }) => wordVerdict(b.lightningBalance?.status, ["sweep_due"], ["ok"]),
    body: () => `/api/gateway-status reports lightningBalance.status=sweep_due: the Lightning receive wallet holds more than LIGHTNING_SWEEP_HIGH_USD at the current rate. Convert it by hand. Auto-closes when the word is ok.`,
  },
  {
    // A wallet-billed monitor renewal unconfirmed (its send's landing
    // undecided by the chain read, so nothing is signed again) for longer
    // than MPP_SUB_UNCONFIRMED_ALERT_HOURS (subscriptionRenewals,
    // src/mpp-subscriptions.js): unconfirmed pages, ok and off clear, unknown
    // does neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: subscription-renewals",
    verdict: ({ gateway: b }) => wordVerdict(b.subscriptionRenewals?.status, ["unconfirmed"], ["ok", "off"]),
    body: () => "/api/gateway-status reports subscriptionRenewals.status=unconfirmed. The detail is on the operator endpoint, /__operator/monitors.json (operator token). Auto-closes when the word is ok. unconfirmed means a renewal's send has gone undecided on chain for longer than MPP_SUB_UNCONFIRMED_ALERT_HOURS (default 3), so that subscription waits past_due and nothing is signed again until the chain read decides it.",
  },
  {
    // The direct upstream (directUpstream, src/gateway-direct-pricebook.js):
    // degraded pages, ok and off clear, starting and anything else do
    // neither. The reason code is on the operator read only. Title matches
    // heartbeat.yml's.
    title: "Scheduled check needs review: direct-upstream",
    verdict: ({ gateway: b }) => wordVerdict(b.directUpstream?.status, ["degraded"], ["ok", "off"]),
    body: () => "/api/gateway-status reports directUpstream.status=degraded. The detail is on the operator endpoint, /__operator/direct-upstream.json (operator token). Auto-closes when the word is ok.",
  },
  {
    // The direct upstream's spend for the UTC day (directUpstreamSpend,
    // src/direct-upstream-spend.js) reached DIRECT_UPSTREAM_DAILY_ALERT_USD:
    // high pages, ok and off clear, anything else (unknown: the shared day
    // not read yet) does neither. An alarm only: every call is still served.
    // Title matches heartbeat.yml's.
    title: "Scheduled check needs review: direct-upstream-spend",
    verdict: ({ gateway: b }) => wordVerdict(b.directUpstreamSpend?.status, ["high"], ["ok", "off"]),
    body: () => "/api/gateway-status reports directUpstreamSpend.status=high. The detail is on the operator endpoint, /__operator/direct-upstream.json (operator token). Auto-closes when the word is ok.",
  },
  {
    // The direct upstream refused on its balance (HTTP 402) and has served
    // nothing since (directUpstreamBalance, src/direct-upstream-spend.js):
    // exhausted pages, ok and off clear, anything else (starting: a new
    // process has seen neither outcome yet) does neither, so a deploy never
    // closes it while the balance is still empty. Those calls were served by
    // OpenRouter. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: direct-upstream-balance",
    verdict: ({ gateway: b }) => wordVerdict(b.directUpstreamBalance?.status, ["exhausted"], ["ok", "off"]),
    body: () => "/api/gateway-status reports directUpstreamBalance.status=exhausted. The detail is on the operator endpoint, /__operator/direct-upstream.json (operator token). Auto-closes when the word is ok.",
  },
  {
    // Paid 200s whose body is empty or error-shaped (toolAnswers,
    // src/answer-shape.js): degraded pages, ok clears, unknown does neither.
    // Title matches heartbeat.yml's.
    title: "Scheduled check needs review: tool-answers",
    verdict: ({ gateway: b }) => wordVerdict(b.toolAnswers?.status, ["degraded"], ["ok"]),
    body: () => failureWordBody("toolAnswers", "degraded"),
  },
  {
    // A scheduled turn under contained() (containedTurns, src/contained-turn.js)
    // threw in each of the last three or more consecutive minutes: repeating
    // pages, ok clears, unknown does neither. Title matches heartbeat.yml's.
    // The same issue carries a seller board whose rebuild is not running
    // (boardRefresh, src/board-refresh-slots.js): stalled pages, held and
    // unknown do neither, and the issue clears only when both words read ok
    // (a build that has no boardRefresh word reads ok for it).
    title: "Scheduled check needs review: contained-turns",
    closeAfterTwoOk: true,
    verdict: ({ gateway: b }) => {
      const turns = wordVerdict(b.containedTurns?.status, ["repeating"], ["ok"]);
      const boards = wordVerdict(b.boardRefresh === undefined ? "ok" : b.boardRefresh?.status, ["stalled"], ["ok"]);
      return turns === "bad" || boards === "bad" ? "bad" : turns === "good" && boards === "good" ? "good" : "quiet";
    },
    body: () => "/api/gateway-status reports containedTurns.status=repeating: a background turn (a drain slice, a rebuild step, a timer tick) has thrown in each of the last three or more consecutive minutes; the throw is caught and counted, so the process stays up and the work it guards is not being done. The names and counts are on the operator endpoint, /__operator/perf.json (containedTurns, operator token), and the server log carries one [contained-turn] line per name per minute. Auto-closes after two ok reads in a row.",
  },
  {
    // Listings of many distinct origins broke while read inside the window
    // (brokenListings, src/x402-index.js): widespread pages, ok clears,
    // unknown does neither. Title matches heartbeat.yml's.
    // The same issue carries listings that stopped reaching the stored tool
    // directory (directorySaving, src/x402-index.js directorySavingStatus):
    // stuck pages, starting (a restart's first pass) and unknown do neither,
    // and the issue clears only when both words are well (off is well, and a
    // build that has no directorySaving word reads ok for it).
    title: "Scheduled check needs review: seller-listings",
    closeAfterTwoOk: true,
    verdict: ({ gateway: b }) => {
      const read = wordVerdict(b.brokenListings?.status, ["widespread"], ["ok"]);
      const saved = wordVerdict(b.directorySaving === undefined ? "ok" : b.directorySaving?.status, ["stuck"], ["ok", "off"]);
      return read === "bad" || saved === "bad" ? "bad" : read === "good" && saved === "good" ? "good" : "quiet";
    },
    body: () => "/api/gateway-status reports brokenListings.status=widespread: inside the last 15 minutes the seller listings of many distinct origins (past a floor and a share of the indexed origins) threw while they were read and were dropped, which one seller's bad data does not do; a code bug in how listings are read is emptying external routing while the process stays up. The origins and counts are on the operator endpoint, /__operator/perf.json (brokenListings, operator token). Or directorySaving.status=stuck: new and changed listings are not reaching the stored tool directory, so its pages age and the demand report may have to refuse; the reasons, counts and last error are in directorySaving on the operator view of /api/gateway-status. Auto-closes after two ok reads of both in a row.",
  },
  {
    // A seller's record differs from the documents the crawl holds for it,
    // on two checks of that seller in a row (sellerEye, src/seller-eye.js):
    // attention pages, ok and off clear, idle and unknown do neither. The
    // sellers, rules and routes are on the operator route only; this text
    // names none of them. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: seller-eye",
    verdict: ({ gateway: b }) => wordVerdict(b.sellerEye?.status, ["attention"], ["ok", "off"]),
    body: () => "/api/gateway-status reports sellerEye.status=attention: the seller's-eye check read at least one seller's record (as GET /api/index?seller= serves it) differing from the documents the crawl already holds for that seller, on two checks of it in a row. The sellers, rules and example routes are on the operator endpoint, /__operator/seller-eye.json (operator token). Fix the cause in the index, or name a rule in SELLER_EYE_RULES_OFF if it misreads. Auto-closes when the word is ok or off.",
  },
  {
    // The slots for sellers that register themselves (submissionSlots,
    // src/x402-index.js submissionSlotsStatus): low (few are free) and full
    // (sellers wait in line and none is free) page, ok clears, unknown (the
    // stored list is not read yet) does neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: submission-slots",
    verdict: ({ gateway: b }) => wordVerdict(b.submissionSlots?.status, ["low", "full"], ["ok"]),
    body: () => "/api/gateway-status reports submissionSlots.status=low or full. On low, few slots are free for sellers that register themselves. On full, none is free and working sellers wait in line until we make room. Raise INDEX_MAX_SUBMITTED_SEEDS on Railway, and check the server's memory first: every listing is held in memory and crawled on each cycle. The counts are on the operator endpoint, /__operator/seller-registrations.json (slots, operator token). The waiting sellers are read, oldest first, at the next crawl cycles after the raise. Auto-closes when the word reads ok.",
  },
  {
    // A top outside payer's verified paid calls are failing
    // (topBuyerFailures, src/top-buyer-failures.js): alert pages, ok clears,
    // unknown and off do neither. The payer, the tools and our error text are
    // on the operator view only; this text names none of them. Title
    // matches heartbeat.yml's.
    title: "Scheduled check needs review: top-buyer-failures",
    verdict: ({ gateway: b }) => wordVerdict(b.topBuyerFailures?.status, ["alert"], ["ok"]),
    body: () => "/api/gateway-status reports topBuyerFailures.status=alert: one of our top outside payers by paid spend over the last week has had TOP_BUYER_FAIL_MIN or more failed final answers (any status that is not a success, except a refusal of the caller's own input that the answer attributes to the caller or to no one) to verified paid requests inside TOP_BUYER_FAIL_WINDOW_MS. The payer's short id, its spend rank, the tools, statuses, times and the first characters of the error text we sent are on the operator view of /api/gateway-status (topBuyerFailures, operator token). Read them, fix the failing tool or path, and check whether what we told the buyer was true. Nothing is refused for it. Auto-closes when the word reads ok.",
  },
  {
    // A top outside payer got onchain-sql's busy refusal (onchainSqlBusy,
    // src/top-buyer-failures.js): alert pages, ok clears, unknown and off do
    // neither. The payer and the times are on the operator view only; this
    // text names none of them and carries no figure. Title matches
    // heartbeat.yml's.
    title: "Scheduled check needs review: query-service",
    verdict: ({ gateway: b }) => wordVerdict(b.onchainSqlBusy?.status, ["alert"], ["ok"]),
    body: () => "/api/gateway-status reports onchainSqlBusy.status=alert: one of our top outside payers by paid spend over the last week got the busy refusal of the onchain query tool (the server-wide limit on queries in flight, or the send rate the query service allows; refused before settlement, told to retry in a few seconds) inside TOP_BUYER_FAIL_HOLD_MS. One refusal raises it unless ONCHAIN_SQL_BUSY_MIN and ONCHAIN_SQL_BUSY_SPAN_MS are set to ask for more of them over a stretch. The payer's short id, its spend rank and the refusal times are on the operator view of /api/gateway-status (onchainSqlBusy, operator token); the daily busy counts by caller are on /__operator/tool-failures.json (onchainSqlQueries, operator token). Read them and decide whether the in-flight limit should rise. Nothing is refused for this alarm. Auto-closes when the word reads ok.",
  },
  {
    // Redis persistence (redisPersistence on /api/gateway-status,
    // src/redis-persistence.js): what INFO persistence says about the Redis
    // behind REDIS_URL. off and degraded page; on clears; unknown does
    // neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: store-persistence",
    verdict: ({ gateway: b }) => {
      const w = b.redisPersistence?.status;
      if (REDIS_PERSISTENCE_BAD.has(w)) return "bad";
      return w === "on" ? "good" : "quiet";
    },
    body: ({ gateway: b } = {}) => {
      const w = REDIS_PERSISTENCE_BAD.has(b?.redisPersistence?.status) ? b.redisPersistence.status : "off";
      return `/api/gateway-status reports redisPersistence.status=${w}.

- off: the Redis behind REDIS_URL runs without append-only persistence (aof_enabled:0), so anything kept there dies with its process.
- degraded: append-only is on but the last AOF write or rewrite did not finish ok (aof_last_write_status / aof_last_bgrewrite_status), which usually means the disk behind it is full or unwritable.

While either lasts the money journals stay on each container's local disk (LEDGER_JOURNAL_REDIS has no effect until it reads on) and an entry waiting there reads local on ledgerDeadLetter. Check the Redis service's start command on Railway (redis-server --appendonly yes --appendfsync everysec), run INFO persistence against it (aof_enabled, aof_last_write_status, aof_last_bgrewrite_status, rdb_last_bgsave_status) and its disk; the operator read of /api/gateway-status carries the same fields. The server log has one [ledger-journal] line naming why the journals are held and one more when Redis takes them again. Auto-closes when the word is on.`;
    },
  },
  {
    // The nightly offsite backup (backup on /api/gateway-status,
    // src/backup.js). held, failed, stale, unencrypted, unconfigured (no
    // bucket in production with a state database), not-expiring (a lifecycle
    // rule that keeps the published retention is missing) and unproven (the
    // protected copy or its monthly restore drill is not current) page; ok clears; off (no
    // bucket on a boot that is not production or has no state database) and
    // unknown do neither. Title matches heartbeat.yml's.
    title: "Scheduled check needs review: offsite-backup",
    verdict: ({ gateway: b }) => {
      const w = b.backup?.status;
      if (BACKUP_BAD.has(w)) return "bad";
      return w === "ok" ? "good" : "quiet";
    },
    body: ({ gateway: b }) => {
      const w = BACKUP_BAD.has(b.backup?.status) ? b.backup.status : "unknown";
      return `/api/gateway-status reports backup.status=${w}.

- held: the last run left a state table, or the whole database snapshot, without an offsite copy (no night's manifest is written, so the vault job does not copy it).
- failed: the last run threw (bucket unreachable, bill guard, unreadable data dir, or a BACKUP_ENCRYPTION_KEY that is set but does not parse).
- stale: no successful run in 26 h while configured.
- unencrypted: BACKUP_ENCRYPTION_KEY is unset in production, so objects go up as plain gzip.
- unconfigured: the BACKUP_S3_* bucket variables are unset in production with a state database, so no backup runs at all. Set them on the service again.
- not-expiring: a night older than the retention period plus two days is still stored in the backup bucket or in the vault, so the lifecycle rule on that bucket's backups/ folder is missing (backup bucket: BACKUP_KEEP_DAYS; vault: BACKUP_KEEP_DAYS minus the two-day copy window). The operator read of /api/gateway-status names which (backup.retention, backup.vault.retention).
- unproven: the vault job (scripts/backup-vault.js, its own service) has not written its status object in time, the newest night in the vault is more than two days old, its last restore drill failed, no drill passed in 35 days, the vault could not be read, or the server's vault credential can write. The operator read of /api/gateway-status names which (backup.vault).

Read /__operator/backup.json (lastError, lastHeld, lastHeldState) and the [backup] log line; POST /__operator/backup/run retries. Auto-closes when the word is ok.`;
    },
  },
  // The words below were watched by heartbeat.yml alone, whose schedule
  // GitHub delivers hours late or not at all. Each is one word on
  // /api/gateway-status and each title matches heartbeat.yml's exactly.
  {
    title: "Scheduled check needs review: solana-buyer-wallet",
    verdict: ({ gateway: b }) => lowOk(b.upstreamBuyerSvm?.status),
    body: () =>
      "The Solana x402 spending wallet (SOLANA_UPSTREAM_BUYER_KEY) behind the SOR's Solana external routing is below the low-water mark (SOLANA_UPSTREAM_BUYER_LOW_USD). When it empties, Solana external routing fails 502 (x402 buyers are not charged, but the path goes dark). Top up: send USDC on Solana to the SVM spending wallet address.",
  },
  {
    title: "Scheduled check needs review: stellar-fee-account",
    verdict: ({ gateway: b }) => lowOk(b.stellarFacilitator?.status),
    body: () =>
      "The self-hosted Stellar facilitator's signing account is below its low-water mark (FACILITATOR_LOW_BALANCE_XLM on the agent402-facilitator service). That account pays the transaction fee on every Stellar settlement, so when it empties, Stellar settlements stop landing - x402 buyers are not charged, but the rail goes dark and the paid canary reports it as a rail failure rather than as an empty wallet. Top up: send XLM to the address on the facilitator's GET /health (signerAddress). Auto-closes when the balance recovers.",
  },
  {
    title: "Scheduled check needs review: upstream-call-budget",
    verdict: ({ gateway: b }) => wordVerdict(b.upstreamBudgets?.status, ["elevated"], ["ok"]),
    body: () =>
      "`/api/gateway-status.upstreamBudgets` reports **elevated**: at least one upstream's daily call budget is reached. These are our outbound call counts (cents, for the `failed-runs` row) against a daily budget, not a vendor balance; the per-upstream rows are on the operator view of the same endpoint. Check whether a loop, a new sweep or real demand is behind it, then either fix the cause or raise that upstream's budget variable. The counter is daily and resets on deploy, so the real figure is at or above what the operator view shows.",
  },
  {
    title: "Scheduled check needs review: upstream-ceiling",
    verdict: ({ gateway: b }) => wordVerdict(b.upstreamHardCaps?.status, ["capped"], ["ok"]),
    body: () =>
      "`/api/gateway-status.upstreamHardCaps` reports **capped**: at least one pay-as-you-go upstream reached its hard daily ceiling, and the tools behind it answer 503 (not charged on x402) until 00:00 UTC. The per-upstream rows are on the operator view. Find what drove the volume, then fix the cause or raise that ceiling's variable.",
  },
  {
    title: "Scheduled check needs review: post-data-spend",
    // over: past the alarm ceiling and still serving. capped: the hard
    // ceiling refuses, or refused a call within the last hour. off is the
    // owner's switch and does not page.
    verdict: ({ gateway: b }) => wordVerdict(b.xDataSpend?.status, ["over", "capped"], ["ok", "off"]),
    body: () =>
      "`/api/gateway-status.xDataSpend` reports **over** or **capped**. On **over** the day's booked spend on the X data tools passed `X_DATA_DAILY_MAX_USD` and every call is still served (each one is paid for by its buyer). On **capped** a call that would take the day past `X_DATA_DAILY_HARD_MAX_USD` was refused 503 (not charged on x402) within the last hour, or the day's spend reached that ceiling; a call that fits under it is still served, and the day's count starts again at 00:00 UTC. Read the day's X calls on the operator view, check the prepaid balance in the upstream's console, then raise the ceilings on Railway or leave them. Closes when the word reads ok or off: an hour after the last refusal when the day's spend is under `X_DATA_DAILY_MAX_USD`, otherwise the next UTC day.",
  },
  {
    title: "Scheduled check needs review: payment-options-cap",
    // The accepts cap (src/accepts-cap.js): a 402 holds at most 16 payment
    // options. tail-cut: some route's 402 lost an option that no owner order
    // names, so a buyer on it is turned away. by-order (an option the owner
    // chose to drop) and none do not page; off is FREE_MODE.
    verdict: ({ gateway: b }) => wordVerdict(b.capDropped?.status, ["tail-cut"], ["none", "by-order", "off"]),
    body: () =>
      "/api/gateway-status reports capDropped.status=tail-cut: at least one route's 402 would carry more than 16 payment options, and the cap removed an option from the end of its list that no owner order names (src/accepts-cap.js CAP_DROP_FIRST is the order; ACCEPTED_TAIL_CUTS lists accepted cuts). A buyer who pays only on that option is turned away on that route. The routes and options cut are on the operator view of /api/gateway-status (capDropped, operator token) and in the boot log line. Turn off a rail, add it to the drop order, or accept the cut in code. Auto-closes when the word reads none or by-order.",
  },
  {
    title: "Scheduled check needs review: payment-options-withheld",
    // What the listing budget leaves off (src/accepts-cap.js
    // summarizeWithheld): withheld means a payment option switched on here is
    // missing from some route's 402, so a buyer who pays only that way is
    // turned away there. none clears; off is FREE_MODE (no paywall).
    verdict: ({ gateway: b }) => wordVerdict(b.acceptsWithheld?.status, ["withheld"], ["none", "off"]),
    body: () =>
      "/api/gateway-status reports acceptsWithheld.status=withheld: a payment option switched on here is left off some routes' 402 for the listing's room. The operator view of /api/gateway-status names the kinds and their route counts, and the boot log's withheld clause names them too (src/accepts-cap.js summarizeWithheld). Every other way to pay is still offered on those routes.",
  },
  {
    title: "Scheduled check needs review: payment-rail-watch",
    // The rail watch (src/rail-watch.js): every facilitator's /supported is
    // read on a schedule. dropped: a configured payment network is out of the
    // offer because no facilitator confirms it now (it rejoins by itself when
    // one does), or one lists it again and this process can take it back only
    // at a restart (Arc outside the boot offer). unread (one round reached no facilitator; nothing changed)
    // and unknown do neither; ok and off clear.
    verdict: ({ gateway: b }) => wordVerdict(b.railWatch?.status, ["dropped"], ["ok", "off"]),
    body: () =>
      "/api/gateway-status reports railWatch.status=dropped: a configured payment network is not offered because no facilitator's /supported lists it now. /api/rails names the network and its reason word (not-advertised or read-failed); the boot and watch log lines name the facilitator. No 402 offers it meanwhile. The network rejoins every 402 without a restart once a facilitator lists it again, except where the watch log says it may return only at the next restart (Arc outside the boot offer, for one): then restart the service; if the facilitator has stopped supporting it, remove it from PAYMENT_NETWORKS. Auto-closes when the word reads ok or off.",
  },
  {
    title: "Scheduled check needs review: router-spend",
    // The router's per-minute holds for outside sellers
    // (src/router-spend-window.js). over: a minute passed the alarm ceiling
    // and every purchase was made. capped: a purchase was refused at the
    // stop. Each holds an hour. off is the owner's switch and does not page.
    verdict: ({ gateway: b }) => wordVerdict(b.routerSpendWindow?.status, ["over", "capped"], ["ok", "off"]),
    body: () =>
      "/api/gateway-status reports routerSpendWindow.status=over or capped. On over, what the router's spending wallet held for outside sellers inside one minute passed SOR_SPEND_CAP_ATOMIC and every purchase was still made (each one is for a buyer who is paying for it). On capped, a purchase that would have passed SOR_SPEND_HARD_CAP_ATOMIC inside one minute was refused before anything was signed. Each word holds for an hour after the last such minute. Read the router's purchases and the spending wallets on the operator view: for steady buyer volume raise the two ceilings on Railway; purchases that no buyer payment settled stay bounded per payer and per chain per day by the external spend guard. Closes when the word reads ok or off.",
  },
  {
    // Our Circle Gateway balance (src/gateway-nanopayments.js), read every
    // ten minutes: withdraw holds from the read that reaches
    // GATEWAY_WITHDRAW_ALERT_USD until an operator moves the balance (a
    // failed read keeps the last figure), so it pages at once. ok and off
    // clear; unknown does neither. Same title as heartbeat.yml.
    title: "Scheduled check needs review: gateway-balance",
    verdict: ({ gateway: b }) => wordVerdict(b.gatewayBalance?.status, ["withdraw"], ["ok", "off"]),
    body: () =>
      "/api/gateway-status reports gatewayBalance.status=withdraw: the Circle Gateway balance that batched payments are credited to has reached GATEWAY_WITHDRAW_ALERT_USD. Nothing is refused for it; the balance stays off chain until it is moved. Read the figure on the operator view of /api/gateway-status, then move it on chain with node scripts/gateway-withdraw.js (human-run, a dry run unless --execute is passed). Auto-closes when the word reads ok or off.",
  },
  {
    // The shared admission and money controls' store (src/shared-limits.js).
    // status reads degraded for a minute after any one failed command, so
    // the page reads the second word: alert=sustained once degraded has held
    // ten minutes without a break. on and memory clear; degraded with
    // alert=ok, unknown and a build without the second word do neither.
    title: "Scheduled check needs review: shared-limits-store",
    verdict: ({ gateway: b }) => sustainedVerdict(b.sharedLimits, ["on", "memory"]),
    body: () =>
      "/api/gateway-status reports sharedLimits.alert=sustained: commands to the Redis behind the shared admission and money controls have failed or timed out for ten minutes or more without a break, or in repeated spells within the hour, or the client has not connected since boot. Every control keeps deciding on its own process's counters, so nothing is refused for it, but the limits are not shared across containers and start again on a restart. Check the Redis service and REDIS_URL on Railway and the server log for [shared-limits] lines; the operator view of /api/gateway-status carries the counts and the last error. Auto-closes when sharedLimits.status reads on or memory and the alert is ok.",
  },
  {
    // Consumed marks the shared store missed (src/replay-guard.js). status
    // reads pending until the next retry pass lands the mark, seconds after
    // a store blip, so the page reads alert=sustained (pending held ten
    // minutes without a break). ok clears; pending with alert=ok does neither.
    // The same word reads local, and alert=sustained after ten minutes of it,
    // while payment claims keep falling back to one process's own claim.
    title: "Scheduled check needs review: replay-store-marks",
    verdict: ({ gateway: b }) => sustainedVerdict(b.replayStore, ["ok"]),
    body: () =>
      "/api/gateway-status reports replayStore.alert=sustained: a settled payment's consumed mark has waited ten minutes or more to reach the shared store (Redis). This process refuses that payment from its own mark and the retry loop keeps writing it; until it lands, another container does not see the mark and a restart drops it. Check the Redis service and the server log for [replay-guard] lines; the operator view of /api/gateway-status carries the counts. The same alert reads sustained when replayStore.status is local: for ten minutes or more, payment claims on routes that do not require the shared claim have been taken on one process alone because the store did not answer (claimFallbacks on the operator view carries the count and the rate over the last hour); each payment is still charged once, but a second container would not refuse it. Auto-closes when replayStore.status reads ok.",
  },
  {
    // The route judgment's daily token ceiling (jevSpend, src/tool-judge.js):
    // capped pages, ok clears; unknown and absent do neither. The UTC day
    // rolling reads ok again.
    // Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: route-judgment-budget",
    verdict: ({ gateway: b }) => wordVerdict(b.jevSpend?.status, ["capped"], ["ok"]),
    body: () =>
      "/api/gateway-status reports jevSpend.status=capped: the route judgment used its daily token ceiling (JEV_DAILY_MAX_TOKENS). Until the UTC day ends, route and route-execute rank without the judgment (the order before it): buyers are still served, with a weaker ranking. The day's tokens, the free share and the refusals are on the operator view of /api/gateway-status (jevSpend, operator token). Raise the ceiling on Railway or leave it. Auto-closes when the word reads ok.",
  },
  {
    // The global unsettled external-spend ceiling (externalSpendGlobal,
    // src/external-spend-guard.js): refusing pages (at the ceiling, or a
    // purchase was refused on it inside the hold), ok and off clear; near is
    // a forecast and does neither, as do unknown and absent.
    // Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: external-spend",
    verdict: ({ gateway: b }) => wordVerdict(b.externalSpendGlobal?.status, ["refusing"], ["ok", "off"]),
    body: () =>
      "/api/gateway-status reports externalSpendGlobal.status=refusing: the unsettled spend our route-execute wallets have put out to outside sellers, across every payer, reached the global ceiling, or a purchase was refused on it within the last minute. A route-execute purchase past the ceiling is refused before our wallet pays the seller (external routing reads as paused for every buyer) until earlier spends settle. Check the settle path for buyers whose payments are not landing (the operator views of /api/gateway-status and /__operator/refunds.json) and the [spend-guard] lines in the server log. Auto-closes when the word reads ok or off.",
  },
  {
    // Solana transaction-history reads (solanaHistory,
    // src/solana-history-rpc.js): failing pages (most recent reads failed on
    // every lane), publics and fallback clear; idle (no read since restart),
    // unknown and absent do neither.
    // Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: history-reads",
    verdict: ({ gateway: b }) => wordVerdict(b.solanaHistory?.status, ["failing"], ["publics", "fallback"]),
    body: () =>
      "/api/gateway-status reports solanaHistory.status=failing: most recent Solana transaction-history reads failed on every lane, public and keyed. The revenue ledger and the Solana boards read through them and stop advancing until a lane answers. The per-lane counts, the reasons and the cache are on the operator view of /api/gateway-status (solanaHistory, operator token); check the keyed endpoint's variable on Railway. Auto-closes when the word reads publics or fallback.",
  },
  {
    // EVM log reads (evmLogs, src/evm-logs-rpc.js): failing pages (most
    // recent reads failed on every lane), publics and fallback clear; idle,
    // unknown and absent do neither.
    // Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: log-reads",
    verdict: ({ gateway: b }) => wordVerdict(b.evmLogs?.status, ["failing"], ["publics", "fallback"]),
    body: () =>
      "/api/gateway-status reports evmLogs.status=failing: most recent EVM log reads failed on every lane, public and configured. The revenue ledger's recent window, the Base board and the activity scans read through them and stop advancing until a lane answers. The per-caller counts are on the operator view of /api/gateway-status (evmLogs, operator token); check the configured RPC variables on Railway. Auto-closes when the word reads publics or fallback.",
  },
  {
    // The primary speech link's breaker on /api/tts and /api/tts-hd
    // (speechUpstream, src/tools/tts-kit.js): cooling pages (the breaker is
    // open and calls go to the backup voices); ok and probing clear (probing:
    // the cool-down ended and the next call tests the primary link, so the
    // page's claim no longer holds), but only on the second such read in a
    // row: a dead primary with sparse traffic reads probing, then cooling
    // again on its next failed probe, and one probing read between two
    // cool-downs is not a recovery. Unknown and absent do neither.
    // Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: speech-upstream",
    closeAfterTwoOk: true,
    verdict: ({ gateway: b }) => wordVerdict(b.speechUpstream?.status, ["cooling"], ["ok", "probing"]),
    body: () =>
      "/api/gateway-status reports speechUpstream.status=cooling: the primary speech link throttled or failed repeatedly, so its breaker is open and /api/tts and /api/tts-hd answer from the backup voices for the cool-down, which doubles on each trip up to its most. Buyers are still served. Check the [tts] lines in the server log and the upstream's status and credits. Auto-closes after two reads in a row of ok (a call served by the primary link) or probing (the cool-down ended: the next call tries the primary link, so the backups are no longer serving by default).",
  },
  {
    // The first-call allowance (firstCallAllowance, src/first-call-allowance.js),
    // present only while FIRST_CALL_ALLOWANCE=on: unavailable pages (its
    // reads of the shared store failed, so no first call is granted and the
    // trial measures nothing), on and spent clear (spent is the day's cap
    // working as set); unknown and absent do neither.
    // Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: first-call-allowance",
    verdict: ({ gateway: b }) => wordVerdict(b.firstCallAllowance?.status, ["unavailable"], ["on", "spent"]),
    body: () =>
      "/api/gateway-status reports firstCallAllowance.status=unavailable: the first-call allowance could not read its day counters in the shared store (Redis), so no first call is granted. Buyers still meet the usual payment offer and nothing is refused for it, but the trial records nothing while it lasts. Check the Redis service and REDIS_URL on Railway, and the sharedLimits word; the last store error is on /__operator/refunds.json. Auto-closes when the word reads on or spent.",
  },
  {
    // x-search-recent's expanded-author reads today (xSearchAuthors,
    // src/x-search-stats.js): alert pages (the day's author reads passed
    // X_SEARCH_AUTHOR_DAILY_ALERT), ok
    // clears; unknown and absent do neither. An alarm only: nothing is
    // refused. Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: post-author-reads",
    verdict: ({ gateway: b }) => wordVerdict(b.xSearchAuthors?.status, ["alert"], ["ok"]),
    body: () =>
      "/api/gateway-status reports xSearchAuthors.status=alert: x-search-recent returned more expanded authors today than X_SEARCH_AUTHOR_DAILY_ALERT; X bills each expanded author as a user read. Every call is still served and nothing is refused. The day's count and the mark are on the operator view of /api/gateway-status (xSearchAuthors), the per-call histogram on /__operator/tool-failures.json; the daily X ceiling (X_DATA_DAILY_MAX_USD) still bounds the whole X spend. Auto-closes when the word reads ok (the next UTC day, or a raised mark).",
  },
  {
    // The referral gate's settlements (referralSettlement, src/referral-gate.js):
    // attention pages, ok clears; unknown and absent (the gate not mounted)
    // do neither. The reasons are on the operator view only. Title and body
    // match heartbeat.yml's.
    title: "Scheduled check needs review: referral-settlement",
    verdict: ({ gateway: b }) => wordVerdict(b.referralSettlement?.status, ["attention"], ["ok"]),
    body: () =>
      "/api/gateway-status reports referralSettlement.status=attention: the referral copies of paid routes need an operator. The word reads attention while any of these holds: a settlement open past fifteen minutes (in doubt, charged and not yet delivered, or unconfirmed); a settlement kept for an operator (a settle success the chain contradicts, one whose receipt cannot be read, one whose receipt read in full does not prove the sale, or one the split contract routed to this merchant that the proof rule does not accept); a tool's sales arriving under the amount the commission map expects, or a tool stopped (its product id differs from the receipt's, or its sales arrive under its stop floor, or sales charged before its rate was proven hold its place); a tool listed for the referral copies that this server does not serve (refused at boot, for as long as it is listed), or one whose published example answer is over the answer bound (every request with no input is refused there, until a restart or an operator clears it); new payments held because contradicted successes came from several payers; unsettled runs from many payers, with payers that have no paid sale limited to a share of the run slots; many answers over the answer bound from one client address inside the unsettled-run window, each an unpaid tool run (an alarm only: nobody is refused for it, and it clears as those runs leave the window); the referral facilitator refused this server's own request in the last fifteen minutes; the facilitator left two or more calls in a row unanswered over ten minutes, or the chain head could not be read for five (both age out thirty minutes after the last such call); an intent to settle could not be stored, the settlement store is not taking writes, or intent writes to it failed or were late in the last five minutes; the settlement book is full; a settlement was retired at capacity or closed as unrecognized in the last day and has not been acknowledged; or records of refused settles dropped at capacity went without a verdict in the last day (given up, or pushed out), so a payment that landed for one of them would not have been found, and that has not been acknowledged. The reasons and the open settlements are on the operator view (/__operator/referral.json, operator token), where an entry is resolved by hand with a note, entries of one state are resolved together, and the retired, closed and dropped records are acknowledged. No payment on a referral copy is settled twice. While the book is full, the store is not taking writes, the chain head cannot be read, or this server's own request keeps being refused, paid calls on the referral copies are answered as unavailable before anything runs. Auto-closes when the word reads ok.",
  },
  {
    // Balance reads behind the in-flight coverage check (coverageReads,
    // src/inflight-cover.js). status reads degraded for ten minutes after
    // any one paid call judged without a balance read, which one wallet can
    // cause, so the page reads the second word: alert=sustained (such calls
    // in three or more separate minutes of the last ten, for three or more
    // wallets). The issue means alert=sustained, so it clears on what ends
    // that: alert=ok, whatever status reads (one wallet's unread balance
    // keeps status degraded and must not hold the issue open), or status off;
    // on the second such read in a row, since the minutes behind the verdict
    // can sit at the edge of its window. A build that reads status ok with no
    // second word clears too; unknown and absent do neither.
    // Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: coverage-balance-reads",
    closeAfterTwoOk: true,
    verdict: ({ gateway: b }) => coverageReadsAlarmVerdict(b.coverageReads),
    body: () =>
      "/api/gateway-status reports coverageReads.alert=sustained: in three or more separate minutes of the last ten, paid calls from three or more wallets were started or refused without a balance read made for them (the read failed or took too long), so the check that a wallet's paid calls in flight are covered together (src/inflight-cover.js) judged them on each wallet's last good read, or on the fixed allowance of calls at once for a wallet with no recent read. A call a kept read covers is still served. One wallet's unread balance, however many calls it sends, reads coverageReads.status=degraded and opens nothing. Check the RPC endpoints the balance reads use and the server log; the counts are on the operator view of /api/gateway-status (inflightCover). Auto-closes after two reads in a row whose coverageReads.alert reads ok (coverageReads.status may still read degraded then: one wallet keeps nothing open) or whose coverageReads.status reads off.",
  },
  {
    // The MPP subscription engine (mppSubscriptions, server.js): failed pages
    // (it is configured but did not build at boot, so the recurring-monitor
    // routes are not mounted); on and off clear; unknown and absent do
    // neither. Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: subscription-engine",
    verdict: ({ gateway: b }) => wordVerdict(b.mppSubscriptions?.status, ["failed"], ["on", "off"]),
    body: () =>
      "/api/gateway-status reports mppSubscriptions.status=failed: MPP recurring subscriptions are configured but the engine did not build at boot (the installed mppx has no subscription method, or the build threw or refused), so the recurring-monitor routes are not mounted and renewals of existing subscriptions do not run. Read the [mpp-subs] init failed line in the boot log on Railway, then fix and redeploy. Auto-closes when the word reads on or off.",
  },
  {
    // The weather kit's Open-Meteo reads (openMeteo, server.js): refused
    // pages (the last keyed outcome was a refusal); ok and off
    // clear; unknown and absent do neither. Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: weather-keyed-reads",
    verdict: ({ gateway: b }) => wordVerdict(b.openMeteo?.status, ["refused"], ["ok", "off"]),
    body: () =>
      "/api/gateway-status reports openMeteo.status=refused: Open-Meteo refused the weather tools' keyed requests (two in a row, or one bad-request answer naming the API key) with no keyed success since (the key was not accepted, or does not cover that API), so those calls answer a temporary service error. Read the [open-meteo] keyed request refused line in the server log on Railway, then check OPEN_METEO_API_KEY and the Open-Meteo account. Auto-closes when the word reads ok or off.",
  },
  {
    // The crawl's document parser (crawlParse, src/crawl-parse.js):
    // registry-kept pages (a registry's whole-list document was not parsed
    // on its last pass, so its rows stand from an earlier pass); ok,
    // fallback, paused and off clear (fallback and paused end by
    // themselves); unknown and absent do neither. Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: crawl-parse",
    verdict: ({ gateway: b }) => wordVerdict(b.crawlParse?.status, ["registry-kept"], ["ok", "fallback", "paused", "off"]),
    body: () =>
      "/api/gateway-status reports crawlParse.status=registry-kept: a registry's whole-list document was not parsed on its last pass (too long to parse here, or it ended the parser), so the sellers it lists stand as an earlier pass left them and its newer rows are not read. The operator view of /api/gateway-status names the source (crawlParse.registriesKept). Read the crawl parse line for that registry in the server log, then decide whether the registry can be read in pages or the parser's heap limit should rise (src/crawl-parse.js). Auto-closes when the word reads ok, fallback, paused or off.",
  },
  {
    title: "Scheduled check needs review: state-database",
    verdict: ({ gateway: b }) => wordVerdict(b.stateDb?.status, ["degraded"], ["on"]),
    body: () =>
      "/api/gateway-status.stateDb reports **degraded** on two readings 30 s apart: the Postgres behind STATE_DATABASE_URL refused, dropped or hung on a statement, its schema setup failed, or a moved store has not loaded since boot. The moved stores (subscriptions, alerts, monitor runs, listings, leaderboards, logs) cannot be written while it lasts; loops with external effects skip their ticks, internal loops on a container up for more than ten minutes keep running without their lease. Check the Postgres service on Railway and the boot log ([state-db] lines). Auto-closes when the status reads on.",
  },
  {
    title: "Scheduled check needs review: screening-lists",
    verdict: ({ gateway: b }) => wordVerdict(b.sanctions?.status, ["stale", "unloaded"], ["ok"]),
    body: ({ gateway: b }) =>
      `The OFAC SDN list behind sanctions-wallet, sanctions-name and the router's payout screen reads ${b.sanctions?.status === "unloaded" ? "unloaded" : "stale"} on /api/gateway-status. stale: the 12-hourly refresh has failed for over a day and screening is answering from an old copy. unloaded: it never loaded after boot and every screening call is refused 503. The operator view of /api/gateway-status carries the last error; the source is OFAC's SDN.XML export, loaded by src/ofac-sdn.js for src/tools/sanctions-kit.js. Auto-closes when it reads ok.`,
  },
  {
    title: "Scheduled check needs review: payment-party-screen",
    verdict: ({ gateway: b }) => wordVerdict(b.sanctionsScreen?.status, ["stale", "missing"], ["fresh"]),
    body: ({ gateway: b }) =>
      `The payment-party screen reads ${b.sanctionsScreen?.status === "missing" ? "missing" : "stale"} on /api/gateway-status (sanctionsScreen.status). stale: no successful refresh in two refresh periods (12 h by default) and the screen is checking payments against the last good set. missing: no list is loaded, so Tempo direct mode offers no tempo challenge and x402 payments are served unscreened until one loads. The operator view of /api/gateway-status carries lastError and lastAttemptAt; the source is OFAC's SDN.XML export (src/ofac-sdn.js, read by src/sanctions-screen.js). Auto-closes when it reads fresh.`,
  },
  {
    title: "Scheduled check needs review: transactional-email",
    verdict: ({ gateway: b }) => wordVerdict(b.email?.status, ["exhausted", "failing"], ["ok"]),
    body: ({ gateway: b }) =>
      `/api/gateway-status reports email.status=${b.email?.status === "failing" ? "failing" : "exhausted"}. exhausted: the provider refused the last send for credits or quota - top up the email provider's prepaid credits. failing: another refusal; the provider's error code is on the operator read of /api/gateway-status and in the [email] log line. Report links, credits keys, alert confirmations and monitor emails do not reach buyers while this is open. Auto-closes when a send is delivered.`,
  },
  {
    // The private credits guards table (src/credits-guards.js): attention while
    // CREDITS_SALES or MCP_OAUTH asks for it and it is missing or lacks a key,
    // so credit sales and the connector sign-in stay off.
    title: "Scheduled check needs review: credits-guards",
    verdict: ({ gateway: b }) => wordVerdict(b.creditsGuards?.status, ["attention"], ["ok"]),
    body: () =>
      "/api/gateway-status reports creditsGuards.status=attention: CREDITS_SALES or MCP_OAUTH is on and the private credits guards table (CREDITS_GUARDS_JSON or CREDITS_GUARDS_FILE) is missing or lacks a key the loader requires (src/credits-guards.js; docs/example-credits-guards.json shows every key with placeholder values), so credit sales and the connector sign-in stay off. Update the table on Railway. Auto-closes when it reads ok.",
  },
  {
    // The second signature on kept receipts (src/receipt-post-quantum.js):
    // attention pages; on, off and verify-only clear; unknown and absent do neither.
    title: "Scheduled check needs review: receipt-second-signature",
    verdict: ({ gateway: b }) => wordVerdict(b.receiptPostQuantum?.status, ["attention"], ["on", "off", "verify-only"]),
    body: () =>
      "/api/gateway-status reports receiptPostQuantum.status=attention: RECEIPT_PQ_SIGNING_KEY is set and kept receipts are not getting their second, post-quantum signature. Either a RECEIPT_PQ_* setting was refused at boot (the [receipts] boot line and the operator read of /api/gateway-status give the reason, never the value), the key is set while receipts themselves are not signed (RECEIPT_SIGNING_KEY), or the last attempt to sign failed (a [receipts] second signature not made line). Every receipt keeps its own signature and its verdict either way. Fix the setting, or unset RECEIPT_PQ_SIGNING_KEY (keep its public key in RECEIPT_PQ_RETIRED_KEYS so receipts it signed still verify). Auto-closes when the word reads on, off or verify-only.",
  },
  {
    // The Solana structure check (src/svm-structure-check.js): alert=disagreed
    // pages (a payment it named verified at the facilitator); ok clears.
    title: "Scheduled check needs review: solana-structure-check",
    verdict: ({ gateway: b }) => wordVerdict(b.svmStructure?.alert, ["disagreed"], ["ok"]),
    body: () =>
      "/api/gateway-status reports svmStructure.alert=disagreed: the Solana structure check (SVM_STRUCTURE_CHECK=observe) named a payment that the facilitator then verified, so it is wrong about a shape that settles. Do not set SVM_STRUCTURE_CHECK=refuse; the operator read of /api/gateway-status and /__operator/perf.json (svmStructure) carry the counts by reason, and the server log has a [svm-structure] line. Nothing was refused in observe mode. The counts belong to the running process, so the word clears on the next deploy or restart; fix the check before reading it again.",
  },
  {
    title: "Scheduled check needs review: cost-table",
    verdict: ({ gateway: b }) => wordVerdict(b.upstreamCosts?.status, ["missing", "partial"], ["ok"]),
    body: ({ gateway: b }) =>
      `/api/gateway-status reports upstreamCosts.status=${b.upstreamCosts?.status === "partial" ? "partial" : "missing"}. partial: the private cost table loaded but lacks a key a serving path reads (that path refuses with 503, nobody is charged) or has a model row that did not parse. missing: production is running without the private cost table, so the metered tier, embeddings, images, video, Exa and X reads refuse (503, nobody is charged) and the flat chat tiers price at their caps. The boot log line [upstream-costs] names what is missing. Update the UPSTREAM_COSTS_JSON variable on Railway (and the Actions secret). Auto-closes when it reads ok.`,
  },
  {
    // The reconciler's own run word (mppReconcile.run, src/mpp-reconcile.js):
    // stale pages (no run has finished inside its gap, so the mismatch words
    // read unknown and page nothing); ok and off clear; unknown (no run yet)
    // and absent do neither. Title and body match heartbeat.yml's.
    title: "Scheduled check needs review: payment-reconciliation-run",
    verdict: ({ gateway: b }) => wordVerdict(b.mppReconcile?.run, ["stale"], ["ok", "off"]),
    body: () =>
      "/api/gateway-status reports mppReconcile.run=stale: the daily MPP reconciliation (src/mpp-reconcile.js) has not finished a run inside its allowed gap, so MPP sales are not being checked against the chain and the mismatch alarms read unknown. Read /__operator/mpp-reconcile.json (operator token) and the [mpp-reconcile] lines in the server log on Railway. A run that failed is tried again on the hourly check and can be started from the operator endpoint. A run that never ended holds every later one, an operator's included (it joins the run in flight): restart the service. Auto-closes when the word reads ok or off.",
  },
  {
    // The daily MPP reconciliation (src/mpp-reconcile.js): the latest
    // reconciled day. mismatch pages, ok clears, unknown does neither.
    title: "Scheduled check needs review: payment-reconciliation",
    verdict: ({ gateway: b }) => wordVerdict(b.mppReconcile?.status, ["mismatch"], ["ok"]),
    body: ({ gateway: b }) => {
      const r = b.mppReconcile || {};
      const cats = Object.entries(r.categories || {}).filter(([k, v]) => MPP_CATEGORIES.has(k) && v === "mismatch").map(([k]) => k);
      return `The daily MPP reconciliation for ${dayOf(r.day)} found records that disagree (categories: ${cats.join(", ") || "see the operator route"}). Each category is defined in src/mpp-reconcile.js: served_unpaid = booked as settled over Tempo with no transfer on chain; paid_unrecorded = a transfer to our recipient with no sales row; amount_mismatch / wrong_currency / duplicate_tx / missing_tx / evm_unverified / stripe_mismatch as named.

Full detail: GET /__operator/mpp-reconcile.json (operator token). Re-run a day: POST /__operator/mpp-reconcile/run?day=YYYY-MM-DD. Closes when a reconciliation reads ok.`;
    },
  },
  {
    // The rolling seven days that end at the latest reconciled day. A
    // mismatched day's own alarm closes as soon as the NEXT day reads ok, so
    // a disagreement nobody resolved drops out of sight while it still sits
    // in the window. This pages on exactly that gap: window mismatch while
    // the latest day reads ok. A daily mismatch is the alarm above (quiet
    // here, so one event is one page); an unknown day (stale or unread) says
    // nothing about the window's age, so it is quiet too. Clears when the
    // window reads ok, which it does once the mismatched day leaves it.
    title: "Scheduled check needs review: payment-reconciliation-window",
    verdict: ({ gateway: b }) => {
      const r = b.mppReconcile;
      if (!r) return "quiet";
      if (r.window7d === "ok") return "good";
      return r.window7d === "mismatch" && r.status === "ok" ? "bad" : "quiet";
    },
    body: ({ gateway: b }) =>
      `/api/gateway-status reports mppReconcile.window7d=mismatch while the latest day (${dayOf(b.mppReconcile?.day)}) reads ok. The window is the seven UTC days ending at that day, reconciled as one range, so it holds a disagreement from any of them: usually a day whose own "Scheduled check needs review: payment-reconciliation" issue closed when the next day read clean, without the disagreement being resolved. One class only the window sees: one settlement booked on two rows more than an hour apart across a day boundary (duplicate_tx). Read /__operator/mpp-reconcile.json: window.mismatches lists each item with its time and category. Resolve or explain each one. Closes when the window reads ok, which also happens once the mismatched day leaves the seven-day window.`,
  },
  {
    // A paid-but-failed MPP call in the last 24 h, read live from the refund
    // ledger. charged_failed pages, ok clears, unknown does neither.
    title: "Scheduled check needs review: payment-call-outcome",
    verdict: ({ gateway: b }) => wordVerdict(b.mppReconcile?.chargedFailedStatus, ["charged_failed"], ["ok"]),
    body: () =>
      "An MPP call (Tempo, Stripe SPT or the MPP evm wire) settled and was then answered with a non-200 in the last 24 hours, so the buyer paid and did not get their answer. The debt is on the refund ledger; see GET /__operator/refunds.json and the [mpp-tempo]/[mpp-stripe] CHARGED-BUT-NOT-SERVED log line for the cause. Closes when the 24-hour count is back to zero.",
  },
  {
    // Settlement freshness. The daily canary must actually BUY, not merely
    // conclude green: on 2026-08-02 a gate skipped every scheduled purchase for
    // five days while the workflow reported success, so this watches the
    // OBSERVATION (which only a real settled purchase writes) and cannot be
    // fooled by the monitor's own verdict. The server owns the threshold - 26h
    // on the settlement component - and we read its verdict rather than
    // re-deriving an age here, so the two can never disagree.
    //
    // NOTE the one thing this Worker CANNOT do that heartbeat.yml can: dispatch
    // the canary to self-heal. That needs Actions write, which would also let
    // this credential deploy production and spend wallets - the whole reason it
    // is an issues-only token. So it pages, and the body says what to run.
    title: "Scheduled check needs review: settlement-age",
    verdict: ({ status }) => {
      const c = (status?.components || []).find((x) => x?.key === "settlement");
      if (!c) return "quiet";
      const state = c.current?.state;
      return state === "unknown" ? "bad" : state === "operational" ? "good" : "quiet";
    },
    body: ({ status }) => {
      const c = (status?.components || []).find((x) => x?.key === "settlement");
      const hours = Math.floor((c?.current?.ageMs || 0) / 3600000);
      return `No canary has proven a real USDC purchase in ${hours}h, so /status reports the settlement component as \`unknown\` and the public page reads "Degraded".

The daily proof that BUYING works is not running. That does not by itself mean buying is broken - the 2026-08-02 case was a gate that skipped every scheduled attempt while the workflow reported success, which is why this watches the observation rather than the workflow's own conclusion.

Check, in order: recent runs of \`paid-canary.yml\` and whether the \`canary\` job was SKIPPED rather than run; then the gate step's log, which prints the observation age it read; then the burner balances.

This observer cannot dispatch the canary itself (it holds an issues-only credential by design). To heal it: \`gh workflow run paid-canary.yml --repo MikeyPetrillo/Agent402 --ref main\` - a dispatch always buys, because the freshness gate applies to scheduled runs only.`;
    },
  },
  {
    // CDN-range peers reaching the origin without the shared origin secret
    // (cdnOrigin on /api/gateway-status, src/cdn-client-ip.js): each such
    // request is keyed on the edge address, not its client. unauthenticated
    // pages; ok and off clear; unknown or absent does neither.
    title: "Scheduled check needs review: cdn-origin",
    verdict: ({ gateway: b }) => {
      const w = b.cdnOrigin?.status;
      if (w === "unauthenticated") return "bad";
      return w === "ok" || w === "off" ? "good" : "quiet";
    },
    body: () => `/api/gateway-status reports cdnOrigin.status=unauthenticated: requests from the CDN's address ranges reached the origin without a valid X-Origin-Auth inside the last hour. While that lasts each such request is keyed on the edge address, not its client, so the per-address limiters, budgets and attribution fold onto a few addresses. Check CDN_ORIGIN_SECRET on Railway against the header rule on the proxy (a rotation on one side only reads exactly like this); the operator view of /api/gateway-status carries the count and whether a secret is configured. Auto-closes when the word is ok.`,
  },
  {
    title: CATCH_UP_TITLE,
    verdict: catchUpVerdict,
    body: (c) => {
      const age = c?.probe?.catchUp?.ageMs;
      return `scheduled-checks.yml, which starts the scheduled checks GitHub drops, ${Number.isFinite(age) ? `last succeeded about ${Math.round(age / 3_600_000)} hours ago` : "has no successful run"}. Until it runs, a check GitHub does not start does not run. Start it: gh workflow run scheduled-checks.yml --ref main, and read its log. Auto-closes on its next successful run.`;
    },
  },
  {
    title: PAYWALL_UNOBSERVED_TITLE,
    verdict: paywallUnobservedVerdict,
    body: (c) => {
      const mins = Math.round((paywallNewestAgeMs(c) || 0) / 60_000);
      return `No observer has seen the paywall for about ${mins} minutes: the status Worker's unpaid read of a wallet-only route was refused by the unpaid-quote budget (429, reason unpaid-quote-budget) on at least ${PAYWALL_UNOBSERVED_PAGE_AFTER_RUNS} runs in a row, so whether paid tools still answer 402 is not being checked. The usual cause is another caller on the Worker's shared egress address spending that address's budget. The GitHub heartbeat signs its read and is never refused; check its latest run, and read the [unpaid-budget] log line for the address. Auto-closes on the Worker's next observed paywall read.`;
    },
  },
];

const TWEET_QUEUE_BAD = new Set(["halted", "no_credentials", "refused", "held", "lost", "in_doubt"]);
const BACKUP_BAD = new Set(["held", "failed", "stale", "unencrypted", "unconfigured", "not-expiring", "unproven"]);
const REDIS_PERSISTENCE_BAD = new Set(["off", "degraded"]);
const DB_WORDS = new Set(["ok", "unreachable", "unconfigured", "unknown"]);
// src/mpp-reconcile.js CATEGORIES: an issue body names only these.
const MPP_CATEGORIES = new Set(["served_unpaid", "paid_unrecorded", "charged_failed", "amount_mismatch", "wrong_currency", "duplicate_tx", "missing_tx", "evm_unverified", "stripe_mismatch"]);
// A day is echoed only in its own shape.
const dayOf = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? d : "the latest day");

// One word, two sets: a word in `bad` pages, a word in `good` clears, and
// anything else (unknown, absent, a word this Worker does not know) does
// neither.
function wordVerdict(word, bad, good) {
  if (bad.includes(word)) return "bad";
  return good.includes(word) ? "good" : "quiet";
}

// A word that flickers in normal operation and carries a second word for the
// pagers: alert=sustained pages, a healthy status clears, and everything else
// (the alert status inside its grace period, unknown, absent) does neither.
// coverageReads pages on alert=sustained and clears on alert=ok (status may
// read degraded then) or on status ok or off.
function coverageReadsAlarmVerdict(row) {
  if (row?.alert === "sustained") return "bad";
  return row?.alert === "ok" || row?.status === "ok" || row?.status === "off" ? "good" : "quiet";
}

// The refundsOwed page names where the debt is, so the advice fits it: the
// refund ledger (ledger) and the card report refunds (card). A card refund
// Stripe holds and has not finished (card=pending) needs nothing: the
// server's read-back records it within minutes of Stripe finishing it, and
// the page closes then. Only a refused one (card=refused) is refunded by hand.
// A server that publishes neither word gets the combined text it always had.
// Words only: every value is read through an allowlist.
const REFUNDS_LEDGER_WORDS = new Set(["ok", "owed", "aging", "overdue", "stuck", "unknown"]);
const REFUNDS_CARD_WORDS = new Set(["none", "pending", "refused", "unknown"]);
const REFUNDS_AWS_WORDS = new Set(["none", "owed", "unknown"]);
// The AWS Marketplace record (aws, present only while the /aws gate is on):
// a paid call that bought no answer and can no longer be retried.
function refundsAwsPart(aws) {
  if (aws === "owed") return "AWS Marketplace (aws=owed): a paid /aws call ended without an answer and its payment can no longer be retried. The entries are on /__operator/aws.json (chargedWithoutAnswer, unresolved and not retryable). Review each; make any correction as a billing adjustment through AWS Marketplace (refund.yml never pays these), then mark it reviewed (POST /__operator/aws/reviewed {\"paymentId\":...}).";
  if (aws === "unknown") return "AWS Marketplace (aws=unknown): the record of paid /aws calls without an answer could not be read; read /__operator/aws.json.";
  return "";
}
export function refundsOwedBody(row) {
  const w = row?.status === "stuck" ? "stuck" : row?.status === "overdue" ? "overdue" : row?.status === "aging" ? "aging" : "owed";
  const ledger = REFUNDS_LEDGER_WORDS.has(row?.ledger) ? row.ledger : null;
  const card = REFUNDS_CARD_WORDS.has(row?.card) ? row.card : null;
  const awsPart = refundsAwsPart(REFUNDS_AWS_WORDS.has(row?.aws) ? row.aws : null);
  const awsBlock = awsPart ? `\n\n${awsPart}` : "";
  const wf = `https://github.com/${ISSUES_REPO}/actions/workflows/refund.yml`;
  const ledgerLines = `- owed: a buyer's debt is in the refund ledger (past REFUND_OWED_NOTICE_MINUTES, default 15). Read /__operator/refunds.json, then run the refund workflow (${wf}): dry run first, then live (include_repeat_hangups for repeat hang-up debts, include_review_holds for rows a route marked held for review). A debt that should not be paid is voided there with a note.`;
  const tail = `- aging: a debt has been owed longer than REFUND_OWED_ALARM_HOURS (default 48).
- overdue: a buyer's refund has been owed longer than five days; the failed-call copy promises a review within seven. Review and repay it (or void it with a note) now.
- stuck: a row has been in "sending" for over 30 minutes, so a refund run stopped between claiming it and recording the transfer. Check the refund wallet on chain for a transfer to that payer. If one landed, mark the row paid with that tx; if not, release it back to owed (POST /__operator/refunds/update {"action":"release","note":...}).

Auto-closes when the word is ok.`;
  if (!ledger || !card) {
    return `/api/gateway-status reports refundsOwed.status=${w}.

${ledgerLines} A card report whose refund Stripe refused is listed on /__operator/human-checkout.json (refundOwed): refund it in the Stripe dashboard.${awsBlock}
${tail}`;
  }
  const ledgerPart = ledger === "ok" ? "The refund ledger owes nothing (ledger=ok)." : ledger === "unknown" ? "The refund ledger could not be read (ledger=unknown); read /__operator/refunds.json." : `Refund ledger (ledger=${ledger}):\n${ledgerLines}`;
  const cardPart = card === "pending"
    ? "Card reports (card=pending): every card report refund past the notice is one Stripe accepted and has not finished yet. The money is on its way back to the buyer and nothing is needed. The server reads these again every few minutes and records each refund once Stripe completes it; the page closes then. If Stripe fails one, this word reads card=refused."
    : card === "refused"
      ? "Card reports (card=refused): a card report refund was refused by Stripe or could not be sent. The owed ones are listed on /__operator/human-checkout.json (refundOwed); an entry marked pending is still in progress at Stripe and needs nothing. Refund each of the others in the Stripe dashboard; the server records a dashboard refund on its next read-back."
      : card === "unknown" ? "Card reports (card=unknown): the owed card refund list could not be read; read /__operator/human-checkout.json." : "Card reports (card=none): no card report refund is owed.";
  return `/api/gateway-status reports refundsOwed.status=${w}.

${ledgerPart}

${cardPart}${awsBlock}

${tail}`;
}

function sustainedVerdict(row, good) {
  if (row?.alert === "sustained") return "bad";
  return good.includes(row?.status) ? "good" : "quiet";
}

// The shape shared by every wallet balance: low pages, ok clears, and
// unknown/unconfigured do neither.
function lowOk(status) {
  return status === "low" ? "bad" : status === "ok" ? "good" : "quiet";
}

/**
 * Pure: what each alarm says about one reading.
 * @param {{gateway?:object, status?:object}} ctx - /api/gateway-status and /api/status
 */
export function judge(ctx) {
  const c = { gateway: ctx?.gateway || {}, status: ctx?.status || null, probe: ctx?.probe || null };
  const out = {};
  for (const a of ALARMS) {
    let v = "quiet";
    try { v = a.verdict(c) || "quiet"; } catch { v = "quiet"; }
    out[a.title] = v;
  }
  return out;
}

// Who may author an alarm issue this Worker treats as its own: the account
// GITHUB_ISSUES_TOKEN belongs to (the Worker posts as it), and the Actions
// bot, because heartbeat.yml opens issues under the same titles with the
// workflow token. An issue anyone else opens under an alarm title is neither
// taken as an open alarm nor closed by a recovery.
export const WORKFLOW_BOT_LOGIN = "github-actions[bot]";
let cachedSelf = null; // { token, login }, per isolate
export async function issuesLogin(token, env = {}) {
  const set = typeof env.GITHUB_ISSUES_LOGIN === "string" ? env.GITHUB_ISSUES_LOGIN.trim() : "";
  if (set) return set;
  if (cachedSelf && cachedSelf.token === token) return cachedSelf.login;
  const r = await gh("/user", token);
  if (!r.ok) throw new Error(`token identity read failed (${r.status})`);
  const j = await r.json().catch(() => null);
  const login = typeof j?.login === "string" ? j.login.trim() : "";
  if (!login) throw new Error("token identity has no login");
  cachedSelf = { token, login };
  return login;
}

// An alarm with closeAfterTwoOk closes on the second consecutive ok read, by
// this Worker or heartbeat.yml: its word lives in the server's memory, so a
// restart reads ok at once and one ok read across a deploy is not a recovery.
// The first ok read appends a line starting CLEARING_MARK to the issue body
// (the issue list carries the body, so reading it costs nothing); a bad read
// removes the line; an ok read that finds it closes. The same text as heartbeat.yml's MARK.
export const CLEARING_MARK = "First ok read at ";
export const withClearingMark = (body, now) => `${String(body || "")}\n\n${CLEARING_MARK}${now}; closes on the next ok read.`;
export const withoutClearingMark = (body) => { const s = String(body || ""); const i = s.indexOf(`\n\n${CLEARING_MARK}`); return i < 0 ? s : s.slice(0, i); };
//
// An issue still filed under a title a check carried before it was renamed
// (./previous-issue-titles.js, the one list the workflows read too) is that
// check's issue: it is listed under the check's current title, so a bad read
// does not open a second issue and an ok read closes this one, and it is
// retitled so the workflows' lookups by exact title find it as well. When the
// check already has an issue under its current title, the older one is
// closed. At most ADOPT_WRITES_PER_RUN writes a run (an invocation's
// subrequests are counted); a write that fails is tried again next run, and
// the issue is listed under the current title either way.
export const ADOPT_WRITES_PER_RUN = 5;
// The open list is read per author on GitHub's side (`creator`), so issues
// anyone else opens never push an alarm's issue off the page, and each
// author's list is followed page by page. At most ISSUE_LIST_MAX_READS reads
// a run; a list longer than that is an error (the alarms wait a run) rather
// than a partial view that would file duplicates or never close a recovered
// alarm. Every read past the first is taken from the run's write budget
// (`listReads`), so the run's subrequest count does not grow.
export const ISSUE_LIST_PAGE = 100;
export const ISSUE_LIST_MAX_READS = 4;
async function openIssueRows(token, creators) {
  const rows = [];
  let reads = 0;
  for (const creator of creators) {
    for (let page = 1; ; page++) {
      if (reads >= ISSUE_LIST_MAX_READS) throw new Error("issue list longer than one run reads");
      reads++;
      const r = await gh(`/repos/${ISSUES_REPO}/issues?state=open&creator=${encodeURIComponent(creator)}&per_page=${ISSUE_LIST_PAGE}&page=${page}`, token);
      if (!r.ok) throw new Error(`issue list failed (${r.status})`);
      const batch = await r.json();
      if (!Array.isArray(batch)) throw new Error("issue list unreadable");
      rows.push(...batch);
      if (batch.length < ISSUE_LIST_PAGE) break;
    }
  }
  return { rows, reads };
}
export async function openIssues(token, env = {}) {
  const self = (await issuesLogin(token, env)).toLowerCase();
  const { rows, reads } = await openIssueRows(token, self === WORKFLOW_BOT_LOGIN ? [self] : [self, WORKFLOW_BOT_LOGIN]);
  const byTitle = new Map();
  byTitle.readAt = Date.now(); // the fresh re-read before a create reads what changed after it
  byTitle.bodies = new Map(); // title -> issue body, for the closeAfterTwoOk mark
  byTitle.listReads = reads;
  const ours = [];
  const seen = new Set();
  for (const x of rows) {
    // Pull requests come back on this endpoint too; they are not alarms.
    if (!x || x.pull_request) continue;
    // The author is checked here as well: the filter is GitHub's, the rule is ours.
    const author = String(x.user?.login || "").toLowerCase();
    if (author !== self && author !== WORKFLOW_BOT_LOGIN) continue;
    if (seen.has(x.number)) continue;
    seen.add(x.number);
    ours.push(x);
    if (!byTitle.has(x.title)) { byTitle.set(x.title, x.number); byTitle.bodies.set(x.title, typeof x.body === "string" ? x.body : ""); }
  }
  const plan = planTitleAdoption(ours.map((x) => ({ number: x.number, title: x.title, author: String(x.user?.login || "") })), { trusted: [self] });
  let writes = 0;
  const adopted = { retitled: [], closed: [] };
  for (const a of plan.retitle) {
    const x = ours.find((o) => o.number === a.number);
    byTitle.delete(a.from); byTitle.bodies.delete(a.from);
    byTitle.set(a.to, a.number); byTitle.bodies.set(a.to, typeof x?.body === "string" ? x.body : "");
    if (writes >= ADOPT_WRITES_PER_RUN) continue;
    writes++;
    try { const w = await gh(`/repos/${ISSUES_REPO}/issues/${a.number}`, token, { method: "PATCH", body: JSON.stringify({ title: a.to }) }); if (w.ok) adopted.retitled.push(a.number); } catch { /* the next run retitles it */ }
  }
  for (const a of plan.close) {
    if (byTitle.get(a.from) === a.number) { byTitle.delete(a.from); byTitle.bodies.delete(a.from); }
    if (writes >= ADOPT_WRITES_PER_RUN) continue;
    writes++;
    try { const w = await gh(`/repos/${ISSUES_REPO}/issues/${a.number}`, token, { method: "PATCH", body: JSON.stringify({ state: "closed" }) }); if (w.ok) adopted.closed.push(a.number); } catch { /* the next run closes it */ }
  }
  if (adopted.retitled.length || adopted.closed.length) { try { console.log(JSON.stringify({ adoptedPreviousTitles: adopted })); } catch { /* logging changes nothing */ } }
  byTitle.adopted = adopted;
  return byTitle;
}

// A check that fails again within the reopen window (./reopen-window.js, the
// rule scripts/check-issue.js applies for the workflows) reopens its last
// closed issue rather than filing a new number. The closed issues are read
// once per sync, and only when something is about to open; an unreadable
// list files a new issue, as before. A reopen is one write, as a create is:
// the body starts over as the fixed opening text (no clearing mark survives);
// a reopen that fails costs one more write, the create that replaces it.
export async function recentlyClosed(token, env = {}, now = Date.now()) {
  try {
    const self = await issuesLogin(token, env);
    const since = new Date(now - REOPEN_WINDOW_MS).toISOString();
    // Only this Worker's own closed issues can be reopened (trusted below), so
    // the read asks GitHub for them alone: other authors' closes never fill the page.
    const r = await gh(`/repos/${ISSUES_REPO}/issues?state=closed&creator=${encodeURIComponent(self)}&sort=updated&direction=desc&per_page=100&since=${encodeURIComponent(since)}`, token);
    if (!r.ok) return null;
    const rows = await r.json();
    if (!Array.isArray(rows)) return null;
    const list = rows.filter((x) => x && !x.pull_request).map((x) => ({ number: x.number, title: x.title, author: String(x.user?.login || ""), closedAt: x.closed_at, state: x.state }));
    list.trusted = [self];
    return list;
  } catch { return null; }
}
// The open list is read once a run, and a workflow may open or reopen the
// same check's issue after it (measured 2026-12-05: a workflow reopened an
// issue and this Worker filed a second one 17 s later). So before it files a
// new issue, the run reads the open issues again: one read a run, made only
// when a create is about to happen, of the issues updated since a little
// before the list was read (an issue opened or reopened since then is among
// them). An issue there under the check's title, or a previous title of the
// check (./previous-issue-titles.js), filed by this Worker's account or the
// Actions bot, gets one comment instead of a new issue. An unreadable read
// files the new issue, as before: a second number is better than no alarm.
export const FRESH_READ_MARGIN_MS = 10 * 60_000;
export function freshOpenIssues(token, env = {}, since = Date.now()) {
  let rows;
  return async () => {
    if (rows !== undefined) return rows;
    rows = null;
    try {
      const self = (await issuesLogin(token, env)).toLowerCase();
      const at = new Date((Number.isFinite(since) ? since : Date.now()) - FRESH_READ_MARGIN_MS).toISOString();
      const r = await gh(`/repos/${ISSUES_REPO}/issues?state=open&sort=updated&direction=desc&per_page=100&since=${encodeURIComponent(at)}`, token);
      if (!r.ok) return rows;
      const list = await r.json();
      if (!Array.isArray(list)) return rows;
      rows = list.filter((x) => x && !x.pull_request && typeof x.title === "string" && Number.isInteger(x.number))
        .filter((x) => { const a = String(x.user?.login || "").toLowerCase(); return a === self || a === WORKFLOW_BOT_LOGIN; })
        .map((x) => ({ number: x.number, title: x.title }));
    } catch { rows = null; }
    return rows;
  };
}
const freshMatch = (rows, title) => (Array.isArray(rows) ? rows.find((x) => x.title === title || currentTitleFor(x.title) === title)?.number ?? null : null);

// The issue a bad check would reopen, or null (a reopen can cost two writes).
const reopenTarget = (title, closedList) => (closedList ? reopenCandidate(closedList, { title, trusted: closedList.trusted || [] }) : null);
// Returns { ok, reopened?, commented?, writes }: writes is the subrequests it
// made (a failed reopen is two, the PATCH and the POST or comment that
// replaces it). `fresh` is the run's freshOpenIssues reader; the read it makes
// is taken from the write budget by the caller.
async function openOrReopen(token, title, now, closedList, fresh = null) {
  const n = reopenTarget(title, closedList);
  if (n) {
    // A reopen that fails (refused or thrown) files a new issue instead: a
    // second number is better than an alarm that never reaches anyone.
    try {
      const r = await gh(`/repos/${ISSUES_REPO}/issues/${n}`, token, { method: "PATCH", body: JSON.stringify({ state: "open", body: neutralIssueBody(now) }) });
      if (r.ok) return { ok: true, reopened: n, writes: 1 };
    } catch { /* filed new below */ }
  }
  const writes = n ? 2 : 1;
  const already = fresh ? freshMatch(await fresh(), title) : null;
  if (already) {
    const c = await gh(`/repos/${ISSUES_REPO}/issues/${already}/comments`, token, { method: "POST", body: JSON.stringify({ body: neutralIssueComment(now) }) });
    return { ok: c.ok, commented: already, writes };
  }
  const r = await gh(`/repos/${ISSUES_REPO}/issues`, token, { method: "POST", body: JSON.stringify({ title, body: neutralIssueBody(now) }) });
  return { ok: r.ok, writes };
}

/**
 * Reconcile every alarm against GitHub issues.
 * @returns {{opened:string[], closed:string[], bad:string[], error?:string}}
 */
export async function syncAlarms(env, { fetchStatus, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), confirmDelayMs = CONFIRM_DELAY_MS, openList = null, maxWrites = MAX_ISSUE_WRITES, probe = null } = {}) {
  const token = env.GITHUB_ISSUES_TOKEN;
  if (!token) return { opened: [], closed: [], bad: [], error: "no GITHUB_ISSUES_TOKEN (alarms disabled)" };
  const prod = probeTarget(env.PROD);
  // Two endpoints, one reading. /api/status is fetched alongside because the
  // settlement alarm lives there; a failure to read it is NOT fatal - the
  // gateway alarms are still judgeable, and an absent status simply makes the
  // settlement verdict "quiet".
  // This run's own probe facts (the paywall read observed or not) ride with
  // every reading, so the confirm read judges them the same way.
  // The probe token rides the gateway read: the server answers the
  // operator-only words (unclaimedReport, childSafetyReport) to it and to
  // nobody else.
  const statusToken = probeToken(env);
  const readOnce = fetchStatus || (async () => {
    const r = await grab(`${prod}/api/gateway-status`, statusToken ? { headers: { "X-Operator-Token": statusToken } } : {}, 15000);
    if (!r.ok) throw new Error(`gateway-status ${r.status}`);
    const gateway = await r.json();
    let status = null;
    try {
      const s2 = await grab(`${prod}/api/status`, {}, 20000);
      if (s2.ok) status = await s2.json();
    } catch { /* the gateway half still stands */ }
    return { gateway, status };
  });
  const read = async () => ({ ...(await readOnce()), probe });

  let body;
  try { body = await read(); } catch (e) {
    // An unreadable endpoint is not a verdict about anything. Do nothing: the
    // production probe above already records reachability, and opening nine
    // alarms every time a deploy swaps the container would be its own outage.
    return { opened: [], closed: [], bad: [], error: `status unreadable: ${String(e?.message || e).slice(0, 80)}` };
  }

  let verdicts = judge(body);
  const anyBad = Object.values(verdicts).some((v) => v === "bad");
  if (anyBad) {
    // Confirm before paging. A deploy's no-container window reads exactly like
    // a fault; a real fault survives the second look. Only alarms bad in BOTH
    // readings may open - a first-read-bad, second-read-good alarm is left
    // untouched rather than closed, because one good reading is no more proof
    // than one bad one.
    await sleep(confirmDelayMs);
    let second;
    try { second = judge(await read()); } catch { second = null; }
    if (!second) return { opened: [], closed: [], bad: [], error: "confirm read failed" };
    const merged = {};
    for (const [title, v] of Object.entries(verdicts)) {
      if (v === "bad") merged[title] = second[title] === "bad" ? "bad" : "quiet";
      else merged[title] = v === second[title] ? v : "quiet";
    }
    verdicts = merged;
  }

  let open = openList;
  if (!open) {
    try { open = await openIssues(token, env); } catch (e) {
      return { opened: [], closed: [], bad: [], error: String(e?.message || e).slice(0, 100) };
    }
  }

  // List reads past the first come out of the write budget (see openIssues).
  if (Number.isInteger(open.listReads) && open.listReads > 1) maxWrites = Math.max(1, maxWrites - (open.listReads - 1));
  const opened = [];
  const closed = [];
  const bad = [];
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  // Every open and close is one subrequest, and an invocation may make 50.
  // Opens go first, then closes, up to maxWrites; whatever is left waits for
  // the next run five minutes later (the verdict is recomputed then), so a
  // page is never starved by recoveries and the run never exceeds the limit.
  const toOpen = [];
  const toClose = [];
  const toReset = []; // closeAfterTwoOk alarms read bad again after a first ok read
  const clearing = [];
  const bodyOf = (title) => (open.bodies instanceof Map ? open.bodies.get(title) || "" : "");
  const marked = (title) => bodyOf(title).includes(`\n\n${CLEARING_MARK}`);
  for (const a of ALARMS) {
    const v = verdicts[a.title];
    if (v === "bad") bad.push(a.title);
    const existing = open.get(a.title);
    if (v === "bad" && !existing) toOpen.push(a);
    else if (v === "good" && existing) toClose.push(a);
    else if (v === "bad" && existing && a.closeAfterTwoOk && marked(a.title)) toReset.push(a);
  }
  // The closed-issue read is one subrequest, taken from the write budget
  // whether this sync or the outage sync before it (same open list) made it.
  const closedList = !toOpen.length ? null : open.closedList !== undefined ? open.closedList : await recentlyClosed(token, env);
  if (toOpen.length) maxWrites = Math.max(1, maxWrites - 1);
  // The fresh re-read before a create (freshOpenIssues): one read, shared by
  // every create this run (and the outage sync's, same open list), taken from
  // the write budget whenever something may open.
  const fresh = !toOpen.length ? null : typeof open.fresh === "function" ? open.fresh : freshOpenIssues(token, env, open.readAt);
  if (fresh) { try { open.fresh = fresh; } catch { /* a frozen list reads again */ } }
  if (toOpen.length) maxWrites = Math.max(1, maxWrites - 1);
  const writes = [...toOpen, ...toClose, ...toReset];
  // Spent as the writes are made: a reopen starts only with room for the
  // create that replaces it if it fails, and a failed one is charged both.
  // From the first write that does not fit, the rest wait (opens stay first).
  const deferred = [];
  const reopened = [];
  const commented = [];
  let spent = 0;
  for (const a of writes) {
    const v = verdicts[a.title];
    const existing = open.get(a.title);
    const isOpen = v === "bad" && !existing;
    const need = isOpen && reopenTarget(a.title, closedList) ? 2 : 1;
    if (deferred.length || spent + need > maxWrites) { deferred.push(a.title); continue; }
    if (!isOpen) spent++;
    if (isOpen) {
      const r = await openOrReopen(token, a.title, now, closedList, fresh);
      spent += r.writes;
      if (r.ok && r.commented) commented.push(a.title);
      else if (r.ok) opened.push(a.title);
      if (r.ok && r.reopened) reopened.push(a.title);
      // The reading's detail goes to this Worker's own log, never the public issue.
      try { console.log(JSON.stringify({ alarm: a.title, opened: r.ok && !r.commented, ...(r.reopened ? { reopened: r.reopened } : {}), ...(r.commented ? { commented: r.commented } : {}), detail: a.body(body) })); } catch { /* a detail that cannot be built changes nothing */ }
    } else if (v === "bad" && existing) {
      // The count of ok reads starts again: the mark line comes off.
      await gh(`/repos/${ISSUES_REPO}/issues/${existing}`, token, { method: "PATCH", body: JSON.stringify({ body: withoutClearingMark(bodyOf(a.title)) }) });
    } else if (v === "good" && existing && a.closeAfterTwoOk && !marked(a.title)) {
      // The first ok read: marked, not closed (one subrequest, as a close).
      const r = await gh(`/repos/${ISSUES_REPO}/issues/${existing}`, token, { method: "PATCH", body: JSON.stringify({ body: withClearingMark(bodyOf(a.title), now) }) });
      if (r.ok) clearing.push(a.title);
    } else if (v === "good" && existing) {
      // One subrequest per close, not two: a Cloudflare invocation may make 50,
      // and a worst-case run closes every alarm at once. The close itself is
      // the recovery record (its timestamp is when the Worker saw it clear).
      const r = await gh(`/repos/${ISSUES_REPO}/issues/${existing}`, token, {
        method: "PATCH",
        body: JSON.stringify({ state: "closed" }),
      });
      if (r.ok) closed.push(a.title);
    }
  }
  return { opened, closed, bad, deferred, clearing, reopened, commented };
}

// Production DOWN. The api check (GET /health) already failed twice 20 s apart
// inside observe(); two more reads 45 s apart must fail too before anything
// opens, so the whole window (~110 s) outlasts a deploy's 60-90 s no-container
// gap. Title matches heartbeat.yml's exactly, and this Worker opens AND closes
// it: heartbeat.yml ran every 4-7 h in practice (measured 2026-10-02), which
// is how long an outage could go unpaged.
export const DOWN_TITLE = "Scheduled check needs review: availability";
export async function syncOutage(env, { apiFailed, detail = "", sleep = (ms) => new Promise((r) => setTimeout(r, ms)), confirmDelayMs = 45000, healthRead, openList = null } = {}) {
  const token = env.GITHUB_ISSUES_TOKEN;
  if (!token) return { action: "none", error: "no GITHUB_ISSUES_TOKEN" };
  const prod = probeTarget(env.PROD);
  const read = healthRead || (async () => { try { return (await grab(`${prod}/health`, {}, 15000)).ok; } catch { return false; } });
  let down = false;
  if (apiFailed) {
    down = true;
    for (let i = 0; i < 2 && down; i++) { await sleep(confirmDelayMs); if (await read()) down = false; }
  }
  let open = openList;
  if (!open) { try { open = await openIssues(token, env); } catch (e) { return { action: "none", error: String(e?.message || e).slice(0, 100) }; } }
  const existing = open.get(DOWN_TITLE);
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  if (down && !existing) {
    const closedList = open.closedList !== undefined ? open.closedList : await recentlyClosed(token, env);
    try { open.closedList = closedList; } catch { /* a frozen list is read again */ }
    const fresh = typeof open.fresh === "function" ? open.fresh : freshOpenIssues(token, env, open.readAt);
    try { open.fresh = fresh; } catch { /* a frozen list reads again */ }
    const r = await openOrReopen(token, DOWN_TITLE, now, closedList, fresh);
    try { console.log(JSON.stringify({ alarm: DOWN_TITLE, opened: r.ok && !r.commented, ...(r.reopened ? { reopened: r.reopened } : {}), ...(r.commented ? { commented: r.commented } : {}), detail: String(detail || "no detail").slice(0, 200) })); } catch { /* logging changes nothing */ }
    return { action: r.ok ? (r.commented ? "commented" : r.reopened ? "reopened" : "opened") : "open-failed" };
  }
  if (!apiFailed && existing) {
    const r = await gh(`/repos/${ISSUES_REPO}/issues/${existing}`, token, { method: "PATCH", body: JSON.stringify({ state: "closed" }) });
    return { action: r.ok ? "closed" : "close-failed" };
  }
  return { action: "none", down };
}

// The credential this Worker presents to /api/status/probe, and the one /run
// and /verify accept. STATUS_PROBE_TOKEN is the narrow token that opens that
// endpoint and nothing else; the root operator token is never read here.
export const probeToken = (env) => env.STATUS_PROBE_TOKEN || "";

// Constant-time compare for the manual-trigger token (Workers have no
// node:crypto timingSafeEqual by default): XOR every character, no early exit.
export function tokenEquals(got, want) {
  const a = String(got || "");
  const b = String(want || "");
  if (!b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// `timing` exists for the tests (no real 20 s / 30 s pauses); the scheduler and
// /run pass nothing.
export async function run(env, timing = {}) {
  const prod = probeTarget(env.PROD);
  const token = probeToken(env);
  if (!token) {
    // Fail loudly in the log rather than posting unauthenticated: a silent skip
    // is exactly what let a different alarm sit dead for months.
    console.error("status-probe: STATUS_PROBE_TOKEN is not set, refusing to probe");
    return { ok: false, error: "no probe token" };
  }
  // The paid-call challenge takes the same narrow token; the server honors
  // only STATUS_PROBE_TOKEN there.
  const { components, fails, paidCall, paywall } = await observe(prod, {
    paidCallToken: env.STATUS_PROBE_TOKEN || "",
    ...(timing.sleep ? { sleep: timing.sleep, retryDelayMs: 0 } : {}),
  });
  // When production is unreachable this POST cannot land either. That absence
  // is the evidence: /status renders a missing observation as a gap, never as
  // uptime, so there is nothing to fake here.
  const recorded = await record(prod, token, components, "https://github.com/MikeyPetrillo/Agent402/tree/main/workers/status-probe")
    .catch(() => false);
  // One open-issues read serves both the outage and the alarm reconcile.
  let openList = null;
  if (env.GITHUB_ISSUES_TOKEN) { try { openList = await openIssues(env.GITHUB_ISSUES_TOKEN, env); } catch { openList = null; } }
  const apiFailed = fails.some((f) => f.startsWith("api("));
  const outage = await syncOutage(env, { apiFailed, detail: fails.join(" "), openList, ...(timing.sleep ? { sleep: timing.sleep, confirmDelayMs: 0 } : {}) })
    .catch((e) => ({ action: "none", error: String(e?.message || e).slice(0, 100) }));
  // Independent of the probe result: the balance and reachability alarms are
  // healthy-path work too, and their only other observer runs every few hours.
  const catchUp = env.GITHUB_ISSUES_TOKEN ? await readCatchUp(env.GITHUB_ISSUES_TOKEN) : null;
  // The optional push channel (src/push-alert.js): off unless ALERT_WEBHOOK_URL
  // is set. Its one POST comes out of the issue-write budget, so the worst
  // run makes no more subrequests with it on.
  const pushUrl = pushAlertUrl(env.ALERT_WEBHOOK_URL);
  const alarms = await syncAlarms(env, { openList, probe: { paywallObserved: paywall?.observed === true, catchUp }, ...(pushUrl ? { maxWrites: MAX_ISSUE_WRITES - 1 } : {}), ...(timing.sleep ? { sleep: timing.sleep, confirmDelayMs: 0 } : {}) })
    .catch((e) => ({ opened: [], closed: [], bad: [], error: String(e?.message || e).slice(0, 100) }));
  const events = pushUrl ? pushEvents({ outage, alarms, downTitle: DOWN_TITLE }) : [];
  const push = events.length ? await sendPushAlert(pushUrl, events, { repo: ISSUES_REPO }) : null;
  const alarmLine = alarms.error
    ? `alarms skipped (${alarms.error})`
    : `alarms bad=[${alarms.bad.join(" ")}] opened=[${alarms.opened.join(" ")}]${alarms.commented?.length ? ` commented=[${alarms.commented.join(" ")}]` : ""} closed=[${alarms.closed.join(" ")}]${alarms.deferred?.length ? ` deferred=[${alarms.deferred.join(" ")}]` : ""}`;
  // A skipped paid-call is logged every time: the component simply ages on
  // /status, so this line is where the reason is readable.
  const paidLine = paidCall?.observed ? "paid-call observed" : `paid-call NOT observed (${paidCall?.reason || "check off"})`;
  const outageLine = outage.error ? `outage skipped (${outage.error})` : `outage ${outage.action}`;
  const paywallLine = paywall?.observed === false ? ` | paywall NOT observed (${paywall.reason})` : "";
  // An unreadable run list neither pages nor closes, so it is logged every time.
  const catchUpLine = catchUp?.error ? ` | scheduled-runs NOT read (${catchUp.error})` : "";
  // The push's result by status only, never its address.
  const pushLine = push ? ` | push ${push.sent ? "sent" : `NOT sent (${push.error || push.status})`} events=${push.events}` : "";
  console.log(`status-probe: ${fails.length ? `FAILS ${fails.join(" ")}` : "all healthy"} | ${paidLine}${paywallLine}${catchUpLine} | recorded=${recorded} | ${alarmLine} | ${outageLine}${pushLine}`);
  return { ok: true, recorded, fails, components, paidCall, paywall, catchUp, alarms, outage, ...(push ? { push } : {}) };
}

export default {
  // Cloudflare's scheduler. Independent of GitHub Actions by design.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(run(env));
  },
  // Manual trigger for verifying a deploy. Token-gated so this Worker cannot be
  // used by anyone else to generate observations.
  //
  // POST /verify proves the ALARM CREDENTIAL end to end, which "armed" does not:
  // while every condition is healthy the write path is never exercised, so a
  // token with the wrong scope stays invisible until the first real alarm - and
  // then fails silently, which is the one failure an alarm must not have. It
  // reads the open issues (proves the token is valid and repo-scoped) and then
  // PATCHes an existing issue with the state it already has, which requires
  // Issues:write and changes nothing a human would see.
  async fetch(request, env) {
    const url = new URL(request.url);
    // Unauthenticated identity. BUILD_SHA is injected at deploy time
    // (--var BUILD_SHA:<sha>) so a drift check can ask the RUNNING Worker what
    // it is, rather than assuming a merge reached it. Nothing had ever deployed
    // this Worker automatically: on 2026-08-30 the live code was from 07-29,
    // with three merged commits sitting undeployed behind it.
    if (url.pathname === "/" || url.pathname === "/version") {
      return Response.json({
        worker: "agent402-status-probe",
        build: env.BUILD_SHA || "unknown",
        usage: "POST /run with X-Operator-Token to trigger manually",
      });
    }
    if (url.pathname === "/verify") {
      const want = probeToken(env);
      if (!want || !tokenEquals(request.headers.get("X-Operator-Token"), want)) return new Response("unauthorized\n", { status: 401 });
      const token = env.GITHUB_ISSUES_TOKEN;
      if (!token) return Response.json({ ok: false, error: "no GITHUB_ISSUES_TOKEN" });
      const out = { canRead: false, canWrite: false, openIssues: null, note: null };
      try {
        const r = await gh(`/repos/${ISSUES_REPO}/issues?state=open&per_page=100`, token);
        out.canRead = r.ok;
        if (!r.ok) { out.note = `read failed (${r.status}) - token invalid, expired, or not scoped to this repository`; return Response.json(out); }
        const rows = (await r.json()).filter((x) => x && !x.pull_request);
        out.openIssues = rows.length;
        if (!rows.length) { out.note = "no open issue to write-probe against; read works"; return Response.json(out); }
        // No-op write: set the state it already has. Needs Issues:write, edits nothing.
        const w = await gh(`/repos/${ISSUES_REPO}/issues/${rows[0].number}`, token, {
          method: "PATCH", body: JSON.stringify({ state: "open" }),
        });
        out.canWrite = w.ok;
        out.note = w.ok
          ? "read and write both confirmed - alarms can open and close issues"
          : `write refused (${w.status}) - the token is probably Issues: Read-only`;
      } catch (e) { out.note = `error: ${String(e?.message || e).slice(0, 100)}`; }
      return Response.json(out);
    }
    if (url.pathname !== "/run") return new Response("status-probe: POST /run with X-Operator-Token to trigger manually\n", { status: 200 });
    const want = probeToken(env);
    if (!want || !tokenEquals(request.headers.get("X-Operator-Token"), want)) {
      return new Response("unauthorized\n", { status: 401 });
    }
    const out = await run(env);
    return new Response(JSON.stringify(out, null, 2), { headers: { "Content-Type": "application/json" } });
  },
};
