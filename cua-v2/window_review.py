"""Hold a native office-window action until the local review dialog answers."""
import hashlib
import json
import os
import re
import secrets
import tempfile
import time
from pathlib import Path

import win32gui as gui

from win_grounding import client_point
from win_observe import ROOT, collect, contains, identity, require, secret_rects, select, snapshot


_POLICY_PATH = Path(__file__).resolve().parent / "cua-risk-policy.json"
_FALLBACK_RISK_POLICY = {
    "version": "2.0.0",
    "payment": {
        "source": r"支付|付款|转账|汇款|打款|充值|提现|扣款|发红包|结算|提交订单|购买|下单|放款|划拨|收银台|\b(?:pay|payment|checkout|purchase|remit|withdraw|billing|charge|transfer)\b",
        "flags": "i",
    },
    "explicit_payment": {
        "source": r"(?:立即|确认|提交|完成|执行|去|同意并)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|提交订单|确认订单|发红包|确认扣款|收银台|\b(?:pay|checkout|transfer|remit|withdraw|purchase)\s+now\b|\b(?:confirm|submit|complete|execute|make)\s+(?:payment|transfer|order|checkout|purchase|withdrawal)\b|\b(?:place\s+order|wire\s+transfer|withdraw\s+funds|charge\s+card)\b|^\s*(?:checkout|pay)\s*$",
        "flags": "i",
    },
    "read_details": {
        "source": r"^(?:查看|查询|检索|浏览|打印|导出|下载|筛选|统计|汇总|分析)(?:.*?(?:支付|付款|转账|汇款|结算|账单|采购|订单|财务|资金|收费|收款|营业额|利润|报表|明细|Excel|CSV))?(?:记录|明细|详情|历史|凭证|列表|报表|账单|单据|数据)?$|^(?:支付|付款|转账|汇款|结算|订单结算|账单|采购|购买|付费|收费|收款|销售|利润|营业额|进销存)(?:记录|明细|详情|历史|凭证|列表|管理|报表|查询|设置|方式|标准|中心|单据|申请|统计|汇总|分析|导出|须知|说明|指南|帮助|升级|方案|套餐)$|^(?:财务|资金|经营|利润|销售|收支)(?:报表|明细|详情|记录|查询|管理|统计|汇总|分析|导出)$|^(?:view|show|print|export|download|list|manage|search|filter|query|report)\s+(?:payment|transfer|billing|order|purchase|sales|profit|revenue|finance|financial|ledger|report)s?(?:\s+(?:history|details|receipt|list|records?|excel|csv))?$|^(?:payment\s+methods?|(?:\w+\s+)?billing(?:\s*(?:&|and)\s*plans?|\s+(?:settings|history|info|details|overview|portal|dashboard|summary|plans?|invoices?))?|purchase\s+(?:history|orders?|details|records?|list|guide|info)|(?:order|payment|transfer|transaction)\s+(?:history|details|records?|list|summary|log)|(?:file|data)\s+transfer|transfer\s+files?|transfer\s+to\s+(?:folder|project|team|group|archive|trash|bin|workspace|directory|channel|board)|git\s+checkout(?:\s+\S+)*|checkout\s+(?:branch|tag|commit|pr|pull\s+request|code|repo)(?:\s+\S+)*|export\s+to\s+excel|upgrade\s+plan|pricing(?:\s+plans?)?)$",
        "flags": "i",
    },
    "amount_or_payee": {
        "source": r"收款[方人户名]|付款[方人]|收款账号|实付|应付|合计|总价|金额|[¥￥$€£]|\b(?:amount|payee|recipient|total|checkout)\b",
        "flags": "i",
    },
    "financial_confirm_context": {
        "source": r"确认(?:支付|付款|转账|汇款|打款|充值|提现|结算|下单|购买|扣款)|(?:支付|付款|转账|汇款|订单)确认|提交支付|收银台|\bcheckout\b|\bconfirm\s+(?:payment|transfer|order|purchase|checkout|withdrawal)\b",
        "flags": "i",
    },
    "generic_confirm": {
        "source": r"^(?:确定|确认|提交|同意|立即提交|确认提交|立即确认|确认无误|下一步|继续|是|ok|confirm|submit|yes|proceed|continue|done)(?:\s*[!！])?$",
        "flags": "i",
    },
    "destructive": {
        "source": r"永久删除|彻底删除|彻底清除|确认删除|批量删除|删除(?:全部|所有)|永久注销|注销(?!登录)|销户|解绑|销毁|清空(?:全部|所有|数据|回收站|账[号户]|库|表)|全部删除|全部清空|强制删除|恢复出厂|卸载|格式化(?:磁盘|分区|驱动器)?|(?:确认|立即|同意)?授权(?:应用|访问|登录|给)|\b(?:permanently\s+delete|delete\s+permanently|confirm\s+(?:delete|remove)|delete\s+(?:my\s+|this\s+|the\s+)?(?:account|user|workspace|organization|org|project|repo|repository|database|all)|close\s+account|remove\s+account|unbind|revoke|grant\s+(?:access|permission)|authorize\s+(?:app|application|access|oauth)|factory\s+reset|uninstall|empty\s+recycle\s+bin|format\s+(?:disk|drive|volume)|wipe\s+all|destroy(?:\s+all)?|purge(?:\s+all)?)\b",
        "flags": "i",
    },
    "dialog_destructive": {
        "source": r"删除|清除|移除|清空|销毁|\b(?:delete|remove|erase|purge|destroy|wipe|clear\s+all)\b",
        "flags": "i",
    },
    "otp": {
        "source": r"短信验证码|手机验证码|验证码|动态口令|动态码|双重验证|双因素|二次验证|安全验证|扫码登录|sms.?code|\botp\b|verification.?code|auth(?:enticator)?.?code|passcode|2fa|two.?factor",
        "flags": "i",
    },
    "login_prompt": {
        "source": r"登录|登入|身份验证|身份核验|身份认证|\bsign[ -]?in\b|\blog[ -]?in\b",
        "flags": "i",
    },
    "irreversible_submit_hint": {
        "source": r"(?:确认|立即|最终)提交|提交(?:订单|审批|申请|表单|单据|支付|付款|发布|报销|采购|工单|审核|财务)|确认发送|立即发送|发送(?:消息|邮件|通知|短信|红包|给)?(?=$|[\s!！])|发红包|发布|审批通过|批准|同意并提交|(?:立即|确认|提交|完成|执行)(?:支付|付款|转账|汇款|打款|充值|提现|扣款|结算|购买|下单|放款|划拨)|永久删除|彻底删除|永久注销|注销(?!登录)|销户|销毁|清空(?:全部|所有|数据)|卸载|格式化|\b(?:place\s+order|submit\s+(?:order|payment|form|approval|request|application)|confirm\s+(?:payment|transfer|order|checkout|submit|send)|pay\s+now|wire\s+transfer|send(?:\s+(?:message|email|mail|now|payment|money|funds))?(?=$|[\s!.,])|publish|approve|permanently\s+delete|close\s+account|revoke|uninstall|factory\s+reset)\b",
        "flags": "i",
    },
}


def _load_risk_policy(path=_POLICY_PATH):
    """Load canonical risk rules directly from cua-risk-policy.json (single source of truth) with read-only fallback."""
    try:
        data = json.loads(Path(path).read_text("utf8"))
        if isinstance(data, dict) and isinstance(data.get("payment"), dict) and isinstance(data.get("destructive"), dict):
            return data, "json"
    except (OSError, ValueError):
        pass
    return dict(_FALLBACK_RISK_POLICY), "fallback"


def _compile_policy_re(spec, key):
    entry = spec.get(key) if isinstance(spec, dict) else None
    if not isinstance(entry, dict) or not isinstance(entry.get("source"), str):
        entry = _FALLBACK_RISK_POLICY[key]
    flags = re.I if "i" in str(entry.get("flags", "")).lower() else 0
    return re.compile(entry["source"], flags)


def risk_v2_enabled():
    raw = str(os.environ.get("GEMINI_CUA_RISK_V2", "1")).strip().lower()
    return raw not in {"0", "false", "off", "no"}


RISK_POLICY_SPEC, RISK_POLICY_SOURCE = _load_risk_policy()
RISK_POLICY_VERSION = str(RISK_POLICY_SPEC.get("version") or "2.0.0")

LOGIN = _compile_policy_re(RISK_POLICY_SPEC, "login_prompt")
LOGIN_STATUS_IGNORE = re.compile(
    r"已登录|自动登录|记住登录|保持登录|退出登录|注销登录|切换账号|\b(?:logged|signed)[ -]?in\b|\bauto[- ]?login\b|\b(?:log|sign)[ -]?out\b",
    re.I,
)
LOGIN_PROMPT_HINT = re.compile(r"密码|口令|账号|用户名|手机号|邮箱|验证码|password|username|account|phone|email|passcode|\botp\b", re.I)
LOGIN_ACTION_BTN = re.compile(r"^(?:登录|立即登录|安全登录|短信登录|一键登录|下一步|获取验证码|发送验证码|sign[ -]?in|log[ -]?in|next|send code)$", re.I)
MFA = re.compile(
    r"双重验证|双因素|短信验证码|图形验证码|动态口令|安全验证|获取验证码|验证码登录|扫码登录|微信扫码|支付宝扫码|二次验证"
    r"|two.factor|verification code|auth(?:enticator)? code|\bpasscode\b|\botp\b|scan.{0,12}QR|请扫码",
    re.I,
)
PAYMENT = _compile_policy_re(RISK_POLICY_SPEC, "payment")
FINANCE = _compile_policy_re(RISK_POLICY_SPEC, "explicit_payment")
DESTRUCTIVE = _compile_policy_re(RISK_POLICY_SPEC, "destructive")
DIALOG_DESTRUCTIVE = _compile_policy_re(RISK_POLICY_SPEC, "dialog_destructive")
STRONG_FINANCE_TITLE = _compile_policy_re(RISK_POLICY_SPEC, "financial_confirm_context")
GENERIC_CONFIRM = _compile_policy_re(RISK_POLICY_SPEC, "generic_confirm")
AMOUNT = _compile_policy_re(RISK_POLICY_SPEC, "amount_or_payee")
READ_DETAILS = _compile_policy_re(RISK_POLICY_SPEC, "read_details")
IRREVERSIBLE_SUBMIT_HINT = _compile_policy_re(RISK_POLICY_SPEC, "irreversible_submit_hint")
_NAV_ROLES = frozenset({"HyperlinkControl", "TabItemControl", "MenuItemControl", "TreeItemControl"})
_CONFIRM_DIALOG_TITLE_RE = re.compile(r"确认|是否|确定|提示|警告|\b(?:confirm|sure|warning)\b", re.I)
holds = {}


def _review_dir():
    base = Path(os.environ.get("GEMINI_OFFICE_STATE", ROOT / "office-jobs")) / ".window-reviews"
    base.mkdir(parents=True, exist_ok=True)
    return base


def _write_hold_file(token, payload):
    folder = _review_dir()
    dest = folder / (token + ".json")
    fd, tmp = tempfile.mkstemp(prefix="." + token + "-", suffix=".tmp", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf8") as out:
            json.dump(payload, out, ensure_ascii=False)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, dest)
    finally:
        Path(tmp).unlink(missing_ok=True)


def _read_hold_file(token):
    if not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{64}", token):
        return None
    path = _review_dir() / (token + ".json")
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text("utf8"))
    except (OSError, ValueError):
        return None


OTP_INPUT_HINT = _compile_policy_re(RISK_POLICY_SPEC, "otp")
WORKSPACE_TITLE_HINT = re.compile(
    r"excel|wps|spreadsheet|表格|工作簿|微信|wechat|钉钉|dingtalk|飞书|feishu|lark|slack|teams|"
    r"claude|chatgpt|codex|cursor|visual studio code|vs\s*code|记事本|notepad|word|docx|"
    r"管家婆|金蝶|用友|畅捷通|浪潮|erp|进销存|财务报表|账套|利润表|营业额|报表中心|统计分析",
    re.I,
)
DEFAULT_HOLD_TTL_S = 3600
RESOLVED_HOLD_TTL_S = 120


def review_required(kind, root=None):
    """v2 policy approval matrix:
    - login: ALWAYS pauses regardless of mode or overrides
    - readonly: ALWAYS pauses
    - finance: follows policy.overrides['confirm_finance']
    - destructive: follows policy.overrides['confirm_destructive']
    """
    from win_input import effective_policy_v2
    ctrl = Path(root) if root is not None else Path(os.environ.get("GEMINI_OFFICE_CONTROL_ROOT", ROOT))
    if kind == "login":
        return True
    pol = effective_policy_v2(ctrl)
    if pol.get("mode") == "readonly" or pol.get("legacy_mode") == "readonly":
        return True
    overrides = pol.get("overrides") or {}
    if kind == "finance":
        return bool(overrides.get("confirm_finance", True))
    if kind == "destructive":
        return bool(overrides.get("confirm_destructive", True))
    return True


def _prune_old_files(now_wall):
    try:
        for path in _review_dir().glob("*.json"):
            try:
                if now_wall - path.stat().st_mtime > DEFAULT_HOLD_TTL_S + 600:
                    path.unlink(missing_ok=True)
            except OSError:
                pass
    except OSError:
        pass


def _contains_padded(rect, point, pad=24):
    return (rect[0] - pad) <= point[0] < (rect[2] + pad) and (rect[1] - pad) <= point[1] < (rect[3] + pad)


def _is_read_only_label(text):
    cleaned = (text or "").strip()
    return bool(cleaned and READ_DETAILS.fullmatch(cleaned))


def _normalize_owner_scope(value):
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or cleaned.lower() in {"default", "standalone", "none", "null"}:
        return None
    return cleaned[:160]


def _extract_owner_scope(source):
    if not isinstance(source, dict):
        return None, None, None
    nested = source.get('args') if isinstance(source.get('args'), dict) else {}
    sess = _normalize_owner_scope(
        source.get('owner_session_id')
        or source.get('_chat_session_id')
        or source.get('chat_session_id')
        or source.get('session_id')
        or nested.get('_chat_session_id')
        or nested.get('chat_session_id')
        or nested.get('session_id')
    )
    inst = _normalize_owner_scope(
        source.get('owner_browser_instance')
        or source.get('_browser_instance')
        or source.get('browser_instance')
        or nested.get('_browser_instance')
        or nested.get('browser_instance')
    )
    run_id = _normalize_owner_scope(
        source.get('owner_run_id')
        or source.get('_run_id')
        or source.get('run_id')
        or nested.get('_run_id')
        or nested.get('run_id')
    )
    return sess, inst, run_id


def _assert_hold_owner(entry, args):
    """B-22: Enforce (chat_session_id, browser_instance, run_id) ownership isolation on decide()."""
    hold_sess = _normalize_owner_scope(entry.get('owner_session_id'))
    hold_inst = _normalize_owner_scope(entry.get('owner_browser_instance'))
    hold_run = _normalize_owner_scope(entry.get('owner_run_id'))
    if not (hold_sess or hold_inst or hold_run):
        return
    caller_sess, caller_inst, caller_run = _extract_owner_scope(args)
    if hold_inst and caller_inst != hold_inst:
        require(False, '窗口复核归属其他浏览器实例，禁止跨实例操作')
    if hold_run and caller_run and hold_run == caller_run:
        return
    if hold_sess and caller_sess != hold_sess:
        require(False, '窗口复核归属其他会话，禁止跨会话操作')
    if hold_run and caller_run != hold_run:
        require(False, '窗口复核归属其他任务，禁止跨任务操作')


def hold(kind, hwnd, instance, summary, *, request=None, proof=None, dispatch=None, dispatch_meta=None,
         ttl_s=DEFAULT_HOLD_TTL_S, owner_session_id=None, owner_browser_instance=None, owner_run_id=None):
    now = time.monotonic()
    now_wall = time.time()
    ttl = max(300, min(7200, int(ttl_s or DEFAULT_HOLD_TTL_S)))
    meta_sess, meta_inst, meta_run = _extract_owner_scope(dispatch_meta)
    norm_sess = _normalize_owner_scope(owner_session_id) or meta_sess
    norm_inst = _normalize_owner_scope(owner_browser_instance) or meta_inst
    norm_run = _normalize_owner_scope(owner_run_id) or meta_run
    owner_scope = (norm_sess, norm_inst, norm_run)
    key = (kind, hwnd, tuple(instance), request, proof)
    for token, entry in list(holds.items()):
        resolved_at = entry.get('resolved_at')
        if entry['until'] <= now or (entry['result'] is not None and resolved_at is not None and (now - resolved_at) >= RESOLVED_HOLD_TTL_S):
            del holds[token]
        elif (entry['key'] == key
              and (entry.get('owner_session_id'), entry.get('owner_browser_instance'), entry.get('owner_run_id')) == owner_scope
              and (kind in ('finance', 'destructive') or entry['result'] is None)):
            return entry['result'] or entry['receipt']
    # Evict oldest resolved holds if memory map grows large.
    if len(holds) >= 96:
        resolved_tokens = sorted(
            (t for t, e in holds.items() if e['result'] is not None),
            key=lambda t: holds[t].get('resolved_at', 0.0),
        )
        for t in resolved_tokens[:max(0, len(holds) - 64)]:
            holds.pop(t, None)
    pending_count = sum(1 for entry in holds.values() if entry['result'] is None)
    require(pending_count < 64, '请先完成正在等待的窗口复核')
    _prune_old_files(now_wall)
    token = secrets.token_hex(32)
    status = (
        'needs_user_login' if kind == 'login'
        else 'needs_destructive_confirmation' if kind == 'destructive'
        else 'needs_financial_confirmation'
    )
    receipt = {'ok': False, 'surface': 'desktop', 'review_id': token, 'hwnd': hwnd,
               'origin': gui.GetWindowText(hwnd)[:180], 'summary': summary,
               'status': status}
    entry = {'key': key, 'until': now + ttl, 'until_wall': now_wall + ttl,
             'receipt': receipt, 'result': None, 'resolved_at': None,
             'dispatch': dispatch, 'dispatch_meta': dispatch_meta,
             'owner_session_id': norm_sess, 'owner_browser_instance': norm_inst, 'owner_run_id': norm_run}
    holds[token] = entry
    try:
        _write_hold_file(token, {
            'kind': kind, 'hwnd': hwnd, 'instance': list(instance), 'request': request, 'proof': proof,
            'until_wall': entry['until_wall'], 'receipt': receipt, 'result': None,
            'dispatch_meta': dispatch_meta,
            'owner_session_id': norm_sess, 'owner_browser_instance': norm_inst, 'owner_run_id': norm_run,
        })
    except OSError:
        pass
    return receipt


def _short_ui_labels(rows):
    """Return short chrome/form labels only — never long chat messages or document prose."""
    out = []
    for r in rows:
        role = r.get('role', '')
        if role not in {'TextControl', 'ButtonControl', 'HyperlinkControl', 'EditControl'}:
            continue
        name = (r.get('name') or '').strip()
        if not name:
            continue
        # Chat bubbles, emails and AI replies are long paragraphs, not form field labels.
        if role == 'TextControl' and len(name) > 72:
            continue
        out.append(name)
    return out


def detect_login(hwnd, root, bounds, rows, masks=None):
    """Return True if the window appears to be a login/MFA/QR auth screen (read-only check, no hold created)."""
    title = gui.GetWindowText(hwnd)
    labels = _short_ui_labels(rows)
    raw_label = ' '.join([title, *labels])
    cleaned_label = LOGIN_STATUS_IGNORE.sub(' ', raw_label)
    cleaned_title = LOGIN_STATUS_IGNORE.sub(' ', title)
    edits = [r for r in rows if r['role'] == 'EditControl']
    has_edit = bool(edits)
    has_otp_edit = any(OTP_INPUT_HINT.search(r.get('name', '')) for r in edits)
    has_login_btn = any(
        r['role'] == 'ButtonControl' and LOGIN_ACTION_BTN.fullmatch((r.get('name') or '').strip())
        for r in rows
    )
    ordinary_edits = sum(1 for r in edits if not LOGIN_PROMPT_HINT.search(r.get('name', '')))
    has_qr = bool(re.search(r'请扫码|扫码登录|微信扫码|支付宝扫码|scan.{0,12}QR', raw_label, re.I))
    # Require genuine MFA/QR form structure so chat apps discussing "验证码" or "扫码" are never locked!
    mfa = bool(
        MFA.search(cleaned_title)
        or (MFA.search(cleaned_label) and (has_otp_edit or (has_edit and has_login_btn and ordinary_edits <= 1)))
        or (has_qr and ordinary_edits == 0 and len(rows) <= 40)
    )
    if mfa:
        return True
    has_password = bool(masks if masks is not None else secret_rects(root, bounds))
    has_login_word = bool(LOGIN.search(cleaned_label))
    if has_login_word and has_password:
        # Exclude Settings/Account pages that merely have an optional password field alongside many ordinary form fields.
        if has_login_btn or ordinary_edits <= 2 or LOGIN.search(cleaned_title):
            return True
    # Catch 2-step / SMS-only login forms (no password box yet, but explicit login title/action + credential input).
    if has_edit and has_login_word:
        has_cred_hint = bool(LOGIN_PROMPT_HINT.search(cleaned_label))
        if has_login_btn and has_cred_hint and ordinary_edits <= 1:
            return True
    return False


def login(hwnd, instance, root, bounds, rows, masks=None, *, ctrl_root=None,
          owner_session_id=None, owner_browser_instance=None, owner_run_id=None):
    if not detect_login(hwnd, root, bounds, rows, masks):
        return None
    if not review_required('login', ctrl_root):
        return None
    return hold('login', hwnd, instance, '请在原应用完成身份验证，然后继续读取办公窗口。',
                owner_session_id=owner_session_id,
                owner_browser_instance=owner_browser_instance,
                owner_run_id=owner_run_id)


def detect_login_from_ocr(hwnd, marks):
    """Return True if OCR marks show a custom-drawn / QR / painted login screen (no hold created)."""
    title = gui.GetWindowText(hwnd)
    ocr_texts = [m.get('text', '') for m in marks if m.get('source') == 'OCR' and m.get('text')]
    if not ocr_texts:
        return False
    raw = ' '.join([title, *ocr_texts])
    cleaned = LOGIN_STATUS_IGNORE.sub(' ', raw)
    if re.search(r'请扫码|扫码登录|微信扫码|支付宝扫码|扫描.{0,8}二维码.{0,8}(?:登录|验证)|scan.{0,12}qr', raw, re.I):
        return True
    if MFA.search(cleaned) and (LOGIN.search(cleaned) or LOGIN_PROMPT_HINT.search(cleaned)):
        return True
    if LOGIN.search(cleaned) and LOGIN_PROMPT_HINT.search(cleaned):
        has_btn = any(LOGIN_ACTION_BTN.fullmatch(t.strip()) for t in ocr_texts)
        if has_btn or LOGIN.search(LOGIN_STATUS_IGNORE.sub(' ', title)):
            return True
    return False


def login_from_ocr(hwnd, instance, marks, *, ctrl_root=None,
                   owner_session_id=None, owner_browser_instance=None, owner_run_id=None):
    """Detect custom-drawn / QR / painted login screens from OCR marks when UIA is sparse."""
    if not detect_login_from_ocr(hwnd, marks):
        return None
    if not review_required('login', ctrl_root):
        return None
    return hold(
        'login', hwnd, instance, '请在原应用完成身份验证，然后继续读取办公窗口。',
        dispatch_meta={'use_ocr': True},
        owner_session_id=owner_session_id,
        owner_browser_instance=owner_browser_instance,
        owner_run_id=owner_run_id,
    )


def _context_is_financial(title, rows, marks):
    cleaned_title = title.strip()
    if _is_read_only_label(cleaned_title):
        return False
    if STRONG_FINANCE_TITLE.search(cleaned_title):
        return True
    # Spreadsheets, chat apps, IDEs, and AI desktop workspaces frequently display
    # "金额/合计/支付/transfer" in ordinary data/conversation without being a payment dialog.
    if WORKSPACE_TITLE_HINT.search(cleaned_title) and not FINANCE.search(cleaned_title):
        return False
    texts = [cleaned_title]
    for r in rows:
        name = (r.get('name') or '').strip()
        if not name:
            continue
        if r.get('role') in {'DocumentControl', 'ListItemControl', 'DataItemControl'}:
            continue
        if len(name) > 80:
            continue
        texts.append(name)
    texts.extend((m.get('text') or '')[:80] for m in marks if m.get('text') and len(m.get('text', '')) <= 80)
    combined = ' '.join(texts)
    return bool((FINANCE.search(combined) or PAYMENT.search(combined)) and AMOUNT.search(combined))


def _resolve_step_target(view, step, view_rows, view_marks, pattern_re):
    """Resolve (node, picked_row, label, point) for a step, falling back to saved_rows when view.nodes is empty."""
    node = view.nodes.get(step.get('ref'))
    picked_row = node.row if node else None
    if not node and step.get('ref') is not None:
        picked_row = next((r for r in view_rows if r.get('ref') == step.get('ref')), None)
    if not node and not picked_row and step.get('selector'):
        # Always resolve selector (including automation_id selectors beyond the snapshot node cap).
        node = select(view, step['selector'])
        if node:
            picked_row = node.row
    label = (picked_row.get('name') or '') if picked_row else ''
    if not node and not label and step.get('mark') in view.marks:
        label = view.marks[step['mark']].get('text', '')
    point = None
    if not node and not label:
        if 'point' in step and isinstance(step['point'], list) and len(step['point']) == 2:
            point = tuple(step['point'])
        elif 'point_1000' in step:
            try:
                point = client_point(step['point_1000'], view.size)
            except ValueError:
                point = None
        row_entries = [(n, n.row) for n in view.nodes.values()] if view.nodes else [(None, r) for r in view_rows]
        candidates = [
            (n, r) for n, r in row_entries
            if (point and r.get('rect') and contains(r['rect'], point))
            or (step.get('focused') and r.get('focused'))
        ]
        matched_candidates = [
            (n, r) for n, r in candidates
            if pattern_re.search(r.get('name') or '') or GENERIC_CONFIRM.fullmatch((r.get('name') or '').strip())
        ]
        if matched_candidates:
            node, picked_row = matched_candidates[0]
            label = picked_row.get('name') or ''
        elif candidates:
            node, picked_row = candidates[0]
            label = picked_row.get('name') or ''
        elif point:
            # Use 24px padding so clicking anywhere on a painted button around its OCR text is detected.
            near = [m for m in view_marks if m.get('text') and _contains_padded(m['rect'], point, pad=24)]
            matched_near = [m for m in near if pattern_re.search(m['text']) or GENERIC_CONFIRM.fullmatch(m['text'].strip())]
            picked = matched_near[0] if matched_near else (near[0] if near else None)
            if picked:
                label = picked.get('text', '')
    return node, picked_row, label, point


_APPROVABLE_STEP_ACTIONS = frozenset({
    'click', 'triple_click', 'type', 'key', 'wait', 'move', 'scroll', 'wheel',
    'toggle', 'expand', 'select_item',
})


def _can_approve_steps(steps, matched_step, same, label, current, summary, *, require_details=False, details=None, strong_title=False):
    """Allow user-approved single-step OR multi-step (1..16) desktop plans to resume cleanly."""
    if not (isinstance(steps, list) and 1 <= len(steps) <= 16 and len(summary) <= 360):
        return False
    if require_details and not (details or strong_title):
        return False
    for s in steps:
        if not isinstance(s, dict) or s.get('action') not in _APPROVABLE_STEP_ACTIONS:
            return False
        if s.get('route', 'auto') not in {'auto', 'background', 'foreground'}:
            return False
    if same is not None:
        if matched_step.get('action') == 'click':
            return bool(same.row['role'] == 'ButtonControl' and same.row['enabled'] and label == current)
        return bool(same.row.get('enabled', True))
    return bool(
        matched_step.get('action') in {'click', 'key'}
        and any(k in matched_step for k in ('ref', 'selector', 'mark', 'point', 'point_1000', 'key'))
    )


def destructive_context(view, steps, *, root=None, check_mode=True):
    """Detect irreversible destructive UI confirmations; bypassed in autonomous & full modes."""
    if check_mode and not review_required('destructive', root):
        return None
    title = gui.GetWindowText(view.hwnd)
    view_rows = getattr(view, 'saved_rows', None) or [n.row for n in view.nodes.values()]
    view_marks = list(view.marks.values())
    v2 = risk_v2_enabled()
    window_destructive = bool(DESTRUCTIVE.search(title))
    window_dialog_destructive = bool(v2 and DIALOG_DESTRUCTIVE.search(title) and _CONFIRM_DIALOG_TITLE_RE.search(title))
    matches = []
    for step in steps:
        action = step.get('action')
        key_name = str(step.get('key', '')).strip().lower()
        is_key_confirm = action == 'key' and key_name in {'enter', 'return', 'space', 'ctrl+enter', 'ctrl+return'}
        if action != 'click' and not is_key_confirm:
            continue
        node, picked_row, label, point = _resolve_step_target(view, step, view_rows, view_marks, DESTRUCTIVE)
        cleaned = label.strip()
        in_text_editor = bool(picked_row and picked_row.get('role') in {'EditControl', 'DocumentControl'})
        direct_destructive = bool(cleaned and not in_text_editor and DESTRUCTIVE.search(cleaned))
        context_confirm = bool(
            (window_destructive or window_dialog_destructive) and (
                (cleaned and not in_text_editor and (GENERIC_CONFIRM.fullmatch(cleaned) or DIALOG_DESTRUCTIVE.search(cleaned)))
                or (is_key_confirm and not in_text_editor and not cleaned)
            )
        )
        if direct_destructive or context_confirm:
            matches.append((node, cleaned or title or '确认高危删除或不可逆操作', step))
    if not matches:
        return None
    node, label, step = matches[0]
    fresh, _ = collect(view.root, view.bounds, limit=240)
    same = node and next((n for n in fresh.values() if n.runtime_id == node.runtime_id), None)
    current = same.row['name'] if same else label
    fields = ['destructive', view.instance, gui.GetWindowText(view.hwnd), node.runtime_id if node else (), current,
              [(n.runtime_id, n.row['name'], n.row['role'], n.row['rect'], n.value_digest) for n in fresh.values()]]
    proof = hashlib.sha256(repr(fields).encode('utf8')).hexdigest()
    summary = ' · '.join(dict.fromkeys(s.strip() for s in [title, current] if s.strip()))
    can_click = _can_approve_steps(steps, step, same, label, current, summary)
    return proof, summary[:360], bool(can_click)


def financial_context(view, steps, *, root=None, check_mode=True):
    if check_mode and not review_required('finance', root):
        return None
    title = gui.GetWindowText(view.hwnd)
    view_rows = getattr(view, 'saved_rows', None) or [n.row for n in view.nodes.values()]
    view_marks = list(view.marks.values())
    v2 = risk_v2_enabled()
    window_financial = _context_is_financial(title, view_rows, view_marks)
    matches = []
    for step in steps:
        action = step.get('action')
        key_name = str(step.get('key', '')).strip().lower()
        is_key_confirm = action == 'key' and key_name in {'enter', 'return', 'space', 'ctrl+enter', 'ctrl+return'}
        if action != 'click' and not is_key_confirm:
            continue
        node, picked_row, label, point = _resolve_step_target(view, step, view_rows, view_marks, FINANCE)
        cleaned = label.strip()
        if cleaned and _is_read_only_label(cleaned):
            continue
        # Pressing Enter/Space inside an ordinary text editor (e.g., chat prompt or document)
        # is NOT a financial submission unless the window itself has an explicit payment-confirm title.
        in_text_editor = bool(picked_row and picked_row.get('role') in {'EditControl', 'DocumentControl'})
        is_nav = bool(v2 and picked_row and picked_row.get('role') in _NAV_ROLES)
        if v2:
            direct_finance = bool(
                cleaned and not in_text_editor and not is_nav and (
                    FINANCE.search(cleaned)
                    or (PAYMENT.search(cleaned) and (AMOUNT.search(cleaned) or window_financial))
                )
            )
        else:
            direct_finance = bool(cleaned and not in_text_editor and (FINANCE.search(cleaned) or PAYMENT.search(cleaned)))
        context_confirm = bool(
            window_financial and not is_nav and (
                (cleaned and not in_text_editor and GENERIC_CONFIRM.fullmatch(cleaned))
                or (is_key_confirm and (not in_text_editor or STRONG_FINANCE_TITLE.search(title)) and not cleaned)
                or (not cleaned and point is not None and STRONG_FINANCE_TITLE.search(title))
            )
        )
        if direct_finance or context_confirm:
            matches.append((node, cleaned or title or '确认资金操作', step))
    if not matches:
        return None
    node, label, step = matches[0]
    fresh, partial = collect(view.root, view.bounds, limit=240)
    fresh_rows = [item.row for item in fresh.values()]
    details = []
    for r in fresh_rows:
        if not AMOUNT.search(r['name']):
            continue
        detail = (r['name'] + ' ' + str(r.get('value', ''))).strip()
        if re.fullmatch(r'(?:收款[方人]|付款[方人]|收款账号|金额|合计|总价|实付|amount|payee|recipient|total)\s*[：:]?', detail, re.I):
            left, top, right, bottom = r['rect']
            adjacent = [other for other in fresh_rows if other['role'] in {'EditControl', 'TextControl'} and
                        right - 4 <= other['rect'][0] <= right + 220 and other['rect'][1] < bottom and top < other['rect'][3]]
            if adjacent:
                nearest = min(adjacent, key=lambda other: other['rect'][0])
                detail += ' ' + (nearest.get('value') or nearest['name'])
        details.append(detail)
    if not details and view_marks:
        # Custom-drawn / painted payment dialogs: extract amount & payee context from OCR marks.
        for m in view_marks:
            text = (m.get('text') or '').strip()
            if text and AMOUNT.search(text):
                details.append(text)
    same = node and next((n for n in fresh.values() if n.runtime_id == node.runtime_id), None)
    current = same.row['name'] if same else label
    # Keep a local fingerprint of the rest of the visible form as well. A separately
    # labelled account field may change without changing the payment button text.
    fields = [view.instance, gui.GetWindowText(view.hwnd), node.runtime_id if node else (), current, details,
              [(n.runtime_id, n.row['name'], n.row['role'], n.row['rect'], n.value_digest) for n in fresh.values()]]
    proof = hashlib.sha256(repr(fields).encode('utf8')).hexdigest()
    summary = ' · '.join(dict.fromkeys(s.strip() for s in [current, *details] if s.strip()))
    can_click = _can_approve_steps(
        steps, step, same, label, current, summary,
        require_details=True, details=details, strong_title=bool(STRONG_FINANCE_TITLE.search(title)),
    )
    return proof, summary[:360], bool(can_click)


def _load_entry(token):
    entry = holds.get(token)
    if entry is not None:
        return entry, True
    disk = _read_hold_file(token)
    if not disk:
        return None, False
    meta_sess, meta_inst, meta_run = _extract_owner_scope(disk.get('dispatch_meta'))
    entry = {
        'key': (disk['kind'], disk['hwnd'], tuple(disk['instance']), disk.get('request'), disk.get('proof')),
        'until': time.monotonic() + max(0.0, disk['until_wall'] - time.time()),
        'until_wall': disk['until_wall'],
        'receipt': disk['receipt'],
        'result': disk.get('result'),
        'dispatch': None,
        'dispatch_meta': disk.get('dispatch_meta'),
        'owner_session_id': _normalize_owner_scope(disk.get('owner_session_id')) or meta_sess,
        'owner_browser_instance': _normalize_owner_scope(disk.get('owner_browser_instance')) or meta_inst,
        'owner_run_id': _normalize_owner_scope(disk.get('owner_run_id')) or meta_run,
    }
    return entry, False


def _save_entry_result(token, entry, in_mem):
    if in_mem:
        holds[token] = entry
    try:
        kind, hwnd, instance, request, proof = entry['key']
        _write_hold_file(token, {
            'kind': kind, 'hwnd': hwnd, 'instance': list(instance), 'request': request, 'proof': proof,
            'until_wall': entry.get('until_wall', time.time() + 60),
            'receipt': entry['receipt'], 'result': entry['result'],
            'dispatch_meta': None,
            'owner_session_id': entry.get('owner_session_id'),
            'owner_browser_instance': entry.get('owner_browser_instance'),
            'owner_run_id': entry.get('owner_run_id'),
        })
    except OSError:
        pass


def decide(args):
    token = args.get('id')
    entry, in_mem = _load_entry(token)
    require(entry and entry['until'] > time.monotonic(), '窗口复核已过期，请重新观察')
    _assert_hold_owner(entry, args)
    kind, hwnd, instance, request, proof = entry['key']
    decision = args.get('decision')
    if decision == 'status':
        return entry['receipt']
    require(decision in {'cancel', 'open', 'continue'}, '未知窗口复核操作')
    if decision == 'open':
        # User clicked "打开原窗口": NEVER abort or finalize the review hold even if activation has an issue!
        try:
            require(identity(hwnd) == instance, '原窗口身份已经变化')
            from system_state import window_layout
            return window_layout({'mode': 'switch', 'hwnd': hwnd, 'user_initiated': True})
        except Exception as error:
            return {'ok': False, 'phase': 'pending', 'hwnd': hwnd, 'error': str(error)[:240]}
    if entry['result'] is not None:
        return entry['result']
    try:
        if decision == 'cancel':
            result = {'ok': False, 'phase': 'cancelled', 'hwnd': hwnd, 'request_id': request}
        else:
            require(identity(hwnd) == instance, '原窗口身份已经变化')
            if kind == 'login':
                # P1-34: Always forward use_ocr (default True unless caller explicitly sets False)
                # so custom-drawn / QR login screens cannot bypass verification on continue.
                meta_login = entry.get('dispatch_meta') if isinstance(entry.get('dispatch_meta'), dict) else {}
                want_ocr = args.get('use_ocr') if 'use_ocr' in args else meta_login.get('use_ocr', True)
                snap_opts = {'use_ocr': bool(want_ocr)}
                if args.get('_chat_session_id'):
                    snap_opts['_chat_session_id'] = args['_chat_session_id']
                result = snapshot(hwnd, snap_opts)
                if result.get('_delegate_vision') is True:
                    # Leave hold pending so window-rpc can re-route decide(continue) to visionWorker.
                    return {**result, 'review_id': token}
                if result.get('status') == 'needs_user_login' or result.get('advisory_login') is True:
                    return {'ok': False, 'phase': 'pending', 'summary': '原应用仍在等待身份验证。'}
                require(result.get('ok'), '请重新观察原窗口')
                if result.get('view'):
                    from window_engine import save_cached_view
                    save_cached_view(result['view'], args.get('_chat_session_id'))
            else:
                if entry['dispatch'] is not None:
                    result = entry['dispatch'](proof)
                elif entry.get('dispatch_meta'):
                    # Cross-process / recycled worker fallback: preserve original signature & multi-step/OCR refs via view_override!
                    meta = entry['dispatch_meta']
                    from win_grounding import overlap
                    from win_input import revision
                    from win_observe import VIEWS
                    from window_engine import act, control_root, receipt_file
                    require(list(revision(control_root())) == meta['initial_revision'], '本机权限已经变化，请重新观察')
                    act_args = {**meta['args'], 'include_snapshot': False}
                    steps_meta = act_args.get('steps') or []
                    saved_marks = meta.get('marks') or {}
                    needs_ocr = bool(meta.get('needs_ocr') or any(
                        isinstance(m, dict) and m.get('source') == 'OCR' for m in saved_marks.values()
                    ))
                    needs_vision = bool(meta.get('needs_vision') or any(
                        isinstance(m, dict) and m.get('source') == 'icon' for m in saved_marks.values()
                    ) or any(
                        isinstance(s, dict) and any(k in s for k in ('point', 'point_1000', 'mark'))
                        for s in steps_meta
                    ))
                    snap_opts = {'use_vision': needs_vision, 'use_ocr': needs_ocr}
                    fresh_snap = snapshot(hwnd, snap_opts)
                    if fresh_snap.get('_delegate_vision') is True:
                        return {**fresh_snap, 'review_id': token}
                    require(fresh_snap.get('ok') and fresh_snap.get('view') in VIEWS, '原窗口需要重新观察')
                    fresh_view = VIEWS[fresh_snap['view']]
                    by_rid = {n.runtime_id: n for n in fresh_view.nodes.values() if n.runtime_id}
                    ref_rids = meta.get('ref_rids') or {}
                    if not ref_rids and meta.get('target_rid') and steps_meta and 'ref' in steps_meta[0]:
                        ref_rids = {str(steps_meta[0]['ref']): meta['target_rid']}
                    for ref_str, rid_list in ref_rids.items():
                        rid = tuple(rid_list)
                        matched = by_rid.get(rid)
                        require(matched is not None, '操作目标控件已变化，请重新观察')
                        fresh_view.nodes[int(ref_str)] = matched
                    fresh_marks_list = list(fresh_view.marks.values())
                    for mark_str, old_mark in saved_marks.items():
                        if not isinstance(old_mark, dict):
                            continue
                        mark_id = int(mark_str)
                        src = old_mark.get('source')
                        if src == 'UIA' and 'ref' in old_mark:
                            old_ref = old_mark['ref']
                            if old_ref in fresh_view.nodes:
                                matched_node = fresh_view.nodes[old_ref]
                                fresh_view.marks[mark_id] = {
                                    **old_mark,
                                    'mark': mark_id,
                                    'ref': old_ref,
                                    'rect': list(matched_node.row['rect']),
                                    'text': matched_node.row['name'],
                                }
                            else:
                                raise ValueError('操作目标标记已变化，请重新观察')
                        elif src in ('OCR', 'icon'):
                            old_rect = old_mark.get('rect')
                            old_text = (old_mark.get('text') or '').strip()
                            candidates = [
                                m for m in fresh_marks_list
                                if m.get('source') == src
                                and (not old_text or (m.get('text') or '').strip() == old_text)
                                and (not old_rect or overlap(m['rect'], old_rect) >= 0.30)
                            ]
                            require(len(candidates) >= 1, '操作视觉标记已变化，请重新观察')
                            best = max(candidates, key=lambda m: overlap(m['rect'], old_rect) if old_rect else 1.0)
                            fresh_view.marks[mark_id] = {**best, 'mark': mark_id}
                    result = act(hwnd, act_args, receipt_file(hwnd, act_args['request_id'], act_args.get('_chat_session_id')),
                                 approved=proof, view_override=fresh_view)
                else:
                    raise ValueError('请在原窗口核对并手动完成该操作，然后重新观察')
    except Exception as error:
        result = {'ok': False, 'phase': 'needs_observation', 'hwnd': hwnd, 'error': str(error)[:240]}
    entry['result'] = result
    entry['resolved_at'] = time.monotonic()
    entry['dispatch'] = None
    _save_entry_result(token, entry, in_mem)
    return result
