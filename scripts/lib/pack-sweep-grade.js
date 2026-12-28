// How the skill-pack sweep (scripts/test-pack-examples.js) grades one pack's
// answer to its own published example. Kept here so the rule is driven
// offline with stub tools and a stub upstream (scripts/test-upstream-outage.js).
//
// A step whose source refused (or whose allowance this server spent) answers
// a fixed sentence (us-macro-series' BLS sentences). It is excused by the SAME
// rule the shared lib states (sourceAllowanceVerdict, scripts/lib/upstream-outage.js):
// the step's tool declares the source's host and the runner's own direct read
// of that host is refused too. A step so excused is reported and named; a pack
// whose every step is so excused is reported "blocked by upstream, not ours"
// and named; the same failure while the runner's read succeeds is ours and fails.
//
// A step whose tool declares sources the runner reads for itself
// (declaredSourceVerdict) is graded by that read alone: its words never
// decide, so the same source state gets the same verdict in every pack that
// runs the step. A step whose tool declares no host at all is never excused.
// Every other step keeps the sweep's wording rules (a missing key on the
// keyless boot, a transport failure): no runner read exists for its source.
//
// The runner reads a source after the step, and a source that failed the
// server can answer the runner by then (a flap). So a failed step the
// runner's read does not excuse is also read against the server's own record
// of that call (serverLogStepVerdict, scripts/lib/upstream-outage.js): when
// the sweep gives judge() the call's window and the server's failure log
// holds the step's upstream failure inside it (a host the step's tool names
// and the pack declares, an upstream-class failure, a keyless GET of the
// request the tool builds), that step of THAT answer is excused and the log
// line names the server log as the evidence. Nothing is remembered across
// answers: the next answer's step is read against its own window.
//
// A step whose answer is our own limit passing on a source we chose ("A
// source this tool reads did not answer within our N s limit") is not excused
// by that record alone, which is of our own abort: the runner reads the very
// request recorded, held to the same limit, and the step is excused only when
// that read fails or times out too.
//
// A step whose tool declares a DNS source (`upstreamDns`, dnsSourceVerdict)
// is graded by the runner's own read of the same query through the same
// resolvers, made when the step is judged: excused, and named, only when the
// step's answer is a resolver failure and that read fails on every resolver
// too. Its words decide nothing else: any other failure of such a tool is
// ours. Each failed step is read on its own (the query differs by input).
import { minOf } from "./spread-safe.js";
import { dnsSourceVerdict, declaresUpstreamDns, runnerDnsRead, sourceAllowanceVerdict, declaredSourceVerdict, upstreamHostsForSlug, directReadAnswer, serverLogStepReadVerdict, packUpstreamHosts, upstreamFailureLogPath } from "./upstream-outage.js";

// A pack none of whose steps succeeded answers one error naming each step's
// (src/tools/skill-runner.js): its first step, the one the rest read from,
// is judged like any step. Only that first step is read out of the text.
const NO_STEP = /^No step in the "[^"]+" pack succeeded, so there is nothing to return\.(?: Nothing was charged\.)? ([a-z0-9-]+): ([^]*)$/;

/** The first step { slug, error } of a pack's no-step answer, else null. */
export function firstStepOf(why, toolSlugs) {
  const m = NO_STEP.exec(String(why || ""));
  if (!m) return null;
  const ends = (toolSlugs || []).map((t) => m[2].indexOf(`; ${t}: `)).filter((i) => i >= 0);
  return { slug: m[1], error: ends.length ? m[2].slice(0, minOf(ends)) : m[2] };
}

/**
 * A grader for one sweep run. `read` is the runner's direct read (one read of
 * each source URL a run, kept for every step); `root` is the tree whose
 * src/tools/ declares each tool's hosts; `log` takes the evidence lines.
 */
export function createPackGrader({ read = directReadAnswer, readWithin, resolveDns = runnerDnsRead, root, log = console.log } = {}) {
  const reads = new Map();
  const memoRead = (url) => { if (!reads.has(url)) reads.set(url, read(url)); return reads.get(url); };
  const excused = new Set();
  const keyOf = (s) => `${s.slug}\n${s.error}`;
  // slug -> true (excused) / false (ours): the declared-source verdict, read once a run.
  const decided = new Map();
  // step key -> true (excused) / false (ours): a DNS-sourced step's verdict.
  const dnsDecided = new Map();
  const hasDns = (slug) => declaresUpstreamDns(slug, ...(root ? [root] : []));
  const opts = root ? { root } : {};
  const hasHost = (slug) => upstreamHostsForSlug(slug, ...(root ? [root] : [])).size > 0;
  // answer -> keys of its steps the server's failure log excuses (that answer only).
  const loggedFor = new WeakMap();
  const logExcused = (s, json) => Boolean(json && loggedFor.get(json)?.has(keyOf(s)));

  /** Read the source for each failed step that answered a source's fixed
   *  sentence, and note the steps the verdict excuses. With `window`
   *  ({ pack, t0, t1, logPath }: the call that gave `json`), a failed step the
   *  runner's read does not excuse is read against the server's failure log. */
  async function judge(json, toolSlugs, window = null) {
    const first = json?.steps ? null : firstStepOf(json?.error, toolSlugs);
    for (const s of json?.steps || (first ? [first] : [])) {
      if (s.ok) continue;
      if (hasDns(s.slug)) {
        if (!dnsDecided.has(keyOf(s))) {
          const d = await dnsSourceVerdict({ slug: s.slug, error: s.error, resolve: resolveDns, ...opts });
          dnsDecided.set(keyOf(s), d?.verdict === "upstream");
          log(d?.verdict === "upstream" ? `report - ${s.slug}: DNS source failure excused: ${d.evidence}` : `         ${s.slug}: DNS source failure not excused: ${d?.reason}`);
        }
        continue;
      }
      if (!excused.has(keyOf(s)) && !decided.has(s.slug)) {
        const d = await declaredSourceVerdict({ slug: s.slug, error: s.error, read: memoRead, ...(readWithin ? { readWithin } : {}), ...opts });
        if (d) {
          decided.set(s.slug, d.verdict === "upstream");
          log(d.verdict === "upstream" ? `report - ${s.slug}: source refused excused: ${d.evidence}` : `         ${s.slug}: source refusal not excused: ${d.reason}`);
        } else {
          const v = await sourceAllowanceVerdict({ slug: s.slug, error: s.error, read: memoRead, ...opts });
          if (v?.verdict === "upstream") { excused.add(keyOf(s)); log(`report - ${s.slug}: spent allowance excused: ${v.evidence}`); }
          else if (v) log(`         ${s.slug}: spent allowance not excused: ${v.reason}`);
        }
      }
      if (!window || sourceBlocked(s, json)) continue;
      // A no-step answer's first step carries its status in the answer's fields.
      const statusCode = s.statusCode ?? json?.failedSteps?.find?.((f) => f?.slug === s.slug)?.statusCode;
      const packHosts = window.pack ? packUpstreamHosts(window.pack, ...(root ? [root] : [])) : null;
      const lv = await serverLogStepReadVerdict({ ...(readWithin ? { readWithin } : {}), slug: s.slug, statusCode, error: s.error, packHosts, t0: window.t0, t1: window.t1, logPath: window.logPath || upstreamFailureLogPath(), ...opts });
      if (lv?.verdict === "upstream") {
        if (!loggedFor.has(json)) loggedFor.set(json, new Set());
        loggedFor.get(json).add(keyOf(s));
        log(`report - ${s.slug}: upstream failure excused: ${lv.evidence}`);
      } else if (lv && !lv.reason.startsWith("server log not read:")) log(`         ${s.slug}: upstream failure not excused: ${lv.reason}`);
    }
  }
  /** A failed step the source refuses the runner too, or (for that answer)
   *  whose upstream failure the server's own log holds (judged above). */
  const sourceBlocked = (s, json) => dnsDecided.get(keyOf(s)) === true || decided.get(s.slug) === true || excused.has(keyOf(s)) || logExcused(s, json);
  /** A failed step that is not ours: decided by the declared source's read
   *  where there is one, never for a tool with no host, else a not-ours error
   *  or a source-blocked step. */
  const stepNotOurs = (s, notOurs, json) => {
    if (logExcused(s, json)) return true;
    // A DNS-sourced step: only the runner's read of its query excuses it.
    if (hasDns(s.slug)) return dnsDecided.get(keyOf(s)) === true;
    if (decided.has(s.slug)) return decided.get(s.slug);
    if (!hasHost(s.slug)) return false;
    return notOurs.test(String(s.error || "")) || sourceBlocked(s, json);
  };

  /** True when the answer has no step outside `expectedMisses` that is ours to fail. */
  const isClean = ({ status, json, expectedMisses = [], notOurs }) => status === 200 && !(json?.steps || []).some(
    (s) => !s.ok && !expectedMisses.includes(s.slug) && !stepNotOurs(s, notOurs, json)
  );

  /**
   * Grade one pack's (judged) answer. Returns { lines, reported, failed }:
   * each line is printed as is, `reported` counts the report-only lines and
   * `failed` is true when the pack fails the sweep.
   */
  function grade({ slug, status, json, toolSlugs, expectedMisses = [], notOurs }) {
    const lines = [];
    let reported = 0;
    if (status !== 200) {
      const why = String(json?.error || "");
      const f = firstStepOf(why, toolSlugs);
      // A no-step answer is its first step's: graded by the step rule above.
      if (f ? !sourceBlocked(f, json) && stepNotOurs(f, notOurs, json) : notOurs.test(why)) return { lines: [`report - ${slug}: ${status} upstream/key, not ours`], reported: 1, failed: false };
      if (f && sourceBlocked(f, json)) return { lines: [`report - ${slug}: blocked by upstream, not ours (no step ran; ${f.slug}: ${logExcused(f, json) ? "the server log holds its source failing during the call" : "its source refuses the runner's direct read too"})`], reported: 1, failed: false };
      return { lines: [`FAIL - ${slug}: HTTP ${status} on its OWN published example - ${why.slice(0, 160)}`], reported: 0, failed: true };
    }
    const steps = json?.steps || [];
    // A step can only be judged on its own merits if what it depends on ran.
    // When an earlier step was blocked by a missing key or an upstream, the
    // steps downstream of it fail for that reason and not for ours.
    const allowed = new Set(expectedMisses);
    const upstream = steps.filter((s) => !s.ok && stepNotOurs(s, notOurs, json));
    const bad = steps.filter((s) => !s.ok && !allowed.has(s.slug) && !stepNotOurs(s, notOurs, json));
    if (upstream.length) { lines.push(`report - ${slug}: ${upstream.length} step(s) blocked by a key/upstream, not ours: ${upstream.map((s) => s.slug).join(", ")}`); reported++; }
    if (bad.length && upstream.length) {
      lines.push(`report - ${slug}: ${bad.length} step(s) downstream of an upstream/key failure`);
      return { lines, reported: reported + 1, failed: false };
    }
    if (bad.length) {
      lines.push(`FAIL - ${slug}: ${bad.length} step(s) fail on its OWN published example:`);
      for (const s of bad) lines.push(`         ${s.slug}: ${String(s.error || "").slice(0, 140)}`);
      return { lines, reported, failed: true };
    }
    if (!steps.some((s) => s.ok)) {
      // A pack whose every step is excused is not a working pack, unless every
      // failed step is one the source refuses the runner too: then it is the
      // source's, reported and named, never passed.
      const failedSteps = steps.filter((s) => !s.ok);
      if (failedSteps.length && failedSteps.every((s) => sourceBlocked(s, json))) {
        lines.push(`report - ${slug}: blocked by upstream, not ours (every step: ${failedSteps.map((s) => s.slug).join(", ")})`);
        return { lines, reported: reported + 1, failed: false };
      }
      lines.push(`FAIL - ${slug}: no step succeeded on its own example`);
      return { lines, reported, failed: true };
    }
    lines.push(`ok - ${slug}: ${json.summary}`);
    return { lines, reported, failed: false };
  }

  return { judge, isClean, grade, stepNotOurs, sourceBlocked };
}
