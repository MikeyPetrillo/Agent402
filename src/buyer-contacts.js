// Which buyer contact points the service holds, by product: counts only.
//
// The operator reads this (GET /__operator/buyer-contacts.json) to know who
// can be written to when buyers have to be told something: a record with an
// email can be mailed, and a buyer who only ever paid from a wallet gave no
// address. Nothing here returns an address, a wallet or a record: each source
// hands back its rows (or a count) and only the tallies leave this module.
//
// A source is { product, read }. `read` returns an array of records (each
// counted, and counted as reachable when it holds an email), or
// { records, withEmail } when the store already knows its counts, or null
// when the product is off. A source that throws reads "unread", so a store
// that cannot be read is never shown as empty.

const hasEmail = (r) => typeof r?.email === "string" && /\S@\S/.test(r.email);
const whole = (n) => (Number.isFinite(Number(n)) && Number(n) >= 0 ? Math.floor(Number(n)) : null);

export async function buyerContactCounts(sources = []) {
  const products = [];
  for (const s of sources) {
    const product = String(s?.product || "").slice(0, 60);
    if (!product) continue;
    try {
      const got = await s.read();
      if (got == null) { products.push({ product, state: "off", records: 0, withEmail: 0 }); continue; }
      if (Array.isArray(got)) { products.push({ product, state: "ok", records: got.length, withEmail: got.filter(hasEmail).length }); continue; }
      const records = whole(got.records), withEmail = whole(got.withEmail);
      if (records == null || withEmail == null) throw new Error("no counts");
      products.push({ product, state: "ok", records, withEmail: Math.min(withEmail, records) });
    } catch {
      products.push({ product, state: "unread", records: null, withEmail: null });
    }
  }
  const read = products.filter((p) => p.state === "ok");
  return {
    products,
    totals: { records: read.reduce((n, p) => n + p.records, 0), withEmail: read.reduce((n, p) => n + p.withEmail, 0), unread: products.filter((p) => p.state === "unread").length },
    walletBuyers: "A buyer who paid only from a wallet gave no contact address; a notice for those buyers is a public page.",
  };
}
