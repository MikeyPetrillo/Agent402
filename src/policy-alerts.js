// Policy change alerts: a buyer names a site and the policy fields to watch
// (policy-finder's topics), and gets a signed POST whenever one of those
// fields changes value, with the old value, the new one and the quote.
//
// THE STORE is a third store of src/price-webhooks.js (its `kind`): the URL
// check, the registrant's cap, "kept only when its call settles", the
// signature, the retries and the delivery turn are that code. An alert keeps
// the site, its topics, the page bound and the field values it last saw
// (policy text a business publishes, never a visitor's data).
//
// THE BASELINE is read when the alert is made (prepare): one policy-finder run
// over the site. A site with no page that can be read refuses the alert
// before settlement, so nothing is charged.
//
// ONE CHECKER (run once a minute under one lease): at most CHECKS_PER_TURN
// alerts whose last check is CHECK_EVERY_MS old are read again, oldest first,
// each a policy-finder run held to its own budget (src/tools/policy-finder-kit.js,
// robots.txt honored, one registrable domain). The check time is written
// before the site is read, so a store that is down reads nothing. A change is
// queued with its delivery and the new baseline in one store write. A run that
// reads no page changes nothing and is tried at the next check.
import { randomBytes } from "node:crypto";
import { createJsonDocument } from "./json-document.js";
import { leased } from "./state-db.js";
import { contained } from "./contained-turn.js";
import { createPriceWebhooks, bodyOf, emptyBody, liveAt, signingKeyOf } from "./price-webhooks.js";
import { runPolicyFinder, MAX_PAGES } from "./tools/policy-finder-kit.js";
import { fieldsForTopics, changesSince } from "./tools/policy-finder-text.js";

export const POLICY_ALERT_SLUG = "policy-alert";
export const POLICY_ALERTS_DOC = "policy-alerts";
export const POLICY_ALERT_CANCEL_PATH = "/api/policy-alert/cancel";
export const EVENT_POLICY_CHANGED = "policy.changed";
/** One alert's life: its price covers this many days of checks. */
export const POLICY_ALERT_DAYS = 30;
export const CHECK_EVERY_MS = 24 * 60 * 60_000;
export const CHECKS_PER_TURN = 3;
/** Pages one check may read (the alert's maxPages, at most this). */
export const ALERT_MAX_PAGES = 8;
export const ALERT_DEFAULT_PAGES = 6;
const DAY_MS = 86_400_000;
const envInt = (name, dflt, env) => { const n = Number(env[name]); return Number.isInteger(n) && n > 0 ? n : dflt; };
/** The most alerts this server keeps (each is a site read once a day). */
export const policyAlertsMax = (env = process.env) => envInt("POLICY_ALERT_MAX", 2000, env);
const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

/** The longest "site" an alert takes (its inputSchema maxLength). */
export const POLICY_ALERT_SITE_MAX_CHARS = 2048;

export function parsePolicyAlert(input) {
  const raw = typeof input?.site === "string" ? input.site.trim() : "";
  // Length first, whatever the value's form: one more character than the cap
  // is refused as any longer value is.
  if (raw.length > POLICY_ALERT_SITE_MAX_CHARS) throw bad(`"site" is longer than ${POLICY_ALERT_SITE_MAX_CHARS} characters`);
  let site;
  try { site = new URL(raw); } catch { throw bad('"site" is required: any page of the site whose policies to watch'); }
  if (site.protocol !== "https:" && site.protocol !== "http:") throw bad('"site" must be an http or https page');
  site.hash = "";
  const { fields } = fieldsForTopics(input?.topics);
  const topics = input?.topics === undefined || input?.topics === null ? null : [].concat(input.topics).map((t) => String(t).trim().toLowerCase());
  let maxPages = ALERT_DEFAULT_PAGES;
  if (input?.maxPages !== undefined && input?.maxPages !== null) {
    if (!Number.isInteger(input.maxPages) || input.maxPages < 1 || input.maxPages > Math.min(ALERT_MAX_PAGES, MAX_PAGES)) throw bad(`"maxPages" must be a whole number from 1 to ${ALERT_MAX_PAGES}`);
    maxPages = input.maxPages;
  }
  if (!fields.length) throw bad('"topics" names no field to watch');
  return { site: site.href, topics, maxPages };
}

/** The values a policy-finder answer holds, field by field (null for a field not stated). */
export const valuesOf = (current) => Object.fromEntries(Object.entries(current || {}).map(([f, v]) => [f, v?.conflict ? { conflict: v.values.map((x) => x.value) } : v?.value ?? null]));

const kindOf = ({ read }) => Object.freeze({
  log: "policy-alerts", one: "policy change alert", many: "policy change alerts", prefix: "pa",
  event: EVENT_POLICY_CHANGED, unsubscribePath: POLICY_ALERT_CANCEL_PATH, renews: false, once: false,
  lifeMs: () => POLICY_ALERT_DAYS * DAY_MS, hardMax: policyAlertsMax,
  fields: parsePolicyAlert,
  prepareOnDocHost: true,
  prepare: async ({ site, topics, maxPages }) => {
    const out = await read({ url: site, topics: topics ?? undefined, maxPages });
    return { base: valuesOf(out.current), pages: out.pagesFound.map((p) => p.url).slice(0, MAX_PAGES) };
  },
  shown: (sub) => ({ site: sub.site, topics: sub.topics || "common", maxPages: sub.maxPages, checkEveryHours: CHECK_EVERY_MS / 3_600_000, ...(sub.base ? { watching: sub.base, untrustedContent: true } : {}) }),
  // The values watched and every change quote the site's own words: marked
  // untrusted, as policy-finder's answer over the same text is.
  content: (_body, item, sub) => (Array.isArray(item.changes) && item.changes.length ? { site: sub.site, changes: item.changes, untrustedContent: true, checkedAt: new Date(item.at).toISOString() } : null),
});

/** When an alert's site was last read: its last check, else when it was made (the baseline read). */
const lastCheck = (s) => Number(s.checkedAt) || Number(s.at) || 0;

/** One policy-finder run for an alert, with no payment (the alert's price covers it). */
const readSite = (input) => runPolicyFinder(input, null);

// Whether any alert is due a check at `t`, and whether the store's sweep
// (src/price-webhooks.js) would change anything: the same tests, read only.
const anyDue = (body, t) => Object.values(body.subs).some((s) => s && typeof s === "object" && liveAt(s, t) && t - lastCheck(s) >= CHECK_EVERY_MS);
function sweepWanted(body, t) {
  for (const sub of Object.values(body.subs)) {
    if (!sub || typeof sub !== "object" || !Number.isFinite(sub.exp) || sub.exp <= t) return true;
    if (sub.pending && sub.pending <= t) return true;
    if (sub.renew && !(sub.renew.until > t)) return true;
  }
  return (body.queue || []).some((q) => !body.subs[q.sub]);
}

export function createPolicyAlerts({ doc, now = () => Date.now(), read = readSite, log = console.warn, ...rest }) {
  const store = createPriceWebhooks({ doc, now, log, kind: kindOf({ read }), ...rest });
  let checking = false;

  /** Read again the alerts that are due (at most CHECKS_PER_TURN) and queue their changes. */
  async function check() {
    if (checking) return { busy: true };
    checking = true;
    try {
      const t = now();
      const got = await doc.read({ quiet: true });
      if (!got?.ok) return { skipped: "unread" };
      const seen = bodyOf(got.body);
      if (!Object.keys(seen.subs).length) return { none: true };
      // Nothing due and nothing to sweep (read, never changed, here): no write.
      // A minutely turn otherwise rewrote the whole document every time.
      if (!anyDue(seen, t) && !sweepWanted(seen, t)) return { checked: 0, changed: 0, failed: 0 };
      // Marked first: a store that cannot take the mark reads no site.
      let due = [];
      const r = await doc.update((b) => {
        const cur = bodyOf(b);
        store.sweep(cur, t, { expired: 0, unsettled: 0 });
        due = Object.entries(cur.subs).filter(([, s]) => liveAt(s, t) && t - lastCheck(s) >= CHECK_EVERY_MS)
          .sort(([, a], [, b2]) => lastCheck(a) - lastCheck(b2)).slice(0, CHECKS_PER_TURN).map(([id, s]) => ({ id, site: s.site, topics: s.topics, maxPages: s.maxPages }));
        for (const d of due) cur.subs[d.id].checkedAt = t;
        return cur;
      }, { fallback: emptyBody() });
      if (!r?.ok) return { skipped: "unsaved" };
      let changed = 0, failed = 0;
      for (const d of due) {
        let out;
        try { out = await read({ url: d.site, topics: d.topics ?? undefined, maxPages: d.maxPages }); }
        catch (e) { failed++; log(`[policy-alerts] a check read no page (${String(e?.statusCode || "")} ${String(e?.message || e).slice(0, 80)})`); continue; }
        const now2 = now();
        await doc.update((b) => {
          const cur = bodyOf(b);
          const sub = cur.subs[d.id];
          if (!sub || !liveAt(sub, now2)) return cur;
          // A field this check did not reach (not_on_pages_read: its page timed
          // out or was not read) is no change, and its last value stays the baseline.
          const reached = Object.fromEntries(Object.entries(out.current || {}).filter(([, v]) => v?.state !== "not_on_pages_read"));
          const changes = changesSince(Object.fromEntries(Object.entries(sub.base || {}).map(([f, v]) => [f, { value: v }])), Object.fromEntries(Object.entries(reached).map(([f, v]) => [f, { ...v, value: valuesOf({ [f]: v })[f] }])));
          if (!changes.length) return cur;
          sub.base = { ...(sub.base || {}), ...valuesOf(reached) };
          cur.queue.push({ k: `pad_${randomBytes(12).toString("hex")}`, sub: d.id, at: now2, tries: 0, next: now2, changes: changes.slice(0, 40) });
          changed++;
          return cur;
        }, { fallback: emptyBody() });
      }
      return { checked: due.length, changed, failed };
    } finally { checking = false; }
  }

  async function run() {
    const checked = await check();
    if (checked.none) return { checked };
    return { checked, delivered: await store.deliverDue() };
  }

  return { ...store, check, run };
}

let instance = null;
export function policyAlerts() {
  return (instance ||= createPolicyAlerts({ doc: createJsonDocument({ name: POLICY_ALERTS_DOC, file: process.env.POLICY_ALERTS_FILE || "/data/policy-alerts.json", log: () => {} }) }));
}
let timer = null;
/** Start the checker (leased, so one replica runs it); nothing without a signing key. */
export function startPolicyAlerts({ intervalMs = 60_000 } = {}) {
  if (!signingKeyOf() || timer) return false;
  const turn = leased("policy-alerts", { ttlMs: 5 * 60_000 }, () => policyAlerts().run());
  timer = setInterval(contained("policy-alerts", () => turn()), intervalMs);
  timer.unref?.();
  return true;
}
export function __resetPolicyAlertsForTest() { if (timer) clearInterval(timer); timer = null; instance = null; }
