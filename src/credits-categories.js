// The tool categories a credits key may be kept from buying: the holder's
// "May not buy" rule, set on the balance page beside the key's spending limits
// (src/credits-account.js POST /limits) and read by the credits gate before
// any hold (src/credits.js authorizeOn). The categories are the catalog's own
// (src/pages.js CATEGORIES, the ones /tools lists): no second taxonomy. Only a
// category that holds a tool a credits key pays for is offered, since a rule
// on any other would refuse nothing.
import { creditsPay } from "./credits-coverage.js";
import { packStepsOf } from "./pack-step-guards.js";
import { ALSO_COUNTS_UNDER, creditsAlsoCountsUnder } from "./credits-also-counts.js";

export { ALSO_COUNTS_UNDER, creditsAlsoCountsUnder };

/** The categories offered on the balance page, as [{ id, label }] in the
 *  order `labels` lists them. `labels`: { key: { label } } (CATEGORIES). */
export function creditsCategories(catalog, labels) {
  const used = new Set();
  for (const def of Object.values(catalog || {})) {
    if (def && typeof def.category === "string" && creditsPay(def)) used.add(def.category);
  }
  return Object.entries(labels || {}).filter(([id]) => used.has(id)).map(([id, v]) => ({ id, label: String(v?.label || id) }));
}

/** What the credits gate reads of one catalog entry: its category key and the
 *  label a refusal names it by, or nothing for an entry with no category. */
export function creditsCategoryOf(def, labels) {
  const id = typeof def?.category === "string" ? def.category : "";
  if (!id) return {};
  return { category: id, categoryLabel: String((labels && Object.hasOwn(labels, id) ? labels[id]?.label : "") || id) };
}

// A tool that uses other tools or their data for its one payment (a skill pack its steps,
// a bundle its legs, a batch the tool it was asked to run) is bought with
// every topic those tools are in: a "May not buy" tick on any of them refuses
// it, or the tick would be passed by buying the same tool inside another.
// Packs are read from their step lists (src/pack-step-guards.js); every other
// tool with a fixed list registers it here (server.js, beside the catalog).
const RUNS = new Map(); // slug -> the slugs of the tools it runs
const SOMETIMES = new Map(); // slug -> those of them it uses only for some inputs
// Marks a declared tool as one the outer tool uses only for some inputs (a
// voiceover that was asked for, one tier of two). The refusal is the same and
// comes as early; only its sentence differs ("can use", not "uses"), so it
// stays true of a call that would not have reached that tool.
const sometimes = (slug) => Object.freeze({ slug, sometimes: true });

// Every tool outside the packs, the bundles and the signal feed that runs
// another tool's handler in process (through innerTool, src/inner-tool.js),
// with the tools it may run, and every tool that returns another tool's data
// through code the two kits share. scripts/test-inner-tools.js reads src/tools and
// fails when a kit that does so names a tool this table does not, so a new
// one cannot ship undeclared; a tool that is missed all the same is stopped
// mid-run by the net in src/inner-tool.js and never charged.
const CHAT = ["v1-chat"];
const DOMAIN_PROBES = ["email-deliverability", "tls-cert", "http-headers", "cert-transparency", "tech-stack", "whois"];
// A tool that searches the web through its own pipeline returns the kind of
// data the web search tool sells, so it declares that tool: the web topic
// ticked refuses it as it refuses a search.
const WEB = "search";
const FILINGS = ["edgar-filings", "edgar-insider-trades", "edgar-company-concept", "stock-quote", WEB];
export const TOOL_RUNS = Object.freeze({
  "domain-audit": DOMAIN_PROBES,
  "domain-audit-pro": DOMAIN_PROBES,
  dossier: FILINGS,
  "dossier-max": FILINGS,
  "ipo-report": ["edgar-recent-ipos"],
  // One feed, or all three, by the "scope" asked for.
  "recall-report": [sometimes("drug-recalls"), sometimes("food-recalls"), sometimes("device-recalls")],
  "token-brief": ["sol-token-safety", "sol-token-report", "sol-token-pairs", "sol-price"],
  // The scan is the deeper tier's, and only for a token with verified source.
  "token-risk": [sometimes("solidity-scan"), "token-safety"],
  "token-risk-pro": [sometimes("solidity-scan"), "token-safety", WEB],
  "climate-risk-report": ["climate-projection", "flood-outlook"],
  "launch-check": ["html-select", "sitemap", "http-headers", "http-check", "tls-cert", "robots-check", "email-deliverability"],
  // One voice tier of the two, by the "tier" asked for.
  dub: ["v1-chat", sometimes("tts"), sometimes("tts-hd")],
  // A tool that returns another tool's data through code the two share (no
  // handler runs) declares that tool too: its holder ticked that data.
  "fund-report": ["edgar-13f-holdings", WEB],
  "fund-report-max": ["edgar-13f-holdings", WEB],
  "insider-report": ["edgar-insider-trades"],
  "filing-report": ["edgar-filings", "edgar-insider-trades"],
  "contractor-report": ["federal-awards"],
  // The insider part runs only when the company has recent insider filings.
  "ticker-pack": ["dossier", sometimes("insider-report")],
  // Images can be turned off in the request.
  "linkedin-article": ["research", sometimes("v1-images-fast")],
  // Only when a voiceover is asked for.
  "video-join": [sometimes("tts-lite")],
  research: [WEB],
  "research-pro": [WEB],
  "research-max": [WEB],
  "market-brief": [WEB],
  "v1-chat-grounded": [WEB],
  summarize: CHAT,
  "image-describe": CHAT,
  "pdf-summarize": CHAT,
  "redact-chat": ["v1-chat", "redact"],
  "v1-chat-nano-gemini": ["v1-chat-nano"],
  "v1-chat-auto-gemini": ["v1-chat-auto"],
  "v1-chat-gemini": CHAT,
  "v1-chat-pro-gemini": ["v1-chat-pro"],
  "v1-chat-premium-gemini": ["v1-chat-premium"],
  "v1-chat-metered-gemini": ["v1-chat-metered"],
});

/** Register the tools some tools run: an iterable of [slug, [slug | sometimes(slug), ...]]. Lists for one slug add up. */
export function registerCreditsRuns(entries) {
  for (const [slug, slugs] of entries || []) {
    if (typeof slug !== "string" || !slug) continue;
    const all = new Set(RUNS.get(slug) || []), some = new Set(SOMETIMES.get(slug) || []);
    for (const x of slugs || []) {
      const s = typeof x === "string" ? x : x?.slug;
      if (typeof s !== "string" || !s) continue;
      all.add(s);
      if (x?.sometimes === true) some.add(s);
    }
    RUNS.set(slug, Object.freeze([...all]));
    if (some.size) SOMETIMES.set(slug, Object.freeze([...some]));
  }
}

registerCreditsRuns(Object.entries(TOOL_RUNS));

/** The slugs of the tools the tool `slug` runs itself (not theirs in turn). */
export function creditsRunsOf(slug) {
  const all = new Set(packStepsOf(slug)?.slugs || []);
  for (const s of RUNS.get(slug) || []) all.add(s);
  return [...all];
}

/** Those of creditsRunsOf(slug) the tool uses only for some inputs. */
export function creditsSometimesOf(slug) {
  return [...new Set([...(packStepsOf(slug)?.sometimes || []), ...(SOMETIMES.get(slug) || [])])];
}

/** What the credits gate reads of one call: the entry's own category and
 *  label (creditsCategoryOf), and `categories`, every topic the call buys as
 *  [{ id, label, tool? }], its own first, then each tool it runs and each
 *  tool those run. `tool` names the run tool a topic came from; the entry's
 *  own has none. `optional` marks a topic only a sometimes-used tool brings,
 *  `also` one a tool counts under without being filed there. `defOf(slug)` answers a catalog entry; `picked` are the
 *  slugs this one request asked the entry to run (a batch's tool), or
 *  { slug, sometimes: true } for one the request only makes possible. */
export function creditsTopicsOf(def, labels, defOf, picked = []) {
  const own = creditsCategoryOf(def, labels);
  const topics = [], ids = new Set();
  const labelOf = (id) => String((labels && Object.hasOwn(labels, id) ? labels[id]?.label : "") || id);
  // A tool's filed topic, then those it also counts under.
  const bring = (slug, filed, more) => {
    if (filed.category && !ids.has(filed.category)) { ids.add(filed.category); topics.push({ id: filed.category, label: filed.categoryLabel, ...more }); }
    for (const id of creditsAlsoCountsUnder(slug)) if (!ids.has(id)) { ids.add(id); topics.push({ id, label: labelOf(id), ...more, also: true }); }
  };
  bring(def?.slug, own, {});
  // Twice: first only the tools every call uses, then all of them, so a topic
  // is marked `optional` only when no always-used tool brings it.
  for (const all of [false, true]) {
    const seen = new Set([def?.slug]), queue = [];
    const add = (from) => { const some = all ? null : new Set(creditsSometimesOf(from)); for (const s of creditsRunsOf(from)) if (all || !some.has(s)) queue.push(s); };
    add(def?.slug);
    for (const x of picked || []) {
      const s = typeof x === "string" ? x : x?.slug;
      if (typeof s === "string" && s && (all || x?.sometimes !== true)) queue.push(s);
    }
    for (let i = 0; i < queue.length; i++) {
      const slug = queue[i];
      if (seen.has(slug)) continue;
      seen.add(slug);
      bring(slug, creditsCategoryOf(typeof defOf === "function" ? defOf(slug) : null, labels), { tool: slug, ...(all ? { optional: true } : {}) });
      add(slug);
    }
  }
  return { ...own, ...(topics.length ? { categories: topics } : {}) };
}
