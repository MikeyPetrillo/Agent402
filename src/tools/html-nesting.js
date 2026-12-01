// How deep a piece of HTML nests its elements, read in one pass over the text
// with no parser, so a page that would hold the HTML worker for its whole time
// limit (./html-pool.js: the parse is superlinear in depth) is refused before
// the parse instead of after it.
//
// The figure is meant as a floor, not a ceiling. The pass follows the rules by
// which an HTML parser closes elements on its own (a paragraph at the next
// block, a list item at the next item, a cell at the next cell, a link at the
// next link), leaves out what a parser moves, drops or builds by other rules
// (elements straight inside a table, a select, svg and math, the
// text of a script), and stops counting what a parser may later move (the
// elements between a formatting element and a block opened inside it). So
// markup with missing or stray end tags is read no deeper than a parser builds
// it: scripts/test-html-pool.js holds the pass to that against the parser
// itself on generated tag soup. One rule is only approximated, the parser's
// repair of formatting elements closed across blocks: on soup made to stress
// it the pass has read one level deeper than the parser on about one page in
// a few thousand, never more, which a bound of hundreds of levels absorbs.
const set = (s) => new Set(s.split(" "));
const VOID = set("area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr");
// Never an element the body tree nests content under as written.
const NOT_NESTED = set("html head body colgroup");
// Read as text up to the element's own end tag: the raw-text elements, and
// the ones whose inside a parser builds by other rules (a select, a template,
// svg and math), which this pass leaves uncounted.
const OPAQUE = set("script style textarea title xmp iframe noembed noframes svg math");
const FOREIGN = set("svg math");
// A start tag of one of these inside svg or math ends the foreign content there.
const FOREIGN_BREAKOUT = /<(?:b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|embed|font|h[1-6]|head|hr|i|img|li|listing|menu|meta|nobr|ol|p|pre|ruby|s|small|span|strong|strike|sub|sup|table|tt|u|ul|var)(?=[\s/>])/i;
const OPAQUE_END = new Map([...OPAQUE].map((name) => [name, new RegExp(`</${name}(?=[\\s/>])`, "gi")]));
const FRAMESET_TAG = /<frameset(?=[\s/>])/gi;
// A select ends at its end tag, at another select, or at a form control.
const SELECT_END = /<(\/?select|input|keygen|textarea|script|template)(?=[\s/>])/gi;
// A start tag of one of these closes an open paragraph.
const CLOSES_P = set("address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer header hgroup main menu nav ol p search section summary ul h1 h2 h3 h4 h5 h6 pre listing form table hr li dd dt xmp plaintext");
const HEADING = set("h1 h2 h3 h4 h5 h6");
// Where a search for an element to close stops.
const SCOPE = set("applet caption table td th marquee object template");
const BUTTON_SCOPE = new Set([...SCOPE, "button"]);
// The parser's "special" elements: an end tag of an ordinary element does not reach past one.
const SPECIAL = set("address applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir div dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input keygen li link listing main marquee menu meta nav noembed noframes noscript object ol p param plaintext pre script search section select source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp");
// What a list item's search stops at: the special elements less address, div and p.
const LI_STOP = new Set([...SPECIAL].filter((x) => x !== "address" && x !== "div" && x !== "p"));
// Formatting elements: an end tag closes its element and all inside it here
// (a parser may keep some of that open, never more).
const FORMATTING = set("a b big code em font i nobr s small strike strong tt u");
const TABLE_CELL = set("td th caption");
const TABLE_PART = set("tr thead tbody tfoot td th caption");
const ROW_PART = set("tr thead tbody tfoot");
const RUBY_PART = set("rb rt rtc rp");
// A second one closes the first (links, buttons, no-break runs, options).
const ONE_AT_A_TIME = set("a button nobr option optgroup");
// A start tag that ends the time a frameset may still replace the body.
const NOT_FRAMESET_OK = set("li dd dt button applet marquee object table pre listing area br embed img keygen wbr input hr textarea xmp iframe select");
const P = set("p"), LI = set("li"), DD_DT = set("dd dt");

/** The deepest nesting the HTML tools read. */
export const HTML_MAX_NESTING = 512;

const isNameStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/**
 * A floor on the nesting depth of `html`. The pass stops as soon as the depth
 * passes `stopAt` (and returns that depth), so its work is bounded by the
 * length of the text however deep the markup goes.
 */
export function htmlNestingDepth(html, { stopAt = HTML_MAX_NESTING } = {}) {
  const s = typeof html === "string" ? html : "";
  const n = s.length;
  const stack = [];
  const counted = []; // per stack entry: does it count toward the depth?
  const open = new Map(); // name -> how many are on the stack
  // A parser may later move a block out from under a formatting element it
  // opened in, leaving behind everything between the two. So once a block
  // opens, the entries from the lowest open formatting element up to it stop
  // counting. `uncountedBelow` is the height under which that is already done.
  let formattingBase = -1; // stack position of the lowest formatting element still counted, or -1
  let reopenedBase = Infinity; // the lowest height a reopened formatting element may sit at, no block above it yet
  // A formatting element closed along with a block is opened again by a
  // parser for what follows, so its own end tag still closes that: `reopened`
  // holds, per name, the lowest height the stack has had since.
  const reopened = new Map();
  let depth = 0;
  let max = 0;
  let i = 0;
  let framesetOk = true; // a frameset still replaces everything read so far
  let textFrom = 0;
  const push = (name, counts = true) => {
    if (counts && SPECIAL.has(name) && (formattingBase >= 0 || reopenedBase < stack.length)) {
      for (let k = Math.min(formattingBase >= 0 ? formattingBase : Infinity, reopenedBase); k < stack.length; k++) if (counted[k]) { counted[k] = false; depth--; }
      formattingBase = -1;
      reopenedBase = Infinity;
    }
    if (counts && formattingBase < 0 && FORMATTING.has(name)) formattingBase = stack.length;
    stack.push(name);
    counted.push(counts);
    if (counts) depth++;
    open.set(name, (open.get(name) || 0) + 1);
  };
  const pop = (own = false) => {
    const name = stack.pop();
    if (counted.pop()) depth--;
    if (formattingBase >= stack.length) formattingBase = -1;
    const left = open.get(name) - 1;
    if (left) open.set(name, left); else open.delete(name);
    if (!own && FORMATTING.has(name)) { reopened.set(name, stack.length); reopenedBase = Math.min(reopenedBase, stack.length); }
    if (reopenedBase !== Infinity && reopenedBase > stack.length) reopenedBase = stack.length;
    for (const [ghost, height] of reopened) if (height > stack.length) reopened.set(ghost, stack.length);
  };
  const popThrough = (at) => { while (stack.length > at) pop(); };
  const anyOpen = (names) => { for (const name of names) if (open.has(name)) return true; return false; };
  // Close the nearest open `names` element (and all inside it) unless one of `stops` comes first.
  const closeNearest = (names, stops) => {
    if (!anyOpen(names)) return;
    for (let k = stack.length - 1; k >= 0; k--) {
      if (names.has(stack[k])) { popThrough(k); return; }
      if (stops && stops.has(stack[k])) return;
    }
  };
  // The text from `from` on is left unread (an element this pass does not
  // look inside never ended). A frameset in it could still replace the body.
  const unread = (from) => { if (framesetOk) { FRAMESET_TAG.lastIndex = from; if (FRAMESET_TAG.test(s)) return 0; } return max; };
  // Straight inside a table (no cell or caption open in it): a parser moves ordinary elements out.
  const inTableOutsideCell = () => {
    if (!open.has("table")) return false;
    for (let k = stack.length - 1; k >= 0; k--) {
      if (TABLE_CELL.has(stack[k])) return false;
      if (stack[k] === "table") return true;
    }
    return false;
  };
  while (i < n) {
    i = s.indexOf("<", i);
    if (i < 0) break;
    if (framesetOk) { for (let k = textFrom; k < i; k++) if (!isSpace(s.charCodeAt(k))) { framesetOk = false; break; } }
    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4);
      if (end < 0) break;
      i = textFrom = end + 3;
      continue;
    }
    const closing = s.charCodeAt(i + 1) === 47;
    let j = i + (closing ? 2 : 1);
    if (!isNameStart(s.charCodeAt(j))) { i = j; continue; } // text, a doctype, a processing instruction
    const nameStart = j;
    for (; j < n; j++) { const c = s.charCodeAt(j); if (isSpace(c) || c === 47 || c === 62) break; }
    const name = s.slice(nameStart, j).toLowerCase();
    // The rest of the tag: attributes, a quoted value read to its closing quote.
    for (; j < n; j++) {
      const c = s.charCodeAt(j);
      if (c === 62) break;
      if (c === 61) {
        let k = j + 1;
        while (k < n && isSpace(s.charCodeAt(k))) k++;
        const q = s.charCodeAt(k);
        if (q === 34 || q === 39) {
          const end = s.indexOf(q === 34 ? '"' : "'", k + 1);
          if (end < 0) return max; // an unclosed quote takes the rest of the text
          j = end;
        } else j = k - 1;
      }
    }
    if (j >= n) break;
    i = textFrom = j + 1;
    if (closing) {
      // The end of a row or a row group closes the cell left open in its table.
      if (ROW_PART.has(name)) { const table = stack.lastIndexOf("table"); if (table >= 0) popThrough(table + 1); continue; }
      if (FORMATTING.has(name)) {
        // Its own element when that is open, else the one a parser opened again for it.
        const at = open.has(name) ? stack.lastIndexOf(name) : reopened.has(name) ? reopened.get(name) : -1;
        reopened.delete(name);
        if (at >= 0) { popThrough(at + (open.has(name) ? 1 : 0)); if (open.has(name) && stack.length === at + 1) pop(true); }
        continue;
      }
      if (!open.has(name)) continue;
      // A formatting or table end tag closes its element and all inside it. A
      // block's end tag does so unless a scope boundary comes first, and an
      // ordinary element's unless a block does.
      if (TABLE_PART.has(name) || name === "table" || name === "template") popThrough(stack.lastIndexOf(name));
      else if (HEADING.has(name)) closeNearest(HEADING, SCOPE);
      else closeNearest(new Set([name]), SPECIAL.has(name) ? SCOPE : SPECIAL);
      continue;
    }
    if (name === "plaintext") break; // the rest is text
    if (name === "frameset") { if (framesetOk && !open.has("template")) return 0; continue; } // it replaces the body, or is dropped
    if (NOT_FRAMESET_OK.has(name)) framesetOk = false;
    if (name === "col" || name === "colgroup") { if (open.has("template")) return unread(i); const table = stack.lastIndexOf("table"); if (table >= 0) popThrough(table + 1); continue; } // it ends an open caption or cell
    if (VOID.has(name) || NOT_NESTED.has(name)) { if (name === "hr") closeNearest(P, BUTTON_SCOPE); continue; }
    if (name === "select") {
      // To what ends it; a script inside it is text to the script's own end.
      for (let from = i; ;) {
        SELECT_END.lastIndex = from;
        const m = SELECT_END.exec(s);
        if (!m) return unread(i);
        const what = m[1].toLowerCase();
        if (what === "template") return unread(i);
        if (what === "script") {
          const re = OPAQUE_END.get("script");
          re.lastIndex = m.index;
          const end = re.exec(s);
          if (!end) return unread(i);
          from = end.index + 2;
          continue;
        }
        if (what === "select" || what === "/select") { const gt = s.indexOf(">", m.index); if (gt < 0) return max; i = textFrom = gt + 1; } else i = textFrom = m.index;
        break;
      }
      continue;
    }
    if (OPAQUE.has(name)) {
      const re = OPAQUE_END.get(name);
      re.lastIndex = i;
      const m = re.exec(s);
      if (!m) return unread(i);
      // Foreign content a breakout tag ends early is read by rules this pass does not follow.
      if (FOREIGN.has(name) && FOREIGN_BREAKOUT.test(s.slice(i, m.index))) return unread(i);
      const gt = s.indexOf(">", m.index);
      if (gt < 0) break;
      i = textFrom = gt + 1;
      continue;
    }
    if (TABLE_PART.has(name)) {
      // A row or cell starts: everything left open in the table's last cell is closed.
      const table = stack.lastIndexOf("table");
      if (open.has("template") && table < stack.lastIndexOf("template")) return unread(i); // a template's own table rules
      if (table < 0) continue; // outside a table a parser drops the tag
      popThrough(table + 1);
      if (TABLE_CELL.has(name)) push(name, false);
      continue;
    }
    if (inTableOutsideCell()) {
      if (name !== "table") continue; // a parser moves it out of the table
      popThrough(stack.lastIndexOf("table")); // a table straight inside a table ends it
    }
    if (name === "noscript") { push(name, false); continue; } // in the body an element like any other; in the head it holds none
    if (name === "li") closeNearest(LI, LI_STOP);
    else if (name === "dd" || name === "dt") closeNearest(DD_DT, LI_STOP);
    else if (RUBY_PART.has(name)) { if (open.has("ruby")) while (RUBY_PART.has(stack[stack.length - 1])) pop(); }
    else if (name === "optgroup") closeNearest(set("option optgroup"), null);
    else if (ONE_AT_A_TIME.has(name)) closeNearest(new Set([name]), null);
    else if (name === "form" && open.has("form")) continue; // a parser drops a form inside a form
    if (CLOSES_P.has(name)) closeNearest(P, BUTTON_SCOPE);
    if (HEADING.has(name) && HEADING.has(stack[stack.length - 1])) pop();
    push(name);
    if (depth > max) max = depth;
    if (max > stopAt) return max;
  }
  return max;
}

/** The refusal for markup nested past the bound: `status` 400 for HTML the
 *  caller sent, 422 for a page the tool fetched. */
export function nestingRefusal(status = 400) {
  const what = status === 400 ? "This HTML" : "This page's HTML";
  return Object.assign(new Error(`${what} nests elements more than ${HTML_MAX_NESTING} levels deep, which this tool does not read. Nothing was converted.`), { statusCode: status });
}

// The HTML each operation parses, and whose it is: sent by the caller (a
// refusal is a 400) or fetched by the tool from the caller's address (a 422).
const HTML_OF = {
  article: (p) => [p.html, 422], meta: (p) => [p.html, 422], pageContent: (p) => [p.html, 422], visibleText: (p) => [p.html, 422],
  markdown: (p) => [p.text, 400], emailHtml: (p) => [p.html, 400], tool: (p) => [p.input?.html, 400],
};
/** [html, refusal status] for a job, or null for an operation that parses no HTML. */
export function htmlOfJob(op, p = {}) {
  const read = HTML_OF[op];
  if (!read) return null;
  const [html, status] = read(p || {});
  return typeof html === "string" ? [html, status] : null;
}
