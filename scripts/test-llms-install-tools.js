// llms-install.md and mcp/README.md name the tools the npm package lists, as
// it lists them:
//   - the tool list in llms-install.md is the text scripts/mcp-what-you-get.js
//     writes from the package's own tools/list (no key, a credits key, a
//     wallet key), so a tool added to, dropped from or gated differently in
//     the package fails here until the section is written again;
//   - the prose beside it never says the package pays catalog tools over MPP
//     (it signs x402 there), and names no dotted tool the package does not list;
//   - mcp/README.md names every listed tool, and its payment table says no for
//     each way to pay that the package refuses (mcp/x402-schemes.js).
// Offline: the package is booted over stdio against a local stub on port 0.
//
//   node scripts/test-llms-install-tools.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { packageListings, renderSection, sectionOf, START, END, INSTALL_DOC } from "./mcp-what-you-get.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const listings = await packageListings();
const withoutDecide = await packageListings({ decide: false });
const want = await renderSection(listings, withoutDecide);
const doc = readFileSync(INSTALL_DOC, "utf8");
const have = sectionOf(doc);
const names = (l) => l.map((t) => t.name);

ok(have === want, "llms-install.md's tool list is what the package's tools/list says now (else: node scripts/mcp-what-you-get.js --write)");
ok(names(listings.none).length >= 15 && names(listings.wallet).length > names(listings.none).length, `the package was read in each state (${names(listings.none).length} tools with no key, ${names(listings.credits).length} with a credits key, ${names(listings.wallet).length} with a wallet key)`);

// What the walk-through found wrong in the hand-written list, held by name.
const walletOnly = names(listings.wallet).filter((n) => !names(listings.none).includes(n));
ok(walletOnly.includes("router.execute") && walletOnly.includes("sellers.list"), `router.execute and sellers.list are listed only with a wallet key (${walletOnly.join(", ")})`);
for (const n of ["decide.plan", "decide.execute", "pay.fetch", "pay.receipts", "demand.request", "decide.feedback"]) {
  ok(names(listings.none).includes(n) && want.includes(`\`${n}\``), `${n} is listed with no wallet and the section names it`);
}
ok(/With a wallet key[^\n]*adding:\n\n(?:- `[a-z.]+`: [^\n]+\n)+/.test(want) && walletOnly.every((n) => want.split("adding:")[1].includes(`\`${n}\``)) && !want.split("adding:")[0].includes("`router.execute`"), "the section puts the wallet-only tools under the wallet heading, not in the no-wallet list");
ok(!names(withoutDecide.none).some((n) => /^decide\./.test(n)) && /listed only while the server's catalog lists the Decide service/.test(want), "the decide tools are listed only with the Decide service, and the section says so");

// The stock quote is first-class only on a server with a stock data provider,
// so the section, written for the default service, does not name it.
{
  const withStock = await packageListings({ stock: true });
  ok(names(withStock.none).includes("market.quote") && !names(listings.none).includes("market.quote") && !want.includes("market.quote"), "market.quote is listed only when the catalog lists the stock quote, and the section does not promise it");
}

// Controls: the render follows the listing, and the read needs both markers.
{
  const dropped = { ...listings, none: listings.none.filter((t) => t.name !== "pay.fetch") };
  ok((await renderSection(dropped, withoutDecide)) !== want, "control: a listing without pay.fetch renders a different section");
  const promoted = { ...listings, none: listings.wallet };
  ok(/A wallet key adds no tool to the list\./.test(await renderSection(promoted, withoutDecide)), "control: were the router listed with no wallet, the section would say a wallet adds nothing");
  ok(sectionOf("no markers here") === null && sectionOf(`${END}\n${START}`) === null && sectionOf(`a\n${START}\nx\n${END}\nb`) === `${START}\nx\n${END}`, "control: the section is read only between both markers, in order");
}

// The prose of the whole "What you get" part.
{
  const a = doc.indexOf("## What you get");
  const b = doc.indexOf("\n## ", a + 5);
  const part = doc.slice(a, b);
  ok(a > 0 && b > a && part.includes(START), "the tool list sits in the What you get part");
  const catalogCall = part.split("\n- ").find((x) => x.startsWith("`catalog.call(")) || "";
  ok(catalogCall && /x402/.test(catalogCall) && /credits\s+key/.test(catalogCall) && /proof-of-work/.test(catalogCall) && /does not pay catalog tools\s+over MPP/.test(catalogCall), "catalog.call is said to pay by x402, the credits key or proof-of-work, and not over MPP");
  ok(!/x402 \/ MPP payment/.test(part), "the part no longer says the package handles x402 / MPP payment for catalog calls");
  ok(/does not sign on\s+Stellar or Algorand/.test(part) && /pays over MPP only through `pay\.fetch`/.test(part), "the part says what the package does not sign");
  // Every dotted tool name written in the part is one the package lists.
  const TOOL = /`((?:catalog|payment|server|sellers|router|pay|demand|decide|pdf|macro|weather|browser|market|audio|memory|web|credits|image|video|second)\.[a-z]+)[`(]/g;
  const written = [...new Set([...part.matchAll(TOOL)].map((m) => m[1]))];
  const unlisted = written.filter((n) => !names(listings.wallet).includes(n));
  ok(written.length >= names(listings.wallet).length && unlisted.length === 0, `every tool the part names is one the package lists${unlisted.length ? ` (not listed: ${unlisted.join(", ")})` : ` (${written.length} names)`}`);
}

// The package README.
{
  const readme = readFileSync(join(ROOT, "mcp/README.md"), "utf8");
  const missing = names(listings.wallet).filter((n) => !readme.includes(`\`${n}\``));
  ok(missing.length === 0, `mcp/README.md names every tool the package lists${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
  const row = (re) => readme.split("\n").find((l) => l.startsWith("|") && re.test(l)) || "";
  const cell = (l) => (l.split("|")[2] || "").trim();
  ok(cell(row(/Stellar or Algorand/)) === "no" && cell(row(/batch-settlement/)) === "no" && cell(row(/Lightning/)) === "no", "its payment table says no for Stellar and Algorand, batch-settlement and Lightning");
  ok(cell(row(/^\| x402 `exact`, USDC on an EVM chain/)) === "yes" && cell(row(/^\| x402 `exact`, USDC on Solana/)) === "yes" && cell(row(/^\| x402 `upto`/)) === "yes" && /`pay\.fetch` only/.test(cell(row(/^\| MPP Tempo charge or session/))), "and yes for what it signs, with MPP under pay.fetch only");
  // The table against the code it describes.
  const { SIGNED_SCHEMES, unpayableSchemes, CAN_PAY_X402 } = await import("../mcp/x402-schemes.js");
  ok(Object.keys(SIGNED_SCHEMES).sort().join() === "exact,upto" && SIGNED_SCHEMES.exact.join() === "eip155,solana" && SIGNED_SCHEMES.upto.join() === "eip155", "the package signs exactly the schemes and network families the table marks yes");
  for (const [label, accept] of [["Stellar", { scheme: "exact", network: "stellar:pubnet" }], ["Algorand", { scheme: "exact", network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" }], ["batch-settlement", { scheme: "batch-settlement", network: "eip155:8453" }], ["Lightning", { scheme: "exact", network: "lnbtc:000000000019d6689c085ae165831e93" }]]) {
    const why = unpayableSchemes([accept], { evm: true, solana: true });
    ok(why && why.text.includes(label) && why.text.includes(CAN_PAY_X402), `a ${label} offer is refused at run time, by name, with what the package can pay`);
  }
  ok(!/decide\.feedback[^\n]*hosted connector only|lists no `?demand\.request/.test(readme), "the README does not say the two shared free tools are the hosted connector's alone");
}

console.log(`\n${fail === 0 ? "OK" : "FAILED"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
