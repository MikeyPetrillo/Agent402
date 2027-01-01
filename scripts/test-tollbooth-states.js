// Every way a payment can go wrong, in every order, on every way to run the
// gate. The cases are generated: what the payment service does the first time
// x what happens in between x what it does the second time, then a service
// that works again. Of each one the same rules are held:
//
//   money moved       the buyer gets its page, or is told it may have been
//                     charged; never "not charged", and never two pages
//   no money moved    no page
//   the owner's rows  one for each payment, and none that says the money did
//                     not move when it did, or that it did when it did not
//   the counts        every request once, every page and every payment once
//
// Each time a payment is sent it is written another way that pays just the same
// (SPELLINGS): it is one payment all the same.
//
// The Node gate (Express, node:http, CommonJS), over x402 and MPP, with the
// real payment middleware the CLI builds; verifyX402; the edge gate (Next.js,
// a Worker) with a verifier that settles; and Tempo. Then the CLI itself,
// killed with SIGKILL in the middle.
//
//   node scripts/test-tollbooth-states.js
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createTollbooth, buildCliX402Middleware } from "../tollbooth/index.js";
import { createEdgeTollbooth } from "../tollbooth/edge.js";
import { REQUEST_PARTS } from "../tollbooth/sinks.js";
import { createOutcomes, readRefusal } from "../tollbooth/payment-outcomes.js";
import { waitUntil } from "./lib/wait-until.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const requireCjs = createRequire(import.meta.url);
let pass = 0;
const servers = new Set(), children = new Set();
const dir = mkdtempSync(join(tmpdir(), "tb-states-"));
const done = (code) => { for (const c of children) c.kill("SIGKILL"); for (const s of servers) { s.closeAllConnections?.(); s.close(); } rmSync(dir, { recursive: true, force: true }); process.exit(code); };
const say = console.log.bind(console), cry = console.error.bind(console);
const ok = (c, m) => { if (c) { pass++; say(`ok - ${m}`); } else { cry("FAIL:", m); done(1); } };
console.warn = () => {}; console.error = () => {}; // the gates' own log
process.on("unhandledRejection", (e) => { cry("FAIL: unhandled rejection", e); done(1); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15_000) => { const end = performance.now() + ms; for (;;) { const v = await fn(); if (v || performance.now() > end) return v; await pause(15); } };
// Idle connections are kept: on a busy machine a request could meet one that is just being closed.
const listen = async (handler) => { const s = createServer(handler); s.keepAliveTimeout = 300_000; servers.add(s); await new Promise((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${s.address().port}`; };
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;

const BOT = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const PAYTO = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const SECRET = "states-test-secret-0123456789abcdef";
const LIMIT = 1000; // ms a payment service gets here
const WIDE = 100; // cases at a time

// ---- What a payment service can do ----------------------------------------------------------
// The first word is the check's, the second the settlement's.
const STEPS = {
  "ok ok": {}, // it works
  "refused -": { verify: "insufficient_funds" },
  "simulation -": { verify: "invalid_exact_evm_transaction_simulation_failed" },
  "hang -": { verify: "hang" },
  "drop -": { verify: "drop" },
  "ok refused": { settle: "insufficient_funds" },
  "ok hang": { settle: "hang" },
  "ok taken+hang": { settle: "hang", take: true },
  "ok lost": { settle: "drop", take: true },
  "ok lost500": { settle: "500", take: true },
  "ok drop": { settle: "drop" },
  "ok used": { settle: "invalid_exact_evm_nonce_already_used", take: "elsewhere" },
  "ok other": { settle: "invalid_transaction_state" },
  "ok taken+other": { settle: "invalid_transaction_state", take: true },
};
// The same for the Tempo relay (validate, then broadcast), in its own words.
const TEMPO_STEPS = {
  "ok ok": {},
  "refused -": { verify: "relay HTTP 200 insufficient_funds" },
  "hang -": { verify: "hang" },
  "drop -": { verify: "relay unreachable: fetch failed" },
  "ok refused": { settle: "relay HTTP 200 insufficient_funds" },
  "ok hang": { settle: "hang" },
  "ok taken+hang": { settle: "hang", take: true },
  "ok lost": { settle: "relay unreachable: socket hang up", take: true },
  "ok lost500": { settle: "relay HTTP 503 temporarily_unavailable", take: true },
  "ok drop": { settle: "relay unreachable: fetch failed" },
  "ok other": { settle: "relay HTTP 200 invalid_payment" },
  "ok taken+other": { settle: "relay HTTP 200 invalid_payment", take: true },
};
const stepsOf = (way) => (/Tempo/.test(way) ? TEMPO_STEPS : STEPS);
// What it says of a payment it has taken already, when it works.
const REPEATS = ["verify-used", "settle-used", "same"];
const BETWEEN = ["same", "early", "copies", "path", "restart", "kill", "forgot"];

// One stand-in for all of it. Each payment has its own script, by its nonce.
const book = new Map(); // nonce -> { step, repeat, moved, settles }
const TX = (n) => `0x${n.slice(-64)}`;
const act = (nonce, what) => {
  const b = book.get(nonce = nonce.toLowerCase()) || { step: {}, repeat: "same" };
  const mode = b.step[what];
  if (what === "verify") {
    if (mode) return { mode };
    return b.moved && b.repeat === "verify-used" ? { mode: "invalid_exact_evm_nonce_already_used" } : { good: true };
  }
  b.settles = (b.settles || 0) + 1;
  const had = b.moved;
  if (b.step.take || !mode) b.moved = b.moved || (b.step.take === "elsewhere" ? "elsewhere" : "here");
  if (mode) return { mode };
  return had && b.repeat !== "same" ? { mode: "invalid_exact_evm_nonce_already_used" } : { good: true };
};
const FAC = await listen((req, res) => {
  let body = ""; req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const what = req.url.slice(1), network = "eip155:8453";
    const json = (o, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (what === "supported") return json({ kinds: [{ x402Version: 2, scheme: "exact", network }], extensions: [], signers: {} });
    const a = JSON.parse(body).paymentPayload.payload.authorization, payer = a.from;
    const r = act(a.nonce, what);
    if (r.mode === "hang") return undefined;
    if (r.mode === "hold") return void book.get(a.nonce.toLowerCase()).held.push(() => json({ success: true, transaction: TX(a.nonce), network, payer }));
    if (r.mode === "drop") return req.socket.destroy();
    if (r.mode === "500") return json({ error: "gateway" }, 500);
    if (r.mode) return json(what === "verify" ? { isValid: false, invalidReason: r.mode, payer } : { success: false, errorReason: r.mode, transaction: "", network, payer });
    return json(what === "verify" ? { isValid: true, payer } : { success: true, transaction: TX(a.nonce), network, payer });
  });
});

// ---- The ways to run the gate ---------------------------------------------------------------------
const mw = await buildCliX402Middleware({ TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_VERIFY_TIMEOUT_MS: "5000" });
const base = { payTo: PAYTO, powSecret: SECRET, powDifficulty: 6, replayStore: "memory", settleTimeoutMs: LIMIT, verifyTimeoutMs: LIMIT, resourceBaseUrl: "https://site.example" };
const pages = new Map(); // case -> pages sent for it are counted by the client, pages made here
const make = (id) => pages.set(id, (pages.get(id) || 0) + 1);
const PAGE = (path) => `the page at ${path}`;
/** A Solana transaction as a client signs it: the fee payer's signature is
 *  left empty, and `seed` is the data of its one instruction. */
const solana = (seed, slot = Buffer.alloc(64)) => Buffer.concat([Buffer.from([2]), slot, Buffer.alloc(64, 7), Buffer.from([0x80, 2, 0, 1, 3]), Buffer.alloc(96, 9), Buffer.alloc(32, 5), Buffer.from([1, 2, 0, 32]), seed, Buffer.from([0])]);
const SOLANA_SEED = 1 + 128 + 5 + 96 + 32 + 4;
/** A verifier of an owner's own that settles: yes, no, or it throws what it heard. */
const settles = async (header, tellsWhy) => {
  const { authorization, transaction } = JSON.parse(Buffer.from(header, "base64").toString()).payload;
  // A Solana payment is read as its client library reads it: past the signatures, padding or none.
  const nonce = authorization?.nonce || `0x${Buffer.from(transaction, "base64").subarray(SOLANA_SEED, SOLANA_SEED + 32).toString("hex")}`;
  for (const what of ["verify", "settle"]) {
    const r = act(nonce, what);
    if (r.mode === "hang") return new Promise(() => {});
    if (r.mode === "hold") return new Promise((land) => { book.get(nonce.toLowerCase()).held.push(() => land(true)); });
    if (r.mode === "drop" || r.mode === "500") throw new Error("fetch failed");
    if (r.mode && (tellsWhy || !["refused", "used"].includes(readRefusal(r.mode)))) throw new Error(r.mode);
    if (r.mode) return false; // a plain no: refused, or used already
  }
  return true;
};
const answer = (id, path, res) => { make(id); res.setHeader("X-Made-By", "site"); res.write(PAGE(path).slice(0, 4)); res.end(PAGE(path).slice(4)); };
const cjsServer = (() => { // as example-http.cjs wires it, from CommonJS
  const http = requireCjs("node:http");
  return (gate, id) => http.createServer((req, res) => { gate(req, res, (err) => { if (err) { res.statusCode = 500; return res.end("error"); } return answer(id, req.url, res); }); }).listeners("request")[0];
})();
const node = (options, mount) => (id, file) => { const gate = createTollbooth({ ...base, statsFile: file, ...options }); return { gate, handler: mount(gate, id), row: true }; };
const onExpress = (gate, id) => { const app = express(); app.use(gate); app.get("/a", (q, s) => answer(id, q.path, s)); app.get("/b", (q, s) => { make(id); s.set("X-Made-By", "site").send(PAGE(q.path)); }); return app; };
const onHttp = (gate, id) => (req, res) => gate(req, res, () => answer(id, req.url, res));
const claimed = new Map(); // case -> what its isolates have claimed (a Durable Object)
const edge = (tellsWhy) => (id) => {
  if (!claimed.has(id)) claimed.set(id, new Set());
  const store = { claim: async (k) => { if (claimed.get(id).has(k)) return false; claimed.get(id).add(k); return true; } };
  const gate = createEdgeTollbooth({ payTo: PAYTO, secret: SECRET, store, powDifficulty: 6, verifyTimeoutMs: LIMIT, verifyX402: (req) => settles(req.headers.get("payment-signature"), tellsWhy) });
  return { gate, row: false, handler: async (req, res) => {
    const r = await gate(new Request(`https://site.example${req.url}`, { headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["connection", "host"].includes(k))) }));
    if (!r) return answer(id, req.url, res);
    res.writeHead(r.status, Object.fromEntries(r.headers)); return res.end(await r.text());
  } };
};
// Tempo: the relay, and the chain it can ask whether a transaction landed.
const nonceOf = (input) => input.payload.signature;
const relay = {
  validate: async (input) => { const r = act(nonceOf(input), "verify"); return r.mode === "hang" ? new Promise(() => {}) : r.good ? { ok: true } : { ok: false, error: r.mode }; },
  broadcast: async (input) => { const r = act(nonceOf(input), "settle"); return r.mode === "hold" ? new Promise((land) => { book.get(nonceOf(input).toLowerCase()).held.push(() => land({ ok: true, receipt: { method: "tempo", reference: TX(nonceOf(input)) } })); }) : r.mode === "hang" ? new Promise(() => {}) : r.good ? { ok: true, receipt: { method: "tempo", reference: TX(nonceOf(input)) } } : { ok: false, error: r.mode }; },
};
const tempo = (more, mount) => node({ payTo: undefined, mode: "all", tempo: { apiKey: "k", recipient: PAYTO, relay, ...more } }, mount);
const WAYS = {
  "Express, x402": node({ x402: mw }, onExpress),
  "Express, MPP": node({ x402: mw }, onExpress),
  "node:http, x402": node({ x402: mw }, onHttp),
  "CommonJS, x402": node({ x402: mw }, cjsServer),
  "verifyX402": node({ verifyX402: (req) => settles(req.headers["payment-signature"], false) }, onExpress),
  "verifyX402 that says why": node({ verifyX402: (req) => settles(req.headers["payment-signature"], true) }, onHttp),
  "edge (Next.js, Worker)": edge(false),
  "edge that says why": edge(true),
  "verifyX402, Solana": node({ verifyX402: (req) => settles(req.headers["payment-signature"], true) }, onExpress),
  "edge, Solana": edge(true),
  "Tempo, the chain asked": tempo({ confirmSettlement: async (cred) => (book.get(cred.payload.signature.toLowerCase())?.moved ? { txId: TX(cred.payload.signature) } : null) }, onExpress),
  "Tempo, no chain to ask": tempo({ confirm: false }, onHttp),
};

const live = new Map(); // case -> its handler now
const SITE = await listen((req, res) => { const id = req.headers["x-case"]; delete req.headers["x-case"]; live.get(id)(req, res); });
const ask = async (id, path, headers = {}) => {
  let r;
  for (let i = 0; !r; i++) {
    try { r = await fetch(SITE + path, { headers: { "user-agent": BOT, "x-case": id, ...headers } }); } catch (e) { if (e?.cause?.syscall !== "connect" || i > 20) throw e; await pause(25); } // never sent: the queue was full
  }
  const text = await r.text();
  let body = null; try { body = JSON.parse(text); } catch { /* a page */ }
  return { path, status: r.status, headers: r.headers, text, body, page: r.status === 200 };
};
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
/** Sign what the gate asks for, as x402 or MPP. */
const TERMS = await (async () => { const w = node({ x402: mw }, onHttp)("t"); live.set("t", w.handler); let t; await until(async () => { t = (await ask("t", "/a")).headers.get("payment-required"); return t; }); return JSON.parse(Buffer.from(t, "base64").toString()).accepts[0]; })();
const upsideDown = (v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, upsideDown(x)])) : v);
const upper = (hex) => `0x${hex.slice(2).toUpperCase()}`;
/** The same payment, written the nth way. */
const SPELLINGS = [
  (o) => o,
  (o) => { const c = structuredClone(o), a = c.payload.authorization; if (a) { a.nonce = upper(a.nonce); a.from = a.from.toLowerCase(); } else if (c.payload.transaction) c.payload.transaction += "="; else if (c.payload.nonce) c.payload.nonce = upper(c.payload.nonce); else c.payload.signature = upper(c.payload.signature); return c; },
  (o) => { const c = upsideDown(o); if (c.payload.transaction) c.payload.transaction = c.payload.transaction.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"); return c; },
  (o) => { const c = structuredClone(o); c.note = "a"; if (c.payload.transaction) { const b = Buffer.from(c.payload.transaction, "base64"); b.fill(3, 1, 65); c.payload.transaction = ` ${b.toString("base64")}==== `; } else if (c.payload.authorization) c.payload.signature = upper(c.payload.signature); return c; },
];
/** The headers of a payment as it is sent the nth time. */
const spelled = (pay, n) => {
  const [[name, value]] = Object.entries(pay.headers), mpp = name === "authorization";
  const o = SPELLINGS[n % SPELLINGS.length](JSON.parse(Buffer.from(mpp ? value.slice(8) : value, mpp ? "base64url" : "base64").toString()));
  const text = Buffer.from(JSON.stringify(o, null, n % 3));
  return { [name]: mpp ? `Payment ${text.toString("base64url")}` : text.toString("base64") };
};
const signed = async (id, way) => {
  const nonce = `0x${randomBytes(32).toString("hex")}`;
  const authorization = { from: "0x52908400098527886E0F7030069857D2E4169EE7", to: PAYTO, value: TERMS.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + TERMS.maxTimeoutSeconds), nonce };
  const signature = `0x${randomBytes(65).toString("hex")}`;
  if (/Solana/.test(way)) return { nonce, headers: { "payment-signature": b64({ x402Version: 2, accepted: { ...TERMS, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, payload: { transaction: solana(Buffer.from(nonce.slice(2), "hex")).toString("base64") } }) } };
  if (!/MPP|Tempo/.test(way)) return { nonce, headers: { "payment-signature": b64({ x402Version: 2, accepted: TERMS, payload: { signature, authorization } }) } };
  const www = (await ask(id, "/a")).headers.get("www-authenticate");
  const one = (k) => www.match(new RegExp(`${k}="([^"]*)"`))?.[1];
  const challenge = Object.fromEntries(["id", "realm", "method", "intent", "request", "expires", "opaque"].map((k) => [k, one(k)]));
  if (/Tempo/.test(way)) return { nonce, asked: 1, headers: { authorization: `Payment ${Buffer.from(JSON.stringify({ challenge, payload: { type: "transaction", signature: nonce }, source: "did:pkh:eip155:4217:0x52908400098527886E0F7030069857D2E4169EE7" })).toString("base64url")}` } };
  return { nonce, asked: 1, headers: { authorization: `Payment ${Buffer.from(JSON.stringify({ challenge, payload: { type: "authorization", ...authorization, validBefore: String(Math.floor(Date.parse(challenge.expires) / 1000)), signature } })).toString("base64url")}` } };
};

// ---- One case, in steps that all cases take together (the clock is shared) -----------------------------
const saysNotCharged = (r) => r.body && (r.body.charged === false || r.body.payment?.charged === false || /not charged/i.test(r.text));
const saysMaybe = (r) => r.body && (r.body.charged === "unknown" || ["unknown", "earlier"].includes(r.body.payment?.charged));
class Case {
  constructor(way, first, between, second, repeat, n) {
    Object.assign(this, { way, first, between, second, repeat, id: `c${n}`, file: join(dir, `c${n}.json`), got: [], bad: [], requests: 0, name: `${way}: ${first} / ${between} / ${second} / then ${repeat}` });
  }
  wrong(why) { this.bad.push(why); }
  start(file) { const w = WAYS[this.way](this.id, file); this.gate = w.gate; this.hasRows = w.row; this.requests = 0; live.set(this.id, w.handler); }
  async send(path) {
    this.requests++;
    const t0 = performance.now();
    const r = await ask(this.id, path, spelled(this.pay, this.sent = (this.sent ?? -1) + 1));
    const { moved } = this.b;
    if (r.page) {
      if (r.text !== PAGE(path)) this.wrong(`a 200 that is not the page: ${r.text.slice(0, 80)}`);
      if (r.headers.get("x-made-by") !== "site") this.wrong("the page lost the site's own headers");
      if (!moved) this.wrong("a page with no money moved");
    } else {
      if (moved && saysNotCharged(r)) this.wrong(`"not charged" when the money moved: ${r.status} ${r.text.slice(0, 300)}`);
      if (moved && !saysMaybe(r)) this.wrong(`money moved, and the answer does not say it may have: ${r.status} ${r.text.slice(0, 300)}`);
      if (![402, 503].includes(r.status)) this.wrong(`answered ${r.status}`);
      if (r.headers.get("x-tollbooth-paid")) this.wrong("marked paid with no page");
    }
    r.took = performance.now() - t0;
    this.got.push(r);
    return r;
  }
  async one() {
    // Only a restart needs the file: the rest run as a gate without one does.
    this.start(["restart", "kill"].includes(this.between) ? this.file : undefined);
    this.pay = await signed(this.id, this.way);
    this.requests += this.pay.asked || 0;
    this.b = { step: stepsOf(this.way)[this.first], repeat: this.repeat };
    book.set(this.pay.nonce, this.b);
    await Promise.all(Array.from({ length: this.between === "copies" ? 3 : 1 }, () => this.send("/a")));
    // What a kill just after the answer leaves: not what a later timer writes.
    // The writes the gate makes at once are in by then. When no settlement was
    // started it makes none, and its timed write (every 5 s) may have come while
    // the request was counted and not yet answered: the next one has the answer.
    if (this.between === "kill") { await pause(400); await until(() => this.sorted(), this.b.settles ? 2000 : 15_000); if (existsSync(this.file)) copyFileSync(this.file, `${this.file}.killed`); }
  }
  /** Whether every request the stats file counts has its answer there too. */
  sorted() { if (!existsSync(this.file)) return true; const k = JSON.parse(readFileSync(this.file, "utf8")).counters || {}; return (k.requests || 0) === REQUEST_PARTS.reduce((sum, part) => sum + (k[part] || 0), 0); }
  async two() {
    if (this.between === "forgot") { // a restart that finds no file: nothing is known of it
      this.owes();
      this.start(undefined);
      this.forgot = this.got.length;
    }
    if (this.between === "restart" || this.between === "kill") {
      if (this.between === "restart") await this.gate.flush();
      this.owes(); // before its memory goes
      const next = join(dir, `${this.id}-2.json`);
      const left = this.between === "kill" ? `${this.file}.killed` : this.file;
      if (existsSync(left)) copyFileSync(left, next);
      this.start(next);
      this.restarted = true;
    }
    this.b.step = stepsOf(this.way)[this.second];
    await this.send(this.between === "path" ? "/b" : "/a");
  }
  async three() { // the service works again
    this.b.step = {};
    this.owed = !this.pages();
    // The page it is owed is the one it was last sent for, when that is not known.
    this.path = this.got.findLast((r) => r.status === 503 && !/-unavailable$/.test(r.headers.get("x-tollbooth-error")))?.path || "/a";
    await this.send(this.path);
  }
  async four() { // and once more: for a page already sent, this buys nothing
    const last = await this.send(this.path);
    const known = !this.forgot && (this.hasRows || !this.restarted); // the edge gate keeps nothing across a restart
    const tellsWhy = !/^(verifyX402$|edge \()/.test(this.way); // a plain "no" says nothing of a used payment
    this.due = this.owed && !(this.b.moved === "elsewhere") && known && (tellsWhy || this.repeat === "same");
    this.last = last;
  }
  /** It is owed its page still. */
  waits() { return this.due && !this.pages(); }
  /** And the last answer was a 503 after the gate's own limit had passed: on a
   *  loaded machine the service's good answer can come later than that. A 503
   *  given sooner is the gate's own word, and sending again excuses nothing. */
  late() { return this.waits() && this.last.status === 503 && this.last.took >= LIMIT; }
  /** A gate that forgot, and whose every check since met a service too slow to
   *  answer: it was never told of the payment, so it has no row of it yet. */
  unheard() { return Boolean(this.forgot) && this.b.moved === "here" && this.got.slice(this.forgot).every((r) => r.status === 503 && /-unavailable$/.test(r.headers.get("x-tollbooth-error"))); }
  async again() { this.last = await this.send(this.path); }
  async five() {
    if (this.waits()) this.wrong(`the service works, and a good payment gets no page: ${this.last.status} ${this.last.text.slice(0, 300)}`);
    if (this.between === "path") await this.send(this.path === "/a" ? "/b" : "/a");
  }
  pages() { return this.got.filter((r) => r.page).length; }
  /** The owner's side: the rows and the counts. */
  owes() {
    const s = this.gate.stats(), sum = REQUEST_PARTS.reduce((n, k) => n + (s[k] || 0), 0);
    const carried = this.restarted && this.hasRows; // the file's counts are in it
    if (s.uncounted !== 0 || (!carried && (s.requests !== this.requests || sum !== s.requests))) this.wrong(`the counts do not add up: ${s.requests} requests, ${sum} sorted, ${this.requests} sent`);
    const pagesHere = this.restarted && !this.hasRows ? null : this.got.slice(this.forgot || 0).filter((r) => r.page).length;
    if (pagesHere !== null && !(this.between === "kill" && carried) && s.paidServed !== pagesHere) this.wrong(`${s.paidServed} paid pages counted, ${pagesHere} sent`);
    if (!this.hasRows) return;
    const rows = this.gate.payments(), row = rows[0];
    if (rows.length > 1) this.wrong(`${rows.length} rows for one payment: ${rows.map((r) => r.outcome).join()}`);
    if (this.b.moved && row && (row.outcome === "refused" || row.outcome === "not taken")) this.wrong(`the money moved and the row says ${row.outcome}`);
    const silent = this.forgot && this.way === "verifyX402"; // it only says no, to a gate that forgot
    if (this.b.moved === "here" && !row && !silent) this.wrong("the money moved and there is no row");
    if (!this.b.moved && row?.outcome === "settled") this.wrong("no money moved and the row says settled");
    if (pagesHere && row?.outcome !== "settled") this.wrong(`a paid page was sent and the row says ${row?.outcome}`);
    if ((s.x402Paid + s.mppPaid + s.tempoPaid) !== rows.filter((r) => r.outcome === "settled").length) this.wrong(`${s.x402Paid + s.mppPaid + s.tempoPaid} payments counted, ${rows.filter((r) => r.outcome === "settled").length} settled rows`);
    if (s.outcomeUnknown - s.outcomeResolved !== rows.filter((r) => r.outcome === "unknown" && !r.unproven).length) this.wrong(`${s.outcomeUnknown} unknown and ${s.outcomeResolved} resolved, ${rows.filter((r) => r.outcome === "unknown").length} rows wait`);
  }
  /** A gate that forgot (no stats file) may give the page once more: only a file tells it. */
  finish() { if (this.pages() > (this.forgot ? 2 : 1)) this.wrong(`${this.pages()} pages for one payment`); this.owes(); if ((pages.get(this.id) || 0) > 6) this.wrong("the page was made again and again"); }
}
const inTurns = async (list, n, fn) => { const todo = [...list]; await Promise.all(Array.from({ length: n }, async (_, i) => { await pause(i * 4); while (todo.length) await fn(todo.shift()); })); };

let n = 0;
// Each way is a process of its own, a few at a time: most of the time is spent
// waiting for a service that does not answer. ONLY=<name> runs one way here.
const ONLY = process.env.ONLY;
if (!ONLY) {
  const todo = [...Object.keys(WAYS), "late", "CLI"];
  const one = (way) => new Promise((resolve) => {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, ONLY: way }, stdio: ["ignore", "pipe", "pipe"] });
    children.add(c);
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
    c.on("close", (code) => { children.delete(c); ok(code === 0, code === 0 ? out.split("\n").filter((l) => l.startsWith("ok - ")).map((l) => l.slice(5)).join("\nok - ") : `${way} (exit ${code})\n${out}`); resolve(); });
  });
  await Promise.all(Array.from({ length: Math.min(4, Math.max(2, availableParallelism())) }, async () => { while (todo.length) await one(todo.shift()); }));
  say(`\n${pass} ways passed`);
  done(0);
}
for (const way of Object.keys(WAYS).filter((w) => w === ONLY)) {
  const cases = [];
  Object.keys(stepsOf(way)).forEach((first, i, all) => BETWEEN.forEach((between, j) => all.forEach((second, k) => cases.push(new Case(way, first, between, second, REPEATS[(i + j + k) % 3], n++)))));
  const t0 = performance.now();
  await inTurns(cases, WIDE, (c) => c.one());
  const early = cases.filter((c) => c.between === "early"), rest = cases.filter((c) => c.between !== "early");
  await inTurns(early, WIDE, (c) => c.two()); // before the time it was told
  ahead += 31_000;
  await inTurns(rest, WIDE, (c) => c.two());
  ahead += 31_000;
  await inTurns(cases, 40, (c) => c.three());
  ahead += 31_000;
  await inTurns(cases, 40, (c) => c.four());
  // The ones the machine was too slow for send the same payment again when they
  // were told to, a few at a time. The deadline is on the shared clock, so it
  // holds three such rounds.
  await waitUntil(async () => {
    const slow = cases.filter((c) => c.late() || c.unheard());
    if (!slow.length) return true;
    ahead += 31_000;
    await inTurns(slow, 4, (c) => c.again());
    return !cases.some((c) => c.late() || c.unheard());
  }, { deadlineMs: 90_000 });
  await inTurns(cases, 40, (c) => c.five());
  await pause(20);
  for (const c of cases) { c.finish(); live.delete(c.id); }
  const bad = cases.filter((c) => c.bad.length);
  for (const c of bad.slice(0, Number(process.env.SHOW) || 12)) cry(`  ${c.name}\n    ${c.bad.join("\n    ")}\n    answers: ${c.got.map((r) => `${r.path} ${r.status}${r.page ? " page" : ` ${r.body?.charged ?? r.body?.payment?.charged}`}`).join(" | ")}`);
  const sent = cases.reduce((a, c) => a + c.got.length, 0), served = cases.reduce((a, c) => a + c.pages(), 0), moved = cases.filter((c) => c.b.moved).length;
  ok(!bad.length, `${way}: ${cases.length} cases, ${sent} requests, ${moved} payments taken, ${served} pages, every rule held${bad.length ? ` but in ${bad.length}` : ""} (${Math.round((performance.now() - t0) / 1000)} s)`);
}

// ---- A settlement that lands while the same payment is being settled again ---------------------------------
if (ONLY === "late") {
  for (const [name, way] of [["x402", "node:http, x402"], ["MPP", "Express, MPP"], ["Tempo", "Tempo, no chain to ask"], ["an owner's own check", "verifyX402 that says why"], ["a check that only says no", "verifyX402"], ["the edge gate", "edge that says why"], ["the edge gate, a check that only says no", "edge (Next.js, Worker)"]]) {
    const id = `late-${name}`, w = WAYS[way](id);
    live.set(id, w.handler);
    const pay = await signed(id, way), b = { step: { settle: "hold" }, repeat: "same", held: [] };
    book.set(pay.nonce, b);
    const first = await ask(id, "/a", pay.headers);
    ahead += 31_000; // it comes back when it was told to
    const again = ask(id, "/a", pay.headers);
    await until(() => b.held.length === 2);
    b.held[0](); // the first one lands; the second never answers
    const second = await again, third = await ask(id, "/a", pay.headers);
    const s = w.gate.stats();
    ok(first.status === 503 && saysMaybe(first) && !first.headers.get("x-tollbooth-paid"), `${name}, a settlement held: ${first.status}, it may have been charged, and not marked paid`);
    if (name === "MPP") ok(second.headers.get("payment-receipt"), "MPP, and the page carries its receipt");
    ok(second.page && (!w.row || second.headers.get("x-tollbooth-paid")) && second.text === PAGE("/a"), `${name}, it lands while the payment is settled again: the page is sent${w.row ? ", marked paid" : ""} (${second.status} ${second.headers.get("x-tollbooth-error") || ""})`);
    ok(!third.page && !third.headers.get("x-tollbooth-paid"), `${name}, and it buys one page (${third.status})`);
    if (!w.row) { ok(s.outcomeUnknown === 1 && s.outcomeResolved === 1, `${name}, counted once (${s.outcomeUnknown} unknown, ${s.outcomeResolved} resolved)`); continue; } // it keeps no rows
    const rows = w.gate.payments();
    ok(rows.length === 1 && rows[0].outcome === "settled" && s.x402Paid + s.mppPaid + s.tempoPaid === 1 && s.paidServed === 1 && s.outcomeUnknown === s.outcomeResolved, `${name}, one row, settled, counted once (${JSON.stringify([rows.map((r) => r.outcome), s.paidServed, s.outcomeUnknown, s.outcomeResolved])})`);
  }
}

// Two checks run out of time, the first then lands, and the second fails later still, before or after the
// page went out. One payment, one page: a late no or error never undoes what the first one settled.
if (ONLY === "late") {
  for (const gateName of ["node", "edge"]) for (const fails of ["says no", "throws"]) for (const then of ["says no", "says yes again"]) for (const collected of [false, true]) {
    const held = [], payer = `0x${randomBytes(20).toString("hex")}`;
    let n = 0;
    const verifyX402 = () => (++n <= 2 ? new Promise((yes, no) => held.push({ yes, no })) : Promise.resolve(then === "says yes again"));
    const opts = { ...base, mode: "all", verifyX402, verifyTimeoutMs: 60 }, id = `twice-${gateName}-${fails}-${then}-${collected}`;
    const headers = { "user-agent": BOT, "payment-signature": b64({ x402Version: 2, accepted: TERMS, payload: { signature: `0x${randomBytes(65).toString("hex")}`, authorization: { from: payer, to: PAYTO, value: TERMS.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce: `0x${randomBytes(32).toString("hex")}` } } }) };
    let pages = 0, send;
    if (gateName === "node") {
      const gate = createTollbooth(opts);
      live.set(id, (req, res) => gate(req, res, () => { pages++; answer(id, req.url, res); }));
      send = async () => (await ask(id, "/a", headers)).status;
    } else {
      const gate = createEdgeTollbooth({ payTo: PAYTO, secret: SECRET, powDifficulty: 6, mode: "all", verifyTimeoutMs: 60, verifyX402 });
      send = async () => { const r = await gate(new Request("https://site.example/a", { headers })); if (r === null) { pages++; return 200; } return r.status; };
    }
    const got = [await send()]; ahead += 31_000;
    got.push(await send()); ahead += 31_000;
    const ranOut = held.length === 2 && got.every((s) => s === 503);
    held[0].yes(true); await new Promise((r) => setTimeout(r, 20));
    if (collected) got.push(await send());
    if (fails === "throws") held[1].no(new Error("upstream failed")); else held[1].yes(false);
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 3; i++) { ahead += 31_000; got.push(await send()); }
    ok(ranOut && pages === 1, `${gateName}: both checks run out of time, the first lands, the second ${fails} ${collected ? "after" : "before"} the page, and a later check ${then}: one page (${got.join()}, ${pages})`);
  }
}

// Two isolates of the edge gate and one store: a payment that lands late in the first is one page between them.
if (ONLY === "late") {
  for (const order of ["ABAA", "AABB", "ABBA", "A(AB)", "A(AA)B"]) {
    const claims = new Set(), pages = [], first = [];
    const store = { claim: async (k) => { await new Promise((r) => setTimeout(r, 5)); return claims.has(k) ? false : Boolean(claims.add(k)); } };
    const verifyX402 = () => (first.length ? Promise.resolve(true) : new Promise((yes) => first.push(yes))); // one transfer, and the same yes each time
    const make = () => createEdgeTollbooth({ payTo: PAYTO, secret: SECRET, powDifficulty: 6, mode: "all", verifyTimeoutMs: 60, verifyX402, store });
    const gates = { A: make(), B: make() };
    const headers = { "user-agent": BOT, "payment-signature": b64({ x402Version: 2, accepted: TERMS, payload: { signature: `0x${randomBytes(65).toString("hex")}`, authorization: { from: `0x${randomBytes(20).toString("hex")}`, to: PAYTO, value: TERMS.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce: `0x${randomBytes(32).toString("hex")}` } } }) };
    const send = async (g) => { const r = await gates[g](new Request("https://site.example/a", { headers })); if (r === null) pages.push(g); return `${g} ${r === null ? 200 : r.status}`; };
    const steps = order.match(/\([A-Z]+\)|[A-Z]/g), got = [await send(steps.shift())];
    first[0](true); await new Promise((r) => setTimeout(r, 10));
    for (const s of steps) { ahead += 31_000; for (const answer of await Promise.all([...s.replace(/[()]/g, "")].map(send))) got.push(answer); }
    ok(got[0] === "A 503" && pages.length === 1, `two edge isolates, one store, asked ${order}: one page (${got.join()})`);
  }
}

// A gate stopped between the landing and the page: the next one owes the page.
if (ONLY === "late") {
  const one = createOutcomes(), e = one.open("x402 k", "checking", { request: "r", proof: "p", keepUntil: Date.now() + 600_000 });
  e.pend(); e.again(); e.landed = true;
  const two = createOutcomes(), [back] = two.loadUnfinished(JSON.parse(JSON.stringify(one.unfinished(10))));
  ok(back?.entry.state === "settled" && !back.entry.doubt, `a restart after it landed keeps it as settled, its page owed (${back?.entry.state})`);
  e.serve(); e.end("used");
  ok(!e.landed && one.unfinished(10).length === 0, "and once its page is sent nothing is owed");
}

// ---- A payment that bought its page long ago, sent again with another signature ------------------------------
// The record that it was used ends before its row does, and its nonce is public.
if (ONLY === "late") {
  for (const says of [() => false, () => { throw new Error("nonce already used"); }]) {
    for (const file of [undefined, join(dir, `stale-${says.toString().length}.json`)]) {
      let good = true, n = 0;
      const gate = createTollbooth({ ...base, statsFile: file, verifyX402: async () => { if (!good) return says(); good = false; return true; } });
      const id = `stale-${says.toString().length}-${Boolean(file)}`, name = `a check that ${says.toString().includes("throw") ? "says why" : "says no"}${file ? ", with a stats file" : ""}`;
      live.set(id, (req, res) => gate(req, res, () => { n++; answer(id, req.url, res); }));
      const nonce = `0x${randomBytes(32).toString("hex")}`;
      const pay = (path) => ask(id, path, { "payment-signature": b64({ x402Version: 2, accepted: TERMS, payload: { signature: `0x${randomBytes(65).toString("hex")}`, authorization: { from: "0x52908400098527886E0F7030069857D2E4169EE7", to: PAYTO, value: TERMS.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce } } }) });
      const first = await pay("/a"), later = [];
      for (const path of ["/a", "/b", "/b"]) { ahead += 27 * 3600_000; later.push(await pay(path), await pay(path)); }
      ok(first.page && n === 1 && !later.some((r) => r.page), `${name}: one page, however long after and on whatever path (${[first, ...later].map((r) => r.status).join()})`);
    }
  }
}

// ---- The CLI itself, killed at the worst moments ------------------------------------------------------------
if (ONLY === "CLI") {
  ahead = 0;
  const site = await listen((req, res) => res.end(PAGE(req.url)));
  const start = async (file) => {
    const c = spawn(process.execPath, [join(ROOT, "tollbooth/index.js")], { env: { ...process.env, PORT: "0", TOLLBOOTH_SECRET: SECRET, TOLLBOOTH_REPLAY_STORE: "memory", TOLLBOOTH_ADMIN_TOKEN: "states-admin-token", TOLLBOOTH_UPSTREAM: site, TOLLBOOTH_RESOURCE_BASE: "https://site.example", TOLLBOOTH_PAYTO: PAYTO, TOLLBOOTH_FACILITATOR_URL: FAC, TOLLBOOTH_STATS_FILE: file, TOLLBOOTH_SETTLE_TIMEOUT_MS: "900", TOLLBOOTH_VERIFY_TIMEOUT_MS: "2000" }, stdio: ["ignore", "pipe", "pipe"] });
    children.add(c);
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
    await until(() => /listening on :\d+/.test(out), 30_000);
    const url = `http://127.0.0.1:${/listening on :(\d+)/.exec(out)?.[1]}`;
    const stop = async (signal) => { const gone = new Promise((r) => c.once("exit", r)); c.kill(signal); await gone; children.delete(c); };
    const get = async (h) => { const r = await fetch(`${url}/a`, { headers: { "user-agent": BOT, ...h } }).catch(() => null); if (!r) return { status: 0 }; const text = await r.text(); let body = null; try { body = JSON.parse(text); } catch { /* a page */ } return { status: r.status, text, body }; };
    const stats = async () => (await fetch(`${url}/__tollbooth/stats`, { headers: { authorization: "Bearer states-admin-token" } })).json();
    return { url, stop, get, stats };
  };
  for (const [when, step] of [["after a sale", {}], ["while a settlement that lands is under way", { settle: "hang", take: true }], ["while one that never lands is under way", { settle: "hang" }], ["after an answer was lost", { settle: "drop", take: true }]]) {
    for (const repeat of REPEATS) {
      const file = join(dir, `cli-${when.length}-${repeat}.json`);
      let g = await start(file);
      const pay = await signed("none", "x402");
      const b = { step, repeat };
      book.set(pay.nonce, b);
      const first = g.get(pay.headers);
      if (step.settle === "hang") await until(() => b.settles); else await first;
      if (!step.settle) await until(async () => JSON.parse(readFileSync(file, "utf8")).used.length); // the page has just gone out
      await g.stop("SIGKILL");
      const got = await first;
      g = await start(file);
      let rows = (await g.stats()).payments;
      const waits = rows.length === 1 && rows[0].outcome === (step.settle ? "unknown" : "settled");
      b.step = {};
      const second = await g.get(pay.headers), third = await g.get(pay.headers);
      const s = await g.stats(); rows = s.payments;
      const served = [got, second, third].filter((r) => r.status === 200).length;
      ok(waits && served === 1 && rows.length === 1 && rows[0].outcome === "settled" && s.x402Paid === 1 && s.outcomeUnknown === s.outcomeResolved && s.paidServed === 1 && ![second, third].some(saysNotCharged),
        `CLI, SIGKILL ${when}, then a service that says "${repeat}": one page, one row, settled (${[got, second, third].map((r) => r.status).join()}; ${rows.map((r) => r.outcome).join()}; ${s.outcomeUnknown} unknown, ${s.outcomeResolved} resolved)`);
      await g.stop("SIGKILL");
    }
  }
}

say(`\n${pass} passed`);
done(0);
