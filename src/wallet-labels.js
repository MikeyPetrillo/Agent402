// Labels for the operator's weekly wallet count (/__operator/scoreboard.json
// `buyersByWeek`, and the private report scripts/scoreboard.js writes).
//
// The rules, their names and what they mean live only in the setting
// WALLET_LABEL_RULES (JSON, raw or base64), never in the repo. Unset or
// refused, no wallet gets a label and the count is one plain total.
//
//   { "lookbackDays": n,
//     "stable": { "days": n, "minDays": n },          (src/sales-ledger.js stableSlugsAsync)
//     "rules": [{ "label": "a-z0-9-", "note": "text", ...conditions }] }
//
// Rules run in order; a wallet keeps the first label it gets. A rule's
// conditions, all optional but minWallets:
//   on one wallet  maxTools, minToolsInDay, maxCallsPerDay, minDays, minGapDays
//   on a set       minWallets, sameNetwork, sameTools, firstDaySpan, sharedDays
//
// Pure apart from the setting: the ledger hands the wallets over and gets
// labels back. Operator only; no public figure reads a label.

const NUMBERS = Object.freeze(["maxTools", "minToolsInDay", "maxCallsPerDay", "minDays", "minGapDays", "minWallets", "firstDaySpan"]);
const FLAGS = Object.freeze(["sameNetwork", "sameTools"]);
const LABEL_RE = /^[a-z0-9-]{1,32}$/;
const NONE = Object.freeze({ lookbackDays: 7, stable: null, rules: Object.freeze([]) });
const whole = (v, max) => Number.isInteger(v) && v >= 1 && v <= max;

/** The settings a value names, checked strictly. Throws an Error that names a
 *  rule by its position only, never a value. */
export function parseWalletLabelRules(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return NONE;
  let v;
  try { v = JSON.parse(text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8")); } catch { throw new Error("not JSON, raw or base64"); }
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some((k) => !["lookbackDays", "stable", "rules"].includes(k))) throw new Error("not an object of lookbackDays, stable and rules");
  if (!whole(v.lookbackDays, 120)) throw new Error("lookbackDays is not 1 to 120");
  if (v.stable !== undefined && !(v.stable && Object.keys(v.stable).sort().join() === "days,minDays" && whole(v.stable.days, 120) && whole(v.stable.minDays, v.stable.days))) throw new Error("stable is not { days, minDays }");
  if (!Array.isArray(v.rules) || v.rules.length > 20) throw new Error("rules is not an array of at most 20");
  const seen = new Set();
  const rules = v.rules.map((r, i) => {
    const bad = (why) => { throw new Error(`rule ${i + 1}: ${why}`); };
    if (!r || typeof r !== "object") bad("not an object");
    for (const [k, x] of Object.entries(r)) {
      if (k === "label") { if (typeof x !== "string" || !LABEL_RE.test(x) || seen.has(x)) bad("label is not a new word of a-z, 0-9 and -"); }
      else if (k === "note") { if (typeof x !== "string" || x.length > 400) bad("note is not a short text"); }
      else if (k === "sharedDays") { if (!(x > 0 && x <= 1)) bad("sharedDays is not a share"); }
      else if (NUMBERS.includes(k)) { if (!whole(x, 100_000)) bad("a number is out of range"); }
      else if (FLAGS.includes(k)) { if (typeof x !== "boolean") bad("a flag is not true or false"); }
      else bad("an unknown field");
    }
    if (!r.label || !r.minWallets) bad("label and minWallets are required");
    seen.add(r.label);
    return Object.freeze({ note: "", ...r });
  });
  return Object.freeze({ lookbackDays: v.lookbackDays, stable: v.stable ? Object.freeze({ ...v.stable }) : null, rules: Object.freeze(rules) });
}

let loaded = null;
/** This process's settings, read once; a refused value is logged by reason only. */
export function walletLabelRules(env = process.env, log = console) {
  if (loaded) return loaded;
  try { loaded = parseWalletLabelRules(env.WALLET_LABEL_RULES); } catch (e) { log.warn(`[wallet-labels] WALLET_LABEL_RULES refused (${e.message}); no wallet is labeled`); loaded = NONE; }
  return loaded;
}

/**
 * The label of each wallet, judged on the settings' lookbackDays up to `endDay`
 * (a UTC day number, included).
 * @param {Map<string, { firstDay:number, days:Map<number,{calls:number, tools:Set<string>, networks:Set<string>}> }>} wallets
 *   `firstDay`: the day of the wallet's first sale (-Infinity: before the days held)
 * @returns {Map<string, string>} wallet -> label (absent: none)
 */
export function labelWallets(wallets, { endDay, settings = walletLabelRules() }) {
  const out = new Map();
  if (!settings.rules.length) return out;
  const from = endDay - settings.lookbackDays + 1;
  const seen = [];
  for (const [payer, w] of wallets) {
    const days = [...w.days.keys()].filter((d) => d >= from && d <= endDay).sort((a, b) => a - b);
    if (!days.length) continue;
    const tools = new Set(), networks = new Set();
    let calls = 0, inDay = 0;
    for (const d of days) {
      const e = w.days.get(d);
      calls = Math.max(calls, e.calls); inDay = Math.max(inDay, e.tools.size);
      for (const t of e.tools) tools.add(t);
      for (const n of e.networks) networks.add(n);
    }
    let gap = Infinity;
    for (let i = 1; i < days.length; i++) gap = Math.min(gap, days[i] - days[i - 1]);
    seen.push({ payer, firstDay: w.firstDay, days: new Set(days), calls, inDay, gap, tools: [...tools].sort().join(","), toolCount: tools.size, networks: [...networks] });
  }
  for (const r of settings.rules) {
    const sets = new Map();
    for (const w of seen) {
      if (out.has(w.payer)
        || (r.maxTools && w.toolCount > r.maxTools) || (r.minToolsInDay && w.inDay < r.minToolsInDay)
        || (r.maxCallsPerDay && w.calls > r.maxCallsPerDay) || (r.minDays && w.days.size < r.minDays)
        || (r.minGapDays && w.gap < r.minGapDays) || (r.firstDaySpan && w.firstDay < from)
        || (r.sameNetwork && w.networks.length !== 1)) continue;
      const key = `${r.sameNetwork ? w.networks[0] : ""}|${r.sameTools ? w.tools : ""}`;
      const set = sets.get(key);
      if (set) set.push(w); else sets.set(key, [w]);
    }
    for (const set of sets.values()) for (const w of matchesOf(set, r)) out.set(w.payer, r.label);
  }
  return out;
}

// The wallets of one set that meet the rule's conditions on a set.
function matchesOf(set, r) {
  let left = set;
  if (r.firstDaySpan) {
    const rows = [...left].sort((a, b) => a.firstDay - b.firstDay), keep = new Set();
    for (let i = 0, j = 0; i < rows.length; i++) {
      while (j + 1 < rows.length && rows[j + 1].firstDay - rows[i].firstDay < r.firstDaySpan) j++;
      if (j - i + 1 >= r.minWallets) for (let k = i; k <= j; k++) keep.add(rows[k]);
    }
    left = [...keep];
  }
  if (r.sharedDays) {
    const near = (a, b) => { let both = 0; for (const d of a.days) if (b.days.has(d)) both++; return both / (a.days.size + b.days.size - both) >= r.sharedDays; };
    left = left.filter((a) => left.filter((b) => near(a, b)).length >= r.minWallets);
  }
  return left.length >= r.minWallets ? left : [];
}
