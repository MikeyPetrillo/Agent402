// Runnable demo: a plain node:http site (CommonJS, no Express) behind the
// tollbooth. Humans read it free; AI crawlers get a 402 and solve a
// proof-of-work (add payTo and a settling x402 middleware to take USDC).
//
//   node example-http.cjs
//   curl -A "Mozilla/5.0" localhost:4021/article      # human  -> 200
//   curl -A "ClaudeBot/1.0" localhost:4021/article    # bot    -> 402
const http = require("node:http");

// Your existing request handler: the gate calls it for every request it lets through.
function site(_req, res) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end("<h1>Premium content</h1><p>Humans read this for free.</p>");
}

async function main() {
  // The package is an ES module, so CommonJS loads it with a dynamic import.
  const { createTollbooth } = await import("agent402-tollbooth");
  // TOLLBOOTH_OBSERVE=true counts what would be charged and never answers 402.
  const gate = createTollbooth();
  const server = http.createServer((req, res) => {
    gate(req, res, (err) => {
      if (err) { res.statusCode = 500; return res.end("error"); }
      site(req, res);
    });
  });
  const port = process.env.PORT === undefined ? 4021 : Number(process.env.PORT);
  server.listen(port, () => console.log(`node:http site behind the tollbooth on :${server.address().port}`));
}

main().catch((e) => { console.error(e); process.exit(1); });
