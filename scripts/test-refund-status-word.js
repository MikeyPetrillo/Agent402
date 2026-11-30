// The refund status word (src/refund-status-word.js): one rule for every
// answer that names a refund row's status. A row held as blocked reads
// `held` on the lookup and on every refused payment's answer; anything else
// unknown reads `owed`. The class guard: no module under src/ maps the words
// on its own (an inline ["owed", "sending", "paid"] list, or a
// `=== "blocked" ? "held"` rewrite outside the helper), so a fourth reader
// cannot drift from the other three.
import "./lib/offline-stores.js";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

const { publicRefundStatus, refundAnswerStatus } = await import("../src/refund-status-word.js");
ok(publicRefundStatus("blocked") === "held" && publicRefundStatus("owed") === "owed" && publicRefundStatus("void") === "void", "the lookup word: blocked reads held, the rest as kept");
ok(["owed", "sending", "paid", "held", "remitted"].every((w) => refundAnswerStatus(w) === w) && refundAnswerStatus("blocked") === "held", "an answer's word: owed, sending, paid, held and remitted as they are, blocked as held");
ok(publicRefundStatus("remitted") === "remitted" && refundAnswerStatus("remitted") !== "owed", "a row paid to the state's unclaimed property program never reads owed on a refused payment's answer");
ok(refundAnswerStatus("void") === "owed" && refundAnswerStatus(undefined) === "owed" && refundAnswerStatus("") === "owed", "anything else reads owed");

// The three readers, through their own code.
const { resendSpentBody } = await import("../src/settle-first.js");
ok(resendSpentBody({ status: "blocked", tx: "0xab" }).refund.status === "held", "settle-first's resend limit names a blocked row held");
{
  const r = resendSpentBody({ status: "remitted", tx: "0xab" });
  ok(r.refund.status === "remitted" && r.refundOwed === false && /unclaimed property program/.test(r.hint) && !/owed back/.test(r.hint), `settle-first's resend limit names a remitted row remitted, not owed (${r.refund.status}, refundOwed ${r.refundOwed})`);
}
const { cappedResendVerdict } = await import("../src/settle-deadlines.js");
{
  const TX = `0x${"ab".repeat(32)}`;
  const P = { network: "eip155:42220", asset: "0x0", payTo: "0x0", amount: "2500", from: `0x${"1".repeat(40)}`, nonce: `0x${"9".repeat(64)}`, seenAt: Date.now() - 60_000 };
  const verdictFor = (status) => cappedResendVerdict(P, {
    prove: async () => ({ proven: true, transaction: TX }),
    claimTx: async () => ({ claimed: false, holder: "late-settle:k" }),
    isLateHolder: (h) => String(h || "").startsWith("late-settle:"),
    rowOf: async () => ({ status }),
    replayVerdict: async () => ({ verdict: "refunded", row: { status } }),
    book: async () => {},
    ledgerShared: true,
    refundLookup: (t) => `https://x.example/api/refunds/lookup?tx=${t}`,
  });
  const held = await verdictFor("blocked");
  ok(held?.status === 402 && held.body.error === "payment_refunded" && held.body.refund.status === "held" && /held for review/.test(held.body.hint) && !/refunded \(or is being refunded\)/.test(held.body.hint), `a late-settled resend whose refund row is blocked reads held, as its lookup does (${held?.body?.refund?.status})`);
  const remitted = await verdictFor("remitted");
  ok(remitted?.body?.refund?.status === "remitted" && /unclaimed property program/.test(remitted.body.hint) && !/being refunded/.test(remitted.body.hint), `a late-settled resend whose refund row was remitted reads remitted (${remitted?.body?.refund?.status})`);
  const sending = await verdictFor("sending");
  ok(sending?.body?.refund?.status === "sending" && /being refunded/.test(sending.body.hint), "a row being repaid still reads sending");
}

// The class: nobody else maps the words.
const root = fileURLToPath(new URL("../src/", import.meta.url));
const files = [];
const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== "generated") walk(p); } else if (n.endsWith(".js")) files.push(p); } };
walk(root);
const inline = /\[\s*"owed"\s*,\s*"sending"\s*,\s*"paid"\s*\]\s*\.includes/;
const rewrite = /===\s*"blocked"\s*\?\s*"held"/;
const offenders = files.filter((f) => !f.endsWith("refund-status-word.js")).filter((f) => { const s = readFileSync(f, "utf8"); return inline.test(s) || rewrite.test(s); }).map((f) => relative(root, f));
ok(offenders.length === 0, `no module maps a refund status word on its own (${offenders.join(", ") || "none"})`);

// Every refused payment's answer names its refund's status through the helper:
// a `refund: { status: X` whose X is a row's own field (row.status) shows a
// ledger word the lookup does not use. server.js is read through
// serverSource(), so a moved handler is still read.
{
  const { serverSource } = await import("./lib/server-source.js");
  const texts = files.filter((f) => relative(root, f) !== "server.js").map((f) => [relative(root, f), readFileSync(f, "utf8")]);
  texts.push(["server.js", serverSource()]);
  const raw = [];
  for (const [name, s] of texts) {
    for (const m of s.matchAll(/refund:\s*\{\s*status:\s*([\w$.?]+)/g)) {
      const id = m[1];
      const viaHelper = /^[\w$]+$/.test(id) && new RegExp(`\\b(?:const|let)\\s+${id}\\s*=\\s*refundAnswerStatus\\(`).test(s);
      if (!viaHelper) raw.push(`${name}: ${id}`);
    }
  }
  const seen = texts.reduce((n, [, s]) => n + [...s.matchAll(/refund:\s*\{\s*status:/g)].length, 0);
  ok(seen >= 4 && raw.length === 0, `every refused answer's refund.status comes from refundAnswerStatus (${seen} read; raw: ${raw.join(", ") || "none"})`);
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
