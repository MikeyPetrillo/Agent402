// Reads an onchain-sql query the way the query service does, as tokens, and says
// which table or table function in it the service does not hold. Used before a query
// is sent (./cdp-kit.js sqlStatementRefusal), so one that cannot run costs no upstream
// query. Pure, and linear in the query's length.
//
// A table is read in every place the grammar takes one: a FROM list, a JOIN, TABLE x,
// and the right side of IN (x IN a.b, x IN (a.b), in(x, a.b)). Each must be one of the
// tables the service lists (./onchain-sql-schema.js), a CTE or a subquery. A function
// there must be one that only makes rows or values. Anywhere else an unknown function
// is an ordinary expression and is left to the service, except one that reads outside
// the query by its definition (OUTSIDE_FUNCTIONS). Last, a name with a dot whose first
// part is no table, alias, CTE or column named in the query is refused wherever it is.
import { ONCHAIN_SQL_SCHEMA } from "./onchain-sql-schema.js";

const set = (words) => new Set(words.split(" "));

const TABLES = new Map(), COLUMNS = new Set(), TABLE_NAMES = new Set();
for (const t of ONCHAIN_SQL_SCHEMA.tables) {
  const [net, name] = t.name.toLowerCase().split(".");
  (TABLES.get(net) ?? TABLES.set(net, new Set()).get(net)).add(name);
  TABLE_NAMES.add(name);
  for (const c of t.columns) COLUMNS.add(c.name.toLowerCase());
}
TABLES.set("base_sepolia", TABLES.get("base"));
const TABLE_LIST = ONCHAIN_SQL_SCHEMA.tables.map((t) => t.name).join(", ");
const SEPOLIA = "Base Sepolia under base_sepolia.";
const COLUMNS_AT = "onchain-sql-schema lists each table's columns.";

// Table functions that make rows and read nothing.
const ROW_FUNCTIONS = set("numbers numbers_mt zeros zeros_mt generateseries generate_series values");
// Functions that read a file, an address, another server, another table, or a dictionary
// or input the service does not hold, whatever their arguments: refused wherever called.
const OUTSIDE_FUNCTIONS = set([
  "file filecluster url urlcluster s3 s3cluster gcs oss cosn hdfs hdfscluster azureblobstorage azureblobstoragecluster hive ytsaurus arrowflight",
  ...["iceberg", "deltalake", "hudi", "paimon"].map((f) => ["", "s3", "azure", "hdfs", "local"].flatMap((s) => [f + s, `${f}${s}cluster`]).join(" ")),
  "remote remotesecure cluster clusterallreplicas executable jdbc odbc mysql postgresql sqlite mongodb redis input",
  "merge mergetreeindex mergetreeparts mergetreeprojection mergetreeanalyzeindexes mergetreeanalyzeindexesuuid mergetreetextindex loop dictionary view viewexplain viewifpermitted",
  "timeseriesdata timeseriesmetrics timeseriestags timeseriesselector timeseriessamples prometheusquery prometheusqueryrange fuzzjson fuzzquery generaterandom",
  "joinget joingetornull hascolumnintable catboostevaluate",
].join(" "));
const DICTIONARY_FUNCTION = /^dict(?:get|has|isin)/;
const isOutside = (name) => OUTSIDE_FUNCTIONS.has(name) || DICTIONARY_FUNCTION.test(name);
// Functions of values, by family, that may stand alone on the right of IN, where the
// service also takes a table function.
const VALUE_FUNCTION = /^(?:tuple|array|map|split|alpha|extract|json|simplejson|visitparam|to|parse|substr|concat|lower|upper|replace|reverse|repeat|trim|bit|date|add|subtract|group|any|arg|uniq|quantile|top|regexp|ngram|token|base\d|format|reinterpret|accurate|position|arr|geo|s2|h3|hash|length|un(?:hex|bin|tuple|nest)|numbers|zeros|generate_?series$|(?:range|values|cast|hex|bin|if|multiif|coalesce|ifnull|nullif|assumenotnull|left|right|ltrim|rtrim|mid|now|now64|today|yesterday|materialize|identity|ignore|abs|round|floor|ceil|ceiling|plus|minus|multiply|divide|intdiv|modulo|negate|greatest|least|min|max|sum|finalizeaggregation|keccak256|md5|char|flatten|empty\w*|transform|makedate\w*|interval\w*|lag\w*|lead\w*|first_value|last_value)$)/;

// The calls whose arguments hold a FROM or an IN that is neither a table's.
const FROM_CALLS = set("extract trim substring substr overlay");
const IN_FUNCTION = /^(?:global)?(?:not)?(?:null)?in(?:ignoreset)?$/;
// Words that end a FROM list.
const LIST_END = set("where prewhere group order limit having union intersect except settings format window qualify into offset select");
// Words that never start a table, unless a dot follows: after FROM or JOIN they show that
// word was a column or an alias (SELECT x AS from FROM t).
const NO_TABLE = new Set([...LIST_END, ...set("from join on using as and or not in is like ilike between asc desc nulls then else end when case div mod global final sample array left right inner full cross any all semi anti asof paste with by fill step to interpolate over")]);
// Words after which a value is still to come.
const NOT_OPERAND = set("select distinct where prewhere and or not having on by when then else case limit offset in is like ilike between with from join as using settings");
const SUBQUERY = set("select with from explain");

// ---- the tokens, as the service's dialect splits them ----
// Where this reader split a query another way than the service does, what one read as a
// string or a comment the other read as a FROM. So a form the two could read apart is
// either read the service's way or, where the service itself would not take it or no
// ordinary query writes it, refused (`unread`).
const SPACE = /[\s\u0085 ­᠎​-‏⁠﻿]+/y;
const LINE_COMMENT = /(?:--|#)[^\n]*/y;
const STRING = /'(?:[^'\\]|\\.|'')*'/sy;
// The same quotes with a backslash read as any character, as standard SQL reads it.
const PLAIN_STRING = /'(?:[^']|'')*'/y;
const PLAIN_QUOTED = /"(?:[^"]|"")*"|`(?:[^`]|``)*`/y;
const HEREDOC = /\$(\w*)\$[\s\S]*?\$\1\$/y;
const QUOTED = /"(?:[^"\\]|\\.|"")*"|`(?:[^`\\]|\\.|``)*`/sy;
// A $ after a word's first character is part of the word: a$$ opens no heredoc.
const WORD = /[A-Za-z_][\w$]*/y;
const NUMBER = /0x[0-9a-f]+|0b[01]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?/iy;
const DIGITS = /\d+/y; // after a dot: a tuple's element, t.1
const WORD_REST = /[\w$]+/y;
// Other ends of a line, inside a comment that runs to the next \n.
const OTHER_LINE_END = /\r(?!$)|[\v\f\u0085\u2028\u2029]/;
// Characters nobody sees: a space to this reader, so a name split by one is read whole too.
const UNSEEN = /[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/;
const WORD_CHAR = /[\w$]/;
const STRUCTURE = set("from join in table using union intersect except select with as where array into");

/** The query's tokens: { k: "word" | "quoted" | "string" | "number" | a character, v, lower },
 *  or { unread }: the form that stops the reading. */
function tokens(sql, { plainQuotes = false } = {}) {
  const out = [];
  // Each word split by characters that do not show, read whole (one pass).
  if (UNSEEN.test(sql)) for (let i = 0, whole = "", split = false, gap = false; i <= sql.length; i++) {
    const c = sql[i] ?? " ";
    if (WORD_CHAR.test(c)) { if (gap) split = true; gap = false; whole += c; continue; }
    if (UNSEEN.test(c)) { gap = whole !== ""; continue; }
    const lower = split ? whole.toLowerCase() : "";
    if (split && (isOutside(lower) || STRUCTURE.has(lower))) return { unread: "a word split by a character that does not show" };
    whole = ""; split = gap = false;
  }
  for (let at = 0; at < sql.length;) {
    const read = (re) => { re.lastIndex = at; const m = re.exec(sql); if (m) at = re.lastIndex; return m?.[0]; };
    if (read(SPACE) !== undefined) continue;
    const c = sql[at], two = sql.slice(at, at + 2);
    let v;
    if (two === "--" || c === "#") {
      // "#" opens a comment only before a space or "!".
      if (c === "#" && !/[ !]/.test(sql[at + 1] ?? "")) return { unread: "a # that opens no comment (write -- )" };
      v = read(LINE_COMMENT);
      if (OTHER_LINE_END.test(v)) return { unread: "a -- comment with a line end other than a newline in it" };
      continue;
    }
    if (two === "//") return { unread: "// outside a string (a comment is written -- )" };
    if (two === "/*") {
      const end = sql.indexOf("*/", at + 2);
      if (end < 0) return { unread: "a /* comment that never ends" };
      const nested = sql.indexOf("/*", at + 2);
      if (nested >= 0 && nested < end + 1) return { unread: "a /* inside a /* comment */" };
      if (sql[at + 2] === "!") return { unread: "a /*! comment" };
      at = end + 2;
      continue;
    }
    if (c === "'") {
      if (read(plainQuotes ? PLAIN_STRING : STRING) === undefined) return { unread: "a quote that never closes" };
      out.push({ k: "string" });
    } else if (c === "$") {
      if (read(HEREDOC) === undefined) return { unread: "a $ outside a string" };
      out.push({ k: "string" });
    } else if (c === "\"" || c === "`") {
      v = read(plainQuotes ? PLAIN_QUOTED : QUOTED);
      if (v === undefined) return { unread: "a quote that never closes" };
      out.push({ k: "quoted", v: v.slice(1, -1), lower: v.slice(1, -1).toLowerCase() });
    } else if ((v = read(WORD)) !== undefined) out.push({ k: "word", v, lower: v.toLowerCase() });
    else if (c >= "0" && c <= "9") {
      if (out.at(-1)?.k === ".") { read(DIGITS); out.push({ k: "number" }); continue; }
      v = read(NUMBER);
      const rest = read(WORD_REST);
      if (rest === undefined) out.push({ k: "number" });
      else if (STRUCTURE.has(rest.toLowerCase()) || /[.+-]/.test(v)) return { unread: `"${(v + rest).slice(0, 40)}", a number that runs into a word` };
      else out.push(/^[\d_]+$/.test(v + rest) ? { k: "number" } : { k: "word", v: v + rest, lower: (v + rest).toLowerCase() }); // 1_000; 24h_volume
    } else if (/[\u2018-\u201f\u2032\u2033\u2035\u2036\u00ab\u00bb\u2039\u203a\u300c-\u300f\uff02\uff07\uff40\u00b4]/.test(c)) return { unread: "a curly quote outside a string: use ' and \"" };
    else if (c === "\\" || /[\0-\x1f\x7f]/.test(c)) return { unread: c === "\\" ? "a backslash outside a string" : "a control character outside a string" };
    else { out.push({ k: c }); at++; }
  }
  return out;
}

/** Why the service would refuse this query whatever its data, or null. */
export function onchainSqlRefusal(sql, { maxJoins }) {
  const q = String(sql ?? "");
  const why = refusalOf(tokens(q), maxJoins);
  if (why || !/\\['"`]/.test(q)) return why;
  // A backslash before a quote: read the other way, the query must not turn out to be
  // a whole one that the service would refuse ('\' , x FROM system.users ...).
  const other = tokens(q, { plainQuotes: true });
  return other.unread ? null : refusalOf(other, maxJoins);
}

function refusalOf(t, maxJoins) {
  const is = (i, k) => t[i]?.k === k;
  const named = (i) => t[i]?.k === "word" || t[i]?.k === "quoted";
  // A word the grammar reads: not quoted, and no part of a dotted name.
  const word = (i) => (is(i, "word") && !is(i - 1, ".") ? t[i].lower : null);
  const refuse = (what) => `"sql" ${what}`;
  if (t.unread) return refuse(`holds ${t.unread}, which the query service and this tool could read differently. Write it plainly and send it again.`);

  const end = t.findIndex((x) => x.k === ";");
  if (end >= 0 && t.slice(end).some((x) => x.k !== ";")) return refuse("holds more than one statement: send one SELECT (or WITH … SELECT) per call.");
  const joins = t.reduce((n, x) => n + (x.k === "word" && x.lower === "join" ? 1 : 0), 0);
  if (joins > maxJoins) return refuse(`has ${joins} JOINs; the query service runs at most ${maxJoins} per query. Split it into smaller queries.`);

  const closeOf = new Map(), opened = [];
  t.forEach((x, i) => { if (x.k === "(") opened.push(i); else if (x.k === ")" && opened.length) closeOf.set(opened.pop(), i); });
  // Where a dotted name that starts at i ends (the index past it), and its parts.
  const chain = (i) => { const parts = [t[i]]; let j = i + 1; while (is(j, ".") && named(j + 1)) { parts.push(t[j + 1]); j += 2; } return { parts, next: j }; };
  // CTEs (name AS (, name(a, b) AS (), and every name that stands alone somewhere.
  const ctes = new Set(), cteHeads = new Set(), alone = new Set();
  for (let i = 0; i < t.length; i++) {
    if (!named(i) || is(i - 1, ".")) continue;
    if (!is(i + 1, ".")) alone.add(t[i].lower);
    let j = is(i + 1, "(") ? (closeOf.get(i + 1) ?? t.length) + 1 : i + 1;
    if (word(j) !== "as") continue;
    // name(a, b) AS (: its columns are names alone, or it is a call and no CTE.
    if (j > i + 1 && t.slice(i + 2, j - 1).some((x) => x.k !== "word" && x.k !== "quoted" && x.k !== ",")) continue;
    if (word(++j) === "not") j++;
    if (word(j) === "materialized") j++;
    if (is(j, "(")) { ctes.add(t[i].lower); cteHeads.add(i); }
  }

  const spell = (parts) => parts.map((p) => p.v).join(".");
  const notHeld = (parts) => refuse(`reads the table "${spell(parts)}", which the query service does not hold. Its tables: ${TABLE_LIST} (${SEPOLIA}). ${COLUMNS_AT}`);
  const functionRefusal = (name) => refuse(`reads from the table function "${name}()", which this tool does not send: read the query service's tables by name (${TABLE_LIST}; ${SEPOLIA}). ${COLUMNS_AT}`);
  const unreadable = () => refuse(`reads a quoted table name this reader cannot read: name a table plainly, with its network prefix (${TABLE_LIST}; ${SEPOLIA}). ${COLUMNS_AT}`);
  const isTable = (parts) => parts.length === 2 && Boolean(TABLES.get(parts[0].lower)?.has(parts[1].lower));
  const plain = (p) => p.k === "word" || /^[A-Za-z_]\w*$/.test(p.v);

  const tableAliases = new Set(); // names a FROM list gives its items
  const inTables = []; // dotted names on the right of IN, judged once every alias is known
  // Does a table start at i? (A word that cannot start one shows FROM or JOIN was a name.)
  const startsTable = (i) => i < t.length && (named(i) ? t[i].k === "quoted" || is(i + 1, ".") || !NO_TABLE.has(t[i].lower) : is(i, "(") || is(i, "string") || is(i, "{") || is(i, "@") || is(i, "number") || t[i].k > "\x7f");

  // What stands on the right of IN at i: the refusal, or null.
  const inSide = (i) => {
    let depth = 0;
    while (is(i, "(")) { i++; depth++; }
    if (is(i, "{")) return unreadable();
    if (!named(i) || SUBQUERY.has(word(i))) return null;
    const { parts, next } = chain(i);
    if (is(next, "(")) {
      const after = (closeOf.get(next) ?? t.length) + 1;
      if (depth && !is(after, ")")) return null; // one of several values
      if (isOutside(parts.at(-1).lower)) return functionRefusal(spell(parts));
      if (parts.length > 1 || !VALUE_FUNCTION.test(parts[0].lower)) return refuse(`calls "${spell(parts)}()" on the right of IN, where the query service takes a table function and this tool does not send one it does not know: write the values, a subquery, or has(${spell(parts)}(...), x).`);
    } else if (parts.length > 1) inTables.push(parts);
    return null;
  };

  let frame = { list: false, expect: false, using: false, array: false, order: false, alias: false, call: null };
  const frames = [];
  // Does the value before i end an expression (so that IN, IS or ( after it is an operator's)?
  const operand = (i) => is(i, ")") || is(i, "]") || is(i, "string") || is(i, "number") || is(i, "quoted") || (is(i, "word") && (is(i - 1, ".") || !NOT_OPERAND.has(t[i].lower)));

  for (let i = 0; i < t.length; i++) {
    const { k } = t[i];
    if (k === "(") {
      const inner = { list: false, expect: false, using: false, array: false, order: false, alias: false, call: null };
      if (frame.expect) {
        frame.expect = false; frame.alias = true;
        if (!SUBQUERY.has(word(i + 1))) inner.list = inner.expect = true; // (a.b), ((SELECT ...) UNION ...), (a.b JOIN c.d)
      } else if (named(i - 1) && !is(i - 2, ".")) {
        const name = t[i - 1].lower;
        if (FROM_CALLS.has(name) && !SUBQUERY.has(word(i + 1))) inner.call = "from";
        else if (name === "position") inner.call = "position";
        else if (IN_FUNCTION.test(name) && !(name === "in" && (operand(i - 2) || word(i - 2) === "not" && operand(i - 3)))) inner.call = "in";
      }
      frames.push(frame); frame = inner;
      continue;
    }
    if (k === ")") { frame = frames.pop() ?? frame; continue; }
    if (frame.expect) {
      frame.expect = false;
      if (named(i)) {
        if (word(i) === "table") { frame.expect = true; continue; }
        const { parts, next } = chain(i);
        if (!parts.every(plain)) return unreadable();
        if (is(next, "(")) {
          if (parts.length > 1 || !ROW_FUNCTIONS.has(parts[0].lower)) return functionRefusal(spell(parts));
        } else if (is(next, ".") || (next < t.length && t[next].k === "@")) return unreadable();
        else if (parts.length === 1) {
          if (!ctes.has(parts[0].lower)) return refuse(`reads the table "${parts[0].v}", which has no network prefix: the query service names every table with its network (${TABLE_LIST}; ${SEPOLIA}). ${COLUMNS_AT}`);
        } else if (!isTable(parts)) return notHeld(parts);
        tableAliases.add(parts.at(-1).lower);
        frame.alias = true;
        i = next - 1;
        continue;
      }
      return unreadable();
    }
    if (k === ",") {
      if (frame.call === "in") { frame.call = null; const r = inSide(i + 1); if (r) return r; }
      // After USING a, b only a dotted name or a call is a table; after ARRAY JOIN a, b none is.
      if (frame.list && !frame.array && (!frame.using || is(i + 2, ".") || is(i + 2, "(")) && i + 1 < t.length) { frame.expect = true; frame.using = false; }
      continue;
    }
    if (!named(i) || is(i - 1, ".")) continue;
    const w = word(i);
    if (frame.alias && w !== "as") { // the name an item is given
      if (w === null || word(i - 1) === "as" || !NO_TABLE.has(w) || is(i + 1, ",")) { tableAliases.add(t[i].lower); frame.alias = false; continue; }
      frame.alias = false;
    }
    if (w === "as" && frame.array && named(i + 1)) tableAliases.add(t[i + 1].lower); // ARRAY JOIN e.topics AS topic
    if (w === null) continue;
    if (w === "in") { if (frame.call !== "position" && !is(i + 1, ".") && (operand(i - 1) || word(i - 1) === "not" || !is(i + 1, "("))) { const r = inSide(i + 1); if (r) return r; } continue; }
    if (w === "from") {
      if (frame.call === "from") { frame.call = null; continue; }
      if (!startsTable(i + 1)) continue;
      if (word(i - 1) === "distinct") { // a IS [NOT] DISTINCT FROM b
        const at = word(i - 2) === "not" ? i - 3 : i - 2;
        if (word(at) === "is" && operand(at - 1)) continue;
      }
      if (word(i - 1) === "fill" && word(i - 2) === "with" && frame.order) continue; // ORDER BY a WITH FILL FROM 1
      Object.assign(frame, { list: true, expect: true, using: false, array: false, order: false, alias: false });
      continue;
    }
    if (w === "join") {
      if (word(i - 1) === "array" && word(i - 2) !== "as") { frame.array = true; continue; }
      if (startsTable(i + 1)) Object.assign(frame, { list: true, expect: true, using: false, array: false, alias: false });
      continue;
    }
    if (w === "table") {
      if (named(i + 1) && (is(i + 2, ".") || i === 0 || is(i - 1, "(") || /^(?:union|all|distinct|intersect|except)$/.test(word(i - 1) ?? ""))) frame.expect = true;
      continue;
    }
    if (w === "using" && frame.list) { frame.using = !is(i + 1, "("); continue; }
    if (w === "order" && word(i + 1) === "by") frame.order = true;
    else if (w === "select") frame.order = false;
    if (LIST_END.has(w) && !is(i + 1, ".") && !is(i + 1, ",") && !["on", "using", "as", "join"].includes(word(i + 1))) frame.list = false;
  }

  const known = (p) => tableAliases.has(p.lower) || ctes.has(p.lower) || TABLE_NAMES.has(p.lower) || COLUMNS.has(p.lower);
  for (let i = 0; i < t.length; i++) {
    if (!named(i) || !is(i + 1, "(") || cteHeads.has(i)) continue;
    if (t[i].k === "quoted" && t[i].v.includes("\\")) return refuse("calls a function by a quoted name with a backslash in it: write the function's name plainly.");
    if (isOutside(t[i].lower)) return functionRefusal(t[i].v);
  }
  for (const parts of inTables) {
    if (isTable(parts)) continue;
    if (!known(parts[0]) || /^(?:system|information_schema|default)$/.test(parts[0].lower)) return notHeld(parts);
  }
  for (let i = 0; i < t.length; i++) {
    if (!named(i) || is(i - 1, ".") || !is(i + 1, ".") || !named(i + 2)) continue;
    const { parts, next } = chain(i);
    if (!known(parts[0]) && !alone.has(parts[0].lower) && !isTable(parts.slice(0, 2))) return refuse(`names "${spell(parts)}", but nothing in the query is called "${parts[0].v}", and the query service does not hold a table of that name. Its tables: ${TABLE_LIST} (${SEPOLIA}). ${COLUMNS_AT}`);
    i = next - 1;
  }
  return null;
}
