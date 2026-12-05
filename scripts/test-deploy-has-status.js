// The post-deploy surface check's has() helper (deploy.yml) counts a needle
// only in a 2xx answer: an error page whose body happens to contain the
// needle is a miss. Its within() helper bounds an answer's size, reads a
// failed answer once more, and every miss ck() prints names its cause (a run
// once failed on an oversized llms.txt and printed only "last HTTP ?"). The
// functions are read from the workflow and run in bash against a local
// server, so the test exercises the shipped shell text.
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const wf = expandedDeployWorkflow();
const defs = wf.split("\n").filter((l) => /^\s*has\(\) \{/.test(l));
ok(defs.length === 1, `deploy.yml defines has() once (found ${defs.length})`);
const fn = (defs[0] || "").trim();
const one = (name) => {
  const found = wf.split("\n").filter((l) => new RegExp(`^\\s*${name}\\(\\) \\{`).test(l));
  ok(found.length === 1, `deploy.yml defines ${name}() once (found ${found.length})`);
  return (found[0] || "").trim();
};
const helpers = [fn, one("within"), one("ck")].join("\n");

// spawnSync blocks this process's event loop, so the server runs in a child.
const child = spawn(process.execPath, ["-e", `
  const http = require("node:http");
  let flaky = 0;
  const s = http.createServer((req, res) => {
    if (req.url.startsWith("/bytes/")) { res.writeHead(200, {"content-type":"text/plain"}); return res.end("x".repeat(Number(req.url.slice(7)))); }
    if (req.url === "/flaky") { flaky++; res.writeHead(flaky === 1 ? 503 : 200, {"content-type":"text/plain"}); return res.end("x".repeat(2000)); }
    if (req.url === "/reads") { res.writeHead(200); return res.end(String(flaky)); }
    const st = Number(req.url.slice(1)) || 200; res.writeHead(st, {"content-type":"text/html"}); res.end("<html>needle-present</html>");
  });
  s.listen(0, "127.0.0.1", () => console.log(s.address().port));
`], { stdio: ["ignore", "pipe", "inherit"] });
const port = await new Promise((r) => child.stdout.once("data", (d) => r(Number(String(d).trim()))));
const url = (st) => `http://127.0.0.1:${port}/${st}`;
const run = (st, needle) => spawnSync("bash", ["-c", `${fn}\nHAS_RETRY_SLEEP=0\nhas "$1" "$2"; echo "rc=$? last=\${LAST_CODE:-}"`, "_", url(st), needle], { encoding: "utf8" }).stdout.trim();

try {
  ok(/^rc=0/.test(run(200, "needle-present")), "a 200 with the needle is a hit");
  ok(/^rc=1/.test(run(200, "absent-needle")), "a 200 without the needle is a miss");
  const r503 = run(503, "needle-present");
  ok(/^rc=1 last=503/.test(r503), `a 503 whose body contains the needle is a miss that names its status (${r503})`);
  ok(/^rc=1 last=404/.test(run(404, "needle-present")), "a 404 whose body contains the needle is a miss");

  // ck() over within() and has(), as the step runs them.
  const ck = (check) => spawnSync("bash", ["-c", `${helpers}\nHAS_RETRY_SLEEP=0; FAILS=0; B="$1"\nck "probe" '${check}'; echo "fails=$FAILS"`, "_", `http://127.0.0.1:${port}`], { encoding: "utf8" }).stdout.trim();
  const fits = ck('within "$B/bytes/2000" 1000 16384');
  ok(/probe ✓ \(2000 bytes\)/.test(fits) && /fails=0/.test(fits), `a body inside the bound passes and prints its size (${fits})`);
  const big = ck('within "$B/bytes/17422" 1000 16384');
  ok(/probe MISSING \(17422 bytes, outside 1000 to 16384\)/.test(big) && /fails=1/.test(big), `an oversized body fails and names its size and bound (${big})`);
  const flaky = ck('within "$B/flaky" 1000 16384');
  const reads = await (await fetch(`http://127.0.0.1:${port}/reads`)).text();
  ok(/probe ✓ \(2000 bytes\)/.test(flaky) && reads === "2", `a 503 then a 200 passes on the one retry (${flaky}; reads ${reads})`);
  const down = ck('within "$B/503" 1000 16384');
  ok(/probe MISSING \(read failed twice, last HTTP 503\)/.test(down), `a read that fails twice names the last status (${down})`);
  const gone = spawnSync("bash", ["-c", `${helpers}\nHAS_RETRY_SLEEP=0; FAILS=0\nck "probe" 'within "http://127.0.0.1:1/x" 1000 16384'`], { encoding: "utf8" }).stdout.trim();
  ok(/probe MISSING \(read failed twice, last HTTP 000\)/.test(gone), `no answer at all is named, never blank (${gone})`);
  const absent = ck('has "$B/200" absent-needle');
  ok(/probe MISSING \(HTTP 200 without the expected text\)/.test(absent), `a 200 without the text says so (${absent})`);
  const err = ck('has "$B/502" needle-present');
  ok(/probe MISSING \(HTTP 502\)/.test(err), `an error status is named (${err})`);
  const pass = ck('has "$B/200" needle-present');
  ok(/probe ✓$/m.test(pass) && /fails=0/.test(pass), `a hit passes with no note (${pass})`);
} finally {
  child.kill();
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
