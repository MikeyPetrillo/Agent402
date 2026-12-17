// Exact-output tests for the agent-kit (token-count, text-chunk, json-validate,
// jsonl). Pure functions, no server needed.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { AGENT_TOOLS } from "../src/tools/agent-kit.js";

const tool = (slug) => AGENT_TOOLS.find((t) => t.slug === slug);
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };
const run = (slug, input) => tool(slug).handler(input);

// token-count: exact BPE
let r = await run("token-count", { text: "hello world", model: "gpt-4o" });
ok(r.tokens === 2 && r.encoding === "o200k_base", `token-count gpt-4o "hello world" = 2 (got ${r.tokens}, ${r.encoding})`);
for (const model of ["gpt-4o", "gpt-4"]) {
  const spelled = await run("token-count", { text: "what does <|endoftext|> mean", model }).catch((e) => ({ error: e.message }));
  ok(spelled.tokens > 6, `a control token spelled in the text is counted as text, ${model} (${spelled.tokens ?? spelled.error})`);
}
r = await run("token-count", { text: "hello world", model: "gpt-4" });
ok(r.tokens === 2 && r.encoding === "cl100k_base", `token-count gpt-4 cl100k (got ${r.tokens}, ${r.encoding})`);
r = await run("token-count", { text: "The quick brown fox jumps over the lazy dog", model: "gpt-4o" });
ok(r.tokens === 9 && r.characters === 43, `token-count sentence = 9 tokens / 43 chars (got ${r.tokens}/${r.characters})`);

// text-chunk: chars with overlap
r = await run("text-chunk", { text: "abcdefghij", size: 4, overlap: 1, unit: "chars" });
// "ghij" already reaches the end (index 9), so the old trailing "j" chunk was a
// redundant tail wholly contained in it — the fix drops it.
ok(JSON.stringify(r.chunks) === JSON.stringify(["abcd", "defg", "ghij"]), `text-chunk chars size4 overlap1 — no redundant tail (got ${JSON.stringify(r.chunks)})`);
// text-chunk: tokens round-trips back to original text when concatenated without overlap
r = await run("text-chunk", { text: "The quick brown fox jumps over the lazy dog", size: 3, overlap: 0, unit: "tokens" });
ok(r.chunks.join("") === "The quick brown fox jumps over the lazy dog", `text-chunk tokens reassembles original (got ${r.count} chunks)`);

// text-chunk: the answer is bounded before a chunk is built. The plan agrees
// with the walk, a split over either bound answers 400 with the figure, and
// the largest allowed splits still answer.
{
  const { chunkPlan, CHUNK_MAX_COUNT, CHUNK_MAX_OUTPUT_UNITS } = await import("../src/tools/agent-kit.js");
  const disagree = [];
  for (const n of [0, 1, 7, 10, 11, 64, 100]) for (const size of [1, 3, 4, 10, 64, 200]) for (let overlap = 0; overlap < Math.min(size, 6); overlap++) {
    const got = await run("text-chunk", { text: "x".repeat(n), size, overlap });
    const plan = chunkPlan(n, size, size - overlap);
    if (plan.count !== got.count || plan.total !== got.chunks.join("").length) disagree.push(`${n}/${size}/${overlap}: plan ${plan.count},${plan.total} walk ${got.count},${got.chunks.join("").length}`);
  }
  ok(disagree.length === 0, `text-chunk: the plan counts the chunks and their total length the walk makes (${disagree.slice(0, 3).join("; ") || "all agree"})`);
  const refusal = async (input) => { try { const out = await run("text-chunk", input); return { status: 200, count: out.count }; } catch (e) { return { status: e.statusCode, message: e.message }; } };
  const tooMany = await refusal({ text: "x".repeat(90_000), size: 1 });
  ok(tooMany.status === 400 && tooMany.message.includes("90000 chunks") && tooMany.message.includes(String(CHUNK_MAX_COUNT)), `text-chunk: size 1 over 90,000 characters is refused 400 with the count (${tooMany.status} ${tooMany.message})`);
  const t0 = Date.now(), heap0 = process.memoryUsage().heapUsed;
  const tooLong = await refusal({ text: "x".repeat(200_000), size: 100_000, overlap: 99_900 });
  ok(tooLong.status === 400 && /returns \d+ characters in all/.test(tooLong.message) && Date.now() - t0 < 1000 && process.memoryUsage().heapUsed - heap0 < 50_000_000, `text-chunk: an overlap that would repeat the text a thousand times is refused 400 before a chunk is built (${tooLong.status} ${tooLong.message})`);
  const tooLongTokens = await refusal({ text: "a ".repeat(100_000), size: 50_000, overlap: 49_900, unit: "tokens" });
  ok(tooLongTokens.status === 400 && /tokens in all/.test(tooLongTokens.message), `text-chunk: the same bound holds by tokens (${tooLongTokens.status} ${tooLongTokens.message})`);
  const atCount = await refusal({ text: "x".repeat(CHUNK_MAX_COUNT), size: 1 });
  const overCount = await refusal({ text: "x".repeat(CHUNK_MAX_COUNT + 1), size: 1 });
  ok(atCount.status === 200 && atCount.count === CHUNK_MAX_COUNT && overCount.status === 400, `text-chunk: exactly ${CHUNK_MAX_COUNT} chunks answer and one more is refused (${atCount.status}, ${overCount.status})`);
  const full = await refusal({ text: "x".repeat(200_000), size: 1000, overlap: 800 });
  ok(full.status === 200 && full.count === 996 && CHUNK_MAX_OUTPUT_UNITS >= 996 * 1000, `text-chunk: the largest text at 80% overlap still answers (${full.status}, ${full.count} chunks)`);
  const tool2 = tool("text-chunk");
  ok(tool2.description.includes(CHUNK_MAX_COUNT.toLocaleString("en-US")) && /200,000 characters/.test(tool2.discovery.inputSchema.properties.text.description) && !/500KB/.test(JSON.stringify(tool2.discovery.inputSchema)), "text-chunk: the description and schema state the bounds the handler holds");
}

// json-validate: pass + fail
r = run("json-validate", { data: { name: "x", age: 3 }, schema: { type: "object", required: ["name"], properties: { name: { type: "string" }, age: { type: "integer", minimum: 0 } } } });
ok(r.valid === true && r.errors.length === 0, `json-validate valid object`);
r = run("json-validate", { data: { age: -1 }, schema: { type: "object", required: ["name"], properties: { name: { type: "string" }, age: { type: "integer", minimum: 0 } } } });
ok(r.valid === false && r.errors.length === 2, `json-validate catches missing required + minimum (got ${JSON.stringify(r.errors)})`);
r = run("json-validate", { data: "nope@", schema: { type: "string", format: "email" } });
ok(r.valid === false, `json-validate rejects bad email format`);
r = run("json-validate", { data: "red", schema: { enum: ["red", "green", "blue"] } });
ok(r.valid === true, `json-validate enum pass`);
r = run("json-validate", { data: { a: 1, b: 2 }, schema: { type: "object", properties: { a: { type: "integer" } }, additionalProperties: false } });
ok(r.valid === false, `json-validate additionalProperties:false rejects extra key`);

// jsonl round-trip
r = run("jsonl", { data: [{ a: 1 }, { a: 2 }], mode: "to-jsonl" });
ok(r.result === '{"a":1}\n{"a":2}' && r.count === 2, `jsonl to-jsonl (got ${JSON.stringify(r.result)})`);
r = run("jsonl", { data: '{"a":1}\n{"a":2}\n', mode: "from-jsonl" });
ok(JSON.stringify(r.result) === '[{"a":1},{"a":2}]' && r.count === 2, `jsonl from-jsonl (got ${JSON.stringify(r.result)})`);

// A long text is tokenized in a worker: 90 KB of punctuation held the event loop
// 130 ms. The count and the chunks are the encoder's own.
{
  const { gapMeter } = await import("./lib/ours-clock.js");
  const { encode, decode } = await import("gpt-tokenizer/model/gpt-4o");
  const { jsonWork } = await import("../src/json-work.js");
  await jsonWork("tokens", { text: "up", o200k: true, split: null }); // the thread and its tables are loaded before the timing
  for (const text of ["..".repeat(45_000), "The quick <|endoftext|> brown fox h\u00e9 \u{1f600}. ".repeat(400)]) {
    const want = encode(text, { disallowedSpecial: new Set() });
    const g = gapMeter(2, { lessCollector: true });
    await new Promise((res) => setTimeout(res, 10));
    const counted = await run("token-count", { text });
    await new Promise((res) => setTimeout(res, 10));
    const { worstLessCollector: worst } = g.stop();
    ok(counted.tokens === want.length && worst < 60, `token-count of ${text.length} characters is the encoder's (${counted.tokens}) and holds the loop ${worst.toFixed(0)} ms at most (bound 60)`);
    const split = await run("text-chunk", { text, unit: "tokens", size: 500, overlap: 100 });
    ok(split.chunks[0] === decode(want.slice(0, 500)) && split.chunks[1] === decode(want.slice(400, 900)) && split.count === Math.ceil((want.length - 500) / 400) + 1, `text-chunk by tokens splits it as before (${split.count} chunks)`);
  }
  let e = null; try { await run("text-chunk", { text: "a b ".repeat(5000), unit: "tokens", size: 2, overlap: 1 }); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && /a call returns at most/.test(e.message), `a split past the bound is still refused (${e?.message.slice(0, 60)})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
