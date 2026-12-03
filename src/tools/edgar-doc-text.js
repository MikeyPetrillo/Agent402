// Readable text from an EDGAR primary document (10-K, 10-Q, 8-K and their
// exhibits: HTML, inline XBRL, plain text). Pure, no imports, so the parse
// worker (edgar-parse-worker.js) loads it: these passes are regular
// expressions over a document a filer wrote, and the serving thread runs
// them only through edgar-offthread.js, under a deadline that ends the
// worker. filing-watch-kit.js and dossier-kit.js re-export both.

/** Strip a filing's HTML/iXBRL to readable text. Pure. */
export function filingText(html) {
  return String(html || "")
    // Inline XBRL keeps its context/unit definitions in a hidden <ix:header>;
    // as text it is member ids and CIKs, not prose.
    .replace(/<ix:header[^>]*>[\s\S]*?<\/ix:header>/gi, " ")
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|tr|li|h\d|table|br)>/gi, " \n")
    .replace(/<[^>]+>/g, " ")
    // Entities: `&amp;` is decoded LAST so an encoded "&amp;lt;" cannot be
    // double-unescaped into a "<" (CodeQL js/double-escaping).
    .replace(/&nbsp;|&#160;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#8217;|&rsquo;/g, "'").replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"').replace(/&#\d+;|&(?!amp;)[a-z]+;/gi, " ").replace(/&amp;/g, "&")
    .replace(/[ \t\r\f\v]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{2,}/g, "\n").trim();
}

/** Tag-free text from an EDGAR primary document (.htm inline XBRL, .txt, .xml).
 *  Splits on "<" and keeps what follows each tag's ">", so nothing a nested
 *  "<scr<script>ipt>" can survive; the inline-XBRL header and script/style
 *  blocks are dropped whole first because they are large and carry no prose. */
export function docToText(raw) {
  let s = String(raw || "");
  s = s.replace(/<\?xml[\s\S]*?\?>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ");
  s = s.replace(/<ix:header\b[\s\S]*?<\/ix:header\s*>/gi, " ");
  const parts = s.split("<");
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i], gt = seg.indexOf(">");
    // A block-level tag becomes a newline so paragraph boundaries survive.
    const sep = /^\s*\/?(p|div|tr|br|td|th|h[1-6]|li|table)\b/i.test(seg) ? "\n" : " ";
    out += sep + (gt >= 0 ? seg.slice(gt + 1) : "");
  }
  out = out.replace(/[<>]/g, " ");
  // ONE PASS over the entities, deliberately. A chain of .replace() calls
  // decodes its own output: `&amp;` became `&` first, so the literal text
  // `&amp;lt;` was then read as `&lt;` and turned into `(`. That is text the
  // filing never contained, produced by unescaping twice. A single pass cannot
  // do it, because what a replacement emits is never rescanned.
  //
  // Not a security bug here - this output is report prose and is escaped again
  // by the viewer, never interpolated into HTML - but the digest is supposed to
  // quote filings accurately, and quietly rewriting their characters is the
  // kind of wrong that is invisible until someone checks a quote against the
  // source.
  out = out.replace(/&(#x[0-9a-f]{1,6}|#\d{1,6}|[a-z]{2,10});/gi, (m, ent) => {
    const e = ent.toLowerCase();
    if (e === "nbsp" || e === "#160" || e === "#xa0") return " ";
    if (e === "amp" || e === "#38") return "&";
    if (e === "lt" || e === "#60") return "(";
    if (e === "gt" || e === "#62") return ")";
    if (e === "quot" || e === "#34") return '"';
    if (e === "apos" || e === "#39") return "'";
    // Decimal numeric references keep their previous behaviour: printable
    // codepoints decode, control characters become a space.
    if (/^#\d{1,6}$/.test(e)) {
      const n = Number(e.slice(1));
      return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : " ";
    }
    // Hex references other than &#xA0; were never decoded before and are left
    // exactly as they were, so this change alters no output it did not have to.
    if (e.startsWith("#x")) return m;
    return " ";   // any other named entity
  });
  return out.replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
