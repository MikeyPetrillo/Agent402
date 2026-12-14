#!/usr/bin/env node
// The paid canary's reading of an option missing from a live 402
// (scripts/lib/canary-cap-drop.js, wired in scripts/paid-canary.js).
//
//   1. An EVM rail the server reports cut by the cap's own order
//      (CAP_DROP_FIRST: OP Mainnet's plain exact accept) is a SKIP, never a
//      failure; the same rail missing with no such report still fails (the
//      negative assertion, against that live control).
//   2. CASHCAT and the x402 lnbtc entry, cut past the order: CAP-DROPPED
//      while ACCEPTED_TAIL_CUTS names them, a failure when it does not.
//   3. The two public reads, against a stub on port 0, and a read that fails.
//   4. paid-canary.js calls it on each of the three paths before its own
//      verdict, and keeps the DROPPED OUT failure behind it.
//
//   node scripts/test-canary-cap-drop.js
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { readCapDrop, capDropVerdict, missingOptionOutcome, CASHCAT_OPTION, LNBTC_OPTION } from "./lib/canary-cap-drop.js";
import { CAP_DROP_FIRST, ACCEPTED_TAIL_CUTS } from "../src/accepts-cap.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const OP = `${CAP_DROP_FIRST[0].scheme}@${CAP_DROP_FIRST[0].network}`;
const info = (word, options) => ({ word, options });

// ---- 1. an EVM rail ---------------------------------------------------------
{
  const live = info("by-order", [{ option: OP, network: "optimism", cut: "by-order" }]);
  ok(missingOptionOutcome(live, OP)?.kind === "skip", "control: OP Mainnet reported cut by order is a SKIP");
  ok(/SKIP|owner order/.test(missingOptionOutcome(live, OP).detail), "and says it was cut by the owner's order");
  ok(missingOptionOutcome(info("tail-cut", live.options), OP)?.kind === "skip", "control: the same while other options are cut past the order");
  ok(missingOptionOutcome(info("none", live.options), OP) === null, "OP missing while the word reads none: no excuse, the leg fails as before");
  ok(missingOptionOutcome(info("by-order", []), OP) === null, "OP missing and not listed as cut: the leg fails as before");
  ok(missingOptionOutcome(info(null, []), OP) === null, "OP missing and the reads failed: the leg fails as before");
  ok(missingOptionOutcome(live, "exact@eip155:137") === null, "Polygon missing: not reported cut, the leg fails as before");
  ok(missingOptionOutcome(info("by-order", [{ option: "exact@eip155:137", cut: "by-order" }]), "exact@eip155:137") === null, "a server listing Polygon as cut by order is not believed: CAP_DROP_FIRST does not name it");
  ok(missingOptionOutcome(info("tail-cut", [{ option: "exact@eip155:137", cut: "tail" }]), "exact@eip155:137")?.kind === "fail", "Polygon cut past the order: a failure");
}

// ---- 2. CASHCAT and lnbtc ---------------------------------------------------
{
  const cut = info("tail-cut", [{ option: CASHCAT_OPTION, cut: "tail" }, { option: LNBTC_OPTION, cut: "tail" }]);
  for (const o of [CASHCAT_OPTION, LNBTC_OPTION]) {
    const want = ACCEPTED_TAIL_CUTS.includes(o) ? "accepted-tail" : "tail";
    ok(capDropVerdict(cut, o) === want, `${o}: cut past the order reads ${want}`);
    ok(missingOptionOutcome(cut, o)?.kind === (want === "accepted-tail" ? "cap-dropped" : "fail"), `${o}: ${want === "accepted-tail" ? "CAP-DROPPED, not a failure" : "a failure"}`);
    ok(missingOptionOutcome(info("none", []), o) === null, `${o}: not reported cut keeps the leg's own verdict`);
  }
  const lnSrc = readFileSync(new URL("../src/x402-lnbtc.js", import.meta.url), "utf8");
  ok(lnSrc.includes(`LNBTC_MAINNET = "${LNBTC_OPTION.replace(/^exact@/, "")}"`), "LNBTC_OPTION names src/x402-lnbtc.js's network");
}

// ---- 3. the public reads ----------------------------------------------------
{
  let mode = "ok";
  const srv = createServer((req, res) => {
    req.resume();
    if (mode === "down") { res.writeHead(503); res.end(); return; }
    const body = req.url === "/api/gateway-status" ? { capDropped: { status: "by-order" } }
      : req.url === "/.well-known/x402" ? { payment: { x402: { networks: ["base", "optimism"], capDropped: { networks: ["optimism"], options: [{ option: OP, network: "optimism", cut: "by-order" }], note: "n" } } } } : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body || {}));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${srv.address().port}`;
  const got = await readCapDrop(target);
  ok(got.word === "by-order" && got.options.length === 1 && missingOptionOutcome(got, OP)?.kind === "skip", "the two reads give the SKIP verdict for OP Mainnet");
  mode = "down";
  const down = await readCapDrop(target);
  ok(down.word === null && missingOptionOutcome(down, OP) === null, "a read that fails excuses nothing");
  srv.close();
}

// ---- 4. the canary's paths --------------------------------------------------
{
  const src = readFileSync(new URL("./paid-canary.js", import.meta.url), "utf8");
  const at = src.indexOf("if (!accepts.length) {");
  const evm = src.slice(at, src.indexOf("const payload = await client.createPaymentPayload", at));
  ok(/missingOptionOutcome\(await capDropInfo\(\), `exact@\$\{leg\.caip2\}`\)/.test(evm) && /capCut\.kind !== "fail"/.test(evm) && evm.indexOf("capCut") < evm.indexOf("DROPPED OUT"), "the EVM legs read the cap report first and still fail DROPPED OUT otherwise");
  ok(/missingOptionOutcome\(await capDropInfo\(\), CASHCAT_OPTION\)/.test(src), "the CASHCAT leg reads it when its accept is not offered");
  ok(/missingOptionOutcome\(await capDropInfo\(\), LNBTC_OPTION\)/.test(src), "the lnbtc leg reads it when its result is missing or a skip");
  ok(/CAP-DROPPED/.test(src) && /SKIP \(cap-dropped by owner order\)/.test(src), "the status lines name CAP-DROPPED and SKIP (cap-dropped by owner order)");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
