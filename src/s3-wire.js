// The S3 wire, shared: one SigV4 signer and one request for every producer in
// this process that talks to an S3-compatible bucket (the nightly backup and
// the dataset snapshot, src/backup.js; the durable copy of a large kept
// answer, src/idempotency-durable.js).
//
// Moved here from src/backup.js as it was: that signer was proven against the
// live backup bucket before the first backup ran, and a second hand-rolled
// copy is a second thing to get subtly wrong. A request in path style (the
// default, and the only style the backup sends) is the same bytes as before
// the move; scripts/test-backup-s3-wire.js recomputes the signature over the
// request as sent.
//
// ADDRESSING. `c.addressing` is "path" (default: https://endpoint/bucket/key,
// what the backup bucket takes) or "virtual" (https://bucket.endpoint/key,
// which a newer bucket may require). Only the host and the canonical path
// differ; the signature is made over what is sent in either style.
//
// No SDK dependency. Bodies ride UNSIGNED-PAYLOAD over https, so an upload
// streams instead of buffering. The secret is read from the config it is
// handed and is never logged or placed in an error's text.
import { createHash, createHmac } from "node:crypto";

/** The two ways a bucket is named in a request. */
export const S3_ADDRESSING = Object.freeze(["path", "virtual"]);
/** A setting's text as one of S3_ADDRESSING ("path" when unset or unknown). */
export const s3AddressingOf = (v) => (String(v ?? "").trim().toLowerCase() === "virtual" ? "virtual" : "path");

function sig({ method, host, path, query = "", headers, secret, keyId, region, now }) {
  const amzDate = now.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const date = amzDate.slice(0, 8);
  const all = { ...headers, host, "x-amz-date": amzDate };
  const names = Object.keys(all).map((h) => h.toLowerCase()).sort();
  const canonHeaders = names.map((h) => `${h}:${String(all[Object.keys(all).find((k) => k.toLowerCase() === h)]).trim()}\n`).join("");
  const signedHeaders = names.join(";");
  const canon = [method, path, query, canonHeaders, signedHeaders, all["x-amz-content-sha256"]].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canon).digest("hex")].join("\n");
  let k = createHmac("sha256", "AWS4" + secret).update(date).digest();
  for (const part of [region, "s3", "aws4_request"]) k = createHmac("sha256", k).update(part).digest();
  const signature = createHmac("sha256", k).update(toSign).digest("hex");
  return {
    ...all,
    Authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** Where a request for `key` goes: the URL's origin, the host that is signed, and the canonical path. */
export function s3Target(c, key) {
  const url = new URL(c.endpoint);
  // SigV4 signs the canonical URI, and the request must send exactly that, so
  // the path is percent-encoded PER SEGMENT here and the same string is used
  // for both. Every backup key is unreserved characters only, so this is a
  // no-op for them; the dataset's Hive partition (dt=YYYY-MM-DD) carries an
  // "=", which fetch normalizes and the raw-path signature did not - the
  // first live snapshot failed SignatureDoesNotMatch on exactly that.
  const segments = key ? String(key).split("/") : [];
  if (s3AddressingOf(c.addressing) === "virtual") {
    const host = `${c.bucket}.${url.host}`;
    return { origin: `${url.protocol}//${host}`, host, path: `/${segments.map(encodeURIComponent).join("/")}` };
  }
  return { origin: c.endpoint, host: url.host, path: `/${[c.bucket, ...segments].map(encodeURIComponent).join("/")}` };
}

/**
 * One request to the bucket `c` names ({ endpoint, bucket, keyId, secret,
 * region, addressing? }). `body`: a Buffer, or a stream with `contentLength`
 * (a stream cannot be measured, so its length is signed and sent).
 * `timeoutMs`: the whole request, headers and body; `signal`: the caller's
 * own, joined with it. Resolves the fetch Response, whatever its status.
 */
export async function s3Once(method, key, { body, contentLength, query = "", c, timeoutMs = 120_000, signal = null } = {}) {
  const { origin, host, path } = s3Target(c, key);
  const headers = sig({
    method, host, path,
    query,
    headers: {
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      ...(contentLength !== undefined ? { "content-length": String(contentLength) } : {}),
    },
    secret: c.secret, keyId: c.keyId, region: c.region, now: new Date(),
  });
  const deadline = AbortSignal.timeout(timeoutMs);
  const res = await fetch(`${origin}${path}${query ? `?${query}` : ""}`, {
    method, headers, body, duplex: body ? "half" : undefined,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  return res;
}

/** The objects under `prefix`, one page: [{ key, size }] and the token of the next page (null: the last). */
export function parseListPage(xml) {
  // Read in one pass, whatever the bucket answers (scripts/test-outside-text.js):
  // each <Contents> block is cut at its own close with indexOf, and its key
  // and size are read inside that block alone, the size after the key.
  const text = String(xml), out = [];
  const between = (s, open, close, from = 0) => {
    const a = s.indexOf(open, from);
    const b = a < 0 ? -1 : s.indexOf(close, a + open.length);
    return b < 0 ? null : { value: s.slice(a + open.length, b), end: b + close.length };
  };
  for (let at = 0; ;) {
    const block = between(text, "<Contents>", "</Contents>", at);
    if (!block) break;
    at = block.end;
    const key = between(block.value, "<Key>", "</Key>");
    const size = key && between(block.value, "<Size>", "</Size>", key.end);
    if (key && size && key.value && !key.value.includes("<") && /^\d+$/.test(size.value)) out.push({ key: key.value, size: Number(size.value) });
  }
  const t = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(text);
  return { objects: out, next: t ? t[1] : null };
}
