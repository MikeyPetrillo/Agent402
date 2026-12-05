// Preload for a server under test: every outbound fetch answers one body
// (HTTP 200 unless the parent names a status), so a suite reads what a tool makes of a source that answered
// without its data. No request leaves the host through fetch; a loopback
// request goes through. The parent sets the body over the IPC channel:
//   child.send({ sourceBody: "{}", sourceStatus: 200 })  -> { sourceBody: "set" }
// Loaded with `node --import ./scripts/lib/stub-source-preload.js src/server.js`
// by a boot that opens the channel (bootServer({ ipc: true })).
const realFetch = globalThis.fetch;
let body = "{}", status = 200;
globalThis.fetch = async (input, init) => {
  const url = String(input?.url ?? input);
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/.test(url)) return realFetch(input, init);
  return new Response(body, { status, headers: { "content-type": "application/json" } });
};
if (typeof process.send === "function") {
  process.on("message", (m) => {
    if (typeof m?.sourceBody !== "string") return;
    body = m.sourceBody;
    status = m.sourceStatus ?? 200;
    process.send({ sourceBody: "set" });
  });
  process.channel?.unref?.();
}
