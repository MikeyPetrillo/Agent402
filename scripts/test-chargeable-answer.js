#!/usr/bin/env node
// One rule for whether an answer is charged (src/chargeable-answer.js): a
// final 200. The settlement-accounting review's INFO finding: the credits
// debit read exactly 200 while the installed x402 middleware settled any
// answer under 400, and the Tempo and card gates charged anything under 400.
// The narrower rule is shared because every reader that books or keeps a
// paid answer (the idempotency store, the push-transfer debt, the composite
// guard, the session hold, the credits debit) keys on a final 200.
//
//   1. The predicate.
//   2. The x402 beforeSettle hook cancels the settle of an answer from 201 to
//      399 (control: a 200, and an answer whose status cannot be read, settle
//      as before).
//   3. The guard: every rail that decides a charge from the answer reads the
//      predicate, and none compares the status with 200 or 400 itself.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { isChargeableAnswer, CHARGEABLE_STATUS } from "../src/chargeable-answer.js";
import { registerChargeableAnswerSettleHook } from "../src/payments.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

ok(CHARGEABLE_STATUS === 200 && isChargeableAnswer(200), "a 200 is charged");
ok([201, 202, 204, 206, 301, 302, 304, 399, 400, 402, 404, 499, 500, 503, undefined, null, NaN].every((s) => !isChargeableAnswer(s)), "no other status is charged");

const hooks = [];
registerChargeableAnswerSettleHook({ onBeforeSettle: (fn) => hooks.push(fn) });
ok(hooks.length === 1, "one beforeSettle hook is registered");
const ctxOf = (status) => ({ transportContext: { request: { adapter: { req: { res: { statusCode: status } } } } } });
for (const s of [201, 204, 302, 399]) {
  const r = await hooks[0](ctxOf(s));
  ok(r?.abort === true && r.reason === "answer_not_chargeable" && /Nothing was charged/.test(String(r.message)), `an x402 answer of ${s} is not settled`);
}
ok(await hooks[0](ctxOf(200)) === undefined, "control: a 200 settles");
{
  const { settleFailureFault } = await import("../src/settle-fault.js");
  const mine = settleFailureFault({ receipt: { success: false, errorReason: "answer_not_chargeable" } });
  const buyers = settleFailureFault({ receipt: { success: false, errorReason: "insufficient_funds" } });
  ok(mine === "not-buyer" && buyers === "buyer", `a settle this server cancelled is never counted against the wallet (${mine}; control: insufficient_funds reads ${buyers})`);
}
ok(await hooks[0]({}) === undefined && await hooks[0](ctxOf("200")) === undefined, "control: an answer whose status cannot be read settles as before");

const RAILS = ["src/credits.js", "src/mpp-sessions.js", "src/mpp-tempo.js", "src/mpp-stripe.js"];
for (const f of RAILS) {
  const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const own = src.split("\n").map((l, i) => [l, i + 1]).filter(([l]) => !/^\s*(\/\/|\*)/.test(l) && /res\??\.statusCode\s*(===?\s*200|>=\s*400|<\s*400|!==?\s*200)\b/.test(l));
  ok(/from "\.\/chargeable-answer\.js"/.test(src) && own.length === 0, `${f} decides its charge by the shared rule (${own.map(([, n]) => n).join(", ") || "no status compared by hand"})`);
}
const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
ok(/\(req\.tempoSettled \|\| req\.stripeSettled\) && !isChargeableAnswer\(res\.statusCode\)/.test(server), "the debt a Tempo or card charge books for an answer it should not have charged reads the same rule");
ok(/registerChargeableAnswerSettleHook\(server\);/.test(readFileSync(new URL("../src/payments.js", import.meta.url), "utf8")), "the x402 hook is registered on the live resource server");
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
