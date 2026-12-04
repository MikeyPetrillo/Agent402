// Which writes sql-judge.js may certify: only the ones this short list proves.
//   UPDATE or DELETE of one table, with a top-level AND term that ties one of its
//   columns to a value: =, IN (values), = ANY(array), a range, BETWEEN, IS NULL,
//   lower/upper/trim(col) = value, LIKE 'text%', col ->> 'key' = value, or
//   IN (SELECT column FROM one table WHERE <the same>), one level deep;
//   INSERT ... VALUES, and an upsert of plain values.
// Everything else is not proven, whatever it means. Two things the text cannot say
// are taken at face value: a range or a text prefix leaves rows out, and so does a parameter.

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
  if (node.A_ArrayExpr) return (node.A_ArrayExpr.elements ?? []).flatMap((e) => booleans(e, cast));
  const c = node.A_Const;
  if (c?.boolval) return [c.boolval.boolval ?? false];
  if (c?.ival) return cast ? [Boolean(c.ival.ival)] : [];
  if (!c?.sval) return cast && !node.ParamRef && !c?.isnull ? [true, false] : [];
  return (c.sval.sval ?? "").replace(/[{}"]/g, "").split(",").flatMap((w) => {
    const word = w.trim().toLowerCase();
    return word === "" ? [] : /^(?:1|on)$/.test(word) || "true".startsWith(word) || "yes".startsWith(word) ? [true]
      : /^(?:0|off?)$/.test(word) || "false".startsWith(word) || "no".startsWith(word) ? [false] : [];
  });
}
/** Values that leave rows out, which both booleans together do not. */
const some = (values) => new Set(values.flatMap((v) => booleans(v))).size < 2;

/** Is this one of `table`'s own columns? A bare name is, unless it can be an outer table's. */
function isColumn(node, table, bare) {
  const f = node?.ColumnRef?.fields.map((x) => x.String?.sval);
  if (!f || f.includes(undefined) || NOT_A_COLUMN.test(f.at(-1))) return false;
  if (f.length === 1) return bare;
  if (f.length === 2) return f[0] === (table.alias?.aliasname ?? table.relname);
  return f.length === 3 && !table.alias && f[0] === table.schemaname && f[1] === table.relname;
}

/** Does a condition prove that a write to `table` leaves rows out? */
function bounds(node, table, outer) {
  const type = node && Object.keys(node)[0], n = node?.[type];
  const bare = !outer || (outer.relname === table.relname && outer.schemaname === table.schemaname);
  const own = (x) => isColumn(x, table, bare);
  if (type === "BoolExpr") return n.boolop === "AND_EXPR" && n.args.some((a) => bounds(a, table, outer));
  if (type === "NullTest") return n.nulltesttype === "IS_NULL" && own(n.arg);
  if (type === "SubLink") return !outer && n.subLinkType === "ANY_SUBLINK" && !n.operName && own(n.testexpr) && picks(n.subselect.SelectStmt, table);
  if (type !== "A_Expr") return false;

  const op = ownName(n.name), l = n.lexpr, r = n.rexpr, items = r?.List?.items;
  if (n.kind === "AEXPR_IN") return op === "=" && own(l) && items.every(isValue) && some(items);
  if (n.kind === "AEXPR_OP_ANY") return op === "=" && own(l) && (isValue(r.TypeCast?.arg ?? r) || ((r.TypeCast?.arg ?? r).A_ArrayExpr?.elements ?? [null]).every(isValue)) && some([r]);
  if (n.kind === "AEXPR_BETWEEN") return own(l) && items.every((v) => isValue(v) && !booleans(v).length);
  if (n.kind === "AEXPR_LIKE" || n.kind === "AEXPR_ILIKE") return /^~~\*?$/.test(op) && own(l) && /^_*[^_%]/.test(r.A_Const?.sval?.sval ?? "");
  if (n.kind !== "AEXPR_OP") return false;
  const [col, value] = isValue(l) ? [r, l] : [l, r];
  if (!isValue(value)) return false;
  if (op !== "=") return ["<", ">", "<=", ">="].includes(op) && own(col) && !booleans(value).length;
  const call = col.FuncCall, get = col.A_Expr;
  return own(col)
    || Boolean(call && COLUMN_FUNCTIONS.has(ownName(call.funcname)) && call.args?.length === 1 && own(call.args[0]))
    || Boolean(get?.kind === "AEXPR_OP" && ownName(get.name) === "->>" && own(get.lexpr) && get.rexpr.A_Const);
}

/** SELECT column FROM one table WHERE <a condition that bounds it>. */
function picks(q, outer) {
  const table = q?.fromClause?.length === 1 && q.fromClause[0].RangeVar;
  if (!table || q.withClause || q.targetList.length !== 1) return false;
  const bare = outer.relname === table.relname && outer.schemaname === table.schemaname;
  return isColumn(q.targetList[0].ResTarget.val, table, bare) && bounds(q.whereClause, table, outer);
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
