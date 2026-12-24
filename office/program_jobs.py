"""Project command sessions and verified office-script outputs."""
import ast
import atexit
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import zipfile
from collections import OrderedDict
from pathlib import Path
from functools import lru_cache

from code_checks import code_check
from code_project import project_path
from job_approval import (candidate_session_keys, command_review_approved, create_command_review, exact_command_review, needs_dispatch_review,
                          normalize_session_key, review, session_prefix_permits, signature)
from project_space import (access_revision, allows_finance_auto, authorized_unbound_path,
                           effective_runtime_policy, global_skill_root, is_controlled_skill_path,
                           is_credential_path, is_full_access, is_revision_downgraded,
                           ordinary_path, ordinary_read_path, workstation_mode)
from reports import digest, input_path

ACTIVE = {"starting", "running"}
NODE_COMMANDS = {"npm": "npm/bin/npm-cli.js", "tsc": "typescript/bin/tsc", "eslint": "eslint/bin/eslint.js"}
SECRET_FILENAMES = {"credentials.json", "credentials.txt", "secrets.json", "secrets.yaml", "secrets.yml"}

FINANCIAL_ENDPOINT = re.compile(
    r"(?:https?://[^\s'\"`]+/(?:pay|payment|payments|checkout|purchase|transfer|transfers|remit|withdraw|payout|charge|charges|refund|billing|order/submit)\b|"
    r"\b(?:api\.stripe\.com|openapi\.alipay\.com|api\.mch\.weixin\.qq\.com|api(?:-m)?\.paypal\.com)\b|"
    r"\b(?:execute_payment|create_transfer|send_money|charge_card|submit_payment|wire_transfer|bank_transfer|checkout_pay)\b)",
    re.IGNORECASE,
)
CREDENTIAL_PATH_RE = re.compile(
    r"(?:[/\\]google[/\\]chrome[/\\]user data|[/\\]microsoft[/\\]edge[/\\]user data|[/\\]brave-browser[/\\]user data|"
    r"[/\\]chromium[/\\]user data|[/\\]vivaldi[/\\]user data|"
    r"[/\\]mozilla[/\\]firefox[/\\]profiles|[/\\]opera software(?:[/\\]|$)|"
    r"[/\\](?:user data|profiles)[/\\][^/\\]*[/\\](?:network[/\\])?(?:login data|cookies|local state|web data|logins\.json|key4\.db|cert9\.db|cookies\.sqlite)(?:$|[/\\])|"
    r"[/\\]microsoft[/\\]protect|[/\\]microsoft[/\\]vault|[/\\]microsoft[/\\]systemcertificates|"
    r"[/\\]\.ssh(?:[/\\]|$)|[/\\]\.aws(?:[/\\]|$)|[/\\]\.kube(?:[/\\]|$)|[/\\]\.gnupg(?:[/\\]|$)|[/\\]\.docker(?:[/\\]|$)|"
    r"[/\\]\.azure(?:[/\\]|$)|"
    r"(?:^|[\s'\"`/\\])\.env(?!\.(?:example|sample|template|dist|schema)(?=$|[\s'\"`]))(?:\.[a-z0-9_.-]+)?(?=$|[\s'\"`])|"
    r"[/\\]\.git-credentials(?=$|[\s'\"`])|[/\\]\.npmrc(?=$|[\s'\"`])|"
    r"[/\\]\.pypirc(?=$|[\s'\"`])|[/\\]\.netrc(?=$|[\s'\"`])|[/\\]office-jobs(?:[/\\]|$)|"
    r"[/\\]appdata[/\\]roaming[/\\](?!(?:npm|pnpm|python)(?:[/\\]|$))|[/\\]appdata[/\\]locallow(?:[/\\]|$)|"
    r"[/\\]appdata[/\\]local[/\\](?!(?:temp|programs|microsoft[/\\]windowsapps|npm-cache|pnpm|uv|pip|yarn|go-build|geminioffice[/\\]office-python)(?:[/\\]|$))|"
    r"\$env:(?:appdata|localappdata)\b|%(?:appdata|localappdata)%|"
    r"[/\\]microsoft[/\\]credentials|[/\\]geminioffice(?:[/\\](?!office-python(?:[/\\]|$))|$))",
    re.IGNORECASE,
)
SENSITIVE_RUNTIME_BROWSER_RE = re.compile(
    r"(?:[/\\]google[/\\]chrome[/\\]user data|[/\\]microsoft[/\\]edge[/\\]user data|[/\\]brave-browser[/\\]user data|"
    r"[/\\]chromium[/\\]user data|[/\\]vivaldi[/\\]user data|[/\\]mozilla[/\\]firefox[/\\]profiles|"
    r"[/\\]opera software(?:[/\\]|$)|"
    r"[/\\](?:user data|profiles)[/\\][^/\\]*[/\\](?:network[/\\])?(?:login data|cookies|local state|web data|logins\.json|key4\.db|cert9\.db|cookies\.sqlite)(?:$|[/\\])|"
    r"[/\\]geminioffice(?:[/\\](?!office-python(?:[/\\]|$))|$)|"
    r"(?:\$env:localappdata|%localappdata%)[/\\]geminioffice(?:[/\\](?!office-python(?:[/\\]|$))|$))",
    re.IGNORECASE,
)
DB_DESTRUCTIVE_RE = re.compile(
    r"\b(?:drop\s+(?:database|schema|table)|truncate\s+table)\b",
    re.IGNORECASE,
)
LAN_TARGET_RE = re.compile(
    r"(?:https?://(?:localhost|127\.0\.0\.1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|"
    r"192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|"
    r"[a-z0-9_-]+\.(?:local|lan|internal|localhost))\b)",
    re.IGNORECASE,
)
SIX_DIM_PERMISSIONS = (
    "read_only",
    "workspace_write",
    "lan_network",
    "outside_workspace",
    "destructive",
    "finance",
)
PAYMENT_MODULES = {"stripe", "alipay", "wechatpay", "wxpay", "paypal"}
PAYMENT_FUNCS = {
    "execute_payment", "create_transfer", "send_money", "charge_card",
    "submit_payment", "wire_transfer", "bank_transfer", "checkout_pay",
}
PY_NET_CALLS = {
    "requests.post", "requests.put", "requests.patch", "requests.delete", "requests.request", "requests.get",
    "httpx.post", "httpx.put", "httpx.patch", "httpx.delete", "httpx.request", "httpx.get",
    "urllib.request.urlopen", "aiohttp.ClientSession", "http.client.HTTPSConnection", "http.client.HTTPConnection",
}
PS_NET_HEADS = {"curl", "curl.exe", "wget", "wget.exe", "invoke-restmethod", "invoke-webrequest", "irm", "iwr", "start-bitstransfer"}
PS_OUTPUT_HEADS = {"write-output", "write-host", "echo", "print"}
PS_PAYMENT_VERBS = {"charges", "transfers", "payouts", "refunds", "payment_intents", "pay", "send", "transfer", "withdraw"}


def _strip_ps_comments(text):
    """Strip PowerShell <# ... #> block comments and # line comments outside quotes."""
    out = []
    i = 0
    n = len(text)
    quote = None
    while i < n:
        ch = text[i]
        if quote:
            out.append(ch)
            if ch == "`" and quote == '"' and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == quote:
                if quote == "'" and i + 1 < n and text[i + 1] == "'":
                    out.append("'")
                    i += 2
                    continue
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "<" and i + 1 < n and text[i + 1] == "#":
            end = text.find("#>", i + 2)
            i = n if end < 0 else end + 2
            out.append(" ")
            continue
        if ch == "#":
            nl = text.find("\n", i)
            i = n if nl < 0 else nl
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _split_shell_segments(text):
    """Split shell/PowerShell text on unquoted statement/pipeline boundaries."""
    segments = []
    buf = []
    quote = None
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if quote:
            buf.append(ch)
            if ch == "`" and quote == '"' and i + 1 < n:
                buf.append(text[i + 1])
                i += 2
                continue
            if ch == "\\" and quote == '"' and i + 1 < n:
                buf.append(text[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch in ("\r", "\n", ";", "|"):
            seg = "".join(buf).strip()
            if seg:
                segments.append(seg)
            buf = []
            if ch == "|" and i + 1 < n and text[i + 1] == "|":
                i += 2
            else:
                i += 1
            continue
        if ch == "&":
            seg = "".join(buf).strip()
            if seg:
                segments.append(seg)
            buf = []
            i += 2 if i + 1 < n and text[i + 1] == "&" else 1
            continue
        buf.append(ch)
        i += 1
    seg = "".join(buf).strip()
    if seg:
        segments.append(seg)
    return segments


def _shell_tokens(segment):
    """Tokenize a shell/PowerShell segment without interpreting backslashes as POSIX escapes."""
    tokens = []
    buf = []
    quote = None
    i = 0
    n = len(segment)
    while i < n:
        ch = segment[i]
        if quote:
            if ch == "`" and quote == '"' and i + 1 < n:
                buf.append(segment[i + 1])
                i += 2
                continue
            if ch == quote:
                if quote == "'" and i + 1 < n and segment[i + 1] == "'":
                    buf.append("'")
                    i += 2
                    continue
                quote = None
            else:
                buf.append(ch)
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            i += 1
            continue
        if ch.isspace():
            if buf:
                tokens.append("".join(buf))
                buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    if buf:
        tokens.append("".join(buf))
    return tokens


def _extract_command_head(tokens):
    """Find the actual command head, skipping PowerShell/env assignments and call operators."""
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok.casefold() in ("&", "call", "cmd", "cmd.exe") and idx + 1 < len(tokens):
            if tok.lower() in ("cmd", "cmd.exe"):
                for j in range(idx + 1, len(tokens)):
                    if tokens[j].lower() in ("/c", "/k") and j + 1 < len(tokens):
                        idx = j + 1
                        break
                else:
                    break
                continue
            idx += 1
            continue
        # Skip PowerShell `$var = cmd ...` or POSIX `FOO=bar cmd ...`
        if tok.startswith("$") and idx + 1 < len(tokens) and tokens[idx + 1] == "=":
            idx += 2
            continue
        if "=" in tok and not tok.startswith("-") and re.fullmatch(r"[A-Za-z_]\w*=.*", tok):
            idx += 1
            continue
        break
    if idx >= len(tokens):
        return "", []
    head = Path(tokens[idx]).name.casefold()
    return head, tokens[idx + 1:]


_PY_EXE_RE = re.compile(r"^(?:py|pythonw?|python\d+(?:\.\d+)?)(?:\.exe)?$", re.I)


def _strip_call_prefixes(tokens):
    """Strip leading call operators (&, call) and simple var/env assignments without unwrapping nested shells."""
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok.casefold() in ("&", "call") and idx + 1 < len(tokens):
            idx += 1
            continue
        if tok.startswith("$") and idx + 1 < len(tokens) and tokens[idx + 1] == "=":
            idx += 2
            continue
        if "=" in tok and not tok.startswith("-") and re.fullmatch(r"[A-Za-z_]\w*=.*", tok):
            idx += 1
            continue
        break
    return tokens[idx:]


def _extract_python_c_code(args):
    """Extract inline code from python -c / py -3 -c / python3.11 -u -c args; returns None if not -c."""
    i = 0
    n = len(args)
    while i < n:
        a = args[i]
        if a == "-c":
            return args[i + 1] if i + 1 < n else ""
        if a.startswith("-c") and len(a) > 2:
            return a[2:]
        if a in ("-m", "--"):
            return None
        if a in ("-W", "-X", "-Q") and i + 1 < n:
            i += 2
            continue
        if a.startswith("-"):
            i += 1
            continue
        return None
    return None


def _shell_token_risk(tokens, depth=0):
    if not tokens:
        return None
    if depth > 4:
        return "program", "嵌套程序需要核对"
    eff = _strip_call_prefixes(tokens)
    if not eff:
        return None
    eff_name = Path(eff[0]).name.casefold()
    stem = Path(eff[0]).stem.casefold()
    if _PY_EXE_RE.match(eff_name):
        args = eff[1:]
        if args in (["--version"], ["-V"], ["--help"]):
            return None
        inline_code = _extract_python_c_code(args)
        if inline_code is not None:
            return _python_ast_risk(inline_code, depth + 1)
        joined_py_args = " ".join(args)
        if FINANCIAL_ENDPOINT.search(joined_py_args):
            return "finance", "检测到支付/转账接口调用：python"
        if CREDENTIAL_PATH_RE.search(joined_py_args):
            return "destructive", "访问受保护的凭据或运行配置目录"
        if len(args) >= 2 and args[0] == "-m" and args[1].casefold() in ("pytest", "unittest"):
            return None
        return "program", "外部 Python 程序内容需要核对"
    if stem in {"cmd", "powershell", "pwsh", "bash", "sh", "wsl"}:
        flags = [word.casefold() for word in eff[1:]]
        if flags in (["--version"], ["--help"], ["/?"]):
            return None
        if stem in {"powershell", "pwsh"} and any(flag in ("-e","-ec","-en","-enc") or flag.startswith("-enco") for flag in flags):
            return "destructive", "PowerShell 编码命令需要核对"
        options = {"/c", "/k"} if stem == "cmd" else {"-c", "-command"} if stem in {"powershell","pwsh"} else {"-c"}
        for pos, flag in enumerate(flags):
            if flag in options and pos + 2 < len(eff):
                return _shell_risk(" ".join(eff[pos + 2:]), "bash" if stem == "wsl" else stem, depth + 1)
        return "program", "嵌套解释器的程序内容需要核对"
    head, args = _extract_command_head(eff)
    if not head:
        return None
    low_args = [a.casefold() for a in args]
    joined_args = " ".join(args)
    if head in PS_OUTPUT_HEADS:
        return None
    if head in PS_NET_HEADS and FINANCIAL_ENDPOINT.search(joined_args):
        return "finance", f"检测到向支付/资金接口发送网络请求：{head}"
    if Path(head).stem in PAYMENT_MODULES and any(a in PS_PAYMENT_VERBS for a in low_args):
        return "finance", f"检测到支付 CLI 变更操作：{head}"
    if FINANCIAL_ENDPOINT.search(" ".join(tokens)):
        return "finance", f"检测到支付/转账接口调用：{head}"
    if CREDENTIAL_PATH_RE.search(joined_args):
        return "destructive", "访问受保护的凭据或运行配置目录"
    if DB_DESTRUCTIVE_RE.search(joined_args):
        return "destructive", "数据库不可逆清库/删表操作（DROP/TRUNCATE）"
    if head in {"remove-item", "rm", "ri", "del", "erase"}:
        if any(
            a in ("-r", "-rec", "-recu", "-recur", "-recurs", "-recurse", "--recursive", "/s")
            or re.fullmatch(r"/[fqsa]*s[fqsa]*", a)
            or re.fullmatch(r"-[fiIvd]*r[fiIvd]+|-[fiIvd]+r[fiIvd]*", a)
            for a in low_args
        ):
            return "destructive", "递归永久删除文件或目录（绕过回收站）"
        if any(a.startswith("hklm:") for a in low_args):
            return "destructive", "系统注册表高危删除操作"
    if head in {"remove-itemproperty"} and any(a.startswith("hklm:") for a in low_args):
        return "destructive", "系统注册表高危删除操作"
    if head in {"rmdir", "rd"} and any(a in ("/s", "-s") or re.fullmatch(r"/[qs]*s[qs]*", a) for a in low_args):
        return "destructive", "递归永久删除目录（绕过回收站）"
    if head in {"format", "format.com"} and any(re.fullmatch(r"[a-z]:", a) for a in low_args):
        return "destructive", "磁盘/卷格式化高危系统操作"
    if head in {"format-volume", "clear-disk", "diskpart", "bcdedit"}:
        return "destructive", "磁盘/卷/引导高危系统操作"
    if head in {"cipher", "cipher.exe"} and any(a.startswith("/w") for a in low_args):
        return "destructive", "磁盘擦除高危系统操作（cipher /w）"
    if head in {"vssadmin", "vssadmin.exe", "wbadmin", "wbadmin.exe"} and "delete" in low_args:
        return "destructive", "卷影/备份删除高危系统操作"
    if head in {"stop-computer", "restart-computer"}:
        return "destructive", "系统电源高危操作"
    if head in {"shutdown", "shutdown.exe"} and any(a in ("/s", "/r", "-s", "-r") for a in low_args):
        return "destructive", "系统关机或重启操作"
    if head in {"reg", "reg.exe"} and low_args[:1] == ["delete"] and any(a.startswith("hklm") for a in low_args[1:]):
        return "destructive", "系统注册表删除高危操作（HKLM）"
    if head in {"net", "net.exe"} and low_args[:1] == ["user"] and "/delete" in low_args:
        return "destructive", "系统账户删除高危操作"
    if head in {"git", "git.exe"}:
        if low_args in (["--version"], ["-v"], ["--help"], ["-h"]):
            return None
        tail = list(args)
        uncertain_option = False
        while tail and tail[0].startswith("-"):
            option = tail.pop(0)
            if option in ("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix") and tail:
                tail.pop(0)
                uncertain_option |= option == "-c"
            elif option not in ("--no-pager", "--paginate", "--bare", "--no-optional-locks") and not option.startswith(("--git-dir=", "--work-tree=", "--namespace=")):
                uncertain_option = True
        low_args = [a.casefold() for a in tail]
        sub = next((a for a in low_args if not a.startswith("-")), "")
        if sub == "reset" and "--hard" in low_args:
            return "destructive", "不可逆 Git 丢弃操作（git reset --hard）"
        if sub == "clean" and any(re.fullmatch(r"-[a-z]*f[a-z]*d[a-z]*|-[a-z]*d[a-z]*f[a-z]*", a) for a in low_args):
            return "destructive", "不可逆 Git 清理操作（git clean -fd）"
        if sub == "clean" and ("-f" in low_args or "--force" in low_args) and "-d" in low_args:
            return "destructive", "不可逆 Git 清理操作（git clean -f -d）"
        if sub == "push" and ("--force" in low_args or "-f" in low_args or "--force-with-lease" in low_args):
            return "destructive", "不可逆 Git 强推操作（git push --force）"
        if uncertain_option:
            return "program", "Git 全局配置或选项需要核对"
    if head in {"powershell", "powershell.exe", "pwsh", "pwsh.exe"}:
        if any(a in ("-e", "-ec", "-en", "-enc") or a.startswith("-enco") for a in low_args):
            return "destructive", "PowerShell 编码/混淆命令执行（-EncodedCommand）"
    if Path(head).suffix in {".ps1", ".bat", ".cmd", ".sh", ".py"}:
        return "program", "外部脚本内容需要核对"
    if head in {"invoke-expression", "iex", "invoke-command", "start-process", "set-alias", "new-alias",
                "sal", "nal", "eval", "source", "."}:
        return "program", "此命令的实际执行目标需要核对"
    return None


_PS_INSPECT_LOOP = r"""
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
while ($null -ne ($rawLine = [Console]::In.ReadLine())) {
    if ($rawLine.Length -eq 0) { continue }
    try {
        $src = $rawLine | ConvertFrom-Json
        $tokens=$null; $errors=$null
        $tree=[Management.Automation.Language.Parser]::ParseInput([string]$src,[ref]$tokens,[ref]$errors)
        $commands=@(); $dynamic=@(); $opaque=($errors.Count -gt 0)
        foreach($node in $tree.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst]},$true)) {
            $name=$node.GetCommandName()
            if(!$name){$opaque=$true; continue}
            $parts=@([string]$name)
            foreach($part in @($node.CommandElements | Select-Object -Skip 1)){
                if($part -is [Management.Automation.Language.StringConstantExpressionAst]) {$parts += $part.Value}
                else {
                    $parts += $part.Extent.Text
                    if($part -isnot [Management.Automation.Language.CommandParameterAst] -or $part.Argument) {$dynamic+=([string]$name)}
                }
            }
            $commands+=,@($parts)
            if($commands.Count -gt 128){$opaque=$true; break}
        }
        if($tree.Find({param($n) ($n -is [Management.Automation.Language.InvokeMemberExpressionAst]) -or ($n -is [Management.Automation.Language.FunctionDefinitionAst])},$true)){$opaque=$true}
        [Console]::Out.WriteLine((@{commands=$commands;opaque=$opaque;dynamic=$dynamic} | ConvertTo-Json -Compress -Depth 4))
    } catch {
        [Console]::Out.WriteLine('{"commands":[],"opaque":true,"dynamic":[]}')
    }
    [Console]::Out.Flush()
}
"""

_PS_AST_LOCK = threading.RLock()
_PS_AST_PROC = None
_PS_AST_TIMER = None
_PS_AST_LAST_USED = 0.0
_PS_AST_IDLE_SECONDS = float(os.environ.get("GEMINI_OFFICE_PS_AST_IDLE_SECONDS", "60") or 60)


def _cancel_ps_ast_timer_locked():
    global _PS_AST_TIMER
    timer = _PS_AST_TIMER
    _PS_AST_TIMER = None
    if timer is not None:
        timer.cancel()


def _detach_ps_ast_helper_locked():
    global _PS_AST_PROC
    _cancel_ps_ast_timer_locked()
    proc = _PS_AST_PROC
    _PS_AST_PROC = None
    return proc


def _terminate_ps_ast_proc(proc, reader=None, *, force=False):
    if proc is None:
        return
    try:
        if proc.stdin is not None:
            proc.stdin.close()
    except Exception:
        pass
    # Terminate/kill the PowerShell process BEFORE touching proc.stdout so the OS
    # closes the stdout pipe write end and unblocks any reader thread cleanly with EOF.
    if proc.poll() is None:
        try:
            if force:
                proc.kill()
            else:
                proc.terminate()
            proc.wait(timeout=0.5 if force else 1.0)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=0.5)
            except Exception:
                pass
    if reader is not None and reader.is_alive():
        reader.join(timeout=0.5)
    # Never close proc.stdout while a daemon reader thread is still inside readline(),
    # which would raise ValueError: I/O operation on closed file in that thread.
    if reader is None or not reader.is_alive():
        try:
            if proc.stdout is not None:
                proc.stdout.close()
        except Exception:
            pass


def _reap_idle_ps_ast_helper(expected_proc):
    global _PS_AST_TIMER
    proc = None
    with _PS_AST_LOCK:
        if _PS_AST_PROC is not expected_proc or _PS_AST_PROC is None:
            return
        ttl = max(0.0, float(_PS_AST_IDLE_SECONDS))
        if ttl <= 0:
            return
        elapsed = time.monotonic() - _PS_AST_LAST_USED
        if elapsed < ttl - 0.01:
            _arm_ps_ast_idle_timer_locked(delay=max(0.02, ttl - elapsed))
            return
        _PS_AST_TIMER = None
        proc = _detach_ps_ast_helper_locked()
    if proc is not None:
        _terminate_ps_ast_proc(proc)


def _arm_ps_ast_idle_timer_locked(delay=None):
    global _PS_AST_TIMER
    _cancel_ps_ast_timer_locked()
    proc = _PS_AST_PROC
    ttl = float(_PS_AST_IDLE_SECONDS) if delay is None else float(delay)
    if proc is None or proc.poll() is not None or ttl <= 0:
        return
    timer = threading.Timer(ttl, _reap_idle_ps_ast_helper, args=(proc,))
    timer.daemon = True
    timer.start()
    _PS_AST_TIMER = timer


def _close_ps_ast_helper(reader=None, *, force=False, async_cleanup=False):
    with _PS_AST_LOCK:
        proc = _detach_ps_ast_helper_locked()
    if proc is None:
        return
    if async_cleanup:
        # Immediately terminate the hung process (non-blocking OS kill) so the reader
        # unblocks with EOF, then finish wait/join/stdout-close off-lock without blocking callers.
        try:
            if proc.poll() is None:
                proc.kill()
        except Exception:
            pass
        reaper = threading.Thread(
            target=_terminate_ps_ast_proc,
            args=(proc, reader),
            kwargs={"force": True},
            daemon=True,
        )
        reaper.start()
        return
    _terminate_ps_ast_proc(proc, reader=reader, force=force)


atexit.register(_close_ps_ast_helper)


def _ensure_ps_ast_helper():
    global _PS_AST_PROC, _PS_AST_LAST_USED
    if _PS_AST_PROC is not None and _PS_AST_PROC.poll() is None:
        return _PS_AST_PROC
    _close_ps_ast_helper()
    exe = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    _PS_AST_PROC = subprocess.Popen(
        [str(exe), "-NoProfile", "-NonInteractive", "-Command", _PS_INSPECT_LOOP],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    _PS_AST_LAST_USED = time.monotonic()
    return _PS_AST_PROC


_PS_AST_CACHE = OrderedDict()
_PS_AST_CACHE_MAX = 128


def _powershell_structure(text):
    global _PS_AST_LAST_USED
    payload = (json.dumps(text, ensure_ascii=False) + "\n").encode("utf-8")
    with _PS_AST_LOCK:
        cached = _PS_AST_CACHE.get(text)
        if cached is not None:
            _PS_AST_CACHE.move_to_end(text)
            return cached
        _cancel_ps_ast_timer_locked()
        try:
            for attempt in range(2):
                reader = None
                try:
                    proc = _ensure_ps_ast_helper()
                    proc.stdin.write(payload)
                    proc.stdin.flush()
                    holder = [None]
                    def _read(stream=proc.stdout):
                        try:
                            holder[0] = stream.readline()
                        except (OSError, ValueError):
                            holder[0] = b""
                    reader = threading.Thread(target=_read, daemon=True)
                    reader.start()
                    reader.join(timeout=5.0)
                    if reader.is_alive() or not holder[0]:
                        _close_ps_ast_helper(reader=reader, force=True, async_cleanup=True)
                        continue
                    parsed = json.loads(holder[0].decode("utf-8-sig"))
                    if isinstance(parsed, dict) and isinstance(parsed.get("commands"), list):
                        _PS_AST_CACHE[text] = parsed
                        _PS_AST_CACHE.move_to_end(text)
                        while len(_PS_AST_CACHE) > _PS_AST_CACHE_MAX:
                            _PS_AST_CACHE.popitem(last=False)
                    return parsed
                except (OSError, ValueError, subprocess.SubprocessError):
                    _close_ps_ast_helper(reader=reader, force=True, async_cleanup=True)
                    if attempt == 1:
                        break
            # Never cache transient timeouts or helper failures so subsequent calls re-parse cleanly.
            return {"commands": [], "opaque": True}
        finally:
            if _PS_AST_PROC is not None and _PS_AST_PROC.poll() is None:
                _PS_AST_LAST_USED = time.monotonic()
                _arm_ps_ast_idle_timer_locked()


def _ps_ast_cache_clear():
    with _PS_AST_LOCK:
        _PS_AST_CACHE.clear()


_powershell_structure.cache_clear = _ps_ast_cache_clear


_WHERE_HEADS = {"where-object", "where", "?"}
_SAFE_WHERE_OPS = {
    "-eq", "-ne", "-gt", "-ge", "-lt", "-le", "-like", "-notlike", "-match", "-notmatch",
    "-contains", "-notcontains", "-in", "-notin", "-ceq", "-cne", "-clike", "-cmatch",
    "-ieq", "-ine", "-ilike", "-imatch", "-and", "-or", "-xor", "-not",
}
_FAST_SAFE_PS_CLI = {
    "git", "git.exe", "rg", "rg.exe", "jq", "jq.exe", "sqlite3", "sqlite3.exe",
    "findstr", "findstr.exe", "where", "where.exe", "node", "node.exe",
    "python", "python.exe", "python3", "python3.exe", "pip", "pip.exe", "npm", "npm.cmd",
}


def _tokenize_where_predicate(body):
    """Tokenize a PowerShell Where-Object scriptblock body, rejecting unsafe syntax."""
    tokens = []
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if ch.isspace():
            i += 1
            continue
        if ch == "'":
            j = i + 1
            buf = ["'"]
            while j < n:
                if body[j] == "'":
                    if j + 1 < n and body[j + 1] == "'":
                        buf.append("''")
                        j += 2
                        continue
                    buf.append("'")
                    j += 1
                    break
                buf.append(body[j])
                j += 1
            else:
                return None
            tokens.append(("str", "".join(buf)))
            i = j
            continue
        if ch == '"':
            j = i + 1
            buf = ['"']
            while j < n:
                if body[j] in ("$", "`"):
                    return None
                if body[j] == '"':
                    buf.append('"')
                    j += 1
                    break
                buf.append(body[j])
                j += 1
            else:
                return None
            tokens.append(("str", "".join(buf)))
            i = j
            continue
        if ch in ("(", ")"):
            tokens.append(("paren", ch))
            i += 1
            continue
        if ch in (";", "|", "&", "{", "}", "`", ">", "<", "=", "@", ","):
            return None
        j = i
        while j < n and not body[j].isspace() and body[j] not in ("'", '"', "(", ")", ";", "|", "&", "{", "}", "`", ">", "<", "=", "@", ","):
            j += 1
        tokens.append(("word", body[i:j]))
        i = j
    return tokens


def _is_safe_where_block(block_text):
    """Validate that a { ... } block is strictly a read-only property comparison on $_ / $PSItem."""
    text = (block_text or "").strip()
    if not (text.startswith("{") and text.endswith("}")):
        return False
    body = text[1:-1].strip()
    if not body or len(body) > 512 or "::" in body or PS_UNSAFE_SYNTAX.search(body):
        return False
    if CREDENTIAL_PATH_RE.search(body) or FINANCIAL_ENDPOINT.search(body):
        return False
    toks = _tokenize_where_predicate(body)
    if not toks or len(toks) > 48:
        return False
    depth = 0
    has_operand = False
    for kind, val in toks:
        if kind == "paren":
            depth += 1 if val == "(" else -1
            if depth < 0:
                return False
            continue
        if kind == "str":
            has_operand = True
            continue
        low = val.casefold()
        if low in _SAFE_WHERE_OPS or low in ("$true", "$false", "$null"):
            continue
        if re.fullmatch(r"\$(?:_|psitem)(?:\.[A-Za-z_][A-Za-z0-9_]*)*", val, re.I):
            has_operand = True
            continue
        if re.fullmatch(r"-?\d+(?:\.\d+)?(?:kb|mb|gb)?", low):
            has_operand = True
            continue
        return False
    return depth == 0 and has_operand


def _split_ps_fast_segments(text):
    """Split a PowerShell pipeline into (segment_text, where_blocks) if it uses only static quoting or safe Where-Object blocks."""
    cleaned = _strip_ps_comments(text or "").strip()
    if not cleaned or len(cleaned) > 4000 or "\n" in cleaned or "\r" in cleaned:
        return None
    if PS_UNSAFE_SYNTAX.search(cleaned):
        return None
    segments = []
    cur = []
    cur_blocks = []
    i = 0
    n = len(cleaned)
    while i < n:
        ch = cleaned[i]
        if ch == "'":
            j = i + 1
            while j < n:
                if cleaned[j] == "'":
                    if j + 1 < n and cleaned[j + 1] == "'":
                        j += 2
                        continue
                    j += 1
                    break
                j += 1
            else:
                return None
            cur.append(cleaned[i:j])
            i = j
            continue
        if ch == '"':
            j = i + 1
            while j < n:
                if cleaned[j] in ("$", "`"):
                    return None
                if cleaned[j] == '"':
                    j += 1
                    break
                j += 1
            else:
                return None
            cur.append(cleaned[i:j])
            i = j
            continue
        if ch == "{":
            # Only permit a flat { ... } block with no nested braces, validated later as a safe Where-Object filter.
            j = i + 1
            q = None
            while j < n:
                c2 = cleaned[j]
                if q:
                    if c2 == q:
                        if q == "'" and j + 1 < n and cleaned[j + 1] == "'":
                            j += 2
                            continue
                        q = None
                    j += 1
                    continue
                if c2 in ("'", '"'):
                    q = c2
                    j += 1
                    continue
                if c2 == "{":
                    return None
                if c2 == "}":
                    j += 1
                    break
                j += 1
            else:
                return None
            blk = cleaned[i:j]
            if not _is_safe_where_block(blk):
                return None
            cur_blocks.append(blk)
            cur.append(f"__GO_SAFE_WHERE_{len(cur_blocks) - 1}__")
            i = j
            continue
        if ch in (";", "&", "`", "$", "(", ")", "}", "[", "]", ">", "<"):
            return None
        if ch == "|":
            if i + 1 < n and cleaned[i + 1] == "|":
                return None
            seg_text = "".join(cur).strip()
            if not seg_text:
                return None
            segments.append((seg_text, cur_blocks))
            cur = []
            cur_blocks = []
            i += 1
            continue
        cur.append(ch)
        i += 1
    seg_text = "".join(cur).strip()
    if not seg_text:
        return None
    segments.append((seg_text, cur_blocks))
    return segments


def _try_fast_ps_structure(text):
    """Pure-Python fast path for strictly safe read-only PowerShell pipelines (avoids spawning ~45MB powershell.exe)."""
    segs = _split_ps_fast_segments(text)
    if not segs or len(segs) > 12:
        return None
    commands = []
    for seg_text, blocks in segs:
        tokens = _shell_tokens(seg_text)
        if not tokens:
            return None
        head = Path(tokens[0]).name.casefold()
        if tokens[0].casefold() != head:
            return None
        if head in {"if", "foreach", "while", "function", "try", "switch", "for", "do", "trap", "filter"}:
            return None
        if blocks and head not in _WHERE_HEADS:
            return None
        if head not in READONLY_PS_HEADS and head not in _FAST_SAFE_PS_CLI:
            return None
        restored = []
        for tok in tokens:
            m = re.fullmatch(r"__GO_SAFE_WHERE_(\d+)__", tok)
            restored.append(blocks[int(m.group(1))] if m else tok)
        commands.append(restored)
    return {"commands": commands, "opaque": False, "dynamic": []}


def _shell_risk(text, shell="powershell", depth=0):
    cleaned = (text or "") if shell == "cmd" else _strip_ps_comments(text or "")
    if shell in {"powershell", "pwsh"}:
        fast = _try_fast_ps_structure(text)
        if fast is not None:
            commands, opaque = fast["commands"], False
        elif re.search(r"[&#`$(){}\[\]]|\b(?:if|foreach|while|function|try)\b", text, re.I):
            parsed = _powershell_structure(text)
            commands, opaque = parsed["commands"], parsed["opaque"]
            # Output expressions can wrap ordinary reads. A computed argument to another command
            # may select a different file, operation or application from its literal spelling.
            opaque |= any(Path(head).name.casefold() not in PS_OUTPUT_HEADS for head in parsed.get("dynamic", []))
        else:
            commands = [_shell_tokens(seg) for seg in _split_shell_segments(cleaned)]
            opaque = False
    else:
        commands = [_shell_tokens(seg) for seg in _split_shell_segments(cleaned)]
        opaque = bool(re.search(r"[%!^()']", text)) if shell == "cmd" else (
            bool(re.search(r"[`$(){}<>]", text)) if shell in {"bash", "sh", "wsl"} else False)
    for tokens in commands:
        hit = _shell_token_risk(tokens, depth)
        if hit and hit[0] == "program":
            opaque = True
        elif hit:
            return hit
    if opaque:
        return "program", "动态调用的目标或参数需要核对"
    return None


def _python_ast_risk(source, depth=0):
    """AST-aware risk inspection for Python scripts with local constant/variable propagation."""
    if depth > 4:
        return "program", "嵌套程序需要核对"
    try:
        tree = ast.parse(source)
    except (SyntaxError, RecursionError, ValueError):
        # Fallback: strip `#` comment lines and inspect only explicit dangerous calls/endpoints.
        code_only = "\n".join(line.split("#", 1)[0] for line in source.splitlines())
        if FINANCIAL_ENDPOINT.search(code_only):
            return "finance", "检测到支付/资金接口调用"
        if re.search(r"\bshutil\.rmtree\s*\(", code_only):
            return "destructive", "Python 递归永久删除目录（shutil.rmtree）"
        if CREDENTIAL_PATH_RE.search(code_only):
            return "destructive", "访问受保护的凭据或运行配置目录"
        return None

    aliases = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                aliases[alias.asname or alias.name.split(".")[0]] = alias.name
        elif isinstance(node, ast.ImportFrom) and node.module:
            for alias in node.names:
                aliases[alias.asname or alias.name] = f"{node.module}.{alias.name}"

    def resolve_call(func):
        parts = []
        cur = func
        while isinstance(cur, ast.Attribute):
            parts.append(cur.attr)
            cur = cur.value
        if isinstance(cur, ast.Name):
            base = aliases.get(cur.id, cur.id)
            parts.append(base)
            return ".".join(reversed(parts))
        return ""

    # Propagate local function aliases and string/path variable assignments (up to 4 fixed-point passes).
    var_strings: dict[str, set[str]] = {}
    var_lists: dict[str, list[list[str]]] = {}
    MAX_STR_SET = 32

    def _cap_set(items):
        if len(items) <= MAX_STR_SET:
            return items
        return set(list(items)[:MAX_STR_SET])

    def eval_strings(expr, seen=frozenset()):
        if expr is None:
            return set()
        if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
            return {expr.value}
        if isinstance(expr, ast.Name):
            if expr.id in seen:
                return set()
            return set(var_strings.get(expr.id, ()))
        if isinstance(expr, ast.BinOp):
            if isinstance(expr.op, ast.Add):
                left = eval_strings(expr.left, seen)
                right = eval_strings(expr.right, seen)
                if left and right:
                    return _cap_set({a + b for a in left for b in right})
                return _cap_set(left | right)
            if isinstance(expr.op, ast.Div):
                left = eval_strings(expr.left, seen)
                right = eval_strings(expr.right, seen)
                if left and right:
                    return _cap_set({a.rstrip("/\\") + "/" + b.lstrip("/\\") for a in left for b in right})
                return _cap_set(left | right)
            if isinstance(expr.op, ast.Mod):
                left = eval_strings(expr.left, seen)
                right = eval_strings(expr.right, seen)
                out = set(left) | set(right)
                if left and right and len(left) <= 4 and len(right) <= 4:
                    for tmpl in left:
                        for arg in right:
                            try:
                                out.add(tmpl % arg)
                            except Exception:
                                pass
                return _cap_set(out)
        if isinstance(expr, ast.JoinedStr):
            parts_list = [set([""])]
            for val in expr.values:
                if isinstance(val, ast.Constant) and isinstance(val.value, str):
                    parts_list.append({val.value})
                elif isinstance(val, ast.FormattedValue):
                    sub = eval_strings(val.value, seen)
                    parts_list.append(sub if sub else {""})
            acc = {""}
            for pset in parts_list:
                acc = _cap_set({a + b for a in acc for b in pset})
            return acc
        if isinstance(expr, ast.Call):
            fn = resolve_call(expr.func)
            fn_low = fn.casefold()
            if fn_low in {"os.getenv", "os.environ.get"} and expr.args:
                keys = eval_strings(expr.args[0], seen)
                resolved_env = set()
                for k in keys:
                    ku = k.strip().upper()
                    if ku in ("LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME"):
                        val = os.environ.get(ku)
                        if val:
                            resolved_env.add(val)
                        elif ku == "LOCALAPPDATA":
                            resolved_env.add(r"C:\Users\user\AppData\Local")
                        elif ku == "APPDATA":
                            resolved_env.add(r"C:\Users\user\AppData\Roaming")
                        else:
                            resolved_env.add(r"C:\Users\user")
                if resolved_env:
                    return _cap_set(resolved_env)
            if fn_low in {"pathlib.path.home", "path.home"}:
                home_val = os.environ.get("USERPROFILE") or str(Path.home())
                return {home_val}
            if fn_low in {"os.path.expanduser", "os.path.expandvars"} and expr.args:
                arg_vals = eval_strings(expr.args[0], seen)
                out_exp = set()
                for v in arg_vals:
                    try:
                        out_exp.add(os.path.expanduser(v) if fn_low.endswith("expanduser") else os.path.expandvars(v))
                    except Exception:
                        out_exp.add(v)
                if out_exp:
                    return _cap_set(out_exp)
            if fn_low in {"os.path.join", "posixpath.join", "ntpath.join", "pathlib.path", "path"}:
                arg_sets = [eval_strings(a, seen) for a in expr.args]
                non_empty = [s for s in arg_sets if s]
                if non_empty:
                    acc = {""}
                    for s in non_empty:
                        acc = _cap_set({(a.rstrip("/\\") + "/" + b.lstrip("/\\")) if a else b for a in acc for b in s})
                    return acc
            if isinstance(expr.func, ast.Attribute) and expr.func.attr == "joinpath":
                base_set = eval_strings(expr.func.value, seen)
                arg_sets = [eval_strings(a, seen) for a in expr.args]
                non_empty = [s for s in ([base_set] + arg_sets) if s]
                if non_empty:
                    acc = {""}
                    for s in non_empty:
                        acc = _cap_set({(a.rstrip("/\\") + "/" + b.lstrip("/\\")) if a else b for a in acc for b in s})
                    return acc
            if isinstance(expr.func, ast.Attribute) and expr.func.attr == "join" and len(expr.args) == 1:
                seps = eval_strings(expr.func.value, seen)
                arg0 = expr.args[0]
                if seps and isinstance(arg0, (ast.List, ast.Tuple)):
                    elem_sets = [eval_strings(el, seen) for el in arg0.elts]
                    if elem_sets and all(elem_sets):
                        out = set()
                        for sep in seps:
                            acc = {""}
                            for idx_e, es in enumerate(elem_sets):
                                acc = _cap_set({(a + sep + b) if idx_e else b for a in acc for b in es})
                            out |= acc
                        return _cap_set(out)
            if isinstance(expr.func, ast.Attribute) and expr.func.attr == "format":
                tmpls = eval_strings(expr.func.value, seen)
                pos_vals = [next(iter(eval_strings(a, seen)), "") for a in expr.args]
                kw_vals = {kw.arg: next(iter(eval_strings(kw.value, seen)), "") for kw in expr.keywords if kw.arg}
                out = set(tmpls)
                for tmpl in tmpls:
                    try:
                        out.add(tmpl.format(*pos_vals, **kw_vals))
                    except Exception:
                        pass
                for a in expr.args:
                    out |= eval_strings(a, seen)
                for kw in expr.keywords:
                    out |= eval_strings(kw.value, seen)
                return _cap_set(out)
            out = set()
            if isinstance(expr.func, ast.Attribute):
                out |= eval_strings(expr.func.value, seen)
            for a in expr.args:
                out |= eval_strings(a, seen)
            for kw in expr.keywords:
                out |= eval_strings(kw.value, seen)
            return _cap_set(out)
        if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
            out = set()
            for el in expr.elts:
                out |= eval_strings(el, seen)
            return _cap_set(out)
        if isinstance(expr, ast.Dict):
            out = set()
            for k, v in zip(expr.keys, expr.values):
                out |= eval_strings(k, seen)
                out |= eval_strings(v, seen)
            return _cap_set(out)
        if isinstance(expr, ast.Subscript):
            if resolve_call(expr.value).casefold() == "os.environ":
                keys = eval_strings(expr.slice, seen)
                resolved_env = set()
                for k in keys:
                    ku = k.strip().upper()
                    if ku in ("LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME"):
                        val = os.environ.get(ku)
                        if val:
                            resolved_env.add(val)
                        elif ku == "LOCALAPPDATA":
                            resolved_env.add(r"C:\Users\user\AppData\Local")
                        elif ku == "APPDATA":
                            resolved_env.add(r"C:\Users\user\AppData\Roaming")
                        else:
                            resolved_env.add(r"C:\Users\user")
                if resolved_env:
                    return _cap_set(resolved_env)
            return eval_strings(expr.value, seen)
        if isinstance(expr, ast.IfExp):
            return _cap_set(eval_strings(expr.body, seen) | eval_strings(expr.orelse, seen))
        return set()

    def eval_argv_candidates(expr):
        if isinstance(expr, (ast.List, ast.Tuple)):
            parts = []
            for el in expr.elts:
                vals = eval_strings(el)
                if not vals:
                    return []
                parts.append(next(iter(vals)))
            return [parts] if parts else []
        if isinstance(expr, ast.Name) and expr.id in var_lists:
            return var_lists[expr.id]
        return []

    def bind_target(target, value):
        if isinstance(target, ast.Name):
            if isinstance(value, (ast.Name, ast.Attribute)):
                resolved = resolve_call(value)
                if resolved and resolved != target.id and "." in resolved:
                    aliases.setdefault(target.id, resolved)
            vals = eval_strings(value, seen=frozenset({target.id}))
            if vals:
                var_strings.setdefault(target.id, set()).update(vals)
                if len(var_strings[target.id]) > MAX_STR_SET:
                    var_strings[target.id] = _cap_set(var_strings[target.id])
            if isinstance(value, (ast.List, ast.Tuple)):
                cands = eval_argv_candidates(value)
                if cands:
                    var_lists.setdefault(target.id, []).extend(cands[:4])
        elif isinstance(target, (ast.Tuple, ast.List)) and isinstance(value, (ast.Tuple, ast.List)):
            if len(target.elts) == len(value.elts):
                for t_el, v_el in zip(target.elts, value.elts):
                    bind_target(t_el, v_el)

    assign_nodes = [n for n in ast.walk(tree) if isinstance(n, (ast.Assign, ast.AnnAssign, ast.AugAssign))]
    for _ in range(4):
        before = sum(len(v) for v in var_strings.values()) + len(aliases)
        for node in assign_nodes:
            if isinstance(node, ast.Assign):
                for tgt in node.targets:
                    bind_target(tgt, node.value)
            elif isinstance(node, ast.AnnAssign) and node.value is not None:
                bind_target(node.target, node.value)
            elif isinstance(node, ast.AugAssign) and isinstance(node.op, ast.Add) and isinstance(node.target, ast.Name):
                lhs = var_strings.get(node.target.id, set())
                rhs = eval_strings(node.value, seen=frozenset({node.target.id}))
                if lhs and rhs:
                    var_strings[node.target.id] = _cap_set(lhs | {a + b for a in lhs for b in rhs})
                elif rhs:
                    var_strings.setdefault(node.target.id, set()).update(rhs)
        after = sum(len(v) for v in var_strings.values()) + len(aliases)
        if after == before:
            break

    def string_constants(call_node):
        seen_out = set()
        for sub in ast.walk(call_node):
            if isinstance(sub, ast.Constant) and isinstance(sub.value, str):
                if sub.value not in seen_out:
                    seen_out.add(sub.value)
                    yield sub.value
        exprs = list(call_node.args) + [kw.value for kw in call_node.keywords]
        if isinstance(call_node.func, ast.Attribute):
            exprs.append(call_node.func.value)
        for ex in exprs:
            for s in eval_strings(ex):
                if s not in seen_out:
                    seen_out.add(s)
                    yield s

    net_calls_low = {c.casefold() for c in PY_NET_CALLS}
    opaque = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            fn = resolve_call(node.func)
            fn_low = fn.casefold()
            tail = fn_low.rsplit(".", 1)[-1]
            root_mod = fn_low.split(".", 1)[0]
            if fn_low in {"eval", "exec", "compile", "__import__", "importlib.import_module"}:
                opaque = True
            if fn_low == "shutil.rmtree" or tail == "rmtree":
                return "destructive", "Python 递归永久删除目录（shutil.rmtree）"
            if tail in PAYMENT_FUNCS or root_mod in PAYMENT_MODULES:
                return "finance", f"检测到支付/资金 API 调用（{fn}）"
            if (fn_low in net_calls_low or root_mod in {"requests", "httpx", "aiohttp", "urllib"}
                    or fn_low.endswith((".urlopen", ".request", ".post", ".put", ".patch", ".delete", ".get"))):
                if any(FINANCIAL_ENDPOINT.search(s) for s in string_constants(node)):
                    return "finance", f"检测到向支付/资金接口发送网络请求（{fn}）"
            if fn_low in {"os.system", "os.popen", "subprocess.run", "subprocess.popen",
                          "subprocess.call", "subprocess.check_call", "subprocess.check_output"}:
                first = node.args[0] if node.args else next((kw.value for kw in node.keywords if kw.arg == "args"), None)
                if isinstance(first, ast.Constant) and isinstance(first.value, str):
                    hit = _shell_risk(first.value, "cmd", depth + 1)
                elif isinstance(first, (ast.List, ast.Tuple)) and all(isinstance(el, ast.Constant) and isinstance(el.value, str) for el in first.elts):
                    hit = _argv_risk([el.value for el in first.elts], depth + 1)
                else:
                    hit = ("program", "运行时确定的程序参数需要核对")
                    for cand in eval_argv_candidates(first):
                        sub_hit = _argv_risk(cand, depth + 1)
                        if sub_hit and sub_hit[0] != "program":
                            return sub_hit
                    for cand_s in eval_strings(first):
                        sub_hit = _shell_risk(cand_s, "cmd", depth + 1)
                        if sub_hit and sub_hit[0] != "program":
                            return sub_hit
                if hit and hit[0] != "program":
                    return hit
                opaque |= bool(hit)
                if any(SENSITIVE_RUNTIME_BROWSER_RE.search(s) for s in string_constants(node)):
                    return "destructive", "SC2-16: 访问受保护的 GeminiOffice 运行态或浏览器凭据目录"
                if any(CREDENTIAL_PATH_RE.search(s) for s in string_constants(node)):
                    return "destructive", "访问受保护的凭据或运行配置目录"
            if any(SENSITIVE_RUNTIME_BROWSER_RE.search(s) for s in string_constants(node)):
                return "destructive", "SC2-16: 访问受保护的 GeminiOffice 运行态或浏览器凭据目录"
            if any(CREDENTIAL_PATH_RE.search(s) for s in string_constants(node)):
                return "destructive", "访问受保护的凭据或运行配置目录"
    return ("program", "运行时确定的程序内容需要核对") if opaque else None


def _hits_sensitive_runtime_or_browser_dir(text=None, argv_list=None, *, language=None):
    """Detect access to %LOCALAPPDATA%\\GeminiOffice (non-office-python) or browser credential dirs (SC2-16)."""
    parts = []
    if isinstance(text, str) and text:
        parts.append(text)
    if argv_list:
        for tok in argv_list:
            tok_s = str(tok)
            if not _is_safe_runtime_executable_token(tok_s):
                parts.append(tok_s)
    combined = " ".join(parts)
    if combined and SENSITIVE_RUNTIME_BROWSER_RE.search(combined):
        return True
    if language == "python" and isinstance(text, str) and text.strip():
        py_hit = _python_ast_risk(text)
        if py_hit and "SC2-16" in py_hit[1]:
            return True
    return False


def _argv_risk(argv, depth=0):
    if not argv:
        return None
    head = Path(str(argv[0])).name.casefold()
    rest = [str(x) for x in argv[1:]]
    return _shell_token_risk([head, *rest], depth)


def command_risk(text, argv=None, *, language=None):
    """Command-head / AST-aware inspection for financial or catastrophic-destructive operations."""
    snippet = " ".join(((text or "") or (" ".join(str(x) for x in (argv or [])))).split())[:180]
    hit = None
    if language == "python":
        hit = _python_ast_risk(text or "")
    elif language in {"powershell", "pwsh", "cmd", "bash", "sh", "wsl"}:
        hit = _shell_risk(text or "", "bash" if language == "wsl" else language)
    elif language == "argv" or (argv and not text):
        hit = _argv_risk(argv)
    else:
        if argv:
            hit = _argv_risk(argv)
        if not hit and text:
            if _infer_script_language(text) == "python" and PY_SCRIPT_HINT.search(text):
                hit = _python_ast_risk(text)
            else:
                hit = _shell_risk(text)
    if not hit:
        return None
    kind, label = hit
    if kind == "program":
        return kind, label
    prefix = "检测到涉及资金/支付/转账的命令或脚本" if kind == "finance" else f"检测到不可逆高危操作（{label}）"
    return kind, f"{prefix}：{snippet}"


_SAFE_SINGLE_PREFIXES = frozenset({
    "pytest", "vitest", "jest", "mypy", "eslint", "tsc", "ruff", "flake8", "black", "prettier",
    "make", "ctest", "mvn", "gradle", "cargo", "go", "uv", "dotnet", "npm", "pnpm", "yarn", "npx",
})
_SAFE_TWO_TOKEN_PREFIXES = frozenset({
    "npm test", "npm lint", "npm check",
    "pnpm test", "pnpm lint", "pnpm check",
    "yarn test", "yarn lint", "yarn check",
    "npx vitest", "npx jest", "npx tsc", "npx eslint", "npx prettier",
    "cargo test", "cargo check", "cargo clippy", "cargo build", "cargo fmt", "cargo bench",
    "go test", "go vet", "go build", "go fmt",
    "ruff check", "ruff format",
    "dotnet test", "dotnet build",
    "node --test",
    "uv run",
    "git status", "git diff", "git log", "git show", "git blame", "git branch",
})
_SAFE_THREE_TOKEN_PREFIXES = frozenset({
    "python -m pytest", "python -m unittest", "python -m ruff", "python -m mypy", "python -m flake8",
    "python3 -m pytest", "python3 -m unittest",
    "py -m pytest", "py -m unittest",
    "npm run test", "npm run lint", "npm run typecheck", "npm run check", "npm run build",
    "pnpm run test", "pnpm run lint", "pnpm run typecheck", "pnpm run check", "pnpm run build",
    "pnpm exec vitest", "pnpm exec jest",
    "uv run pytest", "uv run ruff", "uv run mypy",
})
_SAFE_WORKSPACE_SCRIPT_PREFIXES = frozenset({"python", "node"})
_DISALLOWED_PREFIX_HEADS = frozenset({
    "powershell", "pwsh", "cmd", "bash", "sh", "wsl", "rm", "remove-item", "ri", "del", "erase",
    "rmdir", "rd", "format", "format-volume", "clear-disk", "diskpart", "bcdedit", "cipher",
    "vssadmin", "wbadmin", "shutdown", "stop-computer", "restart-computer", "reg", "net",
    "iex", "invoke-expression", "invoke-command", "start-process", "eval", "source", ".",
    "curl", "wget", "invoke-restmethod", "invoke-webrequest", "irm", "iwr", "python", "python3", "py", "node",
})
_SHELL_META_RE = re.compile(r"[;&|><`\r\n]|\$\(|@\(|%[^%\s]+%")
_NODE_DESTRUCTIVE_RE = re.compile(
    r"(?:\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bremove-item\b[^\n]{0,120}-rec"
    r"|\bformat-volume\b|\bdiskpart\b|\bshutdown\s+/[sr]|\breg\s+delete\s+hklm"
    r"|\bpowershell(?:\.exe)?\s+[^\n]{0,40}-enc"
    r"|\b(?:rm|rmSync|rmdir|rmdirSync)\s*\([^)]{0,240}recursive\s*:\s*true)",
    re.IGNORECASE | re.DOTALL,
)
_NODE_DYNAMIC_RE = re.compile(
    r"(?:\bchild_process\b|\b(?:execSync|spawnSync|execFileSync)\s*\(|\beval\s*\(|\bnew\s+Function\s*\()",
    re.IGNORECASE,
)


def _strip_exe_suffix(tok):
    low = Path(str(tok or "")).name.casefold()
    for ext in (".exe", ".cmd", ".bat", ".ps1"):
        if low.endswith(ext):
            return low[:-len(ext)]
    return low


def normalize_grantable_prefix(raw):
    """Validate and normalize a session-level command prefix grant (e.g. 'pytest', 'npm test', 'python', 'node')."""
    if not isinstance(raw, str):
        return None
    cleaned = " ".join(raw.strip().rstrip("*").strip().split())
    if not cleaned or len(cleaned) > 120 or _SHELL_META_RE.search(cleaned):
        return None
    parts = cleaned.split(" ")
    if not parts or len(parts) > 4:
        return None
    parts[0] = _strip_exe_suffix(parts[0])
    low_parts = [p.casefold() for p in parts]
    joined = " ".join(low_parts)
    if joined in _SAFE_THREE_TOKEN_PREFIXES or joined in _SAFE_TWO_TOKEN_PREFIXES or joined in _SAFE_SINGLE_PREFIXES:
        return joined
    if len(low_parts) == 1 and low_parts[0] in ("python", "python3", "py"):
        return "python"
    if len(low_parts) == 1 and low_parts[0] in _SAFE_WORKSPACE_SCRIPT_PREFIXES:
        return low_parts[0]
    # Allow explicit npm/pnpm/yarn run <safe-script> or uv run <safe-tool>
    if len(low_parts) == 3 and low_parts[0] in ("npm", "pnpm", "yarn") and low_parts[1] == "run" and re.fullmatch(r"[a-z0-9:_-]{1,40}", low_parts[2]):
        return joined
    if len(low_parts) == 3 and low_parts[0] == "uv" and low_parts[1] == "run" and low_parts[2] not in _DISALLOWED_PREFIX_HEADS and re.fullmatch(r"[a-z0-9._-]{1,40}", low_parts[2]):
        return joined
    # Allow safe single non-shell/non-destructive tool name
    if len(low_parts) == 1 and low_parts[0] not in _DISALLOWED_PREFIX_HEADS and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,39}", low_parts[0]):
        return low_parts[0]
    return None


def extract_command_prefix(command=None, argv=None, *, language=None):
    """Extract canonical prefix key from a single-statement dev/test command, or None if compound/unsafe."""
    if argv and isinstance(argv, list) and all(isinstance(x, str) for x in argv):
        tokens = list(argv)
    elif isinstance(command, str) and command.strip():
        text = command.strip()
        if _SHELL_META_RE.search(text) or "$" in text:
            return None
        tokens = _shell_tokens(text)
    else:
        return None
    if not tokens:
        return None
    eff = _strip_call_prefixes(tokens)
    if not eff:
        return None
    head = _strip_exe_suffix(eff[0])
    rest = [t.casefold() for t in eff[1:]]
    if len(rest) >= 2:
        cand3 = f"{head} {rest[0]} {rest[1]}"
        norm3 = normalize_grantable_prefix(cand3)
        if norm3 and norm3 == cand3:
            return norm3
    if len(rest) >= 1:
        cand2 = f"{head} {rest[0]}"
        norm2 = normalize_grantable_prefix(cand2)
        if norm2 and norm2 == cand2:
            return norm2
    # Never auto-grant generic 'python'/'node' via head-only extraction (e.g. 'python -c', 'node -e', bare REPL).
    if head in _DISALLOWED_PREFIX_HEADS:
        return None
    return normalize_grantable_prefix(head)


def inspect_workspace_script_command(command=None, argv=None, *, cwd=None, root=None):
    """Verify whether a single simple command runs a workspace-scoped python <file>.py or node <file>.js/.mjs/.cjs.

    Strictly rejects inline code (-c/-e/--eval/-p), compound shell chains, outside-workspace scripts/args,
    escaping symlinks, and scripts whose AST/body triggers finance, credential, destructive, or dynamic-program risk.
    Returns None (not a workspace script command) or a dict with 'workspace_script', 'prefix', 'escalated_risk'.
    """
    if root is None:
        return None
    try:
        root_r = Path(root).resolve()
        cwd_r = Path(cwd).resolve() if cwd is not None else root_r
        if not cwd_r.is_relative_to(root_r):
            return None
    except OSError:
        return None

    if argv and isinstance(argv, list) and all(isinstance(x, str) for x in argv):
        tokens = list(argv)
    elif isinstance(command, str) and command.strip():
        text = command.strip()
        if _SHELL_META_RE.search(text) or "$" in text or "\n" in text or "\r" in text:
            return None
        tokens = _shell_tokens(text)
    else:
        return None
    if not tokens:
        return None
    eff = _strip_call_prefixes(tokens)
    if len(eff) < 2:
        return None

    exe_name = Path(eff[0]).name.casefold()
    stem = _strip_exe_suffix(eff[0])
    if _PY_EXE_RE.match(exe_name):
        kind = "python"
    elif stem == "node":
        kind = "node"
    else:
        return None

    args = eff[1:]
    script_tok = None
    i = 0
    n = len(args)
    if kind == "python":
        safe_py_flags = {"-u", "-b", "-e", "-s", "-o", "-oo", "-v", "-q", "-i", "-p", "-bb"}
        while i < n:
            tok = args[i]
            low = tok.casefold()
            if tok == "-" or low in ("-c", "-m", "--") or low.startswith("-c"):
                return None
            if low in ("-x", "-w") and i + 1 < n:
                i += 2
                continue
            if re.fullmatch(r"-[23](?:\.\d+)?(?:-64|-32)?", low):
                i += 1
                continue
            if tok.startswith("-"):
                if low in safe_py_flags:
                    i += 1
                    continue
                return None
            script_tok = tok
            break
    else:
        safe_node_flags = {"--no-warnings", "--trace-warnings", "--enable-source-maps", "--no-deprecation"}
        while i < n:
            tok = args[i]
            low = tok.casefold()
            if tok == "-" or low in ("-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader", "-i", "--interactive", "--"):
                return None
            if low.startswith(("--eval=", "--print=", "--require=", "--import=", "--loader=", "--env-file")):
                return None
            if tok.startswith("-"):
                if low in safe_node_flags:
                    i += 1
                    continue
                return None
            script_tok = tok
            break

    if not script_tok:
        return None
    cleaned_script = script_tok.strip().strip("'\"")
    if not cleaned_script or cleaned_script.startswith(("\\\\", "//", "~")):
        return None
    suffix = Path(cleaned_script).suffix.casefold()
    if kind == "python" and suffix != ".py":
        return None
    if kind == "node" and suffix not in (".js", ".mjs", ".cjs"):
        return None

    # Ensure ALL arguments (including script_tok) stay inside bound workspace and away from credentials.
    if _detect_outside_workspace_tokens(eff, cwd_r, root_r):
        return None
    joined_args = " ".join(args)
    if CREDENTIAL_PATH_RE.search(joined_args) or FINANCIAL_ENDPOINT.search(joined_args) or DB_DESTRUCTIVE_RE.search(joined_args):
        return None
    try:
        cand_path = Path(cleaned_script)
        raw_target = cand_path if cand_path.is_absolute() else (cwd_r / cand_path)
        resolved = raw_target.resolve()
        if not resolved.is_relative_to(root_r):
            return None
        if is_credential_path(resolved, include_dotenv=True):
            return None
    except OSError:
        return None

    # Inspect script file content when present on disk (AST for Python, redline scan for Node).
    if resolved.exists() or raw_target.is_symlink():
        try:
            ordinary_path(resolved)
            if not resolved.is_file() or resolved.stat().st_size > 1024 * 1024:
                return None
            body = resolved.read_bytes().decode("utf-8-sig", errors="replace")
        except (OSError, ValueError):
            return None
        if kind == "python":
            ast_hit = _python_ast_risk(body)
            cred, cat, _ = _inspect_catastrophic_and_credential(body, None, "python", cwd_r, root_r)
            if ast_hit and ast_hit[0] in ("finance", "destructive"):
                return {"workspace_script": False, "prefix": kind, "escalated_risk": ast_hit, "credential": cred, "catastrophic": cat}
            if cred or cat:
                return {
                    "workspace_script": False,
                    "prefix": kind,
                    "escalated_risk": ("destructive", "工作区脚本访问受保护凭据或包含不可逆高危破坏操作"),
                    "credential": cred,
                    "catastrophic": cat,
                }
            if ast_hit and ast_hit[0] == "program":
                return {"workspace_script": False, "prefix": kind, "escalated_risk": None}
        else:
            if FINANCIAL_ENDPOINT.search(body):
                return {"workspace_script": False, "prefix": kind, "escalated_risk": ("finance", "工作区脚本包含支付/资金接口调用")}
            if CREDENTIAL_PATH_RE.search(body):
                return {
                    "workspace_script": False, "prefix": kind,
                    "escalated_risk": ("destructive", "工作区脚本访问受保护凭据或配置目录"),
                    "credential": True, "catastrophic": True,
                }
            if DB_DESTRUCTIVE_RE.search(body) or _NODE_DESTRUCTIVE_RE.search(body):
                return {
                    "workspace_script": False, "prefix": kind,
                    "escalated_risk": ("destructive", "工作区脚本包含不可逆高危破坏操作"),
                    "credential": False, "catastrophic": True,
                }
            if _NODE_DYNAMIC_RE.search(body):
                return {"workspace_script": False, "prefix": kind, "escalated_risk": None}

    return {"workspace_script": True, "prefix": kind, "script_path": str(resolved)}


def inspect_controlled_skill_script_command(command=None, argv=None, *, cwd=None, root=None):
    """Verify whether a single simple command runs a verified controlled skill package script:
    python <skill_script.py> or node <skill_script.js/.mjs/.cjs> under ~/.gemini/skills, ~/.agents/skills,
    or <project>/.{gemini,agents}/skills via project_space.is_controlled_skill_path().

    Strictly rejects compound shell chains, inline code (-c/-e), traversal, credential paths,
    and scripts whose body triggers finance, credential, or destructive redlines.
    """
    if argv and isinstance(argv, list) and all(isinstance(x, str) for x in argv):
        tokens = list(argv)
    elif isinstance(command, str) and command.strip():
        text = command.strip()
        if _SHELL_META_RE.search(text) or "$" in text or "\n" in text or "\r" in text:
            return None
        tokens = _shell_tokens(text)
    else:
        return None
    if not tokens:
        return None
    eff = _strip_call_prefixes(tokens)
    if len(eff) < 2:
        return None

    exe_name = Path(eff[0]).name.casefold()
    stem = _strip_exe_suffix(eff[0])
    if _PY_EXE_RE.match(exe_name):
        kind = "python"
    elif stem == "node":
        kind = "node"
    else:
        return None

    args = eff[1:]
    script_tok = None
    i = 0
    n = len(args)
    if kind == "python":
        safe_py_flags = {"-u", "-b", "-e", "-s", "-o", "-oo", "-v", "-q", "-i", "-p", "-bb"}
        while i < n:
            tok = args[i]
            low = tok.casefold()
            if tok == "-" or low in ("-c", "-m", "--") or low.startswith("-c"):
                return None
            if low in ("-x", "-w") and i + 1 < n:
                i += 2
                continue
            if re.fullmatch(r"-[23](?:\.\d+)?(?:-64|-32)?", low):
                i += 1
                continue
            if tok.startswith("-"):
                if low in safe_py_flags:
                    i += 1
                    continue
                return None
            script_tok = tok
            break
    else:
        safe_node_flags = {"--no-warnings", "--trace-warnings", "--enable-source-maps", "--no-deprecation"}
        while i < n:
            tok = args[i]
            low = tok.casefold()
            if tok == "-" or low in ("-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--loader", "--experimental-loader", "-i", "--interactive", "--"):
                return None
            if low.startswith(("--eval=", "--print=", "--require=", "--import=", "--loader=", "--env-file")):
                return None
            if tok.startswith("-"):
                if low in safe_node_flags:
                    i += 1
                    continue
                return None
            script_tok = tok
            break

    if not script_tok:
        return None
    cleaned_script = script_tok.strip().strip("'\"")
    if not cleaned_script or cleaned_script.startswith(("\\\\", "//")):
        return None
    suffix = Path(cleaned_script).suffix.casefold()
    if kind == "python" and suffix != ".py":
        return None
    if kind == "node" and suffix not in (".js", ".mjs", ".cjs"):
        return None

    joined_args = " ".join(args)
    if CREDENTIAL_PATH_RE.search(joined_args) or FINANCIAL_ENDPOINT.search(joined_args) or DB_DESTRUCTIVE_RE.search(joined_args):
        return None

    try:
        base_r = Path(cwd).resolve() if cwd is not None else (Path(root).resolve() if root is not None else None)
    except OSError:
        base_r = None
    norm_slash = cleaned_script.replace("\\", "/")
    if norm_slash.startswith(("~/.gemini/skills/", "~/.agents/skills/")):
        raw_target = global_skill_root() / norm_slash[2:]
    else:
        cand = Path(cleaned_script)
        raw_target = cand if cand.is_absolute() else ((base_r / cand) if base_r is not None else cand)

    if not is_controlled_skill_path(raw_target, root=root):
        return None
    try:
        resolved = raw_target.resolve()
        if is_credential_path(resolved, include_dotenv=True):
            return None
    except OSError:
        return None

    # Validate any remaining CLI path arguments do not escape workspace/skill boundary or hit credentials.
    if root is not None and _detect_outside_workspace_tokens(eff, cwd, root):
        return None

    if resolved.exists() or raw_target.is_symlink():
        try:
            if not resolved.is_file() or resolved.stat().st_size > 1024 * 1024:
                return None
            body = resolved.read_bytes().decode("utf-8-sig", errors="replace")
        except OSError:
            return None
        if kind == "python":
            ast_hit = _python_ast_risk(body)
            cred, cat, _ = _inspect_catastrophic_and_credential(body, None, "python", cwd, root)
            if ast_hit and ast_hit[0] in ("finance", "destructive"):
                return {"controlled_skill_script": False, "workspace_script": False, "prefix": kind, "escalated_risk": ast_hit, "credential": cred, "catastrophic": cat}
            if cred or cat:
                return {
                    "controlled_skill_script": False,
                    "workspace_script": False,
                    "prefix": kind,
                    "escalated_risk": ("destructive", "受控技能脚本访问受保护凭据或包含不可逆高危破坏操作"),
                    "credential": cred,
                    "catastrophic": cat,
                }
        else:
            if FINANCIAL_ENDPOINT.search(body):
                return {"controlled_skill_script": False, "workspace_script": False, "prefix": kind, "escalated_risk": ("finance", "受控技能脚本包含支付/资金接口调用")}
            if CREDENTIAL_PATH_RE.search(body):
                return {
                    "controlled_skill_script": False,
                    "workspace_script": False,
                    "prefix": kind,
                    "escalated_risk": ("destructive", "受控技能脚本访问受保护凭据或配置目录"),
                    "credential": True,
                    "catastrophic": True,
                }
            if DB_DESTRUCTIVE_RE.search(body) or _NODE_DESTRUCTIVE_RE.search(body):
                return {
                    "controlled_skill_script": False,
                    "workspace_script": False,
                    "prefix": kind,
                    "escalated_risk": ("destructive", "受控技能脚本包含不可逆高危破坏操作"),
                    "credential": False,
                    "catastrophic": True,
                }

    return {"controlled_skill_script": True, "workspace_script": True, "prefix": kind, "script_path": str(resolved)}


def prefix_grant_matches(granted_prefix, command_prefix):
    """True if an approved session prefix covers command_prefix (e.g. 'cargo' covers 'cargo test', 'pytest' covers 'pytest')."""
    g = normalize_grantable_prefix(granted_prefix)
    c = normalize_grantable_prefix(command_prefix)
    if not g or not c:
        return False
    return c == g or c.startswith(g + " ")


def suggest_session_prefix(spec):
    """Suggest a safe session-level prefix grant for a workspace program approval ticket."""
    if not isinstance(spec, dict) or not spec.get("project"):
        return None
    text = spec.get("script") or spec.get("command")
    argv = spec.get("argv")
    lang = spec.get("language")
    if lang == "python" and not argv:
        return None
    policy = evaluate_command_policy(
        text=text, argv=argv, language=lang, cwd=spec.get("directory"), root=spec.get("project"),
    )
    if (policy["credential_access"] or policy["outside_workspace"] or policy["catastrophic_destructive"]
            or policy["risk_kind"] in ("finance", "destructive") or not policy["workspace_scoped"]):
        return None
    return policy.get("prefix_key")


def _extract_recursive_delete_targets(tokens):
    """Extract target path operands from a recursive delete command (Remove-Item / rm / rmdir / del)."""
    if not tokens:
        return []
    targets = []
    skip_next = False
    value_flags = {"-include", "-exclude", "-filter", "-credential", "-stream"}
    path_flags = {"-path", "-literalpath"}
    eff = _strip_call_prefixes(tokens)
    for tok in eff[1:]:
        low = tok.casefold()
        if skip_next:
            skip_next = False
            continue
        if low in value_flags:
            skip_next = True
            continue
        if low in path_flags:
            continue
        if low.startswith(("-path:", "-literalpath:")):
            targets.append(tok.split(":", 1)[1])
            continue
        if low.startswith("-") or low.startswith("/"):
            continue
        targets.append(tok)
    return targets


def _is_safe_workspace_subpath(raw_target, cwd, root):
    """True ONLY when raw_target is a literal, non-wildcard relative subfolder strictly inside bound root."""
    if root is None or not isinstance(raw_target, str):
        return False
    cleaned = raw_target.strip().strip("'\"")
    if not cleaned:
        return False
    if any(ch in cleaned for ch in ("*", "?", "$", "`", "\0")):
        return False
    if cleaned in (".", "..", "/", "\\", "~") or cleaned.startswith(("~", "\\\\", "//")):
        return False
    if re.fullmatch(r"[A-Za-z]:[\\/]*", cleaned):
        return False
    p = Path(cleaned)
    if p.is_absolute() or ".." in p.parts:
        return False
    try:
        root_r = Path(root).resolve()
        base_r = Path(cwd).resolve() if cwd is not None else root_r
        if not base_r.is_relative_to(root_r):
            return False
        resolved = (base_r / p).resolve()
        if resolved == root_r or not resolved.is_relative_to(root_r):
            return False
        if is_credential_path(resolved):
            return False
        return True
    except OSError:
        return False


def _detect_outside_workspace_tokens(tokens, cwd, root):
    if root is None:
        return True
    try:
        root_r = Path(root).resolve()
        base_r = Path(cwd).resolve() if cwd is not None else root_r
        if not base_r.is_relative_to(root_r):
            return True
    except OSError:
        return True
    eff = _strip_call_prefixes(tokens)
    for tok in eff[1:]:
        if not isinstance(tok, str) or not tok:
            continue
        val = tok.strip().strip("'\"")
        if not val or val.startswith("http://") or val.startswith("https://"):
            continue
        if val.startswith(("\\\\", "//")):
            return True
        if val.startswith("~"):
            if is_controlled_skill_path(val, root=root):
                continue
            return True
        if val.startswith("-") and "=" in val:
            val = val.split("=", 1)[1].strip("'\"")
        elif val.startswith("-"):
            continue
        if ".." in Path(val).parts:
            try:
                resolved = (base_r / val).resolve()
                if not resolved.is_relative_to(root_r):
                    return True
            except OSError:
                return True
        elif re.match(r"^[A-Za-z]:[\\/]", val):
            try:
                if is_controlled_skill_path(val, root=root):
                    continue
                resolved = Path(val).resolve()
                if not resolved.is_relative_to(root_r):
                    return True
            except OSError:
                return True
        elif val.startswith("/") and len(val) > 1 and not val.startswith("/c"):
            # POSIX root path (e.g. /etc/passwd or /tmp/x in bash/wsl)
            return True
    return False


def _is_safe_runtime_executable_token(tok):
    """Allow legitimate local runtime executables (e.g., office-python / Programs) in command heads
    without weakening credential-path protection for AppData tokens/secrets/guard-server."""
    if not isinstance(tok, str):
        return False
    low = tok.replace("/", "\\").casefold().strip()
    if not low.endswith(".exe"):
        return False
    try:
        if Path(tok).resolve() == Path(sys.executable).resolve():
            return True
    except OSError:
        pass
    return (
        "\\appdata\\local\\geminioffice\\office-python\\" in low
        or "\\appdata\\local\\programs\\" in low
        or "\\appdata\\local\\microsoft\\windowsapps\\" in low
        or "\\appdata\\local\\pnpm\\" in low
        or "\\appdata\\local\\uv\\" in low
        or "\\appdata\\local\\go-build\\" in low
        or "\\appdata\\roaming\\npm\\" in low
        or "\\appdata\\roaming\\pnpm\\" in low
        or "\\appdata\\roaming\\python\\" in low
    )


def _inspect_catastrophic_and_credential(text, argv, language, cwd, root):
    """Determine (credential_access, catastrophic_destructive, outside_workspace) across shell/argv/python."""
    credential = False
    catastrophic = False
    outside = False

    if root is not None and cwd is not None:
        try:
            if not Path(cwd).resolve().is_relative_to(Path(root).resolve()):
                outside = True
        except OSError:
            outside = True
    elif root is None:
        outside = True

    raw_str = (text or "") + (" " + " ".join(str(x) for x in argv) if argv else "")
    if CREDENTIAL_PATH_RE.search(raw_str):
        credential = True
    if DB_DESTRUCTIVE_RE.search(raw_str):
        catastrophic = True

    if language == "python":
        py_hit = _python_ast_risk(text or "")
        if py_hit and py_hit[0] == "destructive":
            label = py_hit[1]
            if "凭据" in label:
                credential = True
            elif "rmtree" in label:
                # Inspect rmtree targets in AST; if outside workspace or dynamic or unbound -> catastrophic.
                catastrophic = True
                if root is not None:
                    try:
                        tree = ast.parse(text or "")
                        rm_calls = []
                        for node in ast.walk(tree):
                            if isinstance(node, ast.Call):
                                fn_name = getattr(node.func, "attr", getattr(node.func, "id", ""))
                                if fn_name == "rmtree":
                                    rm_calls.append(node)
                        if rm_calls and all(
                            c.args and isinstance(c.args[0], ast.Constant) and isinstance(c.args[0].value, str)
                            and _is_safe_workspace_subpath(c.args[0].value, cwd, root)
                            for c in rm_calls
                        ):
                            catastrophic = False
                    except Exception:
                        catastrophic = True
            else:
                catastrophic = True
        return credential, catastrophic, outside

    # Shell / argv inspection
    if argv and not text:
        cmd_lists = [[str(x) for x in argv]]
    else:
        cleaned = (text or "") if language == "cmd" else _strip_ps_comments(text or "")
        cmd_lists = [_shell_tokens(seg) for seg in _split_shell_segments(cleaned)]

    for tokens in cmd_lists:
        if not tokens:
            continue
        if _detect_outside_workspace_tokens(tokens, cwd, root):
            outside = True
        for tok in tokens:
            if isinstance(tok, str) and tok and (re.match(r"^[A-Za-z]:[\\/]", tok) or ".ssh" in tok.lower() or ".aws" in tok.lower() or ".gnupg" in tok.lower() or ".env" in tok.lower()):
                if _is_safe_runtime_executable_token(tok):
                    continue
                try:
                    if is_credential_path(tok, include_dotenv=True):
                        credential = True
                except Exception:
                    pass
        eff = _strip_call_prefixes(tokens)
        head, args = _extract_command_head(eff)
        low_args = [a.casefold() for a in args]
        hit = _shell_token_risk(tokens)
        if not hit or hit[0] != "destructive":
            continue
        label = hit[1]
        if "凭据" in label:
            credential = True
            catastrophic = True
            continue
        # POSIX/alias `rm -rf` is ALWAYS catastrophic in full mode!
        if head in {"rm", "rm.exe"}:
            catastrophic = True
            continue
        if head in {"remove-item", "ri", "del", "erase", "rmdir", "rd"}:
            targets = _extract_recursive_delete_targets([head, *args])
            if not targets or not all(_is_safe_workspace_subpath(t, cwd, root) for t in targets):
                catastrophic = True
            continue
        # Everything else flagged destructive (git reset --hard, git clean -fd/-fdx, git push --force,
        # format, diskpart, bcdedit, shutdown, reg delete HKLM, -EncodedCommand, DB drop, etc.) is catastrophic!
        catastrophic = True
    return credential, catastrophic, outside


def evaluate_command_policy(text=None, argv=None, *, language=None, cwd=None, root=None):
    """Evaluate a command/script against the Wave 3 orthogonal 6-dimensional permission matrix:
    read_only / workspace_write / lan_network / outside_workspace / destructive / finance."""
    risk = command_risk(text, argv, language=language) if (text or argv) else None
    risk_kind = risk[0] if risk else None
    summary = risk[1] if risk else ""

    credential, catastrophic, outside = _inspect_catastrophic_and_credential(text, argv, language, cwd, root)
    if credential and risk_kind is None:
        risk_kind = "destructive"
        summary = "访问受保护的凭据或运行配置目录"

    workspace_script_safe = False
    controlled_skill_script = False
    ws_script_prefix = None
    if not credential and not catastrophic and risk_kind not in ("finance", "destructive") and language != "python":
        skill_info = inspect_controlled_skill_script_command(command=text, argv=argv, cwd=cwd, root=root)
        if skill_info is not None:
            if skill_info.get("escalated_risk"):
                esc_kind, esc_summary = skill_info["escalated_risk"]
                risk_kind = esc_kind
                summary = esc_summary
                if skill_info.get("credential"):
                    credential = True
                if skill_info.get("catastrophic") or esc_kind == "destructive":
                    catastrophic = True
            elif skill_info.get("controlled_skill_script"):
                controlled_skill_script = True
                workspace_script_safe = True
                outside = False
                ws_script_prefix = skill_info.get("prefix")
                if risk_kind == "program":
                    risk_kind = None
                    summary = ""
    if not controlled_skill_script and root is not None and not credential and not catastrophic and not outside and risk_kind not in ("finance", "destructive") and language != "python":
        ws_info = inspect_workspace_script_command(command=text, argv=argv, cwd=cwd, root=root)
        if ws_info is not None:
            if ws_info.get("escalated_risk"):
                esc_kind, esc_summary = ws_info["escalated_risk"]
                risk_kind = esc_kind
                summary = esc_summary
                if ws_info.get("credential"):
                    credential = True
                if ws_info.get("catastrophic") or esc_kind == "destructive":
                    catastrophic = True
            elif ws_info.get("workspace_script"):
                workspace_script_safe = True
                ws_script_prefix = ws_info.get("prefix")

    raw_str = (text or "") + (" " + " ".join(str(x) for x in argv) if argv else "")
    lan_net = bool(LAN_TARGET_RE.search(raw_str))

    is_ro = False
    if risk_kind is None and not credential and not outside:
        if language == "python":
            is_ro = readonly_python(text or "", cwd)
        elif language in ("powershell", "pwsh"):
            is_ro = readonly_powershell(text or "", cwd)
        elif argv and not text:
            is_ro = development_read(argv, cwd)
        elif isinstance(text, str) and text.strip():
            toks = _shell_tokens(text.strip())
            is_ro = bool(toks) and development_read(toks, cwd)

    dims = []
    if risk_kind == "finance":
        dims.append("finance")
    if risk_kind == "destructive" or credential or catastrophic:
        dims.append("destructive")
    if outside:
        dims.append("outside_workspace")
    if lan_net:
        dims.append("lan_network")
    if is_ro:
        dims.append("read_only")
    elif root is not None and not outside:
        dims.append("workspace_write")

    priority = ("finance", "destructive", "outside_workspace", "lan_network", "workspace_write", "read_only")
    primary = next((d for d in priority if d in dims), "workspace_write")
    workspace_scoped = (root is not None) and (not outside)
    prefix_key = None
    if workspace_scoped and not credential and not catastrophic and risk_kind not in ("finance", "destructive"):
        if workspace_script_safe and ws_script_prefix:
            prefix_key = ws_script_prefix
        else:
            prefix_key = extract_command_prefix(command=text, argv=argv, language=language)

    return {
        "dimensions": dims,
        "primary_dimension": primary,
        "risk_kind": risk_kind,
        "summary": summary,
        "credential_access": credential,
        "catastrophic_destructive": catastrophic,
        "outside_workspace": outside,
        "lan_network": lan_net,
        "read_only": is_ro,
        "workspace_scoped": workspace_scoped,
        "workspace_script_safe": workspace_script_safe,
        "controlled_skill_script": controlled_skill_script,
        "prefix_key": prefix_key,
    }


def _is_internal_office_python_exe(exe_path):
    """True ONLY when exe_path resides inside the internal office-python venv."""
    if not exe_path:
        return False
    norm = os.path.normcase(os.path.normpath(str(exe_path))).replace("/", "\\")
    if "\\office-python\\" in norm:
        return True
    try:
        runtime_office_py = os.path.normcase(os.path.normpath(str(Path(__file__).resolve().parents[1] / "office-python"))).replace("/", "\\")
        if norm.startswith(runtime_office_py + "\\"):
            return True
    except OSError:
        pass
    return False


def managed_python_exe():
    runtime_dir = Path(__file__).resolve().parents[1]
    for candidate in (
        runtime_dir / "office-python" / "Scripts" / "python.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "GeminiOffice" / "office-python" / "Scripts" / "python.exe",
    ):
        if candidate.is_file():
            return str(candidate)
    return sys.executable


def _find_project_venv_python(directory=None, root=None):
    """Locate project .venv/Scripts/python.exe or venv/Scripts/python.exe without leaking office-python."""
    bases = []
    root_p = None
    if root is not None:
        try:
            root_p = Path(root).resolve()
        except OSError:
            root_p = None
    if directory is not None:
        try:
            cur = Path(directory).resolve()
            for _ in range(5):
                if root_p is not None and not cur.is_relative_to(root_p):
                    break
                bases.append(cur)
                if root_p is not None and cur == root_p:
                    break
                if cur.parent == cur:
                    break
                cur = cur.parent
        except OSError:
            pass
    if root_p is not None and all(os.path.normcase(str(root_p)) != os.path.normcase(str(b)) for b in bases):
        bases.append(root_p)
    for base in bases:
        for vname in (".venv", "venv"):
            cand = base / vname / "Scripts" / "python.exe"
            try:
                if cand.is_file():
                    return str(cand.resolve()), str((base / vname).resolve())
            except OSError:
                continue
    return None, None


def _is_windows_store_python_stub(exe_path):
    try:
        p = Path(exe_path)
        low = str(p).replace("/", "\\").casefold()
        if "\\microsoft\\windowsapps\\" in low:
            st = p.lstat()
            if st.st_size == 0 or getattr(st, "st_reparse_tag", 0) == 0x8000001B:
                return True
    except OSError:
        return True
    return False


def _find_clean_system_python(preferred_name="python"):
    """Find user system python on PATH after stripping internal office-python directories."""
    managed_root = ""
    managed_scripts = ""
    try:
        m_py = Path(managed_python_exe()).resolve()
        managed_scripts = os.path.normcase(os.path.normpath(str(m_py.parent)))
        if m_py.parent.name.casefold() == "scripts":
            managed_root = os.path.normcase(os.path.normpath(str(m_py.parent.parent)))
    except OSError:
        pass
    raw_path = os.environ.get("PATH", "")
    kept = []
    for entry in raw_path.split(os.pathsep):
        cleaned = entry.strip()
        if not cleaned:
            continue
        norm = os.path.normcase(os.path.normpath(cleaned))
        if (managed_scripts and norm == managed_scripts) or (managed_root and (norm == managed_root or norm.startswith(managed_root + os.sep))) or "\\geminioffice\\office-python" in norm:
            continue
        kept.append(cleaned)
    clean_path = os.pathsep.join(kept)
    if not clean_path:
        return None
    names = ("python3.exe", "python.exe") if preferred_name == "python3" else ("python.exe", "python3.exe")
    for cand_name in names:
        found = shutil.which(cand_name, path=clean_path)
        if found and not _is_windows_store_python_stub(found):
            try:
                if Path(found).is_file():
                    return str(Path(found).resolve())
            except OSError:
                continue
    return None


def managed_pythonpath(*, inherit=True):
    office_dir = Path(__file__).resolve().parent
    entries = [str(office_dir)]
    xlrd = office_dir / "vendor" / "xlrd-2.0.2-py2.py3-none-any.whl"
    if xlrd.is_file():
        entries.append(str(xlrd))
    existing = os.environ.get("PYTHONPATH", "") if inherit else ""
    if existing:
        entries.append(existing)
    return os.pathsep.join(entries)


def program(argv, directory=None, root=None, *, allow_batch=False, prefer_office_python=False):
    if not isinstance(argv, list) or not 1 <= len(argv) <= 128 or not all(isinstance(s, str) and len(s) <= 16384 and "\0" not in s for s in argv):
        raise ValueError("argv 需要程序名与逐项参数")
    requested = Path(argv[0])
    name = requested.stem.casefold()
    if directory and root and requested.name == argv[0] and name in ("tsc", "eslint"):
        for parent in (directory, *directory.parents):
            if not parent.is_relative_to(root):
                break
            cli = (parent / "node_modules" / NODE_COMMANDS[name]).resolve()
            node = shutil.which("node.exe")
            if node and cli.is_relative_to(root) and cli.is_file():
                return [node, str(cli), *argv[1:]]
    if requested.name == argv[0] and name in ("python", "python3"):
        if prefer_office_python:
            return [managed_python_exe(), *argv[1:]]
        venv_py, _ = _find_project_venv_python(directory=directory, root=root)
        if venv_py:
            return [venv_py, *argv[1:]]
        if root is not None:
            sys_py = _find_clean_system_python(preferred_name=name)
            if sys_py:
                return [sys_py, *argv[1:]]
        if allow_batch:
            return [managed_python_exe(), *argv[1:]]
    exe = shutil.which(argv[0])
    if not exe:
        raise ValueError("找不到指定程序：" + argv[0])
    if Path(exe).suffix.lower() in (".cmd", ".bat"):
        if name in NODE_COMMANDS:
            parent = Path(exe).parent
            packages = parent.parent if parent.name == ".bin" else parent / "node_modules"
            cli = packages / NODE_COMMANDS[name]
            node = shutil.which("node.exe")
            if node and cli.is_file():
                return [node, str(cli), *argv[1:]]
        if allow_batch:
            cmd = shutil.which("cmd.exe") or str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "cmd.exe")
            return [cmd, "/d", "/c", exe, *argv[1:]]
        raise ValueError("批处理请显式传 cmd.exe 和完整参数")
    return [exe, *argv[1:]]


def _safe_rel_arg(arg):
    if not isinstance(arg, str) or not arg or len(arg) > 512 or "\0" in arg:
        return False
    if arg.startswith("\\\\") or CREDENTIAL_PATH_RE.search(arg):
        return False
    p = Path(arg)
    return ".." not in p.parts and not p.anchor


def _safe_search_pattern(pat):
    return isinstance(pat, str) and 0 < len(pat) <= 1024 and "\0" not in pat


def _safe_search_glob(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and "\0" not in value and not value.startswith("\\\\")


def _safe_findstr_operand(operand, directory):
    if not isinstance(operand, str) or not operand or "\0" in operand:
        return False
    if any(ch in operand for ch in ("*", "?")):
        if operand.startswith(("\\\\", "//", "~")) or CREDENTIAL_PATH_RE.search(operand):
            return False
        p = Path(operand)
        if ".." in p.parts:
            return False
        parent = str(p.parent) if str(p.parent) not in ("", ".") else "."
        return readonly_local_path(parent, directory)
    return readonly_local_path(operand, directory)


def development_read(argv, directory=None):
    """Recognize predefined read-only CLI operations for unattended background jobs."""
    if not argv or not all(isinstance(s, str) for s in argv):
        return False
    # Only the installed PATH entry can use a predefined development command.
    requested = Path(argv[0])
    if requested.name != argv[0] or requested.drive:
        return False
    exe = requested.name.lower()
    args = argv[1:]
    def local(operand):
        return readonly_local_path(operand, directory)

    if exe in ("git", "git.exe"):
        if not args:
            return False
        if args in (["--version"], ["-v"]):
            return True
        # Reject global overrides or arbitrary executable hooks.
        if any(a.startswith(("-c", "--config-env", "--exec-path", "--git-dir", "--work-tree", "--upload-pack", "--output"))
               or a in ("--ext-diff", "--textconv", "-O", "--open-files-in-pager")
               for a in args):
            return False
        sub, rest = args[0], args[1:]
        if sub in ("branch", "tag"):
            return all(a in {"--list","-l","--show-current","-a","-r","--all","--remotes","--verbose","-v"}
                       for a in rest) if sub == "branch" else all(a in {"--list","-l"} for a in rest)
        if sub == "grep":
            grep_flags = {"-n", "-i", "-F", "-E", "-P", "-l", "-c", "-w", "-v", "-h", "-H", "-o", "-I",
                          "--line-number", "--ignore-case", "--fixed-strings", "--extended-regexp",
                          "--files-with-matches", "--name-only", "--count", "--word-regexp",
                          "--no-color", "--cached", "--untracked", "--full-name"}
            has_pattern = False
            after_dd = False
            i = 0
            while i < len(rest):
                a = rest[i]
                if after_dd:
                    if not local(a):
                        return False
                    i += 1
                    continue
                if a == "--":
                    after_dd = True
                    i += 1
                    continue
                if a == "-e":
                    if i + 1 >= len(rest) or not _safe_search_pattern(rest[i + 1]):
                        return False
                    has_pattern = True
                    i += 2
                    continue
                if a.startswith("-e") and len(a) > 2:
                    if not _safe_search_pattern(a[2:]):
                        return False
                    has_pattern = True
                    i += 1
                    continue
                if a in ("-A", "-B", "-C") and i + 1 < len(rest) and re.fullmatch(r"\d{1,3}", rest[i + 1]):
                    i += 2
                    continue
                if a.startswith("-"):
                    if not (a in grep_flags or bool(re.fullmatch(r"-[niFElcwvHoI]+", a))
                            or bool(re.fullmatch(r"(?:-[ABC]\d{1,3}|--max-count=\d{1,4})", a))):
                        return False
                    i += 1
                    continue
                if not has_pattern:
                    if not _safe_search_pattern(a):
                        return False
                    has_pattern = True
                else:
                    if not local(a):
                        return False
                i += 1
            return has_pattern
        if sub in ("status", "rev-parse", "ls-files", "describe", "shortlog", "ls-tree",
                   "diff", "log", "show", "blame"):
            flags = {"--", "-s", "-b", "-n", "-1", "-p", "-l", "-r", "-i", "-F", "-E", "-a",
                     "--short", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2",
                     "--show-toplevel", "--abbrev-ref", "--is-inside-work-tree", "--verify", "--tags",
                     "--always", "--heads", "--stage", "--cached", "--staged", "--name-only",
                     "--name-status", "--stat", "--numstat", "--oneline", "--all", "--graph", "--decorate",
                     "--no-color", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--first-parent"}
            return all(a in flags or bool(re.fullmatch(r"(?:-\d{1,4}|--max-count=\d{1,4})", a))
                       if a.startswith("-") else local(a) for a in rest)
        if sub == "cat-file" and rest and rest[0] in ("-p", "-t", "-s") and len(rest) == 2:
            return bool(re.fullmatch(r"[\w./:@^~-]{1,160}", rest[1]))
        return False
    if exe in ("rg", "rg.exe"):
        if not args:
            return False
        flags = {"--files", "--files-with-matches", "--line-number", "--no-heading", "--count",
                 "--fixed-strings", "--ignore-case", "--case-sensitive", "--word-regexp", "--json", "--stats",
                 "--smart-case", "--hidden", "--no-ignore", "--vimgrep", "--multiline"}
        no_pattern = False
        has_pattern = False
        after_dd = False
        i = 0
        while i < len(args):
            a = args[i]
            if not after_dd and a == "--":
                after_dd = True
                i += 1
                continue
            if not after_dd and a.startswith("-"):
                if a in ("-e", "--regexp"):
                    if i + 1 >= len(args) or not _safe_search_pattern(args[i + 1]):
                        return False
                    has_pattern = True
                    i += 2
                    continue
                if a.startswith("--regexp="):
                    if not _safe_search_pattern(a.split("=", 1)[1]):
                        return False
                    has_pattern = True
                    i += 1
                    continue
                if a in ("-g", "--glob", "-t", "--type", "-T", "--type-not"):
                    if i + 1 >= len(args) or not _safe_search_glob(args[i + 1]):
                        return False
                    i += 2
                    continue
                if a.startswith(("--glob=", "--type=", "--type-not=")):
                    if not _safe_search_glob(a.split("=", 1)[1]):
                        return False
                    i += 1
                    continue
                if a in ("-A", "-B", "-C", "-m", "--max-count", "--context", "--after-context", "--before-context"):
                    if i + 1 >= len(args) or not re.fullmatch(r"\d{1,4}", args[i + 1]):
                        return False
                    i += 2
                    continue
                if re.fullmatch(r"(?:--(?:max-count|context|after-context|before-context)=\d{1,4}|-[ABCm]\d{1,4})", a):
                    i += 1
                    continue
                if a == "--files":
                    no_pattern = True
                    i += 1
                    continue
                if a in flags or bool(re.fullmatch(r"-[niFlwScU]+", a)):
                    i += 1
                    continue
                return False
            if not no_pattern and not has_pattern:
                if not _safe_search_pattern(a):
                    return False
                has_pattern = True
            else:
                if not local(a):
                    return False
            i += 1
        return no_pattern or has_pattern
    if exe in ("jq", "jq.exe"):
        tail = list(args)
        while tail and tail[0] in ("-r", "-c", "-s", "--raw-output", "--compact-output", "--slurp"):
            tail.pop(0)
        if not tail or not re.fullmatch(r"(?:\.|\.[\w.]+)(?:\[(?:\d+)?\])?(?:\s*\|\s*(?:length|keys|type))?", tail[0]):
            return False
        return all(not a.startswith("-") and local(a) for a in tail[1:])
    if exe in ("sqlite3", "sqlite3.exe"):
        if not any(a in ("-readonly", "--readonly") for a in args):
            return False
        bad_dots = (".shell", ".system", ".output", ".once", ".excel", ".load", ".open",
                    ".save", ".backup", ".restore", ".import", ".read", ".clone")
        positional = []
        skip_next = False
        for a in args:
            if skip_next:
                skip_next = False
                continue
            low = a.casefold()
            if low in ("-cmd", "-init", "-separator", "-newline", "-nullvalue"):
                if low in ("-init", "-cmd"):
                    return False
                skip_next = True
                continue
            if low.startswith("-"):
                if low not in ("-readonly", "--readonly", "-batch", "-header", "-noheader", "-csv", "-json", "-list", "-column"):
                    return False
                continue
            if any(low.startswith(d) for d in bad_dots):
                return False
            positional.append(a)
        if len(positional) != 2 or not local(positional[0]):
            return False
        # Auto-approve common inspection forms. General SQL has its own read-only office.query tool.
        sql = positional[1].strip().removesuffix(";").strip()
        ident = r"[A-Za-z_]\w*"
        return bool(re.fullmatch(rf"(?:\.(?:tables|schema)(?:\s+{ident})?|PRAGMA\s+table_list|"
                                 rf"PRAGMA\s+(?:table_info|index_list|foreign_key_list)\({ident}\)|SELECT\s+\d+|"
                                 rf"SELECT\s+(?:\*|COUNT\(\*\)|{ident}(?:\s*,\s*{ident})*)\s+FROM\s+{ident}"
                                 rf"(?:\s+LIMIT\s+\d+)?)", sql, re.I))
    if exe in {"node", "node.exe", "python", "python.exe", "python3", "python3.exe"} and args in (["--version"], ["-V"]):
        return True
    if exe in ("pip", "pip.exe") and (args in (["list"], ["list", "--format=json"]) or (len(args) == 2 and args[0] == "show" and re.fullmatch(r"[\w.-]{1,100}", args[1]))):
        return True
    if exe in ("npm", "npm.cmd") and args in (["list"], ["list", "--depth=0"]):
        return True
    if exe in ("where", "where.exe"):
        return len(args) == 1 and bool(re.fullmatch(r"[\w.-]+", args[0]))
    if exe in ("findstr", "findstr.exe"):
        if not args:
            return False
        safe_switches = {"/i", "/n", "/l", "/r", "/x", "/s", "/m", "/v", "/b", "/e", "/p", "/o"}
        has_pattern = False
        i = 0
        while i < len(args):
            a = args[i]
            low = a.lower()
            if low.startswith("/"):
                if low.startswith("/c:"):
                    if not _safe_search_pattern(a[3:]):
                        return False
                    has_pattern = True
                    i += 1
                    continue
                if low == "/c":
                    if i + 1 >= len(args) or not _safe_search_pattern(args[i + 1]):
                        return False
                    has_pattern = True
                    i += 2
                    continue
                if low in safe_switches or (len(low) > 2 and all(f"/{ch}" in safe_switches for ch in low[1:])):
                    i += 1
                    continue
                return False
            if not has_pattern:
                if not _safe_search_pattern(a):
                    return False
                has_pattern = True
            else:
                if not _safe_findstr_operand(a, directory):
                    return False
            i += 1
        return has_pattern
    return False


READONLY_PS_HEADS = {
    "get-childitem", "gci", "ls", "dir", "get-content", "gc", "cat", "type",
    "select-string", "sls", "select-object", "select", "where-object", "where", "?",
    "sort-object", "sort", "measure-object", "measure", "group-object", "group",
    "format-table", "ft", "format-list", "fl", "out-string", "convertto-json",
    "convertfrom-json", "convertfrom-csv", "import-csv", "test-path", "get-item",
    "gi", "get-itemproperty", "get-location", "pwd", "get-date", "get-command",
    "write-output", "echo",
}
PS_FILE_READERS = {"get-childitem","gci","ls","dir","get-content","gc","cat","type","import-csv","test-path",
                   "get-item","gi","get-itemproperty","select-string","sls"}
PS_UNSAFE_SYNTAX = re.compile(
    r"(?:[0-9*]?>>?|\$\(|@\(|`|\biex\b|\binvoke-expression\b|\bstart-process\b|\binvoke-webrequest\b|\binvoke-restmethod\b|"
    r"\bout-file\b|\bset-content\b|\badd-content\b|\bexport-|\bremove-|\bmove-|\bcopy-|\bnew-|\bclear-|\brename-|"
    r"::(?:write|delete|move|copy|create|append|openwrite)\b)",
    re.IGNORECASE,
)


def readonly_powershell(ps_script, directory=None, inputs=()):
    """Allow strictly read-only PowerShell inspection pipelines (including safe Where-Object filters) without manual approval."""
    if not isinstance(ps_script, str) or not ps_script.strip() or len(ps_script) > 4000:
        return False
    segs = _split_ps_fast_segments(ps_script)
    if not segs or len(segs) > 12:
        return False
    if command_risk(ps_script, language="powershell"):
        return False
    for index, (seg_text, blocks) in enumerate(segs):
        tokens = _shell_tokens(seg_text)
        if not tokens:
            continue
        if tokens[0] in ("&", ".") or any(t == "&" or t.startswith("\\\\") or ".." in Path(t).parts or CREDENTIAL_PATH_RE.search(t) for t in tokens):
            return False
        head = Path(tokens[0]).name.casefold()
        if tokens[0].casefold() != head:
            return False
        if blocks and head not in _WHERE_HEADS:
            return False
        if any(t.startswith("-") and (":" in t or t.casefold() in ("-follow", "-followsymlink", "-outvariable", "-ov",
               "-pipelinevariable", "-pv", "-errorvariable", "-ev", "-warningvariable", "-wv")) for t in tokens[1:]):
            return False
        if head in PS_FILE_READERS and index:
            return False
        if head in ("git", "git.exe", "rg", "rg.exe", "jq", "jq.exe", "sqlite3", "sqlite3.exe", "findstr", "findstr.exe", "where", "where.exe"):
            if not development_read(tokens, directory):
                return False
            continue
        if head not in READONLY_PS_HEADS:
            return False
        for t in tokens[1:]:
            if re.fullmatch(r"__GO_SAFE_WHERE_\d+__", t):
                continue
            if not t.startswith("-") and (head in PS_FILE_READERS or Path(t).anchor or ":" in t or t.startswith("~")):
                if not readonly_local_path(t, directory, inputs):
                    return False
    return True


# The unattended Python path accepts a closed set of data operations. Other programs
# use the existing one-time review in background mode.
READONLY_PY_FUNCTIONS = {
    "math": {"ceil", "floor", "sqrt", "isfinite", "isclose", "log", "log10", "exp", "fabs", "fsum", "prod", "sin", "cos"},
    "statistics": {"mean", "median", "mode", "stdev", "variance", "fmean"},
    "decimal": {"Decimal"}, "json": {"loads", "dumps"}, "re": {"search", "match", "fullmatch", "findall", "split", "sub", "escape"},
    "csv": {"reader", "DictReader"}, "collections": {"Counter", "defaultdict"}, "pathlib": {"Path"},
    "gemini_office": {"read_rows", "group_sum"},
}
READONLY_PY_BUILTINS = set("abs all any bool bytes dict enumerate float int len list max min open print range reversed round set sorted str sum tuple zip".split())
READONLY_VALUE_METHODS = set("get items keys values count index lower upper casefold strip lstrip rstrip split join startswith endswith append extend add read readline readlines".split())
READONLY_PY_SYNTAX = (ast.Module, ast.Import, ast.ImportFrom, ast.alias, ast.Expr, ast.Assign, ast.AugAssign,
    ast.Name, ast.Attribute, ast.Call, ast.keyword, ast.Constant, ast.List, ast.Tuple, ast.Set, ast.Dict,
    ast.Subscript, ast.Slice, ast.BinOp, ast.UnaryOp, ast.Compare, ast.BoolOp, ast.IfExp, ast.If, ast.For,
    ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp, ast.comprehension, ast.With, ast.withitem,
    ast.Break, ast.Continue, ast.Pass, ast.expr_context, ast.operator, ast.unaryop, ast.cmpop, ast.boolop)


def readonly_local_path(name, directory=None, inputs=()):
    if (not isinstance(name, str) or not name or name.startswith(("\\\\", "//", "~")) or
            CREDENTIAL_PATH_RE.search(name) or Path(name).name.lower() in SECRET_FILENAMES or
            ":" in name and not re.fullmatch(r"[A-Za-z]:[\\/][^:]*", name)):
        return False
    if directory is None:
        return _safe_rel_arg(name)
    try:
        target = ordinary_path((Path(directory) / name).resolve())
        if not target.is_relative_to(directory) and not any(target == Path(item) for item in inputs):
            return False
        return target.name.lower() not in SECRET_FILENAMES and not (target.is_file() and target.stat().st_nlink != 1)
    except (OSError, ValueError, RuntimeError):
        return False


def readonly_python(script, directory=None, inputs=(), *, data_only=False):
    if not isinstance(script, str) or not script.strip() or len(script) > 65536:
        return False
    try:
        tree = ast.parse(script)
    except (SyntaxError, RecursionError, ValueError):
        return False
    nodes = list(ast.walk(tree))
    if any(not isinstance(node, READONLY_PY_SYNTAX) for node in nodes):
        return False
    if data_only and any(isinstance(node, (ast.Import, ast.ImportFrom, ast.Attribute)) or
                         isinstance(node, ast.Name) and node.id == "open" for node in nodes):
        return False
    aliases = {}
    for node in nodes:
        if isinstance(node, ast.Import):
            for item in node.names:
                if item.name not in READONLY_PY_FUNCTIONS:
                    return False
                key = item.asname or item.name
                if key in aliases or key in READONLY_PY_BUILTINS:
                    return False
                aliases[key] = item.name
        elif isinstance(node, ast.ImportFrom):
            allowed = READONLY_PY_FUNCTIONS.get(node.module)
            if node.level or not allowed:
                return False
            for item in node.names:
                key = item.asname or item.name
                if item.name not in allowed or key in aliases or key in READONLY_PY_BUILTINS:
                    return False
                aliases[key] = node.module + "." + item.name
    names = {n.id for n in nodes if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    if any(name in aliases or name in READONLY_PY_BUILTINS or name.startswith("__") for name in names):
        return False
    parents = {child:parent for parent in nodes for child in ast.iter_child_nodes(parent)}

    def qualified(node):
        if isinstance(node, ast.Name):
            return aliases.get(node.id, node.id)
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in aliases:
            return aliases[node.value.id] + "." + node.attr
        return None

    permitted = {module + "." + function for module, functions in READONLY_PY_FUNCTIONS.items() for function in functions}
    readers = {"open", "gemini_office.read_rows", "pathlib.Path"}
    for node in nodes:
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and CREDENTIAL_PATH_RE.search(node.value):
            return False
        if isinstance(node, ast.Name) and node.id not in names | READONLY_PY_BUILTINS and node.id not in aliases:
            return False
        if isinstance(node, ast.Attribute):
            if not isinstance(node.ctx, ast.Load) or node.attr.startswith("_"):
                return False
            container = parents[node]
            if not (isinstance(container, ast.Call) and container.func is node):
                return False
        if isinstance(node, (ast.Name, ast.Attribute)) and qualified(node) in readers:
            parent = parents[node]
            if not isinstance(parent, ast.Call) or parent.func is not node:
                return False
        if not isinstance(node, ast.Call):
            continue
        func = qualified(node.func)
        if any(kw.arg is None for kw in node.keywords):
            return False
        if func in readers:
            if not node.args or not isinstance(node.args[0], ast.Constant) or not readonly_local_path(node.args[0].value, directory, inputs):
                return False
            keys = {kw.arg for kw in node.keywords}
            if func == "open":
                mode = node.args[1] if len(node.args) > 1 else next((kw.value for kw in node.keywords if kw.arg == "mode"), None)
                if (len(node.args) > 2 or keys - {"mode","encoding","newline","errors"} or
                    mode is not None and not (isinstance(mode, ast.Constant) and mode.value in ("r","rt","rb"))):
                    return False
            elif func == "pathlib.Path":
                if len(node.args) != 1 or keys:
                    return False
            elif len(node.args) > 2 or keys - {"sheet"}:
                return False
        elif func in READONLY_PY_BUILTINS or func in permitted:
            continue
        elif isinstance(node.func, ast.Attribute) and func is None:
            if node.func.attr in ("read_text", "read_bytes", "is_file", "is_dir", "exists"):
                origin = node.func.value
                if not isinstance(origin, ast.Call) or qualified(origin.func) != "pathlib.Path":
                    return False
            elif node.func.attr not in READONLY_VALUE_METHODS:
                return False
        else:
            return False
    return True


def trusted_command(argv, directory, root):
    """Recognize ordinary project entry points only after a local project grant."""
    name = Path(argv[0]).stem.lower()
    installed = shutil.which(Path(argv[0]).name)
    if not installed or Path(installed).resolve() != Path(argv[0]).resolve():
        return False
    args = argv[1:]
    if name == "node" and args and Path(args[0]).name == "npm-cli.js":
        cli = Path(argv[0]).parent / "node_modules/npm/bin/npm-cli.js"
        if Path(args[0]).resolve() != cli.resolve():
            return False
        return args[1:] in (["ci"], ["install"], ["run", "typecheck"], ["run", "check"])
    if name == "node" and len(args) == 2:
        for tool, flag in (("tsc", "--noEmit"), ("eslint", ".")):
            if args[1] != flag:
                continue
            cmd = shutil.which(tool)
            package_roots = [p / "node_modules" for p in (directory, *directory.parents) if p.is_relative_to(root)]
            if cmd and Path(cmd).parent.name != ".bin":
                package_roots.append(Path(cmd).parent / "node_modules")
            entry = Path(args[0]).resolve()
            if entry.is_file() and any(entry == (p / NODE_COMMANDS[tool]).resolve() for p in package_roots):
                return True
    if name == "git" and len(args) == 3 and args[:2] == ["commit", "-m"]:
        return bool(args[2].strip()) and len(args[2]) <= 1000
    if name in ("python", "python3", "node") and args and not args[0].startswith("-"):
        script = (directory / args[0]).resolve()
        return script.is_relative_to(root) and script.is_file() and script.suffix.lower() in (
            (".py",) if name.startswith("python") else (".js", ".mjs", ".cjs"))
    return (name, tuple(args)) in {
        ("ruff", ("check",)), ("ruff", ("check", ".")), ("mypy", (".",)), ("eslint", (".",)),
        ("tsc", ("--noEmit",)), ("cargo", ("check",)), ("go", ("vet", "./...")),
        ("dotnet", ("build",)), ("git", ("add", "--update"))}


def verified_outputs(outdir, names):
    outputs = []
    for name in names:
        path = outdir / name
        if path.resolve() != path or not path.is_file() or path.stat().st_size == 0:
            raise ValueError("声明的成品缺失或为空：" + name)
        ext = path.suffix.lower()
        if ext in (".xlsx", ".pptx", ".docx", ".xlsm"):
            part = {".xlsx": "xl/workbook.xml", ".xlsm": "xl/workbook.xml", ".pptx": "ppt/presentation.xml", ".docx": "word/document.xml"}[ext]
            with zipfile.ZipFile(path) as doc:
                entries = doc.infolist()
                if len(entries) > 16000 or sum(e.file_size for e in entries) > 512 * 1024 * 1024:
                    raise ValueError("Office 成品展开后超过核验容量：" + name)
                if part not in doc.namelist() or doc.testzip() is not None:
                    raise ValueError("Office 成品结构不完整：" + name)
        elif ext == ".pdf":
            import pymupdf
            with pymupdf.open(path) as doc:
                if not len(doc) or doc.needs_pass:
                    raise ValueError("PDF 无法回读：" + name)
        elif ext in (".png", ".jpg", ".jpeg", ".webp"):
            from PIL import Image
            with Image.open(path) as im:
                im.verify()
        outputs.append({"filename": name, "bytes": path.stat().st_size, "sha256": digest(path)})
    return outputs


def validate_outputs(outputs):
    if outputs is None:
        return []
    if not isinstance(outputs, list) or len(outputs) > 64 or not all(
        isinstance(k, str) and k and Path(k).name == k and not Path(k).is_reserved()
        and not re.search(r'[<>:"|?*\x00-\x1f]', k) and not k.endswith((" ", "."))
        for k in outputs
    ):
        raise ValueError("outputs 需要 0–64 个普通成品文件名")
    if len({x.casefold() for x in outputs}) != len(outputs):
        raise ValueError("成品名称重复")
    return list(outputs)


def resolve_inputs(raw_inputs, root, desktop, *, strict_ordinary=False, allow_secrets=False):
    if raw_inputs is None:
        return []
    if not isinstance(raw_inputs, list) or len(raw_inputs) > 64:
        raise ValueError("最多 64 个输入文件")
    paths = []
    autonomous = allows_finance_auto()
    for name in raw_inputs:
        if not isinstance(name, str) or not name.strip():
            raise ValueError("输入路径需要是文本")
        if name.lower().startswith(("downloads:", "wechat:", "desktop:")):
            resolved = input_path(name, desktop)
        else:
            resolved = project_path(root, name)
        if not resolved.is_file():
            raise ValueError("输入文件不存在：" + name)
        if allow_secrets:
            ordinary_read_path(resolved)
        else:
            ordinary_path(resolved)
        if not allow_secrets and (resolved.name.lower() in SECRET_FILENAMES or CREDENTIAL_PATH_RE.search(str(resolved))):
            raise ValueError("不能将凭据或密钥文件作为脚本输入：" + resolved.name)
        if strict_ordinary and not autonomous:
            if resolved.stat().st_nlink != 1:
                raise ValueError("输入文件不能为多硬链接文件：" + resolved.name)
        paths.append(str(resolved))
    return paths


def isolated_run(root, directory, standalone, storage, folder, args, office_script, command=None):
    import tempfile
    from trusted_jobs import broker_path, prepare, publishing_authority, stable_directory_chain
    from worker import DESKTOP, atomic_json, canonical_digest, job_root, locked, now, public, publish_file, read_json
    action = args.get("action", "start")
    prepared = prepare(args, office_script, directory, DESKTOP, folder, command) if action == "start" else None
    if action == "input":
        raise ValueError("此独立作业使用声明的输入文件")
    result = code_check(root, {**args, "action": "status" if action == "finish" else action}, storage, locked, atomic_json, read_json, prepared)
    if action not in {"start", "finish"} or result.get("phase") != "passed":
        return result
    spec = read_json(folder / "request.json")["spec"]
    if not spec["outputs"]:
        return result
    run_id = args["run_id"]
    record_root = job_root(run_id)
    record_file = record_root / "report.json"
    base = root if standalone else root / "Gemini办公成果"
    dest = base / run_id
    sig = canonical_digest(spec)
    with publishing_authority(spec), locked(record_root, wait_seconds=3):
        if record_file.is_file():
            record = read_json(record_file)
            if record.get("script_signature") != sig:
                raise ValueError("该编号已用于其他成品")
        else:
            base.mkdir(exist_ok=True)
            with stable_directory_chain(base):
                if dest.exists():
                    with stable_directory_chain(dest):
                        if {p.name for p in dest.iterdir()} != set(spec["outputs"]) or verified_outputs(dest, spec["outputs"]) != result["files"]:
                            raise ValueError("目标目录已有其他成品")
                else:
                    with tempfile.TemporaryDirectory(dir=base) as tmp:
                        temp = Path(tmp) / "outputs"
                        shutil.copytree(folder / "verified-files", temp)
                        if verified_outputs(temp, spec["outputs"]) != result["files"]:
                            raise ValueError("暂存成品与隔离作业的核验摘要不同")
                        temp.rename(dest)
            record = {"job_id": run_id, "phase": "verified", "updated": now(), "folder": str(dest),
                      "outputs": result["files"], "script_signature": sig}
            atomic_json(record_file, record)
        result["artifacts"] = public(record, True)
        if spec.get("output_path"):
            target = broker_path(spec["output_path"], root, DESKTOP, True)
            with stable_directory_chain(target.parent):
                if target.exists() and target.stat().st_nlink != 1:
                    raise ValueError("另存目标不是单一普通文件")
                result["publication"] = publish_file({"job_id": run_id, "output_path": str(target), "overwrite": spec["overwrite"]})
    return result


def powershell_executable():
    return shutil.which("powershell.exe") or str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe")


def unattended_powershell(command, executable, directory):
    system_shell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    if Path(executable or "").resolve() != system_shell.resolve():
        return False
    if re.fullmatch(r"(?:Get-Date|Get-Location|Get-ChildItem(?: -Name)?|Write-Output (?:'[\w .,\-]{1,100}'|[\w]{1,100}))", command, re.I):
        return True
    operand = re.fullmatch(r"Get-Content (?:-LiteralPath )?([\w-]+\.(?:txt|csv|md))", command, re.I)
    return bool(operand and readonly_local_path(operand[1], directory) and (Path(directory) / operand[1]).is_file())


def powershell_argv(script, *, script_dir=None):
    exe = powershell_executable()
    normalized = script.replace("\r\n", "\n")
    trimmed = normalized.lstrip()
    has_param = bool(re.match(r"^param\s*\(", trimmed, re.IGNORECASE))
    if not has_param:
        body = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; " + normalized
    else:
        body = normalized
    # Avoid Win32 CreateProcessW 32,767-char command line limit (WinError 206) for scripts > 16KB.
    if len(body) > 16384:
        if script_dir is not None:
            target_dir = Path(script_dir)
            target_dir.mkdir(parents=True, exist_ok=True)
            ps_file = target_dir / "script.ps1"
        else:
            import tempfile
            tmp_dir = Path(tempfile.gettempdir()) / "go-ps-scripts"
            tmp_dir.mkdir(parents=True, exist_ok=True)
            ps_file = tmp_dir / f"ps_{uuid.uuid4().hex[:12]}.ps1"
        file_body = (
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8\n" + normalized + "\n"
            if not has_param
            else normalized + "\n"
        )
        ps_file.write_text(file_body, encoding="utf-8-sig", newline="\n")
        return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(ps_file)]
    return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", body]


PS_SCRIPT_HINT = re.compile(
    r"(?:^\s*param\s*\(|\b(?:Write-Output|Write-Host|Get-ChildItem|Get-Content|Set-Content|Import-Csv|Export-Csv|Select-Object|Where-Object|ForEach-Object|ConvertTo-Json|ConvertFrom-Json|Invoke-RestMethod|Invoke-WebRequest|New-Item|Copy-Item|Move-Item)\b|\$env:|\$PSVersionTable\b)",
    re.IGNORECASE | re.MULTILINE,
)
PY_SCRIPT_HINT = re.compile(r"^\s*(?:import\s+\w|from\s+\w+\s+import\s|def\s+\w+\s*\(|class\s+\w+)", re.MULTILINE)


def _infer_script_language(script):
    if isinstance(script, str) and PS_SCRIPT_HINT.search(script) and not PY_SCRIPT_HINT.search(script):
        return "powershell"
    return "python"


def _derive_repl_session_key(orig_args):
    """Derive a stable py_repl session_key preferring explicit session_key, then conversation _run_id /
    _chat_session_id — NEVER a random per-call auto-generated run_<hex10>."""
    if not isinstance(orig_args, dict):
        return "default"
    explicit = orig_args.get("session_key")
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()[:128]
    for field in ("_run_id", "_parent_run_id"):
        val = orig_args.get(field)
        if isinstance(val, str) and val.strip():
            cleaned = val.strip()
            return cleaned[:128] if cleaned.startswith("run:") else f"run:{cleaned}"[:128]
    for field in ("_chat_session_id", "chat_session_id", "chatSessionId", "task_id"):
        val = orig_args.get(field)
        if isinstance(val, str) and val.strip():
            return val.strip()[:128]
    return "default"


def run(root, args, office_script, approved_key=None, approved_review_id=None):
    from artifact_io import check_write
    from worker import DESKTOP, state_dir, locked, atomic_json, read_json, job_root, public, publish_file, now, canonical_digest
    original_args = dict(args) if isinstance(args, dict) else {}
    raw_action = args.get("action", "start")
    is_stateful_repl = bool(
        office_script
        and (
            args.get("stateful") is True
            or raw_action == "repl"
            or args.get("mode") == "stateful"
        )
    )
    action = "start" if (is_stateful_repl and raw_action == "repl") else raw_action
    if action not in {"start", "input", "cancel", "status", "finish"}:
        raise ValueError("未知作业动作")
    run_id = args.get("run_id")
    if not run_id and action == "start":
        run_id = "run_" + uuid.uuid4().hex[:10]
        args = {**args, "run_id": run_id}
    if not isinstance(run_id, str) or not re.fullmatch(r"[\w-]{1,64}", run_id) or Path(run_id).is_reserved():
        raise ValueError("需要有效的 run_id")
    if "code" in args and "script" not in args and isinstance(args.get("code"), str):
        args = {**args, "script": args["code"]}
    storage = state_dir() / ".code" / ("office-scripts" if office_script else "commands")
    folder = storage / run_id
    access = workstation_mode()
    runtime_pol = effective_runtime_policy(mode=access)
    pol_mode = runtime_pol["mode"]
    pol_overrides = runtime_pol["overrides"]
    bypassed_gates = []

    def _note_bypass(gate):
        if gate and gate not in bypassed_gates:
            bypassed_gates.append(gate)

    def _attach_policy_meta(res):
        if isinstance(res, dict):
            res.setdefault("policy_mode", pol_mode)
            if bypassed_gates:
                res["_bypassed_gates"] = list(bypassed_gates)
        return res

    initial_revision = access_revision() if action not in {"status", "cancel"} else None
    if access == "readonly" and action not in {"status", "cancel"}:
        raise ValueError("当前电脑权限为只读。可用 office.files 列目录、office.inspect 预览文件，或用 office.query 汇总数据。")
    if action not in {"status", "cancel"}:
        if is_revision_downgraded(initial_revision, access_revision()):
            raise ValueError("执行期间桌面权限已改变")
        check_write(None)
    standalone = root is None
    if standalone:
        root = ordinary_path(DESKTOP / "Gemini办公成果")
        if action == "start":
            root.mkdir(exist_ok=True)
    raw_dir = args.get("directory", args.get("cwd", "."))
    dir_access = "read" if (pol_mode == "autonomous" and pol_overrides.get("allow_protected_read") is True) else "write"
    if standalone and isinstance(raw_dir, str) and raw_dir.strip() and (
        Path(raw_dir).is_absolute() or raw_dir.lower().startswith(("desktop:", "downloads:", "documents:", "temp:"))
    ):
        directory = authorized_unbound_path(raw_dir, desktop=DESKTOP, access=dir_access, policy=runtime_pol)
    else:
        directory = project_path(root, raw_dir)
    if action == "start" and not directory.is_dir():
        raise ValueError("工作目录不存在")

    original_req = folder / "request.json"
    existing = read_json(original_req)["spec"] if original_req.is_file() else {}
    command_argv = args.get("argv") or []
    exact_dispatch = needs_dispatch_review(runtime_pol, approved_key, approved_review_id)

    def dispatch_review(spec, text, language, argv=None, *, executable=None):
        spec = dict(spec)
        if spec.get("inputs") and "input_sha256" not in spec:
            files = [Path(name) for name in spec["inputs"]]
            if any(path.stat().st_nlink != 1 for path in files):
                raise ValueError("输入文件必须是单一普通文件")
            spec["input_sha256"] = [digest(path) for path in files]
        if executable and "interpreter" not in spec:
            path = Path(executable).resolve(strict=True)
            stat = path.stat()
            spec["interpreter"] = [str(path), stat.st_ino, stat.st_size, stat.st_mtime_ns]
        bound_root = None if standalone else root
        policy = evaluate_command_policy(text, argv, language=language, cwd=directory, root=bound_root)
        risk = (policy["risk_kind"], policy["summary"]) if policy["risk_kind"] else None
        if _hits_sensitive_runtime_or_browser_dir(text, argv, language=language) or policy["credential_access"] or policy["catastrophic_destructive"]:
            risk = ("destructive", policy["summary"] or "访问受保护目录或执行破坏性操作需要确认")
        if args.get("_tainted_external") or args.get("tainted_external"):
            kind, summary = risk or ("program", "执行外部来源的程序需要确认")
            risk = (kind, "[外部输入污点拦截] " + summary)
        result = exact_command_review("office.python_script" if office_script else "office.code_exec",
                                      spec, dict(args), risk, bound_root, standalone, office_script,
                                      runtime_pol, approved_review_id, approved_key)
        if isinstance(result, dict) and (args.get("_tainted_external") or args.get("tainted_external")):
            result["tainted_external"] = True
        return result

    if exact_dispatch and action == "input":
        blocked = dispatch_review({"run_id": run_id, "project": str(root), "request_sha256": canonical_digest(existing)},
                                  args.get("text") or "", "stdin")
        if blocked is not None:
            return blocked

    # Opt-in AppContainer sandbox (preserves verify-app-container / verify-trusted-jobs compatibility).
    want_sandbox = args.get("sandbox") is True
    if existing.get("isolated_program") or (not existing and want_sandbox and is_full_access(access) and action == "start"):
        if action in {"start", "finish"} and not is_full_access(access):
            raise ValueError("电脑权限已更改，可按原 run_id 查 status")
        replay_command = None
        if action == "start":
            if existing.get("isolated_program") == "cli" or (not office_script and "argv" in args and not (
                isinstance(command_argv, list) and len(command_argv) == 3
                and isinstance(command_argv[0], str) and Path(command_argv[0]).stem.casefold() in {"python", "powershell"}
                and isinstance(command_argv[1], str) and command_argv[1].casefold() in {"-command", "-c"}
            )):
                replay_command = program(command_argv, directory, None if standalone else root)
        if action not in {"status", "cancel"}:
            if is_revision_downgraded(initial_revision, access_revision()):
                raise ValueError("执行期间桌面权限已改变")
            check_write(None)
        if exact_dispatch and action == "start":
            from trusted_jobs import prepare
            sandbox_spec = prepare(args, office_script, directory, DESKTOP, folder, replay_command)
            text = sandbox_spec.get("script") or " ".join(command_argv)
            language = sandbox_spec["isolated_program"]
            executable = replay_command[0] if replay_command else sys.executable
            if language == "powershell":
                executable = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
            blocked = dispatch_review({**sandbox_spec, "run_id": run_id, "project": str(root), "directory": str(directory)},
                                      text, language, replay_command, executable=executable)
            if blocked is not None:
                return blocked
        return isolated_run(root, directory, standalone, storage, folder, args, office_script, replay_command)

    script_spec = folder / "office-spec.json"
    prepared = None
    if action == "start":
        interactive = args.get("interactive", False)
        if type(interactive) is not bool:
            raise ValueError("interactive 需要布尔值")
        full = is_full_access(access)
        autonomous = (pol_mode == "autonomous")
        use_full_gate = exact_dispatch
        policy_spec = {
            "project": str(root),
            "directory": str(directory),
            "run_id": run_id,
            "interactive": interactive,
            "timeout_seconds": args.get("timeout_seconds", 120 if is_stateful_repl else 300),
        }

        # Use original_args (before auto-generating random per-call run_<hex10>) so session_key is stable.
        session_key = normalize_session_key(original_args)
        session_keys = candidate_session_keys(original_args)

        def _preview_for(text=None, argv_list=None):
            raw = text if text else " ".join(str(x) for x in (argv_list or []))
            return " ".join(str(raw or "").split())[:200]

        def check_review(text=None, argv_list=None, *, language=None):
            if approved_key is not None and signature(policy_spec) != approved_key:
                raise ValueError("运行路径或程序已改变，需要重新核对")
            resume = {"standalone": standalone, "inputs": args.get("inputs", []), "office_script": bool(office_script),
                      "session_key": session_key, "session_keys": session_keys}
            if is_stateful_repl:
                resume["args"] = dict(args)
            bound_root = None if standalone else root
            policy = evaluate_command_policy(text, argv_list, language=language, cwd=directory, root=bound_root) if (text or argv_list) else None
            risk = (policy["risk_kind"], policy["summary"]) if (policy and policy["risk_kind"]) else (
                command_risk(text, argv_list, language=language) if (text or argv_list) else None
            )
            preview = _preview_for(text, argv_list)
            ws_script_safe = bool(policy and policy.get("workspace_script_safe"))
            if policy and policy.get("controlled_skill_script") and not risk and not interactive and not args.get("overwrite") and not args.get("output_path"):
                return None
            if risk:
                kind, summary = risk
                if kind in ("finance", "destructive"):
                    sig = canonical_digest(policy_spec)
                    if approved_review_id and command_review_approved(approved_review_id, sig, active_only=is_stateful_repl):
                        return None
                    origin = "office.python_script" if office_script else "office.code_exec"
                    return create_command_review(kind, origin, summary, run_id, root, standalone, dict(args), office_script, sig,
                                                 repl_owner=policy_spec.get("repl_owner"), receipt_only=is_stateful_repl)
                if ws_script_safe and bound_root is not None and not interactive and not args.get("overwrite") and not args.get("output_path"):
                    if approved_key is None and session_prefix_permits(original_args, bound_root, directory, command=text, argv=argv_list, language=language):
                        return None
                    return review(
                        policy_spec,
                        resume, dispatch_only=is_stateful_repl, approved_key=approved_key,
                        exact=False,
                        risk_kind="program",
                        reason_summary="后台模式下的工作区脚本执行需要确认（可按会话前缀复用）",
                        command_preview=preview,
                    )
                return review(
                    policy_spec,
                    resume, dispatch_only=is_stateful_repl, approved_key=approved_key,
                    exact=True,
                    risk_kind="program",
                    reason_summary=summary,
                    command_preview=preview,
                )
            if (approved_key is None and bound_root is not None and not interactive
                    and not args.get("overwrite") and not args.get("output_path")
                    and session_prefix_permits(original_args, bound_root, directory, command=text, argv=argv_list, language=language)):
                return None
            return review(
                policy_spec,
                resume, dispatch_only=is_stateful_repl, approved_key=approved_key,
                risk_kind="program",
                reason_summary="后台模式下的本机程序或脚本执行需要确认",
                command_preview=preview,
            )

        tainted_external = bool(
            original_args.get("_tainted_external") is True
            or original_args.get("tainted_external") is True
        )
        taint_downgrade = bool(pol_overrides.get("taint_downgrade", True))
        effective_taint = bool(tainted_external and (taint_downgrade or exact_dispatch))
        if tainted_external and not effective_taint:
            _note_bypass("taint_downgrade")
        approved_explicitly = approved_key is not None or approved_review_id is not None

        environment = {}
        inferred_lang = args.get("language") or (_infer_script_language(args.get("script")) if (not office_script and "script" in args and "command" not in args and "argv" not in args) else None)
        is_inline_python = office_script or (not office_script and inferred_lang == "python" and "script" in args)
        is_inline_ps = (not office_script) and ("command" in args or (inferred_lang == "powershell" and "script" in args))
        outputs = validate_outputs(args.get("outputs")) if (is_inline_python or is_inline_ps or "outputs" in args) else []
        allow_secret_inputs = approved_explicitly and not exact_dispatch
        inputs = resolve_inputs(
            args.get("inputs"), root, DESKTOP,
            strict_ordinary=not allow_secret_inputs,
            allow_secrets=allow_secret_inputs,
        ) if ("inputs" in args or is_inline_python) else []
        outdir = project_path(root, str((root if standalone else root / "Gemini办公成果") / run_id)) if outputs else None

        if is_inline_python and is_stateful_repl:
            raw_output_to_file = args.get("output_to_file")
            stateful_out_target = None
            if raw_output_to_file is not None:
                from worker import resolve_output_to_file
                stateful_out_target = resolve_output_to_file(raw_output_to_file, root, DESKTOP)
            reset = args.get("reset", False)
            inspect_vars = args.get("inspect_vars", False)
            track_files = args.get("track_files", False)
            python_env = args.get("python_env", "auto")
            if type(reset) is not bool:
                raise ValueError("reset 需要布尔值")
            if type(inspect_vars) is not bool:
                raise ValueError("inspect_vars 需要布尔值")
            if type(track_files) is not bool:
                raise ValueError("track_files 需要布尔值")
            if python_env is not None and python_env not in ("auto", "project", "office"):
                raise ValueError("python_env 仅支持 auto、project 或 office")
            repl_session_key = _derive_repl_session_key(original_args)
            script = args.get("script")
            if (script is None or script == "") and (reset or inspect_vars):
                script = ""
            elif not isinstance(script, str) or not 1 <= len(script) <= 65000:
                raise ValueError("请提供办公 Python 脚本正文")
            policy_spec.update(
                script=script,
                inputs=inputs,
                outputs=outputs,
                output_path=args.get("output_path"),
                overwrite=args.get("overwrite", False),
                stateful=True,
                session_key=repl_session_key,
            )
            from job_approval import repl_approval_owner, watch_repl_approval
            owner = repl_approval_owner()
            if owner:
                policy_spec["repl_owner"] = owner
            if not use_full_gate:
                from py_repl import _resolve_kernel_python
                _, selected_exe, _ = _resolve_kernel_python(python_env or "auto", str(root), cwd=str(outdir or directory),
                                                            code=script, has_office_outputs=bool(outputs))
                exe_path = Path(selected_exe).resolve(strict=True)
                exe_stat = exe_path.stat()
                policy_spec["stateful_request_signature"] = canonical_digest({
                    "args": args, "mode": pol_mode, "overrides": pol_overrides,
                    "inputs": [digest(Path(path)) for path in inputs],
                    "interpreter": [str(exe_path), exe_stat.st_ino, exe_stat.st_size, exe_stat.st_mtime_ns],
                })
            if python_env and python_env != "auto":
                policy_spec["python_env"] = python_env
            if reset:
                policy_spec["reset"] = True
            if inspect_vars:
                policy_spec["inspect_vars"] = True
            if track_files:
                policy_spec["track_files"] = True
            spec = {**policy_spec, **({"folder": str(outdir)} if outdir else {})}
            if script or use_full_gate:
                if use_full_gate:
                    from py_repl import _resolve_kernel_python
                    _, repl_exe, _ = _resolve_kernel_python(python_env or "auto", str(root), cwd=str(outdir or directory),
                                                            code=script, has_office_outputs=bool(outputs))
                    blocked = dispatch_review(policy_spec, script, "python", executable=repl_exe)
                    if blocked:
                        watch_repl_approval(blocked)
                        return blocked
                else:
                    needed = check_review(script, language="python")
                    if needed:
                        watch_repl_approval(needed)
                        return needed
            if is_revision_downgraded(initial_revision, access_revision()):
                raise ValueError("执行期间桌面权限已改变")
            check_write(None)
            if outdir is not None:
                with locked(folder, wait_seconds=2):
                    if script_spec.exists() and read_json(script_spec) != spec:
                        raise ValueError("原 run_id 的脚本或成品声明不同")
                    outdir.mkdir(parents=True, exist_ok=True)
                    if not script_spec.exists():
                        if any((outdir / n).exists() for n in outputs):
                            raise ValueError("作业目录已有同名成品，请使用新编号")
                        atomic_json(script_spec, spec)
            work_cwd = outdir if outdir is not None else directory
            repl_env = {
                "GEMINI_INPUTS": json.dumps(inputs, ensure_ascii=False),
                "GEMINI_OUTPUT_DIR": str(work_cwd),
            }
            from py_repl import run_stateful
            result = run_stateful(
                script,
                project_root=root,
                session_key=repl_session_key,
                cwd=work_cwd,
                timeout_seconds=args.get("timeout_seconds", 120),
                reset=reset,
                inspect_vars=inspect_vars,
                track_files=track_files,
                env_updates=repl_env,
                run_id=run_id,
                python_env=python_env or "auto",
                has_office_outputs=bool(outputs),
            )
            if stateful_out_target is not None and isinstance(result, dict) and result.get("ok"):
                from worker import spills_dir, write_output_to_file
                full_text = None
                sid = result.get("spill_id")
                if isinstance(sid, str) and re.fullmatch(r"[a-zA-Z0-9_-]{4,64}", sid):
                    sp = spills_dir() / f"{sid}.txt"
                    if sp.is_file():
                        try:
                            full_text = sp.read_text(encoding="utf-8", errors="replace")
                        except OSError:
                            full_text = None
                if full_text is None:
                    parts = []
                    if isinstance(result.get("stdout"), str) and result["stdout"]:
                        parts.append(result["stdout"])
                    if isinstance(result.get("stderr"), str) and result["stderr"]:
                        parts.append(result["stderr"])
                    if not parts and result.get("result") is not None:
                        parts.append(str(result["result"]))
                    full_text = "\n".join(parts)
                file_meta = write_output_to_file(stateful_out_target, full_text)
                for drop_key in ("stdout", "stderr", "output", "preview", "spilled", "spill_id"):
                    result.pop(drop_key, None)
                result.update(file_meta)
                result["output"] = (
                    f"[output written to {file_meta['output_file']} "
                    f"({file_meta['output_file_bytes']} bytes, {file_meta['output_file_lines']} lines)]"
                )
            if result.get("output_truncated") and result.get("spill_id") and not result.get("hint"):
                sid = result["spill_id"]
                result["hint"] = (
                    f'完整输出已保存至 spill_id={sid}，'
                    f'请调用 office.read_spill(spill_id="{sid}", offset=0, limit=12000, query=...) 分页或检索读取。'
                )
            if result.get("ok") and outputs:
                record_folder = job_root(run_id)
                with locked(record_folder, wait_seconds=2):
                    record_path = record_folder / "report.json"
                    if record_path.exists():
                        record = read_json(record_path)
                        if record.get("script_signature") != canonical_digest(spec):
                            raise ValueError("该作业编号已用于其他成品")
                    else:
                        files = verified_outputs(Path(spec["folder"]), outputs)
                        record = {"job_id": run_id, "phase": "verified", "updated": now(), "folder": spec["folder"],
                                  "outputs": files, "script_signature": canonical_digest(spec)}
                        atomic_json(record_path, record)
                    result["artifacts"] = public(record, True)
                if spec.get("output_path") and result["artifacts"]["phase"] == "verified":
                    target = Path(spec["output_path"])
                    if target.is_absolute() and target.exists() and target.stat().st_nlink != 1:
                        raise ValueError("另存目标不是单一普通文件")
                    result["publication"] = publish_file({"job_id": run_id, "output_path": spec["output_path"], "overwrite": spec["overwrite"]})
            return _attach_policy_meta(result)
        elif is_inline_python:
            script = args.get("script")
            if not isinstance(script, str) or not 1 <= len(script) <= 65000:
                raise ValueError("请提供办公 Python 脚本正文")
            python_env_inline = args.get("python_env")
            if python_env_inline is not None and python_env_inline not in ("auto", "project", "office"):
                raise ValueError("python_env 仅支持 auto、project 或 office")
            policy_spec.update(
                script=script,
                inputs=inputs,
                outputs=outputs,
                output_path=args.get("output_path"),
                overwrite=args.get("overwrite", False),
            )
            if python_env_inline:
                policy_spec["python_env"] = python_env_inline
            eff_python_env = python_env_inline or "auto"
            venv_py_exe = venv_root_dir = None
            if eff_python_env == "project" or (eff_python_env == "auto" and not standalone and not outputs):
                venv_py_exe, venv_root_dir = _find_project_venv_python(directory=directory, root=None if standalone else root)
                if not venv_py_exe and eff_python_env == "project":
                    venv_py_exe = _find_clean_system_python()
            # Keep the selected launcher identity when resolving a Windows venv to its base executable.
            selected_python = venv_py_exe or managed_python_exe()
            executable = selected_python
            is_internal_office = _is_internal_office_python_exe(executable)
            py_launch = None
            if not venv_py_exe and is_internal_office:
                try:
                    from office_python_env import resolve_direct_python
                    py_launch = resolve_direct_python(executable, env=environment)
                    if py_launch.get("is_direct_venv"):
                        executable = py_launch["executable"]
                        environment.update(py_launch["env"])
                except Exception:
                    py_launch = None
            supervised_document = office_script and bool(outputs) and not interactive
            if supervised_document:
                if inputs:
                    policy_spec["input_sha256"] = [digest(Path(path)) for path in inputs]
                policy_spec["execution_policy_sha256"] = canonical_digest({"mode": access, "overrides": pol_overrides})
                exe_path = Path(executable).resolve(strict=True)
                exe_stat = exe_path.stat()
                policy_spec["interpreter"] = [str(exe_path), exe_stat.st_ino, exe_stat.st_size, exe_stat.st_mtime_ns]
                for identity in ("_parent_run_id", "_chat_session_id"):
                    if args.get(identity):
                        policy_spec[identity] = args[identity]
            spec = {**policy_spec, **({"folder": str(outdir)} if outdir else {})}
            predefined_py = (
                not use_full_gate
                and not effective_taint
                and not _hits_sensitive_runtime_or_browser_dir(script, language="python")
                and approved_key is None
                and not outputs
                and not interactive
                and not args.get("output_path")
                and not args.get("overwrite")
                and readonly_python(script, directory, inputs)
            )
            if (use_full_gate and not is_stateful_repl and not interactive and not inputs and not outputs
                    and approved_review_id is None and approved_key is None
                    and not args.get("output_path") and not args.get("output_to_file") and not venv_py_exe
                    and eff_python_env != "project"
                    and Path(selected_python).resolve() == Path(sys.executable).resolve()
                    and (Path(executable).resolve() == Path(sys.executable).resolve()
                         or (py_launch and py_launch.get("is_direct_venv")
                             and Path(executable).resolve() == Path(sys._base_executable).resolve()))
                    and not args.get("_tainted_external") and not args.get("tainted_external")):
                if pol_mode == "autonomous":
                    predefined_py = (readonly_python(script, data_only=True) and
                                     not evaluate_command_policy(script, language="python", cwd=directory, root=root)["risk_kind"])
                else:
                    predefined_py = bool(re.fullmatch(r"print\(\s*\d{1,12}(?:\s*[+*\-]\s*\d{1,12})?\s*\)", script.strip()))
            if use_full_gate and not predefined_py:
                blocked = dispatch_review(policy_spec, script, "python", executable=executable)
                if blocked:
                    return blocked
            elif not predefined_py:
                needed = check_review(script, language="python")
                if needed:
                    return needed
            with locked(folder, wait_seconds=2):
                if script_spec.exists() and read_json(script_spec) != spec:
                    raise ValueError("原 run_id 的脚本或成品声明不同")
                if outdir is not None:
                    outdir.mkdir(parents=True, exist_ok=True)
                if not script_spec.exists():
                    if outdir is not None and any((outdir / n).exists() for n in outputs):
                        raise ValueError("作业目录已有同名成品，请使用新编号")
                    atomic_json(script_spec, spec)
                source = folder / "script.py"
                normalized_script = script.replace("\r\n", "\n")
                if not source.exists():
                    source.write_text(normalized_script, encoding="utf-8", newline="\n")
                if source.read_text(encoding="utf-8") != normalized_script:
                    raise ValueError("已核对的脚本在运行前发生变化")
            work_cwd = outdir if outdir is not None else directory
            environment["GEMINI_INPUTS"] = json.dumps(inputs, ensure_ascii=False)
            environment["GEMINI_OUTPUT_DIR"] = str(work_cwd)
            run_script_argv = [str(source)]
            # An ordinary supervised document job keeps its audit wrapper on the approved
            # dispatch as well as on retries. code_check compares the full launch spec.
            if not approved_explicitly or exact_dispatch or (supervised_document and approved_review_id is None):
                from code_checks import write_python_audit_guard_runner
                guard_allowed = [str(work_cwd), str(directory)]
                if root is not None:
                    guard_allowed.append(str(root))
                if outdir is not None:
                    guard_allowed.append(str(outdir))
                for inp in inputs:
                    if isinstance(inp, str) and inp:
                        guard_allowed.append(inp)
                guard_runner = write_python_audit_guard_runner(source, folder, allowed_roots=guard_allowed, policy=runtime_pol)
                if guard_runner:
                    run_script_argv = [guard_runner, str(source)]
            safe_python_flags = (["-I"] if exact_dispatch else ["-P", "-s"]) if predefined_py else []
            if venv_py_exe:
                if venv_root_dir and not _is_internal_office_python_exe(venv_py_exe):
                    environment["VIRTUAL_ENV"] = venv_root_dir
                argv = [executable, *safe_python_flags, "-B", "-u", "-X", "utf8", *run_script_argv]
                target_tag = "project:python"
            else:
                argv = [executable, *safe_python_flags, "-B", "-u", "-X", "utf8", *run_script_argv]
                if is_internal_office:
                    pypath = managed_pythonpath(inherit=not predefined_py)
                    if py_launch and py_launch.get("site_packages"):
                        sp = py_launch["site_packages"]
                        parts = [p for p in pypath.split(os.pathsep) if p]
                        if not any(os.path.normcase(p) == os.path.normcase(sp) for p in parts):
                            parts.append(sp)
                        pypath = os.pathsep.join(parts)
                    environment["PYTHONPATH"] = pypath
                    target_tag = "office:python"
                else:
                    # Never pollute system/external Python with office-python VIRTUAL_ENV / __PYVENV_LAUNCHER__ / site-packages.
                    office_dir = str(Path(__file__).resolve().parent)
                    existing_pp = [p for p in str(environment.get("PYTHONPATH") or "").split(os.pathsep) if p and "\\office-python" not in p.replace("/", "\\").lower()]
                    if office_script and not any(os.path.normcase(p) == os.path.normcase(office_dir) for p in existing_pp):
                        existing_pp.insert(0, office_dir)
                    if existing_pp:
                        environment["PYTHONPATH"] = os.pathsep.join(existing_pp)
                    target_tag = "system:python"
            prepared = {
                "target": target_tag,
                "project": None if standalone else str(root),
                "directory": str(work_cwd),
                "argv": argv,
                "interactive": interactive,
                "environment": environment,
                "signature": canonical_digest(policy_spec),
                # Relax private desktop + JOB_OBJECT_UILIMIT_HANDLES in autonomous/full modes
                # (CREATE_NO_WINDOW + SW_HIDE still prevent console flashes); preserve strict
                # private desktop isolation in background mode.
                "user_context": full,
                "has_outputs": bool(outputs),
                **({"orphan_reap": True} if office_script else {}),
            }
        elif is_inline_ps:
            ps_script = args["command"] if "command" in args else args.get("script")
            if not isinstance(ps_script, str) or not 1 <= len(ps_script) <= 65000:
                raise ValueError("请提供 1–65000 字符的 PowerShell 命令或脚本")
            policy_spec.update(
                language="powershell",
                script=ps_script,
                inputs=inputs,
                outputs=outputs,
                output_path=args.get("output_path"),
                overwrite=args.get("overwrite", False),
            )
            spec = {**policy_spec, **({"folder": str(outdir)} if outdir else {})}
            predefined_ps = (
                not use_full_gate
                and not effective_taint
                and not _hits_sensitive_runtime_or_browser_dir(ps_script, language="powershell")
                and approved_key is None
                and not outputs
                and not interactive
                and not args.get("output_path")
                and not args.get("overwrite")
                and readonly_powershell(ps_script, directory, inputs)
            )
            if (use_full_gate and not effective_taint and not approved_explicitly and not inputs and not outputs
                    and not interactive and not args.get("output_path") and not args.get("output_to_file")
                    and unattended_powershell(ps_script, powershell_executable(), directory)):
                predefined_ps = True
            if use_full_gate and not predefined_ps:
                blocked = dispatch_review(policy_spec, ps_script, "powershell", executable=powershell_executable())
                if blocked:
                    return blocked
            elif not predefined_ps:
                needed = check_review(ps_script, language="powershell")
                if needed:
                    return needed
            argv = powershell_argv(ps_script, script_dir=folder)
            if outdir is not None:
                with locked(folder, wait_seconds=2):
                    if script_spec.exists() and read_json(script_spec) != spec:
                        raise ValueError("原 run_id 的脚本或成品声明不同")
                    outdir.mkdir(parents=True, exist_ok=True)
                    if not script_spec.exists():
                        if any((outdir / n).exists() for n in outputs):
                            raise ValueError("作业目录已有同名成品，请使用新编号")
                        atomic_json(script_spec, spec)
            work_cwd = outdir if outdir is not None else directory
            environment["GEMINI_INPUTS"] = json.dumps(inputs, ensure_ascii=False)
            environment["GEMINI_OUTPUT_DIR"] = str(work_cwd)
            prepared = {
                "target": "office:powershell",
                "project": None if standalone else str(root),
                "directory": str(work_cwd),
                "argv": argv,
                "interactive": interactive,
                "environment": environment,
                "signature": canonical_digest(policy_spec),
                "user_context": full,
                "native_output": True,
                "has_outputs": bool(outputs),
            }
        else:
            original = args.get("argv")
            if not original:
                raise ValueError("请提供 argv、command 或 language+script")
            bound_root_for_prog = None if standalone else root
            argv = program(original, directory, bound_root_for_prog, allow_batch=full)
            policy_spec.update(
                argv=argv,
                inputs=inputs,
                outputs=outputs,
                output_path=args.get("output_path"),
                overwrite=args.get("overwrite", False),
            )
            spec = {**policy_spec, **({"folder": str(outdir)} if outdir else {})}
            predefined = (
                approved_key is None
                and not effective_taint
                and not _hits_sensitive_runtime_or_browser_dir(" ".join(original), argv, language="argv")
                and development_read(original, directory)
            )
            if use_full_gate:
                predefined = (predefined and not interactive and not inputs and not outputs
                              and not args.get("output_to_file") and not args.get("output_path")
                              and original[1:] == ["--version"] and not args.get("_tainted_external")
                              and not args.get("tainted_external") and len(argv) == 2
                              and Path(argv[0]).resolve() == Path(sys.executable).resolve())
            if predefined:
                if Path(original[0]).stem.lower() == "git":
                    args_git = argv[1:]
                    if args_git and args_git[0] in ("diff", "log", "show"):
                        options = [o for o in ("--no-ext-diff", "--no-textconv") if o not in args_git]
                        if args_git[0] in ("show", "log") and "--no-show-signature" not in args_git:
                            options.append("--no-show-signature")
                        args_git = [args_git[0], *options, *args_git[1:]]
                    elif args_git and args_git[0] == "blame" and "--no-textconv" not in args_git:
                        args_git = ["blame", "--no-textconv", *args_git[1:]]
                    argv = [argv[0], "--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", *args_git]
                    prepared_before = policy_spec["argv"]
                    policy_spec["argv"] = argv
                    prior = folder / "request.json"
                    if prior.is_file() and read_json(prior).get("spec", {}).get("argv") == prepared_before:
                        argv = policy_spec["argv"] = prepared_before
            elif use_full_gate:
                blocked = dispatch_review(policy_spec, " ".join(original), "argv", argv, executable=argv[0])
                if blocked:
                    return blocked
            else:
                needed = check_review(" ".join(original), argv, language="argv")
                if needed:
                    return needed
            if outdir is not None:
                with locked(folder, wait_seconds=2):
                    if script_spec.exists() and read_json(script_spec) != spec:
                        raise ValueError("原 run_id 的命令或成品声明不同")
                    outdir.mkdir(parents=True, exist_ok=True)
                    if not script_spec.exists():
                        atomic_json(script_spec, spec)
            work_cwd = outdir if outdir is not None else directory
            if inputs:
                environment["GEMINI_INPUTS"] = json.dumps(inputs, ensure_ascii=False)
            if outdir is not None:
                environment["GEMINI_OUTPUT_DIR"] = str(outdir)
            if full and standalone and Path(argv[0]).resolve() == Path(managed_python_exe()).resolve():
                environment["PYTHONPATH"] = managed_pythonpath()
            prepared = {
                "target": "project:command",
                "project": None if standalone else str(root),
                "directory": str(work_cwd),
                "argv": argv,
                "interactive": interactive,
                "environment": environment,
                "signature": canonical_digest(policy_spec),
                "user_context": full,
                "native_output": True,
                "has_outputs": bool(outputs),
            }

    params = {
        k: v for k, v in args.items()
        if k not in ("_tainted_external", "tainted_external", "_policy_mode", "_policy_v2")
    }
    params["action"] = "status" if action == "finish" else action
    # SC2-04: Raise default wait_ms for office.python_script from 8000 to 15000 ms to avoid premature backgrounding.
    if office_script and action == "start" and "wait_ms" not in original_args:
        params["wait_ms"] = 15000
    if action not in {"status", "cancel"}:
        if is_revision_downgraded(initial_revision, access_revision()):
            raise ValueError("执行期间桌面权限已改变")
        check_write(None)
    result = code_check(root, params, storage, locked, atomic_json, read_json, prepared)
    if (isinstance(result, dict) and int(result.get("omitted_bytes") or 0) > 0
            and result.get("phase") not in ACTIVE):
        result.setdefault("output_truncated", True)
        if result.get("spill_id") and not result.get("hint"):
            sid = result["spill_id"]
            result["hint"] = (
                f'完整输出已保存至 spill_id={sid}，'
                f'请调用 office.read_spill(spill_id="{sid}", offset=0, limit=12000, query=...) 分页或检索读取。'
            )
    if office_script and isinstance(result, dict) and result.get("phase") in ACTIVE:
        rid = result.get("run_id") or run_id
        hint = (
            f'脚本仍在后台运行（run_id="{rid}"）。'
            f'继续等待结果请调用 office.python_script(action="status", run_id="{rid}", wait_ms=15000)；'
            f'不再需要请调用 office.python_script(action="cancel", run_id="{rid}") 及时回收作业。'
        )
        result["next"] = hint
        result["continuation_hint"] = hint
    if result.get("phase") != "passed":
        return _attach_policy_meta(result)
    if not script_spec.is_file():
        return _attach_policy_meta(result)
    spec = read_json(script_spec)
    declared_outputs = spec.get("outputs") or []
    if not declared_outputs:
        return _attach_policy_meta(result)
    if action in ("start", "finish"):
        record_folder = job_root(run_id)
        with locked(record_folder, wait_seconds=2):
            record_path = record_folder / "report.json"
            if record_path.exists():
                record = read_json(record_path)
                if record.get("script_signature") != canonical_digest(spec):
                    raise ValueError("该作业编号已用于其他成品")
            else:
                files = verified_outputs(Path(spec["folder"]), declared_outputs)
                record = {"job_id": run_id, "phase": "verified", "updated": now(), "folder": spec["folder"],
                          "outputs": files, "script_signature": canonical_digest(spec)}
                atomic_json(record_path, record)
            result["artifacts"] = public(record, True)
        if spec.get("output_path") and result["artifacts"]["phase"] == "verified":
            target = Path(spec["output_path"])
            if target.is_absolute() and target.exists() and target.stat().st_nlink != 1:
                raise ValueError("另存目标不是单一普通文件")
            result["publication"] = publish_file({"job_id": run_id, "output_path": spec["output_path"], "overwrite": spec["overwrite"]})
    else:
        result["next"] = "使用原 run_id 和 action=finish 核验并发布声明的成品。"
    return _attach_policy_meta(result)
