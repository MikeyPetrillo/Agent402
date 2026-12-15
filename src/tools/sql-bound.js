// Which writes sql-judge.js may certify: only the ones this short list proves.
//   UPDATE or DELETE of one table, with a top-level AND term that ties one of its
//   columns to a value: =, IN (values), = ANY($1 or ARRAY[constants]), a range
//   closed at both ends (BETWEEN, or a lower and an upper bound on one column),
//   IS NULL, lower/upper/trim(col) = value, LIKE 'text%', or col ->> 'key' = value;
//   INSERT ... VALUES, and an upsert of plain values.
// Everything else is not proven, whatever it means. Two things the text cannot say
// are taken at face value: a closed range or a text prefix leaves rows out, and so
// does a parameter. A range open at one end, or one whose end reaches an integer
// type's limits, infinity or NaN, is every row's range on a key and is not proven.
// A quoted end is read as a number only as plain decimal text: any other spelling a
// type's input reads (0x, 0o, 0b, digits joined by _, a bit string, a cast through a
// type outside the plain list) is not proven, and so are a date or time type's own
// limits (a year BC or past 9999, a Julian day, a bare time at 00:00 or 24:00).

const VALUE_OPS = new Set(["+", "-", "*", "/", "||"]);
const VALUE_FUNCTIONS = new Set(["now", "statement_timestamp", "transaction_timestamp", "lower", "upper", "btrim"]);
const COLUMN_FUNCTIONS = new Set(["lower", "upper", "btrim"]);
const PLAIN_TYPE = /^(?:int[248]|numeric|float[48]|text|varchar|bpchar|uuid|date|timestamptz?|timetz?|interval|jsonb?)$/;
// System columns, and functions of a whole row (t.pg_typeof), that are the same for every row.
const NOT_A_COLUMN = /^(?:tableoid|[cx]m(?:in|ax)|pg_.*|num_(?:non)?nulls)$/;

/** A function or operator's name when it is PostgreSQL's own, else null. */
function ownName(parts = []) {
  const p = parts.map((x) => x.String?.sval);
  return p.length === 1 || (p.length === 2 && p[0] === "pg_catalog") ? p.at(-1) : null;
}
const plainType = (t) => PLAIN_TYPE.test(ownName(t.names));

// The ends of the integer types: int2's exactly, int4's and anything past them
// (int8's included), since the column's type is not in the text.
const INT4_EDGE = 2147483647;
const INT2_EDGES = new Set([-32768, 32767]);
const NUMBER_TEXT = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*$/i;
const NO_END = /^\s*[+-]?(?:inf(?:inity)?|nan)\s*$/i;
// Text that starts like a number (after a sign) but is not plain decimal: a date, time or
// interval, or another spelling of a number.
const NUMBER_LEAD = /^\s*[+-]?\s*\.?\d/;
// Another spelling of a number (0x, 0o, 0b, digits joined by _), or a negative year.
const OTHER_SPELLING = /0[xob]|_|^\s*-\s*\d+\s*[-/.]/i;
// A date or time type's own limits: an era before year 1, a year past 9999 (or any run
// of five digits outside a fraction), a Julian day, a bare time at either end of the day.
const DATE_LIMIT = /\d[\s,.]*b\.?\s*c\b|^\s*j\s*[+-]?\d|^\s*allballs\s*$/i;
const ERA_WORD = /\bb\.?\s*c\b/i;
const LONG_DIGITS = /\d{5,}/;
const DAY_END = /^\s*(?:00|24)(?::?00){1,2}(?:\.0*)?\s*(?:z|utc|gmt|[+-][\d:]+)?\s*$/i;

/** A quoted end's number: its value when plain decimal, NaN when it names no end or is
 *  read another way at a limit or in another spelling, undefined for other text. */
function textNumber(text) {
  if (NO_END.test(text)) return NaN;
  if (NUMBER_TEXT.test(text)) return Number(text);
  if (DATE_LIMIT.test(text) || (ERA_WORD.test(text) && /\d/.test(text)) || DAY_END.test(text) || LONG_DIGITS.test(text.replace(/\.\d+/g, ""))) return NaN;
  return NUMBER_LEAD.test(text) && OTHER_SPELLING.test(text) ? NaN : undefined;
}
const atEdge = (v) => typeof v === "number" && (!Number.isFinite(v) || Math.abs(v) >= INT4_EDGE || INT2_EDGES.has(v));

/** A bound's number: a numeric constant, numeric text, plain arithmetic over them,
 *  NaN for an end that is not proven (infinity, NaN, a limit or a spelling read
 *  another way), or undefined when it is not a number. */
function numberOf(node) {
  const type = node && Object.keys(node)[0], n = node?.[type];
  if (type === "TypeCast") return plainType(n.typeName) ? numberOf(n.arg) : NaN;
  if (type === "A_Const") {
    if (n.ival) return n.ival.ival ?? 0;
    if (n.fval) return Number(n.fval.fval);
    if (n.bsval) return NaN;
    const text = n.sval?.sval;
    return typeof text === "string" ? textNumber(text) : undefined;
  }
  // lower, upper and btrim (the one with a second argument trims any characters) rewrite their text.
  if (type === "FuncCall") return COLUMN_FUNCTIONS.has(ownName(n.funcname)) ? NaN : undefined;
  if (type !== "A_Expr" || n.kind !== "AEXPR_OP") return undefined;
  const op = ownName(n.name);
  if (op === "||") return NaN;
  const a = n.lexpr ? numberOf(n.lexpr) : 0, b = numberOf(n.rexpr);
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  if (a === undefined || b === undefined) return atEdge(a) || atEdge(b) ? NaN : undefined;
  return { "+": a + b, "-": a - b, "*": a * b, "/": a / b }[op];
}
/** Does this bound reach an integer type's limits (or name no end at all)? */
function reachesEnd(node) {
  const v = numberOf(node);
  return Number.isNaN(v) || atEdge(v);
}

/** One value that no row decides: a constant, a parameter, or plain arithmetic over them. */
function isValue(node) {
  const type = node && Object.keys(node)[0], n = node?.[type];
  if (type === "A_Const" || type === "ParamRef" || type === "SQLValueFunction") return true;
  if (type === "TypeCast") return isValue(n.arg) && (plainType(n.typeName) || Boolean(n.arg.A_Const || n.arg.ParamRef || n.arg.TypeCast));
  if (type === "A_Expr") return n.kind === "AEXPR_OP" && VALUE_OPS.has(ownName(n.name)) && (!n.lexpr || isValue(n.lexpr)) && isValue(n.rexpr);
  return type === "FuncCall" && VALUE_FUNCTIONS.has(ownName(n.funcname)) && (n.args ?? []).every(isValue);
}

/** The booleans a constant can be read as, a number only under a cast to another type. */
function booleans(node, cast = false) {
  if (node.TypeCast) return booleans(node.TypeCast.arg, cast || !plainType(node.TypeCast.typeName));
  const c = node.A_Const;
  if (c?.boolval) return [c.boolval.boolval ?? false];
  if (c?.ival) return cast ? [Boolean(c.ival.ival)] : [];
  if (!c?.sval) return cast && !node.ParamRef && !c?.isnull ? [true, false] : [];
  const word = (c.sval.sval ?? "").trim().toLowerCase();
  if (word === "") return [];
  if (/^(?:1|on)$/.test(word) || "true".startsWith(word) || "yes".startsWith(word)) return [true];
  return /^(?:0|off?)$/.test(word) || "false".startsWith(word) || "no".startsWith(word) ? [false] : [];
}

// $1::int[] or '{1,2}'::int[]: an array of a type no boolean column compares with.
const castArray = (n) => Boolean(n.TypeCast?.typeName.arrayBounds && (n.TypeCast.arg.ParamRef || n.TypeCast.arg.A_Const) && plainType(n.TypeCast.typeName));

/** The name of the table's own column this is, or null. */
function columnOf(node, table) {
  const f = node?.ColumnRef?.fields.map((x) => x.String?.sval);
  if (!f || f.includes(undefined) || NOT_A_COLUMN.test(f.at(-1))) return null;
  const mine = f.length === 1 || (f.length === 2 && f[0] === (table.alias?.aliasname ?? table.relname))
    || (f.length === 3 && !table.alias && f[0] === table.schemaname && f[1] === table.relname);
  return mine ? f.at(-1) : null;
}

const RANGE_OPS = new Set(["<", ">", "<=", ">="]);
const rangesOn = (x, table) => { const c = columnOf(x, table); return c && c !== "ctid" ? c : null; };
const rangeEnd = (v) => isValue(v) && !booleans(v).length && !reachesEnd(v);

/** One end of a range on a column of `table`: { column, end: "lower" | "upper" }, or null. */
function rangeSide(node, table) {
  const n = node?.A_Expr, op = n?.kind === "AEXPR_OP" ? ownName(n.name) : null;
  if (!RANGE_OPS.has(op)) return null;
  const flipped = isValue(n.lexpr), [col, value] = flipped ? [n.rexpr, n.lexpr] : [n.lexpr, n.rexpr];
  const column = rangesOn(col, table);
  if (!column || !rangeEnd(value)) return null;
  return { column, end: (op[0] === ">") !== flipped ? "lower" : "upper" };
}

/** Does a condition prove that a write to `table` leaves rows out? */
function bounds(node, table) {
  const type = node && Object.keys(node)[0], n = node?.[type];
  const own = (x) => Boolean(columnOf(x, table));
  const ranges = (x) => Boolean(rangesOn(x, table));
  if (type === "BoolExpr") {
    if (n.boolop !== "AND_EXPR") return false;
    if (n.args.some((a) => bounds(a, table))) return true;
    // A lower and an upper bound on one column close a range between them.
    const ends = new Map();
    for (const a of n.args) {
      const side = rangeSide(a, table);
      if (side) ends.set(side.column, (ends.get(side.column) ?? new Set()).add(side.end));
    }
    return [...ends.values()].some((e) => e.size === 2);
  }
  if (type === "NullTest") return n.nulltesttype === "IS_NULL" && own(n.arg);
  if (type !== "A_Expr") return false;

  const op = ownName(n.name), l = n.lexpr, r = n.rexpr, items = r?.List?.items;
  if (n.kind === "AEXPR_IN") return op === "=" && own(l) && items.every(isValue) && new Set(items.flatMap((v) => booleans(v))).size < 2;
  if (n.kind === "AEXPR_OP_ANY") return op === "=" && own(l) && Boolean(r.ParamRef || castArray(r) || r.A_ArrayExpr?.elements?.every((v) => v.A_Const && !booleans(v).length));
  if (n.kind === "AEXPR_BETWEEN") return ranges(l) && items.every(rangeEnd);
  if (n.kind === "AEXPR_LIKE" || n.kind === "AEXPR_ILIKE") return /^~~\*?$/.test(op) && own(l) && /^_*[^_%]/.test(r.A_Const?.sval?.sval ?? "");
  if (n.kind !== "AEXPR_OP") return false;
  const [col, value] = isValue(l) ? [r, l] : [l, r];
  if (!isValue(value)) return false;
  if (op !== "=") return false; // a range open at one end is every row's range on a key
  const call = col.FuncCall, get = col.A_Expr;
  return own(col)
    || Boolean(call && COLUMN_FUNCTIONS.has(ownName(call.funcname)) && call.args?.length === 1 && own(call.args[0]))
    || Boolean(get?.kind === "AEXPR_OP" && ownName(get.name) === "->>" && own(get.lexpr) && get.rexpr.A_Const);
}

/** May this statement node, an INSERT, UPDATE, DELETE or MERGE, be certified? */
export function provenBounded(type, n) {
  if (n.withClause) return false;
  if (type === "UpdateStmt" || type === "DeleteStmt") return !n.fromClause && !n.usingClause && bounds(n.whereClause, n.relation);
  if (type !== "InsertStmt") return false;
  const rows = n.selectStmt?.SelectStmt.valuesLists;
  if (n.selectStmt && !rows) return false;
  return n.onConflictClause?.action !== "ONCONFLICT_UPDATE" || (rows ?? []).every((row) => row.List.items.every((v) => v.SetToDefault || isValue(v)));
}
