#!/usr/bin/env node
// A paid answer that is not JSON, cut off on its way, on the REAL server
// (src/idempotency.js, src/idempotency-files.js) and with the real packages:
//   - a file bought with a credits key or a wallet is kept for a repeat of the
//     call, which gets the same bytes and is charged nothing;
//   - with none kept, the repeat is told that the call was charged and its
//     answer is not held: it never runs again, whichever package asked;
//   - a repeat sent while the first copy still runs, on a balance that covers
//     one call, waits for it and is not refused as unpaid.
// Then the middleware alone: a file the store lost is owed once, by hand.
// Fake keys and wallets, local stubs; nothing leaves this computer.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { connect, createServer } from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import express from "express";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { hashKey } from "../src/credits.js";
import { createIdempotency } from "../src/idempotency.js";
import { createLocalIdempotencyStore } from "../src/idempotency-store.js";
import { withLargeAnswers } from "../src/idempotency-large.js";
import { deflateSync, crc32 } from "node:zlib";
import { usedPaymentError } from "../src/used-payment.js";
import { buildPaidRouteFailedResult } from "../src/mcp-x402.js";
import { Agent402 } from "../client/index.js";
import { agent402ToolSpec } from "../adapters/langchain/index.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), "kept-files-"));
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const outcome = (p) => p.then((v) => ({ v }), (e) => ({ e }));

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const { x402Client } = await import("@x402/core/client");
const { registerExactEvmScheme } = await import("@x402/evm/exact/client");

/** In front of the server: breaks the connection part way through the next
 *  `cuts` answers that are a 200 with a body of their own (not the catalog). */
async function cuttingProxy(to) {
  const { hostname, port } = new URL(to), p = { cuts: 0, cut: 0 };
  const srv = createServer((c) => {
    const up = connect(Number(port), hostname);
    let buyer = false;
    c.on("data", (d) => { const t = d.toString("latin1"); if (/^(?:GET|POST) /.test(t)) buyer = /^\S+ \/(?:api\/(?!pricing|find)|v1\/(?!models))/.test(t) && /\r\n(?:authorization|payment-signature):/i.test(t); up.write(d); });
    up.on("data", (d) => {
      if (buyer && p.cuts > 0 && /^HTTP\/1\.1 200/.test(d.toString("latin1", 0, 12))) {
        p.cuts--; p.cut++;
        const head = d.indexOf("\r\n\r\n") + 4;
        c.write(d.subarray(0, Math.max(head, Math.min(d.length - 1, head + 40))));
        setTimeout(() => { c.destroy(); up.destroy(); }, 60);
        return;
      }
      c.write(d);
    });
    for (const [a, b] of [[c, up], [up, c]]) { a.on("end", () => b.end()); a.on("error", () => b.destroy()); a.on("close", () => b.destroy()); }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  p.url = `http://127.0.0.1:${srv.address().port}`;
  p.stop = () => srv.close();
  return p;
}
const credits = (label) => {
  const dir = join(TMP, label);
  mkdirSync(dir, { recursive: true });
  const fileOf = (key) => join(dir, `k_${hashKey(key)}.json`);
  return {
    dir,
    key(balanceMicro) {
      const key = `a402_${randomBytes(20).toString("hex")}`;
      writeFileSync(fileOf(key), JSON.stringify({ keyId: `kid_${randomBytes(4).toString("hex")}`, balanceMicro, loadedMicro: balanceMicro, spentMicro: 0, calls: 0, createdAt: new Date().toISOString(), pack: "credits-20", sessions: [], paymentIntents: [], lastUsedAt: null }));
      return key;
    },
    async calls(key) { await wait(150); const r = JSON.parse(readFileSync(fileOf(key), "utf8")); return { n: r.calls, micro: r.spentMicro, left: r.balanceMicro }; },
  };
};
const boot = (label, c, env = {}) => bootPaidWires({ label, env: { CREDITS_DIR: c.dir, STRIPE_SECRET_KEY: "sk_test_kept_files", OPENROUTER_TTS_ENABLED: "true", IDEM_LARGE_DIR: join(TMP, `${label}-idempotency-answer-cache`), ...env } });
const QR = 1000; // micro-dollars
const qr = (url, key, idem, text = "hello") => fetch(`${url}/api/qr?text=${text}&size=1024`, { headers: { authorization: `Bearer ${key}`, ...(idem ? { "idempotency-key": idem } : {}) } });
const SAY = { input: "The answer that was cut on its way is read out again." };
/** A plain white picture, small as a PNG and megabytes as a BMP. */
const flatPng = (side) => {
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), n = Buffer.alloc(4), c = Buffer.alloc(4); n.writeUInt32BE(data.length); c.writeUInt32BE(crc32(body)); return Buffer.concat([n, body, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head[8] = 8; head[9] = 2;
  const rows = Buffer.alloc(side * (side * 3 + 1), 255);
  for (let y = 0; y < side; y++) rows[y * (side * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
};
const bytesOf = async (r) => Buffer.from(await r.arrayBuffer());

/** The hosted packages' local MCP server, asked one tool call at a time. */
function mcpServer(url, key) {
  const dir = mkdtempSync(join(TMP, "mcp-"));
  const c = spawn(process.execPath, [join(ROOT, "mcp/index.js")], { env: { PATH: process.env.PATH, HOME: dir, AGENT402_URL: url, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: join(dir, "cfg"), AGENT402_CREDITS_KEY: key }, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "", id = 0; const waiting = new Map();
  c.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); waiting.get(m.id)?.(m); } catch { /* not ours */ } } });
  const rpc = (method, params) => new Promise((r) => { const n = ++id; waiting.set(n, r); c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`); });
  return { async start() { await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }); c.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); return this; }, call: async (args) => (await rpc("tools/call", { name: "catalog.call", arguments: args })).result, stop: () => c.kill() };
}
const saysOnce = (t) => /not kept|not held|can no longer be fetched/i.test(t);

try {
  for (const keep of [true, false]) {
    const c = credits(keep ? "kept" : "unkept");
    const rig = await boot(keep ? "kept" : "unkept", c, keep ? {} : { IDEM_KEEP_FILES: "off" });
    const cut = await cuttingProxy(rig.url), L = keep ? "files kept" : "no file kept";
    try {
      { // the wire itself
        const key = c.key(1e6);
        cut.cuts = 1;
        const lost = await outcome(qr(cut.url, key, "wire-qr-0001").then(bytesOf));
        const again = await qr(rig.url, key, "wire-qr-0001"), body = await bytesOf(again), said = again.status !== 200 ? JSON.parse(body) : null, d = await c.calls(key);
        if (keep) ok(lost.e && again.status === 200 && again.headers.get("x-idempotent-replay") === "true" && /^image\/png/.test(again.headers.get("content-type")) && body.subarray(1, 4).toString() === "PNG" && d.n === 1 && d.micro === QR, `${L}: a cut picture is sent again whole, one debit (${again.status} ${again.headers.get("content-type")}, ${body.length} bytes, ${d.n} debits)`);
        else ok(lost.e && said?.error === "answer_not_kept" && said.reason === "consumed" && said.charged === true && d.n === 1, `${L}: a repeat of a cut picture is refused as already charged, one debit (${again.status} ${said?.error}, ${d.n} debits)`);
        const other = await qr(rig.url, key, "wire-qr-0001", "other");
        ok(other.status === 200 && other.headers.get("x-idempotent-replay") !== "true" && (await bytesOf(other)).length > 0 && (await c.calls(key)).n === 2, `${L}: the same key with another input is another call`);
        const stranger = await qr(rig.url, c.key(1e6), "wire-qr-0001");
        await bytesOf(stranger);
        ok(stranger.status === 200 && stranger.headers.get("x-idempotent-replay") !== "true", `${L}: another balance reads nothing of it`);
      }
      const priced = c.key(1e7);
      await fetch(`${rig.url}/v1/audio/speech`, { method: "POST", headers: { authorization: `Bearer ${priced}`, "content-type": "application/json" }, body: JSON.stringify(SAY) }).then(bytesOf);
      const TTS = (await c.calls(priced)).micro;
      ok(TTS > 0, `${L}: a sound costs ${TTS / 1e6}`);
      for (const cuts of [1, 2]) {
        const packages = {
          client: (key) => { const a = new Agent402({ baseUrl: cut.url, creditsKey: key }); return { ask: () => outcome(a.call("v1-audio-speech", SAY)), spent: () => a.runSpend() }; },
          langchain: (key) => { const t = agent402ToolSpec("agent402_call", { baseUrl: cut.url, creditsKey: key }); return { ask: () => outcome(t.execute({ slug: "v1-audio-speech", params: SAY })) }; },
          mcp: (key) => { const s = mcpServer(cut.url, key); let up = null; return { ask: async () => { await (up ||= s.start()); const r = await s.call({ slug: "v1-audio-speech", params: SAY }); return r.isError ? { e: new Error(r.content.map((x) => x.text || "").join(" ")) } : { v: r }; }, stop: () => s.stop() }; },
        };
        for (const [name, make] of Object.entries(packages)) {
          const key = c.key(1e6), p = make(key);
          cut.cuts = cuts;
          const one = await p.ask();
          cut.cuts = 0;
          const two = one.e && !(saysOnce(one.e.message)) ? await p.ask() : one, d = await c.calls(key);
          const words = `${one.e?.message || ""} ${two.e?.message || ""}`;
          if (keep) ok(two.v && d.n === 1 && d.micro === TTS, `${L}: ${name}, ${cuts} cut: the sound arrives, one debit (${d.n}; ${words.slice(-160).trim()})`);
          else ok(two.e && saysOnce(two.e.message) && d.n === 1, `${L}: ${name}, ${cuts} cut: one debit, and told that the answer is gone (${d.n}; ${words.slice(-260).trim()})`);
          if (p.spent) { const s = p.spent(); ok(Math.round(s.totalUsd * 1e6) === TTS && s.heldUsd === 0, `${L}: ${name}, ${cuts} cut: its own count is one call (${s.totalUsd} spent, ${s.heldUsd} held)`); }
          p.stop?.();
        }
      }
      { // a wallet that signs again on every call
        const account = privateKeyToAccount(generatePrivateKey()), xc = new x402Client();
        registerExactEvmScheme(xc, { signer: account });
        const w = { id: `evm:${account.address.toLowerCase()}` };
        rig.fund(w, 10n ** 12n);
        const pay = wrapFetchWithPayment(fetch, xc), ask = (u) => pay(`${u}/api/qr?text=wallet&size=1024`, { headers: { "idempotency-key": "wallet-qr-0001" } });
        const first = await ask(rig.url); await bytesOf(first);
        const again = await ask(rig.url), body = await bytesOf(again);
        ok(first.status === 200 && rig.outcomesOf(w).settled === 1 && (keep ? again.status === 200 && again.headers.get("x-idempotent-replay") === "true" && body.subarray(1, 4).toString() === "PNG" : again.status === 409 && JSON.parse(body).error === "answer_not_kept"), `${L}: a wallet's picture asked for again under a new signature is one payment (${again.status}, ${rig.outcomesOf(w).settled} settled)`);
      }
      if (keep) { // a file bought over x402 with no Idempotency-Key: not kept, said so, and owed when it was cut
        const xc = new x402Client(), account = privateKeyToAccount(generatePrivateKey());
        registerExactEvmScheme(xc, { signer: account });
        rig.fund({ id: `evm:${account.address.toLowerCase()}` }, 10n ** 12n);
        const url = `${rig.url}/api/image-convert`, flat = flatPng(1800);
        const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image: flat.toString("base64"), format: "bmp" }) };
        const quote = await (await fetch(url, init)).json();
        ok(/Idempotency-Key/.test(quote.howToCall?.note || "") && /file/.test(quote.howToCall.note), `the 402 of a file tool asks for a key (${quote.howToCall?.note})`);
        const json = await (await fetch(`${rig.url}/api/hash`, { method: "POST", headers: init.headers, body: JSON.stringify({ text: "a" }) })).json();
        ok(json.howToCall && !json.howToCall.note, "the 402 of a tool that answers JSON does not");
        let signed = null;
        const pay = wrapFetchWithPayment(async (a, b) => { const q = new Request(a, b); signed = q.headers.get("payment-signature") || signed; return fetch(q); }, xc);
        const owed = () => (rig.log().match(/ANSWER CUT AND NOT KEPT \(image-convert/g) || []).length;
        const cutOne = await pay(url, init), rd = cutOne.body.getReader();
        await rd.read(); await rd.cancel(); await wait(1000);
        const again = await fetch(url, { ...init, headers: { ...init.headers, "payment-signature": signed } }), said = await again.text();
        ok(cutOne.status === 200 && owed() === 1, `cut on its way, it is recorded as owed once (${cutOne.status}, ${owed()})`);
        ok(again.status === 409 && /a file is kept only for a call that carried one: if yours did not, the file was not kept/.test(said) && !/exactly as it was/.test(said), `the same payment again is told that it was not kept (${again.status} ${said.slice(0, 700)})`);
      }
      if (keep) { // one call's worth on the balance, and the first copy still running
        const CHAT = { model: "auto", messages: [{ role: "user", content: "hi" }], max_tokens: 20 };
        const chat = (key, idem, body = CHAT) => fetch(`${rig.url}/v1/nano/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": idem }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, replay: r.headers.get("x-idempotent-replay"), json: await r.json().catch(() => null) }));
        const probe = c.key(1e7); await chat(probe, "probe-price-1");
        const price = (await c.calls(probe)).micro;
        const key = c.key(price);
        rig.st.llmDelayMs = 1200;
        const p = chat(key, "running-0001"); await wait(500);
        const during = await chat(key, "running-0001"), another = await chat(key, "running-0002"), first = await p;
        rig.st.llmDelayMs = 0; await wait(200);
        const after = await chat(key, "running-0001");
        ok(price > 0 && during.status === 409 && during.json.error === "idempotent_request_in_flight", `a repeat while the first copy runs waits for it, on a balance for one call (${during.status} ${during.json?.error})`);
        ok(another.status === 402 && another.json.charged === false, `another call on that balance is refused as before (${another.status})`);
        ok(first.status === 200 && after.status === 200 && after.replay === "true" && (await c.calls(key)).n === 1, `the first copy is answered, and so is the repeat after it (${first.status}, ${after.status} replay ${after.replay}, ${(await c.calls(key)).n} debits)`);
        // a stream is never kept
        rig.st.llmStreamFrames = () => ['data: {"id":"g","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n', "data: [DONE]\n\n"];
        const sk = c.key(1e7), ask = () => fetch(`${rig.url}/v1/nano/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${sk}`, "content-type": "application/json", "idempotency-key": "stream-0001" }, body: JSON.stringify({ ...CHAT, stream: true }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
        const s1 = await ask(); await wait(200); const s2 = await ask();
        ok(s1.status === 200 && s2.status === 409 && JSON.parse(s2.text).error === "answer_not_kept" && (await c.calls(sk)).n === 1, `a stream asked for again is one debit, and says a stream is not kept (${s1.status}, ${s2.status}, ${(await c.calls(sk)).n} debits)`);
      }
    } finally { cut.stop(); await rig.stop(); }
  }

  // ---- the middleware alone ---------------------------------------------------
  const BIG = randomBytes(24 * 1024 * 1024), KEY = `a402_${"A".repeat(32)}`;
  const rigOf = async ({ store = withLargeAnswers(createLocalIdempotencyStore(), { dir: join(TMP, `alone-${randomBytes(4).toString("hex")}`) }), ...opts } = {}) => {
    const app = express(), booked = []; let runs = 0;
    app.use(express.json(), (req, _res, next) => { req.creditsSettled = true; next(); });
    app.use(createIdempotency({ isCatalogRoute: () => true, store, contact: "help@example.com", lostAnswer: { rowOf: () => ({ tx: `credits-lost:${runs}`, network: "credits", wire: "credits", priceUsd: 0.5 }), book: async (row) => { booked.push(row.tx); } }, ...opts }));
    app.post("/api/file", (req, res) => { runs++; res.setHeader("Content-Disposition", 'attachment; filename="a.pdf"'); res.type("application/pdf").send(BIG); });
    const srv = app.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
    const url = `http://127.0.0.1:${srv.address().port}/api/file`, body = '{"b":1,"a":{"d":2,"c":3}}';
    const headers = (idem) => ({ authorization: `Bearer ${KEY}`, "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) });
    return {
      store, booked, runs: () => runs, stop: () => { srv.closeAllConnections(); srv.close(); store.stop?.(); },
      ask: (idem) => fetch(url, { method: "POST", headers: headers(idem), body }).then(async (r) => ({ status: r.status, type: r.headers.get("content-type"), name: r.headers.get("content-disposition"), bytes: Buffer.from(await r.arrayBuffer()) })),
      /** Asks, reads the first bytes and leaves. */
      async leave(idem) {
        const c = connect(srv.address().port, "127.0.0.1");
        c.write(`POST /api/file HTTP/1.1\r\nHost: x\r\n${Object.entries(headers(idem)).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        await new Promise((r) => c.once("data", r)); c.destroy(); await wait(700);
      },
    };
  };
  const saidOf = (r) => { try { return JSON.parse(r.bytes); } catch { return {}; } };
  {
    const r = await rigOf();
    await r.leave("big-0001");
    const again = await r.ask("big-0001");
    ok(again.status === 200 && again.bytes.equals(BIG) && again.type === "application/pdf" && /a\.pdf/.test(again.name) && r.runs() === 1 && !r.booked.length, `a large file the buyer left half way is sent again, byte for byte, with its name (${again.status}, ${again.bytes.length} bytes, ${r.runs()} run)`);
    await r.ask("big-0002"); // read whole
    await wait(700);
    const keys = r.store.largeAnswers().files;
    r.store.get = ((get) => async (k, o) => (k.endsWith(":bytes") ? null : get(k, o)))(r.store.get.bind(r.store)); // the file is gone; what is known of the call is not
    const gone = await Promise.all([r.ask("big-0001"), r.ask("big-0001")]), later = await r.ask("big-0001"), whole = await r.ask("big-0002");
    ok(keys >= 2 && [...gone, later].every((x) => x.status === 409 && saidOf(x).refundOwed === true && /help@example\.com/.test(saidOf(x).hint)) && new Set(r.booked).size === 1 && r.runs() === 2, `its file lost later: never run again, and owed once (${keys} files; ${[...gone, later].map((x) => `${x.status} ${x.bytes.subarray(0, 300)}`)}, booked ${JSON.stringify(r.booked)}, ${r.runs()} runs)`);
    ok(whole.status === 409 && saidOf(whole).refundOwed === false && !r.booked.includes("credits-lost:2"), "one that went out whole is not booked, and says where to write");
    r.stop();
  }
  {
    process.env.IDEM_KEEP_FILES = "off";
    const r = await rigOf();
    await r.leave("off-0001");
    const booked = r.booked.length, again = await r.ask("off-0001");
    ok(booked === 1 && again.status === 409 && saidOf(again).refundOwed === true && r.booked.length === 1 && r.runs() === 1, `with no file kept, one that was cut is owed as it ends (${booked} booked, ${again.status}, ${r.runs()} run)`);
    delete process.env.IDEM_KEEP_FILES;
    r.stop();
  }
  {
    const r = await rigOf();
    await r.leave(null);
    const cut = r.booked.length;
    await r.ask(null); await wait(300);
    ok(cut === 1 && r.booked.length === 1 && r.runs() === 2, `a call with no key names nothing to keep its answer under: cut, it is owed; read whole, it is not (${cut}, then ${r.booked.length} booked)`);
    r.stop();
  }
  { // what a used payment and a failed paid call are told
    const pay = usedPaymentError("consumed"), key = usedPaymentError("consumed", { kept: "key", contact: "help@example.com" }), none = usedPaymentError("consumed", { kept: "none" });
    const file = usedPaymentError("consumed", { kept: "file", contact: "help@example.com" });
    ok(/the file was not kept/.test(file) && !/exactly as it was/.test(file) && /help@example\.com/.test(file), "a used payment that bought a file is told that a file is kept only under a key");
    ok([pay, key, none].every((t) => t.indexOf("fresh authorization") > t.length - 90) && [pay, key].every((t) => t.includes("If the first send carried an Idempotency-Key, send that same key with this same payment to read the answer")) && /If it carried none, send that request again exactly as it was/.test(pay) && /reading again is a new call/.test(key) && /owed/.test(key) && !/send that request again/.test(none),
      "a used payment is told how to read what it paid for first, and what a new payment is last");
    const said = (refusal) => buildPaidRouteFailedResult({ label: "x", status: 503, detail: "busy", refusal }).content[0].text;
    ok(/was not charged/.test(said({ charged: false })) && !/check the paying wallet/.test(said({ charged: false })) && /check the paying wallet/.test(said({})) && /check the paying wallet/.test(said({ charged: false, transactions: [`0x${"1".repeat(64)}`] })), "a failed paid call on /mcp says not charged when the route does, and to check the wallet otherwise");
  }
  {
    const r = await rigOf({ keepsFile: () => false });
    await r.ask("page-0001"); await r.ask("page-0001");
    ok(r.runs() === 2 && r.store.largeAnswers().files === 0, "a page's run, which keeps its own file, leaves none here");
    r.stop();
    const o = await rigOf();
    process.env.IDEM_KEEP_FILES = "off";
    await o.ask("a402-0123456789abcdef01234567"); const b = await o.ask("a402-0123456789abcdef01234567");
    delete process.env.IDEM_KEEP_FILES;
    ok(b.status === 200 && o.runs() === 2, "a key an installed package makes from the input alone may buy again");
    o.stop();
  }
} finally { rmSync(TMP, { recursive: true, force: true }); }
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
