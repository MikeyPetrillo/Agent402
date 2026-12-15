// Offline unit test for the /status probe store and its aggregation.
//
// The properties worth pinning are the honesty ones. A status page is easy to
// make look good by accident: count an unmeasured day as green, report 100%
// from two samples, or call a component "operational" on the strength of an
// observation from yesterday. Each of those is asserted against here.
//
// Run: node scripts/test-status-store.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "a402-status-"));
process.env.STATUS_DB_PATH = join(dir, "status.db");

const {
  recordProbe, recordProbes, probeRows, latestByComponent, totalObservations, earliestObservation,
  uptimeFrom, dailyFrom, incidentsFrom, stateFrom, _resetForTest,
} = await import("../src/status-store.js");

let pass = 0, fail = 0;
const check = (name, cond) => {
  if (cond) { pass++; console.log(`ok - ${name}`); }
  else { fail++; console.error(`FAIL - ${name}`); }
};

const DAY = 86400000;
const NOW = Date.UTC(2026, 6, 25, 12, 0, 0); // 2026-07-25T12:00:00Z

// ── Pure aggregation ─────────────────────────────────────────────────────────
{
  const u = uptimeFrom([{ ok: 1 }, { ok: 1 }, { ok: 0 }, { ok: 1 }]);
  check("uptime counts up/down and percentage", u.observed === 4 && u.up === 3 && u.down === 1 && Math.abs(u.pct - 75) < 1e-9);
  check("uptime over nothing is null, never 100", uptimeFrom([]).pct === null);
}

// A day we never probed must not render as uptime.
{
  const rows = [{ ts: NOW - 1 * DAY, ok: 1 }, { ts: NOW - 1 * DAY + 1000, ok: 1 }];
  const d = dailyFrom(rows, { days: 4, nowMs: NOW });
  check("daily returns one bucket per requested day", d.length === 4);
  const measured = d.find((x) => x.observed > 0);
  const unmeasured = d.filter((x) => x.observed === 0);
  check("a measured day reports 100% from 2 observations", measured.pct === 100 && measured.observed === 2);
  check("unmeasured days are pct null, NOT 100", unmeasured.length === 3 && unmeasured.every((x) => x.pct === null));
  check("every bucket carries its observation count (denominator visible)", d.every((x) => typeof x.observed === "number"));
}

{
  const rows = [{ ts: NOW - 2000, ok: 1 }, { ts: NOW - 1000, ok: 0 }];
  const d = dailyFrom(rows, { days: 1, nowMs: NOW });
  check("a day with one failure is not 100%", d[0].pct === 50 && d[0].down === 1);
}

// ── Incidents ────────────────────────────────────────────────────────────────
{
  const rows = [
    { ts: NOW - 10 * 3600_000, ok: 1 },
    { ts: NOW - 9 * 3600_000, ok: 0, detail: "/health" },
    { ts: NOW - 9 * 3600_000 + 900_000, ok: 0 },
    { ts: NOW - 8 * 3600_000, ok: 1 },
    { ts: NOW - 1 * 3600_000, ok: 0, detail: "mcp" },
  ];
  const inc = incidentsFrom(rows);
  check("consecutive failures collapse into one incident", inc.length === 2);
  check("incidents are newest first", inc[0].startedAt > inc[1].startedAt);
  check("a grouped incident counts its probes and duration", inc[1].probes === 2 && inc[1].durationMs === 900_000);
  check("a lone failed probe still counts as an incident", inc[0].probes === 1);
  check("incident keeps the failure detail", inc[1].detail === "/health");
  check("all-ok history yields no incidents", incidentsFrom([{ ts: 1, ok: 1 }, { ts: 2, ok: 1 }]).length === 0);
}

// Failures far apart are separate incidents, not one long one.
{
  const rows = [{ ts: NOW - 20 * 3600_000, ok: 0 }, { ts: NOW - 2 * 3600_000, ok: 0 }];
  check("failures separated by more than the gap are distinct incidents", incidentsFrom(rows).length === 2);
}

// ── Current state ────────────────────────────────────────────────────────────
{
  check("no observation ever is 'unknown'", stateFrom(null, { nowMs: NOW }).state === "unknown");
  check("a fresh ok observation is operational", stateFrom({ ts: NOW - 60_000, ok: 1 }, { nowMs: NOW }).state === "operational");
  check("a fresh failed observation is an outage", stateFrom({ ts: NOW - 60_000, ok: 0 }, { nowMs: NOW }).state === "outage");
  const stale = stateFrom({ ts: NOW - 6 * 3600_000, ok: 1 }, { nowMs: NOW });
  check("a STALE ok observation is 'unknown', not 'operational'", stale.state === "unknown" && /recent/.test(stale.reason));
}

// ── Persistence ──────────────────────────────────────────────────────────────
{
  recordProbe({ ts: NOW - 3000, source: "heartbeat", component: "api", ok: true });
  recordProbe({ ts: NOW - 2000, source: "heartbeat", component: "api", ok: false, detail: "/health", url: "https://example.test/run/1" });
  check("rows persist and read back in time order", probeRows("api", 0).length === 2 && probeRows("api", 0)[0].ts < probeRows("api", 0)[1].ts);

  // Idempotency is what makes re-running the backfill safe.
  const before = totalObservations();
  recordProbe({ ts: NOW - 3000, source: "heartbeat", component: "api", ok: true });
  check("duplicate (source, component, ts) is ignored", totalObservations() === before);

  const written = recordProbes([
    { ts: NOW - 5000, source: "backfill", component: "api", ok: true },
    { ts: NOW - 4000, source: "backfill", component: "api", ok: true },
    { ts: NOW - 5000, source: "backfill", component: "api", ok: true }, // dup within the batch
  ]);
  check("batch insert reports only genuinely new rows", written === 2);

  check("earliest observation is the oldest ts", earliestObservation() === NOW - 5000);
  check("sinceMs filter excludes older rows", probeRows("api", NOW - 2500).length === 1);

  recordProbe({ ts: NOW - 1000, source: "heartbeat", component: "mcp", ok: true });
  const latest = latestByComponent();
  check("latestByComponent returns one row per component", latest.length === 2 && latest.some((r) => r.component === "mcp"));
  const api = latest.find((r) => r.component === "api");
  check("latest row is the newest for that component", api.ts === NOW - 2000 && api.ok === 0);
  check("failure detail round-trips through storage", api.detail === "/health");
}

// ── Per-component staleness (src/status.js) ──────────────────────────────────
// The paid canary runs once a day. Judging it by the heartbeat's 45-minute
// threshold would leave settlement reading "unknown" for 23 hours out of 24 and
// drag the whole page to "degraded" — a cadence mismatch dressed up as an
// incident. Each component carries the threshold that matches its observer.
{
  const { COMPONENTS } = await import("../src/status.js");
  const byKey = Object.fromEntries(COMPONENTS.map((c) => [c.key, c]));
  check("every component declares a staleness threshold", COMPONENTS.every((c) => Number.isFinite(c.staleAfterMs)));
  check("heartbeat-fed components use a ~45 min threshold", byKey.api.staleAfterMs === 45 * 60_000);
  check("the daily canary component tolerates over 24h", byKey.settlement.staleAfterMs > 24 * 3600_000);

  const dayOld = { ts: NOW - 20 * 3600_000, ok: 1 };
  check("a 20h-old canary result is still operational under its own threshold",
    stateFrom(dayOld, { nowMs: NOW, staleAfterMs: byKey.settlement.staleAfterMs }).state === "operational");
  check("the same 20h-old result WOULD be unknown under the heartbeat threshold",
    stateFrom(dayOld, { nowMs: NOW, staleAfterMs: byKey.api.staleAfterMs }).state === "unknown");
  check("a canary result older than its threshold is still unknown",
    stateFrom({ ts: NOW - 30 * 3600_000, ok: 1 }, { nowMs: NOW, staleAfterMs: byKey.settlement.staleAfterMs }).state === "unknown");
}

// ── Overall rollup (src/status.js) ───────────────────────────────────────────
{
  const { overallState } = await import("../src/status.js");
  // Rollup is key-aware: only core serving components can force overall outage.
  const c = (key, state, observed = 10) => ({ key, observed, current: { state } });
  check("all operational rolls up to operational", overallState([c("api", "operational"), c("settlement", "operational")]) === "operational");
  check("a core outage dominates everything else", overallState([c("api", "outage"), c("settlement", "operational")]) === "outage");
  check("settlement-only outage rolls up to degraded (not Active outage)", overallState([c("api", "operational"), c("settlement", "outage")]) === "degraded");
  check("rails-only outage rolls up to degraded", overallState([c("mcp", "operational"), c("rails", "outage")]) === "degraded");
  check("a mix of fresh and stale is degraded", overallState([c("api", "operational"), c("settlement", "unknown")]) === "degraded");
  check("ALL stale is 'unknown', not 'degraded' (we don't know, vs we know it's bad)", overallState([c("api", "unknown"), c("settlement", "unknown")]) === "unknown");
  check("never-observed components do not vote", overallState([c("api", "operational"), c("settlement", "outage", 0)]) === "operational");
  check("nothing observed at all is unknown", overallState([c("api", "unknown", 0)]) === "unknown");

  // railComponents (per-chain: rail_monad, rail_stellar, ...) — added
  // 2026-08-17. Before this, a rail dropping out of the live 402 accepts was
  // correctly recorded and shown as "Outage" on its own card, but never
  // moved `overall` off "operational" — the paid canary could name a dead
  // rail and the headline would still read "All systems operational".
  const core = [c("api", "operational"), c("catalog", "operational"), c("mcp", "operational"), c("paywall", "operational"), c("paid-call", "operational")];
  check("a single rail outage rolls the headline up to degraded",
    overallState(core, [c("rail_monad", "outage")]) === "degraded");
  check("a rail outage never forces Active outage, even with several core components fresh",
    overallState(core, [c("rail_monad", "outage"), c("rail_stellar", "unknown")]) === "degraded");
  check("a core outage still wins over a healthy rail set",
    overallState([c("api", "outage"), c("catalog", "operational")], [c("rail_monad", "operational")]) === "outage");
  check("all rails operational plus all core operational is operational",
    overallState(core, [c("rail_monad", "operational"), c("rail_base", "operational")]) === "operational");
  check("a never-observed rail does not vote",
    overallState(core, [c("rail_monad", "outage", 0)]) === "operational");
  check("core all-unknown but a rail has a real outage is degraded, not unknown",
    overallState([c("api", "unknown")], [c("rail_monad", "outage")]) === "degraded");
  check("core all-unknown and rails all-unknown too is unknown",
    overallState([c("api", "unknown")], [c("rail_monad", "unknown")]) === "unknown");
  check("no core components at all, one bad rail, is degraded",
    overallState([], [c("rail_monad", "outage")]) === "degraded");
  check("omitting railComponents entirely keeps old behavior (backward compatible)",
    overallState([c("api", "operational")]) === "operational");
}

// ---- paid-call is judged per observer, not newest-row-wins (2026-09-28) ----
// The two observers of paid-call walk DIFFERENT proof-of-work challenges: the
// GitHub heartbeat walks the one a buyer is issued, the Cloudflare Worker a
// low-difficulty probe challenge with its own token and verify branch. With
// newest-row-wins, the Worker's "ok" every 5 minutes overwrote a failure only
// the buyer's path had, so /status read operational while the heartbeat was
// failing. A failure from either observer must stand until THAT observer sees
// the path work again or its own reading goes stale.
{
  const { stateFromSources, latestBySource } = await import("../src/status-store.js");
  const { COMPONENTS, PAID_CALL_SOURCES, statusSnapshot } = await import("../src/status.js");
  const HB = PAID_CALL_SOURCES.heartbeat, CF = PAID_CALL_SOURCES.worker;
  const paid = COMPONENTS.find((c) => c.key === "paid-call");
  const opts = { nowMs: NOW, staleAfterMs: paid.staleAfterMs, sourceStaleAfterMs: paid.sourceStaleAfterMs };
  const row = (source, agoMs, ok, detail = null) => ({ source, ts: NOW - agoMs, ok: ok ? 1 : 0, detail });

  check("paid-call is judged per source", paid.perSource === true);
  const hbFailWorkerOk = stateFromSources([row(HB, 60_000, false, "pow-paid-call"), row(CF, 1000, true)], opts);
  check("a heartbeat failure is NOT cleared by a newer Worker success", hbFailWorkerOk.state === "outage");
  check("the outage names the observer that saw it and its detail", hbFailWorkerOk.source === HB && hbFailWorkerOk.detail === "pow-paid-call");
  check("each observer's own reading is published beside the verdict",
    hbFailWorkerOk.sources.length === 2 && hbFailWorkerOk.sources.some((s) => s.source === CF && s.state === "operational"));
  check("a Worker failure is NOT cleared by a newer heartbeat success",
    stateFromSources([row(CF, 60_000, false), row(HB, 1000, true)], opts).state === "outage");
  check("a 2h-old heartbeat failure still stands against a 1-minute-old Worker success (heartbeat bound is 3h)",
    stateFromSources([row(HB, 2 * 3600_000, false), row(CF, 60_000, true)], opts).state === "outage");
  check("a heartbeat failure past its own bound no longer votes; the fresh Worker decides",
    stateFromSources([row(HB, 4 * 3600_000, false), row(CF, 60_000, true)], opts).state === "operational");
  check("a Worker failure ages out on the Worker's cadence (45 min), not the heartbeat's 3h",
    stateFromSources([row(CF, 50 * 60_000, false), row(HB, 2 * 3600_000, true)], opts).state === "operational");
  check("both observers operational is operational", stateFromSources([row(HB, 3600_000, true), row(CF, 60_000, true)], opts).state === "operational");
  check("every reading stale is unknown, not operational",
    stateFromSources([row(HB, 4 * 3600_000, true), row(CF, 50 * 60_000, true)], opts).state === "unknown");
  check("never observed is unknown", stateFromSources([], opts).state === "unknown");
  check("an observer with no bound of its own falls back to the component's",
    stateFromSources([row("backfill", 2 * 3600_000, false)], opts).state === "outage");

  // End to end through the store and the snapshot /api/status serves.
  recordProbe({ ts: NOW - 60_000, source: HB, component: "paid-call", ok: false, detail: "pow-paid-call" });
  recordProbe({ ts: NOW - 1000, source: CF, component: "paid-call", ok: true });
  check("latestBySource returns one row per observer", latestBySource("paid-call").length === 2);
  let snap = statusSnapshot({ baseUrl: "https://example.test", nowMs: NOW });
  const pc = () => snap.components.find((c) => c.key === "paid-call");
  check("the snapshot does not read paid-call operational over a live heartbeat failure", pc().current.state === "outage");
  // The heartbeat recovering on its OWN path is what clears it.
  recordProbe({ ts: NOW - 500, source: HB, component: "paid-call", ok: true });
  snap = statusSnapshot({ baseUrl: "https://example.test", nowMs: NOW });
  check("the heartbeat's own later success clears its failure", pc().current.state === "operational");

  // Scoped: every other component still reads newest-row-wins, because both
  // observers check the same thing there and a newer success IS recovery.
  recordProbe({ ts: NOW - 60_000, source: HB, component: "catalog", ok: false, detail: "catalog(1)" });
  recordProbe({ ts: NOW - 1000, source: CF, component: "catalog", ok: true });
  snap = statusSnapshot({ baseUrl: "https://example.test", nowMs: NOW });
  check("a component whose observers walk the same path still reads its newest row",
    snap.components.find((c) => c.key === "catalog").current.state === "operational");

  // The source names are the observers' own; a rename on either side would
  // silently drop that observer onto the component-wide bound.
  const { readFileSync } = await import("node:fs");
  const hbScript = readFileSync(new URL("./heartbeat-probe.sh", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../workers/status-probe/src/index.js", import.meta.url), "utf8");
  check(`the heartbeat records under "${HB}"`, hbScript.includes(`source:"${HB}"`));
  check(`the Worker records under "${CF}"`, worker.includes(`source: "${CF}"`));
}

// ---- stale readings at a fixed clock: the page follows its own rule ----
// Each bound tracks what feeds it: the Worker's 5-minute cron (45 min), the
// canary's one buy a day (26 h, so a 23-hour-old rail reading is current), the
// heartbeat (3 h). A component whose newest reading is past its bound reads
// unknown and the overall word is not operational; an observer of the paid
// call path that has gone quiet is listed as not current with its age.
{
  const { statusSnapshot, statusPage, observerLines, COMPONENTS, RAIL_COMPONENTS, PAID_CALL_SOURCES, overallState } = await import("../src/status.js");
  const T = Date.UTC(2026, 10, 10, 12, 0, 0);
  const MIN = 60_000, H = 3600_000;
  const HB = PAID_CALL_SOURCES.heartbeat, CF = PAID_CALL_SOURCES.worker;
  // A store where every component was last seen ok `age(key)` ago.
  const storeAt = (age, sourceAges = { [HB]: 30 * MIN, [CF]: 4 * MIN }) => ({
    probeRows: (key, since) => (T - age(key) >= since ? [{ ts: T - age(key), ok: 1 }] : []),
    probeCounts: () => ({ observed: 1, up: 1 }),
    latestByComponent: () => [...COMPONENTS, ...RAIL_COMPONENTS].map((c) => ({ component: c.key, ts: T - age(c.key), ok: 1, detail: null })),
    latestBySource: () => Object.entries(sourceAges).map(([source, a]) => ({ source, ts: T - a, ok: 1 })),
    earliestObservation: () => T - 40 * 86400000,
    totalObservations: () => 1000,
    statusPersistent: () => true,
  });
  const fresh = (key) => (/^rail_|^settlement$/.test(key) ? 23 * H : 4 * MIN);
  const view = (store) => statusSnapshot({ baseUrl: "https://example.test", nowMs: T, store });
  const of = (snap, key) => [...snap.components, ...snap.railComponents].find((c) => c.key === key);

  let snap = view(storeAt(fresh));
  check("every reading inside its bound: operational, a 23-hour-old canary rail reading included",
    snap.overall === "operational" && of(snap, "rail_base").current.state === "operational" && of(snap, "settlement").current.state === "operational");

  snap = view(storeAt((key) => (key === "rail_base" ? 27 * H : fresh(key))));
  check("a rail reading past the canary's daily bound reads unknown with its age, and the overall word is not operational",
    of(snap, "rail_base").current.state === "unknown" && of(snap, "rail_base").current.ageMs === 27 * H && snap.overall === "degraded");

  // A rail the latest paid canary run did not reach: its reading lags its
  // peers' newest by more than the bound, so it reads unknown on its own
  // card, with its age and the peers' age, and does not read operational.
  {
    const { RAIL_PEER_LAG_MS, staleLine: stale } = await import("../src/status.js");
    check("the peer lag bound is a few hours: past one canary run's spread, inside a day", RAIL_PEER_LAG_MS >= 2 * H && RAIL_PEER_LAG_MS <= 8 * H);
    const lagging = (key) => (key === "rail_celo" ? 23 * H : /^rail_/.test(key) ? 28 * MIN : fresh(key));
    snap = view(storeAt(lagging));
    const celo = of(snap, "rail_celo");
    check("a rail 23 h old beside peers proven 28 min ago reads unknown, behind its peers, with both ages",
      !!celo && celo.current.state === "unknown" && celo.current.reason === "behind its peers" && celo.current.ageMs === 23 * H && celo.current.peerAgeMs === 28 * MIN && celo.current.lastState === "operational");
    check("...its peers stay operational", of(snap, "rail_base").current.state === "operational");
    check("...the card says it was not in the latest canary run, with both ages",
      stale(celo) === '<p class="comp-b">Not in the latest paid canary run: last observed 23h ago, other rails 28m ago.</p>');
    check("...and the headline is not degraded by a measurement gap inside the daily bound", snap.overall === "operational");
    const html2 = statusPage("https://example.test", {}, snap);
    check("the page renders the lagging rail as Not measured, with its line", /<span class="comp-n">Celo<\/span>\s*<span class="comp-s unk">Not measured<\/span>/.test(html2) && html2.includes("Not in the latest paid canary run: last observed 23h ago, other rails 28m ago."));
    snap = view(storeAt((key) => (key === "rail_celo" ? 5 * H : /^rail_/.test(key) ? 28 * MIN : fresh(key))));
    check("control: a rail inside the bound behind its peers stays operational", of(snap, "rail_celo").current.state === "operational");
    snap = view(storeAt(fresh));
    check("control: rails all observed together stay operational however old inside the daily bound", RAIL_COMPONENTS.every((c) => of(snap, c.key).current.state === "operational"));
    snap = view(storeAt((key) => (key === "rail_celo" ? 27 * H : /^rail_/.test(key) ? 28 * MIN : fresh(key))));
    check("a rail past the daily bound keeps the stale reason and degrades the headline", of(snap, "rail_celo").current.reason === "no recent observation" && snap.overall === "degraded");
    // Stale never upgrades the headline: a rail whose last reading was an
    // outage (or degraded) still holds the headline at degraded when it lags.
    const { markRailsBehindPeers, overallState } = await import("../src/status.js");
    const core = [{ key: "api", observed: 1, current: { state: "operational" } }];
    for (const last of ["outage", "degraded"]) {
      const rails = markRailsBehindPeers([
        { key: "rail_celo", observed: 1, current: { state: last, ageMs: 8 * H } },
        { key: "rail_base", observed: 1, current: { state: "operational", ageMs: 1 * H } },
      ]);
      check(`a lagging rail last read ${last}: its card reads unknown behind its peers, the headline stays degraded`,
        rails[0].current.state === "unknown" && rails[0].current.reason === "behind its peers" && rails[0].current.lastState === last && overallState(core, rails) === "degraded");
    }
    const okRails = markRailsBehindPeers([
      { key: "rail_celo", observed: 1, current: { state: "operational", ageMs: 8 * H } },
      { key: "rail_base", observed: 1, current: { state: "operational", ageMs: 1 * H } },
    ]);
    check("control: a lagging rail last read operational does not move the headline", overallState(core, okRails) === "operational");
  }

  snap = view(storeAt((key) => (key === "paywall" ? 50 * MIN : fresh(key))));
  check("a 5-minute component 50 minutes old reads unknown, and the overall word is not operational",
    of(snap, "paywall").current.state === "unknown" && snap.overall === "degraded");
  check("...and 40 minutes old (a few missed runs) is still current", view(storeAt((key) => (key === "paywall" ? 40 * MIN : fresh(key)))).overall === "operational");

  // The paid call path with both observers quiet: unknown, not operational.
  snap = view(storeAt(fresh, { [HB]: 6.4 * H, [CF]: 50 * MIN }));
  check("paid-call with both observers past their bounds reads unknown and the overall word is not operational",
    of(snap, "paid-call").current.state === "unknown" && snap.overall === "degraded");
  check("overallState never answers operational over an unknown paid-path component",
    overallState([{ key: "paid-call", observed: 5, current: { state: "unknown" } }, { key: "api", observed: 5, current: { state: "operational" } }]) === "degraded"
    && overallState([{ key: "api", observed: 5, current: { state: "operational" } }], [{ key: "rail_base", observed: 5, current: { state: "unknown" } }]) === "degraded");

  // One observer quiet, the other current: the word comes from the current
  // one, and the quiet one is listed as unknown with its age and its bound.
  snap = view(storeAt(fresh, { [HB]: 6.4 * H, [CF]: 4 * MIN }));
  const pc2 = of(snap, "paid-call").current;
  const hb = pc2.sources.find((x) => x.source === HB), cf = pc2.sources.find((x) => x.source === CF);
  check("a quiet heartbeat beside a current Worker: the source is listed unknown with its age and bound",
    pc2.state === "operational" && pc2.source === CF && hb.state === "unknown" && hb.ageMs === 6.4 * H && hb.staleAfterMs === 3 * H && cf.state === "operational" && cf.staleAfterMs === 45 * MIN);
  const lines = observerLines(of(snap, "paid-call"));
  check("the card names the quiet observer as not current with its age", /Scheduled heartbeat: not current, last observed 6h ago\. Outside probe: operational, observed 4m ago\./.test(lines) || /Outside probe: operational, observed 4m ago\. Scheduled heartbeat: not current, last observed 6h ago\./.test(lines));
  const html = statusPage("https://example.test", {}, snap);
  check("the page renders that line on the paid call card", html.includes("Scheduled heartbeat: not current, last observed 6h ago"));
  // The observer labels say what each observer does, in our own words.
  {
    const { OBSERVER_LABEL, staleLine } = await import("../src/status.js");
    const labels = Object.values(OBSERVER_LABEL);
    check("every paid-call observer has a label", Object.values(PAID_CALL_SOURCES).every((k) => typeof OBSERVER_LABEL[k] === "string" && OBSERVER_LABEL[k].length > 3));
    check(`the observer labels name no vendor (${labels.join(", ")})`, labels.every((l) => !/github|cloudflare|actions|worker|railway/i.test(l)));
    // Each card: its label, word, blurb and observer lines (the text up to its bars).
    const cards = [...snap.components, ...snap.railComponents].map((c) => { const at = html.indexOf(`<span class="comp-n">${c.label}</span>`); return at < 0 ? "" : html.slice(at, html.indexOf('<div class="bars">', at) > at ? html.indexOf('<div class="bars">', at) : at + 1500); });
    check("every component card is found on the page", cards.length >= COMPONENTS.length && cards.every((t) => t.length > 40));
    check("no component card names a vendor", !/github|cloudflare/i.test(cards.join("\n")));
    // The whole page's visible text and every prose value of /api/status name
    // no vendor. The names are carried as hashes (the approach of
    // scripts/test-no-third-party-names.js): the upstream vendor list plus the
    // two services the observers run on. A link (a URL value) and an
    // identifier (a source id such as the Worker's, one token with no space)
    // are contract values, not copy.
    {
      const { h, loadVendorData } = await import("./lib/vendor-names.js");
      const { pageText } = await import("./lib/html-text.js");
      const OBSERVER_HOSTS = ["738e22f0acab814cc0c6", "c0b0109d9439de57fe3c"];
      const vendors = new Set([...loadVendorData().vendors, ...OBSERVER_HOSTS]);
      const named = (text) => [...new Set((String(text).toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) || []).flatMap((w) => [w, ...w.split("-")]))].filter((w) => vendors.has(h(w)));
      check("control: a hashed observer vendor is caught in prose", named("probed by a " + "cloud" + "flare cron").length === 1 && named("an outside probe").length === 0);
      const prose = [];
      const walk = (v) => {
        if (typeof v === "string") { if (!/^https?:\/\//.test(v) && /\s/.test(v)) prose.push(v); }
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") Object.values(v).forEach(walk);
      };
      walk(snap);
      const pageHits = named(pageText(html)), apiHits = named(prose.join("\n"));
      check(`/status names no vendor in its text (${pageHits.length} hit(s))`, pageText(html).length > 2000 && pageHits.length === 0);
      check(`/api/status names no vendor in its prose (${prose.length} strings, ${apiHits.length} hit(s))`, prose.length > 10 && apiHits.length === 0 && /outside probe/.test(snap.measurement.observer) && /outside probe/.test(snap.measurement.cadence));
    }
    // A component whose only reading is stale reads Not measured AND says the reading is stale, with its age.
    const staleSnap = view(storeAt((key) => (key === "api" ? 5 * H : fresh(key)), { [HB]: 4 * MIN, [CF]: 4 * MIN }));
    const api = of(staleSnap, "api");
    check("a stale reading is never shown as operational", api.current.state === "unknown" && api.current.reason === "no recent observation" && api.current.ageMs === 5 * H);
    check("the card says the observation is stale, with its age", staleLine(api) === '<p class="comp-b">The last observation is stale: recorded 5h ago.</p>');
    const staleHtml = statusPage("https://example.test", {}, staleSnap);
    const apiCard = staleHtml.slice(staleHtml.indexOf(">Tool serving<"), staleHtml.indexOf(">Catalog<"));
    check("the page renders Not measured and the stale line on that card, never Operational", /Not measured/.test(apiCard) && /The last observation is stale: recorded 5h ago\./.test(apiCard) && !/Operational/.test(apiCard));
    check("control: a current component carries no stale line", staleLine(of(snap, "api")) === "" && staleLine(of(staleSnap, "paid-call")) === "");
    check("a never-observed component carries no stale line", staleLine({ current: { state: "unknown", reason: "never observed" } }) === "");
    check("an unknown reading for any other reason carries no stale line, whatever its age", staleLine({ current: { state: "unknown", reason: "never observed", ageMs: 5 * H } }) === "" && staleLine({ current: { state: "unknown", reason: "probe failed to report", ageMs: 5 * H } }) === "");
    check("control: the same age with the stale reason does carry it", staleLine({ current: { state: "unknown", reason: "no recent observation", ageMs: 5 * H } }) !== "");
    {
      // Both observers gone quiet: the card's observer lines already give each
      // one's age, so no second stale line is added.
      const quiet = { current: { state: "unknown", reason: "no recent observation", ageMs: 6 * H, sources: [{ source: PAID_CALL_SOURCES.heartbeat, state: "unknown", ageMs: 6 * H }, { source: PAID_CALL_SOURCES.worker, state: "unknown", ageMs: 7 * H }] } };
      check("control: a card with two quiet observers has observer lines", /not current, last observed 6h ago/.test(observerLines(quiet)));
      check("a card with observer lines carries no stale line of its own", staleLine(quiet) === "");
    }
  }
  check("a component with one observer gets no observer line", observerLines(of(snap, "api")) === "");
  check("/api/status states the two-observer rule", /two observers \(paid-call\) is read from the observers whose readings are current/.test(snap.measurement.note));
}

// ---- the strip window and the footer figure must agree (2026-09-18) ----
// The per-component footer reads windows[`${STRIP_DAYS}d`]. That key is only
// present because 30d happens to be one of the WINDOWS rows; set STRIP_DAYS to
// a value with no matching window (45, say) and `w` is undefined and the page
// throws on render. Nothing else would catch that, and /status is the page that
// is supposed to be up when everything else is not.
{
  const { STRIP_DAYS, statusSnapshot } = await import("../src/status.js");
  const snap = statusSnapshot({ baseUrl: "https://example.test" });
  check(`STRIP_DAYS (${STRIP_DAYS}) has a matching window key, so the footer figure exists`,
    snap.components.every((c) => c.windows && c.windows[`${STRIP_DAYS}d`] && typeof c.windows[`${STRIP_DAYS}d`].observed === "number"));
  check(`the strip renders exactly STRIP_DAYS bars (${STRIP_DAYS})`,
    snap.components.every((c) => Array.isArray(c.daily) && c.daily.length === STRIP_DAYS));
}

// ---- each window counts its own span (2026-10-02) ----
// The rows read for a component reach back STRIP_DAYS only, and every window
// was filtered from them, so the 90-day figure carried the 30-day count.
{
  const { statusSnapshot } = await import("../src/status.js");
  const T = Date.UTC(2026, 9, 2, 12, 0, 0);
  const K = "api";
  // 10 probes 60 days ago (one failed), 5 probes 2 days ago.
  recordProbes([
    ...Array.from({ length: 10 }, (_, i) => ({ ts: T - 60 * DAY + i * 60000, source: "w-test", component: K, ok: i !== 0 })),
    ...Array.from({ length: 5 }, (_, i) => ({ ts: T - 2 * DAY + i * 60000, source: "w-test", component: K, ok: true })),
  ]);
  const before = probeRows(K, T - 90 * DAY).length;
  const snap = statusSnapshot({ baseUrl: "https://example.test", nowMs: T });
  const c = snap.components.find((x) => x.key === K);
  const in90 = probeRows(K, T - 90 * DAY), in30 = probeRows(K, T - 30 * DAY);
  check(`the 90-day window counts every probe in 90 days (${c.windows["90d"].observed} of ${in90.length})`, c.windows["90d"].observed === in90.length && before === in90.length);
  check(`the 30-day window counts its own span (${c.windows["30d"].observed} of ${in30.length})`, c.windows["30d"].observed === in30.length);
  check("the 90-day and 30-day denominators differ when probes predate the strip", c.windows["90d"].observed > c.windows["30d"].observed);
  check("the 90-day pass count excludes the failed probe", c.windows["90d"].down === in90.filter((r) => !r.ok).length);
}

// ---- every rail leg the paid canary records has a row or a named reason (2026-12-07) ----
// The canary posts each leg's reading as "rail_" + its noteRail/railFail key,
// and /status reads only the keys it has a row for: a leg with no row was
// posted and shown nowhere (the Lightning leg, live since 2.27.0). Every key
// the canary can record, literal or from a leg table behind noteRail(leg.key),
// must be a row or sit on CANARY_LEGS_NOT_ROWS with its reason.
{
  const { readFileSync } = await import("node:fs");
  const S = await import("../src/status.js");
  const canarySrc = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  // The keys the canary can record, or a reason it cannot be enumerated.
  // A key named by a constant the canary imports from its cap-drop helper
  // (BATCH_LEG_KEY) reads as that constant's value.
  const capDropConsts = await import("./lib/canary-cap-drop.js");
  const canaryRailKeys = (src) => {
    const keys = new Set(), unreadable = [];
    // Leg tables: every `for (const leg of [ ... ])` block's `key: "..."`,
    // also one the rail plan filters (`[ ... ].filter((leg) => ...)`).
    const legKeys = [];
    for (const m of src.matchAll(/for \(const leg of \[([\s\S]*?)\](?:\.filter\([^\n]*?\))?\) \{/g)) for (const k of m[1].matchAll(/\{\s*key:\s*"([^"]+)"/g)) legKeys.push(k[1]);
    // reportCapCut(key, ...) records its key through noteRail or railFail, so
    // its first argument is a recorded key too.
    for (const m of src.matchAll(/\b(noteRail|railFail|reportCapCut)\(\s*([^,)]+)\s*[,)]/g)) {
      const arg = m[2].trim();
      const lit = /^["'`]([^"'`$]+)["'`]$/.exec(arg);
      if (lit) keys.add(lit[1]);
      else if (/^[A-Z][A-Z0-9_]*$/.test(arg) && typeof capDropConsts[arg] === "string" && new RegExp(`import \\{[^}]*\\b${arg}\\b[^}]*\\} from "\\./lib/canary-cap-drop\\.js"`).test(src)) keys.add(capDropConsts[arg]);
      // reportCapCut's own railFail(key, ...) and legsRan bookkeeping: its key is read at each call.
      else if (arg === "key" && /const reportCapCut = \(key, path, cut\) => \{\s*$/.test(src.slice(Math.max(0, m.index - 120), m.index).replace(/if \(cut\.kind === "fail"\) \{ $/, ""))) continue;
      else if (arg === "leg.key") { if (!legKeys.length) unreadable.push("noteRail(leg.key) with no leg table"); for (const k of legKeys) keys.add(k); }
      // The two definitions: function railFail(key, ...) and function noteRail(key, ...), and railFail's own noteRail(key, ...).
      else if (arg === "key" && /function (noteRail|railFail)\(key|noteRail\(key, false, detail\)/.test(src.slice(Math.max(0, m.index - 200), m.index + m[0].length + 20))) continue;
      else unreadable.push(`${m[1]}(${arg})`);
    }
    return { keys: [...keys], unreadable };
  };
  const rowKeys = new Set(S.allRailComponents().map((c) => c.key));
  const uncovered = (keys) => keys.filter((k) => !rowKeys.has(`rail_${k}`) && !Object.hasOwn(S.CANARY_LEGS_NOT_ROWS, k));
  const { keys, unreadable } = canaryRailKeys(canarySrc);
  check(`every noteRail/railFail key in the paid canary is enumerable (${unreadable.join("; ") || "all literal or from a leg table"})`, unreadable.length === 0);
  check(`the canary's keys are read, the leg tables' included (${keys.length}: ${keys.join(", ")})`,
    ["base", "solana", "polygon", "stellar", "algorand", "robinhood", "robinhood-cashcat", "mpp-tempo", "lightning", "mpp", "mpp-celo", "mpp-session", "metered-upto", "arbitrum", "arc"].every((k) => keys.includes(k)));
  check(`every rail leg the paid canary records has a /status row or a named reason (${uncovered(keys).join(", ") || "none missing"})`, uncovered(keys).length === 0);
  check("every not-a-row entry names its reason and is a key the canary records", Object.entries(S.CANARY_LEGS_NOT_ROWS).every(([k, why]) => keys.includes(k) && String(why).length > 20));
  check("no key is both a row and a not-a-row entry", Object.keys(S.CANARY_LEGS_NOT_ROWS).every((k) => !rowKeys.has(`rail_${k}`)));
  // Control: a new leg with no row fails the guard, from a literal call and from a leg table.
  const fakeLiteral = canaryRailKeys(canarySrc.replace('noteRail("lightning", true);', 'noteRail("lightning", true); noteRail("fake-new-rail", true);'));
  check("control: a new literal leg with no row fails the guard", JSON.stringify(uncovered(fakeLiteral.keys)) === '["fake-new-rail"]');
  const fakeTable = canaryRailKeys(canarySrc.replace('{ key: "polygon", caip2: "eip155:137", sym:', '{ key: "fake-table-rail", caip2: "eip155:1", sym: "USDC" },\n    { key: "polygon", caip2: "eip155:137", sym:'));
  check("control: a new leg-table entry with no row fails the guard", JSON.stringify(uncovered(fakeTable.keys)) === '["fake-table-rail"]');
  const fakeDynamic = canaryRailKeys(canarySrc.replace('noteRail("lightning", true);', 'noteRail("lightning", true); noteRail(someKey, true);'));
  check("control: a leg key the guard cannot read fails it", fakeDynamic.unreadable.includes("noteRail(someKey)"));

  // The switched rows: shown only while their switch reads on, each with its asset.
  const T = Date.UTC(2026, 11, 7, 12, 0, 0), H = 3600_000;
  const all = [...S.COMPONENTS, ...S.allRailComponents()];
  const store = (age) => ({
    probeRows: (key, since) => (T - age(key) >= since ? [{ ts: T - age(key), ok: 1 }] : []),
    probeCounts: () => ({ observed: 1, up: 1 }),
    latestByComponent: () => all.map((c) => ({ component: c.key, ts: T - age(c.key), ok: 1, detail: null })),
    latestBySource: () => [{ source: "heartbeat", ts: T - 30 * 60_000, ok: 1 }, { source: "cloudflare-cron", ts: T - 4 * 60_000, ok: 1 }],
    earliestObservation: () => T - 40 * 86400000,
    totalObservations: () => 1000,
    statusPersistent: () => true,
  });
  const fresh = (key) => (/^rail_|^settlement$/.test(key) ? 23 * H : 4 * 60_000);
  const view = (switchedOn, age = fresh) => S.statusSnapshot({ baseUrl: "https://example.test", nowMs: T, store: store(age), cashcatOn: false, switchedOn });
  let snap = view([]);
  check("switches off: no Lightning, MPP or session row", !snap.railComponents.some((c) => S.SWITCHED_RAIL_COMPONENTS.some((s) => s.key === c.key)));
  check("switches off: /status names no Lightning", !/Lightning/.test(S.statusPage("https://example.test", {}, snap)));
  snap = view(S.SWITCHED_RAIL_COMPONENTS.map((c) => c.key));
  const lightning = snap.railComponents.find((c) => c.key === "rail_lightning");
  check("Lightning on: the row reads its canary reading like every rail", lightning && lightning.current.state === "operational" && snap.overall === "operational");
  const html = S.statusPage("https://example.test", {}, snap);
  check("Lightning on: /status shows the row with its asset", /<span class="comp-n">Lightning \(bitcoin\)<\/span>/.test(html) && /<td data-l="Asset" class="mono">BTC<\/td>/.test(html));
  check("MPP on: Base (MPP) and Celo (MPP) rows show", /<span class="comp-n">Base \(MPP\)<\/span>/.test(html) && /<span class="comp-n">Celo \(MPP\)<\/span>/.test(html));
  check("sessions on: the row names the offer's currency", /<span class="comp-n">Tempo \(MPP sessions\)<\/span>/.test(html) && /<td data-l="Asset" class="mono">pathUSD<\/td>/.test(html));
  check("every switched row follows the rail rows' wording", S.SWITCHED_RAIL_COMPONENTS.every((c) => /^Real .+, proven daily by the paid canary\.$/.test(c.blurb) && c.staleAfterMs === S.RAIL_COMPONENTS[0].staleAfterMs));
  snap = view(["rail_lightning"], (k) => (k === "rail_lightning" ? 27 * H : fresh(k)));
  check("Lightning past the daily bound: unknown, and the headline is degraded, as for every rail", snap.railComponents.find((c) => c.key === "rail_lightning").current.state === "unknown" && snap.overall === "degraded");
  // The switches themselves: Lightning reads the MPP lightning wire the leg pays over.
  const { mppLightningEnabled } = await import("../src/lightning-config.js");
  const L = S.SWITCHED_RAIL_COMPONENTS.find((c) => c.key === "rail_lightning");
  check("the Lightning row's switch is the MPP lightning switch", L.on() === mppLightningEnabled() && /mppLightningEnabled\(\)/.test(L.on.toString()));
  const saved = process.env.MPP_SECRET_KEY;
  delete process.env.MPP_SECRET_KEY;
  check("MPP shim off: no MPP row is on", !S.switchedRailKeysOn().some((k) => k === "rail_mpp" || k === "rail_mpp-celo"));
  process.env.MPP_SECRET_KEY = "test-only-not-a-secret";
  check("MPP shim on: the Base and Celo MPP rows are on (the default challenge chains)", ["rail_mpp", "rail_mpp-celo"].every((k) => S.switchedRailKeysOn().includes(k)));
  if (saved === undefined) delete process.env.MPP_SECRET_KEY; else process.env.MPP_SECRET_KEY = saved;
  check("sessions off here: no session row", !S.switchedRailKeysOn().includes("rail_mpp-session"));
}

_resetForTest();
try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
check("scratch DB cleaned up", !existsSync(join(dir, "status.db")));

console.log(`\ntest-status-store: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
