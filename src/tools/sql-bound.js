// Which rows a write can reach, for sql-judge.js. A POSITIVE rule: an UPDATE,
// DELETE or MERGE is bounded only when a top-level condition ties a column of
// its table to a value from outside the row:
//   col = value, col IN (values), col = ANY(array), a range against a value,
//   col IS NULL, a boolean column on its own,
//   col = a column of another relation that is itself bounded this way, and
//   col IN (SELECT ...) whose rows are.
// An OR counts when every branch does and the branches do not complete each
// other. Whatever is not on this list is not proven, whatever it means. Two things
// the text alone cannot say are taken at face value: that a range leaves rows
// out, and that a name in a subquery belongs to the subquery's table.

const VALUE_OPS = new Set(["+", "-", "*", "/", "||"]);
const VALUE_FUNCTIONS = new Set("now statement_timestamp transaction_timestamp clock_timestamp current_setting date_trunc timezone lower upper md5 to_timestamp to_date make_interval".split(" "));
const ROW_FUNCTIONS = new Set("unnest json_array_elements jsonb_array_elements json_array_elements_text jsonb_array_elements_text json_to_recordset jsonb_to_recordset json_populate_recordset jsonb_populate_recordset string_to_table".split(" "));
const COLUMN_FUNCTIONS = new Set(["min", "max", "unnest"]);
// System columns and functions of a whole row (t.pg_typeof) that are the same for every row.
const NOT_A_COLUMN = /^(?:tableoid|[cx]m(?:in|ax)|pg_.*|num_(?:non)?nulls)$/;
const MAX_RELATIONS = 64;
const TRUE_WORD = /^\s*(?:t|tr|tru|true|y|ye|yes|on|1)\s*$/i, FALSE_WORD = /^\s*(?:f|fa|fal|fals|false|n|no|of|off|0)\s*$/i;

/** A function or operator's name when it is PostgreSQL's own, else null. */
function ownName(parts) {
  const p = (parts ?? []).map((x) => x.String?.sval);
  return p.length === 1 || (p.length === 2 && p[0] === "pg_catalog") ? p.at(-1) : null;
}
const list = (node) => node?.List?.items ?? [];
const isBool = (t) => t?.names?.at(-1)?.String?.sval === "bool" && !t.arrayBounds;

/** A value that no row decides: a constant, a parameter, or a plain computation over them. */
function isValue(node) {
  const type = node && Object.keys(node)[0], n = node?.[type];
  switch (type) {
    case "A_Const": case "ParamRef": case "SQLValueFunction": return true;
    case "TypeCast": return isValue(n.arg) && (!isBool(n.typeName) || Boolean(n.arg.A_Const || n.arg.ParamRef));
    case "CollateClause": return isValue(n.arg);
    case "A_ArrayExpr": return (n.elements ?? []).every(isValue);
    case "RowExpr": return (n.args ?? []).every(isValue);
    case "A_Expr": return n.kind === "AEXPR_OP" && VALUE_OPS.has(ownName(n.name)) && (!n.lexpr || isValue(n.lexpr)) && isValue(n.rexpr);
    case "FuncCall": return VALUE_FUNCTIONS.has(ownName(n.funcname)) && (n.args ?? []).every(isValue);
    default: return false;
  }
}

// A condition's reach is the list of half-open sets it may be one of: a range or a
// boolean's one value. An empty list is a set no OR can complete.
const one = (side, name) => [{ name, side }];
function equals(name, values) {
  const words = values.flatMap((v) => {
    let c = v;
    while (c?.TypeCast) c = c.TypeCast.arg;
    if (c?.A_ArrayExpr) return c.A_ArrayExpr.elements ?? [];
    return [c];
  }).flatMap((v) => {
    let c = v;
    while (c?.TypeCast) c = c.TypeCast.arg;
    const k = c?.A_Const;
    if (k?.boolval) return [String(k.boolval.boolval ?? false)];
    const s = k?.sval?.sval;
    return s === undefined ? [] : s.replace(/^\s*\{|\}\s*$/g, "").split(",").map((x) => x.replace(/"/g, ""));
  });
  const yes = words.some((w) => TRUE_WORD.test(w)), no = words.some((w) => FALSE_WORD.test(w));
  return yes && no ? null : yes ? one("true", name) : no ? one("false", name) : [];
}
function complete(sides) {
  const by = new Map();
  for (const { name, side } of sides) {
    if (!by.has(name)) by.set(name, { low: 0, high: 0, both: 0, true: 0, false: 0, null: 0 });
    by.get(name)[side]++;
  }
  return [...by.values()].some((n) => (n.low && n.high) || (n.both && n.both + n.low + n.high > 1) || (n.true && n.false));
}

export function makeBounds() {
  const sources = new WeakMap(); // a query's columns, read once
  const visible = new WeakMap(); // the WITH queries a statement can see

  let depth = 0; // subqueries around this one, whose rows it can read
  let crowded = false; // inside a subquery of a statement that reads several relations

  /** The relation and name of a column, when the text says whose it is. */
  function column(node, scope) {
    const f = node?.ColumnRef?.fields?.map((x) => x.String?.sval);
    if (!f || f.includes(undefined) || NOT_A_COLUMN.test(f.at(-1))) return null;
    const from = f.length > 1 ? f.at(-2) : scope.size === 1 && !crowded ? scope.keys().next().value : null;
    const rel = scope.get(from);
    return rel ? { rel, name: f.at(-1), bare: f.length === 1 } : null;
  }
  const provides = (c) => {
    if (c.rel.restricted) return !c.rel.cols || c.rel.open || c.rel.cols.some((x) => x.name === c.name);
    return Boolean(c.rel.cols?.find((x) => x.name === c.name)?.ok);
  };

  /** Are the values a subquery answers bounded, and not the outer row's own? */
  function answers(select, ctes, col, scope) {
    const before = crowded;
    crowded ||= scope.size > 1; // a name with no table may be any of theirs
    depth++;
    const { cols } = source(select, ctes);
    depth--;
    crowded = before;
    // `id IN (SELECT id FROM other)` reads the outer id when the other table has none.
    return cols.length > 0 && cols.every((c) => c.ok && !c.loose?.some((x) => x.name === col.name && x.table !== col.rel.table));
  }

  /** How `node` bounds relation `rel`: a list of sides, or null when it is not proven to. */
  function reach(node, rel, scope, ctes) {
    const type = node && Object.keys(node)[0], n = node?.[type];
    const own = (x) => { const c = column(x?.RowExpr ? x.RowExpr.args?.[0] : x, scope); return c?.rel === rel ? c : null; };
    if (type === "BoolExpr") {
      if (n.boolop === "NOT_EXPR") { const c = own(n.args[0]); return c && one("false", c.name); }
      const all = n.args.map((a) => reach(a, rel, scope, ctes));
      if (n.boolop === "AND_EXPR") return all.find((s) => s?.length === 0) ?? all.find(Boolean) ?? null;
      const sides = all.every(Boolean) ? all.flat() : null;
      return sides && !complete(sides) ? sides : null;
    }
    if (type === "ColumnRef") { const c = own(node); return c && one("true", c.name); }
    if (type === "NullTest") { const c = n.nulltesttype === "IS_NULL" && !n.arg.RowExpr && own(n.arg); return c ? one("null", c.name) : null; }
    if (type === "BooleanTest") { const c = own(n.arg), side = { IS_TRUE: "true", IS_FALSE: "false" }[n.booltesttype]; return c && side ? one(side, c.name) : null; }
    if (type === "SubLink") {
      const c = n.subLinkType === "ANY_SUBLINK" && (!n.operName || ownName(n.operName) === "=") && own(n.testexpr);
      return c && answers(n.subselect, ctes, c, scope) ? [] : null;
    }
    if (type !== "A_Expr") return null;
    const op = ownName(n.name), l = own(n.lexpr), r = own(n.rexpr);
    if (n.kind === "AEXPR_IN") return l && op === "=" && list(n.rexpr).every(isValue) ? equals(l.name, list(n.rexpr)) : null;
    if (n.kind === "AEXPR_OP_ANY") {
      if (!l || op !== "=") return null;
      const q = n.rexpr?.SubLink;
      if (q) return q.subLinkType === "ARRAY_SUBLINK" && answers(q.subselect, ctes, l, scope) ? [] : null;
      return isValue(n.rexpr) ? equals(l.name, [n.rexpr]) : null;
    }
    if (n.kind === "AEXPR_BETWEEN") return l && list(n.rexpr).every(isValue) ? one("both", l.name) : null;
    const c = l ?? r, other = l ? n.rexpr : n.lexpr;
    if (!c || (l && r)) return null;
    if ((n.kind === "AEXPR_OP" && op === "=") || n.kind === "AEXPR_NOT_DISTINCT") {
      if (isValue(other)) return equals(c.name, [other]);
      const q = other?.SubLink;
      if (q) return q.subLinkType === "EXPR_SUBLINK" && answers(q.subselect, ctes, c, scope) ? [] : null;
      const o = column(other, scope);
      return o && provides(o) ? [] : null;
    }
    const low = { ">": true, ">=": true, "<": false, "<=": false }[op];
    if (n.kind !== "AEXPR_OP" || low === undefined || !isValue(other) || other.A_Const?.boolval || isBool(other.TypeCast?.typeName)) return null;
    return one(low === Boolean(l) ? "low" : "high", c.name);
  }

  /** Marks every relation in `scope` that the conditions bound, one through another. */
  function restrict(scope, conditions, ctes) {
    if (scope.size > MAX_RELATIONS) return;
    for (let pass = 0, more = true; more && pass < 8; pass++) {
      more = false;
      for (const rel of scope.values()) {
        if (!rel.restricted && conditions.some((c) => reach(c, rel, scope, ctes))) { rel.restricted = true; more = true; }
      }
    }
  }

  /** The relations a FROM list names, and the conditions of its inner joins. */
  function relations(from, ctes, scope = new Map(), conditions = []) {
    for (const item of from ?? []) {
      const type = Object.keys(item)[0], n = item[type], names = (n.alias?.colnames ?? []).map((x) => x.String.sval);
      const add = (name, rel) => scope.set(n.alias?.aliasname ?? name, rel);
      const derived = (q) => {
        const cols = q.cols.map((c, i) => ({ name: names[i] ?? c.name, ok: c.ok, loose: c.loose }));
        return { restricted: cols.length > 0 && cols.every((c) => c.ok), given: q.given, open: q.open, table: q.table, cols };
      };
      if (type === "RangeVar") {
        const cte = !n.schemaname && ctes.get(n.relname);
        add(n.relname, cte ? derived(cte) : { restricted: false, table: n.relname });
      } else if (type === "RangeSubselect") add(item, derived(source(n.subquery, ctes)));
      else if (type === "RangeFunction") {
        const calls = (n.functions ?? []).map((f) => list(f)[0]?.FuncCall);
        const given = calls.every((f) => f && ROW_FUNCTIONS.has(ownName(f.funcname)) && (f.args ?? []).every(isValue));
        add(calls[0] ? calls[0].funcname.at(-1).String.sval : item, { restricted: given, given });
      } else if (type === "JoinExpr" && !n.alias) {
        relations([n.larg, n.rarg], ctes, scope, conditions);
        if (n.jointype === "JOIN_INNER" && n.quals) conditions.push(n.quals);
      } else add(item, { restricted: false });
    }
    return { scope, conditions };
  }

  /** What a query answers: its columns, each bounded or not. */
  function source(query, ctes) {
    let s = sources.get(query);
    if (!s) { s = readSource(query, ctes); sources.set(query, s); }
    return s;
  }
  function readSource(query, outer) {
    const type = Object.keys(query)[0], n = query[type];
    const ctes = withQueries(n, outer);
    if (type === "SelectStmt") {
      if (n.valuesLists) {
        const ok = n.valuesLists.every((v) => list(v).every(isValue));
        return { given: ok, cols: list(n.valuesLists[0]).map((_, i) => ({ name: `column${i + 1}`, ok })) };
      }
      if (n.larg) {
        const a = source(wrapped(n, "larg"), ctes), b = source(wrapped(n, "rarg"), ctes);
        return { cols: a.cols.map((c, i) => ({ name: c.name, ok: Boolean(c.ok && b.cols[i]?.ok), loose: [...(c.loose ?? []), ...(b.cols[i]?.loose ?? [])] })) };
      }
      const { scope, conditions } = relations(n.fromClause, ctes);
      restrict(scope, [...conditions, ...(n.whereClause ? [n.whereClause] : [])], ctes);
      return answer(n.targetList, scope);
    }
    const scope = type === "InsertStmt" ? new Map([[n.relation.relname, { restricted: Boolean(n.selectStmt?.SelectStmt.valuesLists) }]]) : targetScope(type, n, n.whereClause, ctes);
    return answer(n.returningClause?.exprs, scope ?? new Map());
  }
  const wraps = new WeakMap();
  function wrapped(n, side) {
    if (!wraps.has(n[side])) wraps.set(n[side], { SelectStmt: n[side] });
    return wraps.get(n[side]);
  }
  function answer(targets, scope) {
    let open = false;
    const table = scope.size === 1 ? scope.values().next().value.table : undefined;
    const cols = (targets ?? []).map(({ ResTarget: t }) => {
      let v = t.val;
      while (v.TypeCast) v = v.TypeCast.arg;
      if (v.FuncCall && COLUMN_FUNCTIONS.has(ownName(v.FuncCall.funcname)) && v.FuncCall.args?.length === 1) v = v.FuncCall.args[0];
      const name = t.name ?? v.ColumnRef?.fields.at(-1).String?.sval;
      if (v.ColumnRef?.fields.at(-1).A_Star) {
        open = true;
        const of = v.ColumnRef.fields.at(-2)?.String?.sval;
        const rels = of ? [scope.get(of)] : [...scope.values()];
        return { name, ok: rels.length > 0 && rels.every((r) => r?.restricted) };
      }
      const c = column(v, scope);
      const known = c?.rel.cols?.find((x) => x.name === c.name);
      const loose = known ? known.loose : c?.bare && (c.rel.open || !c.rel.cols) ? [{ name: c.name, table: c.rel.given ? undefined : c.rel.table }] : undefined;
      return { name, ok: c ? provides(c) : isValue(v), loose };
    });
    return { cols, open, table: open ? table : undefined };
  }

  /** The WITH queries a statement's own parts can name. */
  function withQueries(n, outer = visible.get(n) ?? new Map()) {
    if (!n.withClause || n.withClause.ctes.length > MAX_RELATIONS) return outer;
    const ctes = new Map(outer);
    for (const { CommonTableExpr: c } of n.withClause.ctes) {
      const inner = Object.values(c.ctequery)[0];
      visible.set(inner, new Map(ctes));
      if (n.withClause.recursive) ctes.delete(c.ctename); // its own name is not an outer one
      const q = source(c.ctequery, ctes), names = (c.aliascolnames ?? []).map((x) => x.String.sval);
      ctes.set(c.ctename, { ...q, cols: q.cols.map((x, i) => ({ name: names[i] ?? x.name, ok: x.ok, loose: depth ? x.loose : undefined })) });
    }
    return ctes;
  }

  function targetScope(type, n, conditions, ctes) {
    const target = { restricted: false, table: n.relation.relname };
    const { scope, conditions: joins } = relations(type === "MergeStmt" ? [n.sourceRelation] : type === "DeleteStmt" ? n.usingClause : n.fromClause, ctes);
    const all = new Map([[n.relation.alias?.aliasname ?? n.relation.relname, target], ...scope]);
    if ([...all.values()][0] !== target) return null; // two relations of one name
    restrict(all, [...joins, ...[conditions].flat().filter(Boolean)], ctes);
    return all;
  }

  return {
    /** Are the rows an UPDATE, DELETE or MERGE reaches bounded by these conditions? */
    bounded(type, n, conditions) {
      if (conditions[0]?.CurrentOfExpr) return true;
      const scope = targetScope(type, n, conditions, withQueries(n));
      return Boolean(scope?.values().next().value.restricted);
    },
    /** Are the rows an INSERT ... ON CONFLICT DO UPDATE can change bounded? */
    upsertBounded(n) {
      const ctes = withQueries(n), q = n.selectStmt?.SelectStmt;
      if (!q || q.valuesLists) return true;
      if (!q.larg && [...relations(q.fromClause, withQueries(q, ctes)).scope.values()].every((r) => r.given)) return true;
      const scope = new Map([[n.relation.alias?.aliasname ?? n.relation.relname, { restricted: false, table: n.relation.relname }], ["excluded", { restricted: false }]]);
      restrict(scope, [n.onConflictClause.whereClause].filter(Boolean), ctes);
      return scope.values().next().value.restricted;
    },
    /** Reads a statement's WITH queries, so a write inside one sees those before it. */
    enter: (n) => { if (n.withClause) withQueries(n); },
  };
}
