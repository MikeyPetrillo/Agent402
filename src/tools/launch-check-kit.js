// launch-check: one read of a website before it goes live. It runs the
// catalog's own site readers in process (headers, certificate, robots.txt,
// sitemap, mail records) and reads the page once, then answers one list of
// checks, each with what was found and how to fix it.
//
// Every read goes to the site the caller names and passes the same gates the
// single tools pass: the public-address check, and robots.txt before the page
// itself. A robots.txt that blocks us is a finding here, not a refusal: the
// page is then not read and its checks say so.
//
// `ready` is false while a check that blocks a launch fails, null when one of
// those could not be made, and true otherwise. A read that failed is never
// reported as a finding about the site.
//
// The checked page's own title, description, icon link and robots rules come
// back in `found`: text the site's owner wrote, so every answer carries the
// third-party marker (relaysStrangersText, src/tools/provenance.js).
import { KIT } from "./kit.js";
import { NETWORK_TOOLS } from "./network-kit.js";
import { NETWORK_TOOLS2 } from "./network-kit2.js";
import { HTML_TOOLS } from "./html-kit.js";
import { certCoversHost } from "./domain-audit-kit.js";
import { assertPublicUrl, safeFetch } from "./fetch-guard.js";
import { assertRobotsAllow, isRobotsRefusal } from "./robots-gate.js";
import { settleWithin } from "../report-synthesis.js";
import { registrableDomain } from "../operator-key.js";
import { relaysStrangersText } from "./provenance.js";

import { innerTool } from "../inner-tool.js";
const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const DEFS = [...KIT, ...NETWORK_TOOLS, ...NETWORK_TOOLS2, ...HTML_TOOLS];
const runTool = (slug, input) => innerTool(DEFS.find((t) => t.slug === slug))(input);
// The readers the catalog handler uses; a test swaps in stubs (__test.setRun).
let handlerRun = runTool;

const LEG_TIMEOUT_MS = 12_000;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const CERT_MIN_DAYS = 14;
const FOUND_MAX = 200;

const short = (v) => { const s = String(v ?? "").replace(/\s+/g, " ").trim(); return s.length > FOUND_MAX ? `${s.slice(0, FOUND_MAX)}...` : s; };
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return null; } };
const bare = (h) => String(h ?? "").replace(/^www\./, "");

// The page's head as plain facts, from the HTML worker's selector tool.
async function readPage(url, run) {
  await assertRobotsAllow(url);
  const { html } = await safeFetch(url, { maxBytes: PAGE_MAX_BYTES });
  const text = typeof html === "string" ? html : "";
  const { matches } = await run("html-select", { html: text, selector: "html, head > title, meta, head > link[rel]", limit: 200 });
  const meta = {};
  const links = [];
  let title = null;
  for (const { text: t, attrs } of matches) {
    const key = (attrs.name || attrs.property || "").toLowerCase();
    if (key && attrs.content) meta[key] ??= attrs.content;
    else if (attrs.rel) links.push({ rel: attrs.rel.toLowerCase().split(/\s+/), href: attrs.href || "" });
    // The html element comes first and a meta tag has no text: the title is
    // the first match with neither.
    else if (title === null && matches[0].text !== t && t) title = t;
  }
  return { text, title, meta, links };
}

/** Every check id launchChecks can answer, in its order: what catalog.search
 *  lists as this tool's `covers` (src/search-summary.js).
 *  scripts/test-search-summary.js holds it equal to the ids below. */
export const LAUNCH_CHECK_COVERS = Object.freeze(["answers", "https-redirect", "www-pair", "certificate", "robots-txt", "sitemap", "indexable", "canonical", "test-leftovers", "title", "description", "phone-layout", "share-card", "icon", "spf", "dmarc"]);

/** The checks, from what the reads found. Pure, for the test. */
export function launchChecks({ url, head, http, twin, tls, robots, robotsFile = null, sitemap, mail, page }) {
  const host = hostOf(url);
  const checks = [];
  const add = (id, blocks, leg, judge) => {
    const row = leg && !leg.ok ? { result: "not-checked", found: short(leg.error) } : judge();
    checks.push({ id, blocksLaunch: blocks, result: row.result, found: row.found, ...(row.fix && row.result !== "pass" ? { fix: row.fix } : {}) });
  };
  const verdict = (pass, found, fix, otherwise = "fail") => ({ result: pass ? "pass" : otherwise, found, fix });

  add("answers", true, head, () => verdict(head.data.status >= 200 && head.data.status < 300, `HTTP ${head.data.status} at ${short(head.data.finalUrl)}`, "Make the page answer with a 200 over https."));
  add("https-redirect", false, http, () => (http.data.up === true
    ? verdict(/^https:/.test(http.data.finalUrl), `http:// ends at ${short(http.data.finalUrl)}`, "Redirect http:// to https://.", "warn")
    : { result: "not-checked", found: "http:// did not answer" }));
  // Only a domain has a www address beside it; a subdomain does not.
  if (twin) add("www-pair", false, twin, () => verdict(twin.data.up === true && twin.data.status < 400 && bare(hostOf(twin.data.finalUrl)) === bare(host), twin.data.up === true ? `${twin.name} ends at ${short(twin.data.finalUrl)} (HTTP ${twin.data.status})` : `${twin.name} does not answer`, `Point ${twin.name} at the site and redirect one name to the other.`, "warn"));
  add("certificate", true, tls, () => {
    const days = tls.data.daysRemaining;
    const covers = certCoversHost(tls.data, host);
    const good = tls.data.chainTrusted !== false && covers !== false && days > 0;
    const found = `${tls.data.chainTrusted === false ? "not trusted" : "trusted"}, ${covers === false ? "does not cover" : "covers"} ${host}, ${days > 0 ? `${days} days left` : "expired"}`;
    return good && days <= CERT_MIN_DAYS ? { result: "warn", found, fix: "Renew the certificate, and check that renewal is automatic." } : verdict(good, found, "Install a trusted certificate that covers this name.");
  });
  // No robots.txt blocks nothing; one that answers an error may stop crawling.
  const noRobots = robotsFile?.ok && [404, 410].includes(robotsFile.data.status);
  const unread = robots.ok && robots.data.note && !noRobots;
  add("robots-txt", true, unread ? { ok: false, error: "robots.txt could not be read" } : robots, () => verdict(robots.data.allowed === true, robots.data.matchedRule ? `search crawlers: ${short(robots.data.matchedRule)}` : robots.data.note ? "no robots.txt, so nothing blocks search crawlers" : "nothing blocks search crawlers", "Remove the rule that blocks search crawlers from this page."));
  // A missing file or a page in its place is a finding; a read that failed is not.
  const noSitemap = !sitemap.ok && /HTTP 4(?:04|10)\b|did not return a sitemap/.test(sitemap.error);
  add("sitemap", false, noSitemap ? null : sitemap, () => (noSitemap ? { result: "warn", found: "none", fix: "Publish a sitemap.xml and name it in robots.txt." } : verdict(sitemap.data.count > 0, sitemap.data.count > 0 ? "found, with entries" : "found, with no entries", "List the site's pages in the sitemap.", "warn")));

  // A page robots.txt closes to us was not read: its checks were not made.
  add("indexable", true, page, () => {
    const rules = [head.ok ? head.data.headers?.["x-robots-tag"] : null, page.data.meta.robots, page.data.meta.googlebot].filter(Boolean).join(", ");
    return verdict(!/\b(?:noindex|none)\b/i.test(rules), rules ? short(rules) : "no rule against indexing", "Remove the noindex rule left from testing.");
  });
  add("canonical", false, page, () => {
    const href = page.data.links.find((l) => l.rel.includes("canonical"))?.href;
    let target = null;
    try { target = href ? new URL(href, url).hostname.toLowerCase() : null; } catch { target = "an address that cannot be read"; }
    return target === null
      ? { result: "warn", found: "none", fix: "Add a canonical link to the page's own address." }
      : verdict(bare(target) === bare(hostOf(head.ok ? head.data.finalUrl : url)), `points at ${short(target)}`, "Point the canonical link at this address, unless the other one is the page search should show.", "warn");
  });
  add("test-leftovers", false, page, () => {
    const left = [[/lorem ipsum/i, "placeholder text (lorem ipsum)"], [/https?:\/\/(?:localhost|127\.0\.0\.1)\b/i, "a link to localhost"]].filter(([re]) => re.test(page.data.text)).map(([, what]) => what);
    return verdict(!left.length, left.join(" and ") || "none found", "Remove it from the page.", "warn");
  });
  const text = (id, value, fix) => add(id, false, page, () => verdict(Boolean(value()), short(value()) || "none", fix, "warn"));
  text("title", () => page.data.title, "Add a title that says what the page is.");
  text("description", () => page.data.meta.description, "Add a meta description.");
  text("phone-layout", () => page.data.meta.viewport, "Add a viewport meta tag so phones lay the page out at their width.");
  text("share-card", () => page.data.meta["og:title"] && page.data.meta["og:image"], "Add og:title and og:image so a shared link shows a card.");
  text("icon", () => page.data.links.find((l) => l.rel.includes("icon") || l.rel.includes("apple-touch-icon"))?.href, "Declare an icon for browser tabs.");

  const mailless = mail.ok && !mail.data.mx?.count;
  const record = (id, r, good, fix) => add(id, false, mail, () => (mailless
    ? { result: "not-checked", found: "this name receives no mail" }
    : r()?.lookupError ? { result: "not-checked", found: short(r().lookupError) }
      : verdict(good(r()), r()?.hasRecord ? `record found${r().policy ? `, policy ${short(r().policy)}` : ""}` : "no record", fix, "warn")));
  record("spf", () => mail.data.spf, (r) => r?.hasRecord && r.valid, "Publish a valid SPF record naming who sends your mail.");
  record("dmarc", () => mail.data.dmarc, (r) => r?.hasRecord && r.valid, "Publish a DMARC record, starting at p=none with reports.");
  return checks;
}
/** The input checks of launch-check, run before payment and before any source is read. */
function readLaunchCheckInput(input) {
  const raw = typeof input.url === "string" ? input.url.trim() : "";
  if (!raw) throw bad(`"url" is required: the page to check, e.g. "https://example.com"`);
  if (raw.length > 2048) throw bad('"url" is at most 2048 characters');
  return { raw };
}

/** The call. `run` (a tool by slug) is the test seam for the single readers. */
export async function launchCheck(input = {}, run = runTool) {
  const { raw } = readLaunchCheckInput(input);
  const given = await assertPublicUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  const at = new URL(given);
  if (at.port) throw bad(`"url" must use the standard https port: a launch check reads the public site`);
  at.protocol = "https:";
  at.hash = "";
  const url = at.href;
  const host = at.hostname;
  const domain = registrableDomain(host);
  const twinName = host === domain ? `www.${host}` : host === `www.${domain}` ? domain : null;
  const leg = (work) => settleWithin(work, LEG_TIMEOUT_MS);

  const [head, http, twin, tls, robots, mail, page] = await Promise.all([
    leg(() => run("http-headers", { url })),
    leg(() => run("http-check", { url: url.replace(/^https:/, "http:") })),
    twinName ? leg(() => run("http-check", { url: `https://${twinName}/` })) : null,
    leg(() => run("tls-cert", { host })),
    leg(() => run("robots-check", { url, userAgent: "Googlebot" })),
    leg(() => run("email-deliverability", { domain })),
    leg(async () => {
      try { return await readPage(url, run); }
      catch (err) { throw isRobotsRefusal(err) ? bad("robots.txt does not let Agent402 read this page", 403) : err; }
    }),
  ]);
  if (!head.ok && !tls.ok && !page.ok) throw bad(`"${host}" did not answer: ${short(head.error)}`, 422);
  const declared = robots.ok ? robots.data.sitemaps?.find((s) => /^https?:\/\//.test(s)) : null;
  const robotsFile = robots.ok && robots.data.note ? await leg(() => run("http-check", { url: `${at.origin}/robots.txt` })) : null;
  const sitemap = await leg(() => run("sitemap", { url: declared || `${at.origin}/sitemap.xml` }));

  // A www name with no address is a finding (the guard's 400), not a failed read.
  const pair = twin && !twin.ok && twin.status === 400 ? { ok: true, data: { up: false } } : twin;
  const checks = launchChecks({ url, head, http, twin: pair && { ...pair, name: twinName }, tls, robots, robotsFile, sitemap, mail, page });
  const count = (r) => checks.filter((c) => c.result === r).length;
  const blocking = checks.filter((c) => c.blocksLaunch);
  return {
    url,
    ready: blocking.some((c) => c.result === "fail") ? false : blocking.some((c) => c.result === "not-checked") ? null : true,
    summary: { passed: count("pass"), warnings: count("warn"), failed: count("fail"), notChecked: count("not-checked") },
    checks,
    checkedAt: new Date().toISOString(),
  };
}

export const LAUNCH_CHECK_TOOLS = [
  {
    route: "POST /api/launch-check",
    name: "Website launch check",
    slug: "launch-check",
    category: "web",
    price: "$0.01",
    description:
      "Check a website before it goes live. One call reads the page, its https redirect and www address, certificate, robots.txt, sitemap, indexing rules, canonical link, title, description, phone layout, share card, icon, leftover test text, and SPF and DMARC mail records. Returns ready true or false (null when a check that blocks a launch could not be made) and each check with what was found and how to fix it. A check that could not be made says so. It reads one page and gives no legal or security clearance.",
    tags: ["launch", "checklist", "seo", "qa", "go-live", "robots", "certificate", "dmarc"],
    discovery: {
      bodyType: "json",
      input: { url: "https://agent402.tools" },
      inputSchema: {
        properties: { url: { type: "string", minLength: 1, maxLength: 2048, description: "The page to check. https:// is assumed when left out." } },
        required: ["url"],
      },
      output: {
        example: {
          url: "https://agent402.tools/",
          ready: true,
          summary: { passed: 2, warnings: 1, failed: 0, notChecked: 0 },
          checks: [
            { id: "answers", blocksLaunch: true, result: "pass", found: "HTTP 200 at https://agent402.tools/" },
            { id: "certificate", blocksLaunch: true, result: "pass", found: "trusted, covers agent402.tools, 54 days left" },
            { id: "share-card", blocksLaunch: false, result: "warn", found: "none", fix: "Add og:title and og:image so a shared link shows a card." },
          ],
          checkedAt: "2026-12-04T15:40:00.000Z",
        },
      },
    },
    validateInput: readLaunchCheckInput,
    handler: (i) => launchCheck(i, handlerRun),
  },
];
relaysStrangersText(LAUNCH_CHECK_TOOLS);

/** Test seam: the single readers the catalog handler calls (null restores them). */
export const __test = { setRun(fn) { handlerRun = typeof fn === "function" ? fn : runTool; } };
