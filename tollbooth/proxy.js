// The reverse proxy behind `npx agent402-tollbooth`, also `createProxy` in the
// library. The aim: a visitor cannot tell it is there.
//
// Nothing is decoded, joined or held back. Bodies stream both ways at any
// size, repeated headers (two Set-Cookie lines) stay repeated, and lengths,
// ranges and compression pass as the site sent them. The host is PINNED to
// the configured upstream, whatever the request target says.
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { CLIENT_TRUST_HEADERS, HOP_BY_HOP_HEADERS } from "./strip-headers.js";
import { publicLocation, publicCookie, isPrivateName, wantsHtml, errorPageHtml } from "./forwarding.js";
import { readHttpUrl } from "./settings.js";

/** Room for large cookies: Node's own default is 16 KB for all headers. */
export const MAX_HEADER_BYTES = 64 * 1024;
// How long a site gets to start its answer once it has the whole request, and
// how long an upload may stand still.
const ANSWER_LIMIT_MS = 300_000;
const UPLOAD_IDLE_MS = 120_000;

const GATE_SIGNALS = new Set(["x-tollbooth-paid", "x-tollbooth-error", "x-pow-error"]);
const FORWARDING = new Set(CLIENT_TRUST_HEADERS.filter((h) => !GATE_SIGNALS.has(h)));
const HOP_BY_HOP = new Set([...HOP_BY_HOP_HEADERS.filter((h) => h !== "content-length"), "proxy-connection"]);
// A request that comes back to the process that sent it is a loop.
const HOP_HEADER = "x-tollbooth-hop";
const HOP_ID = randomBytes(9).toString("hex");

/** rawHeaders as a Map: lower-case name to { name, values }. */
function grouped(raw) {
  const out = new Map();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const k = String(raw[i]).toLowerCase();
    const have = out.get(k);
    if (have) have.values.push(raw[i + 1]); else out.set(k, { name: raw[i], values: [raw[i + 1]] });
  }
  return out;
}
/** The header names a Connection header adds to the hop-by-hop ones. */
const connectionNames = (value) => String(value || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
const plainAddress = (a) => String(a || "").replace(/^::ffff:(?=\d+\.)/i, "");

let warnedOrigin = 0;
const noteOrigin = (req, why) => {
  if (Date.now() - warnedOrigin < 10_000) return;
  warnedOrigin = Date.now();
  console.warn(`[agent402-tollbooth] the site behind this gate did not answer ${req.method} ${String(req.url).split("?")[0].slice(0, 200)}: ${why}`);
};

// A person gets a page to read, any other client the reason as JSON.
function sendError(req, res, status, error, ownPage) {
  const html = wantsHtml(req.headers.accept);
  const text = !html ? JSON.stringify({ error }) : ownPage && status >= 500 ? ownPage : errorPageHtml(status);
  res.statusCode = status;
  res.statusMessage = "";
  res.setHeader("Content-Type", html ? "text/html; charset=utf-8" : "application/json; charset=utf-8");
  res.setHeader("Vary", "Accept");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", Buffer.byteLength(text));
  res.end(text);
}

/** A site may refuse an upload part way: it answers and closes while we still
 *  write. The failed write must not end the connection, or the answer that is
 *  already here is never read. What is left to write is dropped, and reading
 *  says how it ended: with the answer, or with the site gone. */
function readPastFailedWrite(socket) {
  let gone = false;
  for (const name of ["_write", "_writev"]) {
    const write = socket[name];
    if (typeof write !== "function") continue;
    socket[name] = function (...a) {
      const done = a.pop();
      if (gone) return void done();
      write.call(this, ...a, (e) => { if (e && ["EPIPE", "ECONNRESET"].includes(e.code)) { gone = true; done(); } else done(e); });
    };
  }
}
/** The same towards the visitor, whose upload may go on after our answer: a
 *  connection closed with bytes unread is reset, and the answer can be lost.
 *  Our side is ended, and theirs is read until it is over, for a while. */
const LINGER_MS = 10_000;
function closeAfterUpload(req) {
  const { socket } = req;
  if (!socket || req.complete) return;
  let waiting = null;
  socket.destroySoon = () => {
    if (req.complete) { delete socket.destroySoon; return void socket.destroySoon(); }
    if (waiting) return;
    waiting = setTimeout(() => socket.destroy(), LINGER_MS);
    waiting.unref?.();
    socket.end();
  };
  req.once("end", () => { delete socket.destroySoon; if (waiting) socket.destroySoon(); });
}

/**
 * @param {string} upstream the site, http:// or https://
 * @param {object} [opts]
 * @param {number} [opts.maxBody=0] largest request body in bytes; a larger one is answered 413. 0: no limit
 * @param {string} [opts.publicUrl] the address visitors use; unset, each request's own Host
 * @param {"auto"|"public"|"upstream"} [opts.upstreamHost="auto"] the Host the site is sent: the public one, or the
 *   upstream's own. auto: the public one when the upstream is a private name (localhost, a container, a private
 *   address), else the upstream's
 * @param {string} [opts.errorPage] the HTML a person sees when the site does not answer, in place of the plain page
 * @param {(req) => boolean} [opts.isTrusted] whether the peer is a proxy of yours whose X-Forwarded-* headers are true
 */
export function createProxy(upstream, { maxBody = 0, publicUrl = "", upstreamHost = "auto", errorPage = "", isTrusted = () => false } = {}) {
  const base = new URL(readHttpUrl(upstream, "createProxy upstream (TOLLBOOTH_UPSTREAM)", "http://localhost:3000"));
  const pub = publicUrl ? new URL(readHttpUrl(publicUrl, "publicUrl (TOLLBOOTH_RESOURCE_BASE)")) : null;
  if (!["auto", "public", "upstream"].includes(upstreamHost)) throw new TypeError(`upstreamHost (TOLLBOOTH_UPSTREAM_HOST): "${String(upstreamHost).slice(0, 40)}" is not auto, public or upstream.`);
  if (typeof errorPage !== "string") throw new TypeError("errorPage is the text of an HTML page");
  const sendPublicHost = upstreamHost === "public" || (upstreamHost === "auto" && isPrivateName(base.hostname));
  const secure = base.protocol === "https:";
  const transport = secure ? https : http;
  const hostname = base.hostname.replace(/^\[|\]$/g, "");
  const keepAlive = new transport.Agent({ keepAlive: true });
  const target = { protocol: base.protocol, hostname, port: base.port || (secure ? 443 : 80), maxHeaderSize: MAX_HEADER_BYTES, ...(secure && !isIP(hostname) ? { servername: hostname } : {}) };

  // The address the visitor used, and whether its scheme is known for sure.
  const visitorOf = (req) => {
    const trusted = isTrusted(req);
    const first = (name) => (trusted ? String(req.headers[name] || "").split(",")[0].trim() : "");
    const said = first("x-forwarded-proto").toLowerCase();
    const known = pub ? pub.protocol.slice(0, -1) : (said === "http" || said === "https") ? said : req.socket?.encrypted ? "https" : "";
    return { trusted, host: pub ? pub.host : first("x-forwarded-host") || String(req.headers.host || ""), proto: known };
  };

  // The visitor's headers for the site: theirs, less what only a proxy may say.
  const requestHeaders = (req, visitor) => {
    const raw = grouped(req.rawHeaders || []);
    const drop = new Set([...HOP_BY_HOP, ...GATE_SIGNALS, ...(visitor.trusted ? [] : FORWARDING), "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", HOP_HEADER, "expect", "content-length", ...connectionNames(req.headers.connection)]);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (drop.has(k.toLowerCase()) || v === undefined) continue;
      // Sent more than once and joined by Node: sent more than once again.
      const lines = raw.get(k)?.values;
      headers[k] = lines && lines.length > 1 && k !== "cookie" && lines.join(", ") === v ? lines : v;
    }
    const before = visitor.trusted ? String(req.headers["x-forwarded-for"] || "").trim() : "";
    const peer = plainAddress(req.socket?.remoteAddress);
    headers.host = sendPublicHost && visitor.host ? visitor.host : base.host;
    headers["x-forwarded-for"] = before ? `${before}, ${peer}` : peer;
    headers["x-forwarded-proto"] = visitor.proto || "http";
    if (visitor.host) headers["x-forwarded-host"] = visitor.host;
    headers[HOP_HEADER] = [req.headers[HOP_HEADER], HOP_ID].filter(Boolean).join(", ");
    return headers;
  };
  const hops = (req) => String(req.headers[HOP_HEADER] || "").split(",").map((s) => s.trim()).filter(Boolean);
  const looped = (req) => { const h = hops(req); return h.includes(HOP_ID) || h.length >= 10; };
  // ONLY the path and query come from the (possibly hostile) request target;
  // a protocol-relative or absolute-form target cannot name another host.
  const pathOf = (req) => { const u = new URL(req.originalUrl || req.url || "/", base); return u.pathname + u.search; };
  const publicHeader = (k, v, visitor) => (k === "location" || k === "content-location" ? publicLocation(v, base, visitor) : k === "set-cookie" ? publicCookie(v, base, visitor) : v);

  const proxy = async (req, res) => {
    const copied = []; // the site's headers set on our answer
    let answered = false;
    const failWith = (status, message) => {
      if (res.headersSent) return void res.destroy();
      for (const key of copied) res.removeHeader(key);
      sendError(req, res, status, `tollbooth proxy failed: ${message}`, errorPage);
    };
    let path;
    try { path = pathOf(req); } catch { return failWith(400, "the address of this request cannot be read"); }
    if (looped(req)) {
      console.error("[agent402-tollbooth] ✖ a request came back to this gate: TOLLBOOTH_UPSTREAM leads to the gate itself. Point it at your site's own address.");
      return failWith(508, "this gate's upstream leads back to the gate");
    }
    const visitor = visitorOf(req);
    const headers = requestHeaders(req, visitor);
    const length = req.headers["content-length"];
    const chunked = req.headers["transfer-encoding"] !== undefined;
    const hasBody = chunked || Number(length) > 0;
    if (hasBody) closeAfterUpload(req);
    if (chunked) headers["transfer-encoding"] = "chunked";
    else if (length !== undefined) headers["content-length"] = length;
    else if (["POST", "PUT", "PATCH"].includes(req.method)) headers["content-length"] = "0";
    const tooLarge = () => { res.setHeader("Connection", "close"); failWith(413, `the request body is larger than this gate takes (${maxBody} bytes)`); };
    if (maxBody > 0 && Number(length) > maxBody) return tooLarge();
    if (hasBody && req.readableEnded) return failWith(500, "the request body was already read. Mount createProxy before any body parser");
    // A kept connection may be closed by the site just as it is used again.
    // That is only safe to repeat for a plain read, so nothing else uses one.
    const plainRead = !hasBody && ["GET", "HEAD", "OPTIONS"].includes(req.method);

    const send = (again) => {
      const up = transport.request({ ...target, method: req.method, path, headers, agent: plainRead ? keepAlive : false });
      let limit = null;
      const stopUpload = () => { if (hasBody) { req.unpipe(up); req.resume(); } };
      up.on("error", (e) => {
        clearTimeout(limit);
        if (answered) return;
        if (plainRead && !again && up.reusedSocket && ["ECONNRESET", "EPIPE"].includes(e.code)) return void send(true);
        answered = true;
        stopUpload();
        if (!res.destroyed) noteOrigin(req, e.code || e.message);
        if (e.code === "TOLLBOOTH_TOO_LARGE") return tooLarge();
        failWith(e.code === "TOLLBOOTH_NO_ANSWER" ? 504 : 502, "the site behind this gate did not answer");
      });
      if (hasBody) up.once("socket", readPastFailedWrite);
      up.on("finish", () => {
        if (answered) return;
        limit = setTimeout(() => up.destroy(Object.assign(new Error("no answer"), { code: "TOLLBOOTH_NO_ANSWER" })), ANSWER_LIMIT_MS);
        limit.unref?.();
      });
      up.on("response", (answer) => {
        clearTimeout(limit);
        answered = true;
        res.statusCode = answer.statusCode;
        if (answer.statusMessage) res.statusMessage = answer.statusMessage;
        const drop = new Set([...HOP_BY_HOP, ...connectionNames(answer.headers.connection)]);
        for (const [k, { name, values }] of grouped(answer.rawHeaders)) {
          if (drop.has(k)) continue;
          const v = values.map((x) => publicHeader(k, x, visitor));
          res.setHeader(name, v.length > 1 ? v : v[0]);
          copied.push(name);
        }
        let wrote = false;
        answer.once("data", () => { wrote = true; });
        answer.on("error", () => {
          if (res.headersSent) return void res.destroy();
          // Part of the answer is already in the payment layer's own buffer,
          // out of reach here: end it as it is.
          if (wrote) { for (const key of copied) res.removeHeader(key); res.statusCode = 502; res.statusMessage = ""; return void res.end(); }
          failWith(502, "the site behind this gate ended its answer early");
        });
        answer.on("end", stopUpload);
        // An event stream opens for the visitor before its first event.
        if (/^text\/event-stream/i.test(answer.headers["content-type"] || "")) res.flushHeaders?.();
        answer.pipe(res);
      });
      // A visitor who left ends the request to the site. An answer a payment
      // layer holds back (it has put its own `end` on the response) is read on.
      res.once("close", () => { if (!res.writableFinished && (res.headersSent || !Object.hasOwn(res, "end"))) up.destroy(); });
      if (!hasBody) return void up.end();
      let size = 0;
      if (maxBody > 0) req.on("data", (c) => { size += c.length; if (size > maxBody && !answered) up.destroy(Object.assign(new Error("too large"), { code: "TOLLBOOTH_TOO_LARGE" })); });
      req.once("close", () => { if (!req.complete) up.destroy(); });
      // An upload that stands still is dropped; one that is slow is not.
      const socket = req.socket;
      socket?.setTimeout?.(UPLOAD_IDLE_MS);
      req.once("end", () => socket?.setTimeout?.(0));
      req.pipe(up);
    };
    send(false);
    return undefined;
  };

  /**
   * A WebSocket (server.on("upgrade")). It is relayed only when the site
   * answers 101: any other answer is passed on as its status alone, never its
   * body, so asking for an upgrade is not a way to read a page past the gate.
   */
  proxy.upgrade = (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const refuse = (status) => { if (socket.writable) socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || ""}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    let path;
    try { path = pathOf(req); } catch { return refuse(400); }
    if (looped(req)) return refuse(508);
    const visitor = visitorOf(req);
    const headers = { ...requestHeaders(req, visitor), connection: "Upgrade", upgrade: "websocket" };
    const up = transport.request({ ...target, method: "GET", path, headers, agent: false });
    up.on("error", (e) => { noteOrigin(req, e.code || e.message); refuse(502); });
    up.on("response", (r) => { r.resume(); refuse(r.statusCode >= 400 ? r.statusCode : 400); });
    up.on("upgrade", (answer, site, first) => {
      const lines = [`HTTP/1.1 101 ${answer.statusMessage || "Switching Protocols"}`];
      for (let i = 0; i + 1 < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${publicHeader(answer.rawHeaders[i].toLowerCase(), answer.rawHeaders[i + 1], visitor)}`);
      const close = () => { socket.destroy(); site.destroy(); };
      for (const s of [socket, site]) { s.setTimeout(0); s.setNoDelay(true); s.setKeepAlive(true, 30_000); s.on("error", close); s.on("close", close); }
      socket.write(Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"));
      if (first?.length) socket.write(first);
      if (head?.length) site.write(head);
      site.pipe(socket);
      socket.pipe(site);
    });
    // The visitor left before the site answered.
    socket.once("close", () => up.destroy());
    up.end();
    return undefined;
  };
  proxy.sendsPublicHost = sendPublicHost;
  return proxy;
}

/** A request that asks for a WebSocket, and nothing else that says "Upgrade"
 *  (some clients offer h2c on every request; those are ordinary requests). */
export const isWebSocketRequest = (req) => req.method === "GET" && String(req.headers.upgrade || "").toLowerCase() === "websocket" && !!req.headers["sec-websocket-key"];

/** Whether this Node can tell the two apart (22.21, 24.9 or later). */
export const canRelayWebSockets = () => typeof http.createServer({ shouldUpgradeCallback: () => false }).shouldUpgradeCallback === "function";
