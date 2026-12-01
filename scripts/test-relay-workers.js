// The two relay Workers (workers/algorand-relay, workers/sei-rpc-relay) and
// the Workers' compatibility date. Offline: each Worker's module is imported
// and its fetch handler called with a stubbed upstream.
//   - every Worker's wrangler.toml names the one compatibility date;
//   - a relay passes the caller's own signal to its upstream fetch, so a
//     caller that goes away ends the upstream read;
//   - the narrow surface is unchanged: method, token, path and method
//     allowlists refuse before any upstream call.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const COMPATIBILITY_DATE = "2026-12-01";
const workersDir = new URL("../workers/", import.meta.url);
const names = readdirSync(workersDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
ok(names.join() === "algorand-relay,sei-rpc-relay,status-probe", `the Workers this suite reads (${names.join(", ")}); a new one is added here`);
for (const n of names) {
  const toml = readFileSync(new URL(`${n}/wrangler.toml`, workersDir), "utf8");
  const dates = [...toml.matchAll(/^compatibility_date\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
  ok(dates.length === 1 && dates[0] === COMPATIBILITY_DATE, `${n}: compatibility_date is ${COMPATIBILITY_DATE} (${dates.join(", ") || "none"})`);
}

const algorand = (await import("../workers/algorand-relay/src/index.js")).default;
const sei = (await import("../workers/sei-rpc-relay/src/index.js")).default;
const ENV = { RELAY_TOKEN: "relay-token-not-real" };
const AUTH = { Authorization: `Bearer ${ENV.RELAY_TOKEN}` };
const realFetch = globalThis.fetch;
let seen = [];
const stub = (impl) => { seen = []; globalThis.fetch = async (url, init = {}) => { seen.push({ url: String(url), init }); return impl(url, init); }; };
const okJson = () => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json", "set-cookie": "a=b" } });
const RELAYS = [
  ["algorand-relay", algorand, (o = {}) => new Request("https://relay.example/algod/v2/status?x=1", { method: "GET", headers: AUTH, ...o }), "https://mainnet-api.4160.nodely.dev/v2/status?x=1"],
  ["sei-rpc-relay", sei, (o = {}) => new Request("https://relay.example/", { method: "POST", headers: { ...AUTH, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }), ...o }), "https://evm-rpc.sei-apis.com"],
];

for (const [name, worker, makeRequest, upstreamUrl] of RELAYS) {
  // The caller's signal rides the upstream fetch.
  stub(okJson);
  const request = makeRequest();
  const res = await worker.fetch(request, ENV);
  ok(res.status === 200 && seen.length === 1 && seen[0].url === upstreamUrl, `${name}: an allowed request is relayed to its upstream (${res.status}, ${seen[0]?.url})`);
  ok(seen[0]?.init.signal === request.signal && request.signal instanceof AbortSignal, `${name}: the upstream fetch carries the caller's own signal`);
  ok(res.headers.get("x-relay") === `agent402-${name}` && res.headers.get("set-cookie") === null, `${name}: the answer is marked and the upstream's cookie is dropped`);

  // A caller that goes away ends the upstream read: the stub only ends when
  // the signal it was handed fires, as a real fetch does.
  const caller = new AbortController();
  let upstreamEnded = null;
  stub((_url, init) => new Promise((_, reject) => {
    if (!init.signal) return; // never settles: the handler would hang, and the race below reports it
    init.signal.addEventListener("abort", () => { upstreamEnded = "aborted"; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
  }));
  const pending = worker.fetch(makeRequest({ signal: caller.signal }), ENV);
  await new Promise((r) => setTimeout(r, 20));
  ok(seen.length === 1 && upstreamEnded === null, `${name}: control: the upstream read is open while the caller waits`);
  caller.abort();
  const ended = await Promise.race([pending.then((r) => r.status, (e) => e?.name || "threw"), new Promise((r) => setTimeout(() => r("still running"), 2_000))]);
  ok(upstreamEnded === "aborted" && ended !== "still running", `${name}: the caller leaving ends the upstream read (${ended})`);

  // Refusals come before any upstream call.
  stub(okJson);
  const noToken = await worker.fetch(makeRequest({ headers: { "content-type": "application/json" } }), ENV);
  const wrongToken = await worker.fetch(makeRequest({ headers: { Authorization: "Bearer nope", "content-type": "application/json" } }), ENV);
  const unconfigured = await worker.fetch(makeRequest(), {});
  ok(noToken.status === 401 && wrongToken.status === 401 && unconfigured.status === 503 && seen.length === 0, `${name}: no token, a wrong token and an unset secret are refused with no upstream call`);
}
{
  stub(okJson);
  const post = await algorand.fetch(new Request("https://relay.example/algod/v2/status", { method: "POST", headers: AUTH, body: "{}" }), ENV);
  const offPath = await algorand.fetch(new Request("https://relay.example/v1/anything", { headers: AUTH }), ENV);
  const idx = await algorand.fetch(new Request("https://relay.example/idx/v2/accounts/ABC", { headers: AUTH }), ENV);
  ok(post.status === 405 && offPath.status === 403 && idx.status === 200 && seen.length === 1 && seen[0].url === "https://mainnet-idx.4160.nodely.dev/v2/accounts/ABC", "algorand-relay: GET only, the path allowlist holds, /idx goes to the indexer");
  stub(okJson);
  const send = (body, method = "POST") => sei.fetch(new Request("https://relay.example/", { method, headers: { ...AUTH, "content-type": "application/json" }, ...(method === "POST" ? { body } : {}) }), ENV);
  const get = await send(null, "GET");
  const write = await send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] }));
  const batch = await send(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" }]));
  const big = await send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: ["x".repeat(17 * 1024)] }));
  const junk = await send("{not json");
  ok(get.status === 405 && write.status === 403 && batch.status === 403 && big.status === 413 && junk.status === 400 && seen.length === 0, "sei-rpc-relay: POST only, read-only methods, no batch, the body cap and JSON are checked with no upstream call");
}

globalThis.fetch = realFetch;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
