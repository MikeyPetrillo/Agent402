#!/usr/bin/env node
// Ambiguous request framing is refused, and never leaves a second request
// behind to be answered (HTTP request smuggling).
//
//   node scripts/test-request-framing.js      (boots its own server, port 0)
//
// HOW: a paid-mode server boots on the loopback and raw bytes are written to
// it over a TCP socket. Each hostile message hides a marker request (a path
// used once) where a lenient reader would find it. A preload inside the
// server reports every request the HTTP server hands to the app and every one
// the app answers, so "the marker was not answered" is read on both sides: no
// answer on the socket, and no such request in the server. A message whose
// head is ambiguous must be answered 400 and closed with nothing handed to
// the app. A message whose head is sound and whose chunked body is not may
// already have been handed over (and even answered) when the bad byte
// arrives, so there the connection must close with the marker unread. The
// parser itself accepts a Transfer-Encoding that lists another coding before
// chunked; the app refuses it (src/security-headers.js refuseTransferCodings),
// so there the marker may be read and must get the same refusal, never run.
// Chunks over HTTP/1.0 are read and answered, and the connection closes after
// that answer with nothing behind it run (RFC 9112 section 6.1).
//
// The same reading then covers answers sent before a body is read (the 402,
// 413, 415 and 404 paths): the unread body must be discarded as a body, and
// the next real request on the connection answered as itself.
//
// The suite fails against a lenient parser. To see it:
//   NODE_OPTIONS=--insecure-http-parser node scripts/test-request-framing.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import net from "node:net";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootPaidServer } from "./lib/paid-boot.js";
import { waitUntil } from "./lib/wait-until.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };

// ---- no start path turns the lenient parser on ----
const LENIENT = /insecure-?_?http-?_?parser/i;
{
  const skip = new Set(["node_modules", ".git", "data"]);
  const walk = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (skip.has(e.name) || e.isSymbolicLink() ? [] : e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
  const code = ["src", "worker", "workers", "services", "facilitator", "tollbooth", "mcp"].filter((d) => existsSync(join(ROOT, d))).flatMap(walk).filter((f) => /\.(m?js|cjs|ts|json|sh)$|Dockerfile/.test(f));
  const start = [
    "start.js", "package.json", "docker-entrypoint.sh",
    ...readdirSync(ROOT).filter((f) => /^Dockerfile/.test(f)),
    ...walk(".github/workflows"),
    ...(existsSync(join(ROOT, ".railway")) ? walk(".railway") : []),
  ];
  const holds = (files) => files.filter((f) => LENIENT.test(readFileSync(join(ROOT, f), "utf8")));
  ok(code.filter((f) => f.startsWith("src/")).length > 100 && holds(code).length === 0, `no server module turns on the lenient HTTP parser (${code.length} files read) ${holds(code).join(" ")}`);
  ok(start.includes("Dockerfile") && holds(start).length === 0, `no start command, Dockerfile or workflow passes the lenient parser flag (${start.length} files read) ${holds(start).join(" ")}`);
  ok(LENIENT.test("createServer({ insecureHTTPParser: true })") && LENIENT.test("node --insecure-http-parser start.js"), "control: the reader sees both spellings");
}

// ---- the server, reporting each request it hands to the app ----
const REPORTER = `import http from "node:http";
const emit = http.Server.prototype.emit;
const held = [];
process.on("message", (m) => { if (m === "release") for (const go of held.splice(0)) go(); });
http.Server.prototype.emit = function (name, req, ...rest) {
  if (["request", "checkContinue", "checkExpectation", "connect", "upgrade"].includes(name) && process.send) process.send({ framing: req.method + " " + req.url });
  return emit.call(this, name, req, ...rest);
};
const end = http.ServerResponse.prototype.end;
http.ServerResponse.prototype.end = function (...args) {
  // A call that runs for as long as the test says.
  if (this.req?.url.includes("slow=") && !this.released) { this.released = true; held.push(() => this.end(...args)); return this; }
  if (process.send) process.send({ answered: this.req?.method + " " + this.req?.url, status: this.statusCode });
  return end.apply(this, args);
};`;
const srv = await bootPaidServer({ label: "framing", ipc: true, args: ["--import", `data:text/javascript,${encodeURIComponent(REPORTER)}`] });
const handed = [], answered = [], ran = new Set(); // ran: answered with anything but a refusal
srv.child.on("message", (m) => { if (m?.framing) handed.push(m.framing); if (m?.answered) { answered.push(m.answered); if (m.status !== 400) ran.add(m.answered); } });

/** Read whole HTTP answers off a byte stream: [{ status, body }]. */
function answersOf(buf) {
  const out = [];
  let at = 0;
  for (;;) {
    const end = buf.indexOf("\r\n\r\n", at, "latin1");
    if (end < 0) break;
    const head = buf.toString("latin1", at, end);
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
    if (!status) { out.push({ status: NaN, head, body: "" }); break; }
    at = end + 4;
    const len = /\r\ncontent-length: *(\d+)/i.exec(head);
    let body = "";
    if (status < 200 || status === 204 || status === 304) { /* no body */ }
    else if (len) { body = buf.toString("latin1", at, at + Number(len[1])); at += Number(len[1]); }
    else if (/\r\ntransfer-encoding: *chunked/i.test(head)) {
      for (;;) {
        const eol = buf.indexOf("\r\n", at, "latin1");
        if (eol < 0) return out;
        const n = parseInt(buf.toString("latin1", at, eol), 16);
        body += buf.toString("latin1", eol + 2, eol + 2 + n);
        at = eol + 2 + n + 2;
        if (!n) break;
      }
    }
    if (at > buf.length) break; // not all here yet
    if (status >= 200) out.push({ status, head, body });
  }
  return out;
}

const WAIT_MS = 5000;
const PAUSE = Symbol("pause");
/**
 * Write `parts` in order and read until the server closes or `want` answers
 * came. A number part waits for that many answers before the next is written;
 * PAUSE lets the server read what it has.
 */
function raw(parts, { want = Infinity } = {}) {
  return new Promise((resolve) => {
    let got = Buffer.alloc(0), closed = false, over = false, pausing = false;
    const s = net.connect(srv.port, "127.0.0.1");
    const finish = () => { if (over) return; over = true; clearTimeout(t); s.destroy(); resolve({ answers: answersOf(got), closed, text: got.toString("latin1") }); };
    const t = setTimeout(finish, WAIT_MS);
    const queue = [...parts];
    const pump = () => {
      while (queue.length && !closed) {
        if (queue[0] === PAUSE) { if (!pausing) { pausing = true; setTimeout(() => { queue.shift(); pausing = false; pump(); }, 100); } return; }
        if (typeof queue[0] === "number") { if (answersOf(got).length < queue[0]) return; queue.shift(); continue; }
        s.write(queue.shift(), "latin1");
      }
      if (!queue.length && answersOf(got).length >= want) finish();
    };
    s.on("connect", pump);
    s.on("data", (d) => { got = Buffer.concat([got, d]); pump(); });
    s.on("error", () => { /* a reset is a close */ });
    s.on("close", () => { closed = true; finish(); });
  });
}

let serial = 0;
const markers = [];
/** A complete second request on a path of its own. */
const marker = () => { const path = `/health?marker=${++serial}`; markers.push(path); return { path, bytes: `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n` }; };
/** Wait until everything the server has read so far is reported. */
async function fence() {
  const path = `/health?fence=${++serial}`;
  await raw([`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`], { want: 1 });
  await waitUntil(() => answered.includes(`GET ${path}`), { stepMs: 20 });
  return handed.includes(`GET ${path}`) && answered.includes(`GET ${path}`);
}

const ROUTES = [
  { name: "paid tool route", path: "/api/extract", type: "application/json" },
  { name: "raw upload route", path: "/v1/audio/transcriptions", type: "multipart/form-data; boundary=b" },
  { name: "/health", path: "/health", type: "application/json" },
];

// Each case: the framing header lines and the body, given the marker's bytes.
const hex = (s) => s.length.toString(16);
const chunked = (s) => `${hex(s)}\r\n${s}\r\n0\r\n\r\n`;
const TE = "Transfer-Encoding: chunked\r\n";
const HEAD_CASES = [
  // The marker follows the last chunk: a reader of Transfer-Encoding alone answers it.
  ["Content-Length then Transfer-Encoding", (m) => [`Content-Length: ${5 + m.length}\r\n${TE}`, `0\r\n\r\n${m}`]],
  ["Transfer-Encoding then Content-Length", (m) => [`${TE}Content-Length: ${5 + m.length}\r\n`, `0\r\n\r\n${m}`]],
  // The marker is inside a chunk: a reader of Content-Length alone answers it.
  ["Transfer-Encoding with a short Content-Length", (m) => [`${TE}Content-Length: ${hex(m).length + 2}\r\n`, chunked(m)]],
  ["two differing Content-Length headers, 0 last", (m) => [`Content-Length: ${m.length}\r\nContent-Length: 0\r\n`, m]],
  ["two differing Content-Length headers, 0 first", (m) => [`Content-Length: 0\r\nContent-Length: ${m.length}\r\n`, m]],
  ["the same Content-Length twice", (m) => [`Content-Length: 0\r\nContent-Length: 0\r\n`, m]],
  ["a Content-Length list", (m) => [`Content-Length: 0, ${m.length}\r\n`, m]],
  ["a Content-Length with a plus sign", (m) => [`Content-Length: +0\r\n`, m]],
  ["a negative Content-Length", (m) => [`Content-Length: -1\r\n`, m]],
  ["a hexadecimal Content-Length", (m) => [`Content-Length: 0x0\r\n`, m]],
  ["a Content-Length with a space inside", (m) => [`Content-Length: 0 0\r\n`, m]],
  ["a decimal-point Content-Length", (m) => [`Content-Length: 0.0\r\n`, m]],
  ["a Content-Length that is not a number", (m) => [`Content-Length: none\r\n`, m]],
  ["an empty Content-Length", (m) => [`Content-Length: \r\n`, m]],
  ["a Content-Length past 64 bits", (m) => [`Content-Length: 18446744073709551616\r\n`, m]],
  ["a space before the Content-Length colon", (m) => [`Content-Length : 0\r\n`, m]],
  ["a space before the Transfer-Encoding colon", (m) => [`Transfer-Encoding : chunked\r\n`, `0\r\n\r\n${m}`]],
  ["a tab before the Transfer-Encoding colon", (m) => [`Transfer-Encoding\t: chunked\r\n`, `0\r\n\r\n${m}`]],
  ["an unknown transfer coding", (m) => [`Transfer-Encoding: xchunked\r\n`, `0\r\n\r\n${m}`]],
  ["the identity transfer coding", (m) => [`Transfer-Encoding: identity\r\n`, m]],
  ["chunked not last", (m) => [`Transfer-Encoding: chunked, gzip\r\n`, `0\r\n\r\n${m}`]],
  ["a quoted chunked", (m) => [`Transfer-Encoding: "chunked"\r\n`, `0\r\n\r\n${m}`]],
  ["a vertical tab before chunked", (m) => [`Transfer-Encoding: \x0bchunked\r\n`, `0\r\n\r\n${m}`]],
  ["two Transfer-Encoding headers, the last not chunked", (m) => [`${TE}Transfer-Encoding: identity\r\n`, `0\r\n\r\n${m}`]],
  ["two Transfer-Encoding headers, both chunked", (m) => [`${TE}${TE}`, `0\r\n\r\n${m}`]],
  ["chunked twice", (m) => [`Transfer-Encoding: chunked, chunked\r\n`, `0\r\n\r\n${m}`]],
  ["an empty Transfer-Encoding", (m) => [`Transfer-Encoding: \r\n`, m]],
  ["a bare LF after a header", (m) => [`X-A: b\nContent-Length: 0\r\n`, m]],
  ["a bare CR inside a header value", (m) => [`X-A: b\rContent-Length: 0\r\n`, m]],
  ["a NUL inside a header value", (m) => [`X-A: b\0c\r\nContent-Length: 0\r\n`, m]],
  ["a folded header line", (m) => [`X-A: b\r\n c\r\nContent-Length: 0\r\n`, m]],
  ["a folded Transfer-Encoding", (m) => [`Transfer-Encoding:\r\n chunked\r\n`, `0\r\n\r\n${m}`]],
  ["a header name with a space", (m) => [`X A: b\r\nContent-Length: 0\r\n`, m]],
  ["a header name with a control character", (m) => [`X\x01A: b\r\nContent-Length: 0\r\n`, m]],
  ["a header name with a parenthesis", (m) => [`X(A): b\r\nContent-Length: 0\r\n`, m]],
  ["a header line with no colon", (m) => [`XA\r\nContent-Length: 0\r\n`, m]],
  ["an empty header name", (m) => [`: b\r\nContent-Length: 0\r\n`, m]],
];
// The parser accepts these (chunked is last) and the app refuses them.
const CODING_CASES = [
  ["an unknown coding before chunked", (m) => [`Transfer-Encoding: x, chunked\r\n`, `0\r\n\r\n${m}`]],
  ["a compression coding before chunked", (m) => [`Transfer-Encoding: gzip, chunked\r\n`, `0\r\n\r\n${m}`]],
  ["two Transfer-Encoding headers, the first unknown", (m) => [`Transfer-Encoding: x\r\n${TE}`, `0\r\n\r\n${m}`]],
  ["two Transfer-Encoding headers, the first identity", (m) => [`Transfer-Encoding: identity\r\n${TE}`, `0\r\n\r\n${m}`]],
  ["an empty coding before chunked", (m) => [`Transfer-Encoding: , chunked\r\n`, `0\r\n\r\n${m}`]],
  ["a coding with a parameter before chunked", (m) => [`Transfer-Encoding: x;a="b, c", chunked\r\n`, `0\r\n\r\n${m}`]],
];
// Refused by the app too (refuseRepeatedHost): the framing is sound, so what
// follows is a real second request, and it must not run once the connection
// it came on is refused.
CODING_CASES.push(
  ["a repeated Host header", (m) => [`Host: other.example\r\nContent-Length: 0\r\n`, m]],
  // The parser answers an unknown expectation itself, with no middleware run.
  ["an unknown expectation with an unknown coding before chunked", (m) => [`Expect: x\r\nTransfer-Encoding: x, chunked\r\n`, `0\r\n\r\n${m}`]],
  ["an unknown expectation with a repeated Host header", (m) => [`Expect: x\r\nHost: other.example\r\nContent-Length: 0\r\n`, m]],
  ["a repeated Host header with a body", (m) => [`HOST: localhost\r\nContent-Length: 2\r\n`, `{}${m}`]],
);
const BODY_CASES = [
  ["a chunk size that is not hexadecimal", (m) => `zz\r\n${m}`],
  ["a chunk size with a 0x prefix", (m) => `0x0\r\n\r\n${m}`],
  ["a negative chunk size", (m) => `-1\r\n\r\n${m}`],
  ["a chunk size past 64 bits", (m) => `10000000000000000\r\n\r\n${m}`],
  ["an empty chunk size line", (m) => `\r\n\r\n${m}`],
  ["a space after the chunk size", (m) => `0 \r\n\r\n${m}`],
  ["a chunk longer than its size", (m) => `1\r\nab\r\n0\r\n\r\n${m}`],
  ["a bare LF after the chunk size", (m) => `0\n\r\n${m}`],
  ["a bare LF after chunk data", (m) => `1\r\na\n0\r\n\r\n${m}`],
  ["bare LF line endings throughout", (m) => `1\na\n0\n\n${m}`],
  ["a bare LF inside a chunk extension", (m) => `0;a\nb\r\n\r\n${m}`],
  ["a bare CR inside a chunk extension", (m) => `0;a\rb\r\n\r\n${m}`],
  ["a control character in a chunk extension", (m) => `0;\x01\r\n\r\n${m}`],
  ["chunk extensions past 16 KB", (m) => `1;${"a".repeat(20_000)}\r\na\r\n0\r\n\r\n${m}`],
  ["a trailer name with a space", (m) => `0\r\nX A: b\r\n\r\n${m}`],
];

const summary = (r) => `[${r.answers.map((a) => a.status).join(",") || "no answer"}${r.closed ? ", closed" : ", left open"}]`;
const checks = [];
try {
  for (const route of ROUTES) {
    const head = (lines, version = "1.1", eol = "\r\n") => `POST ${route.path} HTTP/${version}${eol}Host: localhost${eol}Content-Type: ${route.type}${eol}${lines}${eol}`;
    await Promise.all([
      ...HEAD_CASES.map(async ([what, make]) => {
        const m = marker();
        const [lines, body] = make(m.bytes);
        checks.push({ route, what, m, kind: "head", r: await raw([head(lines) + body]) });
      }),
      ...CODING_CASES.map(async ([what, make]) => {
        const m = marker();
        const [lines, body] = make(m.bytes);
        checks.push({ route, what, m, kind: "coding", r: await raw([head(lines) + body]) });
      }),
      (async () => { const m = marker(); checks.push({ route, what: "bare LF line endings", m, kind: "head", r: await raw([head("Content-Length: 0\n", "1.1", "\n") + m.bytes]) }); })(),
      ...["", "Connection: keep-alive\r\n"].map(async (keep) => { const m = marker(); checks.push({ route, what: `chunked over HTTP/1.0${keep && ", asking to keep the connection,"}`, m, kind: keep ? "served" : "ended", r: await raw([`${head(keep + TE, "1.0")}0\r\n\r\n${m.bytes}`]) }); }),
      ...BODY_CASES.map(async ([what, make]) => { const m = marker(); checks.push({ route, what, m, kind: "body", r: await raw([head(TE) + make(m.bytes)]) }); }),
    ]);
  }
  ok(await fence(), "the server reports the requests it reads");
  for (const { route, what, m, kind, r } of checks) {
    const [first, ...later] = r.answers;
    if (kind === "ended") {
      // HTTP/1.0 with no keep-alive ends the connection by itself: the parser
      // refuses any byte behind it (served alone, it is answered: below).
      ok(r.closed && r.answers.length === 1 && !handed.includes(`GET ${m.path}`), `${route.name}: ${what} with bytes behind it is closed, the marker unread ${summary(r)}`);
      continue;
    }
    if (kind === "served") {
      ok(first && first.status !== 400 && /\r\nconnection: close/i.test(first.head) && later.length === 0 && r.closed && !ran.has(`GET ${m.path}`), `${route.name}: ${what} is answered, then closed, the marker not run ${summary(r)}`);
      continue;
    }
    const unread = !ran.has(`GET ${m.path}`) && (kind === "coding" || !handed.includes(`GET ${m.path}`));
    const refused = kind === "body" ? true : first?.status === 400;
    // A route that answered before the bad byte came is followed at most by
    // the parser's own refusal, which closes.
    const parserOnly = later.length === 0 || (kind === "body" && later.length === 1 && [400, 413].includes(later[0].status) && /"errorCode":"invalid_input"/.test(later[0].body));
    ok(refused && r.closed && parserOnly && unread, `${route.name}: ${what} is refused and closed, the marker not answered ${summary(r)}${unread ? "" : " MARKER REACHED THE APP"}`);
  }

  // ---- answers to a request whose body is refused or left unread ----
  // The body is copies of the marker. Half is sent, the answer is read (or, on
  // a route that answers only once the body is in, a pause is left), then the
  // rest and a real request: the rest must still be read as this request's
  // body, and the real request answered as itself. After an upgrade request
  // the parser drops whatever came in the same read as the end of its body, so
  // there the real request may go unanswered; the marker must stay unread.
  const early = async ({ what, status, path, type = "application/json", method = "POST", lines = "", size = 300_000, drains = false, upgrade = false, chunks }) => {
    const m = marker();
    const body = `\r\n\r\n${m.bytes.repeat(Math.ceil(size / m.bytes.length))}`;
    const wire = chunks ? chunked(body) : body;
    const half = Math.floor(wire.length / 2);
    const head = `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${type}\r\n${lines}${chunks ? TE : `Content-Length: ${body.length}\r\n`}\r\n`;
    const follow = `/health?follow=${++serial}`;
    const next = `GET ${follow} HTTP/1.1\r\nHost: localhost\r\n\r\n`;
    const last = upgrade ? [PAUSE, next, PAUSE] : [next];
    const want = upgrade ? 1 : 2;
    const split = await raw([head + wire.slice(0, half), drains ? PAUSE : 1, wire.slice(half), ...last], { want });
    const whole = await raw(upgrade ? [head + wire, ...last] : [head + wire + next], { want });
    return { upgrade, what: `${what}, ${chunks ? "chunked" : "Content-Length"}`, status, m, follow, split, whole };
  };
  const forged = "Authorization: Bearer a402_AAAAAAAAAAAAAAAA\r\n";
  const upload = { path: "/v1/audio/transcriptions", type: "multipart/form-data; boundary=b" };
  const EARLY = [
    { what: "the 402 of an unpaid upload whose body is left unread", status: 402, ...upload },
    { what: "the 402 of an unpaid image edit whose body is left unread", status: 402, path: "/v1/images/edits" },
    { what: "the 413 of a body over the global limit", status: 413, path: "/api/extract", drains: true },
    { what: "the 415 of a compressed upload", status: 415, ...upload, lines: `Content-Encoding: gzip\r\n` },
    { what: "the 404 of an operator route", status: 404, path: "/__operator/seller-verification" },
    { what: "a GET that carries a body", status: 200, path: "/health", method: "GET", type: "text/plain", size: 50_000, drains: true },
    { what: "the 402 of an upload that expects 100-continue", status: 402, ...upload, lines: "Expect: 100-continue\r\n" },
    { what: "the 417 of an unknown expectation", status: 417, path: "/api/extract", lines: "Expect: x\r\n" },
    { what: "an upgrade request that carries a body", status: 200, path: "/health", method: "GET", type: "text/plain", size: 50_000, drains: true, upgrade: true, lines: "Connection: Upgrade\r\nUpgrade: websocket\r\n" },
  ];
  const results = await Promise.all(EARLY.flatMap((c) => [early({ ...c, chunks: false }), early({ ...c, chunks: true })]));
  // Over the upload route's own 26 MB limit, with a forged credential.
  results.push(await early({ what: "the 413 of an upload over its route's limit", status: 413, ...upload, lines: forged, size: 26 * 1024 * 1024 + 1000, drains: true }));
  ok(await fence(), "the server reports the requests it reads after the early answers");
  for (const { upgrade, what, status, m, split, whole } of results) {
    const unread = !handed.includes(`GET ${m.path}`);
    for (const [how, r] of [["the body sent in two parts", split], ["sent whole", whole]]) {
      const [a, b] = r.answers;
      ok(unread && a?.status === status && (b ? r.answers.length === 2 && b.status === 200 : upgrade), `${what}, ${how}: the body is discarded${upgrade ? "" : " and the next request answered"} ${summary(r)}${unread ? "" : " MARKER REACHED THE APP"}`);
    }
  }
  {
    const m = marker();
    const r = await raw([`CONNECT localhost:80 HTTP/1.1\r\nHost: localhost\r\n\r\n${m.bytes}`]);
    await fence();
    ok(r.closed && r.answers.length === 0 && !handed.includes(`GET ${m.path}`), `CONNECT is closed and what follows it unread ${summary(r)}`);
  }

  // ---- a flood behind a refusal is not taken in ----
  // While an earlier call on the connection runs, every later request waits its
  // turn in memory. Node stops reading once enough answers wait, so each later
  // request on a refused connection must have one: with none, the server reads
  // for as long as the sender sends.
  const FLOOD = 20_000;
  const flood = async (what, bad) => {
    const id = ++serial, slow = `/health?slow=${id}`, path = `/health?flood=${id}`;
    const one = `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`;
    const answer = raw([`GET ${slow} HTTP/1.1\r\nHost: localhost\r\n\r\n`, PAUSE, bad, one.repeat(FLOOD)]);
    const taken = () => handed.filter((h) => h === `GET ${path}`).length;
    // Until the count stands still.
    let last = -1, same = 0;
    await waitUntil(() => { const n = taken(); same = n === last && n > 0 ? same + 1 : 0; last = n; return same >= 5; }, { stepMs: 100, deadlineMs: 20_000 });
    const n = taken();
    srv.child.send("release");
    const r = await answer;
    ok(n > 0 && n < FLOOD / 4, `${what}, then ${FLOOD} requests behind a running call: the server stops reading (${n} taken in)`);
    ok(r.answers[0]?.status === 200 && r.closed && !ran.has(`GET ${path}`), `${what}: the running call still gets its 200 and none of the flood is run ${summary(r)}`);
  };
  await flood("a refused coding", `POST /health HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: x, chunked\r\n\r\n0\r\n\r\n`);
  await flood("a repeated Host", `GET /health HTTP/1.1\r\nHost: localhost\r\nHost: other.example\r\n\r\n`);
  await flood("a refused expectation", `POST /health HTTP/1.1\r\nHost: localhost\r\nExpect: x\r\nTransfer-Encoding: x, chunked\r\n\r\n0\r\n\r\n`);
  await flood("chunks over HTTP/1.0", `POST /health HTTP/1.0\r\nConnection: keep-alive\r\n${TE}\r\n0\r\n\r\n`);

  // ---- a paid call behind a refused request is refused, so never charged ----
  {
    const path = `/api/extract?paid=${++serial}`;
    const r = await raw([`GET /health HTTP/1.1\r\nHost: localhost\r\nHost: b.example\r\n\r\nPOST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nPayment-Signature: e30=\r\nContent-Length: 2\r\n\r\n{}`]);
    await fence();
    ok(answered.includes(`POST ${path}`) && !ran.has(`POST ${path}`) && r.closed && r.answers.length === 1, `a paid call sent behind a refused request gets the refusal in the app, not its route ${summary(r)}`);
  }
  // A buyer whose connection reaches us through an HTTP/1.0 hop is served.
  {
    const body = JSON.stringify({ q: "convert a pdf to markdown", limit: 2 });
    const r = await raw([`POST /api/find HTTP/1.0\r\nHost: localhost\r\nContent-Type: application/json\r\n${TE}\r\n${chunked(body)}`]);
    ok(r.answers.length === 1 && r.answers[0].status === 200 && r.answers[0].body.includes("markdown") && r.closed, `a chunked search over HTTP/1.0 has its body read and its answer sent whole ${summary(r)}`);
  }

  // ---- controls: ordinary requests still work ----
  {
    const get = (p) => `GET ${p} HTTP/1.1\r\nHost: localhost\r\n\r\n`;
    const r = await raw([get("/health?a=1") + get("/api/no-such-tool") + get("/health?a=2")], { want: 3 });
    ok(r.answers.map((a) => a.status).join() === "200,404,200" && !r.closed, `control: three pipelined requests are answered in order ${summary(r)}`);
    const body = JSON.stringify({ q: "convert a pdf to markdown", limit: 2 });
    const post = (lines, wire) => `POST /api/find HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n${lines}\r\n${wire}`;
    const half = body.length >> 1;
    const forms = {
      "a Content-Length POST": post(`Content-Length: ${body.length}\r\n`, body),
      "a chunked POST": post(TE, chunked(body)),
      "a chunked POST named in capitals": post("Transfer-Encoding: CHUNKED\r\n", chunked(body)),
      "a chunked POST in two chunks, with an extension and a trailer": post(TE, `${half.toString(16)};a=b\r\n${body.slice(0, half)}\r\n${hex(body.slice(half))}\r\n${body.slice(half)}\r\n0\r\nX-Sum: 1\r\n\r\n`),
    };
    for (const [what, bytes] of Object.entries(forms)) {
      const p = await raw([bytes + get("/health?a=3")], { want: 2 });
      ok(p.answers.map((a) => a.status).join() === "200,200" && p.answers[0].body.includes("markdown") && !p.closed, `control: ${what} is read and the request after it answered ${summary(p)}`);
    }
    const paid = await raw([`POST /api/extract HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n${TE}\r\n${chunked('{"url":"https://example.com"}')}${get("/health?a=4")}`], { want: 2 });
    ok(paid.answers.map((a) => a.status).join() === "402,200", `control: a chunked call to a paid route gets its 402 ${summary(paid)}`);
  }
} finally {
  await srv.stop();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
