// Test-only preload (node --import): the outside seller of
// scripts/test-seller-ads-serve.js, on a name that does not exist. Its host
// resolves to a public address, its TXT records come from the file the suite
// writes (SELLER_ADS_TEST_FILE: { txt: { "<host>": ["<record>"] } }), and a
// request to it is answered here with its 402; every other name and request is
// untouched. It refuses to load without SELLER_ADS_TEST_FILE, so it can never
// ride a real boot by accident.
import dns from "node:dns/promises";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const file = process.env.SELLER_ADS_TEST_FILE;
if (!file) throw new Error("seller-ads-preload: SELLER_ADS_TEST_FILE is not set; this preload is for suites only");
const HOST = "api.parcel-quotes.test";
const read = () => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
const missing = (name) => Object.assign(new Error(`query ENOTFOUND ${name}`), { code: "ENOTFOUND" });
const { resolve4, resolve6 } = dns.Resolver.prototype;
dns.Resolver.prototype.resolve4 = function (name, ...a) { return name === HOST ? Promise.resolve(["93.184.215.14"]) : resolve4.call(this, name, ...a); };
dns.Resolver.prototype.resolve6 = function (name, ...a) { return name === HOST ? Promise.resolve([]) : resolve6.call(this, name, ...a); };
dns.resolveTxt = async (name) => { const rows = read().txt?.[name]; if (!rows) throw missing(name); return rows.map((r) => [r]); };
syncBuiltinESMExports();
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  if (url.hostname !== HOST) return real(input, init);
  if (url.pathname !== "/v1/quote") return new Response("not found", { status: 404 });
  return new Response(JSON.stringify({ x402Version: 2, resource: { url: url.href, description: "CSV to JSON" }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "10000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] }), { status: 402, headers: { "content-type": "application/json" } });
};
