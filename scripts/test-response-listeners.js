// A paid call holds a bounded number of "finish" and "close" listeners on its
// response, and the process logs no MaxListenersExceededWarning for it.
//
// Every module that acts on the final response (request timing, the gates,
// idempotency, the hang-up and outcome recorders, phase timing, receipts,
// telemetry) used to put its own listener on it, so one x402 call carried
// eleven or twelve "close" and ten or eleven "finish" listeners, past Node's
// default bound of ten, and production logged the listener-leak warning on
// paid calls. They now register through src/response-events.js, which puts
// one listener per event on the response.
//
//   1. The helper keeps EventEmitter's semantics: order, once and on, removal
//      (the shared listener comes off with the last registration), a
//      registration made during an emit does not run in it, a throwing
//      callback does not stop the rest and its error is thrown after them.
//   2. Static: no module under src/ listens on a response's "finish" or
//      "close" directly (a new one would push the count back up).
//   3. A paid server against a stub facilitator: x402 calls (a GET answered
//      from local state, its replay, a POST, a POST whose handler fails, an
//      unpaid 402), each response's listener counts read from inside the
//      server (scripts/lib/response-listener-preload.js): none over the bound
//      and no warning. Fails on the tree before the helper (12 and 11 seen).
//
//   node scripts/test-response-listeners.js
import "./lib/file-mode.js";
import { maxOf } from "./lib/spread-safe.js";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";
import { responseOn, responseOnce, responseOff, responseListenerCount } from "../src/response-events.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// ---- 1. the helper ----------------------------------------------------------
{
  const res = new EventEmitter();
  const seen = [];
  responseOn(res, "finish", () => seen.push("a"));
  responseOnce(res, "finish", () => seen.push("b"));
  responseOn(res, "close", () => seen.push("c"));
  responseOnce(res, "close", () => seen.push("d"));
  responseOn(res, "finish", () => seen.push("e"));
  ok(res.listenerCount("finish") === 1 && res.listenerCount("close") === 1, `five registrations put one listener per event on the response (${res.listenerCount("finish")}, ${res.listenerCount("close")})`);
  ok(responseListenerCount(res, "finish") === 3 && responseListenerCount(res, "close") === 2, "the registrations are all counted");
  res.emit("finish"); res.emit("close");
  ok(seen.join("") === "abecd", `they run in the order made (${seen.join("")})`);
  res.emit("finish"); res.emit("close");
  ok(seen.join("") === "abecdaec", `a once registration runs once, an on registration on every emit (${seen.join("")})`);

  const r2 = new EventEmitter();
  const f = () => {}; const g = () => {};
  responseOnce(r2, "close", f); responseOnce(r2, "close", g);
  responseOff(r2, "close", f);
  ok(r2.listenerCount("close") === 1 && responseListenerCount(r2, "close") === 1, "removing one of two keeps the shared listener");
  responseOff(r2, "close", g);
  ok(r2.listenerCount("close") === 0 && responseListenerCount(r2, "close") === 0, "removing the last takes the shared listener off the response");
  let late = 0;
  responseOnce(r2, "close", () => { late++; });
  r2.emit("close");
  ok(late === 1 && r2.listenerCount("close") === 0, "a registration after the shared listener came off attaches again, runs, and leaves nothing behind");

  const r3 = new EventEmitter();
  const order = [];
  responseOnce(r3, "finish", () => { order.push(1); responseOnce(r3, "finish", () => order.push("added")); responseOff(r3, "finish", third); });
  responseOnce(r3, "finish", () => { order.push(2); throw new Error("boom"); });
  const third = () => order.push(3);
  responseOnce(r3, "finish", third);
  let thrown = null;
  try { r3.emit("finish"); } catch (e) { thrown = e; }
  ok(order.join(",") === "1,2,3", `one removed during the emit still runs in it, one added during it does not, a throw does not stop the rest (${order.join(",")})`);
  ok(thrown?.message === "boom", "the callback's error is thrown after the others ran, as an emit throws it");
  r3.emit("finish");
  ok(order.join(",") === "1,2,3,added", "the one added during the first emit runs on the next");

  let threw = false;
  try { responseOnce(undefined, "close", () => {}); responseOn({}, "finish", () => {}); responseOff(null, "close", () => {}); } catch { threw = true; }
  ok(!threw, "a missing response or one with no event methods is ignored");
  let refused = false;
  try { responseOn(new EventEmitter(), "drain", () => {}); } catch { refused = true; }
  ok(refused, "an event other than finish and close is refused");
}

// ---- 2. static: no direct finish/close listener on a response in src/ -------
{
  const DIRECT = /\b(res|response|req\.res)\??\.(on|once|addListener|prependListener|prependOnceListener)\??\.?\(\s*["'](finish|close)["']/;
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== "generated") walk(p); } else if (n.endsWith(".js")) files.push(p); } };
  walk(join(ROOT, "src"));
  const hits = [];
  for (const p of files) {
    if (p.endsWith(join("src", "response-events.js"))) continue;
    readFileSync(p, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      if (DIRECT.test(line)) hits.push(`${relative(ROOT, p)}:${i + 1}`);
    });
  }
  ok(DIRECT.test(`    res.once("close", () => {});`) && DIRECT.test(`res?.on?.("finish", f)`) && !DIRECT.test(`socket.on("close", off)`), "control: the scan sees a direct listener and not a socket's");
  ok(files.length > 100 && hits.length === 0, `no module under src/ listens on a response's finish or close directly; use src/response-events.js (${hits.slice(0, 8).join(", ") || "none"})`);
}

// ---- 3. a paid server: counts read from inside it ---------------------------
const BOUND = 4; // Node's own finish listener, the shared one, and a dependency's (compression) close
const PAYER = "0x00000000000000000000000000000000000000a1";
const facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    let auth = null; try { auth = JSON.parse(body)?.paymentPayload?.payload?.authorization || null; } catch { /* ignore */ }
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/verify") return reply(200, { isValid: true, payer: PAYER });
    if (req.url === "/settle") return reply(200, { success: true, transaction: "0x" + createHash("sha256").update(String(auth?.nonce)).digest("hex"), network: "eip155:8453", payer: PAYER });
    if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
    return reply(404, {});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${facilitator.address().port}`;
const REPORT = join(mkdtempSync(join(tmpdir(), "resp-listeners-")), "report.json");
let srv = null;
try {
  srv = await bootServer({
    stores: "response-listeners", readyPath: "/health", timeoutMs: 180_000,
    args: ["--import", "./scripts/lib/loopback-only-preload.js", "--import", "./scripts/lib/response-listener-preload.js"],
    env: {
      FREE_MODE: "", NODE_ENV: "test", RESPONSE_LISTENER_REPORT: REPORT,
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: F, AGENT402_BASE_RPC: `${F}/rpc`, FACILITATOR_GAS_CHECK: "off",
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", CDP_SQL_API_KEY_ID: "", CDP_SQL_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "",
      MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", CIRCLE_FACILITATOR_API_KEY: "", ROBINHOOD_RELAYER_KEY: "",
      REDIS_URL: "", TARGET_URL: "", STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
      MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off", REVENUE_LEDGER: "off",
    },
  });
} catch (e) { ok(false, `the paid server boots (${String(e.message).slice(0, 600)})`); }

if (srv) {
  const B = srv.url;
  let n = 0;
  const nonce = () => "0x" + (++n).toString(16).padStart(64, "0");
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(B + path, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) });
    await r.text();
    return r;
  };
  const paid = async (method, path, body) => {
    const unpaid = await call(method, path, body);
    if (unpaid.status !== 402) return { unpaid: unpaid.status };
    const req402 = JSON.parse(Buffer.from(unpaid.headers.get("payment-required"), "base64").toString("utf-8"));
    const a = (req402.accepts || []).find((x) => x.network === "eip155:8453" && x.scheme === "exact");
    const cred = Buffer.from(JSON.stringify({ x402Version: 2, resource: req402.resource || a.resource, accepted: a,
      payload: { signature: "0x" + "11".repeat(65), authorization: { from: PAYER, to: a.payTo, value: a.amount, validAfter: "0", validBefore: "9999999999", nonce: nonce() } } })).toString("base64");
    const first = await call(method, path, body, { "payment-signature": cred });
    const again = await call(method, path, body, { "payment-signature": cred });
    return { unpaid: unpaid.status, first: first.status, again: again.status, receipt: !!first.headers.get("payment-response") };
  };
  const radar = await paid("GET", "/api/demand-radar?limit=1");
  ok(radar.unpaid === 402 && radar.first === 200 && radar.receipt && radar.again === 200, `a paid GET settles and its replay is answered (${JSON.stringify(radar)})`);
  const hash = await paid("POST", "/api/hash", { text: "hello world" });
  ok(hash.unpaid === 402 && hash.first === 200, `a paid POST settles (${JSON.stringify(hash)})`);
  const failing = await paid("POST", "/api/extract", { url: "https://example.com/" });
  ok(failing.unpaid === 402 && failing.first >= 400, `a paid POST whose handler fails is answered without a charge (${JSON.stringify(failing)})`);

  const read = () => { try { return JSON.parse(readFileSync(REPORT, "utf8")); } catch { return null; } };
  await waitUntil(() => { const r = read(); return !!r && Object.keys(r.max).some((k) => k.includes("/api/extract")); }, { deadlineMs: 10_000 });
  const report = read();
  ok(!!report, "the server's listener report is readable");
  if (report) {
    const paths = ["/api/demand-radar", "/api/hash", "/api/extract"];
    const rows = Object.entries(report.max).filter(([k]) => paths.some((p) => k.endsWith(" " + p)));
    const top = rows.sort((x, y) => y[1] - x[1]);
    ok(paths.every((p) => rows.some(([k]) => k.startsWith("finish") && k.endsWith(" " + p)) && rows.some(([k]) => k.startsWith("close") && k.endsWith(" " + p))), `the report covers finish and close on every driven route (${rows.length} rows)`);
    ok(top.length && top[0][1] <= BOUND, `no paid response holds more than ${BOUND} finish or close listeners (most: ${top.slice(0, 4).map(([k, v]) => `${k} ${v}`).join("; ")})`);
    const worst = Math.max(0, maxOf(Object.values(report.max)));
    ok(worst <= BOUND, `no response the server answered holds more than ${BOUND} (most ${worst})`);
    ok(report.warnings.length === 0, `no MaxListenersExceededWarning (${report.warnings.slice(0, 2).join(" | ") || "none"})`);
  }
  await srv.stop();
}
facilitator.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
