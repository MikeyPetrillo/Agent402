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
// A quoted end is read by a list of the forms it may take, never by a list of the ones
// it may not (and an end's expression the same way: endForm): plain decimal text, a date with a four-digit year at most (and a time of
// that day), a time inside the day, an interval of short counts, or text a number, date
// or time type does not read. Any other spelling (0x, digits joined by _, a year BC or
// past 9999, a Julian day, 00:00, 24:00, T2400, 12:00 AM) is not proven. Nor is a range from
// midnight to the day's last minute, unless a cast says its column holds dates too.

const VALUE_OPS = new Set(["+", "-", "*", "/", "||"]);
const VALUE_FUNCTIONS = new Set(["now", "statement_timestamp", "transaction_timestamp", "lower", "upper", "btrim"]);
const COLUMN_FUNCTIONS = new Set(["lower", "upper", "btrim"]);
const PLAIN_TYPE = /^(?:int[248]|numeric|float[48]|text|varchar|bpchar|uuid|date|timestamp(?:tz)?|time(?:tz)?|interval|jsonb?)$/;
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
const NUMBER_TEXT = /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i;
// Infinity, NaN and allballs as a word anywhere in the text: a date's reading skips the punctuation around one.
const NO_END = /(?:^|[^a-z])(?:inf(?:inity)?|nan|allballs)(?:[^a-z]|$)/i;
// Either end of text itself: nothing sorts before '' (or blanks, as char reads them), and
// nothing in use sorts after the last private and unassigned code points.
const TEXT_END = /^\s*$|^[\uf8ff\ufff0-\uffff\u{e0000}-\u{10ffff}]/u;
// Text that starts with no letter (an array, a range, JSON, bytes, money), or is a run of
// hexadecimal digits (an address, a uuid) or bits at their end: a type the text does not
// name, whose own first and last values these may be.
const OTHER_TYPE = /^[^\p{L}_#@]|^(?:xff[0-9a-f]*|b1111[01]*)$/iu;
const HEX_TEXT = /^[0-9a-f]{12,}$/i;
const otherType = (t) => OTHER_TYPE.test(t) || HEX_TEXT.test(t.replace(/[-.:]/g, ""));
// The minutes a date and time stands off UTC, when it says: 2020-01-01 09:00+05:30.
const OFFSET = /:\d\d(?:\.\d{1,6})? ?([+-])(\d{1,2})(?::?(\d{2}))?$/;
const UTC_ZONE = /:\d\d(?:\.\d{1,6})? ?(?:z|utc|gmt)$/i;
// Digits alone that a time column reads as either end of the day (hhmm, hhmmss).
// (hhmmss with more than six decimals rounds, 235959.9999999 to the day's end.)
const DAY_END_DIGITS = /^\s*(?:(?:0{4}|0{6}|24(?:00){1,2}|235960)(?:\.\d*)?|\d{6}\.\d{7,})\s*$/;
// Digits alone that a date column reads as a year past 9999: the year, then mmdd or .ddd.
const LATE_YEAR_DIGITS = /^\s*\+?0*[1-9]\d{4,}(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|\.(?:[0-2]\d\d|3[0-5]\d|36[0-6]))\s*$|^\s*\+?9999\.366\s*$/;

// The date, time and interval forms a quoted end may take.
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE = `(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{4}/\\d{1,2}/\\d{1,2}|\\d{1,2}([-/.])\\d{1,2}\\1\\d{4}|${MONTH} \\d{1,2},? \\d{4}|\\d{1,2}[ -]${MONTH}[ -]\\d{4}|\\d{4}-${MONTH}-\\d{1,2})`;
const ZONE = "(?: ?(?:z|utc|gmt|[+-]\\d{1,2}(?::?\\d{2})?))?";
const DATED = new RegExp(`^${DATE}(?:(?: |t)([\\d:.]+)${ZONE})?$`, "i");
const TIMED = new RegExp(`^([\\d:.]+)( ?[ap]m)?${ZONE}$`, "i");
const CLOCK = /^(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d{1,6})?))?$/;
// One step of an interval and what follows it (another step, "ago" or the end). Read
// step by step: a pattern that repeats the step reads "1ms" two ways and doubles on each.
const INTERVAL_STEP = /(\d{1,4}(?:\.\d{1,6})?) ?([a-z]{1,13})(?: ago$| and |,? |$)/iy;
const INTERVAL_UNIT = /^(?:microsecond|millisecond|m|second|sec|s|minute|min|hour|hr|h|day|d|week|w|month|mon|year|yr|y)s?$/i;
// A short number and one letter that is no unit, zone or marker of a date or time: a text code (100-A).
const LETTER_CODE = /^\d{1,4}[-_ ]?[abefgiklnopqruvx]$/i;
// Text a date or time type may read though no digit leads it: a clock, a run of five
// digits, a Julian day, an ISO time or a half of the day before digits, an era beside a
// number, or either end of the day as bare digits (after a zone: UTC 2400).
const MAYBE_TIME = /:|(?:^|\D)(?:0{4}|0{6}|24(?:00){1,2}|235960|12(?:00){1,2}(?:\.0*)?\W*am)(?:\D|$)|\d{5,}|^[^a-z0-9]*(?:j|jd|julian|t|[ap]m)\W*\d|\bb\W*c\b|\dbc\b/i;

/** An interval's steps as [count, unit], or null when the text is not one in the listed form. */
function intervalSteps(text) {
  const steps = [];
  INTERVAL_STEP.lastIndex = /^[+-]/.test(text) ? 1 : 0;
  do {
    const m = INTERVAL_STEP.exec(text);
    if (!m || !INTERVAL_UNIT.test(m[2])) return null;
    steps.push([Number(m[1]), m[2]]);
  } while (INTERVAL_STEP.lastIndex < text.length);
  return steps;
}

/** A clock's seconds into its day, or NaN for one past 23:59:59.999999. */
function clockSeconds(text, half) {
  const m = CLOCK.exec(text);
  if (!m) return NaN;
  let h = Number(m[1]);
  const min = Number(m[2]), sec = Number(m[3] ?? 0);
  if (half) { if (h < 1 || h > 12) return NaN; h = (h % 12) + (/p/i.test(half) ? 12 : 0); }
  return h > 23 || min > 59 || sec >= 60 ? NaN : h * 3600 + min * 60 + sec;
}

function offsetOf(text) {
  if (UTC_ZONE.test(text)) return 0;
  const m = OFFSET.exec(text);
  return m ? Number(`${m[1]}1`) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) : undefined;
}

/** A quoted end's number: its value when plain decimal, undefined for a date, time or
 *  interval in a listed form and for text no such type reads, NaN for everything else. */
function textNumber(text) {
  if (TEXT_END.test(text) || NO_END.test(text) || DAY_END_DIGITS.test(text) || LATE_YEAR_DIGITS.test(text)) return NaN;
  if (NUMBER_TEXT.test(text)) return Number(text);
  const t = text.trim().replace(/\s+/g, " ");
  if (!/\d/.test(t)) return otherType(t) ? NaN : undefined;
  if (LETTER_CODE.test(t) || intervalSteps(t)) return undefined;
  const dated = DATED.exec(t);
  // Midnight of a dated time is an ordinary end; the end of the day (24:00, :60) is not.
  if (dated) return dated[2] === undefined || clockSeconds(dated[2]) >= 0 ? undefined : NaN;
  const timed = TIMED.exec(t);
  // (A time with its own offset falls outside the day: 00:00:01+15:59 is before every other.)
  if (timed) return !offsetOf(t) && clockSeconds(timed[1], timed[2]) > 0 ? undefined : NaN;
  return /^[^a-z0-9]*\d/i.test(t) || MAYBE_TIME.test(t) || otherType(t) ? NaN : undefined;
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

/** Does a range from `lo` to `hi` (numbers, or undefined) leave out some value of the smallest integer type? */
const insideInt2 = (lo, hi) => !(lo <= -32768 && hi >= 32767);
// Two ends three hours or more further apart by their offsets than by their clocks: every
// time of day on a column that keeps the time and its offset. (A clock change moves one by an hour.)
const OFFSETS_APART = 180;
// A time column reads only the clock of a dated end, so midnight of one day to the last
// minute of any day is its whole day; a date or timestamp cast says the column is not one.
const LAST_MINUTE = 23 * 3600 + 59 * 60;
function clockOf(text) {
  const t = text.trim().replace(/\s+/g, " "), dated = DATED.exec(t);
  if (dated) return dated[2] === undefined ? undefined : clockSeconds(dated[2]);
  const timed = TIMED.exec(t);
  return timed ? clockSeconds(timed[1], timed[2]) : undefined;
}
function endOf(node) {
  const cast = castOf(node), text = (cast?.arg ?? node)?.A_Const?.sval?.sval?.trim() ?? "";
  return { at: numberOf(node), offset: offsetOf(text), clock: /^(?:date|timestamp(?:tz)?)$/.test(cast?.type ?? "") ? undefined : clockOf(text) };
}
// A column that keeps a time and its offset orders by the clock less the offset, and its
// rows may be stored at any offset (by quarter hours). So the range is every time of day
// when, at some offset, it starts by midnight and ends in the last minute. An end that
// states no offset is read in the session's zone: none when neither does, else any.
const QUARTER = 15 * 60, ZONE_SPAN = 14 * 3600;
function wholeDay(lo, hi) {
  if (lo.clock === undefined || hi.clock === undefined) return false;
  // (A time column without an offset ignores the one an end states.)
  if (lo.clock === 0 && hi.clock >= LAST_MINUTE) return true;
  const mixed = (lo.offset === undefined) !== (hi.offset === undefined);
  const from = lo.clock - (lo.offset ?? 0) * 60, to = hi.clock - (hi.offset ?? 0) * 60 + (mixed ? ZONE_SPAN : 0);
  return to + Math.floor(-from / QUARTER) * QUARTER >= LAST_MINUTE;
}
const closes = (lo, hi) => insideInt2(lo.at, hi.at) && !(lo.offset - hi.offset >= OFFSETS_APART) && !wholeDay(lo, hi);
const RANGE_OPS = new Set(["<", ">", "<=", ">="]);
const rangesOn = (x, table) => { const c = columnOf(x, table); return c && c !== "ctid" ? c : null; };
// The forms a range's end may take. Anything else (arithmetic over numbers, a
// boolean or a date made a number, one cast on another) can come out at a
// type's limit in ways this does not work out, so it is not proven.
const INT_TYPE = /^int[248]$/;
// A cast with a precision (numeric(5,0), time(0)) or to float4 rounds its value, so it is none of the forms: its type reads as null.
const castOf = (node) => {
  const t = node?.TypeCast?.typeName;
  if (!t) return null;
  const name = ownName(t.names);
  return { type: t.typmods?.length || name === "float4" ? null : name, arg: node.TypeCast.arg, array: Boolean(t.arrayBounds) };
};
const isNumber = (c) => Boolean(c && (c.ival || c.fval));
/** A number, quoted text or a parameter, under one plain cast at most; a fraction is never cast to an integer (it rounds). */
function simpleEnd(node) {
  const cast = castOf(node), inner = cast ? cast.arg : node;
  // (An interval is a step, not an end: a time column reads '1 day' as its whole day.)
  if (cast && (cast.array || cast.type === "interval" || !PLAIN_TYPE.test(cast.type ?? ""))) return false;
  if (inner?.ParamRef) return true;
  if (inner?.A_Expr) { // -5, and -5::int as the parser reads it
    const e = inner.A_Expr;
    if (cast && INT_TYPE.test(cast.type) && !Number.isInteger(numberOf(inner))) return false;
    return e.kind === "AEXPR_OP" && !e.lexpr && /^[+-]$/.test(ownName(e.name) ?? "") && isNumber((castOf(e.rexpr)?.arg ?? e.rexpr)?.A_Const) && (!castOf(e.rexpr) || simpleEnd(e.rexpr));
  }
  const c = inner?.A_Const;
  if (!c || !(isNumber(c) || typeof c.sval?.sval === "string")) return false;
  return !(cast && INT_TYPE.test(cast.type)) || Number.isInteger(Number(c.ival ? c.ival.ival ?? 0 : c.fval ? c.fval.fval : c.sval.sval));
}
const isNow = (node) => Boolean(node?.SQLValueFunction || (node?.FuncCall && /^(?:now|statement_timestamp|transaction_timestamp)$/.test(ownName(node.FuncCall.funcname) ?? "")));
// A clock cut to fewer than six decimals (LOCALTIME(0)) rounds: the last half second of the day reads 24:00, or the
// next day's 00:00. So none is an end as a time of day; CURRENT_TIMESTAMP(0) as a date and time reaches no limit.
function roundedClock(node) {
  const v = castOf(node)?.arg.SQLValueFunction ?? node?.SQLValueFunction;
  if (!/_N$/.test(v?.op ?? "") || v.typmod >= 6) return false;
  return !/TIMESTAMP_N$/.test(v.op) || /^time(?:tz)?$/.test(castOf(node)?.type ?? "");
}
const nowEnd = (node) => { const c = castOf(node); return isNow(c ? c.arg : node) && !roundedClock(node) && (!c || (!c.array && PLAIN_TYPE.test(c.type ?? "") && !INT_TYPE.test(c.type))); };
// An interval's length, in days: of a parameter 0 (taken at face value, as every parameter is).
const UNIT_DAYS = [[/^y/i, 366], [/^mon/i, 31], [/^w/i, 7], [/^d/i, 1]];
const INTERVAL_DAYS_MAX = 366 * 1000;
function intervalDays(node) {
  const c = castOf(node);
  if (c && !c.array && c.type === "interval") {
    if (c.arg.ParamRef) return 0;
    const text = (c.arg.A_Const?.sval?.sval ?? "").trim().replace(/\s+/g, " ");
    const steps = intervalSteps(text);
    return steps ? steps.reduce((n, [k, u]) => n + k * (UNIT_DAYS.find(([re]) => re.test(u))?.[1] ?? 1), 0) : Infinity;
  }
  const e = node?.A_Expr; // an interval times a whole number or a parameter
  if (e?.kind !== "AEXPR_OP" || ownName(e.name) !== "*") return Infinity;
  const [i, k] = castOf(e.lexpr)?.type === "interval" ? [e.lexpr, e.rexpr] : [e.rexpr, e.lexpr];
  if (castOf(i)?.type !== "interval") return Infinity;
  const times = k?.ParamRef || castOf(k)?.arg.ParamRef ? 1 : k?.A_Const?.ival ? Math.abs(k.A_Const.ival.ival ?? 0) : Infinity;
  return intervalDays(i) * times;
}
/** A moment (now, a date, a parameter), or one plus or minus an interval of at most a thousand years. */
function endForm(node) {
  if (simpleEnd(node) || nowEnd(node)) return true;
  const e = node?.A_Expr;
  if (e?.kind !== "AEXPR_OP" || !e.lexpr || !/^[+-]$/.test(ownName(e.name) ?? "")) return false;
  const moment = nowEnd(e.lexpr) || (simpleEnd(e.lexpr) && /^(?:date|timestamp(?:tz)?)$/.test(castOf(e.lexpr)?.type ?? "")) || Boolean(e.lexpr.ParamRef);
  return moment && intervalDays(e.rexpr) <= INTERVAL_DAYS_MAX;
}
const rangeEnd = (v) => endForm(v) && isValue(v) && !booleans(v).length && !reachesEnd(v);

/** One end of a range on a column of `table`: { column, end: "lower" | "upper" }, or null. */
function rangeSide(node, table) {
  const n = node?.A_Expr, op = n?.kind === "AEXPR_OP" ? ownName(n.name) : null;
  if (!RANGE_OPS.has(op)) return null;
  const flipped = isValue(n.lexpr), [col, value] = flipped ? [n.rexpr, n.lexpr] : [n.lexpr, n.rexpr];
  const column = rangesOn(col, table);
  if (!column || !rangeEnd(value)) return null;
  return { column, end: (op[0] === ">") !== flipped ? "lower" : "upper", at: endOf(value) };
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
      if (!side) continue;
      const e = ends.get(side.column) ?? ends.set(side.column, { lower: [], upper: [] }).get(side.column);
      e[side.end].push(side.at);
    }
    return [...ends.values()].some((e) => e.lower.some((lo) => e.upper.some((hi) => closes(lo, hi))));
  }
  if (type === "NullTest") return n.nulltesttype === "IS_NULL" && own(n.arg);
  if (type !== "A_Expr") return false;

  const op = ownName(n.name), l = n.lexpr, r = n.rexpr, items = r?.List?.items;
  if (n.kind === "AEXPR_IN") return op === "=" && own(l) && items.every(isValue) && new Set(items.flatMap((v) => booleans(v))).size < 2;
  if (n.kind === "AEXPR_OP_ANY") return op === "=" && own(l) && Boolean(r.ParamRef || castArray(r) || r.A_ArrayExpr?.elements?.every((v) => v.A_Const && !booleans(v).length));
  if (n.kind === "AEXPR_BETWEEN") return ranges(l) && items.every(rangeEnd) && closes(...items.map(endOf));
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
