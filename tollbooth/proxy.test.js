// The bundled proxy in front of an ordinary site: the site behaves for a person
// exactly as it does without the gate. Runs the real CLI (node index.js) in
// front of a small site with sign-in, forced https, uploads, ranges,
// compression, event streams and WebSockets, and compares each answer with the
// site's own.
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { publicLocation, publicCookie, isPrivateName } from "./forwarding.js";
import { canRelayWebSockets, isWebSocketRequest } from "./proxy.js";
import { readTrustProxy } from "./settings.js";

let passed = 0;
const ok = (cond, msg) => { if (!cond) { console.error(`FAIL: ${msg}`); process.exit(1); } passed++; };
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const INDEX = fileURLToPath(new URL("./index.js", import.meta.url));
const wsAccept = (key) => createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");

// ---- The site ----
const PAGE = "<h1>The article</h1>".repeat(500);
const FILE = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
let seen = null; // the last request's headers, as the site got them
let conns = 0;
const site = http.createServer((q, s) => {
  seen = q;
  const path = q.url.split("?")[0];
  const proto = q.headers["x-forwarded-proto"];
  if (path === "/force") { if (proto !== "https") { s.writeHead(301, { location: `https://${q.headers.host}${q.url}` }); return s.end(); } return s.end("secure page"); }
  if (path === "/login" && q.method === "POST") {
    const parts = [];
    q.on("data", (c) => parts.push(c)).on("end", () => {
      // What common frameworks check: the form was sent from this same site.
      if (q.headers.origin && new URL(q.headers.origin).host !== q.headers.host) { s.writeHead(403); return s.end("cross-site"); }
      s.writeHead(303, [["Set-Cookie", "session=abc; Path=/; HttpOnly"], ["Set-Cookie", "csrf=xyz; Path=/"], ["Set-Cookie", "theme=dark; Domain=localhost"], ["Location", `http://${q.headers.host}/account`]].flat());
      s.end();
    });
    return;
  }
  if (path === "/account") return s.end(/session=abc/.test(q.headers.cookie || "") ? "hello" : "signed out");
  if (path === "/up") { let n = 0; const h = createHash("sha256"); q.on("data", (c) => { n += c.length; h.update(c); }).on("end", () => s.end(JSON.stringify({ n, sha: h.digest("hex"), length: q.headers["content-length"] ?? null, te: q.headers["transfer-encoding"] ?? null, expect: q.headers.expect ?? null }))); return; }
  if (path === "/dies") { q.once("data", () => q.socket.destroy()); return undefined; }
  if (path === "/early") { s.writeHead(403, { connection: "close" }); return s.end("no uploads here"); }
  if (path === "/gzip") { const body = zlib.gzipSync(PAGE); s.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip", "content-length": body.length, vary: "Accept-Encoding", etag: '"abc"' }); return s.end(q.method === "HEAD" ? undefined : body); }
  if (path === "/file") {
    const m = /^bytes=(\d+)-(\d*)$/.exec(q.headers.range || "");
    if (!m) { s.writeHead(200, { "accept-ranges": "bytes", "content-length": FILE.length }); return s.end(q.method === "HEAD" ? undefined : FILE); }
    const from = Number(m[1]), to = m[2] ? Number(m[2]) : FILE.length - 1;
    s.writeHead(206, { "accept-ranges": "bytes", "content-range": `bytes ${from}-${to}/${FILE.length}`, "content-length": to - from + 1 });
    return s.end(FILE.subarray(from, to + 1));
  }
  if (path === "/multi") { s.writeHead(200, ["Link", "<a>; rel=preload", "Link", "<b>; rel=preload", "WWW-Authenticate", "Basic realm=a", "WWW-Authenticate", "Bearer", "X-CaSe", "Kept", "Content-Disposition", Buffer.from('attachment; filename="café.pdf"').toString("latin1"), "Content-Length", "1"]); return s.end("x"); }
  if (path === "/304") { s.writeHead(304, { etag: '"abc"' }); return s.end(); }
  if (path === "/204") { s.writeHead(204); return s.end(); }
  if (path === "/teapot") { s.writeHead(418, "Short And Stout", { "content-length": 0 }); return s.end(); }
  if (path === "/events") { s.writeHead(200, { "content-type": "text/event-stream" }); s.flushHeaders(); setTimeout(() => s.write("data: 1\n\n"), 300); return; }
  if (path === "/drop") { conns++; return q.socket.destroy(); }
  s.setHeader("content-length", 2); s.end(q.method === "HEAD" ? undefined : "ok");
});
site.on("upgrade", (q, socket, head) => {
  seen = q;
  if (q.url === "/private-ws") { socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 11\r\n\r\nPAGE SECRET"); return; }
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(q.headers["sec-websocket-key"])}\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n\r\n`);
  // Echo each unfragmented frame, unmasked.
  let buf = head;
  const read = () => {
    while (buf.length >= 6) {
      let len = buf[1] & 127, at = 2;
      if (len === 126) { len = buf.readUInt16BE(2); at = 4; }
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4), data = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]));
      const op = buf[0] & 15;
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return socket.end(Buffer.from([0x88, 0]));
      socket.write(Buffer.concat([len < 126 ? Buffer.from([0x80 | op, len]) : Buffer.from([0x80 | op, 126, len >> 8, len & 255]), data]));
    }
  };
  socket.on("data", (c) => { buf = Buffer.concat([buf, c]); read(); });
  socket.on("error", () => {});
  read();
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const SITE = site.address().port;

// ---- The gate ----
const running = [];
function gate(env = {}, upstreamPort = SITE) {
  const child = spawn(process.execPath, [INDEX], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: "0", TOLLBOOTH_UPSTREAM: `http://localhost:${upstreamPort}`, TOLLBOOTH_SECRET: "proxy-test-secret-0123456789", TOLLBOOTH_REPLAY_STORE: "memory", ...env },
  });
  running.push(child);
  const g = { child, out: "" };
  return new Promise((resolve) => {
    const read = (c) => { g.out += c; const m = /listening on :(\d+)/.exec(g.out); if (m && /proxying/.test(g.out)) { g.port = Number(m[1]); resolve(g); } };
    child.stdout.on("data", read); child.stderr.on("data", read);
    child.once("exit", (code) => { g.code = code; resolve(g); });
  });
}
process.on("exit", () => { for (const c of running) c.kill("SIGKILL"); });

/** One request; the answer as raw headers and bytes. */
function ask(port, path, { method = "GET", headers = {}, body, host = "shop.example", agent = false } = {}) {
  return new Promise((resolve, reject) => {
    const q = http.request({ host: "127.0.0.1", port, path, method, agent, headers: { host, "user-agent": BROWSER, ...headers } }, (r) => {
      const parts = [];
      r.on("data", (c) => parts.push(c)).on("end", () => resolve({ status: r.statusCode, message: r.statusMessage, raw: r.rawHeaders, headers: r.headers, body: Buffer.concat(parts) })).on("error", reject);
    });
    q.setTimeout(20_000, () => q.destroy(new Error(`no answer to ${method} ${path}`)));
    q.on("error", reject);
    if (body && typeof body.pipe === "function") body.pipe(q); else q.end(body);
  });
}
/** Header lines in order, without the ones each connection sets for itself. */
const lines = (r) => { const out = []; for (let i = 0; i < r.raw.length; i += 2) if (!/^(date|connection|keep-alive|transfer-encoding)$/i.test(r.raw[i])) out.push(`${r.raw[i]}: ${r.raw[i + 1]}`); return out.sort().join("\n"); };

try {
  const g = await gate({ TOLLBOOTH_RESOURCE_BASE: "https://shop.example" });
  ok(g.port, `the gate starts (${g.out})`);

  // Every answer is the one the site gives without the gate.
  const asked = [
    ["/"], ["/", { method: "HEAD" }], ["/gzip", { headers: { "accept-encoding": "gzip" } }], ["/gzip", { method: "HEAD" }],
    ["/file"], ["/file", { method: "HEAD" }], ["/file", { headers: { range: "bytes=100-199" } }], ["/file", { headers: { range: "bytes=3990-" } }],
    ["/multi"], ["/304"], ["/204"], ["/teapot"], ["/", { method: "OPTIONS" }], ["/", { method: "DELETE" }], ["/account", { headers: { cookie: "theme=dark; session=abc" } }],
  ];
  for (const [path, opts] of asked) {
    const direct = await ask(SITE, path, opts), through = await ask(g.port, path, opts);
    const what = `${opts?.method || "GET"} ${path}${opts?.headers?.range ? ` ${opts.headers.range}` : ""}`;
    ok(through.status === direct.status && through.message === direct.message, `${what}: status ${direct.status} (${through.status} ${through.message})`);
    ok(lines(through) === lines(direct), `${what}: the same header lines\n--- site\n${lines(direct)}\n--- gate\n${lines(through)}`);
    ok(through.body.equals(direct.body), `${what}: the same bytes`);
  }
  ok(zlib.gunzipSync((await ask(g.port, "/gzip")).body).toString() === PAGE, "a compressed page stays compressed and whole");

  // Sign-in: every cookie, the redirect on the public address, the site told the visitor's host.
  const login = await ask(g.port, "/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://shop.example" }, body: "user=a&pass=b" });
  ok(login.status === 303 && login.headers["set-cookie"]?.length === 3, `sign-in sets all three cookies (${login.status} ${JSON.stringify(login.headers["set-cookie"])})`);
  ok(login.headers["set-cookie"][2] === "theme=dark", "a cookie's Domain that names the upstream is dropped, so the browser keeps the cookie");
  ok(login.headers.location === "https://shop.example/account", `a redirect after sign-in stays on the public https address (${login.headers.location})`);
  ok(seen.headers.host === "shop.example", "a site on a private name is sent the public Host");

  // https: the site is told, so it does not redirect for ever.
  const forced = await ask(g.port, "/force?x=1");
  ok(forced.status === 200 && forced.body.toString() === "secure page", `a site that forces https serves the page (${forced.status} ${forced.headers.location})`);
  // What a visitor claims about itself is replaced.
  await ask(g.port, "/", { host: "evil.example", headers: { "x-forwarded-proto": "http", "x-forwarded-host": "evil.example", "x-forwarded-for": "1.2.3.4", "x-real-ip": "1.2.3.4", forwarded: "for=1.2.3.4", "x-tollbooth-paid": "x402", connection: "x-secret, close", "x-secret": "1" } });
  const h = seen.headers;
  ok(h["x-forwarded-proto"] === "https" && h["x-forwarded-host"] === "shop.example" && h.host === "shop.example", `forged scheme and host are replaced (${h["x-forwarded-proto"]} ${h["x-forwarded-host"]})`);
  ok(h["x-forwarded-for"] === "127.0.0.1" && !h["x-real-ip"] && !h.forwarded && !h["x-tollbooth-paid"], `forged addresses are gone (${h["x-forwarded-for"]})`);
  ok(!h["x-secret"], "a header the Connection header names goes no further");
  // A header sent twice arrives twice.
  await new Promise((resolve, reject) => { const q = http.request({ host: "127.0.0.1", port: g.port, path: "/", headers: ["Host", "shop.example", "User-Agent", BROWSER, "X-Tag", "one", "X-Tag", "two"] }, (r) => { r.resume(); r.on("end", resolve); }); q.on("error", reject); q.end(); });
  ok(seen.rawHeaders.filter((x) => x.toLowerCase() === "x-tag").length === 2, "a request header sent twice arrives twice");

  // Uploads: any size, streamed, with the length the client gave.
  const big = Buffer.alloc(24 * 1024 * 1024, 7), sha = createHash("sha256").update(big).digest("hex");
  const up = await ask(g.port, "/up", { method: "POST", headers: { "content-length": big.length }, body: big });
  const got = JSON.parse(up.body);
  ok(up.status === 200 && got.n === big.length && got.sha === sha && got.length === String(big.length), `a 24 MB upload arrives whole (${up.status} ${up.body})`);
  const chunk = JSON.parse((await ask(g.port, "/up", { method: "PUT", headers: { "transfer-encoding": "chunked" }, body: "hello" })).body);
  ok(chunk.n === 5 && chunk.te === "chunked", `a chunked upload arrives (${JSON.stringify(chunk)})`);
  ok(JSON.parse((await ask(g.port, "/up", { method: "POST" })).body).length === "0", "an empty POST says its length is 0");
  const expect = await new Promise((resolve, reject) => {
    let went = false;
    const q = http.request({ host: "127.0.0.1", port: g.port, path: "/up", method: "POST", headers: { "user-agent": BROWSER, host: "shop.example", expect: "100-continue", "content-length": 5 } }, (r) => { const p = []; r.on("data", (c) => p.push(c)).on("end", () => resolve({ went, status: r.statusCode, body: Buffer.concat(p).toString() })); });
    q.on("continue", () => { went = true; q.end("hello"); }); q.on("error", reject); q.setTimeout(10_000, () => q.destroy(new Error("no 100")));
    q.flushHeaders();
  });
  ok(expect.went && expect.status === 200 && JSON.parse(expect.body).n === 5, `Expect: 100-continue is answered and the upload arrives (${JSON.stringify(expect)})`);
  const early = await ask(g.port, "/early", { method: "POST", headers: { "content-length": 200_000 }, body: Buffer.alloc(200_000) });
  ok(early.status === 403 && early.body.toString() === "no uploads here", `an upload the site refuses part way gets the site's answer (${early.status})`);
  // The site has closed while megabytes are still on their way: its answer is
  // read past the failed write, and reaches a client that is still sending.
  const refused = {}, big5 = Buffer.alloc(5_000_000);
  let left = 200;
  await Promise.all(Array.from({ length: 10 }, async () => { while (left-- > 0) { const r = await ask(g.port, "/early", { method: "POST", headers: { "content-length": big5.length }, body: big5 }).then((x) => `${x.status} ${x.body}`, (e) => e.code || e.message); refused[r] = (refused[r] || 0) + 1; } }));
  ok(refused["403 no uploads here"] === 200, `two hundred large uploads the site refuses part way all get its answer (${JSON.stringify(refused)})`);
  const died = await ask(g.port, "/dies", { method: "POST", headers: { "content-length": big5.length }, body: big5 });
  ok(died.status === 502, `a site that goes in the middle of an upload with no answer is a 502 (${died.status})`);
  // A client that never stops sending is not read for ever.
  const endless = await new Promise((resolve) => {
    let got = ""; const began = Date.now(), c = net.connect({ port: g.port, host: "127.0.0.1", allowHalfOpen: true });
    c.write(`POST /early HTTP/1.1\r\nHost: shop.example\r\nUser-Agent: ${BROWSER}\r\nConnection: close\r\nContent-Length: 999999999\r\n\r\n`);
    const more = setInterval(() => c.write(Buffer.alloc(1000)), 100);
    c.on("data", (d) => { got += d; }).on("error", () => {}).on("close", () => { clearInterval(more); resolve({ got, ms: Date.now() - began }); });
    setTimeout(() => c.destroy(), 20_000).unref();
  });
  ok(/^HTTP\/1\.1 403/.test(endless.got) && /no uploads here/.test(endless.got) && endless.ms < 15_000, `an upload that never ends is answered and then closed (${endless.ms} ms: ${endless.got.slice(0, 60)})`);

  // An event stream opens before its first event.
  const opened = await new Promise((resolve, reject) => { const t = Date.now(); const q = http.get({ host: "127.0.0.1", port: g.port, path: "/events", headers: { "user-agent": BROWSER, host: "shop.example" } }, (r) => { const at = Date.now() - t; r.once("data", (c) => { resolve({ at, c: String(c) }); q.destroy(); }); }); q.on("error", (e) => { if (e.code !== "ECONNRESET") reject(e); }); });
  ok(opened.c === "data: 1\n\n" && opened.at < 280, `an event stream opens at once (${opened.at} ms)`);

  // A dropped request that wrote something is not repeated; the visitor gets a 502.
  const dropped = await ask(g.port, "/drop", { method: "POST", headers: { "content-length": 2 }, body: "hi" });
  ok(dropped.status === 502 && conns === 1 && dropped.headers["cache-control"] === "no-store", `a site that drops the connection: 502, asked once (${dropped.status} ${conns})`);

  // An agent is still charged, and its body is not sent on.
  seen = null;
  const bot = await ask(g.port, "/up", { method: "POST", headers: { "user-agent": "GPTBot/1.0", "content-length": 2 }, body: "hi" });
  ok(bot.status === 402 && seen === null, "a charged agent gets the 402 and the site sees nothing");

  // WebSockets.
  if (canRelayWebSockets()) {
    const frames = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${g.port}/chat`);
      const out = [];
      ws.onopen = () => { ws.send("hello"); ws.send("y".repeat(2000)); };
      ws.onmessage = (e) => { out.push(e.data); if (out.length === 2) ws.close(); };
      ws.onclose = () => resolve(out); ws.onerror = () => reject(new Error("WebSocket failed"));
      setTimeout(() => reject(new Error("WebSocket timed out")), 10_000).unref();
    });
    ok(frames[0] === "hello" && frames[1].length === 2000, "a WebSocket opens and carries messages both ways");
    ok(seen.headers["x-forwarded-proto"] === "https" && seen.headers.host === "shop.example", "the site is told the public address of a WebSocket too");
    const rawWs = (path, extra = "") => new Promise((resolve) => { const c = net.connect(g.port, "127.0.0.1", () => c.write(`GET ${path} HTTP/1.1\r\nHost: shop.example\r\nUser-Agent: GPTBot/1.0\r\nConnection: Upgrade\r\n${extra}\r\n`)); let t = ""; c.setTimeout(3000, () => c.destroy()); c.on("data", (d) => { t += d; if (/^HTTP\/1.1 [1-5]/.test(t) && t.includes("\r\n\r\n")) setTimeout(() => c.destroy(), 100); }).on("close", () => resolve(t)).on("error", () => {}); });
    const KEY = "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    const both = await rawWs("/chat", KEY);
    ok(/ 101 /.test(both) && /a=1/.test(both) && /b=2/.test(both), "the 101 keeps both cookies");
    const page = await rawWs("/private-ws", KEY);
    ok(/^HTTP\/1.1 401 /.test(page) && !page.includes("SECRET"), `an upgrade the site refuses gives its status and no page (${page.slice(0, 40)})`);
    ok(/^HTTP\/1.1 402 /.test(await rawWs("/", "Upgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAoAAAAAIAAAAA\r\n")), "an Upgrade that is no WebSocket is an ordinary request, charged as one");
    ok(/^HTTP\/1.1 402 /.test(await rawWs("/", "Upgrade: websocket\r\n")), "an Upgrade with no key is no WebSocket");
  }

  // Without a public address: this request's own Host, and a body limit when one is set.
  const plain = await gate({ TOLLBOOTH_MAX_BODY_BYTES: "1000" });
  const abs = await ask(plain.port, "/login", { method: "POST", body: "a=b", host: "gate.example:8080", headers: { "content-length": 3 } });
  ok(abs.headers.location === "http://gate.example:8080/account" && seen.headers["x-forwarded-proto"] === "http", `no public address: the visitor's own host (${abs.headers.location})`);
  for (const headers of [{ "content-length": 5000 }, { "transfer-encoding": "chunked" }]) {
    const over = await ask(plain.port, "/up", { method: "POST", headers, body: Buffer.alloc(5000) });
    ok(over.status === 413 && /larger than this gate takes \(1000 bytes\)/.test(over.body), `a body over TOLLBOOTH_MAX_BODY_BYTES is answered 413 (${over.status} ${over.body})`);
  }
  await ask(plain.port, "/", { headers: { "x-forwarded-proto": "https" } });
  ok(seen.headers["x-forwarded-proto"] === "http" && /Set TOLLBOOTH_RESOURCE_BASE to the site's public https address/.test(plain.out), "a claimed https is not believed, and the log says which setting is missing");

  // A named proxy in front is believed; another peer is not.
  const trusting = await gate({ TOLLBOOTH_TRUST_PROXY: "loopback" });
  await ask(trusting.port, "/", { headers: { "x-forwarded-proto": "https", "x-forwarded-for": "9.9.9.9", "x-forwarded-host": "shop.example" }, host: "internal" });
  ok(seen.headers["x-forwarded-proto"] === "https" && seen.headers["x-forwarded-for"] === "9.9.9.9, 127.0.0.1" && seen.headers.host === "shop.example", `a trusted proxy's word is passed on (${seen.headers["x-forwarded-proto"]} ${seen.headers["x-forwarded-for"]} ${seen.headers.host})`);
  const other = await gate({ TOLLBOOTH_TRUST_PROXY: "10.0.0.0/8" });
  await ask(other.port, "/", { headers: { "x-forwarded-proto": "https", "x-forwarded-for": "9.9.9.9" } });
  ok(seen.headers["x-forwarded-proto"] === "http" && seen.headers["x-forwarded-for"] === "127.0.0.1", "a peer the setting does not name is not believed");
  const asUpstream = await gate({ TOLLBOOTH_UPSTREAM_HOST: "upstream" });
  await ask(asUpstream.port, "/");
  ok(seen.headers.host === `localhost:${SITE}` && seen.headers["x-forwarded-host"] === "shop.example", "TOLLBOOTH_UPSTREAM_HOST=upstream sends the upstream's own name");

  // An upstream that is the gate itself: refused at the start, and answered when only the traffic shows it.
  const probe = http.createServer(); await new Promise((r) => probe.listen(0, "127.0.0.1", r)); const own = probe.address().port; await new Promise((r) => probe.close(r));
  const self = await gate({ PORT: String(own) }, own);
  ok(self.code === 1 && /this gate's own address/.test(self.out), `an upstream that is the gate refuses the start (${self.code} ${self.out})`);
  let back = 0;
  const mirror = http.createServer((q, s) => { q.pipe(http.request({ host: "127.0.0.1", port: back, path: q.url, method: q.method, headers: q.headers }, (r) => { s.writeHead(r.statusCode, r.headers); r.pipe(s); })); });
  await new Promise((r) => mirror.listen(0, "127.0.0.1", r));
  const loop = await gate({}, mirror.address().port); back = loop.port;
  const round = await ask(loop.port, "/");
  ok(round.status === 508 && /TOLLBOOTH_UPSTREAM leads to the gate itself/.test(loop.out), `a loop through another proxy is answered 508 (${round.status})`);
  mirror.close(); mirror.closeAllConnections();

  // SIGTERM with a WebSocket open still stops cleanly.
  if (canRelayWebSockets()) {
    const ws = new WebSocket(`ws://127.0.0.1:${g.port}/chat`);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    const closed = new Promise((r) => { ws.onclose = r; });
    ws.onerror = () => {};
    g.child.kill("SIGTERM");
    await closed;
    if (g.code === undefined) await new Promise((r) => g.child.once("exit", r));
    ok(g.code === 0, `an open WebSocket does not hold up a clean stop (${g.code})`);
  }

  // ---- The parts by themselves ----
  const base = new URL("http://localhost:3000"), pub = { host: "shop.example", proto: "https" };
  for (const [from, to] of [["/a", "/a"], ["a?b=http://localhost:3000/", "a?b=http://localhost:3000/"], ["http://localhost:3000/a?b#c", "https://shop.example/a?b#c"], ["//localhost:3000/a", "https://shop.example/a"], ["http://localhost/a", "https://shop.example/a"], ["https://pay.example/x", "https://pay.example/x"], ["http://localhost:4000/a", "http://localhost:4000/a"], ["http://shop.example/a", "https://shop.example/a"], ["https://shop.example/a", "https://shop.example/a"], ["http://localhost:3000", "https://shop.example"]]) ok(publicLocation(from, base, pub) === to, `Location ${from} becomes ${to} (${publicLocation(from, base, pub)})`);
  ok(publicLocation("https://localhost/a", base, { host: "shop.example", proto: "http" }) === "https://shop.example/a", "a redirect to https keeps https");
  ok(publicCookie("a=b; Domain=.localhost; Path=/", base, pub) === "a=b; Path=/" && publicCookie("a=b; Domain=shop.example", base, pub) === "a=b; Domain=shop.example", "only the upstream's own Domain is dropped");
  ok(["localhost", "web", "10.1.2.3", "::1", "app.internal", "172.20.0.2"].every(isPrivateName) && !["origin.example.com", "8.8.8.8", "172.40.0.2"].some(isPrivateName), "private names are told from public ones");
  for (const good of ["loopback, 10.0.0.0/8", "::1", "2001:db8::/32", ""]) readTrustProxy(good, "T");
  for (const wrong of ["true", "1", "10.0.0.0/64", "300.1.1.1", "proxy.example", "0.0.0.0/0"]) { let threw = false; try { readTrustProxy(wrong, "T"); } catch { threw = true; } ok(threw, `TOLLBOOTH_TRUST_PROXY=${wrong} is refused`); }
  ok(!isWebSocketRequest({ method: "POST", headers: { upgrade: "websocket", "sec-websocket-key": "x" } }), "a POST is no WebSocket");
} finally {
  for (const c of running) c.kill("SIGKILL");
  site.closeAllConnections(); site.close();
}
console.log(`agent402-tollbooth proxy: ${passed} passed`);
process.exit(0);
