// launch-pack (src/tools/launch-pack.js, its PACK_STEPS entry in
// src/tools/skill-runner.js), offline, every step an inline stub:
//   1. the four steps run on the caller's URL (https:// assumed), and the
//      envelope carries one fix list read from their answers;
//   2. a finding two checks share is one fix at the higher severity, naming
//      the other check; fixes rank high, medium, low;
//   3. a check that could not be made, and a step that failed, are listed in
//      notChecked, never as fixes; a clean site answers no fixes;
//   4. a URL that is not http(s) refuses the pack (400, nothing charged);
//   5. the pack is wallet-only, lists exactly its four tools, declares no
//      upstream hosts (its steps declare none), and marks nothing model-backed.
//
//   node scripts/test-launch-pack.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { PACK_STEPS, __test } from "../src/tools/skill-runner.js";
import { ALL_SKILL_PACKS } from "../src/skills.js";
import { emptyPromisedArrays } from "./sweep-shape.js";
import { launchPackAnswer, LAUNCH_PACK_LIMITS, LAUNCH_PACK_NOTICE } from "../src/tools/launch-pack.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";

const { runPack } = __test;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const packIndex = new Map(ALL_SKILL_PACKS.map((p) => [p.slug, p]));

const LAUNCH = {
  url: "https://shop.example/", ready: false,
  checks: [
    { id: "answers", blocksLaunch: true, result: "pass", found: "HTTP 200" },
    { id: "certificate", blocksLaunch: true, result: "fail", found: "expired", fix: "Install a trusted certificate that covers this name." },
    { id: "share-card", blocksLaunch: false, result: "warn", found: "none", fix: "Add og:title and og:image so a shared link shows a card." },
    { id: "title", blocksLaunch: false, result: "warn", found: "none", fix: "Add a title that says what the page is." },
    { id: "spf", blocksLaunch: false, result: "not-checked", found: "this name receives no mail" },
  ],
};
const SPEED = {
  webVitals: { lcpMs: 5200, cls: 0.02, totalBlockingTimeMs: 350 },
  opportunities: [
    { id: "lcp-element", element: "p.hero", detail: "The LCP was <p>." },
    { id: "render-blocking-script", url: "https://shop.example/a.js", detail: "Script in <head> without async or defer." },
    { id: "render-blocking-script", url: "https://shop.example/b.js", detail: "Script in <head> without async or defer." },
    { id: "console-error", url: null, element: null, detail: "TypeError: x is undefined" },
  ],
};
const META = { title: "", description: "Boots.", og: {}, twitter: { card: "summary" }, canonical: "https://shop.example/" };
const HEADERS = { headers: { "content-security-policy": "default-src 'self'; frame-ancestors 'none'" }, security: {
  score: 40,
  findings: [{ header: "HSTS", present: false }, { header: "CSP", present: true }, { header: "XFO", present: false }, { header: "XCTO", present: false }, { header: "COEP", present: false, advisory: true }],
  warnings: ["info: Server header names the platform (x)", "X-Powered-By names the framework: Express (remove it in the app)"],
} };

// 1-2. The envelope and the merge.
{
  const seen = {};
  const stub = (slug, answer) => async (input) => { seen[slug] = input; if (answer instanceof Error) throw answer; return answer; };
  const out = await runPack("launch-pack", { url: "shop.example/" }, { packIndex, catalog: {}, inlineHandlers: {
    "launch-check": stub("launch-check", LAUNCH), "page-speed": stub("page-speed", SPEED), meta: stub("meta", META), "http-headers": stub("http-headers", HEADERS),
  } });
  ok(["launch-check", "page-speed", "meta", "http-headers"].every((s) => seen[s]?.url === "https://shop.example/") && seen["page-speed"].device === "mobile", `every step reads the caller's URL, https:// assumed (${JSON.stringify(seen["page-speed"])})`);
  ok(out.pack === "launch-pack" && out.summary === "4/4 steps succeeded" && out.steps.length === 4 && out.untrustedContent === true, "the envelope keeps the four steps and is marked as relaying the site's text");
  ok(out.ready === false, "ready is the launch check's own verdict");
  ok(typeof LAUNCH_PACK_NOTICE === "string" && out.notice === LAUNCH_PACK_NOTICE && /automated checks/i.test(out.notice) && /not a legal or security clearance/i.test(out.notice), `the answer carries the fixed notice: automated checks, not a clearance (${out.notice})`);
  const checks = out.fixes.map((f) => f.check);
  ok(out.fixes[0].check === "launch-check: certificate" && out.fixes[0].severity === "high", `a failed check that blocks a launch is the first fix, high (${checks[0]})`);
  ok(out.fixes.find((f) => f.check === "page-speed: largest-contentful-paint")?.severity === "high" && out.fixes.find((f) => f.check === "page-speed: total-blocking-time")?.severity === "medium" && !checks.includes("page-speed: cumulative-layout-shift"), "Web Vitals past their poor line are high, past the good line medium, inside it no fix");
  const title = out.fixes.filter((f) => f.check === "launch-check: title" || f.check === "meta: title");
  ok(title.length === 1 && title[0].check === "launch-check: title" && title[0].severity === "medium" && title[0].alsoFlaggedBy?.join() === "meta: title", `a missing title flagged twice is one fix, at the higher severity, naming both checks (${JSON.stringify(title)})`);
  const share = out.fixes.filter((f) => /share-card/.test(f.check));
  ok(share.length === 1 && share[0].alsoFlaggedBy?.join() === "meta: share-card", "the share card flagged twice is one fix");
  const rb = out.fixes.filter((f) => f.check === "page-speed: render-blocking-script");
  ok(rb.length === 1 && rb[0].where.join() === "https://shop.example/a.js,https://shop.example/b.js" && rb[0].wherePartial.complete === true && /^2 found/.test(rb[0].found), "an opportunity kind found twice is one fix with both places");
  ok(!checks.includes("page-speed: lcp-element") && out.fixes.find((f) => f.check === "page-speed: console-error")?.severity === "medium", "the LCP element is a fact, not a fix; console errors are a medium fix");
  ok(checks.includes("http-headers: HSTS") && checks.includes("http-headers: XCTO") && !checks.includes("http-headers: CSP") && !checks.includes("http-headers: XFO") && !checks.includes("http-headers: COEP"), "missing scored headers are fixes; a present one, X-Frame-Options under a CSP frame-ancestors rule, and an advisory header are not");
  ok(checks.includes("http-headers: x-powered-by") && !out.fixes.some((f) => /Server header/.test(f.found)), "a header warning is a fix; an info line is not");
  ok(checks.includes("meta: description-length") && !checks.includes("meta: canonical") && !checks.includes("meta: twitter-card"), "a description under 50 characters is a fix; tags present are not");
  const rank = { high: 0, medium: 1, low: 2 };
  ok(out.fixes.every((f, i) => i === 0 || rank[out.fixes[i - 1].severity] <= rank[f.severity]), "fixes rank high, then medium, then low");
  ok(out.fixes.every((f) => typeof f.check === "string" && typeof f.fix === "string" && f.fix && typeof f.found === "string" && ["high", "medium", "low"].includes(f.severity) && !("topic" in f) && !("order" in f)), "every fix names its check, what was found and the fix, and nothing internal");
  ok(out.fixCount.high + out.fixCount.medium + out.fixCount.low === out.fixes.length && out.fixesPartial.complete === true && out.fixesPartial.returned === out.fixes.length, "the counts and partial fields match the list");
  ok(out.notChecked.length === 1 && out.notChecked[0].check === "launch-check: spf" && !checks.includes("launch-check: spf"), "a check that could not be made is listed apart, never as a fix");
}

// 3. A failed step, and a clean site.
{
  const out = await runPack("launch-pack", { url: "https://shop.example/" }, { packIndex, catalog: {}, inlineHandlers: {
    "launch-check": async () => ({ ready: true, checks: [{ id: "answers", blocksLaunch: true, result: "pass", found: "HTTP 200" }] }),
    "page-speed": async () => { throw Object.assign(new Error("Browser unavailable"), { statusCode: 503 }); },
    meta: async () => ({ title: "Shop", description: "Boots, shoes and laces for every season, shipped from our own workshop.", og: { title: "Shop", image: "https://shop.example/c.png" }, twitter: { card: "summary" }, canonical: "https://shop.example/" }),
    "http-headers": async () => ({ headers: {}, security: { findings: ["HSTS", "CSP", "XFO", "XCTO", "RP", "PP"].map((header) => ({ header, present: true })), warnings: [] } }),
  } });
  ok(out.summary === "3/4 steps succeeded" && out.fixes.length === 0 && out.fixCount.high === 0 && out.ready === true, `a clean site with one failed step answers no fixes (${out.fixes.map((f) => f.check).join()})`);
  ok(out.notChecked.some((n) => n.check === "page-speed"), "the failed step is listed in notChecked");
  // The example check (scripts/sweep-shape.js): the pack's example is our own
  // site, so an empty list is a true answer, but only while the same answer
  // shows nothing to list.
  const op = { responses: { 200: { content: { "application/json": { example: ALL_SKILL_PACKS.find((p) => p.slug === "launch-pack").answerExample } } } } };
  const hollow = (b) => emptyPromisedArrays("/api/skill/launch-pack", op, b).join();
  const withStep = (slug, step) => ({ ...out, steps: out.steps.map((s) => (s.slug === slug ? { ...s, ...step } : s)) });
  ok(hollow(out) === "", "the example check accepts an empty fix list from a clean site, the step that did not run named");
  ok(hollow({ ...out, notChecked: [] }) === "fixes", "not when a failed step is left unnamed");
  ok(hollow(withStep("launch-check", { ok: false, result: undefined })) === "fixes" && hollow({ fixes: [] }) === "fixes", "not when the launch check itself did not answer");
  ok(hollow(withStep("launch-check", { result: { checks: [{ id: "title", result: "fail" }] } })) === "fixes", "not when a check failed and the list dropped it");
  ok(hollow(withStep("page-speed", { ok: true, result: { webVitals: { lcpMs: 4100 }, opportunities: [] } })) === "fixes" && hollow(withStep("http-headers", { result: { security: { findings: [] } } })) === "fixes", "not when the page is slow or a security header is missing and the list dropped it");
  ok(emptyPromisedArrays("/api/skill/other", op, out).join() === "fixes", "no other route is excused");
}

// Caps: the list is a page of at most maxFixes, said in fields.
{
  const many = { ready: true, checks: [] };
  const speed = { webVitals: {}, opportunities: Array.from({ length: 80 }, (_, i) => ({ id: `kind-${i}`, detail: `finding ${i}` })) };
  const a = launchPackAnswer({}, { "launch-check": many, "page-speed": speed, meta: null, "http-headers": null });
  ok(a.fixes.length === LAUNCH_PACK_LIMITS.maxFixes && a.fixesPartial.matched === 80 && a.fixesPartial.truncated === true, `the fix list is capped at ${LAUNCH_PACK_LIMITS.maxFixes} and says so in fields (${JSON.stringify(a.fixesPartial)})`);
  ok(a.notChecked.map((n) => n.check).join() === "meta,http-headers", "steps with no answer are listed as not checked");
}

// 4. A bad URL refuses the pack.
{
  let e = null;
  try { await runPack("launch-pack", { url: "ftp://shop.example/" }, { packIndex, catalog: {}, inlineHandlers: { "launch-check": async () => ({}), "page-speed": async () => ({}), meta: async () => ({}), "http-headers": async () => ({}) } }); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && e.pack === "launch-pack", `a URL that is not http(s) refuses the pack with a 400 (${e?.statusCode})`);
  let e2 = null;
  try { await runPack("launch-pack", {}, { packIndex, catalog: {}, inlineHandlers: { "launch-check": async () => ({}), "page-speed": async () => ({}), meta: async () => ({}), "http-headers": async () => ({}) } }); } catch (x) { e2 = x; }
  ok(e2?.statusCode === 400 && /"url" is required/.test(e2.message), "no URL: refused, naming the field");
}

// 5. Listing facts.
{
  const pack = ALL_SKILL_PACKS.find((p) => p.slug === "launch-pack");
  ok(pack && pack.toolSlugs.join() === "launch-check,page-speed,meta,http-headers" && PACK_STEPS["launch-pack"].steps.map((s) => s.slug).join() === pack.toolSlugs.join(), "the pack lists exactly the four tools it runs");
  ok(WALLET_ONLY_SLUGS.has("skill-launch-pack") && !FREE_TIER_SLUGS.has("skill-launch-pack"), "the pack is wallet-only (it reaches the network)");
  ok(PACK_STEPS["launch-pack"].upstreamHosts === undefined, "the pack declares no upstream hosts: every read is of the public URL the caller names");
  ok(pack.answerExample.notice === LAUNCH_PACK_NOTICE, "the published example carries the same notice");
  ok(pack.answerExample.untrustedContent === true && Array.isArray(pack.answerExample.fixes) && pack.answerExample.fixes.length > 0, "the published example shows the fix list and the mark");
  ok(!/model/i.test(`${pack.tagline} ${pack.useCase} ${pack.workflow.join(" ")}`), "the pack's copy marks nothing as model-backed");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
