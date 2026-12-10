// The JSON inside an agent-facing text answer that quotes outside sellers'
// text (src/listing-text.js fencedSellerData under SELLER_DATA_LEAD): the
// value inside the fence. A text with no fence is read as JSON whole.
export function sellerDataJson(text) {
  const s = String(text ?? "");
  const m = /^(`{3,})json\n([\s\S]*)\n\1$/m.exec(s.slice(s.indexOf("\n") + 1));
  return JSON.parse(m ? m[2] : s || "{}");
}
/** Whether `text` is the lead line and then one fence holding JSON. */
export function isFencedSellerData(text, lead) {
  const s = String(text ?? "");
  const nl = s.indexOf("\n");
  if (nl < 0 || s.slice(0, nl) !== lead) return false;
  const m = /^(`{3,})json\n([\s\S]*)\n\1$/.exec(s.slice(nl + 1));
  if (!m) return false;
  try { JSON.parse(m[2]); } catch { return false; }
  return !m[2].includes(m[1]);
}
