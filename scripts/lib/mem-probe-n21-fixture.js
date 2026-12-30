// Deterministic synthetic sellers for the suites that build a large index
// (scripts/test-packed-body-exact.js, scripts/test-crawl-reuse-from-base.js):
// most sellers with a handful of rows and a few with several hundred, some
// with an OpenAPI document beside the manifest. Sizes are made up for the test.
// Every seller is a `.example` host; nothing here names or copies a real listing.
//
// A seller's documents are functions of (seed, seller number, version), so the
// same fixture is rebuilt on every run and a second crawl pass can serve the
// same bytes (version unchanged) or a revised document (version + 1).
// Sizes are made up for the test.
export const PRODUCTION = Object.freeze({ sellers: 10_000, tools: 250_000 });

export function seededRng(seed = 21) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

const SYL = ["ta", "re", "mi", "con", "ver", "lo", "da", "pri", "ce", "to", "ken", "qu", "ote", "sw", "ap", "bal", "an", "ex", "tra", "ct", "sum", "ma", "ri", "ze", "sea", "rch", "ne", "ws", "ge", "o", "ip", "fi", "le", "pdf", "img", "au", "dio", "vi", "deo", "wal", "let", "cha", "in", "blo", "ck", "sta", "ts", "sco", "re", "ra", "te", "fx", "dns", "who", "is", "ema", "il", "pho", "ne", "va", "li", "da", "te"];
const HOT = ["json", "csv", "convert", "ip", "geolocation", "address", "lookup", "chat", "completions", "model", "weather", "forecast", "price", "token", "swap", "quote", "stock", "hash", "image", "resize", "pdf", "extract", "text", "summarize", "search", "web", "news", "dns", "whois", "domain", "email", "validate", "phone", "currency", "rate", "block", "transaction", "wallet", "balance", "metadata", "translate", "sentiment", "ocr", "barcode", "time", "zone", "returns", "data", "api", "list", "query", "result", "current", "latest", "history", "market", "chain", "solana", "base", "usdc"];
const STOP = ["to", "the", "and", "for", "a", "of", "on", "with", "by", "in", "from", "as"];
const TYPES = ["string", "string", "string", "number", "integer", "boolean"];
const NETWORKS = ["eip155:8453", "eip155:8453", "eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "eip155:137"];
const USDC = { "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "eip155:137": "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" };

/** The word list: HOT words every query reaches for, then pseudo-words. */
export function vocabulary(size = 24_000, seed = 7) {
  const rnd = seededRng(seed);
  const words = [...HOT];
  const seen = new Set(words);
  while (words.length < size) {
    let w = "";
    const n = 2 + Math.floor(rnd() * 3);
    for (let i = 0; i < n; i++) w += SYL[Math.floor(rnd() * SYL.length)];
    if (seen.has(w) || w.length < 4) continue;
    seen.add(w); words.push(w);
  }
  return words;
}

/** Tools a seller lists: most a handful, one in fifty several hundred (mean about 26). */
export function sellerSize(rnd) {
  const u = rnd();
  if (u < 0.70) return 1 + Math.floor(rnd() * 8);
  if (u < 0.90) return 9 + Math.floor(rnd() * 31);
  if (u < 0.98) return 40 + Math.floor(rnd() * 160);
  return 200 + Math.floor(rnd() * 500);
}

/**
 * The fixture: `sellers` sellers, each with the documents it serves.
 * `docs(i, ver)` -> { manifest: string, openapi: string | null }.
 */
export function buildMemFixture({ sellers = 1393, seed = 21, vocab = 24_000, unpriced = null } = {}) {
  const words = vocabulary(vocab);
  const origins = Array.from({ length: sellers }, (_, i) => `https://mp${i.toString(36)}.example`);
  const sizeRnd = seededRng(seed);
  const sizes = origins.map(() => sellerSize(sizeRnd));
  // Zipf-like: a cube pushes most draws to the head of the list.
  const word = (rnd) => words[Math.floor(words.length * rnd() ** 3)];
  const sentence = (rnd, n) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(i % 5 === 2 ? STOP[Math.floor(rnd() * STOP.length)] : word(rnd));
    const s = out.join(" ");
    return `${s[0].toUpperCase()}${s.slice(1)}.`;
  };
  const rowsOf = (i, ver) => {
    const rnd = seededRng(seed * 7919 + i * 31 + 1);
    const origin = origins[i];
    const network = NETWORKS[i % NETWORKS.length];
    const payTo = network.startsWith("solana") ? `So1${String(i).padStart(41, "1")}` : `0x${i.toString(16).padStart(40, "0")}`;
    const group = [word(rnd), word(rnd), word(rnd)];
    const rows = [];
    for (let j = 0; j < sizes[i]; j++) {
      const a = word(rnd), b = word(rnd);
      const path = `/${j % 3 ? "api" : "v1"}/${group[j % 3]}/${a}-${b}${j % 4 === 0 ? "/{id}" : ""}${j >= 26 ? `-${j}` : ""}`;
      const props = {};
      const required = [];
      const nProps = 2 + Math.floor(rnd() * 5);
      for (let p = 0; p < nProps; p++) {
        const name = p === 0 ? "query" : word(rnd);
        props[name] = { type: TYPES[Math.floor(rnd() * TYPES.length)], description: sentence(rnd, 5 + Math.floor(rnd() * 6)) };
        if (p < 2) required.push(name);
      }
      const cents = 1 + Math.floor(rnd() * 50);
      rows.push({
        path, method: j % 2 ? "GET" : "POST", name: `${a} ${b} ${word(rnd)}`,
        description: sentence(rnd, 10 + Math.floor(rnd() * 34)) + (ver && j === 0 ? ` Revision ${ver}.` : ""),
        schema: { type: "object", properties: props, required }, usd: cents / 1000,
        accepts: [{ scheme: "exact", network, amount: String(cents * 1000), asset: USDC[network], payTo, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }],
        origin,
      });
    }
    return rows;
  };
  const hasOpenapi = (i) => i % 3 === 1;
  const docs = (i, ver = 0) => {
    const rows = rowsOf(i, ver);
    const host = new URL(origins[i]).host;
    const manifest = JSON.stringify({
      x402Version: 2, name: `${host.split(".")[0]} tools`, description: `Paid tools at ${host}.`, homepage: origins[i],
      // `unpriced(i)`: a seller whose manifest names its routes and nothing of
      // their price or chains, so every figure on its rows is a live 402's.
      resources: rows.map((r) => (unpriced?.(i)
        ? { resource: `${origins[i]}${r.path}`, method: r.method, name: r.name, description: r.description, inputSchema: r.schema }
        : { resource: `${origins[i]}${r.path}`, method: r.method, name: r.name, description: r.description, price: `$${r.usd}`, inputSchema: r.schema, accepts: r.accepts })),
    });
    let openapi = null;
    if (hasOpenapi(i)) {
      const paths = {};
      for (const r of rows) {
        const op = { operationId: r.name.replace(/\s+/g, "_"), summary: r.name, description: r.description, "x-payment-info": { price: String(r.usd), currency: "USDC", network: "base" }, responses: { 200: { description: "ok" }, 402: { description: "Payment Required" } } };
        if (r.method === "POST") op.requestBody = { content: { "application/json": { schema: r.schema } } };
        else op.parameters = Object.entries(r.schema.properties).map(([name, s]) => ({ name, in: "query", required: r.schema.required.includes(name), description: s.description, schema: { type: s.type } }));
        (paths[r.path] ||= {})[r.method.toLowerCase()] = op;
      }
      openapi = JSON.stringify({ openapi: "3.1.0", info: { title: `${host} API`, version: "1.0.0" }, servers: [{ url: origins[i] }], paths });
    }
    return { manifest, openapi };
  };
  const accepts402 = (i) => rowsOf(i, 0)[0].accepts;
  return { origins, sizes, words, docs, hasOpenapi, accepts402, totalTools: sizes.reduce((a, b) => a + b, 0) };
}

/** A few hundred route queries over the fixture's own words (deterministic). */
export function probeQueries(words, n = 300, seed = 99) {
  const rnd = seededRng(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const k = 1 + Math.floor(rnd() * 3);
    const q = [];
    for (let j = 0; j < k; j++) q.push(j === 0 && i % 3 === 0 ? HOT[Math.floor(rnd() * HOT.length)] : words[Math.floor(words.length * rnd() ** 3)]);
    if (i % 7 === 0) q.splice(1, 0, STOP[i % STOP.length]);
    out.push(q.join(" "));
  }
  return out;
}
