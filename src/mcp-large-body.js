// The hosted connector's body parser for a message larger than the global
// 100 KB one: a tools/call carrying an inline image (src/inline-image.js) as
// a data: URL or base64 argument. Mounted on the connector's paths before the
// global parser and behind the large-body gate (src/large-body-gate.js),
// which refuses a Content-Encoding, holds the unpaid ones to its per-client
// limiter and reserves the declared size against the in-flight budget.
//
// Size alone does not bound what a parse costs: thirteen megabytes of
// `[0,0,0,...]` is millions of values. A large body is therefore buffered raw
// and its structure counted before JSON.parse sees it: the bytes inside
// strings are skipped with a native search, the structural characters outside
// them are counted, and a body past `maxTokens` (the connector's own bound on
// a tool's input elements) is refused 413 unparsed. A body that holds one long
// string (an image) costs a few native searches. A body at or under
// `smallBytes` is left to the global parser, unchanged.
//
// A body read here is marked (MCP_LARGE_BODY): the connector serves a
// proof-of-work tool from such a body only when the tool declares
// `largeInput` (it reads an inline image under its own caps), so a free
// tool's work stays bounded by the 100 KB a small body carries.
import express from "express";

/** The request mark a body read on this large path carries. */
export const MCP_LARGE_BODY = Symbol.for("agent402.mcpLargeBody");
/** True when this request's body was read on the connector's large path. */
export function readOnLargePath(req) { return Boolean(req && req[MCP_LARGE_BODY]); }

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
      // Inside a string: jump to each closing quote, skipping escaped ones.
      let j = i + 1;
      for (;;) {
        j = buf.indexOf(0x22, j);
        if (j < 0) return n; // unterminated: JSON.parse will refuse it
        let k = j - 1, slashes = 0;
        while (k > i && buf[k] === 0x5c) { slashes++; k--; }
        if (slashes % 2 === 0) break;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (c === 0x7b || c === 0x5b || c === 0x2c || c === 0x3a) {
      if (++n > max) return n;
    }
    i++;
  }
  return n;
}

const JSON_TYPE = /^application\/(?:[\w.+-]*\+)?json\b/i;

/**
 * @param {object} o
 * @param {number} o.limitBytes   the largest body read (the parser's 413 past it)
 * @param {number} o.maxTokens    structural characters a large body may hold
 * @param {number} [o.smallBytes] at or under this, the global parser reads the body
 */
export function createMcpLargeJson({ limitBytes, maxTokens, smallBytes = 100 * 1024 }) {
  const raw = express.raw({ type: (req) => JSON_TYPE.test(String(req.headers["content-type"] || "")), limit: limitBytes, inflate: false });
  return function mcpLargeJson(req, res, next) {
    if (req._body || req.__bodyUnread) return next();
    const len = req.headers["content-length"];
    const declared = typeof len === "string" && /^\d+$/.test(len) ? Number(len) : null;
    // Small (or bodiless) messages keep the global parser's handling.
    if (declared !== null && declared <= smallBytes) return next();
    if (declared === null && req.headers["transfer-encoding"] === undefined) return next();
    raw(req, res, (err) => {
      if (err) return next(err);
      const buf = req.body;
      if (typeof buf !== "object" || buf === null || Array.isArray(buf) || !Buffer.isBuffer(buf)) return next();
      if (structuralTokensWithin(buf, maxTokens) > maxTokens) {
        return res.status(413).json({ jsonrpc: "2.0", error: { code: -32600, message: `Request body has more than ${maxTokens} JSON elements; a large message may carry one long value (an inline image), not many small ones.` }, id: null });
      }
      try {
        req.body = buf.length ? JSON.parse(buf.toString("utf8")) : {};
        if (buf.length > smallBytes) Object.defineProperty(req, MCP_LARGE_BODY, { value: true, enumerable: false });
      } catch {
        return next(Object.assign(new SyntaxError("Unexpected token in JSON"), { type: "entity.parse.failed", status: 400, statusCode: 400, expose: true }));
      }
      next();
    });
  };
}
