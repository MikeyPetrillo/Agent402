// Preloaded into a booted server (--import): puts one entry into the seller
// index when the suite asks over IPC, as a registration's read does, with no
// outside request. Message { listSeller: origin, entry }; answers { listed }.
process.on("message", async (m) => {
  if (!m?.listSeller) return;
  const { _cacheForTests } = await import("../../src/x402-index.js");
  _cacheForTests().set(m.listSeller, { ...m.entry, fetchedAt: Date.now() });
  process.send({ listed: m.listSeller });
});
process.channel?.unref?.();
