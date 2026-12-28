// Mainnet only: the seller index never lists a route offered only on testnet
// networks, whichever path found the seller. Open registries were filtered at
// discovery (itemHasMainnetAccept); a registration on /sell or a crawled seed
// was not, so a testnet-only origin could be listed. The store's own rule
// (IndexCache.set, src/testnet-networks.js) and the registration answer close
// that gap. Offline: injected crawlers and the cache itself, no network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTestnetNetwork, testnetOnlyRow, dropTestnetOnlyRows, ALGORAND_MAINNET_PREFIX, TESTNET_ONLY_ERROR } from "../src/testnet-networks.js";
import { CHAIN_PAGES } from "../src/market-page.js";
// The index is loaded after its store is named (market-page.js loads it too when it reads a seller).
process.env.SUBMITTED_SEEDS_FILE = join(mkdtempSync(join(tmpdir(), "testnet-listings-")), "submitted-seeds.json");
const { registerOrigin, validateOriginInput, itemHasMainnetAccept, _cacheForTests, __testResetSubmitted, loadLeftListing, listingStateOf, __leftListingForTest, LEFT_LISTING_FILE, LEFT_LISTING_KEEP_MS } = await import("../src/x402-index.js");

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// --- which networks are testnets
for (const n of ["eip155:84532", "base-sepolia", "eip155:11155111", "eip155:43113", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "solana:4uhcVJyU9pJkvQyS88uRDiswHXSRkY3z", "solana-devnet", "stellar:testnet", "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI="]) ok(isTestnetNetwork(n), `${n} is a testnet`);
for (const n of ["eip155:8453", "base", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana", "stellar:pubnet", "eip155:137", `${ALGORAND_MAINNET_PREFIX}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`, "", null, 7]) ok(!isTestnetNetwork(n), `control: ${JSON.stringify(n)} is not a testnet`);
ok(CHAIN_PAGES.algorand.isNetwork(`${ALGORAND_MAINNET_PREFIX}x`) && !CHAIN_PAGES.algorand.isNetwork("algorand:SGO1GKSz"), "the Algorand mainnet prefix is the one the chain page reads");
ok(!itemHasMainnetAccept({ accepts: [{ network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }] }) && itemHasMainnetAccept({ accepts: [{ network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }, { network: "eip155:8453" }] }), "the open-registry filter reads the same list: a Solana devnet-only listing is skipped, a mixed one kept");

// --- rows
ok(testnetOnlyRow({ networks: ["eip155:84532", "solana-devnet"] }) && !testnetOnlyRow({ networks: ["eip155:84532", "eip155:8453"] }) && !testnetOnlyRow({ networks: [] }) && !testnetOnlyRow({}), "a row is testnet-only when every known network is a testnet; a mixed row or one with no known network is not");
{
  const e = { tools: [{ route: "/a", networks: ["eip155:8453"] }] };
  ok(dropTestnetOnlyRows(e).entry === e, "an entry with no testnet-only row is the same object");
}

// --- the store
const cache = _cacheForTests();
const tool = (route, networks) => ({ slug: route.slice(1), route, networks, price: 0.01 });
cache.set("https://only-testnet.example", { tools: [tool("/a", ["eip155:84532"]), tool("/b", ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"])], fetchedAt: Date.now() });
ok(!cache.has("https://only-testnet.example"), "an entry whose every row is offered only on testnets is not stored");
cache.set("https://mixed.example", { tools: [tool("/a", ["eip155:84532"]), tool("/b", ["eip155:8453"]), tool("/c", undefined)], fetchedAt: Date.now() });
ok(cache.get("https://mixed.example")?.tools.map((t) => t.route).join() === "/b,/c", "control: a mixed seller keeps its mainnet rows and its rows with no known network, and loses its testnet-only rows");
cache.set("https://mixed.example", { tools: [tool("/a", ["eip155:84532"])], fetchedAt: Date.now() });
ok(!cache.has("https://mixed.example"), "a listed seller whose next read is testnet-only leaves the index");

// --- registration (/sell and POST /api/index/register)
__testResetSubmitted();
const submit = async (raw, tools) => {
  const v = validateOriginInput(raw, { selfOrigin: "https://agent402.tools" });
  return registerOrigin(v.origin, { crawl: async () => ({ manifest: { name: "T" }, tools, error: null, history: [true] }) });
};
const refused = await submit("https://testnet-seller.example", [tool("/v1/x", ["eip155:84532"]), tool("/v1/y", ["base-sepolia"])]);
ok(refused.listed === false && refused.error === TESTNET_ONLY_ERROR && !cache.has("https://testnet-seller.example"), `a registration whose routes are all testnet-only is refused with the reason (${refused.error})`);
const listed = await submit("https://mainnet-seller.example", [tool("/v1/x", ["eip155:8453"])]);
ok(listed.listed === true, "control: a mainnet registration is listed");
const mixed = await submit("https://both-seller.example", [tool("/v1/x", ["eip155:84532"]), tool("/v1/y", ["eip155:8453", "eip155:84532"])]);
ok(mixed.listed === true && cache.get("https://both-seller.example")?.tools.map((t) => t.route).join() === "/v1/y", "control: a seller with one mainnet route is listed with that route only");
const unknown = await submit("https://unprobed-seller.example", [tool("/v1/x", undefined)]);
ok(unknown.listed === true, "control: a route whose network is not yet known is listed");

// --- a listed seller that left this way is read again after a restart
{
  const O = "https://was-listed.example", NEVER = "https://never-listed.example";
  const has = (list, origin) => list.some((x) => x === origin);
  cache.set(O, { tools: [tool("/a", ["eip155:8453"])], fetchedAt: Date.now() });
  cache.set(O, { tools: [tool("/a", ["eip155:84532"])], fetchedAt: Date.now() });
  cache.set(NEVER, { tools: [tool("/a", ["eip155:84532"])], fetchedAt: Date.now() });
  const held = __leftListingForTest({ flush: true });
  ok(!cache.has(O) && has(held.left, O) && !has(held.left, NEVER), "a listed seller whose read turned testnet-only is remembered; an origin that was never listed is not");
  const file = JSON.parse(readFileSync(LEFT_LISTING_FILE, "utf8"));
  ok(file[O] > 0, "it is kept in the store");
  const gone = __leftListingForTest({ forget: true });
  ok(!has(gone.seeds, O) && listingStateOf(O).state === "not-listed", "control: a restarted process holds no trace of it");
  await loadLeftListing();
  ok(has(__leftListingForTest().seeds, O) && listingStateOf(O).state === "testnet-only", "after the boot's load it is in the crawl's list, and its state says why it is not listed");
  cache.set(O, { tools: [tool("/a", ["eip155:8453"])], fetchedAt: Date.now() });
  __leftListingForTest({ flush: true });
  ok(cache.has(O) && !(O in JSON.parse(readFileSync(LEFT_LISTING_FILE, "utf8"))), "read with a mainnet accept, it is listed again and leaves the store");
  __leftListingForTest({ forget: true });
  writeFileSync(LEFT_LISTING_FILE, JSON.stringify({ [O]: Date.now() - LEFT_LISTING_KEEP_MS - 1000 }));
  await loadLeftListing();
  ok(!has(__leftListingForTest().left, O), "one that stayed testnet-only past the keep time is let go");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
