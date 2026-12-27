// Test for agent402-worker-functions. Offline: a FREE_MODE server on port 0
// (or the one AGENT402_BASE_URL names) serves the catalog and the free tools,
// and a loopback stub serves a wallet-only route that answers 402, so the
// wallet paths are driven with nothing sent anywhere else. The real GAME SDK
// (@virtuals-protocol/game, exact pin, scripts off) is installed into this
// directory's own node_modules, and its GameWorker.step() drives the functions
// the way the GAME planner does: args arrive as { name: { value } }.
import { execSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const GAME_SDK = "@virtuals-protocol/game@0.1.14";

// ONE install command for both, into an empty node_modules (the reason is in
// adapters/llamaindex/test.js). This node_modules holds only these --no-save
// test installs.
if (!existsSync(join(HERE, "node_modules", "agent402-client")) || !existsSync(join(HERE, "node_modules", "@virtuals-protocol", "game"))) {
  rmSync(join(HERE, "node_modules"), { recursive: true, force: true });
  execSync(`npm install ../../client ${GAME_SDK} --no-save --no-package-lock --silent --ignore-scripts --no-audit --no-fund`, { cwd: HERE, stdio: "inherit" });
}
for (const dep of ["agent402-client", "@virtuals-protocol/game"]) {
  if (!existsSync(join(HERE, "node_modules", ...dep.split("/")))) throw new Error(`the install left node_modules/${dep} missing`);
}
const installed = JSON.parse(readFileSync(join(HERE, "node_modules", "@virtuals-protocol", "game", "package.json"), "utf8")).version;

const game = await import("@virtuals-protocol/game");
const mod = await import("./index.js");
const { agent402FunctionSpecs, agent402Functions, agent402Worker, coerceArg, resolveMaxPerCallUsd, FLAGSHIP_SLUGS, DEFAULT_MAX_PER_CALL_USD, MAX_ROWS } = mod;

let pass = 0;
const ok = (c, m) => { if (!c) throw new Error(m); pass++; console.log(`ok - ${m}`); };

let srv = null;
let BASE = process.env.AGENT402_BASE_URL;
if (!BASE) {
  const { bootServer } = await import("../../scripts/lib/boot-server.js");
  srv = await bootServer({ env: { FREE_MODE: "true", X402_SYNC_ON_START: "false", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off" }, stores: "worker-functions" });
  BASE = srv.url;
}

// The wallet-only stub: one route priced over the default ceiling, one under.
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const seen = { paidHeaders: 0, requests: 0 };
const challenge = (usd) => Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(Math.round(usd * 1e6)), asset: BASE_USDC, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }] })).toString("base64");
const stub = createServer((req, res) => {
  seen.requests++;
  if (req.headers["payment-signature"] || req.headers["x-payment"]) seen.paidHeaders++;
  const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/api/pricing") return send(200, { endpoints: [
    { slug: "dear", name: "Dear", method: "POST", path: "/api/dear", price: "$6", computePayable: false, category: "test", description: "A route priced over the default ceiling" },
    { slug: "switch", name: "Switch", method: "POST", path: "/api/switch", price: "$0.01", computePayable: false, category: "test", description: "A route whose second quote is over the ceiling" },
  ] });
  if (u.pathname === "/api/dear") return send(402, {}, { "payment-required": challenge(6) });
  // The unpaid preflight is quoted under the ceiling, the quote the wallet is
  // asked to sign is over it: only the signing guard sees the second one.
  if (u.pathname === "/api/switch") {
    if (req.headers["payment-signature"] || req.headers["x-payment"]) return send(200, { paid: true });
    seen.switchQuotes = (seen.switchQuotes || 0) + 1;
    return send(402, {}, { "payment-required": challenge(seen.switchQuotes === 1 ? 0.01 : 6) });
  }
  return send(404, { error: "not found" });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB = `http://127.0.0.1:${stub.address().port}`;

// The mppClient option reaches agent402-client. Under the default per-call
// cap agent402-client (0.15.0 and later) never hands a paid call to a plain
// payment fetch, so MPP is paid only through an mppClient: an MPP-only 402 is
// paid through the signer once, at its signed amount (a loopback seller and a
// push signer of our own; nothing reaches a chain).
{
  const { startMppSeller, pushSigner, MPP_SLUG } = await import("../../scripts/lib/adapter-mpp-seller.js");
  const seller = await startMppSeller();
  try {
    const signer = pushSigner();
    const { agent402FunctionSpecs: specs402 } = await import("./index.js");
    const builtM = await specs402({ baseUrl: seller.baseUrl, mppClient: signer, slugs: [] });
    const callM = builtM.specs.find((s) => s.name === "agent402_call");
    const doneM = await callM.executable({ slug: MPP_SLUG, params: "{}" });
    if (doneM.status !== "done") throw new Error(`mppClient: agent402_call failed: ${doneM.feedback}`);
    const paidOut = JSON.parse(doneM.feedback);
    if (JSON.stringify(paidOut) !== '{"ok":true,"paidBy":"mpp"}' || signer.st.broadcasts.join() !== "10000" || seller.seen.credentials.length !== 1) {
      throw new Error(`mppClient: an MPP-only $0.01 charge under the default cap was not paid through the signer once (out ${JSON.stringify(paidOut)}, broadcasts ${signer.st.broadcasts.join()}, credentials ${seller.seen.credentials.length})`);
    }
    console.log("ok - mppClient passes through to agent402-client: an MPP-only 402 under the default cap is paid through it once, at its signed amount");
  } finally { await seller.close(); }
}

try {
  ok(installed === "0.1.14", `the pinned GAME SDK is the one installed (${installed})`);

  // The default flagship list is the hosted connector's (src/mcp-flagship.js).
  {
    const src = readFileSync(join(ROOT, "src", "mcp-flagship.js"), "utf8");
    const macro = /export const MACRO_SERIES_SLUG = "([^"]+)";/.exec(src)?.[1];
    const body = /export const FLAGSHIP_SLUGS = \[([\s\S]*?)\];/.exec(src)?.[1] || "";
    const server = body.split("\n").map((l) => l.replace(/\/\/.*$/, "").trim().replace(/,$/, "")).filter(Boolean).map((t) => (t === "MACRO_SERIES_SLUG" ? macro : JSON.parse(t)));
    ok(server.length >= 5 && JSON.stringify(server) === JSON.stringify([...FLAGSHIP_SLUGS]), `FLAGSHIP_SLUGS matches the connector's flagship list (${server.join(", ")})`);
  }

  // Argument reading: GAME hands strings; each is read into the schema's type.
  ok(coerceArg("3", { type: "integer" }) === 3 && coerceArg("2.5", { type: "number" }) === 2.5, "numbers are read from strings");
  ok(coerceArg("true", { type: "boolean" }) === true && coerceArg("false", { type: "boolean" }) === false, "booleans are read from strings");
  ok(JSON.stringify(coerceArg('{"a":1}', { type: "object" })) === '{"a":1}' && Array.isArray(coerceArg("[1]", { type: "array" })), "objects and arrays are read from JSON text");
  for (const [v, p] of [["x", { type: "number" }], ["1.5", { type: "integer" }], ["yes", { type: "boolean" }], ["[1]", { type: "object" }], ["{", { type: "object" }], ["{}", { type: "array" }]]) {
    let threw = null; try { coerceArg(v, p); } catch (e) { threw = e; }
    ok(threw?.inputError === true, `a value that does not read is an input error, never a guessed default (${JSON.stringify(v)} as ${p.type})`);
  }
  ok(resolveMaxPerCallUsd(undefined) === DEFAULT_MAX_PER_CALL_USD && resolveMaxPerCallUsd(0) === null && resolveMaxPerCallUsd("off") === null && resolveMaxPerCallUsd("abc", () => {}) === DEFAULT_MAX_PER_CALL_USD, "the per-call ceiling: default when unset, none for 0 or off, the default kept on a typo");

  // The functions, against the FREE_MODE server.
  const built = await agent402FunctionSpecs({ baseUrl: BASE });
  const names = built.specs.map((s) => s.name);
  ok(names.slice(0, 4).join(",") === "agent402_search,agent402_find,agent402_call,agent402_about", "four catalog functions first: search, find, call, about");
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const listed = new Set(pricing.endpoints.map((e) => e.slug));
  ok(built.slugs.length >= 3 && built.slugs.every((s) => listed.has(s)), `each flagship function is a tool the server lists (${built.slugs.join(", ")})`);
  ok(JSON.stringify([...built.slugs, ...built.skipped].sort()) === JSON.stringify([...FLAGSHIP_SLUGS].sort()) && built.skipped.every((s) => !listed.has(s)), `a flagship the server does not list is skipped and named (${built.skipped.join(", ") || "none"})`);
  ok(names.length === 4 + built.slugs.length && new Set(names).size === names.length && names.every((n) => /^[a-z0-9_]{1,64}$/.test(n)), "one function per listed flagship, every name unique and in GAME's name form");
  for (const s of built.specs) ok(s.description.length > 30 && Array.isArray(s.args) && s.args.every((a) => a.name && a.description), `${s.name}: description and described args`);
  const weather = built.specs.find((s) => s.name === "agent402_weather_current");
  ok(weather && weather.args.length > 0 && /Paid, |Free tier/.test(weather.description), "a flagship function carries its input fields as args and says how it is paid");
  const none = await agent402FunctionSpecs({ baseUrl: BASE, slugs: [] });
  ok(none.specs.length === 4 && none.slugs.length === 0, "slugs: [] gives the four catalog functions alone");
  const byName = Object.fromEntries(built.specs.map((s) => [s.name, s]));

  // search: a capped, labeled list from the catalog.
  const s1 = JSON.parse((await byName.agent402_search.executable({ query: "sha256" })).feedback);
  ok(s1.results.some((r) => r.slug === "hash") && s1.matched >= s1.returned, "agent402_search finds the hash tool for 'sha256'");
  const s2 = JSON.parse((await byName.agent402_search.executable({ query: "hash", limit: "1" })).feedback);
  ok(s2.returned === 1 && s2.matched > 1 && s2.truncated === true && s2.complete === false, "a capped search says so in fields (matched, returned, truncated, complete)");
  const s3 = JSON.parse((await byName.agent402_search.executable({ query: "a", limit: "999" })).feedback);
  ok(s3.returned === MAX_ROWS, `limit is held to ${MAX_ROWS} rows`);
  ok((await byName.agent402_search.executable({ query: "  " })).status === "failed", "an empty query fails and says which argument to pass");
  ok((await byName.agent402_search.executable({ query: "hash", limit: "many" })).status === "failed", "a limit that is not a number fails");

  // find + call + about, driven by the real GameWorker.step().
  const worker = await agent402Worker({ baseUrl: BASE, slugs: [] });
  ok(worker instanceof game.GameWorker && worker.functions.every((f) => f instanceof game.GameFunction), "agent402Worker returns a GameWorker of GameFunctions");
  ok(worker.functions.map((f) => f.toJSON().fn_name).join(",") === "agent402_search,agent402_find,agent402_call,agent402_about", "the worker's functions serialize under their names");
  const plan = [
    { fn: "agent402_find", args: { task: "sha256 hash of a string", k: "3" } },
    { fn: "agent402_call", args: { slug: "hash", params: JSON.stringify({ text: "hello world", algo: "sha256" }) } },
    { fn: "agent402_call", args: { slug: "hash", params: "{not json" } },
    { fn: "agent402_about", args: {} },
  ];
  const results = [];
  let envSeen = null;
  worker.setAgentId("agent-test");
  worker.setGameClient({
    getTaskAction: async (_agent, _submission, _worker, lastResult, environment) => {
      if (lastResult) results.push(lastResult);
      envSeen = environment;
      const next = plan.shift();
      if (!next) return { action_type: "wait", action_args: {} };
      return { action_type: "call_function", action_args: { fn_name: next.fn, fn_id: `id-${results.length}`, args: Object.fromEntries(Object.entries(next.args).map(([k, v]) => [k, { value: v }])) } };
    },
  });
  let steps = 0;
  while (await worker.step("submission-1")) steps++;
  ok(steps === 4 && results.length === 4, `GameWorker.step ran each planned function (${steps} steps)`);
  const [rFind, rCall, rBad, rAbout] = results;
  ok(rFind.action_status === "done" && JSON.parse(rFind.feedback_message).results.some((r) => r.slug === "hash" && r.example), "agent402_find resolves the task to the hash tool with a ready example");
  const want = createHash("sha256").update("hello world").digest("hex");
  const hashed = JSON.parse(rCall.feedback_message);
  ok(rCall.action_status === "done" && (hashed.hex || hashed.digest || hashed.hash) === want, "agent402_call paid the free tier by proof-of-work and returned sha256('hello world')");
  ok(rBad.action_status === "failed" && /must be a JSON object/.test(rBad.feedback_message) && /nothing was called/.test(rBad.feedback_message), "params that are not a JSON object fail before any call");
  const about = JSON.parse(rAbout.feedback_message);
  ok(rAbout.action_status === "done" && about.tools === pricing.endpoints.length && about.spending?.limits?.maxPerCallUsd === DEFAULT_MAX_PER_CALL_USD, "agent402_about reads the live counts and this worker's ceilings");
  ok(envSeen?.agent402?.spending?.limits?.maxPerCallUsd === DEFAULT_MAX_PER_CALL_USD && typeof envSeen.agent402.spending.dailyUsd === "number", "the worker's environment carries its spend and ceilings to the planner");

  // A flagship function runs through the real GameFunction.execute.
  const { functions } = await agent402Functions({ baseUrl: BASE, slugs: ["hash"] });
  const hashFn = functions.find((f) => f.name === "agent402_hash");
  const viaFn = await hashFn.execute({ text: { value: "hello world" }, algo: { value: "sha256" } }, () => {});
  ok(viaFn.status === game.ExecutableGameFunctionStatus.Done && JSON.parse(viaFn.feedback).hex === want, "a per-slug function reads its args and returns the tool's JSON");
  const missing = await hashFn.execute({ algo: { value: "sha256" } }, () => {});
  ok(missing.status === game.ExecutableGameFunctionStatus.Failed && /needs "text"/.test(missing.feedback), "a missing required field fails before any call and names the field");

  // Wallet paths, against the loopback stub only.
  const before = seen.requests;
  const noWallet = (await agent402FunctionSpecs({ baseUrl: STUB, slugs: [] })).specs.find((s) => s.name === "agent402_call");
  const nw = await noWallet.executable({ slug: "dear", params: "{}" });
  ok(nw.status === "failed" && /is paid and this worker has no way to pay/.test(nw.feedback) && !/wallet-only/.test(nw.feedback) && /nothing was signed or charged/.test(nw.feedback), "a wallet-only tool with no way to pay fails and says nothing was charged");
  const { generatePrivateKey } = await import("viem/accounts");
  const capped = (await agent402FunctionSpecs({ baseUrl: STUB, slugs: [], walletKey: generatePrivateKey() })).specs.find((s) => s.name === "agent402_call");
  const cr = await capped.executable({ slug: "dear", params: "{}" });
  ok(cr.status === "failed" && /refused to pay/.test(cr.feedback) && /maxPerCallUsd/.test(cr.feedback), `a quote over the default ceiling is refused (${cr.feedback.slice(0, 160)})`);
  ok(seen.requests > before && seen.paidHeaders === 0, "nothing was signed: no request carried a payment");
  const sw = await capped.executable({ slug: "switch", params: "{}" });
  ok(sw.status === "failed" && /refused to pay/.test(sw.feedback) && seen.switchQuotes >= 2 && seen.paidHeaders === 0, `the ceiling holds on the payment that is signed, not only on the preflight quote (${sw.feedback.slice(0, 120)})`);
  let badKey = null; try { await agent402FunctionSpecs({ baseUrl: STUB, walletKey: "0xnot-a-key-SECRETVALUE" }); } catch (e) { badKey = e; }
  ok(badKey instanceof TypeError && !/SECRETVALUE/.test(badKey.message), "a malformed walletKey is refused without echoing it");
  let badCap = null; try { await agent402FunctionSpecs({ baseUrl: STUB, dailyLimitUsd: "lots" }); } catch (e) { badCap = e; }
  ok(badCap instanceof TypeError && /dailyLimitUsd/.test(badCap.message), "a daily ceiling that does not read is refused at build, never dropped");
  const set = (await agent402FunctionSpecs({ baseUrl: STUB, slugs: [], maxPerCallUsd: 0.5, dailyLimitUsd: 2, maxPerHostUsd: 1 })).client.spendingSummary().limits;
  ok(set.maxPerCallUsd === 0.5 && set.dailyLimitUsd === 2 && set.maxPerHostUsd === 1, "caller-set ceilings reach agent402-client");

  console.log(`\nPASS: agent402-worker-functions: ${pass} checks`);
} finally {
  stub.close();
  if (srv) await srv.stop();
}
