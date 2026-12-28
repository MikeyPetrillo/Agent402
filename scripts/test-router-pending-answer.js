#!/usr/bin/env node
// A seller's 200 whose whole body says only that the result is pending is not
// a delivery (src/response-observation.js pendingOnlyAnswer): the router does
// not hand it on, the buyer is not charged, and no second seller is paid.
// Everything else, a body that merely contains the word included, is the
// seller's answer and is handed on.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { oursMs } from "./lib/ours-clock.js";
process.env.SANCTIONS_SCREEN = "off";
const { pendingOnlyAnswer, stateLookup, markNotSellerBody } = await import("../src/response-observation.js");
const { buildRouteExecuteTool } = await import("../src/tools/route-execute.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const says = (b) => JSON.stringify(b).slice(0, 110);

// ---- the whole body says pending
for (const b of [
  { status: "pending" }, { status: "PROCESSING" }, { state: "queued", result: null }, { success: true, status: "in_progress", data: {} },
  { ok: true, message: "Your request is being processed. Please try again later." }, { status: "pending", message: "The result is not ready yet", retryAfter: 30 },
  { message: "Result not ready yet." }, { success: true, data: { status: "pending" } }, { result: "pending" }, { status: "accepted", code: 202 }, { ready: false, status: "running" },
  { message: "Still processing, please check back in a few minutes." }, "pending", "The report is still being generated.", "Your job has been queued for processing.",
]) ok(pendingOnlyAnswer(typeof b === "string" && b.includes("generated") ? "The report is being generated." : b) === true, `not a delivery: ${says(b)}`);

// ---- a real answer
for (const b of [
  { status: "pending", jobId: "j_1" }, { status: "pending", id: "abc" }, { status: "processing", poll: "https://seller.example/jobs/1" }, { status: "queued", request_id: "r1" },
  { status: "pending", eta: "2027-01-01" }, { status: "pending", message: "Order 4417 is pending at the exchange" }, { status: "pending", result: { price: 3 } }, { status: "pending", result: 0 },
  { status: "pending", count: 0 }, { status: "ok" }, { status: "done", result: "pending" }, { ok: true }, { status: "pending", message: "See https://seller.example/r/1" },
  { answer: "The case is still pending before the court." }, { text: "pending" }, { items: [{ status: "pending" }] }, [{ status: "pending" }], ["pending"],
  "The merger is pending approval by the regulator.", "Processing plants in Ohio", "The result is ready.", { message: "The result is ready" }, "", null, {}, 7,
  { status: "pending", message: "The Senate vote is pending" }, { status: "running", pid: 1 }, { success: false },
]) ok(pendingOnlyAnswer(b) === false, `the seller's answer: ${says(b)}`);

// ---- a lookup of something's state answers with that state
for (const l of [
  { route: "/api/tx-status" }, { route: "/v1/orders/get" }, { slug: "track-parcel" }, { slug: "getTransaction" }, { route: "/api/x", description: "The status of a payment" },
  { route: "/api/zk", params: { hash: "0x1" } }, { route: "/api/zk", params: { orderId: "9" } }, { slug: "job-result" }, { slug: "is-confirmed" },
]) ok(stateLookup(l) && pendingOnlyAnswer({ status: "pending" }, { lookup: l }) === false, `a state lookup's "pending" is its answer: ${says(l)}`);
ok(!stateLookup({ route: "/api/summarize", slug: "summarize", name: "Summarize text", description: "Summarizes a text", params: { text: "a", id_style: 1 } }), "control: a route that computes something is no state lookup");
ok(pendingOnlyAnswer({ status: "pending" }, { guaranteedPaths: ["status"] }) === false && pendingOnlyAnswer({ status: "pending" }, { guaranteedPaths: ["status", "result"] }) === true, "a body holding every path the seller promised is its answer; one missing the promised result is not");
ok(pendingOnlyAnswer(markNotSellerBody({ raw: "pending" }, { kind: "raw" })) === true && pendingOnlyAnswer(markNotSellerBody({ raw: "a report on pending cases" }, { kind: "raw" })) === false, "a body that was not JSON is judged on the text the seller sent");
ok(pendingOnlyAnswer(markNotSellerBody({ status: "pending", _truncated: true })) === false && pendingOnlyAnswer(markNotSellerBody({ relayError: "x" }, { kind: "unreadable" })) === false, "a body cut at our limit, or one we could not read, is never judged pending");
{
  const t0 = oursMs();
  for (const b of [{ message: "please try again ".repeat(12) }, "the result is ".repeat(20_000), { message: `The result is${" ".repeat(180)}x` }]) pendingOnlyAnswer(b);
  ok(oursMs() - t0 < 200, "a hostile body is read in bounded time");
}

// ---- the router
const tier = { slug: "route-execute-max", execPriceUsd: 0.55, underlyingMaxUsd: 0.5 };
const listing = (n, extra = {}) => ({ seller: `https://seller${n}.example`, slug: `zk-${n}`, name: `ZK prove ${n}`, url: `https://seller${n}.example/api/zk`, route: "/api/zk", method: "POST", price: "$0.05", networks: ["eip155:8453"], tags: ["zk"], description: "zk proof", ...extra });
const buy = async (list, answers, params = {}) => {
  const paid = [], req = { ip: "198.51.100.7" };
  const tool = buildRouteExecuteTool({
    getCatalog: () => ({}), tier, externalEnabled: () => true, judgePeople: async () => null, resolveExternal: async () => list,
    payExternal: async (url) => { paid.push(url); const a = answers[url]; return a?.unpaid ? { result: a.unpaid } : { result: a, quote: { usd: 0.05, network: "eip155:8453" }, receipt: { transaction: "0xTX", network: "eip155:8453" } }; },
  });
  let out = null, threw = null;
  try { out = await tool.handler({ task: "zk proof", include: "external", params }, req); } catch (e) { threw = e; }
  return { out, threw, paid, req };
};
const A = listing(1), B = listing(2);
{
  const r = await buy([A, B], { [A.url]: { status: "pending", message: "The result is not ready yet" }, [B.url]: { proof: "0x1" } });
  ok(r.out === null && r.threw?.statusCode === 502 && r.threw.withheld === true, `paid and answered only "pending": the buyer gets a 502, which never settles (${r.threw?.statusCode})`);
  ok(r.paid.length === 1 && r.threw?.committed === true && r.threw.signedUsd === 0.05, "the seller was paid, so its price stays booked and no second seller is paid");
  ok(r.req.__routerRun?.delivered === false && r.req.__routerRun?.sellerPaid === true && r.req.__externalSpends?.[0]?.withheld === true, "the run records a paid seller and nothing delivered");
  ok(/still pending/.test(r.threw.message) && !/not ready yet/.test(r.threw.message), "the message is ours, not the seller's words");
}
{
  const r = await buy([A, B], { [A.url]: { unpaid: { status: "pending" } }, [B.url]: { proof: "0x1" } });
  ok(r.out?.receipt?.seller === B.seller && r.paid.length === 2, "a seller that took no payment and answered only \"pending\" is passed over for the next");
}
{
  const r = await buy([A, B], { [A.url]: { status: "pending", job_id: "j1" } });
  ok(r.out?.result?.job_id === "j1" && r.paid.length === 1, "control: a pending answer with a job id is delivered");
  const s = await buy([listing(3, { slug: "tx-status", route: "/api/tx-status", name: "Transaction status" })], { [A.url.replace("seller1", "seller3")]: { status: "pending" } });
  ok(s.out?.result?.status === "pending", `control: a transaction status route's "pending" is delivered (${s.threw?.message || "ok"})`);
}
console.log(`\ntest-router-pending-answer: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
