// A large JSON body's structure, counted before JSON.parse sees it.
//
// Size alone does not bound what a parse costs: 33 MB of nested empty lists
// is millions of values, and parsing them held the event loop most of a
// second on one request. A route that takes a body past the global 100 KB
// parser (src/server.js, the large-body gate's routes) takes it for one or a
// few long values: a picture's base64, a document, a query. So the body is
// read raw, the structural characters outside its strings are counted in one
// linear pass (the bytes inside a string are skipped with a native search,
// so a picture costs a few searches), and a body that holds more than the
// route needs is refused 413 unparsed. The connector's large messages count
// the same way (src/mcp-large-body.js).
//
// The count reads UTF-8 bytes. Another charset (UTF-16) puts a quote byte
// inside other characters, so a count over its bytes could skip structure as
// if it were string; such a body is refused 415 on a bounded route, before
// any count or parse.
import express from "express";

/** Structural characters ({ [ , :) outside JSON strings, counted up to `max`;
 *  returns max + 1 as soon as the count passes it. Linear in the body.
 *  Bytes only: a string or an array would compare characters or elements
 *  against byte codes, count nothing and pass any bound, so either throws. */
export function structuralTokensWithin(buf, max) {
  if (typeof buf !== "object" || buf === null || Array.isArray(buf) || !Buffer.isBuffer(buf)) {
    throw new TypeError("structuralTokensWithin reads a Buffer");
  }
  let n = 0;
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const c = buf[i];
    if (c === 0x22) {
      i = stringEnd(buf, i + 1);
      if (i < 0) return n; // unterminated: JSON.parse will refuse it
      continue;
    }
    if (c === 0x7b || c === 0x5b || c === 0x2c || c === 0x3a) {
      if (++n > max) return n;
    }
    i++;
  }
  return n;
}

// A string's first bytes are walked one by one, so a body of many short
// strings costs a byte walk, never a native call per string.
const STRING_WALK_BYTES = 64;

// The index just past the closing quote of the string whose body starts at
// `start`, or -1 when it has none. Every byte is crossed at most once: a short
// string by the walk, a long one (a picture's base64) by a native search for
// its closing quote, and the rest of a string whose search met an escaped
// quote by the walk again, so a body of escaped quotes costs a byte walk, not
// a native call per quote.
function stringEnd(buf, start) {
  const len = buf.length;
  let i = start;
  const walkTo = Math.min(len, start + STRING_WALK_BYTES);
  while (i < walkTo) {
    const c = buf[i];
    if (c === 0x5c) i += 2;
    else if (c === 0x22) return i + 1;
    else i++;
  }
  if (i >= len) return -1;
  // `i` is at a character's start (never inside an escape), so a quote found
  // past it with no backslash before it closes the string.
  const j = buf.indexOf(0x22, i);
  if (j < 0) return -1;
  if (buf[j - 1] !== 0x5c) return j + 1;
  while (i < len) {
    const c = buf[i];
    if (c === 0x5c) i += 2;
    else if (c === 0x22) return i + 1;
    else i++;
  }
  return -1;
}

/** The error type a body past its element bound is refused with (413). */
export const TOO_MANY_ELEMENTS = "entity.too.many.elements";

/** The 413 a body holding more than `max` structural elements is answered. */
export function tooManyElementsError(max) {
  return Object.assign(new Error(`Request body has more than ${max.toLocaleString("en-US")} JSON elements, more than any request to this route needs; a large body carries a few long values (an inline image, a document), not many small ones.`), { status: 413, statusCode: 413, expose: true, type: TOO_MANY_ELEMENTS });
}

const isUtf8 = (encoding) => encoding == null || /^utf-?8$/i.test(String(encoding));

/** An express.json `verify` that refuses, before the parse, a body holding
 *  more than `maxTokens` structural characters (413) or sent in a charset
 *  other than UTF-8 (415). */
export function structureBoundVerify(maxTokens) {
  if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new TypeError("structureBoundVerify needs a positive integer bound");
  return function verifyStructure(_req, _res, buf, encoding) {
    if (!isUtf8(encoding)) {
      throw Object.assign(new Error(`unsupported charset "${String(encoding).toUpperCase()}"; send this body as UTF-8`), { status: 415, statusCode: 415, expose: true, type: "charset.unsupported", charset: String(encoding).toLowerCase() });
    }
    if (structuralTokensWithin(buf, maxTokens) > maxTokens) throw tooManyElementsError(maxTokens);
  };
}

/** express.json({ limit, ...options }) whose body is counted before it is
 *  parsed: one past `maxTokens` structural elements is refused 413 unparsed. */
export function boundedJson({ limit, maxTokens, ...options }) {
  return express.json({ ...options, limit, verify: structureBoundVerify(maxTokens) });
}

/** A parser's byte limit in words for its 413 ("100 KB", "1 MB"), or "size" when the error names none. */
export function bodyLimitWords(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return "size";
  return bytes >= 1_048_576 ? `${Math.floor(bytes / 1_048_576)} MB` : `${Math.floor(bytes / 1024)} KB`;
}
