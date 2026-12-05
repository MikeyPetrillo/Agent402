// The site-crawl cursor: what a later call needs to go on where a crawl
// stopped, carried by the caller (nothing is stored here).
//
// It holds the settings of the crawl, the pages still queued and a short hash
// of each page already read. It is not signed, because it grants nothing: the
// call that brings it back names the start URL itself, and every queued URL is
// put through the same host, pattern, depth and robots.txt rules as a link
// found on a page, then fetched under the same guard.
//
// Layout (base64url): one version byte, a 2-byte count of page hashes, the
// hashes (HASH_BYTES each), then a raw-deflated JSON head. Bounded both ways:
// a cursor is at most CURSOR_MAX_CHARS long (queued pages past that are left
// out, last first), and a head is inflated to at most HEAD_MAX_BYTES.
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const CURSOR_MAX_CHARS = 6000;
/** Pages one crawl may read across its calls; past it no cursor is issued. */
export const CURSOR_MAX_PAGES = 400;
const CURSOR_MAX_QUEUED = 300;
const HEAD_MAX_BYTES = 256 * 1024;
const HASH_BYTES = 5;
const VERSION = 1;

const digest = (url) => createHash("sha256").update(url).digest().subarray(0, HASH_BYTES).toString("latin1");

/** Pages already read: a set keyed on the short hash. */
export class ReadPages {
  constructor(hashes = []) { this.set = new Set(hashes); }
  add(url) { this.set.add(digest(url)); }
  has(url) { return this.set.size > 0 && this.set.has(digest(url)); }
  get size() { return this.set.size; }
}

/**
 * The cursor for a crawl that stopped with pages queued, or null when there is
 * nothing to go on with (or the crawl has read CURSOR_MAX_PAGES).
 * `queue` is [{ url, depth }] in crawl order; `read` a ReadPages.
 * Returns { cursor, queued } with the number of queued pages it holds.
 */
export function encodeCrawlCursor({ startUrl, options, queue, read }) {
  if (!queue.length || read.size >= CURSOR_MAX_PAGES) return null;
  const hashes = Buffer.from([...read.set].join(""), "latin1");
  const origin = new URL(startUrl).origin;
  const rows = queue.slice(0, CURSOR_MAX_QUEUED).map(({ url, depth }) => [depth, url.startsWith(`${origin}/`) ? url.slice(origin.length) : url]);
  const build = (n) => {
    const head = deflateRawSync(Buffer.from(JSON.stringify({ u: digestText(startUrl), o: options, q: rows.slice(0, n) })), { level: 9 });
    const prefix = Buffer.alloc(3);
    prefix[0] = VERSION;
    prefix.writeUInt16BE(read.size, 1);
    return Buffer.concat([prefix, hashes, head]).toString("base64url");
  };
  let n = rows.length;
  for (;;) {
    const cursor = build(n);
    if (cursor.length <= CURSOR_MAX_CHARS) return { cursor, queued: n };
    if (n <= 1) return null;
    n = Math.max(1, Math.min(n - 1, Math.floor(n * (CURSOR_MAX_CHARS / cursor.length))));
  }
}

const digestText = (url) => Buffer.from(digest(url), "latin1").toString("hex");
const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Reads a cursor back, or null when it is not one this module wrote for
 *  `startUrl`. The URLs in it are not trusted: the caller checks each. */
export function decodeCrawlCursor(text, startUrl) {
  if (typeof text !== "string" || text.length > CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]{8,}$/.test(text)) return null;
  try {
    const buf = Buffer.from(text, "base64url");
    const count = buf.readUInt16BE(1);
    const at = 3 + count * HASH_BYTES;
    if (buf[0] !== VERSION || count > CURSOR_MAX_PAGES || at >= buf.length) return null;
    const head = JSON.parse(inflateRawSync(buf.subarray(at), { maxOutputLength: HEAD_MAX_BYTES }).toString("utf8"));
    if (!isRecord(head) || head.u !== digestText(startUrl) || !isRecord(head.o) || !Array.isArray(head.q)) return null;
    const hashes = [];
    for (let i = 3; i < at; i += HASH_BYTES) hashes.push(buf.toString("latin1", i, i + HASH_BYTES));
    const queue = [];
    for (const row of head.q.slice(0, CURSOR_MAX_QUEUED)) {
      if (Array.isArray(row) && Number.isInteger(row[0]) && row[0] >= 0 && typeof row[1] === "string") queue.push({ depth: row[0], url: row[1] });
    }
    return { options: head.o, queue, read: new ReadPages(hashes) };
  } catch { return null; }
}
