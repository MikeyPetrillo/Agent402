// A sponsored first call is once per wallet, so the wallet it is keyed on must
// be one the payment gate verified. On a Tempo pull credential the gate marks
// a sender it could not prove (a multisig envelope's self-named account, any
// other unproven shape) with `mppTempoPull.ledger: "unverified"`; such a
// sender never claims the offer (src/charge-waiver.js sponsoredPayerVerified,
// read by server.js before claimSponsoredFirstCall).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { sponsoredPayerVerified } from "../src/charge-waiver.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const victim = "0x" + "ab".repeat(20);
const pull = (over) => ({ headers: {}, mppTempoCredential: true, tempoSettling: true, mppTempoSender: null, ...over });

// Snare's shape: a multisig envelope naming another wallet, marked unverified.
ok(sponsoredPayerVerified(pull({ mppTempoPull: { sender: victim, ledger: "unverified", commitment: null, currency: "0x20c0000000000000000000000000000000000000", amountAtomic: "1000" } })) === false, "an unverified Tempo pull sender claims no sponsored offer");
ok(sponsoredPayerVerified(pull({ mppTempoPull: { sender: victim, ledger: "unverified", commitment: "0x" + "1".repeat(64) } })) === false, "an unverified sender with a commitment claims none either");
ok(sponsoredPayerVerified(pull({ mppTempoSender: "0x" + "cd".repeat(20), mppTempoPull: { sender: victim } })) === false, "a pull sender that is not the verified sender claims none");
ok(sponsoredPayerVerified(pull({ mppTempoPull: { sender: "not an address" } })) === false, "a pull sender that is no address claims none");
// Controls: the verified sender (signed, or proven by its fee-payer booking), and every other rail.
ok(sponsoredPayerVerified(pull({ mppTempoSender: victim, mppTempoPull: { sender: victim } })) === true, "CONTROL: the gate's verified sender claims as before");
ok(sponsoredPayerVerified(pull({ mppTempoPull: { sender: victim, ledger: null, commitment: null } })) === true, "CONTROL: a sender proven by its signer's booking (ledger null) claims as before");
ok(sponsoredPayerVerified({ headers: {}, creditsSettled: true, creditsKeyId: "0123456789ab" }) === true && sponsoredPayerVerified({ headers: {} }) === true, "CONTROL: credits and x402 requests are judged by the rail rule as before");

// The caller path: server.js asks before claiming.
const src = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
const claims = [...src.matchAll(/claimSponsoredFirstCall\(req/g)].length;
const gated = [...src.matchAll(/sponsoredPayerVerified\(req\)\s*\?\s*await claimSponsoredFirstCall\(req/g)].length;
ok(claims >= 1 && gated === claims, `every claimSponsoredFirstCall call in server.js is behind sponsoredPayerVerified (${gated} of ${claims})`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
