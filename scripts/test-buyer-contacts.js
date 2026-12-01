#!/usr/bin/env node
// Which buyer contact points are held, by product (src/buyer-contacts.js):
// counts only, a store that cannot be read is never shown as empty, and the
// operator route is registered on the app behind the operator check.
//
//   node scripts/test-buyer-contacts.js          (offline, no server)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { buyerContactCounts } from "../src/buyer-contacts.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const out = await buyerContactCounts([
  { product: "monitors-card", read: () => [{ subId: "a", email: "one@example.com" }, { subId: "b", email: "two@example.com" }, { subId: "c" }, { subId: "d", email: "   " }] },
  { product: "card-reports", read: async () => ({ records: 7, withEmail: 7 }) },
  { product: "prepaid-credits", read: () => null },
  { product: "free-alerts", read: () => { throw new Error("store down: postgres://user:secret@host/db"); } },
  { product: "odd", read: () => ({ records: 2, withEmail: 9 }) },
  { product: "bad-shape", read: () => ({ records: "many" }) },
  { product: "", read: () => [] },
]);
const by = Object.fromEntries(out.products.map((p) => [p.product, p]));
ok(by["monitors-card"].records === 4 && by["monitors-card"].withEmail === 2 && by["monitors-card"].state === "ok", "rows are counted, and counted as reachable only with an email");
ok(by["card-reports"].records === 7 && by["card-reports"].withEmail === 7, "a store's own counts are passed through");
ok(by["prepaid-credits"].state === "off" && by["prepaid-credits"].records === 0, "a product that is off reads off");
ok(by["free-alerts"].state === "unread" && by["free-alerts"].records === null && by["bad-shape"].state === "unread", "a store that throws, or answers no counts, reads unread and never zero");
ok(by.odd.withEmail === 2, "reachable records never exceed the records counted");
ok(out.products.length === 6, "a source with no product name is left out");
ok(out.totals.records === 13 && out.totals.withEmail === 11 && out.totals.unread === 2, `totals cover the stores that were read and say how many were not (${JSON.stringify(out.totals)})`);
const wire = JSON.stringify(out);
ok(!/@|example\.com|secret|postgres|subId/.test(wire), "the answer holds no address, no record and no error text");
ok(/gave no contact address/.test(out.walletBuyers), "the answer says a wallet-only buyer has no contact address");

// The route: on the app itself, refused without the operator check, private.
const server = serverSource();
const route = (server.match(/app\.get\("\/__operator\/buyer-contacts\.json", async \(req, res\) => \{[\s\S]*?\n\}\);/) || [""])[0];
ok(route.length > 0 && /^app\.get\("\/__operator\/buyer-contacts\.json", async \(req, res\) => \{\n  if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(route), "the route is registered on the app and answers not found without the operator check, before anything is read");
ok(/"private, no-store"/.test(route) && /buyerContactCounts\(\[/.test(route) && !/\.email\b/.test(route), "the route answers private, no-store and hands out only the module's counts");
for (const p of ["card-reports", "report-follow-ups", "monitors-card", "monitors-wallet", "free-alerts", "prepaid-credits"]) ok(route.includes(`product: "${p}"`), `the route counts ${p}`);

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
