// An S3-compatible bucket inside the test process, for the suites of the
// durable copy of a large kept answer (src/idempotency-durable.js).
//
//   import { createS3Stub } from "./lib/s3-stub.js";
//   const bucket = createS3Stub();          // nothing is installed yet
//   bucket.install();                       // globalThis.fetch now answers the bucket's host
//   ... withLargeAnswers(store, { durable: bucket.cfg }) ...
//   bucket.restore();
//
// No port and no network: `install` wraps globalThis.fetch, answers requests
// to the bucket's own host from a Map, and hands every other request (a
// suite's own loopback server) to the fetch that was there. Each request's
// SigV4 signature is recomputed over the request as sent and a wrong one is
// answered 403 (`badSignatures`), so a suite that passes has signed every
// request the way a real bucket checks it, in path style or virtual-hosted
// style. A PUT's body is read as the stream it is and its signed length
// checked; a GET is answered as a stream of 64 KiB pieces, so a reader is
// timed on pieces, never on one buffer.
//
// `fail`: set `fail.put`, `fail.get`, `fail.list` or `fail.delete` to an HTTP
// status (answered in place of the bucket's) or to "throw" (a transport
// error); null again restores the bucket.
import { createHash, createHmac } from "node:crypto";

const PIECE = 64 * 1024;

export function createS3Stub({ endpoint = "https://objects.example.test", bucket = "kept-answers", keyId = "AKIDKEPTSTUB", secret = "stub-secret-not-a-real-one", region = "auto", addressing = "path" } = {}) {
  const cfg = { endpoint, bucket, keyId, secret, region, addressing };
  const base = new URL(endpoint);
  const host = addressing === "virtual" ? `${bucket}.${base.host}` : base.host;
  // key -> { pieces: Buffer[], length }: kept as the pieces that arrived, so a
  // large upload is never joined into one buffer on the loop a suite is timing.
  const objects = new Map();
  const sent = []; // { method, key, url, status }
  const fail = { put: null, get: null, list: null, delete: null };
  const state = { calls: 0, badSignatures: 0, lengthMismatches: 0, largestPutPiece: 0 };
  let prior = null;

  const verifies = (method, url, headers) => {
    const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)/.exec(headers.authorization || "");
    if (!m || m[1] !== keyId) return false;
    const [, , date, reg, signedHeaders, signature] = m;
    const names = signedHeaders.split(";");
    const all = { ...headers, host: url.host };
    const raw = String(url.href);
    const afterHost = raw.slice(raw.indexOf(url.host) + url.host.length);
    const q = afterHost.indexOf("?");
    const rawPath = q < 0 ? afterHost : afterHost.slice(0, q), query = q < 0 ? "" : afterHost.slice(q + 1);
    const canon = [method, rawPath || "/", query, names.map((h) => `${h}:${String(all[h]).trim()}\n`).join(""), signedHeaders, all["x-amz-content-sha256"]].join("\n");
    const toSign = ["AWS4-HMAC-SHA256", all["x-amz-date"], `${date}/${reg}/s3/aws4_request`, createHash("sha256").update(canon).digest("hex")].join("\n");
    let k = createHmac("sha256", "AWS4" + secret).update(date).digest();
    for (const part of [reg, "s3", "aws4_request"]) k = createHmac("sha256", k).update(part).digest();
    return createHmac("sha256", k).update(toSign).digest("hex") === signature;
  };
  const keyOf = (url) => {
    const segs = url.pathname.split("/").slice(1).map(decodeURIComponent);
    if (addressing !== "virtual") { if (segs[0] !== bucket) return null; segs.shift(); }
    return segs.join("/");
  };
  const streamOf = (o) => {
    let i = 0, at = 0;
    return new ReadableStream({
      async pull(controller) {
        while (i < o.pieces.length && at >= o.pieces[i].length) { i++; at = 0; }
        if (i >= o.pieces.length) { controller.close(); return; }
        await new Promise((r) => setImmediate(r));
        controller.enqueue(new Uint8Array(o.pieces[i].subarray(at, at + PIECE)));
        at += PIECE;
      },
    });
  };
  const failed = (how) => { if (how === "throw") throw new TypeError("fetch failed (stub transport error)"); return new Response("<Error><Code>SlowDown</Code></Error>", { status: Number(how) }); };

  async function answer(url, init) {
    const method = String(init.method || "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const key = keyOf(url);
    const done = (res) => { sent.push({ method, key, url: url.href, status: res.status }); return res; };
    if (key === null || !verifies(method, url, headers)) { state.badSignatures++; return done(new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 })); }
    if (method === "PUT") {
      const pieces = [];
      let n = 0;
      if (Buffer.isBuffer(init.body) || init.body instanceof Uint8Array) { pieces.push(Buffer.from(init.body)); n = init.body.length; }
      else if (init.body) for await (const c of init.body) { const b = Buffer.from(c); pieces.push(b); n += b.length; if (b.length > state.largestPutPiece) state.largestPutPiece = b.length; }
      if (fail.put !== null) return done(failed(fail.put));
      if (headers["content-length"] !== undefined && Number(headers["content-length"]) !== n) { state.lengthMismatches++; return done(new Response("<Error><Code>IncompleteBody</Code></Error>", { status: 400 })); }
      objects.set(key, { pieces, length: n });
      return done(new Response("", { status: 200 }));
    }
    if (method === "DELETE") {
      if (fail.delete !== null) return done(failed(fail.delete));
      objects.delete(key);
      return done(new Response(null, { status: 204 }));
    }
    if (method === "GET" && key === "" && url.searchParams.get("list-type") === "2") {
      if (fail.list !== null) return done(failed(fail.list));
      const prefix = url.searchParams.get("prefix") || "";
      const xml = [...objects].filter(([k]) => k.startsWith(prefix)).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join("");
      return done(new Response(`<ListBucketResult>${xml}</ListBucketResult>`, { status: 200 }));
    }
    if (method === "GET") {
      if (fail.get !== null) return done(failed(fail.get));
      const body = objects.get(key);
      if (!body) return done(new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }));
      return done(new Response(streamOf(body), { status: 200, headers: { "content-length": String(body.length) } }));
    }
    return done(new Response("", { status: 405 }));
  }

  return {
    cfg, objects, sent, fail, state,
    /** An object's bytes as one Buffer (null when absent), and a write of one from a test's own hand. */
    bytesOf(key) { const o = objects.get(key); return o ? Buffer.concat(o.pieces, o.length) : null; },
    put(key, buf) { objects.set(key, { pieces: [Buffer.from(buf)], length: buf.length }); },
    /** Requests that reached the bucket's host. */
    get calls() { return state.calls; },
    install() {
      if (prior) return;
      prior = globalThis.fetch;
      const real = prior;
      globalThis.fetch = async (input, init = {}) => {
        let url = null;
        try { url = new URL(typeof input === "string" ? input : input?.url ?? String(input)); } catch { url = null; }
        if (!url || url.host !== host) return real(input, init);
        state.calls++;
        if (init.signal?.aborted) throw init.signal.reason ?? new DOMException("aborted", "AbortError");
        return answer(url, init);
      };
    },
    restore() { if (prior) { globalThis.fetch = prior; prior = null; } },
  };
}
