// /api/leaderboard decides our own row by our configured wallet only
// (WALLET_ADDRESS). A caller's ?self= only filters the external view (its own
// row out of its own ranking); it never labels a row as ours, so no caller can
// make another seller's row read "Agent402.Tools" (serveSellerRow names a self
// row ours).
//   node scripts/test-leaderboard-self-view.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { leaderboardSelfView } from "../src/leaderboard.js";
import { serveSellerRow, SELF_ROW_NAME } from "../src/listing-text.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const OURS = "0x" + "ab".repeat(20), RIVAL = "0x" + "e1".repeat(20), OTHER = "0x" + "e2".repeat(20);
const board = [{ wallet: RIVAL, name: "Rival" }, { wallet: OURS, name: "Ours" }, { wallet: OTHER, name: "Other" }];

const all = leaderboardSelfView(board, { include: "all", ownWallet: OURS.toUpperCase().replace("0X", "0x"), queryWallet: RIVAL });
ok(all.find((r) => r.wallet === RIVAL)?.self !== true, "?self= naming another wallet does not label its row ours");
ok(all.find((r) => r.wallet === OURS)?.self === true && all.filter((r) => r.self).length === 1, "our configured wallet's row is the only one labeled ours (case-insensitive)");
ok(all.map(serveSellerRow).filter((r) => r.name === SELF_ROW_NAME).length === 1 && serveSellerRow(all.find((r) => r.wallet === RIVAL)).name !== SELF_ROW_NAME, "only our row is served under our name");
ok(leaderboardSelfView(board, { include: "all", ownWallet: "", queryWallet: RIVAL }).every((r) => !r.self), "no configured wallet: no row is ours, whatever the query says");

const ext = leaderboardSelfView(board, { include: "external", ownWallet: OURS, queryWallet: RIVAL });
ok(!ext.some((r) => r.wallet === RIVAL) && !ext.some((r) => r.wallet === OURS) && ext.some((r) => r.wallet === OTHER) && ext.every((r) => !r.self),
  "external: ?self= filters its own row out, our row stays out too, and nothing is labeled");
ok(leaderboardSelfView(board, { include: "external", ownWallet: OURS }).length === 2, "external with no ?self=: only our row is left out");

const src = serverSource();
const at = src.indexOf('app.get("/api/leaderboard"');
const route = src.slice(at, at + 6000);
ok(/leaderboardSelfView\(/.test(route) && !/req\.query\.self \|\| WALLET_ADDRESS/.test(route) && !/\{ \.\.\.r, self: true \}/.test(route), "the route labels through leaderboardSelfView, never from the query");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
