// What a search or a request says about being kept, and record=false: on
// /api/find (GET and POST), /.well-known/search (GET, QUERY, Markdown), the
// connector's catalog.find and demand.request, and /api/wish; the notices where
// each is documented; and the operator's wording page. Booted free-mode server.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootServer } from "./lib/boot-server.js";
import { requestNotice, searchNotice } from "../src/demand-notices.js";

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const TOKEN = "record-opt-out-test-token-0123456789";
const srv = await bootServer({ stores: "record-opt-out", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", DEMAND_TEXT_SHOWN_SINCE: "" } });
const base = srv.url, op = { "X-Operator-Token": TOKEN }, json = { "Content-Type": "application/json" };
const j = async (path, init) => { const r = await fetch(`${base}${path}`, init); return { status: r.status, body: await r.json().catch(() => null) }; };
const board = async () => new Set((await j("/__operator/wishes.json?limit=500", { headers: op })).body.clusters.map((c) => c.text));
const mcp = async (method, params) => {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { ...json, Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const t = await r.text(); const line = t.split("\n").find((l) => l.startsWith("data:")); return JSON.parse(line ? line.slice(5) : t).result;
};
const call = async (name, args) => JSON.parse((await mcp("tools/call", { name, arguments: args })).content[0].text);
const link = `${base}/privacy`;
const said = (b) => b?.recorded === true && /\/privacy$/.test(b.privacy);
const not = (b) => b?.recorded === false && !("privacy" in b);
const enc = encodeURIComponent;
try {
  const a = await j(`/api/find?q=${enc("knit me a woolen scarf")}`);
  ok(said(a.body), `a kept search says so, with a link (${a.body.recorded}, ${a.body.privacy}; ${link})`);
  const cached = await j(`/api/find?q=${enc("knit me a woolen scarf")}`);
  ok(!("recorded" in cached.body), "the next caller, answered from the cache, is not told its search was kept");
  ok(not((await j(`/api/find?q=${enc("knit me a woolen scarf")}&record=false`)).body), "and one that opted out is told it was not");
  ok(not((await j(`/api/find?q=${enc("repaint my garden fence")}&record=false`)).body), "record=false on GET /api/find");
  ok(not((await j("/api/find", { method: "POST", headers: json, body: JSON.stringify({ task: "tune my violin strings", record: false }) })).body), "record: false on POST /api/find");
  ok(not((await j(`/.well-known/search?q=${enc("groom my poodle tomorrow")}&record=false`)).body), "record=false on GET /.well-known/search");
  ok(not((await j("/.well-known/search", { method: "QUERY", headers: json, body: JSON.stringify({ q: "water my indoor plants", record: false }) })).body), "record: false on QUERY /.well-known/search");
  ok(said((await j(`/.well-known/search?q=${enc("polish my silver spoons")}`)).body), "/.well-known/search says when it kept one");
  const md = await (await fetch(`${base}/.well-known/search?q=${enc("sew a button on my coat")}`, { headers: { Accept: "text/markdown" } })).text();
  ok(/This search was recorded: `.*\/privacy`/.test(md), "so does its Markdown answer");
  ok(!("recorded" in (await j(`/api/find?q=${enc("convert miles to kilometers")}`)).body), "a search that found a tool is not kept and says nothing");
  ok(not(await call("catalog.find", { task: "paint my kitchen cabinets", record: false })), "record: false on the connector's catalog.find");
  ok(said(await call("catalog.find", { task: "fold my clean laundry" })), "catalog.find says when it kept one");
  const wish = await j("/api/wish", { method: "POST", headers: json, body: JSON.stringify({ need: "walk my dog at noon", context: "zzcontext" }) });
  ok(said(wish.body) && !JSON.stringify(wish.body).includes("zzcontext"), "/api/wish links to /privacy");
  ok(said(await call("demand.request", { need: "sharpen my kitchen knives" })), "demand.request does too");
  const b = await board();
  for (const t of ["knit me a woolen scarf", "polish my silver spoons", "sew a button on my coat", "fold my clean laundry", "walk my dog at noon", "sharpen my kitchen knives"]) ok(b.has(t), `kept: ${t}`);
  for (const t of ["repaint my garden fence", "tune my violin strings", "groom my poodle tomorrow", "water my indoor plants", "paint my kitchen cabinets"]) ok(!b.has(t), `not kept: ${t}`);

  // --- the notices ---
  const tools = (await mcp("tools/list", {})).tools, tool = (n) => tools.find((t) => t.name === n);
  ok(tool("catalog.find").description.includes(searchNotice()) && tool("catalog.find").inputSchema.properties.record?.type === "boolean", "catalog.find carries the search notice and its record input");
  ok(tool("demand.request").description.includes(requestNotice()), "demand.request carries the request notice");
  for (const p of ["/llms.txt", "/llms-full.txt", "/agents.md"]) ok((await (await fetch(`${base}${p}`)).text()).includes(searchNotice()), `${p} carries the search notice`);
  ok((await (await fetch(`${base}/llms-full.txt`)).text()).includes(requestNotice()), "/llms-full.txt carries the request notice");
  ok((await j("/api/find")).body?.searchNotice === searchNotice(), "/api/find with no task carries it");
  ok((await j("/.well-known/search")).body?.searchNotice === searchNotice(), "/.well-known/search with no task carries it");
  const doc = (await j("/openapi.json")).body;
  for (const [path, verb, want] of [["/api/find", "get", searchNotice()], ["/api/wish", "post", requestNotice()]]) if (doc.paths?.[path]?.[verb]) ok(JSON.stringify(doc.paths[path][verb]).includes(JSON.stringify(want).slice(1, -1)), `${path} carries it in the OpenAPI document`);

  // --- with no date recorded, nothing says wording can appear in a report ---
  const SAYS = /(?:wording|search text|request text|your words)[^.]{0,120}\breport\b|may show it in|show its wording/i;
  const plain = (t) => t.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  // The count of searches by topic (src/search-counts.js) can appear in a report: numbers, and the item says they are not the words.
  const COUNTED = "for a search on /api/find , /.well-known/search or the connector's catalog.find , we add one to that day's count for its topic, from a fixed list in our own words, and for whether a tool matched. We keep only those numbers, never your words or anything about who searched, and they can appear in a paid report. Add record=false to such a search ( record: false on the connector) and we do not put its words on our demand board, count its topic or add to a seller's total. We still count it in our overall totals and request limits, and may hold its answer for a minute to speed up repeats. It does not apply to /api/wish . We delete each day's numbers after 180 days;";
  ok(plain(await (await fetch(`${base}/privacy`)).text()).split(COUNTED).length === 2, "/privacy carries the approved item on counting searches, once and word for word");
  for (const p of ["/privacy", "/dpa", "/changelog", "/llms.txt", "/llms-full.txt", "/agents.md", "/docs", "/openapi.json", "/api/pricing", "/api/page-tools", "/tools/demand-radar", "/tools/demand-radar.md", "/sell", "/terms"]) {
    const r = await fetch(`${base}${p}`); const t = plain(await r.text()).replace(COUNTED, " ");
    ok(r.status === 200 && !SAYS.test(t), `${p} names no report of wording (${(t.match(SAYS) || [""])[0].slice(0, 160)})`);
  }
  ok(!SAYS.test(JSON.stringify(tools)), "nor does a connector tool");
  for (const f of ["catalog-search", "site-keys", "credits-start"]) {
    const t = await (await fetch(`${base}/js/${f}.js`)).text(), calls = t.match(/fetch\(['"]\/api\/find[^)]*/g) || [];
    ok(calls.length > 0 && calls.every((c) => c.includes("record=false")), `/js/${f}.js searches with record=false (${calls.length})`);
  }

  // --- the operator's wording list ---
  const path = "/__operator/wishes/wording";
  for (const [p, init] of [[`${path}.json`, {}], [path, {}], [path, { method: "POST", headers: json, body: JSON.stringify({ action: "remove", text: "walk my dog at noon", confirm: true }) }]]) ok((await fetch(`${base}${p}`, init)).status === 404, `${init.method || "GET"} ${p} is the ordinary 404 without the operator's token`);
  const list = await j(`${path}.json`, { headers: op });
  ok(list.status === 200 && list.body.shownSince === null && list.body.total === 0, "with no date recorded the list is empty and says so");
  const page = await (await fetch(`${base}${path}`, { headers: op })).text();
  ok(/the report shows no wording at all/.test(page) && /name="confirm"/.test(page), "the page says so and offers removal by wording");
  const post = (body) => j(path, { method: "POST", headers: { ...json, ...op }, body: JSON.stringify(body) });
  ok((await post({ action: "remove", text: "walk my dog at noon" })).status === 400 && (await board()).has("walk my dog at noon"), "removal without confirm does nothing");
  const form = await fetch(`${base}${path}`, { method: "POST", headers: { ...op, "Content-Type": "application/x-www-form-urlencoded" }, body: "action=remove&confirm=true&text=Walk+my+dog+at+noon" });
  ok(form.status === 200 && /Removed: 1 stored line/.test(await form.text()) && !(await board()).has("walk my dog at noon"), "the page's form removes a wording");
  const back = await j("/api/wish", { method: "POST", headers: json, body: JSON.stringify({ need: "walk my dog at noon" }) });
  ok(back.status === 200 && back.body.recorded === true && !(await board()).has("walk my dog at noon"), "sent again it is not kept, and the answer reads as any other does, so it does not say which words were removed");
  ok((await post({ action: "hold", text: "sharpen my kitchen knives" })).body?.done === true, "hold is stored");
  const xss = await (await fetch(`${base}${path}`, { method: "POST", headers: { ...op, "Content-Type": "application/x-www-form-urlencoded" }, body: "action=nope&text=%3Cscript%3Ealert(1)%3C/script%3E" })).text();
  ok(!xss.includes("<script>alert(1)"), "nothing sent is echoed as markup");
} finally { await srv.stop(); }
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
