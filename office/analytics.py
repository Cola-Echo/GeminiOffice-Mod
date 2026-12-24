"""DuckDB report sources and read-only queries within the declared input files."""
import json
import re
from contextlib import contextmanager,nullcontext
from itertools import chain,islice
from threading import Timer

from reports import SourceCellErrors, checked, digest, file_label, input_path, normalize_recipe, quoted, scalar, table_stream


NUMBER = re.compile(
    r"(?P<sign>[+-]?)\s*(?P<currency>[¥￥$€£]?)\s*(?P<postsign>[+-]?)\s*"
    r"(?P<whole>0|[1-9][0-9]*|[1-9][0-9]{0,2}(?:,[0-9]{3})+)(?:\.(?P<fraction>[0-9]+))?\Z"
)
IDENTIFIER = re.compile(
    r"编号|编码|号码|账号|帐号|证号|邮编|电话|手机|工号|单号|卡号|税号"
    r"|(?:^|[^a-z])(?:id|code|sku|zip|phone|mobile)(?:$|[^a-z])|(?:Id|ID|Code)$"
)


def normalize_formatted_number(text):
    """Normalize formatted numeric strings ('1,234.56', '¥ 1,200', '( 1,200.50 )') to canonical numeric string, or None."""
    if not isinstance(text, str):
        return None
    stripped = text.strip()
    if not stripped:
        return None
    accounting = stripped.startswith("(") and stripped.endswith(")")
    inner = stripped[1:-1].strip() if accounting else stripped
    match = NUMBER.fullmatch(inner)
    if not match or (match["sign"] and match["postsign"]) or (accounting and (match["sign"] or match["postsign"])):
        return None
    sign = "-" if accounting else (match["sign"] or match["postsign"] or "")
    if sign == "+":
        sign = ""
    whole = match["whole"].replace(",", "")
    frac = match["fraction"]
    return f"{sign}{whole}.{frac}" if frac is not None else f"{sign}{whole}"


TYPE_ALIASES = {
    "text": "text", "str": "text", "string": "text", "varchar": "text", "char": "text", "nvarchar": "text", "clob": "text",
    "integer": "integer", "int": "integer", "bigint": "integer", "smallint": "integer", "tinyint": "integer", "int64": "integer", "int32": "integer",
    "decimal": "decimal", "numeric": "decimal", "float": "decimal", "double": "decimal", "real": "decimal", "number": "decimal", "float64": "decimal", "money": "decimal",
    "date": "date",
    "timestamp": "timestamp", "datetime": "timestamp", "timestamptz": "timestamp",
}


def normalize_column_types(hints, headers):
    checked(isinstance(hints, dict), "column_types 需要是 {列名: 类型} 对象")
    normalized = {}
    for raw_col, raw_type in hints.items():
        col = raw_col.strip() if isinstance(raw_col, str) else ""
        checked(col in headers, f"列类型中的表头「{raw_col}」不存在。可见表头：" + "、".join(headers[:24]))
        key = raw_type.strip().lower() if isinstance(raw_type, str) else ""
        canonical = TYPE_ALIASES.get(key)
        checked(canonical is not None, f"列「{col}」的类型「{raw_type}」不受支持，请使用 text、integer、decimal、date 或 timestamp")
        normalized[col] = canonical
    return normalized


def import_rows(db, name, records, hints):
    headers = [str(h).strip() if h is not None else "" for h in next(records, [])]
    while headers and not headers[-1]:
        headers.pop()
    checked(0 < len(headers) <= 256 and all(headers) and len({h.casefold() for h in headers}) == len(headers),
            "列名不能为空或重复")
    hints = normalize_column_types(hints or {}, headers)
    columns = [quoted(h) for h in headers]
    db.execute("CREATE TEMP TABLE " + name + " (" + ",".join(c+" VARCHAR" for c in columns) + ")")
    def insert_vectors(field_names, vectors):
        fields = ",".join(field_names)
        params = ",".join("unnest(?::VARCHAR[])" for _ in field_names)
        db.execute(f"INSERT INTO {name} ({fields}) SELECT {params}", vectors)
    errors = None
    # Inspect every nonempty value before converting a column. A late padded ID must survive.
    shapes = {i: [0, 0, None] for i,h in enumerate(headers) if hints.get(h) in ("integer", "decimal") or
              h not in hints and not (IDENTIFIER.search(h) or IDENTIFIER.search(h.lower()))}
    while batch := list(islice(records, 1024)):
        vectors = [[] for _ in headers]
        issues = {}
        for row in batch:
            problems = getattr(row, "errors", None)
            row = list(row)
            checked(not any(v not in (None, "") for v in row[len(headers):]) and
                    (not problems or max(problems) < len(headers)), "数据行超过表头宽度")
            if not problems and not any(v not in (None, "") for v in row):
                continue
            if problems:
                for index, message in problems.items():
                    issues.setdefault(index, []).append((len(vectors[0]), message))
            for i, vector in enumerate(vectors):
                value = scalar(row[i]) if i < len(row) else None
                text = None if value is None else str(value)
                vector.append(text)
                if i not in shapes or text in (None, ""):
                    continue
                stripped = text.strip()
                if not stripped:
                    continue
                accounting = stripped.startswith("(") and stripped.endswith(")")
                match = NUMBER.fullmatch(stripped[1:-1].strip() if accounting else stripped)
                shape = shapes[i]
                currency = match["currency"].replace("￥","¥") if match else ""
                if (not match or match["sign"] and match["postsign"] or accounting and (match["sign"] or match["postsign"])
                        or currency and shape[2] and shape[2] != currency):
                    checked(headers[i] not in hints, "列中含有不能无损转为数字的值：" + headers[i])
                    del shapes[i]
                    continue
                whole = match["whole"].replace(",", "")
                if headers[i] not in hints and isinstance(row[i], str) and not match["fraction"] and not currency and "," not in text and len(whole) > 15:
                    del shapes[i]
                    continue
                shape[0] = max(shape[0], len(whole))
                shape[1] = max(shape[1], len(match["fraction"] or ""))
                shape[2] = currency or shape[2]
        if vectors[0]:
            fields = list(columns)
            for index, problems in issues.items():
                if errors is None:
                    errors = SourceCellErrors(db, name, headers)
                fields.append(errors.column(index))
                messages = [None] * len(vectors[0])
                for position, message in problems:
                    messages[position] = message
                vectors.append(messages)
            insert_vectors(fields, vectors)
    for i, (header, col) in enumerate(zip(headers, columns)):
        target = {"date":"DATE", "timestamp":"TIMESTAMP"}.get(hints.get(header))
        if i in shapes:
            digits, scale, _ = shapes[i]
            checked(hints.get(header) != "integer" or not scale, "整数列含小数：" + header)
            checked(header not in hints or digits+scale <= 38, "数值精度超过 DuckDB 范围：" + header)
            if (digits or header in hints) and digits+scale <= 38:
                if hints.get(header) == "decimal":
                    target = f"DECIMAL(38,{scale})"
                else:
                    target = "BIGINT" if not scale and digits <= 18 else f"DECIMAL(38,{scale})"
        if target:
            if i in shapes:
                value = f"""translate(replace(trim({col}), '(', '-'), ',¥￥$€£) \t\r\n', '')"""
            else:
                value = f"trim({col})"
            db.execute(f"ALTER TABLE {name} ALTER COLUMN {col} TYPE {target} USING CAST(NULLIF({value}, '') AS {target})")
    if errors is not None:
        errors.expose("error")
    return errors


class _RewriteBailout(Exception):
    pass


def _ast_col_ref(parts, alias=""):
    return {"class": "COLUMN_REF", "type": "COLUMN_REF", "alias": alias, "column_names": list(parts)}


def _ast_guarded_expr(alias_prefix, col_name, err_col_name, out_alias=""):
    prefix = [alias_prefix] if alias_prefix else []
    return {
        "class": "CASE",
        "type": "CASE_EXPR",
        "alias": out_alias,
        "case_checks": [{
            "when_expr": {
                "class": "OPERATOR",
                "type": "OPERATOR_IS_NULL",
                "alias": "",
                "children": [_ast_col_ref(prefix + [err_col_name])],
            },
            "then_expr": _ast_col_ref(prefix + [col_name]),
        }],
        "else_expr": {
            "class": "FUNCTION",
            "type": "FUNCTION",
            "alias": "",
            "function_name": "error",
            "schema": "",
            "filter": None,
            "order_bys": {"type": "ORDER_MODIFIER", "orders": []},
            "distinct": False,
            "is_operator": False,
            "export_state": False,
            "catalog": "",
            "arguments": [{"name": "", "expression": _ast_col_ref(prefix + [err_col_name])}],
            "qualified_name": {"path": ["error"]},
        },
    }


_AGGREGATE_FUNCTIONS = frozenset({
    "count", "sum", "avg", "mean", "min", "max", "string_agg", "group_concat",
    "list", "array_agg", "first", "last", "any_value", "arbitrary", "median",
    "mode", "quantile", "quantile_cont", "quantile_disc", "percentile_cont",
    "percentile_disc", "stddev", "stddev_pop", "stddev_samp", "var_pop",
    "var_samp", "variance", "bool_and", "bool_or", "bit_and", "bit_or",
    "bit_xor", "arg_min", "arg_max", "min_by", "max_by", "product", "histogram",
})


def _ast_has_agg_or_window(expr):
    if isinstance(expr, list):
        return any(_ast_has_agg_or_window(x) for x in expr)
    if not isinstance(expr, dict):
        return False
    cls = expr.get("class")
    if cls == "WINDOW":
        return True
    if cls == "FUNCTION" and (expr.get("function_name") or "").lower() in _AGGREGATE_FUNCTIONS:
        return True
    if cls == "SUBQUERY":
        return False
    return any(_ast_has_agg_or_window(v) for v in expr.values())


def _rewrite_query_for_cell_errors(db, sql, error_sources, tables):
    """Inline cell-error guards onto backing tables so filters/joins/limits run before error() fires.

    DuckDB refuses to push throwing predicates (e.g. implicit CAST in `WHERE id = 1055` on a VARCHAR ID
    column) past a TEMP VIEW projection containing `error(...)`. Rewriting references to error-bearing
    tables onto their raw backing tables and inlining `CASE WHEN err IS NULL THEN col ELSE error(err) END`
    at actual column use sites (with pass-through propagation for simple CTEs/subqueries and post-LIMIT
    wrapping) ensures errors fire only when consumed by surviving rows, aggregates, or evaluated predicates.
    """
    if not error_sources:
        return None
    cleaned_sql = sql.strip().rstrip(";")
    try:
        raw_json = db.execute("SELECT json_serialize_sql(?)", [cleaned_sql]).fetchone()[0]
        parsed = json.loads(raw_json)
    except Exception:
        return None
    if parsed.get("error") or len(parsed.get("statements") or []) != 1:
        return None

    # Capture original output column names cleanly via LIMIT 0 (never evaluates row data / error()).
    orig_top_cols = None
    try:
        orig_top_cols = [d[0] for d in db.execute(f"SELECT * FROM ({cleaned_sql}) LIMIT 0").description]
    except Exception:
        orig_top_cols = None

    changed = [False]
    counter = [0]

    def resolve_col(col_names, local_bindings, outer_scope):
        if len(col_names) == 2:
            rel, col = col_names[0].casefold(), col_names[1].casefold()
            for scope in (local_bindings, outer_scope):
                for b in scope:
                    if b["alias"].casefold() == rel:
                        if col in b["err_map"]:
                            return b["alias"], *b["err_map"][col]
                        return None
            return None
        if len(col_names) == 1:
            col = col_names[0].casefold()
            for scope in (local_bindings, outer_scope):
                matches = [
                    b for b in scope
                    if b["headers"] is not None and any(h.casefold() == col for h in b["headers"])
                ]
                if len(matches) == 1:
                    b = matches[0]
                    if col in b["err_map"]:
                        return b["alias"], *b["err_map"][col]
                    return None
                if len(matches) > 1:
                    return None
            return None
        return None

    def rewrite_expr(expr, local_bindings, outer_scope, local_sources, *, top_select=False):
        if expr is None or not isinstance(expr, dict):
            return expr
        cls = expr.get("class")
        if cls == "COLUMN_REF":
            hit = resolve_col(expr.get("column_names") or [], local_bindings, outer_scope)
            if hit is not None:
                alias_prefix, exact_col, err_col = hit
                out_alias = expr.get("alias") or (exact_col if top_select else "")
                changed[0] = True
                return _ast_guarded_expr(alias_prefix, exact_col, err_col, out_alias=out_alias)
            return expr
        if cls == "SUBQUERY":
            sub = expr.get("subquery")
            if isinstance(sub, dict) and isinstance(sub.get("node"), dict):
                sub["node"] = rewrite_node(sub["node"], local_sources, local_bindings + outer_scope)[0]
            return expr
        if cls == "STAR":
            return expr
        for k, v in list(expr.items()):
            if isinstance(v, dict):
                expr[k] = rewrite_expr(v, local_bindings, outer_scope, local_sources)
            elif isinstance(v, list):
                for idx, elem in enumerate(v):
                    if isinstance(elem, dict):
                        if "expression" in elem and isinstance(elem["expression"], dict):
                            elem["expression"] = rewrite_expr(elem["expression"], local_bindings, outer_scope, local_sources)
                        elif "when_expr" in elem:
                            elem["when_expr"] = rewrite_expr(elem["when_expr"], local_bindings, outer_scope, local_sources)
                            elem["then_expr"] = rewrite_expr(elem["then_expr"], local_bindings, outer_scope, local_sources)
                        elif "class" in elem:
                            v[idx] = rewrite_expr(elem, local_bindings, outer_scope, local_sources)
        return expr

    def walk_from(tbl, local_sources, outer_scope, bindings, join_conds):
        if tbl is None or not isinstance(tbl, dict):
            return
        ttype = tbl.get("type")
        if ttype == "EMPTY":
            return
        if ttype == "BASE_TABLE":
            tname = tbl.get("table_name", "")
            schema = tbl.get("schema_name", "")
            catalog = tbl.get("catalog_name", "")
            tkey = tname.casefold()
            if (not schema or schema.casefold() in ("main", "temp")) and not catalog and tkey in local_sources:
                src = local_sources[tkey]
                if not src["is_cte"]:
                    tbl["table_name"] = src["raw_name"]
                    tbl["qualified_name"] = {"path": [src["raw_name"]]}
                    if not tbl.get("alias"):
                        tbl["alias"] = tname
                    changed[0] = True
                eff = tbl.get("alias") or tname
                bindings.append({"alias": eff, "has_errors": True, "headers": src["headers"], "err_map": src["err_map"]})
            else:
                eff = tbl.get("alias") or tname
                tinfo = tables.get(tkey)
                bindings.append({"alias": eff, "has_errors": False, "headers": tinfo["columns"] if tinfo else None, "err_map": {}})
            return
        if ttype == "JOIN":
            if tbl.get("ref_type") == "NATURAL" or tbl.get("using_columns"):
                raise _RewriteBailout()
            walk_from(tbl.get("left"), local_sources, outer_scope, bindings, join_conds)
            walk_from(tbl.get("right"), local_sources, outer_scope, bindings, join_conds)
            if tbl.get("condition") is not None:
                join_conds.append(tbl)
            return
        if ttype == "SUBQUERY":
            sub = tbl.get("subquery")
            if isinstance(sub, dict) and isinstance(sub.get("node"), dict):
                sub["node"], sub_bind = rewrite_node(sub["node"], local_sources, outer_scope, allow_passthrough=True)
                eff = tbl.get("alias") or ""
                if sub_bind is not None:
                    bindings.append({"alias": eff, "has_errors": True, "headers": sub_bind["headers"], "err_map": sub_bind["err_map"]})
                else:
                    bindings.append({"alias": eff, "has_errors": False, "headers": None, "err_map": {}})
            return
        raise _RewriteBailout()

    def rewrite_node(node, active_sources, outer_scope, allow_passthrough=False, is_root=False):
        ntype = node.get("type")
        local_sources = dict(active_sources)
        cte_map = (node.get("cte_map") or {}).get("map") or []
        for entry in cte_map:
            cte_name = entry.get("key", "")
            cte_key = cte_name.casefold()
            local_sources.pop(cte_key, None)
            val = entry.get("value") or {}
            qnode = val.get("query_node")
            if isinstance(qnode, dict):
                can_pt = not val.get("aliases") and qnode.get("type") == "SELECT_NODE"
                qnode, cte_bind = rewrite_node(qnode, local_sources, outer_scope, allow_passthrough=can_pt)
                val["query_node"] = qnode
                if cte_bind is not None:
                    local_sources[cte_key] = {**cte_bind, "raw_name": cte_name, "is_cte": True}

        if ntype == "SET_OPERATION_NODE":
            for side in ("left", "right"):
                if isinstance(node.get(side), dict):
                    node[side] = rewrite_node(node[side], local_sources, outer_scope)[0]
            if isinstance(node.get("children"), list):
                node["children"] = [rewrite_node(c, local_sources, outer_scope)[0] for c in node["children"]]
            return node, None

        if ntype != "SELECT_NODE":
            raise _RewriteBailout()

        bindings = []
        join_conds = []
        walk_from(node.get("from_table"), local_sources, outer_scope, bindings, join_conds)
        any_err = any(b["has_errors"] for b in bindings) or any(b["has_errors"] for b in outer_scope)

        for jtbl in join_conds:
            jtbl["condition"] = rewrite_expr(jtbl["condition"], bindings, outer_scope, local_sources)
        if node.get("where_clause") is not None:
            node["where_clause"] = rewrite_expr(node["where_clause"], bindings, outer_scope, local_sources)
        if node.get("having") is not None:
            node["having"] = rewrite_expr(node["having"], bindings, outer_scope, local_sources)
        if node.get("qualify") is not None:
            node["qualify"] = rewrite_expr(node["qualify"], bindings, outer_scope, local_sources)
        if isinstance(node.get("group_expressions"), list):
            node["group_expressions"] = [rewrite_expr(g, bindings, outer_scope, local_sources) for g in node["group_expressions"]]

        modifiers = node.get("modifiers") or []
        has_limit = any(m.get("type") in ("LIMIT_MODIFIER", "LIMIT_PERCENT_MODIFIER") for m in modifiers)
        has_distinct = any(m.get("type") == "DISTINCT_MODIFIER" for m in modifiers)
        has_group = bool(node.get("group_expressions") or node.get("group_sets"))
        for mod in modifiers:
            if mod.get("type") == "ORDER_MODIFIER":
                for order in mod.get("orders") or []:
                    if isinstance(order.get("expression"), dict):
                        order["expression"] = rewrite_expr(order["expression"], bindings, outer_scope, local_sources)

        select_list = node.get("select_list") or []
        is_simple = (
            not has_group and not node.get("having") and not node.get("qualify")
            and not has_distinct and not _ast_has_agg_or_window(select_list)
        )
        want_passthrough = allow_passthrough and any_err and is_simple and not has_limit
        want_limit_defer = (not want_passthrough) and any_err and is_simple and has_limit

        def _build_select(enable_defer):
            new_sel = []
            def_cols = []
            extra_errs = []
            headers_out = []
            defer_ok = enable_defer

            def _next_err_alias():
                counter[0] += 1
                return f"_office_def_err_{counter[0]}"

            for item in select_list:
                if item.get("class") == "STAR":
                    if (item.get("exclude_list") or item.get("replace_list") or item.get("rename_list")
                            or item.get("columns") or item.get("qualified_exclude_list")):
                        raise _RewriteBailout()
                    rel = item.get("relation_name") or ""
                    if rel:
                        target_bs = [b for b in bindings if b["alias"].casefold() == rel.casefold()]
                        if len(target_bs) == 1 and target_bs[0]["has_errors"]:
                            b = target_bs[0]
                            changed[0] = True
                            for h in b["headers"]:
                                headers_out.append(h)
                                if h.casefold() in b["err_map"]:
                                    exact_col, err_col = b["err_map"][h.casefold()]
                                    if defer_ok:
                                        ea = _next_err_alias()
                                        new_sel.append(_ast_col_ref([b["alias"], exact_col], alias=exact_col))
                                        extra_errs.append(_ast_col_ref([b["alias"], err_col], alias=ea))
                                        def_cols.append((exact_col, ea))
                                    else:
                                        new_sel.append(_ast_guarded_expr(b["alias"], exact_col, err_col, out_alias=exact_col))
                                else:
                                    new_sel.append(_ast_col_ref([b["alias"], h]))
                        else:
                            new_sel.append(item)
                            if len(target_bs) == 1 and target_bs[0]["headers"] is not None:
                                headers_out.extend(target_bs[0]["headers"])
                            else:
                                defer_ok = False
                    elif any(b["has_errors"] for b in bindings):
                        if any(b["headers"] is None for b in bindings):
                            raise _RewriteBailout()
                        changed[0] = True
                        for b in bindings:
                            for h in b["headers"]:
                                headers_out.append(h)
                                if h.casefold() in b["err_map"]:
                                    exact_col, err_col = b["err_map"][h.casefold()]
                                    if defer_ok:
                                        ea = _next_err_alias()
                                        new_sel.append(_ast_col_ref([b["alias"], exact_col], alias=exact_col))
                                        extra_errs.append(_ast_col_ref([b["alias"], err_col], alias=ea))
                                        def_cols.append((exact_col, ea))
                                    else:
                                        new_sel.append(_ast_guarded_expr(b["alias"], exact_col, err_col, out_alias=exact_col))
                                else:
                                    new_sel.append(_ast_col_ref([b["alias"], h]))
                    else:
                        new_sel.append(item)
                        defer_ok = False
                else:
                    if defer_ok and item.get("class") == "COLUMN_REF":
                        hit = resolve_col(item.get("column_names") or [], bindings, outer_scope)
                        if hit is not None:
                            alias_prefix, exact_col, err_col = hit
                            out_name = item.get("alias") or exact_col
                            ea = _next_err_alias()
                            new_sel.append(_ast_col_ref([alias_prefix, exact_col], alias=out_name))
                            extra_errs.append(_ast_col_ref([alias_prefix, err_col], alias=ea))
                            def_cols.append((out_name, ea))
                            headers_out.append(out_name)
                            changed[0] = True
                            continue
                    rewritten = rewrite_expr(json.loads(json.dumps(item)), bindings, outer_scope, local_sources, top_select=True)
                    new_sel.append(rewritten)
                    out_name = rewritten.get("alias") or (rewritten["column_names"][-1] if rewritten.get("class") == "COLUMN_REF" else "")
                    if out_name:
                        headers_out.append(out_name)
                    else:
                        defer_ok = False
            unique_headers = len(headers_out) == len(new_sel) and len({h.casefold() for h in headers_out}) == len(headers_out)
            return new_sel, def_cols, extra_errs, headers_out, (defer_ok and unique_headers)

        new_select, deferred_cols, extra_err_exprs, out_headers, defer_valid = _build_select(want_passthrough or want_limit_defer)
        if not defer_valid and deferred_cols:
            new_select, deferred_cols, extra_err_exprs, out_headers, defer_valid = _build_select(False)

        if want_passthrough and defer_valid and deferred_cols:
            node["select_list"] = new_select + extra_err_exprs
            err_map = {col.casefold(): (col, ea) for col, ea in deferred_cols}
            return node, {"headers": out_headers, "err_map": err_map}

        if want_limit_defer and defer_valid and deferred_cols:
            node["select_list"] = new_select + extra_err_exprs
            sub_alias = "_office_lim_" + str(counter[0])
            err_by = {col.casefold(): ea for col, ea in deferred_cols}
            outer_select = [
                _ast_guarded_expr(sub_alias, h, err_by[h.casefold()], out_alias=h)
                if h.casefold() in err_by else _ast_col_ref([sub_alias, h], alias=h)
                for h in out_headers
            ]
            wrapper = {
                "type": "SELECT_NODE",
                "modifiers": [],
                "cte_map": {"map": []},
                "select_list": outer_select,
                "from_table": {
                    "type": "SUBQUERY",
                    "alias": sub_alias,
                    "sample": None,
                    "subquery": {"node": node},
                    "column_name_alias": [],
                },
                "where_clause": None,
                "group_expressions": [],
                "group_sets": [],
                "aggregate_handling": "STANDARD_HANDLING",
                "having": None,
                "qualify": None,
                "sample": None,
            }
            return wrapper, None

        if is_root and orig_top_cols and len(orig_top_cols) == len(new_select):
            for idx, sel in enumerate(new_select):
                if isinstance(sel, dict) and sel.get("class") != "STAR" and not sel.get("alias"):
                    sel["alias"] = orig_top_cols[idx]

        node["select_list"] = new_select
        return node, None

    try:
        parsed["statements"][0]["node"], _ = rewrite_node(parsed["statements"][0]["node"], error_sources, [], is_root=True)
    except _RewriteBailout:
        return None
    if not changed[0]:
        return None
    try:
        return db.execute("SELECT json_deserialize_sql(?)", [json.dumps(parsed)]).fetchone()[0]
    except Exception:
        return None


@contextmanager
def analytics(recipe,desktop, *, parquet_staging_path=None):
    import duckdb
    recipe=normalize_recipe(recipe)
    sources=recipe.get("sources",[])
    paths=[input_path(s["path"],desktop) if "path" in s else None for s in sources]
    checked(all(p is None or p.is_file() for p in paths),"分析数据源不存在")
    tables,origins,error_sources={},[],{}
    def name_for(item):
        name=item["name"]
        checked(isinstance(name,str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,47}",name) and
                name.casefold() not in tables,"数据源和查询需要唯一的英文表名")
        return quoted(name)
    def register(name):
        table=quoted(name)
        cursor=db.execute("SELECT * FROM "+table+" LIMIT 0")
        cols=[d[0] for d in cursor.description]
        types=[str(d[1]) for d in cursor.description]
        rows=db.execute("SELECT count(*) FROM "+table).fetchone()[0]
        tables[name.casefold()]={
            "name":name,
            "columns":cols,
            "types":types,
            "column_types":dict(zip(cols,types)),
            "rows":rows,
        }
        return rows
    allowed_list=[]
    for p in [*paths, parquet_staging_path]:
        if p is not None:
            for variant in (str(p), p.as_posix()):
                if variant not in allowed_list:
                    allowed_list.append(variant)
    import os as _os
    _raw_threads = _os.environ.get("GEMINI_OFFICE_DUCKDB_THREADS", "").strip()
    try:
        _duck_threads = int(_raw_threads) if _raw_threads else min(4, max(2, _os.cpu_count() or 2))
    except ValueError:
        _duck_threads = min(4, max(2, _os.cpu_count() or 2))
    _duck_threads = max(1, min(4, _duck_threads))
    _raw_mem = _os.environ.get("GEMINI_OFFICE_DUCKDB_MEMORY", "").strip()
    _duck_mem = _raw_mem if re.fullmatch(r"\d+(?:MB|GB)", _raw_mem, re.I) else "2GB"
    with duckdb.connect(":memory:",config={"threads":_duck_threads,"memory_limit":_duck_mem,"temp_directory":"",
            "autoinstall_known_extensions":False,"autoload_known_extensions":False,"python_enable_replacements":False}) as db:
        db.execute("SET allowed_paths=? ",[allowed_list])
        db.execute("SET enable_external_access=false")
        db.execute("SET lock_configuration=true")
        for spec,path in zip(sources,paths):
            name=name_for(spec)
            ext=path.suffix.lower() if path else ""
            before=digest(path) if path else None
            start=spec.get("header_row",1)
            checked(type(start) is int and start>=1,"header_row 从 1 开始")
            source_errors=None
            if ext in {".parquet",".jsonl",".json"}:
                checked(not spec.get("sheet") and start==1 and not spec.get("column_types"),"此格式使用文件自身的列类型和表头")
                loader={".parquet": "read_parquet(?)", ".jsonl": "read_json_auto(?,format='newline_delimited')",
                        ".json": "read_json_auto(?)"}[ext]
                db.execute("CREATE TEMP TABLE "+name+" AS SELECT * FROM "+loader,[str(path)])
            else:
                checked(not path or ext in {".xlsx",".xlsm",".xls",".csv",".tsv"},"DuckDB 数据源支持普通表格、Parquet、JSON 和 JSONL")
                checked(ext not in {".csv",".tsv"} or not spec.get("sheet"),"CSV/TSV 无需指定工作表")
                if path:
                    table=table_stream(path,spec.get("sheet"),start,check_formulas=True,preserve_padded_ids=True,
                                       defer_formula_errors=True)
                else:
                    table=nullcontext((None,chain([spec["columns"]],spec["rows"])))
                with table as (_,records):
                    source_errors=import_rows(db,name,records,spec.get("column_types",{}))
            count=register(spec["name"])
            if source_errors is not None and source_errors.raw_name:
                err_map = {
                    source_errors.headers[idx].casefold(): (source_errors.headers[idx], col_name)
                    for idx, col_name in source_errors.error_col_names.items()
                }
                error_sources[spec["name"].casefold()] = {
                    "raw_name": source_errors.raw_name,
                    "headers": list(source_errors.headers),
                    "err_map": err_map,
                    "is_cte": False,
                }
            if path:
                checked(digest(path)==before,"读取期间原文件发生变化，请重试")
            origins.append({**(file_label(path) if path else {"origin":"inline"}),"table":spec["name"],"rows":count,
                            "column_types":tables[spec["name"].casefold()]["column_types"],"sha256":before})
        for item in recipe.get("queries",[]):
            name=name_for(item)
            sql=item["sql"]
            from reports import strip_leading_sql_comments
            statements=db.extract_statements(sql)
            checked(len(statements)==1 and statements[0].type==duckdb.StatementType.SELECT and
                    re.match(r"^(?:select|with)\b",strip_leading_sql_comments(sql),re.I),"每项查询需要一条 SELECT 或 WITH 语句")
            query_sql = statements[0].query
            if error_sources:
                rewritten = _rewrite_query_for_cell_errors(db, query_sql, error_sources, tables)
                if rewritten is not None:
                    query_sql = rewritten
            timer=Timer(20,db.interrupt)
            timer.start()
            try:
                db.execute("CREATE TEMP TABLE "+name+" AS "+query_sql)
            finally:
                timer.cancel()
                timer.join()
            register(item["name"])
        yield db,tables,origins


def query_rows(args, desktop):
    """Return a bounded page of an in-memory result, or stream full query output directly to output_to_file."""
    import csv
    import datetime
    import decimal
    import hashlib
    import io
    import math
    import os
    import uuid
    from pathlib import Path
    raw_output_file = args.get("output_to_file") if isinstance(args, dict) else None
    clean_args = {k: v for k, v in args.items() if k != "output_to_file"} if isinstance(args, dict) else args
    args = normalize_recipe(clean_args)
    sources, queries = args.get("sources"), args.get("queries", [])
    checked(isinstance(sources, list) and 1 <= len(sources) <= 32 and
            isinstance(queries, list) and len(queries) <= 32, "请提供 1–32 个来源，最多 32 项查询")
    limit, offset = args.get("limit", 50), args.get("offset", 0)
    checked(type(limit) is int and 1 <= limit <= 500 and type(offset) is int and 0 <= offset < 2**31,
            "结果页的 offset 或 limit 无效")

    out_target = None
    tmp = None
    if raw_output_file is not None:
        from project_space import current_root
        from worker import resolve_output_to_file
        out_target = resolve_output_to_file(raw_output_file, current_root.get(), desktop)
        ext = out_target.suffix.lower()
        checked(ext in {".txt", ".csv", ".tsv", ".json", ".jsonl", ".parquet", ".xlsx"},
                "查询导出格式支持 TXT、CSV、TSV、JSON、JSONL、Parquet 或 XLSX")
        tmp = out_target.parent / f".{out_target.name}.{uuid.uuid4().hex}.tmp"

    def cell(value):
        if isinstance(value, (datetime.date, datetime.time)):
            return value.isoformat()
        if isinstance(value, (decimal.Decimal, datetime.timedelta)):
            return str(value)
        if isinstance(value, int) and abs(value) >= 2**53 or isinstance(value, float) and not math.isfinite(value):
            return str(value)
        checked(value is None or isinstance(value, (bool, str, int, float)), "复杂列请在 SELECT 中投影具体字段或转为文本")
        return value

    with analytics(args, desktop, parquet_staging_path=tmp if out_target and ext == ".parquet" else None) as (db, tables, origins):
        name = args.get("table", (queries or sources)[-1]["name"])
        checked(isinstance(name, str) and name.casefold() in tables, "请指定已定义的结果表")
        info = tables[name.casefold()]
        if out_target is not None:
            from artifact_io import check_write
            from file_ops import safe_node
            from project_space import ordinary_path
            check_write()
            out_target = ordinary_path(out_target)
            out_target.parent.mkdir(parents=True, exist_ok=True)
            if out_target.exists():
                safe_node(out_target)
                checked(out_target.is_file(), f"output_to_file 目标不是普通文件：{out_target}")
            max_export_rows = 200_000
            selection = "SELECT * FROM " + quoted(info["name"]) + " LIMIT ? OFFSET ?"
            cursor = db.execute(selection, [max_export_rows, offset])
            types = [str(column[1]) for column in cursor.description]
            headers = list(info["columns"])
            preview_rows = []
            written_rows = 0
            line_count = 0
            sha = hashlib.sha256()
            total_bytes = 0
            preview_lines = []
            export_meta = {"table": info["name"], "columns": headers, "types": types,
                           "column_types": dict(zip(headers, types)), "total_rows": info["rows"],
                           "output_file": str(out_target), "output_to_file": str(out_target), "sources": origins}
            if ext in {".parquet", ".xlsx"}:
                try:
                    if ext == ".parquet":
                        from reports import parquet_preview_value
                        preview_rows = [[parquet_preview_value(v) for v in row] for row in cursor.fetchmany(20)]
                        db.execute("COPY (" + selection + ") TO ? (FORMAT PARQUET)", [max_export_rows, offset, str(tmp)])
                        written_rows = max(0, min(max_export_rows, info["rows"] - offset))
                    else:
                        from openpyxl import Workbook
                        from openpyxl.cell import WriteOnlyCell
                        book = Workbook(write_only=True)
                        sheet = book.create_sheet("Result")

                        def excel_cell(value):
                            if isinstance(value, (datetime.datetime, datetime.time)) and value.tzinfo is not None:
                                value = value.isoformat()
                            elif type(value) is int and abs(value) >= 10**15:
                                value = str(value)
                            elif isinstance(value, decimal.Decimal) and len(value.as_tuple().digits) > 15:
                                value = str(value)
                            elif isinstance(value, float) and not math.isfinite(value):
                                value = str(value)
                            if isinstance(value, str):
                                checked(len(value) <= 32767, "单元格文本超过 Excel 的 32767 字符上限")
                                c = WriteOnlyCell(sheet, value=value)
                                c.data_type = "s"
                                return c
                            return value

                        checked(len(headers) <= 16384, "结果列数超过 Excel 上限")
                        try:
                            sheet.append([excel_cell(h) for h in headers])
                            while batch := cursor.fetchmany(1024):
                                for row in batch:
                                    if len(preview_rows) < 20:
                                        preview_rows.append([cell(v) for v in row])
                                    sheet.append([excel_cell(v) for v in row])
                                    written_rows += 1
                        finally:
                            # Saving also releases the write-only sheet's temporary XML after a row error.
                            try:
                                book.save(tmp)
                            finally:
                                book.close()
                    size = tmp.stat().st_size
                    stamp = digest(tmp)
                    check_write()
                    os.replace(tmp, out_target)
                finally:
                    tmp.unlink(missing_ok=True)
                end = offset + written_rows
                return {**export_meta, "rows": preview_rows, "written_rows": written_rows,
                        "next_offset": end if end < info["rows"] else None, "output_format": ext[1:],
                        "output_file_bytes": size, "output_file_sha256": stamp}

            def _emit_chunk(fh, text_chunk):
                nonlocal total_bytes, line_count
                raw_b = text_chunk.encode("utf-8")
                fh.write(raw_b)
                sha.update(raw_b)
                total_bytes += len(raw_b)
                line_count += text_chunk.count("\n")

            try:
                with tmp.open("wb") as fh:
                    if ext == ".json":
                        _emit_chunk(fh, "[\n")
                        first = True
                        while batch := cursor.fetchmany(1024):
                            for raw_row in batch:
                                row_vals = [cell(v) for v in raw_row]
                                if len(preview_rows) < 20:
                                    preview_rows.append(row_vals)
                                rec = dict(zip(headers, row_vals))
                                line = json.dumps(rec, ensure_ascii=False)
                                prefix = "" if first else ",\n"
                                first = False
                                _emit_chunk(fh, prefix + line)
                                if len(preview_lines) < 20:
                                    preview_lines.append(line[:240])
                                written_rows += 1
                        _emit_chunk(fh, "\n]\n")
                    elif ext == ".jsonl":
                        while batch := cursor.fetchmany(1024):
                            for raw_row in batch:
                                row_vals = [cell(v) for v in raw_row]
                                if len(preview_rows) < 20:
                                    preview_rows.append(row_vals)
                                line = json.dumps(dict(zip(headers, row_vals)), ensure_ascii=False)
                                _emit_chunk(fh, line + "\n")
                                if len(preview_lines) < 20:
                                    preview_lines.append(line[:240])
                                written_rows += 1
                    else:
                        delim = "\t" if ext == ".tsv" else ","
                        buf = io.StringIO()
                        writer = csv.writer(buf, delimiter=delim, lineterminator="\n")
                        writer.writerow(headers)
                        head_line = buf.getvalue()
                        _emit_chunk(fh, head_line)
                        preview_lines.append(head_line.rstrip("\n")[:240])
                        while batch := cursor.fetchmany(1024):
                            buf = io.StringIO()
                            writer = csv.writer(buf, delimiter=delim, lineterminator="\n")
                            for raw_row in batch:
                                row_vals = [cell(v) for v in raw_row]
                                if len(preview_rows) < 20:
                                    preview_rows.append(row_vals)
                                writer.writerow(["" if v is None else v for v in row_vals])
                                written_rows += 1
                            chunk_str = buf.getvalue()
                            _emit_chunk(fh, chunk_str)
                            if len(preview_lines) < 20:
                                for ln in chunk_str.splitlines():
                                    if len(preview_lines) >= 20:
                                        break
                                    preview_lines.append(ln[:240])
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, out_target)
            finally:
                tmp.unlink(missing_ok=True)
            preview_text = "\n".join(preview_lines)
            if len(preview_text) > 2000:
                preview_text = preview_text[:2000] + "…"
            end = offset + written_rows
            return {
                **export_meta,
                "rows": preview_rows,
                "written_rows": written_rows,
                "next_offset": end if end < info["rows"] else None,
                "output_file_bytes": total_bytes,
                "output_file_lines": line_count,
                "output_file_sha256": sha.hexdigest(),
                "output_preview": preview_text,
            }
        cursor = db.execute("SELECT * FROM " + quoted(info["name"]) + " LIMIT ? OFFSET ?", [limit, offset])
        types = [str(column[1]) for column in cursor.description]
        rows = [[cell(value) for value in row] for row in cursor.fetchall()]
        end = offset + len(rows)
        from reports import bounded_output
        return bounded_output({"table": info["name"], "columns": info["columns"], "types": types,
                               "column_types": dict(zip(info["columns"], types)), "rows": rows,
                               "total_rows": info["rows"], "next_offset": end if end < info["rows"] else None,
                               "sources": origins})
