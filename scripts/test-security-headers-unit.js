// src/security-headers.js: the document-only headers (CSP, frame, permissions,
// cross-domain policy) ride every page, stay off a JSON answer under /api, /v1
// and /mcp, and come back on an API path the moment its answer is HTML. The
// last case is the one a path-only skip would miss: a page added under /api
// later would ship without a CSP and nothing would say so. Drives the real
// middleware in a throwaway Express app with the four answer shapes.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { securityHeaders, headIsHtml, clientErrorHead, answerClientError } from "../src/security-headers.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DOC = ["content-security-policy", "x-frame-options", "permissions-policy", "x-permitted-cross-domain-policies"];
const ALWAYS = ["x-content-type-options", "strict-transport-security", "referrer-policy"];

const app = express();
app.use(securityHeaders());
app.get("/page", (_req, res) => res.type("html").send("<p>page</p>"));
app.get("/api/json", (_req, res) => res.json({ ok: true }));
app.get("/api/page", (_req, res) => res.type("html").send("<p>api page</p>"));
app.get("/v1/page-writehead", (_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<p>v1</p>"); });
app.get("/mcp", (_req, res) => res.json({ ok: true }));
app.get("/mcp/text", (_req, res) => res.type("text/plain").send("plain"));
app.get("/apix", (_req, res) => res.json({ ok: true }));
// Answers a browser could open as a document, and the inert data types that
// keep the lean set (media, downloads, a stream whose head is flushed first).
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>';
app.get("/api/svg", (_req, res) => res.type("image/svg+xml").send(SVG));
app.get("/v1/xml", (_req, res) => res.type("application/xml").send("<a/>"));
app.get("/mcp/xhtml", (_req, res) => { res.writeHead(200, { "Content-Type": "application/xhtml+xml" }); res.end("<html/>"); });
app.get("/api/untyped", (_req, res) => { res.removeHeader("content-type"); res.end("x"); });
app.get("/api/own-csp", (_req, res) => res.set("Content-Security-Policy", "default-src 'none'").type("image/svg+xml").send(SVG));
const INERT = {
  "/api/problem": "application/problem+json", "/api/text": "text/plain", "/api/mp3": "audio/mpeg", "/api/mp4": "video/mp4",
  "/api/png": "image/png", "/api/webp": "image/webp", "/api/pdf": "application/pdf", "/api/zip": "application/zip",
  "/api/docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "/api/xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "/api/bin": "application/octet-stream", "/api/csv": "text/csv",
};
for (const [p, t] of Object.entries(INERT)) app.get(p, (_req, res) => res.type(t).send(Buffer.from("x")));
app.get("/api/sse", (_req, res) => { res.setHeader("Content-Type", "text/event-stream"); res.flushHeaders(); res.write("data: 1\n\n"); setTimeout(() => res.end(), 20); });
app.get("/api/sse-svg-stream", (_req, res) => { res.setHeader("Content-Type", "image/svg+xml"); res.flushHeaders(); res.write(SVG); setTimeout(() => res.end(), 20); });
app.get("/api/empty", (_req, res) => res.status(204).end());
// Cross-origin policies: a page, an own script, an image other sites load, the
// sign-in chain an app opens as a popup, a page in a mounted router, a 304 of a page.
app.get("/js/site.js", (_req, res) => res.type("application/javascript").send("1"));
app.get("/logo.svg", (_req, res) => res.type("image/svg+xml").send(SVG));
app.get("/badge.png", (_req, res) => res.type("image/png").send(Buffer.from("x")));
app.get("/fonts/a.woff2", (_req, res) => res.type("font/woff2").send(Buffer.from("x")));
app.get("/oauth/authorize", (_req, res) => res.type("html").send("<p>sign in</p>"));
app.get("/oauth/consent/bought", (_req, res) => res.type("html").send("<p>bought</p>"));
app.get("/oauthish", (_req, res) => res.type("html").send("<p>not the sign-in chain</p>"));
app.get("/page-own-coop", (_req, res) => res.set("Cross-Origin-Opener-Policy", "unsafe-none").set("Cross-Origin-Resource-Policy", "cross-origin").type("html").send("<p>own</p>"));
{
  const r = express.Router();
  r.get("/consent", (_req, res) => res.type("html").send("<p>mounted</p>"));
  app.use("/oauth", r);
}
app.get("/page-304", (_req, res) => { res.type("html"); res.status(304); res.removeHeader("content-type"); res.end(); });
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}`;
const head = async (p) => (await fetch(base + p)).headers;
const allDoc = (h) => DOC.every((k) => h.get(k));
const noDoc = (h) => DOC.every((k) => !h.get(k));
const always = (h) => ALWAYS.every((k) => h.get(k));

let h = await head("/page");
ok(allDoc(h) && always(h), "a page carries every security header");
h = await head("/api/json");
ok(noDoc(h) && always(h), "a JSON answer under /api carries only the always-on headers");
h = await head("/mcp");
ok(noDoc(h) && always(h), "/mcp itself (no trailing slash) is an API path");
h = await head("/mcp/text");
ok(noDoc(h) && always(h), "a non-HTML text answer under /mcp carries no document headers");
h = await head("/api/page");
ok(allDoc(h) && always(h), "an HTML answer under /api carries every document header");
h = await head("/v1/page-writehead");
ok(allDoc(h) && always(h), "an HTML answer written with writeHead(status, headers) under /v1 carries them too");
h = await head("/apix");
ok(allDoc(h), "/apix is not an API path (prefix needs a slash)");
ok(/default-src 'self'/.test((await head("/api/page")).get("content-security-policy")), "the API-path CSP is the page CSP");

const SANDBOX = "default-src 'none'; sandbox";
for (const p of ["/api/svg", "/v1/xml", "/mcp/xhtml", "/api/untyped", "/api/sse-svg-stream"]) {
  h = await head(p);
  ok(h.get("content-security-policy") === SANDBOX && h.get("x-content-type-options") === "nosniff" && !h.get("x-frame-options"),
    `${p} (${h.get("content-type") || "no type"}) carries the sandboxed policy and nosniff (${h.get("content-security-policy")})`);
}
ok((await head("/api/own-csp")).get("content-security-policy") === "default-src 'none'", "a route's own policy on an API path is left as it is");
for (const p of [...Object.keys(INERT), "/api/sse", "/api/empty", "/api/json", "/mcp/text"]) {
  h = await head(p);
  ok(noDoc(h) && always(h), `${p} (${h.get("content-type") || "no type"}) keeps the lean set, no policy`);
}
ok(!(await head("/page")).get("content-security-policy").includes("sandbox"), "a page keeps the site policy");

// Cross-Origin-Resource-Policy and Cross-Origin-Opener-Policy.
{
  const coop = (h) => h.get("cross-origin-opener-policy"), corp = (h) => h.get("cross-origin-resource-policy");
  for (const p of ["/page", "/api/page", "/v1/page-writehead", "/oauthish"]) {
    h = await head(p);
    ok(coop(h) === "same-origin-allow-popups" && corp(h) === "same-site", `${p}: a document carries COOP same-origin-allow-popups and CORP same-site (${coop(h)}, ${corp(h)})`);
  }
  h = await head("/page-304");
  ok(coop(h) === "same-origin-allow-popups" && corp(h) === "same-site", `a 304 of a page is decided as the page (${coop(h)}, ${corp(h)})`);
  h = await head("/js/site.js");
  ok(corp(h) === "same-site" && !coop(h), `an own page script carries CORP same-site and no COOP (${corp(h)}, ${coop(h)})`);
  for (const p of ["/oauth/authorize", "/oauth/consent/bought", "/oauth/consent"]) {
    h = await head(p);
    ok(!coop(h) && corp(h) === "same-site" && allDoc(h), `${p}: the sign-in chain an app opens as a popup keeps its opener (no COOP), still CORP and the document set (${coop(h)})`);
  }
  h = await head("/page-own-coop");
  ok(coop(h) === "unsafe-none" && corp(h) === "cross-origin", "a route's own COOP and CORP are left as they are");
  // Controls: what other sites load and what agents read carry neither.
  for (const p of ["/logo.svg", "/badge.png", "/fonts/a.woff2", "/api/json", "/api/png", "/api/svg", "/mcp", "/api/sse", "/api/empty"]) {
    h = await head(p);
    ok(!coop(h) && !corp(h), `${p} (${h.get("content-type") || "no type"}): no COOP, no CORP, so another site may still load it`);
  }
}

const fake = { getHeader: () => "application/json" };
ok(headIsHtml(fake, [200, { "content-type": "TEXT/HTML; charset=utf-8" }]), "headIsHtml reads a header object passed to writeHead, any case");
ok(!headIsHtml(fake, [200, "OK", ["content-type", "text/html"]]), "headIsHtml ignores a non-object argument");
ok(!headIsHtml({ getHeader: () => "text/htmlish" }, [200]), "headIsHtml needs a word boundary after text/html");

// A request the HTTP parser refuses: the status line Node writes by default
// for that error, with the headers every answer carries.
const statusOf = (code) => /^HTTP\/1\.1 (\d{3} [^\r]*)\r\n/.exec(clientErrorHead(code))?.[1];
ok(statusOf("ERR_HTTP_REQUEST_TIMEOUT") === "408 Request Timeout", `a request that never finished arriving answers 408 (${statusOf("ERR_HTTP_REQUEST_TIMEOUT")})`);
ok(statusOf("HPE_CHUNK_EXTENSIONS_OVERFLOW") === "413 Payload Too Large", `chunk extensions past the limit answer 413 (${statusOf("HPE_CHUNK_EXTENSIONS_OVERFLOW")})`);
ok(statusOf("HPE_HEADER_OVERFLOW") === "431 Request Header Fields Too Large", `a header block past the limit answers 431 (${statusOf("HPE_HEADER_OVERFLOW")})`);
ok(["HPE_INVALID_METHOD", undefined, "toString", "__proto__", 7].every((c) => statusOf(c) === "400 Bad Request"), "any other parser error, or a code that is no own key, answers 400");
{
  const head = clientErrorHead("HPE_INVALID_METHOD").toLowerCase();
  ok(ALWAYS.every((n) => head.includes(`\r\n${n}: `)) && head.includes("\r\ncontent-length: 0\r\n") && head.includes("\r\nconnection: close\r\n") && head.endsWith("\r\n\r\n"), "the parser answer carries the three headers, an empty body and closes");
}
// Nothing is written into an answer already under way, or to a socket that
// can no longer take one; the socket is destroyed in every case.
const fakeSocket = (o) => ({ writes: [], destroyed: 0, write(x) { this.writes.push(String(x)); }, destroy() { this.destroyed++; }, ...o });
{
  const err = Object.assign(new Error("bad"), { code: "HPE_INVALID_METHOD" });
  const fresh = fakeSocket({ writable: true });
  answerClientError(err, fresh);
  ok(fresh.writes.length === 1 && fresh.writes[0].startsWith("HTTP/1.1 400 ") && fresh.destroyed === 1, "a socket with no answer under way gets the parser answer, then is closed");
  const idle = fakeSocket({ writable: true, _httpMessage: { _headerSent: false } });
  answerClientError(err, idle);
  ok(idle.writes.length === 1 && idle.destroyed === 1, "a socket whose answer has not sent its head gets the parser answer");
  const busy = fakeSocket({ writable: true, _httpMessage: { _headerSent: true } });
  answerClientError(err, busy);
  ok(busy.writes.length === 0 && busy.destroyed === 1, "a socket whose answer already sent its head gets nothing written into it, and is closed");
  const gone = fakeSocket({ writable: false });
  answerClientError(err, gone);
  ok(gone.writes.length === 0 && gone.destroyed === 1, "a socket that can no longer be written gets nothing, and is closed");
  const throws = fakeSocket({ writable: true, write() { throw new Error("EPIPE"); } });
  answerClientError(err, throws);
  ok(throws.destroyed === 1, "a write that throws still closes the socket");
}

server.close();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
