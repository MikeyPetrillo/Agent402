// A raw upload is digested as its bytes, once a request:
// never listed as an object (one field per byte) or written out as JSON.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHash } from "node:crypto";
import { maxOf } from "./lib/spread-safe.js";
import { readFileSync, readdirSync } from "node:fs";
import { bodyDigestOf, bodyDigestAsSentOf, bodyHasInput, canonicalJson, readEarlierUploadDigest, EARLIER_UPLOADS_MS } from "../src/body-digest.js";
import { createIdempotency, unconfirmedSignatureOf } from "../src/idempotency.js";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok - " + m); } else { fail++; console.log("FAIL - " + m); } };

// A Buffer that counts every attempt to list or serialize it.
const watched = (bytes) => {
  let listed = 0;
  const target = Buffer.from(bytes);
  target.toJSON = () => { listed++; return { type: "Buffer", data: [] }; };
  return { body: target, listed: () => listed };
};
const realKeys = Object.keys;
let keyed = 0;
Object.keys = (o) => { if (ArrayBuffer.isView(o)) keyed++; return realKeys(o); };
try {
  const a = watched("--x\r\nfile one\r\n--x--"), b = watched("--x\r\nfile two\r\n--x--");
  const ra = { body: a.body }, rb = { body: b.body };
  ok(bodyHasInput(a.body) && !bodyHasInput(Buffer.alloc(0)), "an upload has input by its length, an empty one has none");
  ok(bodyHasInput({ x: 1 }) && !bodyHasInput({}) && !bodyHasInput(null) && !bodyHasInput(undefined), "a JSON body answers as before");
  ok(bodyDigestOf(ra) !== bodyDigestOf(rb), "two different uploads never share a digest");
  ok(bodyDigestOf(ra) === bodyDigestOf({ body: Buffer.from(a.body) }), "the same bytes sent again have the same digest");
  ok(bodyDigestAsSentOf(ra) === bodyDigestOf(ra), "until its earlier digest is worked out, an upload has one reading");
  for (const n of [1, 2, 262_144, 262_145, 700_001]) {
    const bytes = Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + n) & 255)), r = { body: bytes };
    await readEarlierUploadDigest(r);
    ok(bodyDigestAsSentOf(r) === createHash("sha256").update(JSON.stringify(bytes)).digest("hex") && bodyDigestOf(r) !== bodyDigestAsSentOf(r), `the earlier digest of ${n} byte(s) is the one 2.29.17 kept answers under`);
  }
  {
    // Six uploads together: the slices read are counted by the turns between them.
    const turns = [], real = globalThis.setImmediate;
    let hashed = 0;
    const big = Array.from({ length: 6 }, (_, k) => new Proxy(Buffer.alloc(4 * 262_144, 65 + k), { get(t, p) { if (typeof p === "string" && p !== "length" && Number(p) % 262_144 === 0) hashed++; const v = Reflect.get(t, p, t); return typeof v === "function" ? v.bind(t) : v; } }));
    let on = true;
    const tick = () => { turns.push(hashed); hashed = 0; if (on) real(tick); };
    real(tick);
    const all = big.map((body) => ({ body }));
    await Promise.all(all.map((r) => readEarlierUploadDigest(r)));
    on = false; turns.push(hashed);
    ok(maxOf(turns) <= 2 && turns.reduce((a, b) => a + b, 0) === 24, `six uploads sent together are read one at a time (at most ${maxOf(turns)} slices between two turns, ${turns.reduce((a, b) => a + b, 0)} in all)`);
    ok(new Set(all.map((r) => bodyDigestAsSentOf(r))).size === 6, "each has its own digest");
    // The same upload read twice at once, and through a request that wraps it, is worked out once.
    hashed = 0;
    const r = { body: big[0] };
    await Promise.all([readEarlierUploadDigest(r), readEarlierUploadDigest(Object.create(r))]);
    ok(hashed === 0 && bodyDigestAsSentOf(r) === bodyDigestAsSentOf(all[0]), "an upload already read is not read again");
  }
  const late = { body: Buffer.from("late") };
  await readEarlierUploadDigest(late, { uptimeMs: EARLIER_UPLOADS_MS + 1 });
  ok(bodyDigestAsSentOf(late) === bodyDigestOf(late), "it is not worked out once nothing kept that way can be left");
  const text = '{"a":1}';
  ok(bodyDigestOf({ body: Buffer.from(text) }) !== bodyDigestOf({ body: JSON.parse(text) }), "an upload of JSON text is not the JSON call");
  ok(bodyDigestOf({ body: { b: 1, a: 2 } }) === createHash("sha256").update(canonicalJson({ a: 2, b: 1 })).digest("hex"), "a JSON body hashes as it did");

  // The middleware, with an upload on its way to the payment gate.
  const kept = new Map();
  const store = { get: async (k) => kept.get(k) ?? null, set: async (k, v) => { kept.set(k, v); }, claim: async () => true, release: async () => {}, del: async (k) => { kept.delete(k); } };
  const mw = createIdempotency({ store, isCatalogRoute: () => true });
  const headers = { "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: "0x1", authorization: { from: "0x1", nonce: "0x2" } } })).toString("base64"), "idempotency-key": "upload-key-000001", "content-type": "multipart/form-data; boundary=x" };
  const up = watched(Buffer.alloc(1024 * 1024, 65));
  const req = { method: "POST", path: "/v1/audio/transcriptions", originalUrl: "/v1/audio/transcriptions", url: "/v1/audio/transcriptions", headers, body: up.body, query: {}, header: (n) => headers[String(n).toLowerCase()], get: (n) => headers[String(n).toLowerCase()] };
  const res = { statusCode: 200, headersSent: false, on() { return this; }, once() { return this; }, off() { return this; }, removeListener() { return this; }, emit() {}, setHeader() {}, getHeader() {}, removeHeader() {}, status(c) { this.statusCode = c; return this; }, set() { return this; }, json() { return this; }, send() { return this; }, end() { return this; }, write() { return true; } };
  let reached = false;
  const through = (r) => Promise.race([Promise.resolve(mw(r, res, () => { reached = true; })).catch((e) => console.log("middleware: " + e.message)), new Promise((d) => setTimeout(d, 5000).unref())]);
  await through(req);
  ok(reached, "the upload goes on to the payment gate");
  ok(keyed === 0 && a.listed() + b.listed() + up.listed() === 0, `no upload was listed or written out as an object (${keyed} listed, ${up.listed()} written)`);

  // The same call as 2.29.17 filed it (a body that writes itself as a Buffer
  // did), and as it is sent now: every record the first is found under is read.
  const reads = async (body) => {
    const read = new Set(), get = store.get;
    store.get = async (k) => { read.add(k); return get(k); };
    try { await through({ ...req, body }); } finally { store.get = get; }
    return read;
  };
  const bytes = Buffer.from("--x\r\nthe same file\r\n--x--");
  const before = await reads({ upload: 1, toJSON: () => ({ type: "Buffer", data: [...bytes] }) }), now = await reads(bytes), other = await reads(Buffer.from("--x\r\nanother file\r\n--x--"));
  const missed = [...before].filter((k) => !now.has(k));
  ok(before.size > 0 && missed.length === 0, `an upload repeated across the update finds the answer kept before it (${before.size} record(s) looked for, ${missed.length} missed)`);
  ok([...before].some((k) => !other.has(k)), "another upload with the same key does not");

  // The reader the other gates ask for a credit still owed (onCreditReader):
  // one kept by 2.29.17 for an upload is found there too.
  {
    let owed = null;
    const sig = unconfirmedSignatureOf(req, headers["payment-signature"]);
    const credit = { __a402SettledFirstCredit: 1, sig, tx: "0xpaid", body: createHash("sha256").update(JSON.stringify(bytes)).digest("hex") };
    createIdempotency({ store: { ...store, get: async () => credit }, isCatalogRoute: () => true, settledFirstCredit: () => null, onCreditReader: (read) => { owed = read; } });
    ok(await owed({ ...req, body: Buffer.from(bytes) }, { live: true }) === true, "a credit kept for an upload before the update is found by the credit reader");
    ok(await owed({ ...req, body: Buffer.from("--x\r\nanother file\r\n--x--") }, { live: true }) === false, "...and not for another upload");
  }

  // While a deploy hands over, a copy still running on 2.29.17 and its retry
  // here (a fresh signature, the same payer and key) are one call, either way
  // round: the second is told to wait and never reaches the payment gate.
  const asBefore = () => ({ upload: 1, toJSON: () => ({ type: "Buffer", data: [...bytes] }) });
  const overlap = async (first, second) => {
    const records = new Map(), claims = new Set();
    const shared = { get: async (k) => records.get(k) ?? null, set: async (k, v) => { records.set(k, v); }, claim: async (k) => !claims.has(k) && Boolean(claims.add(k)), renew: async () => {}, release: async (k) => { claims.delete(k); }, del: async (k) => { records.delete(k); } };
    const gate = createIdempotency({ store: shared, isCatalogRoute: () => true, ownerOf: async () => "payer-1" });
    const send = async (body, nonce) => {
      const own = { ...headers, "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: "0x" + nonce, authorization: { from: "0x1", nonce: "0x" + nonce } } })).toString("base64") };
      let ran = false; const answer = { ...res, statusCode: 200 };
      answer.status = (c) => { answer.statusCode = c; return answer; };
      await gate({ ...req, headers: own, body, header: (n) => own[String(n).toLowerCase()], get: (n) => own[String(n).toLowerCase()] }, answer, () => { ran = true; });
      return ran ? "ran" : answer.statusCode;
    };
    return [await send(first, "aa"), await send(second, "bb")].join(", ");
  };
  for (const [name, first, second] of [["2.29.17, then here", asBefore(), bytes], ["here, then 2.29.17", bytes, asBefore()], ["here twice", bytes, Buffer.from(bytes)]]) {
    const got = await overlap(first, second);
    ok(got === "ran, 409", `one run for an upload retried while it runs: ${name} (${got})`);
  }
  const two = await overlap(bytes, Buffer.from("--x\r\nanother file\r\n--x--"));
  ok(two === "ran, ran", `another file under the same key still runs (${two})`);
} finally { Object.keys = realKeys; }

// Any new reader of a request body goes through bodyHasInput.
const bare = readdirSync("src").filter((f) => f.endsWith(".js")).filter((f) => /Object\.keys\(req\.body\)\.length/.test(readFileSync("src/" + f, "utf8")));
ok(bare.length === 0, `no file under src/ sizes a request body by listing it (${bare.join(", ") || "none"})`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
