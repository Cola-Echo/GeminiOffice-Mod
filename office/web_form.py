"""Prepare stock browser_interact_tab actions from observed controls. Executes no browser actions."""
from reports import bounded_output, checked


def field_target(field):
    checked(isinstance(field, dict) and ("index" in field) != ("selector" in field),
            "每个字段需提供当前页面快照里的 index 或已确认的 selector，两者选一项")
    if "index" in field:
        index = field["index"]
        checked(type(index) is int and 0 <= index <= 2_147_483_647, "index 需要当前快照的非负整数")
        return {"index": index}
    selector = field["selector"]
    checked(isinstance(selector, str) and 0 < len(selector.strip()) <= 512, "需要已确认的 CSS 选择器")
    return {"selector": selector.strip()}


def field_value(field, sources):
    checked(("value" in field) != ("column" in field), "每个字段选择明确的 value 或来源 column")
    binding = None
    if "value" in field:
        checked(not ({"source", "record"} & field.keys()), "value 与来源引用不能同时使用")
        value = field["value"]
    else:
        index = field.get("source", 0)
        checked(type(index) is int and 0 <= index < len(sources), "找不到所选数据来源")
        result = sources[index]
        checked(result["ok"], "所选数据来源未完整核对")
        records = result["records"]
        key = field.get("record")
        if key is None:
            checked(len(records) == 1, "一次查多个编号时需指定 record")
            item = records[0]
        else:
            item = next((r for r in records if r["key"] == key), None)
        observed = item and item["status"] == "observed" and result.get("scope") == "browser_observation"
        checked(item and (item["status"] == "unique" or observed), "来源记录缺失、重号或数值未核实")
        column = field["column"]
        checked(isinstance(column, str) and column in item["values"], "未读取指定的来源列")
        value = item["values"][column]
        binding = {"source": index, "column": column}
        if observed:
            binding["origin"] = "browser_observation"
        else:
            binding["row"] = item["rows"][0]
        checked(value is not None and value != "" and not isinstance(value, bool),
                "来源为空或布尔值，需先明确网页需要的文字")
        value = str(value)
    checked(isinstance(value, str) and len(value) <= 4_096, "网页字段需要长度不超过 4096 的文字")
    checked(value == value.strip(), "网页读取工具会移除首尾空白，无法准确回读此值")
    return value, binding


def form_batch(args, sources=()):
    tab_id = args.get("tabId")
    checked(type(tab_id) is int and 0 <= tab_id <= 2_147_483_647, "tabId 需要实际标签页的数字 ID")
    fields = args.get("fields")
    checked(isinstance(fields, list) and 1 <= len(fields) <= 24, "每组包含当前同一稳定区域的 1–24 个字段")
    mode = args.get("mode", "fill")
    checked(mode in ("fill", "read"), "mode 使用 fill 或 read")
    writes, reads, expected, bindings, seen = [], [], [], [], set()
    for number, field in enumerate(fields, 1):
        target = field_target(field)
        ref = next(iter(target.items()))
        checked(ref not in seen, f"第 {number} 个控件重复")
        seen.add(ref)
        reads.append({"action": "get", **target, "get": "value"})
        if mode == "read":
            continue
        try:
            value, binding = field_value(field, sources)
        except ValueError as error:
            raise ValueError(f"第 {number} 个控件：{error}") from error
        action = field.get("action", "fill")
        checked(action in ("fill", "select"), "可准备文字输入或按实际选项值选择")
        if binding is not None:
            bindings.append({"field": number, **binding})
        expected.append(value)
        if "observed" in field:
            checked(isinstance(field["observed"], str), "observed 需使用网页刚回读的字段文字")
        if value != field.get("observed"):
            writes.append({"action": action, **target, "value": value})
    review = args.get("review")
    if sources and mode == "fill":
        checked(bindings, "查表并填写时，请用 column 绑定来源列；单独使用已有文字可用 office.form_batch")
    if mode == "fill" and not writes and review is None:
        return {"status": "already_matches", "matched_fields": len(fields)}
    actions = writes + reads
    answer = {"status": "planned", "browser_call": {"tabId": tab_id, "actions": actions},
              "readback_from_step": len(writes) + 1}
    if mode == "fill":
        answer["expected_in_read_order"] = expected
    if bindings:
        answer["source_fields"] = bindings
        answer["next"] = "已按原始行生成参数。把此回执中的 browser_call 原样用于 browser_interact_tab，再核对网页回执。"
    if review is not None:
        checked(mode == "fill" and isinstance(review, dict), "只读回读不能包含预览动作")
        button = field_target(review.get("button"))
        checked(next(iter(button.items())) not in seen, "预览按钮与输入控件重复，请核对当前快照")
        # The stock browser client cannot branch on a get result within a batch.
        actions = [{"action": "click", **button}]
        answer["review_after_match"] = {"tabId": tab_id, "actions": actions}
        answer["next"] = "先执行 browser_call 并逐项比对 expected_in_read_order。全部一致后才执行 review_after_match。"
        if "ready_text" in review:
            ready = review["ready_text"]
            checked(isinstance(ready, str) and 0 < len(ready.strip()) <= 256, "等待文字需要是页面的实际就绪标记")
            actions.append({"action": "wait", "wait": "text", "value": ready})
        if "result_selector" in review:
            target = field_target({"selector": review["result_selector"]})
            actions.append({"action": "get", **target, "get": "text"})
    return bounded_output(answer)
