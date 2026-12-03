// The live speech model and voice list (src/speech-live-voices.js) and the
// guard the speech routes apply from it. Offline: the list is a fixture in
// the upstream's own shape, served by a stub fetch.
//   - the read: parsed, bounded (bytes, entries, voices), one failure keeps
//     the last good read, and age ends it;
//   - /v1/audio/speech: with no fresh list the walk is the tables' own; a
//     fresh list drops a link it says cannot speak the call, accepts a voice
//     it names that the table lacks, and never empties a walk;
//   - /api/tts: a backup the list rules out is not called.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
delete process.env.OPENROUTER_SPEECH_MODELS_URL;
const L = await import("../src/speech-live-voices.js");
const { SPEECH_MODELS, validateSpeechRequest } = await import("../src/tools/llm-gateway-kit.js");
const { TTS_TOOLS, TTS_BACKUP_MODELS, ttsBackupEntry, __resetTtsBreakerForTest } = await import("../src/tools/tts-kit.js");
const { costsOrStandInFromCatalog } = await import("./lib/stand-in-costs.js");
await costsOrStandInFromCatalog("test-speech-live-voices");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const quiet = console.warn; console.warn = () => {};

// The upstream's row shape (read 2026-12-01): voices under the speech output
// modality's supported_parameters.voice, an enum.
const row = (id, voices, extra = {}) => ({ id, name: id, output_modalities: [{ type: "speech", supported_parameters: { voice: voices === undefined ? undefined : { type: "enum", values: voices }, response_format: { type: "enum", values: ["mp3", "pcm"] } } }], ...extra });
const tableRows = () => SPEECH_MODELS.map((m) => row(m.id, [...m.voices]));
const filler = (n) => Array.from({ length: n }, (_, i) => row(`fixture/voice-model-${i}`, ["a", "b"]));
const reply = (body, { status = 200, headers = {} } = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status < 400, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => text };
};
const stream = (text) => ({ ok: true, status: 200, headers: { get: () => null }, body: new Response(text).body, text: async () => { throw new Error("the stream is the read"); } });
const serve = (r) => { const calls = []; return { calls, fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); if (typeof r === "function") return r(); return r; } }; };

// ---- the read ----
L._setSpeechListForTest(null);
ok(L.liveSpeechModel(SPEECH_MODELS[0].id) === null && L.liveSpeechAllows("any/model", "any") && !L.liveSpeechHasVoice(SPEECH_MODELS[0].id, "alloy"), "no read yet: nothing is known, every link is allowed, no voice is added");
{
  const s = serve(reply({ data: [...tableRows(), ...filler(3)] }));
  ok(await L.refreshSpeechList({ fetchImpl: s.fetchImpl }) === true, "a list in the upstream's shape is read");
  ok(s.calls.length === 1 && s.calls[0].url === "https://openrouter.ai/api/v1/audio/speech/models" && !("authorization" in Object.fromEntries(Object.entries(s.calls[0].init.headers).map(([k, v]) => [k.toLowerCase(), v]))) && s.calls[0].init.signal instanceof AbortSignal,
    "one read of the public list address, with no key and a timeout");
  const first = SPEECH_MODELS[0], aVoice = [...first.voices][0];
  ok(L.liveSpeechModel(first.id)?.listed === true && L.liveSpeechHasVoice(first.id, aVoice) && L.liveSpeechModel("gone/model")?.listed === false, "a listed model reads listed with its voices; an absent one reads unlisted");
  ok(L.liveSpeechAllows(first.id, aVoice) && !L.liveSpeechAllows(first.id, "no_such_voice") && !L.liveSpeechAllows("gone/model", "x"), "a link is allowed for a voice the list names, not for one it does not, not for a model it lacks");
  const before = L.liveSpeechModel(first.id);
  // Failures keep the last good read.
  for (const [why, r] of [
    ["an HTTP error", reply({}, { status: 503 })],
    ["a body that is not JSON", reply("<html>")],
    ["an implausibly small list", reply({ data: tableRows().slice(0, L.SPEECH_LIST_MIN_ENTRIES - 1) })],
    ["a list over the entry cap", reply({ data: filler(L.SPEECH_LIST_MAX_MODELS + 1) })],
    ["a declared length over the byte cap", reply({ data: tableRows() }, { headers: { "content-length": String(L.SPEECH_LIST_MAX_BYTES + 1) } })],
    ["a body over the byte cap", reply(JSON.stringify({ data: [...tableRows(), ...filler(3)], pad: "x".repeat(L.SPEECH_LIST_MAX_BYTES) }))],
    ["a streamed body over the byte cap", stream(JSON.stringify({ data: [...tableRows(), ...filler(3)], pad: "x".repeat(L.SPEECH_LIST_MAX_BYTES) }))],
    ["a fetch that throws", () => { throw new Error("no route"); }],
  ]) {
    const f = serve(r);
    const read = await L.refreshSpeechList({ fetchImpl: f.fetchImpl });
    ok(read === false && L.liveSpeechModel(first.id)?.voices === before.voices, `${why}: not read, and the last good read stays`);
  }
  ok(await L.refreshSpeechList({ fetchImpl: serve(stream(JSON.stringify({ data: [...tableRows(), ...filler(3)] }))).fetchImpl }) === true && L.liveSpeechHasVoice(first.id, aVoice), "control: a streamed body under the cap is read");
  // Per model: an unusable voice list leaves that model to the tables.
  const s2 = serve(reply({ data: [
    row(SPEECH_MODELS[0].id, undefined), row(SPEECH_MODELS[1].id, ["ok", 7]), row(SPEECH_MODELS[2].id, Array.from({ length: L.SPEECH_LIST_MAX_VOICES + 1 }, (_, i) => `v${i}`)),
    { id: SPEECH_MODELS[3].id, output_modalities: [{ type: "speech", supported_parameters: { voice: { type: "unknown" } } }] }, ...filler(4),
  ] }));
  await L.refreshSpeechList({ fetchImpl: s2.fetchImpl });
  ok([0, 1, 2, 3].every((i) => { const m = L.liveSpeechModel(SPEECH_MODELS[i].id); return m?.listed === true && m.voices === null && L.liveSpeechAllows(SPEECH_MODELS[i].id, "anything"); }),
    "a model whose voice list is absent, mixed, over the cap or not an enum reads listed with no voices: its table decides");
  const s3 = serve(reply({ data: [...tableRows(), ...filler(3)] }));
  await L.refreshSpeechList({ fetchImpl: s3.fetchImpl, keep: (id) => id === first.id });
  ok(L.liveSpeechModel(first.id)?.voices?.size === first.voices.size && L.liveSpeechModel(SPEECH_MODELS[1].id)?.voices === null && L.liveSpeechModel(SPEECH_MODELS[1].id)?.listed === true, "keep() bounds what is held: other models read listed, voices left to their tables");
  // Age ends it.
  const now = Date.now();
  L._setSpeechListForTest({ [first.id]: [aVoice] }, now - L.SPEECH_LIST_MAX_AGE_MS - 1);
  ok(L.liveSpeechModel(first.id, now) === null && L.liveSpeechAllows(first.id, "no_such_voice", now), "a read older than the age limit is not used");
  L._setSpeechListForTest({ [first.id]: [aVoice] }, now - L.SPEECH_LIST_MAX_AGE_MS + 1000);
  ok(L.liveSpeechModel(first.id, now)?.listed === true, "control: just inside the age limit it is");
}
{
  const env = (o) => ({ ...o });
  ok(!L.speechListWanted(env({})) && !L.speechListWanted(env({ OPENROUTER_API_KEY: "k" })) && !L.speechListWanted(env({ NODE_ENV: "production" })), "the list is not read without a key, or outside production");
  ok(L.speechListWanted(env({ OPENROUTER_API_KEY: "k", NODE_ENV: "production" })) && L.speechListWanted(env({ OPENROUTER_SPEECH_MODELS_URL: "http://127.0.0.1:1/x" })) && !L.speechListWanted(env({ OPENROUTER_API_KEY: "k", NODE_ENV: "production", X402_SYNC_ON_START: "false" })),
    "it is read in production with a key, or from a stub address; the boot-read switch turns it off");
}

// ---- /v1/audio/speech ----
const models = (input) => validateSpeechRequest(input).bodies.map((b) => b.model);
const CHAIN = SPEECH_MODELS.map((m) => m.id);
const full = () => Object.fromEntries(SPEECH_MODELS.map((m) => [m.id, [...m.voices]]));
L._setSpeechListForTest(null);
ok(models({ input: "hi" }).join() === CHAIN.join(), "no fresh list: the walk is the whole chain, as the tables give it");
L._setSpeechListForTest(full());
ok(models({ input: "hi" }).join() === CHAIN.join(), "a list that agrees with the tables changes nothing");
{
  const gone = { ...full() }; delete gone[CHAIN[1]];
  L._setSpeechListForTest(gone);
  ok(models({ input: "hi" }).join() === CHAIN.filter((id) => id !== CHAIN[1]).join(), `a link the list no longer carries is left out of the walk (${CHAIN[1]})`);
  const third = SPEECH_MODELS[2];
  const noVoice = { ...full(), [third.id]: [...third.voices].filter((v) => v !== third.map.alloy) };
  L._setSpeechListForTest(noVoice);
  ok(models({ input: "hi" }).join() === CHAIN.filter((id) => id !== third.id).join(), "a link whose voice for this call the list no longer names is left out");
  const other = Object.keys(third.map).find((k) => third.map[k] !== third.map.alloy);
  ok(models({ input: "hi", voice: other }).includes(third.id), "...and still walked for a voice the list does name");
  ok(models({ input: "hi", model: third.id })[0] !== third.id && models({ input: "hi", model: third.id }).length === CHAIN.length - 1, "a named model the list rules out for this voice is left out too; the rest of the chain serves");
  L._setSpeechListForTest(Object.fromEntries(CHAIN.map((id) => [id, ["none_of_ours"]])));
  ok(models({ input: "hi" }).join() === CHAIN.join(), "a list that would rule out every link leaves the walk as the tables give it");
  L._setSpeechListForTest(Object.fromEntries([[CHAIN[0], [...SPEECH_MODELS[0].voices]], ...["a/b", "c/d", "e/f", "g/h"].map((id) => [id, ["x"]])]));
  ok(models({ input: "hi" }).join() === CHAIN[0], "control: with one link the list still carries, that link is the walk");
}
{
  // A voice the list names for a model and its table lacks.
  const NEW = "fixture_new_voice";
  const owner = SPEECH_MODELS[0];
  L._setSpeechListForTest(null);
  let e = null; try { validateSpeechRequest({ input: "hi", voice: NEW }); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && /"voice"/.test(e.message), "control: with no fresh list a voice no table has is a 400");
  L._setSpeechListForTest({ ...full(), [owner.id]: [...owner.voices, NEW] });
  const b = validateSpeechRequest({ input: "hi", voice: NEW }).bodies;
  ok(b[0].model === owner.id && b[0].voice === NEW, "a voice the fresh list names for a model is accepted and sent to that model as itself");
  ok(b.slice(1).every((x) => x.voice === SPEECH_MODELS.find((m) => m.id === x.model).map.alloy), "the other links fall back to their own default voice for it");
}
L._setSpeechListForTest(null);

// ---- /api/tts backups ----
{
  process.env.OPENROUTER_API_KEY = "test-or-key";
  const realFetch = globalThis.fetch;
  const tts = TTS_TOOLS.find((t) => t.slug === "tts");
  const audio = { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(Buffer.from("ID3backup")).buffer, text: async () => "" };
  const down = { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0), text: async () => "{}" };
  const run = async () => {
    const sent = [];
    __resetTtsBreakerForTest();
    globalThis.fetch = async (_url, init) => { const m = JSON.parse(init.body).model; sent.push(m); return m.startsWith("elevenlabs/") ? down : audio; };
    try { const r = await tts.handler({ text: "hi" }); return { model: r.model, backups: sent.filter((m) => !m.startsWith("elevenlabs/")) }; } finally { globalThis.fetch = realFetch; }
  };
  const [B0, B1] = TTS_BACKUP_MODELS;
  L._setSpeechListForTest(null);
  const a = await run();
  ok(a.model === B0 && a.backups.join() === B0, `control: with no fresh list the first backup serves an outage (${a.model})`);
  const liveBackups = Object.fromEntries(TTS_BACKUP_MODELS.map((id) => [id, [...ttsBackupEntry(id).voices]]));
  L._setSpeechListForTest({ ...liveBackups, [B0]: ["none_of_ours"] });
  const b = await run();
  ok(b.model === B1 && b.backups.join() === B1, `a backup the list rules out for the voice is not called; the next one serves (${b.backups.join(" > ")})`);
  const gone = { ...liveBackups }; delete gone[B0];
  L._setSpeechListForTest(gone);
  const c = await run();
  ok(c.model === B1 && !c.backups.includes(B0), "a backup gone from the list is not called either");
  L._setSpeechListForTest(null);
}

console.warn = quiet;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
