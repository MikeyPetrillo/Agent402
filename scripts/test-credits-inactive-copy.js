// "Credits never expire" is true only with the unclaimed-property rule beside
// it: a balance with no activity for three years is reported and paid to
// North Carolina's unclaimed property program (src/credits.js remitDormant,
// src/refund-dormancy.js creditListedForReport). Every surface that says
// credits never expire carries CREDITS_INACTIVE_SENTENCE (src/credits-sales.js)
// next to it, in plain words, with no statute or legal framing. Also: the FAQ
// lists every public refund status (remitted included), the 2026-12-01
// changelog entry says the fact without legal framing, and the dormancy
// comments carry no statute citation.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readChangelogMd } from "./lib/changelog-md.js"; // CHANGELOG.md and CHANGELOG-archive.md as one history

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
looseCreditsChecks();

const { CREDITS_INACTIVE_SENTENCE } = await import("../src/credits-sales.js");
const { DORMANCY_YEARS } = await import("../src/refund-dormancy.js");
ok(CREDITS_INACTIVE_SENTENCE === "The paid share of a balance with no activity for several years may have to be paid to a state's unclaimed property program, where the owner can claim it." && DORMANCY_YEARS === 3, "the sentence names no year count and no state, and the code's dormancy rule is three years");
ok(!/\blaw\b|statute|G\.S\.|presumed|abandon/i.test(CREDITS_INACTIVE_SENTENCE), "the sentence carries no legal framing");

// ---- every "never expire" about credits has the sentence beside it ----------
const TREES = ["src", "wiki", "docs", "assets/credits"];
const FILES = ["README.md", "client/README.md", "mcp/README.md"];
const walk = (d) => readdirSync(join(ROOT, d)).flatMap((n) => {
  const p = join(d, n);
  if (n === "generated" || n === "node_modules") return [];
  return statSync(join(ROOT, p)).isDirectory() ? walk(p) : /\.(js|md|mjs)$/.test(n) ? [p] : [];
});
const files = [...TREES.flatMap(walk), ...FILES.filter((f) => { try { statSync(join(ROOT, f)); return true; } catch { return false; } })];
const NEAR = /unclaimed property program|CREDITS_INACTIVE_SENTENCE|inactiveNote/;
const misses = [];
let seen = 0;
for (const f of files) {
  const t = readFileSync(join(ROOT, f), "utf8");
  for (const m of t.matchAll(/never expire|nothing expires|Never expires/gi)) {
    const before = t.slice(Math.max(0, m.index - 300), m.index);
    if (!/credit|prepaid|balance|top-up|pack|key/i.test(before + t.slice(m.index, m.index + 60))) continue;
    // A pack label and the like say nothing about expiry any more; a line that
    // does names the rule within a few hundred characters.
    seen++;
    if (!NEAR.test(t.slice(Math.max(0, m.index - 400), m.index + 500))) misses.push(`${f}:${t.slice(0, m.index).split("\n").length}`);
  }
}
ok(seen >= 8 && misses.length === 0, `every credits "never expire" (${seen}) carries the unclaimed-property sentence${misses.length ? `; missing at ${misses.join(", ")}` : ""}`);
ok(!/Never expires<\/span>/.test(readFileSync(join(ROOT, "src/credits-page.js"), "utf8")), "the /credits trust badge no longer says only \"Never expires\"");

// ---- rendered surfaces --------------------------------------------------------
process.env.CREDITS_SALES = "on";
const { termsPage } = await import("../src/terms.js");
const { creditsPage } = await import("../src/credits-page.js");
const { howToPayPage } = await import("../src/how-to-pay.js");
const { buildReceiptEmail } = await import("../src/credits-account.js");
const { creditsProductData, CREDIT_PACKS } = await import("../src/credits.js");
const terms = termsPage("https://agent402.tools");
ok(/Credits have no expiry date and carry no fees\. <span id="credits-inactive">The paid share of a balance with no activity for several years may have to be paid to a state(&#39;|&#x27;|')s unclaimed property program, where the owner can claim it\.<\/span>/.test(terms), "/terms: the credits item carries the sentence, anchored #credits-inactive");
for (const on of [true, false]) {
  const page = creditsPage("https://agent402.tools", on, {});
  ok(/id="credits-inactive">The paid share of a balance with no activity for several years may have to be paid to a state(&#39;|&#x27;|')s unclaimed property program/.test(page), `/credits (${on ? "on sale" : "not on sale"}) shows the sentence under the trust row`);
  const said = (page.match(/unclaimed property program/g) || []).length;
  ok(said === 1 && !/nothing expires/i.test(page), `/credits (${on ? "on sale" : "not on sale"}) says the rule once and nowhere says nothing expires (${said})`);
}
ok(/Credits never expire\. The paid share of a balance with no activity for several years may have to be paid to a state(&#39;|&#x27;|')s unclaimed property program/.test(howToPayPage("https://agent402.tools")), "/how-to-pay carries the sentence after \"Credits never expire\"");
const rcpt = buildReceiptEmail({ kind: "purchase", amountUsd: 20, balanceUsd: 20, keyId: "abcdefabcdef", at: "2026-12-01T00:00:00Z", paymentIntent: "pi_x", accountUrl: "https://agent402.tools/credits/account", termsUrl: "https://agent402.tools/terms", termsVersion: "2026-12-01" });
ok(rcpt.text.includes(CREDITS_INACTIVE_SENTENCE), "the purchase receipt email carries the sentence");
const p = Object.values(CREDIT_PACKS)[0];
ok(creditsProductData(p).description.includes(CREDITS_INACTIVE_SENTENCE) && creditsProductData(p, { topup: true }).description.includes(CREDITS_INACTIVE_SENTENCE), "the Stripe product description (pack and top-up) carries it");
const creditsSrc = readFileSync(join(ROOT, "src/credits.js"), "utf8");
ok((creditsSrc.match(/custom_text: \{ submit: \{ message: `[^`]*never expires? and carr(y|ies) no fees[^`]*\$\{CREDITS_INACTIVE_SENTENCE\}/g) || []).length === 2, "both checkout pay-button texts carry it");
ok(/inactiveNote: CREDITS_INACTIVE_SENTENCE/.test(readFileSync(join(ROOT, "src/credits-account.js"), "utf8")) && /s\.inactiveNote/.test(readFileSync(join(ROOT, "assets/credits/account.js"), "utf8")), "the balance page reads it from session.json");
ok(/inactiveBalance: CREDITS_INACTIVE_SENTENCE/.test(serverSource()), "/api/pricing's credits terms carry it as a field");

// ---- the FAQ lists every refund status ------------------------------------------
const { PUBLIC_REFUND_STATUSES } = await import("../src/refund-status-word.js");
const { PUBLIC_REFUND_STATUSES: fromLookup } = await import("../src/refund-lookup.js");
const { faqPage } = await import("../src/pages.js");
const faq = faqPage("https://agent402.tools");
ok(JSON.stringify(PUBLIC_REFUND_STATUSES) === JSON.stringify(fromLookup) && PUBLIC_REFUND_STATUSES.includes("remitted"), "control: one status list, remitted included");
ok(PUBLIC_REFUND_STATUSES.every((w) => faq.includes(`<code>${w}</code>`)) && /<code>remitted<\/code> means the refund went unclaimed for three years and was paid to North Carolina(&#39;|&#x27;|')s unclaimed property program, where the owner can claim it/.test(faq), "the FAQ's refund answer lists every status and says what remitted means");

// ---- the 2026-12-01 changelog entry and the dormancy comments ----------------------
const md = readChangelogMd();
const mdEntry = md.slice(md.indexOf("### 2026-12-01 (Unclaimed refunds)"), md.indexOf("## v2.20.0"));
const jsSrc = readFileSync(join(ROOT, "src/changelog.js"), "utf8");
const jsEntry = jsSrc.slice(jsSrc.indexOf('title: "Unclaimed refunds"'), jsSrc.indexOf('title: "Credits by code"'));
for (const [name, e] of [["CHANGELOG.md", mdEntry], ["src/changelog.js", jsEntry]]) {
  const flat = e.replace(/\s+/g, " ");
  ok(flat.length > 200 && !/presumed abandoned under North Carolina law|as that law requires|a claim for it is made/.test(flat) && /reported and paid to North Carolina's unclaimed property program, where the owner can claim it/.test(flat), `${name}: the refund item states the fact, with no legal framing`);
  ok(/the OpenAPI document, \/llms-full\.txt and the FAQ list `remitted`/.test(flat), `${name}: the FAQ claim stands, and the FAQ now lists remitted`);
}
for (const f of ["src/refund-dormancy.js", "src/ledger-retention.js", "src/refund-terms.js"]) {
  ok(!/G\.S\.|116B/.test(readFileSync(join(ROOT, f), "utf8")), `${f} cites no statute`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
