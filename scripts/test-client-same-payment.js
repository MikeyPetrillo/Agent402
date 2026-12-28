#!/usr/bin/env node
// agent402-client against a paid-mode server on local stubs, with a wallet
// that really signs:
//   - an answer lost on the way is fetched again by the same call with the
//     payment already sent: one payment, one signature, the caps count it once;
//   - a run that fails before any charge says `charged: false`, and the client
//     says nothing was paid and gives the amount back to its caps;
//   - the same key from another client of the same wallet is answered from the
//     first run, and its unused payment is not counted as spent;
//   - a seller elsewhere is not taken at its word.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { Agent402 } from "../client/index.js";

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const { x402Client } = await import("@x402/core/client");
const { registerExactEvmScheme } = await import("@x402/evm/exact/client");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const rig = await bootPaidWires({ label: "client-same-payment" });
rig.st.settleDelayMs = 20;
const errOf = (p) => p.then(() => null, (e) => e);
const paidHeader = (u, i) => (u instanceof Request ? u.headers : new Headers(i?.headers || {})).get("payment-signature");

const buyer = (account = privateKeyToAccount(generatePrivateKey())) => {
  const w = { id: `evm:${account.address.toLowerCase()}` };
  if (!rig.accounts.has(w.id)) rig.fund(w, 10n ** 12n);
  const st = { mode: null, sent: [] };
  // The network between the client and the server: "lose" lets a paid request
  // reach the server and drops its answer.
  const net = async (u, init) => {
    const h = paidHeader(u, init);
    if (h) st.sent.push(h);
    const r = await fetch(u, init);
    if (h && st.mode === "lose") { await r.arrayBuffer(); throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }); }
    return r;
  };
  const make = (opts = {}) => {
    const xc = new x402Client();
    xc.setSpendControls?.(false);
    registerExactEvmScheme(xc, { signer: account });
    return new Agent402({ baseUrl: rig.url, cache: false, fetch: wrapFetchWithPayment(net, xc), fetchImpl: net, x402Client: xc, ...opts });
  };
  return { account, w, st, make, settled: () => rig.outcomesOf(w).settled, attempts: () => rig.outcomesOf(w).attempts };
};
const asWallet = (c, ...slugs) => c._loadCatalog().then((cat) => { for (const s of slugs) { const t = cat.get(s); cat.set(s, { ...t, computePayable: false }); } return c; });

try {
  {
    const b = buyer();
    const c = await asWallet(b.make({ dailyLimitUsd: 1 }), "uuid");
    b.st.mode = "lose";
    const e = await errOf(c.call("uuid", { count: 2 }));
    ok(e?.paid === "unknown" && b.settled() === 1 && c.spendingSummary().heldUsd > 0, `the answer is lost after the payment settled: the outcome is unknown and its amount held (${e?.paid}, ${b.settled()} settled)`);
    b.st.mode = null;
    const out = await c.call("uuid", { count: 2 });
    const sum = c.spendingSummary();
    ok(Array.isArray(out?.uuids) && b.settled() === 1 && b.attempts() === 1, `the same call again gets the answer it paid for, with no second payment (${b.settled()} settled)`);
    ok(new Set(b.st.sent).size === 1, `with the payment already sent, not a new signature (${new Set(b.st.sent).size} distinct)`);
    ok(sum.calls === 1 && sum.dailyUsd > 0 && sum.heldUsd === 0, `the caps count it once, as spent (${JSON.stringify(sum)})`);
    const other = await c.call("uuid", { count: 3 });
    ok(other.uuids.length === 3 && b.settled() === 2, "another input is another call, and is paid");
  }
  {
    // Another client of the same wallet, one explicit key.
    const b = buyer();
    const c1 = await asWallet(b.make({ dailyLimitUsd: 1 }), "uuid");
    const c2 = await asWallet(b.make({ dailyLimitUsd: 1 }), "uuid");
    const one = await c1.call("uuid", { count: 2 }, { idempotencyKey: "job-7" });
    const two = await c2.call("uuid", { count: 2 }, { idempotencyKey: "job-7" });
    const sum = c2.spendingSummary();
    ok(JSON.stringify(one) === JSON.stringify(two) && b.settled() === 1, `one key from two clients of one wallet: one answer, one payment (${b.settled()} settled)`);
    ok(sum.dailyUsd === 0 && sum.heldUsd > 0, `the second client's payment was not taken: held until it expires, never counted as spent (${JSON.stringify(sum)})`);
  }
  {
    // A caller who wants a fresh answer to the same input buys one.
    const b = buyer();
    const uncached = await asWallet(b.make(), "uuid");
    const a1 = await uncached.call("uuid", { count: 2 }), a2 = await uncached.call("uuid", { count: 2 });
    ok(JSON.stringify(a1) !== JSON.stringify(a2) && b.settled() === 2, `a client with its cache off buys each call (${b.settled()} settled)`);
    const cached = await asWallet(b.make({ cache: true }), "uuid");
    const c1 = await cached.call("uuid", { count: 2 }), c2 = await cached.call("uuid", { count: 2 });
    cached.clearCache();
    const c3 = await cached.call("uuid", { count: 2 });
    ok(JSON.stringify(c1) === JSON.stringify(c2) && JSON.stringify(c1) !== JSON.stringify(c3) && b.settled() === 4, `clearCache() makes the next call a new purchase (${b.settled()} settled)`);
    // Its cache lost without clearCache(): the key says it is the same purchase.
    cached._cache.clear();
    ok(JSON.stringify(await cached.call("uuid", { count: 2 })) === JSON.stringify(c3) && b.settled() === 4, "the client's own key opts in to one payment per purchase");
  }
  {
    // A run that fails before any charge.
    const b = buyer();
    const c = await asWallet(b.make({ dailyLimitUsd: 1 }), "whois");
    const e = await errOf(c.call("whois", { domain: "example.com" }));
    ok(e?.status >= 500 && e.body?.charged === false && b.settled() === 0, `the server says a failed run was not charged (${e?.status}, charged ${e?.body?.charged})`);
    ok(e?.paid === false && e?.charged === false && !/unknown/.test(e.message), `the client says nothing was paid (${e?.paid}, "${e?.message?.slice(0, 120)}")`);
    ok(c.spendingSummary().heldUsd === 0 && c.runSpend().heldUsd === 0, `and holds nothing against its caps (${JSON.stringify(c.spendingSummary())})`);
  }
  {
    // A seller elsewhere that says so holds an authorization it could still redeem.
    const b = buyer();
    const c = b.make({ dailyLimitUsd: 1, baseUrl: "https://seller.example", fetchImpl: async (u, i) => (paidHeader(u, i) ? new Response(JSON.stringify({ error: "busy", charged: false }), { status: 503, headers: { "content-type": "application/json" } }) : fetch(String(u?.url ?? u).replace("https://seller.example", rig.url), i)) });
    await asWallet(c, "uuid");
    const e = await errOf(c.call("uuid", { count: 2 }));
    ok(e?.paid === "unknown" && c.spendingSummary().heldUsd > 0, `another seller's word does not free the amount (${e?.paid})`);
  }
} finally {
  await rig.stop();
}
console.log(`\n${fail ? "FAILED" : "PASSED"} - ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
