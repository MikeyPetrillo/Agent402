// Readers for the XML a filer writes to EDGAR (13F information tables, Form
// 3/4/5 and 144 ownership forms), in time linear in the document.
//
// The shapes read here were taken with lazy regular expressions of the form
// /<tag>([\s\S]*?)<\/tag>/. Such a pattern restarts its scan at every opening
// tag that has no closing tag after it, so a document of N unclosed openings
// costs N times its own length: 2.8 MB of unclosed <infoTable> starts held the
// thread for 32 s. Each function below returns exactly what its expression
// returned (the same leftmost opening, the same first closing after it, the
// same order), found with one forward search per tag: a closing tag that is
// absent after one opening is absent after every later one, so the first
// failed search ends the read. Pure, no imports: the parse worker loads it.

const PREFIX = "(?:[A-Za-z0-9_]+:)?";
const tokenCache = new Map();
/** The global, case-insensitive opening and closing tokens of a tag that may
 *  carry a namespace prefix (<ns1:value>...</ns1:value>). */
function prefixedTokens(name) {
  let t = tokenCache.get(name);
  if (!t) {
    t = { open: new RegExp(`<${PREFIX}${name}>`, "gi"), close: new RegExp(`<\\/${PREFIX}${name}>`, "gi") };
    tokenCache.set(name, t);
  }
  return t;
}
function search(re, s, from) {
  re.lastIndex = from;
  const m = re.exec(s);
  return m ? { at: m.index, end: m.index + m[0].length } : null;
}

/** Every element `name` (any namespace prefix, any case) in `xml`, as the
 *  inner text, in document order: what
 *  xml.matchAll(/<(?:p:)?name>([\s\S]*?)<\/(?:p:)?name>/gi) yields as m[1]. */
export function* prefixedElements(xml, name) {
  const s = String(xml);
  const { open, close } = prefixedTokens(name);
  let p = 0;
  for (;;) {
    const o = search(open, s, p);
    if (!o) return;
    const c = search(close, s, o.end);
    if (!c) return;
    yield s.slice(o.end, c.at);
    p = c.end;
  }
}

/** The first element `name` (any prefix, any case) in `xml`, trimmed, or
 *  null: what xml.match(/<(?:p:)?name>([\s\S]*?)<\/(?:p:)?name>/i)?.[1].trim()
 *  gives. */
export function prefixedElement(xml, name) {
  const s = String(xml);
  const { open, close } = prefixedTokens(name);
  const o = search(open, s, 0);
  if (!o) return null;
  const c = search(close, s, o.end);
  if (!c) return null;
  // A filer may wrap a value in a CDATA section (an issuer name holding "&"):
  // the value is the section's text, never the markup around it.
  const v = s.slice(o.end, c.at).trim();
  return v.startsWith("<![CDATA[") && v.endsWith("]]>") ? v.slice(9, -3).trim() : v;
}

// SEC Form 13F's <value> field unit changed effective 2023-01-03: pre-cutoff
// it's thousands of USD, post-cutoff it's whole USD. Pick the multiplier from
// the filing's reportDate so callers see actual dollars either way.
function valueMultiplierFor(reportDate) {
  if (typeof reportDate !== "string") return 1000; // assume old format if unknown
  return reportDate >= "2023-01-03" ? 1 : 1000;
}

/** One holding row from the inner text of one <infoTable> block. */
function infoTableRow(block, mult) {
  const rawValue = prefixedElement(block, "value");
  const shrs = prefixedElement(block, "sshPrnamt");
  const shrsType = prefixedElement(block, "sshPrnamtType");
  const valNum = rawValue != null ? Number(rawValue) : null;
  const sole = prefixedElement(block, "Sole");
  const shared = prefixedElement(block, "Shared");
  const none = prefixedElement(block, "None");
  return {
    issuer: prefixedElement(block, "nameOfIssuer"),
    titleOfClass: prefixedElement(block, "titleOfClass"),
    cusip: prefixedElement(block, "cusip"),
    // valueUsd: whole USD regardless of filing era. valueRaw: the XML's
    // literal value field (in whatever unit that era used) for audit.
    valueUsd: valNum != null ? valNum * mult : null,
    valueRaw: valNum,
    shares: shrs != null ? Number(shrs) : null,
    sharesOrPrincipalAmountType: shrsType,
    putCall: prefixedElement(block, "putCall"),
    investmentDiscretion: prefixedElement(block, "investmentDiscretion"),
    votingSole: sole != null ? Number(sole) : null,
    votingShared: shared != null ? Number(shared) : null,
    votingNone: none != null ? Number(none) : null,
  };
}

/** The rows of a 13F information table (one per <infoTable> block,
 *  namespace-agnostic), in document order. A table listing more than
 *  `maxRows` blocks throws (the parse worker bounds what it hands back). */
export function parse13fInformationTable(xml, reportDate, { maxRows = Infinity } = {}) {
  const mult = valueMultiplierFor(reportDate);
  const rows = [];
  for (const block of prefixedElements(xml, "infoTable")) {
    if (rows.length >= maxRows) throw new Error(`the table lists more than ${maxRows} holdings`);
    rows.push(infoTableRow(block, mult));
  }
  return rows;
}

/** The first <infoTable>...</infoTable> block in `s` at or after `from`, with
 *  its span, or null when no complete block follows. What
 *  s.slice(from).match(/<(?:p:)?infoTable>([\s\S]*?)<\/(?:p:)?infoTable>/i)
 *  finds, in linear time (the streaming holder scan reads blocks this way). */
export function nextInfoTableBlock(s, from = 0) {
  const { open, close } = prefixedTokens("infoTable");
  const o = search(open, s, from);
  if (!o) return null;
  const c = search(close, s, o.end);
  if (!c) return null;
  return { at: o.at, end: c.end, inner: s.slice(o.end, c.at) };
}

/** The first <name>...</name> (exact case, no prefix, no attributes) inner
 *  text, untrimmed, or "": xml.match(/<name>([\s\S]*?)<\/name>/)?.[1] ?? "". */
export function exactElementText(xml, name) {
  const s = String(xml);
  const open = `<${name}>`, close = `</${name}>`;
  const i = s.indexOf(open);
  if (i < 0) return "";
  const j = s.indexOf(close, i + open.length);
  return j < 0 ? "" : s.slice(i + open.length, j);
}

const WS = /\s/;
/** Every <name ...>...</name> (exact case; the opening tag may carry
 *  attributes after whitespace) as inner text, in document order: what
 *  xml.matchAll(/<name(?:\s[^>]*)?>([\s\S]*?)<\/name>/g) yields as m[1]. */
export function exactElements(xml, name) {
  const s = String(xml);
  const head = `<${name}`, close = `</${name}>`;
  const out = [];
  let p = 0;
  for (;;) {
    const i = s.indexOf(head, p);
    if (i < 0) return out;
    const k = i + head.length;
    let openEnd;
    if (s[k] === ">") openEnd = k + 1;
    else if (k < s.length && WS.test(s[k])) {
      // [^>]* runs to the first ">"; with none left, no later opening closes either.
      const gt = s.indexOf(">", k + 1);
      if (gt < 0) return out;
      openEnd = gt + 1;
    } else { p = i + 1; continue; }
    const j = s.indexOf(close, openEnd);
    if (j < 0) return out;
    out.push(s.slice(openEnd, j));
    p = j + close.length;
  }
}

/** s.replace(/<[^>]+>/g, replacement) for a plain replacement string, in
 *  linear time. */
export function replaceAngleTags(s, replacement) {
  const str = String(s);
  let out = "";
  let p = 0;
  let from = 0;
  for (;;) {
    const i = str.indexOf("<", from);
    if (i < 0) break;
    const gt = str.indexOf(">", i + 1);
    if (gt < 0) break; // no ">" after this "<": no later "<" closes either
    if (gt === i + 1) { from = i + 1; continue; } // "<>" holds no character
    out += str.slice(p, i) + replacement;
    p = gt + 1;
    from = p;
  }
  return out + str.slice(p);
}
