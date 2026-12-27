// Per-agent counts for the tollbooth's stats: which listed agents make up the
// traffic, which known free agents visit, and which non-browser user-agents
// the lists do not know.
//
// Aggregate only. A count per name; no request, path, time or address is
// kept. Bounded maps:
//   charged     listed agents the settings charge, by list entry
//   notCharged  known AI agents the settings leave free (the free list, or a
//               group outside the preset), by list entry
//   known       agents the gate leaves free by design, in three groups
//               (search engines, link previews, monitors), by list entry
//   unmatched   non-browser user-agents no list entry matches, by the
//               product name read from the user-agent (agentLabel), with one
//               sample of the text as it was sent
//   paid        payments that settled, by the name of the agent that made
//               them (the list entry, else the product name it gives)
//   split       the same requests as `charged`, by what became of them (PARTS)
//   days        requests of named agents by UTC day and by what became of
//               them: the last 14 days, at most 40 names a day
//
// A User-Agent is the client's own word, so the unmatched text is treated as
// hostile: printable ASCII only (control characters and everything else
// dropped), the label cut to 60 characters and the sample to 120, and the
// map holds at most 200 names, so a flood of invented user-agents cannot grow
// memory. When the map is full a new name takes the place of the smallest
// count, whose requests move to `other`. A count is therefore a floor: a name
// that was pushed out and came back starts again at 1. Any page that shows
// the text must still escape it (dashboard.js does).
//
// No node:* imports: the edge gate uses this file too.

export const AGENT_TOP_N_DEFAULT = 20;
export const AGENT_TOP_N_MAX = 100;
export const AGENT_TEXT_MAX = 120;
export const AGENT_LABEL_MAX = 60;
const MAX_UNMATCHED = 200;
const MAX_LISTED = 600;
export const NO_USER_AGENT = "(no user-agent)";

/** Text safe to keep and show as a name: printable ASCII, runs of spaces
 *  folded, at most `max` characters ("..." marks a cut). At most 4096
 *  characters of the input are read. */
export function cleanAgentText(value, max = AGENT_TEXT_MAX) {
  const s = String(value ?? "");
  const end = Math.min(s.length, 4096);
  let out = "";
  let lastSpace = true;
  let cut = false;
  for (let i = 0; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) continue;
    if (c === 0x20) { if (lastSpace) continue; lastSpace = true; } else lastSpace = false;
    if (out.length >= max) { cut = true; break; }
    out += s[i];
  }
  out = out.trim();
  return cut ? `${out}...` : out;
}

/** The unmatched list's size from a setting: 20 when unset or unreadable,
 *  0 (the list is off: nothing is recorded) to 100. */
export function agentTopN(value) {
  if (value === undefined || value === null || value === "") return AGENT_TOP_N_DEFAULT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return AGENT_TOP_N_DEFAULT;
  return Math.min(n, AGENT_TOP_N_MAX);
}

// A browser sends "Mozilla/5.0 ..." and names no bot and no contact URL.
// CUBOT is a phone maker: its name in a browser's User-Agent is a phone model.
const PHONE_MODELS = /\bcubot\b/gi;
const AUTOMATION_HINT = /bot|crawl|spider|scrap|fetch|\+https?:\/\//i;
/** Whether a user-agent reads as something other than a browser: no
 *  "Mozilla/5.0", or a browser-like string that names a bot, crawler,
 *  spider, scraper or fetcher, or carries a "+http" contact URL. A reading of
 *  the text, not proof of what sent it. */
export function isNonBrowserAgent(userAgent) {
  const ua = String(userAgent || "").slice(0, 4096);
  if (!ua.trim()) return true;
  return !/mozilla\/5\.0/i.test(ua) || AUTOMATION_HINT.test(ua.replace(PHONE_MODELS, ""));
}

// Product tokens every browser sends, and the platform words around them.
// None of them names the client, so none is a label.
const GENERIC_TOKENS = new Set(("mozilla applewebkit khtml gecko chrome chromium safari version mobile firefox edg edge edga edgios opr opera crios fxios " +
  "like compatible linux android windows macintosh intel mac os x11 win64 x64 wow64 iphone ipad ipod cpu build nt rv trident msie ubuntu fedora " +
  "samsungbrowser nexus pixel arm64 aarch64 x86_64 i686 amd64 en us en-us http https www com org net").split(" "));
const NAME_HINT = /bot|crawl|spider|scrap|fetch|index|agent|monitor|check|archiv|search|preview|reader|feed|harvest|scan|probe|http|client/i;

/**
 * The product name(s) a user-agent gives for itself, as a short label:
 * "SomeIndexer" for "Mozilla/5.0 (Linux; Android 6.0.1; ...) ... (compatible;
 * SomeIndexer/2.1; +https://example.com/bot)". A string that does not open
 * with "Mozilla/" is labeled by its first product token ("curl" for
 * "curl/8.7.1"). A browser-like string is labeled by the tokens that read as
 * automation (bot, crawler, spider, fetcher and the like), else by the name
 * after "compatible;", else by its first tokens that are not a browser's own.
 * Versions are left out, so one product is one row. At most two names, at
 * most 60 characters; the whole user-agent (up to 4096 characters) is read,
 * so a name past the 120-character cut of the sample still shows.
 * @param {string} userAgent
 * @returns {string}
 */
export function agentLabel(userAgent) {
  const s = cleanAgentText(userAgent, 4096).replace(/\.\.\.$/, "");
  if (!s) return NO_USER_AGENT;
  // The label of a string that names no product: its own first characters.
  const head = s.slice(0, 40);
  const browserLike = /^mozilla\//i.test(s);
  // Contact URLs and addresses name the operator's site, not the product.
  const text = s.replace(/\+?https?:\/\/[^\s);,]+/gi, " ").replace(/[^\s(;,]+@[^\s);,]+/g, " ");
  const tokens = text.match(/[A-Za-z][A-Za-z0-9._-]{1,48}(?:\/[0-9A-Za-z][0-9A-Za-z._-]{0,24})?/g) || [];
  const names = [];
  for (const t of tokens) {
    const name = t.split("/")[0].replace(/[._-]+$/, "");
    if (name.length < 2 || GENERIC_TOKENS.has(name.toLowerCase()) || names.includes(name)) continue;
    names.push(name);
    if (names.length >= 40) break;
  }
  let pick;
  if (!browserLike) pick = names.slice(0, 1);
  else {
    const hinted = names.filter((n) => NAME_HINT.test(n));
    const compat = (/compatible;\s*([A-Za-z][A-Za-z0-9._-]{1,48})/i.exec(text) || [])[1];
    pick = hinted.length ? hinted.slice(0, 2) : compat && !GENERIC_TOKENS.has(compat.toLowerCase()) ? [compat] : names.slice(0, 2);
  }
  const label = pick.join(", ").slice(0, AGENT_LABEL_MAX);
  return label || head;
}

/** What became of a request of an agent the settings charge. Every one is
 *  exactly one of: watched (let through, watching only), asked (told to pay,
 *  with no payment sent), solved (a proof-of-work), paid (got its page for a
 *  payment), notServed (sent a payment and got no page), freeFile (read a
 *  free path). */
export const PARTS = Object.freeze(["watched", "asked", "solved", "paid", "notServed", "freeFile"]);
const KINDS = { paid: "d", charged: "c", notCharged: "n", unmatched: "u", search: "s", preview: "p", monitor: "m", "split.watched": "w", "split.asked": "a", "split.solved": "v", "split.paid": "b", "split.notServed": "x", "split.freeFile": "f" };
const KIND_OF = Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [v, k]));
/** The parts a day's row can hold: PARTS, and free (an agent nobody charges). */
const DAY_PARTS = Object.freeze([...PARTS, "free"]);
export const DAYS_KEPT = 14;
export const DAY_NAMES = 40;
export const OTHERS = "(others)";
const MAX_DAYS = 32; // records arrive in any order: cut to DAYS_KEPT when read
export const utcDay = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
/** The known free groups, in the order the stats show them. */
export const KNOWN_GROUPS = Object.freeze(["search", "preview", "monitor"]);
// Between the label and the sample in a durable field name.
const FIELD_SEP = " :: ";
export const AGENT_FIELD_PREFIX = "agent:";
/** The flat counter name a durable sink stores one agent count under. An
 *  unmatched user-agent is stored as its label, then a sample of the text. */
export const agentField = (kind, name) => kind === "unmatched"
  ? `${AGENT_FIELD_PREFIX}u:${agentLabel(name)}${FIELD_SEP}${cleanAgentText(name)}`
  : `${AGENT_FIELD_PREFIX}${KINDS[kind]}:${cleanAgentText(name)}`;

const sorted = (map) => [...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

/** A bounded tally of agent counts. */
export function createAgentTally() {
  const maps = { paid: new Map(), charged: new Map(), notCharged: new Map(), search: new Map(), preview: new Map(), monitor: new Map() };
  const unmatched = new Map(); // label -> { count, sample }
  let other = 0; // requests of unmatched names no longer held
  const split = new Map(); // name -> { part: count }
  const days = new Map();  // "2026-01-31" -> name -> { part: count }
  const bump = (map, name, part, count, max) => {
    let row = map.get(name);
    if (!row) {
      if (map.size >= max) { if (max !== DAY_NAMES) return; name = OTHERS; }
      row = map.get(name);
      if (!row) map.set(name, row = Object.create(null));
    }
    row[part] = (row[part] || 0) + count;
  };
  function addDay(day, name, part, count) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !DAY_PARTS.includes(part) || !(Number.isFinite(count) && count > 0)) return;
    if (!days.has(day)) {
      if (days.size >= MAX_DAYS) { const first = [...days.keys()].sort()[0]; if (day <= first) return; days.delete(first); }
      days.set(day, new Map());
    }
    bump(days.get(day), name, part, count, DAY_NAMES);
  }
  function addSplit(name, part, count) {
    if (!PARTS.includes(part) || !(Number.isFinite(count) && count > 0)) return;
    bump(split, name, part, count, MAX_LISTED);
  }
  function addUnmatched(label, sample, count) {
    const key = cleanAgentText(label, AGENT_LABEL_MAX).replace(/\.\.\.$/, "") || NO_USER_AGENT;
    const have = unmatched.get(key);
    if (have) { have.count += count; return; }
    if (unmatched.size >= MAX_UNMATCHED) {
      let minKey = null, min = Infinity;
      for (const [k, v] of unmatched) { if (v.count < min) { min = v.count; minKey = k; if (min <= 1) break; } }
      unmatched.delete(minKey);
      other += min;
    }
    unmatched.set(key, { count, sample: cleanAgentText(sample) || key });
  }
  /** Count one request. For "unmatched", `name` is the user-agent as sent:
   *  its label is the row, and the text (cut to 120) is kept as a sample.
   *  `day` is the UTC day it is written under ("" for none). */
  function add(kind, name, n = 1, day = utcDay()) {
    const count = Number(n);
    if (!Number.isFinite(count) || count <= 0) return;
    if (kind === "unmatched") return addUnmatched(agentLabel(name), name, count);
    const key = cleanAgentText(name);
    if (!key) return;
    if (kind.startsWith("split.")) { const part = kind.slice(6); addSplit(key, part, count); if (day) addDay(day, key, part, count); return; }
    const map = maps[kind];
    if (!map) return;
    if (day && kind !== "charged" && kind !== "paid") addDay(day, key, "free", count);
    const have = map.get(key);
    if (have !== undefined) { map.set(key, have + count); return; }
    if (map.size < MAX_LISTED) map.set(key, count);
  }
  /** Take one back (an owner's mark undone). */
  const less = (kind, name) => { const map = maps[kind], key = cleanAgentText(name), n = map?.get(key); if (n > 1) map.set(key, n - 1); else map?.delete(key); };
  /** Read one flat field ("agent:c:GPTBot") from a durable record. */
  function addField(field, n, day = "") {
    const f = String(field);
    if (!f.startsWith(AGENT_FIELD_PREFIX) || f.length > AGENT_FIELD_PREFIX.length + 2 + AGENT_LABEL_MAX + FIELD_SEP.length + AGENT_TEXT_MAX + 6) return;
    const kind = KIND_OF[f[AGENT_FIELD_PREFIX.length]];
    if (!kind || f[AGENT_FIELD_PREFIX.length + 1] !== ":") return;
    const rest = f.slice(AGENT_FIELD_PREFIX.length + 2);
    const count = Number(n);
    if (kind !== "unmatched") return add(kind, rest, n, day);
    if (!Number.isFinite(count) || count <= 0) return;
    const cut = rest.indexOf(FIELD_SEP);
    // A record written before labels existed holds the text alone.
    if (cut < 0) return addUnmatched(agentLabel(rest), rest, count);
    addUnmatched(rest.slice(0, cut), rest.slice(cut + FIELD_SEP.length), count);
  }
  /** One unmatched row from a snapshot ({ label, userAgent, count }). */
  function addRow(row) {
    if (!row || typeof row !== "object") return;
    const count = Number(row.count);
    if (!Number.isFinite(count) || count <= 0) return;
    const sample = cleanAgentText(row.userAgent);
    const label = typeof row.label === "string" && row.label.trim() ? row.label : agentLabel(sample);
    addUnmatched(label, sample, count);
  }
  const addOther = (n) => { const v = Number(n); if (Number.isFinite(v) && v > 0) other += v; };
  function snapshot(topN = AGENT_TOP_N_DEFAULT) {
    const top = Math.max(0, Math.min(Number(topN) || 0, MAX_UNMATCHED));
    const all = [...unmatched].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1));
    const shown = all.slice(0, top);
    const rest = all.slice(top).reduce((sum, [, v]) => sum + v.count, 0);
    return {
      charged: Object.fromEntries(sorted(maps.charged)),
      paid: Object.fromEntries(sorted(maps.paid)),
      split: Object.fromEntries([...split].map(([k, v]) => [k, { ...v }])),
      days: Object.fromEntries([...days.keys()].sort().reverse().slice(0, DAYS_KEPT).map((d) => [d, Object.fromEntries([...days.get(d)].map(([k, v]) => [k, { ...v }]))])),
      notCharged: Object.fromEntries(sorted(maps.notCharged)),
      known: Object.fromEntries(KNOWN_GROUPS.map((g) => [g, Object.fromEntries(sorted(maps[g]))])),
      unmatched: shown.map(([label, v]) => ({ label, userAgent: v.sample, count: v.count })),
      unmatchedOther: other + rest,
      topN: Math.min(top, AGENT_TOP_N_MAX),
    };
  }
  /** Everything held, for a file that outlives the process (every unmatched row). */
  const dump = () => ({ ...snapshot(MAX_UNMATCHED), topN: undefined });
  /** How many names each map holds (what bounds the memory). */
  const held = () => ({ paid: maps.paid.size, charged: maps.charged.size, notCharged: maps.notCharged.size, known: maps.search.size + maps.preview.size + maps.monitor.size, unmatched: unmatched.size });
  return { add, less, addSplit, addDay, addField, addRow, addOther, snapshot, dump, held };
}

/** Copy an `agents` object from anywhere (a durable sink, a collector, a
 *  stats file) into a tally: names cleaned, counts numeric, sizes bounded. */
export function loadAgents(tally, agents) {
  const a = agents && typeof agents === "object" ? agents : {};
  const copy = (kind, src) => {
    if (!src || typeof src !== "object") return;
    let seen = 0;
    for (const k of Object.keys(src)) { if (++seen > MAX_LISTED) break; tally.add(kind, k, src[k], ""); }
  };
  // name -> { part: count }, through `put(name, part, count)`.
  const copyParts = (src, max, put) => {
    if (!src || typeof src !== "object") return;
    for (const k of Object.keys(src).slice(0, max)) {
      const name = cleanAgentText(k);
      if (name && src[k] && typeof src[k] === "object") for (const p of DAY_PARTS) put(name, p, Number(src[k][p]));
    }
  };
  copyParts(a.split, MAX_LISTED, tally.addSplit);
  if (a.days && typeof a.days === "object") for (const d of Object.keys(a.days).sort().slice(-MAX_DAYS)) copyParts(a.days[d], DAY_NAMES + 1, (name, p, n) => tally.addDay(d, name, p, n));
  copy("charged", a.charged);
  copy("paid", a.paid);
  copy("notCharged", a.notCharged);
  for (const g of KNOWN_GROUPS) copy(g, a.known && typeof a.known === "object" ? a.known[g] : null);
  const list = Array.isArray(a.unmatched) ? a.unmatched.slice(0, MAX_UNMATCHED) : [];
  for (const row of list) tally.addRow(row);
  tally.addOther(a.unmatchedOther);
  return tally;
}

/** An `agents` object from anywhere made safe and cut to `topN`. */
export function limitAgents(agents, topN = AGENT_TOP_N_DEFAULT) {
  return loadAgents(createAgentTally(), agents).snapshot(Math.min(Number(topN) || 0, AGENT_TOP_N_MAX));
}

/**
 * The same counts for a page anyone can read: the unmatched rows are left
 * out, because each one is text a visitor sent. What stays is counts by the
 * gate's own list entries, and how many requests the unmatched rows held.
 * Which agents paid, or tried to, is left out too.
 * `unmatchedHidden` says the rows exist and need a token to read.
 */
export function publicAgents(agents) {
  const a = agents && typeof agents === "object" ? agents : {};
  const rows = Array.isArray(a.unmatched) ? a.unmatched : [];
  const held = rows.reduce((sum, r) => sum + (Number(r && r.count) > 0 ? Number(r.count) : 0), 0);
  const { paid: _paid, ...rest0 } = a; // names a visitor gave itself, and who paid
  const quiet = (rows) => Object.fromEntries(Object.entries(rows && typeof rows === "object" ? rows : {}).map(([k, v]) => { const { paid: _p, notServed: _n, ...open } = v || {}; return [k, open]; }));
  if (a.split) rest0.split = quiet(a.split);
  if (a.days) rest0.days = Object.fromEntries(Object.entries(a.days).map(([d, rows]) => [d, quiet(rows)]));
  return { ...rest0, unmatched: [], unmatchedOther: (Number(a.unmatchedOther) || 0) + held, unmatchedHidden: true };
}

/** A stats object for a page anyone can read (see publicAgents). */
export function publicStats(stats) {
  const s = stats && typeof stats === "object" ? stats : {};
  const { alert: _alert, ...open } = s; // for the owner
  return s.agents ? { ...open, agents: publicAgents(s.agents) } : open;
}
