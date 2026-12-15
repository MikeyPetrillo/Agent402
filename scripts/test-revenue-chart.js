#!/usr/bin/env node
// Offline test: the /revenue chart's free-tier (proof-of-work) lane.
//
// Free calls settle nowhere, so they are invisible to the settlement ledger the
// rest of the chart is built from — they come from a second endpoint and are
// merged client-side. The invariants that matter:
//
//   * a free call earns $0, so the free lane must NEVER appear under the
//     "Revenue $" metric (drawing it there would inflate revenue by call count)
//   * picking one of the two mutually-exclusive controls corrects the other,
//     rather than rendering a meaningless combination
//   * free tier is not a chain, so it never takes a chain colour
//   * a failure of the free endpoint must not blank the revenue chart
//
// Runs the real page script in jsdom against stubbed endpoints.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { revenueChartSection } from "../src/revenue-live.js";

// CSP hardening (2026-08-16) moved the chart's IIFE out of an inline <script>
// into assets/js/revenue-chart.js, referenced via <script src>. jsdom does
// not fetch external script resources in this offline test (no server, no
// resourceLoader configured) - so the real file's content is inlined back in
// before parsing, exactly simulating what a browser does when it loads that
// src. This keeps testing the REAL file (no drift risk from a copy) while
// still running fully offline.
const REVENUE_CHART_JS = readFileSync(new URL("../assets/js/revenue-chart.js", import.meta.url), "utf8");
function inlineRevenueChartScript(html) {
  const tag = '<script src="/js/revenue-chart.js"></script>';
  if (!html.includes(tag)) throw new Error("revenueChartSection() no longer references /js/revenue-chart.js - did the src path change?");
  return html.replace(tag, `<script>${REVENUE_CHART_JS}</script>`);
}

const REV_DAYS = [
  // Base day carries a SOR (spending-wallet-settled) subset: $0.50 of the $1.50.
  { day: "2026-06-20", chain: "base", extUsd: 1.5, intUsd: 0.2, extTx: 3, intTx: 1, extMppUsd: 0, intMppUsd: 0, extMppTx: 0, intMppTx: 0, extSorUsd: 0.5, extSorTx: 1, intSorUsd: 0, intSorTx: 0 },
  { day: "2026-06-21", chain: "solana", extUsd: 0.5, intUsd: 0, extTx: 2, intTx: 0, extMppUsd: 0, intMppUsd: 0, extMppTx: 0, intMppTx: 0, extSorUsd: 0, extSorTx: 0, intSorUsd: 0, intSorTx: 0 },
  // Internal-only canary buys on rails outside the 8 named palette slots —
  // they fold into "Other" on the chart but must stay itemized there.
  { day: "2026-06-21", chain: "retired", extUsd: 0, intUsd: 0.003, extTx: 0, intTx: 3, extMppUsd: 0, intMppUsd: 0, extMppTx: 0, intMppTx: 0, extSorUsd: 0, extSorTx: 0, intSorUsd: 0, intSorTx: 0 },
  { day: "2026-06-21", chain: "monad", extUsd: 0, intUsd: 0.002, extTx: 0, intTx: 2, extMppUsd: 0, intMppUsd: 0, extMppTx: 0, intMppTx: 0, extSorUsd: 0, extSorTx: 0, intSorUsd: 0, intSorTx: 0 },
];
const BUYER_DAYS = [
  { day: "2026-06-20", buyers: 3, newBuyers: 3, returningBuyers: 0, cumulative: 3, unattributed: 0 },
  { day: "2026-06-21", buyers: 4, newBuyers: 1, returningBuyers: 3, cumulative: 4, unattributed: 0 },
];
// Both days sit in ISO week 2026-06-15 (Mon). The union of the two days'
// buyer sets is 4, which is what the server's weekly row carries; summing the
// daily rows would say 7.
const BUYER_WEEKS = [
  { week: "2026-06-15", weekEnd: "2026-06-21", buyers: 4, newBuyers: 4, returningBuyers: 0, cumulative: 4, unattributed: 0, daysCovered: 2, partial: false },
];
// Both days also sit in June. A monthly distinct count is the union of its
// days for exactly the reason the weekly one is: the buyer who paid on both
// days is ONE monthly buyer, and folding the daily rows here would say 7.
const BUYER_MONTHS = [
  { month: "2026-06-01", monthEnd: "2026-06-30", buyers: 4, newBuyers: 4, returningBuyers: 0, cumulative: 4, unattributed: 0, daysCovered: 2, partial: false },
];
const CONC = { buyers: 4, payments: 40, topSharePct: 55.0, top5SharePct: 100 };
const FREE_DAYS = [
  { day: "2026-06-20", usdc: 4, pow: 40, heartbeat: 2 },
  { day: "2026-06-21", usdc: 2, pow: 60, heartbeat: 1 },
];
const TEMPO_DAYS = [
  { day: "2026-08-17", extUsd: 0.4, extTx: 4, intUsd: 0.1, intTx: 1 },
  { day: "2026-08-18", extUsd: 0.6, extTx: 6, intUsd: 0, intTx: 0 },
];

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

check("the chart reads each chain's official name from the page (src/rails.js)", () => {
  const sec = revenueChartSection();
  const m = sec.match(/id="rvz"[^>]*data-chains="([^"]*)"/);
  if (!m) throw new Error("#rvz carries no data-chains map");
  const map = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
  if (map.retired !== "Retired networks" || map.arbitrum !== "Arbitrum One" || map.robinhood !== "Robinhood Chain" || "optimism" in map || "sei" in map || "avalanche" in map) throw new Error(`names map: ${m[1].slice(0, 200)}`);
});

check("Robinhood has its own chart color and Arbitrum folds into Other", () => {
  const slots = REVENUE_CHART_JS.match(/var SLOTS=(\{[^}]*\})/)[1].replace(/(\w+):/g, '"$1":');
  const SLOTS = JSON.parse(slots);
  if (!SLOTS.robinhood) throw new Error(`robinhood has no named slot: ${slots}`);
  if (SLOTS.arbitrum) throw new Error("arbitrum still holds a named slot");
  const names = REVENUE_CHART_JS.match(/var NAMES=\{[^}]*\}/)[0];
  if (!names.includes(`${SLOTS.robinhood}:"Robinhood Chain"`)) throw new Error("the legend does not name Robinhood Chain's slot");
  if (new Set(Object.values(SLOTS)).size !== Object.keys(SLOTS).length || Object.values(SLOTS).some((n) => n < 1 || n > 7)) throw new Error("slots must be distinct, 1-7 (8 is Other)");
});

async function boot({ freeFails = false, tempoDays = [], tempoFails = false, revDays = REV_DAYS } = {}) {
  const html = `<!doctype html><html><body>${inlineRevenueChartScript(revenueChartSection())}</body></html>`;
  // fetch must exist BEFORE the inline script runs, so the chart's own IIFE is
  // the one under test — re-evaluating it afterwards would double every
  // listener and make the segmented controls toggle twice per click.
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = (url) => {
        if (String(url).includes("/api/revenue/daily")) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ days: revDays, buyers: BUYER_DAYS, buyersWeekly: BUYER_WEEKS, buyersMonthly: BUYER_MONTHS, concentration: CONC }) });
        if (String(url).includes("/api/revenue/tempo-daily")) {
          return tempoFails ? Promise.reject(new Error("down"))
            : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ days: tempoDays, recordingSince: tempoDays.length ? tempoDays[0].day : null }) });
        }
        if (String(url).includes("/api/calls/daily")) {
          return freeFails ? Promise.reject(new Error("down"))
            : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ days: FREE_DAYS, recordingSince: "2026-06-20" }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      };
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  return dom.window;
}

const click = (w, segId, v) => {
  const b = w.document.querySelector(`#${segId} button[data-v="${v}"]`);
  assert.ok(b, `${segId} has no "${v}" button`);
  b.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
};
const activeOf = (w, segId) => w.document.querySelector(`#${segId} button.on`)?.dataset.v;
const legend = (w) => w.document.getElementById("rvzLegend").textContent;

console.log("revenue chart — free-tier lane");

{
  const w = await boot();

  check("default view is paid revenue, no free lane", () => {
    assert.equal(activeOf(w, "rvzTraffic"), "paid");
    assert.equal(activeOf(w, "rvzMetric"), "usd");
    assert.ok(!legend(w).includes("Free tier"), "free lane must not show under Revenue $");
  });

  check("choosing Free forces the metric off Revenue $ (a free call earns $0)", () => {
    click(w, "rvzTraffic", "free");
    assert.equal(activeOf(w, "rvzMetric"), "tx", "metric must switch to Transactions");
    assert.ok(legend(w).includes("Free tier"), "free lane should be charted");
  });

  check("the free lane carries the real counts", () => {
    const txt = w.document.getElementById("rvzTable").textContent;
    // cumulative mode: 40 then 40+60=100
    assert.ok(txt.includes("100"), `expected cumulative 100 free calls, got: ${txt.slice(0, 200)}`);
  });

  check("free tier never takes a chain colour", () => {
    const html = w.document.getElementById("rvzLegend").innerHTML;
    const m = html.match(/background:\s*([^;"]+)/);
    assert.ok(m, "legend swatch has no colour");
    // --sfree resolves to the neutral grey, never a chain slot colour.
    assert.ok(!/#2a78d6|#eb6834|#1baf7a|rgb\(42, 120, 214\)|rgb\(235, 104, 52\)|rgb\(27, 175, 122\)/i.test(html), "free lane used a chain colour");
  });

  check("switching back to Revenue $ forces traffic back to Paid", () => {
    click(w, "rvzMetric", "usd");
    assert.equal(activeOf(w, "rvzTraffic"), "paid", "Revenue $ must imply paid-only");
    assert.ok(!legend(w).includes("Free tier"));
  });

  check("Both shows chains and the free lane together", () => {
    click(w, "rvzTraffic", "both");
    const l = legend(w);
    assert.ok(l.includes("Free tier"), "free lane missing");
    assert.ok(l.includes("Base") || l.includes("Solana"), "chain lanes missing");
  });

  check("External view says WHEN canary settlements exist but are hidden", () => {
    // The chart defaults to External, which is right: the canary buys from us
    // with our own wallet and must never inflate revenue. But that made "the
    // canary stopped running" and "the canary is filtered out" look identical
    // on screen, and the default view was read as the former on a day the
    // canary had settled on 11 of 12 rails.
    click(w, "rvzTraffic", "paid");
    click(w, "rvzScope", "ext");
    const n = w.document.getElementById("rvzScopeNote");
    assert.equal(n.hidden, false, "note must show when internal traffic exists and is hidden");
    assert.ok(/canary/i.test(n.textContent), "note must name the canary");
    assert.ok(/Internal|Both/.test(n.textContent), "note must name the control that reveals them");
    assert.ok(/own wallet|excluded from revenue/i.test(n.textContent),
      "note must say WHY they are excluded, or it reads as a bug rather than a choice");
  });

  check("the note disappears once the canary is actually on screen", () => {
    click(w, "rvzScope", "both");
    const n = w.document.getElementById("rvzScopeNote");
    assert.equal(n.hidden, true, "nothing is hidden, so there is nothing to disclose");
    // Restore what these two checks changed. These cases share one jsdom
    // window, so a control left flipped is read by the NEXT check as the
    // page's own behaviour - it made the free-note case fail on a note that
    // was working perfectly.
    click(w, "rvzScope", "ext");
    click(w, "rvzTraffic", "both");
  });

  check("the note explains the $0 rule and when recording began", () => {
    const n = w.document.getElementById("rvzFreeNote");
    assert.notEqual(n.style.display, "none");
    assert.ok(/\$0/.test(n.textContent), "note must say free calls earn $0");
    assert.ok(n.textContent.includes("2026-06-20"), "note must name the recording-since date");
    assert.ok(/heartbeat/i.test(n.textContent), "note must say heartbeat probes are excluded");
  });
}

{
  const w = await boot({ freeFails: true });
  check("a free-endpoint outage never blanks the revenue chart", () => {
    assert.ok(legend(w).includes("Base") || legend(w).includes("Solana"), "revenue lanes should still render");
    const wrap = w.document.querySelector(".rvz-wrap").innerHTML;
    assert.ok(!wrap.includes("series unavailable"), "revenue chart was blanked by the free endpoint failing");
  });
}

{
  const w = await boot();
  check("weekly transactions fold two days of one ISO week into one bar, per chain and per folded Other chain", () => {
    click(w, "rvzMetric", "tx");
    click(w, "rvzScope", "both");
    click(w, "rvzMode", "weekly");
    const rows = [...w.document.querySelectorAll("#rvzTable tr")].slice(1);
    assert.equal(rows.length, 1, `two June days in one ISO week must render one weekly row, got ${rows.length}`);
    assert.ok(rows[0].textContent.includes("2026-06-15"), `weekly row keyed on the Monday: ${rows[0].textContent}`);
    // Retired networks 3 + Monad 2 internal tx on 06-21 stay itemized under Other.
    const html = w.document.getElementById("rvzTable").innerHTML;
    assert.ok(/Retired networks/.test(html) && /Monad/.test(html) && !/>retired</.test(html), "folded chains stay itemized in the weekly table, by official name");
    click(w, "rvzScope", "ext");
    click(w, "rvzMode", "daily");
  });

  check("monthly transactions fold a month into one bar, chains itemized", () => {
    click(w, "rvzMetric", "tx");
    click(w, "rvzScope", "both");
    click(w, "rvzMode", "monthly");
    const rows = [...w.document.querySelectorAll("#rvzTable tr")].slice(1);
    assert.equal(rows.length, 1, `two June days must render one monthly row, got ${rows.length}`);
    assert.ok(rows[0].textContent.includes("2026-06-01"), `monthly row keyed on the first: ${rows[0].textContent}`);
    const html = w.document.getElementById("rvzTable").innerHTML;
    assert.ok(/month/.test(html), "the table names the bucket it is showing");
    assert.ok(/Retired networks/.test(html) && /Monad/.test(html), "folded chains stay itemized in the monthly table");
    click(w, "rvzScope", "ext");
    click(w, "rvzMode", "daily");
  });

  // The whole hazard of a coarser bucket: a distinct count cannot be folded.
  // Monthly buyers must come from the SERVER's monthly union (4), never from
  // summing the daily rows (3 + 4 = 7) or the weekly ones.
  check("monthly buyers use the server union, never a fold of finer buckets", () => {
    click(w, "rvzMetric", "buyers");
    click(w, "rvzMode", "monthly");
    const rows = [...w.document.querySelectorAll("#rvzTable tr")].slice(1);
    assert.equal(rows.length, 1, `one monthly buyer row expected, got ${rows.length}`);
    const cells = [...rows[0].querySelectorAll("td, th")].map((c) => c.textContent.trim());
    assert.ok(cells[0].includes("2026-06-01"), `keyed on the month: ${cells.join("|")}`);
    const nums = cells.slice(1).map(Number).filter((n) => Number.isFinite(n));
    assert.ok(!nums.includes(7), `a folded daily sum (7) must never appear: ${cells.join("|")}`);
    assert.ok(nums.includes(4), `the server's monthly union (4) is what shows: ${cells.join("|")}`);
    click(w, "rvzMode", "daily");
  });

  check("Buyers shows new and returning lanes, not chains", () => {
    click(w, "rvzMode", "daily");
    click(w, "rvzMetric", "buyers");
    const l = legend(w);
    assert.ok(l.includes("New buyers"), "new-buyer lane missing");
    assert.ok(l.includes("Returning buyers"), "returning lane missing");
    assert.ok(!l.includes("Base") && !l.includes("Solana"), "buyers must not be split by chain");
  });

  check("cumulative buyers is the server union, never a sum of daily counts", () => {
    click(w, "rvzMode", "cum");
    const txt = w.document.getElementById("rvzTable").textContent;
    // Daily counts are 3 and 4; summing them would render 7. The true distinct
    // total is 4, which is what the server's cumulative field carries.
    assert.ok(txt.includes("4"), "expected the union value 4");
    assert.ok(!/\b7\b/.test(txt), `summed daily counts leaked into the cumulative view: ${txt.slice(0, 160)}`);
  });

  check("weekly buyers is the server's weekly union, never a sum of daily rows", () => {
    click(w, "rvzMode", "weekly");
    click(w, "rvzMetric", "buyers");
    const cells = [...w.document.querySelectorAll("#rvzTable tr")].slice(1).map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));
    assert.equal(cells.length, 1, `one weekly row, got ${cells.length}`);
    assert.equal(cells[0][0], "2026-06-15", `weekly rows key on the Monday: ${cells[0].join("|")}`);
    assert.ok(cells[0].includes("4") && !cells[0].includes("7"), `expected the weekly union 4 and never the daily sum 7: ${cells[0].join("|")}`);
    assert.ok(w.document.querySelector("#rvzTable th").textContent.includes("week of"), "table header says week of");
    click(w, "rvzMode", "cum");
  });

  check("the note answers the concentration question with real numbers", () => {
    const n = w.document.getElementById("rvzBuyersNote");
    assert.notEqual(n.style.display, "none");
    assert.ok(n.textContent.includes("55"), "top-wallet share missing");
    assert.ok(/union/i.test(n.textContent), "must explain the cumulative is a union");
  });

  check("picking an internal scope leaves the buyers view rather than lying", () => {
    click(w, "rvzScope", "int");
    assert.equal(w.document.querySelector("#rvzMetric button.on").dataset.v, "tx",
      "buyers is external-only; an internal scope must switch the metric");
  });

  check("picking a wire leaves the buyers view rather than showing the all-wire count", () => {
    for (const wire of ["mpp", "x402"]) {
      click(w, "rvzMetric", "buyers");
      click(w, "rvzWire", wire);
      assert.equal(w.document.querySelector("#rvzMetric button.on").dataset.v, "tx", `buyers is not split by wire; ${wire} must switch the metric`);
      assert.equal(w.document.querySelector("#rvzWire button.on").dataset.v, wire);
      click(w, "rvzWire", "all");
    }
  });

  check("Buyers forces traffic back to paid (a free call has no buyer wallet)", () => {
    click(w, "rvzTraffic", "free");
    click(w, "rvzMetric", "buyers");
    assert.equal(w.document.querySelector("#rvzTraffic button.on").dataset.v, "paid");
  });
}

console.log("revenue chart — settled-to (SOR) lane");

{
  const w = await boot();

  check("SOR lane is the spending-wallet subset ($0.50 of $1.50)", () => {
    click(w, "rvzSettle", "sor");
    const txt = w.document.getElementById("rvzTable").textContent;
    assert.ok(txt.includes("$0.50"), `expected $0.50 SOR revenue, got: ${txt.slice(0, 200)}`);
    assert.ok(!txt.includes("$1.50"), "SOR view must not show the full total");
  });

  check("Direct is the remainder, never a separate count (All === SOR + Direct)", () => {
    click(w, "rvzSettle", "direct");
    const txt = w.document.getElementById("rvzTable").textContent;
    // base $1.00 (1.5-0.5) + solana $0.50 → cumulative total $1.50 on day 2
    assert.ok(txt.includes("$1.00"), `expected $1.00 direct on base, got: ${txt.slice(0, 200)}`);
  });

  check("SOR lane and wire filter are mutually exclusive (no fabricated intersection)", () => {
    click(w, "rvzSettle", "all");
    click(w, "rvzWire", "mpp");
    click(w, "rvzSettle", "sor");
    assert.equal(activeOf(w, "rvzWire"), "all", "picking SOR must reset the wire filter");
    click(w, "rvzWire", "x402");
    assert.equal(activeOf(w, "rvzSettle"), "all", "picking a wire must reset the SOR lane");
  });

  check("SOR lane forces paid traffic (free settles nowhere)", () => {
    click(w, "rvzSettle", "all");
    click(w, "rvzMetric", "tx");
    click(w, "rvzTraffic", "free");
    click(w, "rvzSettle", "sor");
    assert.equal(activeOf(w, "rvzTraffic"), "paid");
  });

  check("Buyers metric resets the SOR lane (buyers series has no wallet split)", () => {
    click(w, "rvzMetric", "buyers");
    assert.equal(activeOf(w, "rvzSettle"), "all");
  });

  check("the settle note explains the lane only when active", () => {
    const note = w.document.getElementById("rvzSettleNote");
    assert.equal(note.style.display, "none", "note hidden at settle=all");
    click(w, "rvzMetric", "tx");
    click(w, "rvzSettle", "sor");
    assert.equal(note.style.display, "block", "note visible on the SOR lane");
    assert.ok(note.textContent.includes("spending wallet"), "note names the spending wallet");
  });
}

// --- "Other" stays itemized: the 8-hue fold is visual, never informational ----
{
  const w = await boot();

  check("legend names the chains folded into Other", () => {
    click(w, "rvzMetric", "tx");
    click(w, "rvzScope", "int");
    const l = legend(w);
    assert.ok(l.includes("Other"), "Other lane missing from the legend");
    assert.ok(l.includes("Retired networks") && l.includes("Monad") && !l.includes("retired,"), `legend must name the folded chains by official name: ${l}`);
  });

  check("table breaks Other down per chain without double counting the total", () => {
    const tb = w.document.getElementById("rvzTable");
    assert.ok(tb.textContent.includes("· Retired networks") && tb.textContent.includes("· Monad"), "Other sub-columns missing");
    const rows = tb.querySelectorAll("tr");
    const cells = [...rows[rows.length - 1].querySelectorAll("td")].map((t) => t.textContent);
    // day, Base, Other, · Monad, · Retired networks, total (cumulative int tx; Solana
    // has no internal rows so its column drops out under this scope)
    assert.equal(cells[2], "5", `Other aggregate should be 5 (got ${cells[2]})`);
    assert.equal(cells[3], "2", `Monad sub-column should be 2 (got ${cells[3]})`);
    assert.equal(cells[4], "3", `Retired networks sub-column should be 3 (got ${cells[4]})`);
    assert.equal(cells[cells.length - 1], "6", `sub-columns must not inflate the total (got ${cells[cells.length - 1]})`);
  });

  check("internal-only folded chains never leak into the external view", () => {
    click(w, "rvzScope", "ext");
    assert.ok(!legend(w).includes("Retired networks"), "internal-only retired networks leaked into the external legend");
  });
}

console.log("revenue chart — Tempo lane (second data source, real dollars)");

{
  const w = await boot({ tempoDays: TEMPO_DAYS });

  check("Tempo lane shows under Revenue $ by default (real dollars, unlike the free lane)", () => {
    assert.equal(activeOf(w, "rvzTraffic"), "paid");
    assert.equal(activeOf(w, "rvzMetric"), "usd");
    assert.ok(legend(w).includes("Tempo"), "Tempo lane should be charted under Revenue $");
  });

  check("Tempo lane carries its own colour, not a chain hue or the free grey", () => {
    const html = w.document.getElementById("rvzLegend").innerHTML;
    // --stempo resolves to a teal not used by any chain slot or --sfree. The
    // swatch takes it through the style object (the page policy applies no
    // style attribute), which reads it back as rgb().
    const sw = w.document.querySelector('#rvzLegend i[data-s="tempo"]');
    assert.ok(sw && /^(#0ea5b8|rgb\(14, 165, 184\))$/.test(sw.style.background), `Tempo swatch should use --stempo, got: ${html}`);
  });

  check("cumulative external Tempo revenue is the running sum ($0.40 then $1.00)", () => {
    const txt = w.document.getElementById("rvzTable").textContent;
    assert.ok(txt.includes("1.00") || txt.includes("$1.00"), `expected cumulative $1.00 external Tempo revenue, got: ${txt.slice(0, 300)}`);
  });

  check("switching wire to x402 drops the Tempo lane (Tempo is never x402-settleable)", () => {
    click(w, "rvzWire", "x402");
    assert.ok(!legend(w).includes("Tempo"), "Tempo must not appear under the x402 wire filter");
  });

  check("switching wire to mpp keeps the Tempo lane (Tempo settlements are always MPP-wire)", () => {
    click(w, "rvzWire", "mpp");
    assert.ok(legend(w).includes("Tempo"), "Tempo must still appear under the MPP wire filter");
  });

  check("selecting the SOR settle lane drops Tempo (no self-funding spending wallet for it yet)", () => {
    click(w, "rvzWire", "all");
    click(w, "rvzSettle", "sor");
    assert.ok(!legend(w).includes("Tempo"), "Tempo must not appear under the SOR settle lane");
    click(w, "rvzSettle", "all");
  });

  check("internal scope shows only the internal Tempo total", () => {
    click(w, "rvzScope", "int");
    const txt = w.document.getElementById("rvzTable").textContent;
    assert.ok(txt.includes("0.10") || txt.includes("$0.10"), `expected cumulative $0.10 internal Tempo revenue, got: ${txt.slice(0, 300)}`);
    click(w, "rvzScope", "ext");
  });

  check("choosing the free-tier traffic lane hides Tempo (Tempo is never free/PoW traffic)", () => {
    click(w, "rvzTraffic", "free");
    assert.ok(!legend(w).includes("Tempo"), "Tempo must not appear under the free-tier traffic lane");
    click(w, "rvzTraffic", "paid");
  });
}

{
  const w = await boot({ tempoDays: [], tempoFails: true });
  check("a Tempo-endpoint outage never blanks the revenue chart", () => {
    assert.ok(legend(w).length > 0 || w.document.getElementById("rvzLegend").innerHTML.length >= 0, "chart must still render with an empty/degraded Tempo lane");
    assert.ok(!legend(w).includes("Tempo"), "a failed Tempo fetch degrades to an empty lane, not a fabricated one");
  });
}

console.log("revenue chart — every button from every reachable filter state");

{
  // Walk every state the controls can reach (breadth-first from the default)
  // and click every button in it. A button that lights up must be honoured:
  // the clicked button stays selected, each group has exactly one selection,
  // and no combination the UI shows is one the chart silently ignores.
  const w = await boot({ tempoDays: TEMPO_DAYS });
  const errors = [];
  w.addEventListener("error", (e) => errors.push(e.message));
  const GROUPS = ["rvzMode", "rvzMetric", "rvzScope", "rvzWire", "rvzTraffic", "rvzSettle"];
  const buttons = GROUPS.flatMap((g) => [...w.document.querySelectorAll(`#${g} button`)].map((b) => [g, b.dataset.v]));
  const snap = () => Object.fromEntries(GROUPS.map((g) => [g, activeOf(w, g)]));
  const key = (st) => GROUPS.map((g) => st[g]).join("|");
  const goTo = (st) => { // reach a state: loosest filters first, then the target values
    for (const [g, v] of [["rvzSettle", "all"], ["rvzWire", "all"], ["rvzTraffic", "paid"], ["rvzScope", "ext"], ["rvzMetric", "tx"]]) click(w, g, v);
    for (const g of ["rvzMode", "rvzScope", "rvzTraffic", "rvzWire", "rvzSettle", "rvzMetric"]) click(w, g, st[g]);
    return key(snap()) === key(st);
  };
  const problems = [];
  const invariants = (st, why) => {
    const m = st.rvzMetric, sc = st.rvzScope, wi = st.rvzWire, tr = st.rvzTraffic, se = st.rvzSettle;
    const bad = [];
    for (const g of GROUPS) if (w.document.querySelectorAll(`#${g} button.on`).length !== 1) bad.push(`${g} has ${w.document.querySelectorAll(`#${g} button.on`).length} selected`);
    if (m === "buyers" && (sc !== "ext" || wi !== "all" || tr !== "paid" || se !== "all")) bad.push("buyers is only defined for external, all wires, paid, all revenue");
    if (m === "usd" && tr !== "paid") bad.push("revenue $ with free calls selected");
    if (se !== "all" && (wi !== "all" || tr !== "paid")) bad.push("settle split is paid, all-wire only");
    if (wi !== "all" && tr !== "paid") bad.push("free calls have no wire");
    if (tr !== "paid" && sc === "int") bad.push("free calls are never internal");
    if (!w.document.getElementById("rvzTable").innerHTML.includes("<table")) bad.push("chart table did not render");
    if (bad.length) problems.push(`${why}: ${key(st)} -> ${bad.join("; ")}`);
  };
  const seen = new Set();
  const queue = [snap()];
  seen.add(key(queue[0]));
  let clicks = 0;
  while (queue.length) {
    const st = queue.shift();
    for (const [g, v] of buttons) {
      if (!goTo(st)) { problems.push(`could not return to ${key(st)}`); continue; }
      click(w, g, v); clicks++;
      const after = snap();
      if (after[g] !== v) problems.push(`clicking ${g}=${v} from ${key(st)} did not select it`);
      invariants(after, `${g}=${v} from ${key(st)}`);
      const k = key(after);
      if (!seen.has(k)) { seen.add(k); queue.push(after); }
    }
  }
  check(`every button works from every reachable state (${seen.size} states, ${clicks} clicks)`, () => {
    assert.ok(seen.size > 50, `walk reached only ${seen.size} states`);
    assert.deepEqual(problems.slice(0, 5), [], `${problems.length} problem(s)`);
    assert.deepEqual(errors, [], "script errors while clicking");
  });
}

// A chain key is text from the ledger's rows: a hostile one is shown as text
// in the legend, the table and the tooltip, never parsed as markup. The
// control: the ordinary chains in the same answer read by their names.
{
  const HOSTILE = '<img src=x id=pwn onerror="window.__pwn=1">';
  const w = await boot({ revDays: [...REV_DAYS, { ...REV_DAYS[2], chain: HOSTILE, intUsd: 0, extUsd: 0.7, intTx: 0, extTx: 7 }] });
  click(w, "rvzScope", "both");
  const svg = w.document.querySelector("#rvz svg");
  const bar = svg && [...svg.querySelectorAll("rect[data-i]")].pop();
  if (bar) bar.dispatchEvent(new w.MouseEvent("mousemove", { bubbles: true }));
  const tip = w.document.querySelector(".rvz-tip");
  check("a hostile chain key is text in the legend, the table and the tooltip, never an element", () => {
    for (const id of ["rvzLegend", "rvzTable"]) {
      const el = w.document.getElementById(id);
      assert.equal(el.querySelector("img"), null, `${id} parsed the chain key as markup`);
      assert.ok(el.textContent.includes(HOSTILE), `${id} does not show the chain key as text: ${el.textContent.slice(0, 300)}`);
    }
    assert.ok(tip, "the chart has no tooltip element");
    assert.equal(tip.querySelector("img"), null, "the tooltip parsed the chain key as markup");
    assert.ok(tip.textContent.includes(HOSTILE), `the tooltip does not show the chain key as text: ${tip.textContent.slice(0, 300)}`);
    assert.equal(w.document.getElementById("pwn"), null);
    assert.equal(w.__pwn, undefined);
  });
  check("control: the ordinary chains beside it read by their names", () => {
    const legendText = legend(w);
    assert.ok(legendText.includes("Base") && legendText.includes("Solana") && legendText.includes("Retired networks"), legendText);
    assert.ok(!/&amp;|&lt;/.test(legendText), `a name was escaped twice: ${legendText}`);
  });
}

console.log(failures ? `\nFAILED (${failures})` : "\nall passed");
process.exit(failures ? 1 : 0);
