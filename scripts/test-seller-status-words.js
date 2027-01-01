// The seller glossary (src/seller-status-words.js) holds every status word the
// API can give a seller, each with a meaning and something the seller can do:
//   - every key of the legends the code serves (the router's DISPATCH_REASONS
//     and DISPATCH_DETAILS, the paywall's PAYWALL_REASONS, the re-check's
//     RECHECK_STATUSES and RECHECK_NOT_MEASURED_REASONS) has an entry, and the
//     meaning shown IS that legend's sentence (one source per word);
//   - every word the reputation summary computes has an entry;
//   - every word the index source emits with no legend object of its own (the
//     errorKind values, the fallback sources, the flags a registration answer
//     carries) has an entry: a new one added there fails here until it is
//     explained;
//   - /sell's router table is the glossary's rows; the glossary page renders
//     every word under the anchor the status page links.
// Offline: no server, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { STATUS_WORD_GROUPS, statusWord, statusWordList, statusWordAnchor, ROUTER_VERDICT_ACTIONS, STATUS_WORDS_PATH, sellerStatusHref, LICENSED_MARKET_DATA_NEEDS, SELLER_STATED_LABEL } from "../src/seller-status-words.js";
import { DISPATCH_REASONS, DISPATCH_DETAILS } from "../src/dispatch-eligibility.js";
import { PAYWALL_REASONS } from "../src/paywall-reasons.js";
import { RECHECK_STATUSES, RECHECK_NOT_MEASURED_REASONS, reputationOf, reputationSummaryOf, levelOf, toolReputationSummaryOf, paywallNoVerdictReason } from "../src/seller-reputation.js";
import { indexSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sentence = (s) => { const t = String(s).trim(); const c = t[0].toUpperCase() + t.slice(1); return /[.!?]$/.test(c) ? c : `${c}.`; };
const complete = (w) => Boolean(w && typeof w.means === "string" && w.means.length > 12 && typeof w.do === "string" && w.do.length > 6);
const missing = (words, group) => words.filter((w) => !complete(statusWord(w, group)));

// ---- the legends the code serves
for (const [name, legend, group] of [["DISPATCH_REASONS", DISPATCH_REASONS, "router"], ["DISPATCH_DETAILS", DISPATCH_DETAILS, "router"], ["PAYWALL_REASONS", PAYWALL_REASONS, "paywall"], ["RECHECK_NOT_MEASURED_REASONS", RECHECK_NOT_MEASURED_REASONS, "recheck"]]) {
  const keys = Object.keys(legend);
  const gone = missing(keys, group);
  ok(keys.length > 0 && gone.length === 0, `every ${name} key has a meaning and an action (${keys.length} keys${gone.length ? `; missing: ${gone.join(", ")}` : ""})`);
  const reworded = keys.filter((k) => statusWord(k, group)?.means !== sentence(legend[k]));
  ok(reworded.length === 0, `each ${name} meaning is the legend's own sentence${reworded.length ? ` (differs: ${reworded.join(", ")})` : ""}`);
}
ok(missing(["paywall_unverified"], "router").length === 0, "the verdict of a priced route with no 402 read yet has an entry");
// ---- licensed market data: what the router needs, in plain words
{
  const w = statusWord("licensed_market_data", "router");
  ok(w.do.includes(LICENSED_MARKET_DATA_NEEDS) && /where the route's data comes from/.test(w.do) && /the terms that let it be passed on to a buyer through a router/.test(w.do), "licensed_market_data says what the router needs from a seller: its data source and the terms that let it be passed on");
  ok(/^Nothing to fix on the listing/.test(w.do) && /stays in the index and buyers can pay you directly/.test(w.do), "it says first that the listing is unaffected");
  ok(w.do.includes(SELLER_STATED_LABEL) && SELLER_STATED_LABEL === "stated by the seller, not checked by us" && /does not change this verdict/.test(w.do), "it says a seller's own statement is shown as stated by the seller, not checked by us, and changes no verdict");
  ok(/only after a person here has read both/.test(w.do) && !/will be cleared|we will route|guarantee/i.test(w.do) && !/\u2014|\u2013/.test(w.do), "it promises no clearance and carries no dash punctuation");
}
ok(missing([...RECHECK_STATUSES], "recheck").length === 0, `every re-check status has an entry (${RECHECK_STATUSES.join(", ")})`);

// ---- the words the reputation summary computes
{
  const summary = reputationSummaryOf(reputationOf({}));
  const words = new Set([summary.verdict, summary.recheck?.status, levelOf(1), levelOf(0.7), levelOf(0)]);
  for (const m of Object.values(summary.metrics || {})) { words.add(m.status); if (m.level) words.add(m.level); }
  const tool = toolReputationSummaryOf({ method: "GET", route: "/x" }) || {};
  if (tool.price?.status && !["matches", "differs"].includes(tool.price.status)) words.add(tool.price.status);
  if (tool.delivery?.status) words.add(tool.delivery.status);
  words.add(paywallNoVerdictReason({ status: 400, unknown: true }));
  words.add(paywallNoVerdictReason({}));
  const list = [...words].filter((w) => typeof w === "string" && w);
  const gone = list.filter((w) => !complete(statusWord(w)));
  ok(list.includes("not-enough-data") && list.includes("high") && gone.length === 0, `every word the reputation summary computes has an entry (${list.join(", ")}${gone.length ? `; missing: ${gone.join(", ")}` : ""})`);
  ok("measurementIssue" in reputationOf({}) && complete(statusWord("measurementIssue")), "measurementIssue is a field of the record and has an entry");
}

// ---- the words the index source emits with no legend object
{
  const src = indexSource();
  const kinds = [...src.matchAll(/errorKind\s*=\s*[^;]*?"([a-z-]+)"\s*:\s*"([a-z-]+)"/g)].flatMap((m) => [m[1], m[2]]);
  ok(kinds.length >= 2 && missing(kinds, "listing").length === 0, `every errorKind the index gives has an entry (${kinds.join(", ")})`);
  const fb = /const FALLBACK_SOURCE = \{([^}]*)\}/.exec(src);
  const sources = fb ? [...fb[1].matchAll(/"([a-z-]+)"/g)].map((m) => m[1]) : [];
  const lit = [...src.matchAll(/source:\s*[^,\n]*?"((?:openapi|bazaar)-fallback)"/g)].map((m) => m[1]);
  const allSources = [...new Set([...sources, ...lit])];
  ok(allSources.length >= 2 && missing(allSources, "listing").length === 0, `every fallback source the index gives has an entry (${allSources.join(", ")})`);
  // A registration answer is an object literal that opens { listed: <bool>, ... origin ...; `ours` marks an internal read error.
  const flags = new Set();
  for (const m of src.matchAll(/\{ listed: (?:true|false),[^\n]*\borigin\b[^\n]*/g)) for (const f of m[0].matchAll(/\b([A-Za-z]+): true\b/g)) flags.add(f[1]);
  // A refusal to join the waiting line carries its own flag (notJoined(why, { flag: true })).
  for (const m of src.matchAll(/notJoined\([^\n]*\{ ([A-Za-z]+): true \}/g)) flags.add(m[1]);
  for (const m of src.matchAll(/\{ listed: true, origin[^\n]*?\b(reverify):/g)) flags.add(m[1]);
  flags.delete("ours");
  const list = [...flags];
  const gone = missing(list, "registration");
  ok(["queued", "pending", "held", "networkWaiting", "reverify", "listed"].every((w) => list.includes(w)) && gone.length === 0, `every flag a registration answer carries has an entry (${list.join(", ")}${gone.length ? `; missing: ${gone.join(", ")}` : ""})`);
  ok(/priceKnown:/.test(src) && /toolsCapped:/.test(src) && ["priceKnown", "toolsCapped", "paid", "declared", "runtimeVerified"].every((w) => complete(statusWord(w, "listing"))), "the listing fields a seller reads have entries (priceKnown, toolsCapped, paid, declared, runtimeVerified)");
}

// ---- shape, /sell's rows and the page
{
  const all = STATUS_WORD_GROUPS.flatMap((g) => g.words.map((w) => [g.id, w]));
  ok(all.every(([, w]) => complete(w)), `every glossary entry has a meaning and an action (${all.length} entries, ${statusWordList().length} words)`);
  ok(all.every(([, w]) => !/\u2014|\u2013/.test(w.means + w.do)), "no entry uses a long dash");
  const routerKeys = Object.keys(DISPATCH_REASONS).filter((k) => k !== "eligible" && k !== "local_catalog");
  ok(ROUTER_VERDICT_ACTIONS.length === routerKeys.length && ROUTER_VERDICT_ACTIONS.every(([k, todo]) => routerKeys.includes(k) && todo === statusWord(k, "router").do), "/sell's router rows are the glossary's, one per verdict a seller can read");
  ok(sellerStatusHref("https://Seller.Example/") === "/marketplace/seller/Seller.Example" && sellerStatusHref("seller.example/app one") === "/marketplace/seller/seller.example/app%20one", "a status link is the host under /marketplace/seller, each path part encoded");
  const { statusWordsPage } = await import("../src/seller-status-page.js");
  const html = statusWordsPage("https://host.example");
  const unanchored = all.filter(([g, w]) => !html.includes(`id="${statusWordAnchor(w.word, g).split("#")[1]}"`)).map(([, w]) => w.word);
  ok(unanchored.length === 0 && html.includes(`<link rel="canonical" href="https://host.example${STATUS_WORDS_PATH}"`), `the glossary page carries every word under its anchor${unanchored.length ? ` (missing: ${unanchored.join(", ")})` : ""}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
