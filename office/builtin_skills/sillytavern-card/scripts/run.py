#!/usr/bin/env python3
"""Zero-dependency SillyTavern Character Card (CCv2 + CCv3 / PNG / JSON / CHARX)
and Worldbook (Lorebook) unpacker, validator, interactive cliche scanner, trigger simulator, and compiler.

Invoked via GeminiOffice `office.project_context({action: "run_skill", slug: "sillytavern-card", params: {...}})`
or from the standalone Local Card Studio (`card_studio_skill`)
or directly from CLI: `python run.py --params '{"action":"validate","source_dir":"..."}'`.
"""

import argparse
import base64
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile
import zlib
from itertools import count
from pathlib import Path

PNG_SIG = b"\x89PNG\r\n\x1a\n"
ZIP_SIG = b"PK\x03\x04"

POSITION_STR_TO_ST_INT = {
    "before_char": 0,
    "after_char": 1,
    "before_an": 2,
    "after_an": 3,
    "at_depth": 4,
    "before_em": 5,
    "after_em": 6,
    "outlet": 7,
}
ST_INT_TO_POSITION_STR = {v: k for k, v in POSITION_STR_TO_ST_INT.items()}

ROLE_STR_TO_INT = {"system": 0, "user": 1, "assistant": 2}
INT_TO_ROLE_STR = {0: "system", 1: "user", 2: "assistant"}

SELECTIVE_LOGIC_TO_INT = {
    "AND_ANY": 0,
    "NOT_ALL": 1,
    "NOT_ANY": 2,
    "AND_ALL": 3,
}
INT_TO_SELECTIVE_LOGIC = {v: k for k, v in SELECTIVE_LOGIC_TO_INT.items()}

CCV3_METADATA = ("nickname", "creator_notes_multilingual", "source")
CHARX_URI_PREFIXES = ("embeded://", "embedded://", "__asset:")

AI_CLICHE_PATTERNS = [
    ("瞳孔微缩/猛缩", re.compile(r"瞳孔(?:微缩|猛地一缩|骤缩|狠狠一缩|骤然紧缩)")),
    ("扇形统计图式神态", re.compile(r"三分(?:凉薄|讥诮|漫不经心|冷漠)|七分(?:讥诮|凉薄|疏离)")),
    ("套路化嘴角弧度", re.compile(r"嘴角勾起一抹(?:不易察觉|玩味|似笑非笑|意味深长|冰冷)")),
    ("眼底闪过不易察觉", re.compile(r"眼底闪过一(?:丝|抹)不易察觉")),
    ("空气凝固套话", re.compile(r"空气(?:仿佛|似乎)?(?:在这一刻)?瞬间?凝固")),
    ("无形丝线/枷锁比喻", re.compile(r"仿佛某种无形的(?:枷锁|丝线|张力|屏障)")),
    ("高频机械副词(不由自主/鬼使神差)", re.compile(r"(?:不由自主地|鬼使神差地)")),
    ("空洞模糊修饰(说不清道不明)", re.compile(r"说不清道不明的(?:意味|情绪|情愫)")),
    ("视线实质化套话", re.compile(r"宛如实质(?:般)?的(?:目光|视线)")),
    ("指节泛白套话", re.compile(r"指节因(?:过度)?用力而(?:微微)?泛白")),
    ("大提琴嗓音套话", re.compile(r"大提琴般(?:低沉|醇厚)")),
    ("沙哑尾音/气音八股", re.compile(r"(?:尾音(?:微颤|上挑|发紧|轻颤)|气音(?:喷洒|拂过)|嗓音(?:低沉沙哑|沙哑得不成样子))")),
]

# Interactive precision cliche scanner rules (grouped by user-togglable categories; never auto-mutates!)
CLICHE_CATEGORY_LABELS = {
    "voice": "嗓音 / 尾音 / 气音八股",
    "neg_pos": "否后肯句式 (不是A，而是B)",
    "degree_adv": "机械程度副词与空洞修饰",
    "body_cliche": "眼神 / 生理 / 网文比喻套话",
    "em_dash": "破折号 (——)",
    "custom": "自定义禁词",
}

INTERACTIVE_CLICHE_RULES = [
    # 1. voice (重灾区：嗓音/尾音/气音/喉结)
    (
        "voice",
        "低沉沙哑/磁性嗓音",
        re.compile(
            r"(?:低沉(?:而)?(?:沙哑|嘶哑|磁性|暗哑)(?:的(?:嗓音|声音|声线))?"
            r"|(?:嗓音|声音|声线)(?:低沉(?:而)?(?:沙哑|嘶哑|磁性|暗哑)|沙哑得不成样子|喑哑|暗哑|低哑|陡然低了下去))"
        ),
        "",
    ),
    ("voice", "大提琴嗓音比喻", re.compile(r"(?:像|如|宛如)?大提琴般(?:低沉|醇厚)(?:的(?:嗓音|声线|声音))?"), ""),
    ("voice", "尾音状态八股", re.compile(r"尾音(?:微颤|轻颤|上挑|发紧|拖长|带着一丝[^，。！？；—\n]{1,8})"), ""),
    ("voice", "气音/吐息八股", re.compile(r"(?:温热的|灼热的)?(?:气音|吐息)(?:喷洒|拂过|擦过)[^，。！？；—\n]{0,8}"), ""),
    ("voice", "语气/声音带着一丝", re.compile(r"(?:声音|语气|嗓音|声线)里?带着一(?:丝|抹|种)[^，。！？；—\n]{1,12}"), ""),
    ("voice", "喉结上下滚动", re.compile(r"喉结(?:上下|轻轻|艰难地)?滚动(?:了一下)?"), ""),
    # 2. neg_pos (否后肯句式八股：不是A，而是B -> 建议保留 B 供用户微调)
    (
        "neg_pos",
        "否后肯句式",
        re.compile(r"(?:不是|不像|不再是|并非|与其说是)([^，。！？；—\n“”「」]{1,26})，(而是|倒不如说是|更像是|只是)([^，。！？；—\n“”「」]{1,32})"),
        "__NEG_POS_EXTRACT_B__",
    ),
    # 3. degree_adv (机械副词与空洞修饰，来自本地去八股库)
    ("degree_adv", "不由自主/鬼使神差", re.compile(r"(?:不由自主|鬼使神差|不由分说)地?"), ""),
    ("degree_adv", "几不可察/微不可察/不易察觉", re.compile(r"(?:几不可察|微不可察|不易察觉|难以察觉)(?:地|的)?"), ""),
    ("degree_adv", "不容置疑/不容拒绝", re.compile(r"不容(?:置疑|拒绝|抗拒|置喙)(?:地|的)?"), ""),
    ("degree_adv", "生理性修饰", re.compile(r"生理性(?:的|地)"), ""),
    ("degree_adv", "说不清道不明/难以言喻", re.compile(r"(?:说不清道不明|难以言喻|无法形容|某种意义上)的?"), ""),
    # 4. body_cliche (眼神/生理/比喻套话)
    ("body_cliche", "瞳孔微缩/骤缩", re.compile(r"瞳孔(?:微缩|猛地一缩|骤缩|狠狠一缩|骤然紧缩|猛地一震)"), ""),
    ("body_cliche", "扇形统计图眼神", re.compile(r"三分(?:凉薄|讥诮|漫不经心|冷漠)[^，。！？—\n]{0,12}|七分(?:讥诮|凉薄|疏离)"), ""),
    ("body_cliche", "嘴角勾起弧度", re.compile(r"嘴角勾起一抹[^，。！？；—\n]{0,10}(?:弧度|笑意?)"), ""),
    ("body_cliche", "眼底闪过一丝", re.compile(r"眼底闪过一(?:丝|抹)[^，。！？；—\n]{1,12}"), ""),
    ("body_cliche", "指节泛白", re.compile(r"指节(?:因(?:过度)?用力而)?(?:微微)?(?:泛白|发白)"), ""),
    ("body_cliche", "拉满的弓/理智的弦", re.compile(r"(?:像(?:一张)?拉满的弓|理智的弦(?:彻底|瞬间)?崩断)"), ""),
    ("body_cliche", "空气瞬间凝固", re.compile(r"空气(?:仿佛|似乎)?(?:在这一刻)?瞬间?凝固"), ""),
    ("body_cliche", "无形枷锁/丝线", re.compile(r"仿佛某种无形的(?:枷锁|丝线|张力|屏障)"), ""),
    ("body_cliche", "实质化目光", re.compile(r"宛如实质(?:般)?的(?:目光|视线)"), ""),
    # 5. em_dash (破折号)
    ("em_dash", "破折号 ——", re.compile(r"——+"), "，"),
]

USER_HIJACK_PATTERNS = [
    ("代写 {{user}} 开口说话", re.compile(r"(?:\{\{user\}\}|你)(?:忍不住|不由得|下意识地|轻声|冷冷地|笑着)?(?:说道|开口道|回答道|反问道|质问道|喊道)[：:，“\"]", re.I)),
    ("代写 {{user}} 心理活动", re.compile(r"(?:\{\{user\}\}|你)(?:在心里暗想|心想|暗自思忖|心里清楚地知道|不禁在心中感叹)", re.I)),
    ("直接赋予 {{user}} 台词引号", re.compile(r"[“\"][^”\"\n]{2,60}[”\"]\s*(?:\{\{user\}\}|你)(?:说道|说|低声道|回应道)", re.I)),
]

BROAD_STOPWORD_KEYS = frozenset({
    "你", "我", "他", "她", "它", "的", "了", "是", "在", "和", "有", "人", "手", "眼",
    "门", "路", "天", "水", "话", "事", "心", "家", "我们", "他们", "你们", "这个", "那个",
    "什么", "怎么", "现在", "这里", "那里", "清晨", "靠近", "体温", "今天", "房间", "晚上",
    "早上", "中午", "下午", "夜晚", "目光", "声音", "笑容", "呼吸", "心跳", "手指", "头发",
    "眼睛", "身体", "衣服", "天气", "时间", "地方", "朋友", "喜欢", "讨厌", "感觉", "知道",
    "觉得", "可以", "没有", "已经", "如果", "因为", "所以", "但是", "不过", "只是",
    "the", "a", "an", "you", "me", "he", "she", "it", "and", "or", "in", "on", "at", "to",
    "of", "is",
})

CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
CJK_OR_KANA_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]")
ASCII_WORD_RE = re.compile(r"[A-Za-z0-9_]+")
JS_REGEX_ALLOWED_FLAGS = frozenset("gimsuydv")
HTML_LEAK_RE = re.compile(r"<(?:div|details|style|script|section|table)\b", re.I)
MVU_SPECIAL_TAGS = ("[initvar]", "[mvu]", "[mvu_update]", "[mvu_plot]")


def _global_home_dir():
    override = os.environ.get("GEMINI_OFFICE_GLOBAL_HOME", "").strip()
    if override:
        return Path(override).resolve()
    return Path.home().resolve()


def _studio_index_path():
    return _global_home_dir() / ".gemini" / "sillytavern-studio-projects.json"


def _default_studio_workspace_dir():
    state_override = os.environ.get("GEMINI_OFFICE_STATE_DIR", "").strip()
    if state_override:
        return (Path(state_override).resolve() / "card-studio").resolve()
    return (_global_home_dir() / ".gemini" / "card-studio").resolve()


def register_studio_project(source_dir, card=None, output_dir=None):
    """Record a card source directory in the local recent-projects index so Local Card Studio discovers it immediately."""
    try:
        src = Path(source_dir).resolve()
        if not src.is_dir():
            return
        idx_path = _studio_index_path()
        idx_path.parent.mkdir(parents=True, exist_ok=True)
        existing = []
        if idx_path.is_file():
            try:
                loaded = json.loads(idx_path.read_text(encoding="utf-8"))
                if isinstance(loaded, list):
                    existing = [x for x in loaded if isinstance(x, dict)]
            except Exception:
                existing = []

        if card is None:
            try:
                card = read_source_project(src)
            except Exception:
                card = {}

        norm_key = os.path.normcase(str(src))
        filtered = [x for x in existing if os.path.normcase(str(x.get("source_dir") or "")) != norm_key]
        entry = {
            "source_dir": str(src),
            "output_dir": str(Path(output_dir).resolve()) if output_dir else str((src.parent / "dist").resolve()),
            "name": str((card or {}).get("name") or src.parent.name or src.name),
            "kind": str((card or {}).get("kind") or "card"),
            "lorebook_count": len((card or {}).get("lorebook_entries") or []),
            "greetings_count": (1 if str((card or {}).get("first_mes") or "").strip() else 0) + len((card or {}).get("alternate_greetings") or []),
            "updated_at": int(time.time() * 1000),
        }
        merged = [entry] + filtered[:39]
        tmp = idx_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(merged, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(str(tmp), str(idx_path))
    except Exception:
        pass


def estimate_tokens(text):
    """Conservative mixed CJK + English token count estimator for modern BPE tokenizers."""
    if not text:
        return 0
    s = str(text)
    cjk_count = len(CJK_RE.findall(s))
    non_cjk = CJK_RE.sub(" ", s)
    ascii_words = len(ASCII_WORD_RE.findall(non_cjk))
    remaining_chars = len(re.sub(r"\s+", "", ASCII_WORD_RE.sub("", non_cjk)))
    est = int(round(cjk_count * 0.72 + ascii_words * 1.28 + remaining_chars * 0.55))
    return max(1, est) if s.strip() else 0


def safe_filename(name, fallback="character_card"):
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", str(name or "").strip())
    cleaned = cleaned.strip(" ._")
    return cleaned[:80] if cleaned else fallback


def _new_source_dir(params, name, default_dir=None):
    base = Path(params.get("studio_root") or _default_studio_workspace_dir())
    src = Path(params.get("source_dir") or default_dir or base / safe_filename(name) / "src").resolve()
    root = src.parent if src.name.lower() == "src" else src
    for n in count(1):
        project = root if n == 1 else root.with_name(f"{root.name}_{n}")
        target = project / src.relative_to(root)
        try:
            if n == 1 and params.get("source_dir"):
                target.mkdir(parents=True, exist_ok=True)
                if any(target.iterdir()):
                    raise FileExistsError(target)
                (target / "lorebook").mkdir()
                return target
            project.mkdir(parents=True)
            return target
        except FileExistsError:
            if params.get("create_unique") is False:
                raise ValueError(f"工程目录已被占用：{target}") from None


def make_png_chunk(chunk_type, payload):
    crc = zlib.crc32(chunk_type + payload) & 0xFFFFFFFF
    return struct.pack(">I", len(payload)) + chunk_type + payload + struct.pack(">I", crc)


def make_png_text_chunk(keyword, ascii_text):
    payload = keyword.encode("latin1") + b"\x00" + ascii_text.encode("ascii")
    return make_png_chunk(b"tEXt", payload)


def generate_minimalist_cover_png(width=600, height=880, seed_text="SillyTavern"):
    """Generate a clean, dignified dark-slate geometric cover PNG using only Python stdlib."""
    digest = hashlib.sha256(str(seed_text or "card").encode("utf-8")).digest()
    accent_r = 72 + (digest[0] % 70)
    accent_g = 96 + (digest[1] % 70)
    accent_b = 132 + (digest[2] % 80)

    rows = []
    border_margin = 36
    inner_margin = 40
    bar_top = int(height * 0.68)
    bar_bottom = bar_top + 4

    for y in range(height):
        t = y / max(1, height - 1)
        base_r = int(20 + 14 * t)
        base_g = int(24 + 16 * t)
        base_b = int(33 + 22 * t)
        row = bytearray([0])  # Filter type 0 (None)

        is_h_frame = (border_margin <= y < inner_margin) or (height - inner_margin <= y < height - border_margin)
        is_accent_bar = bar_top <= y < bar_bottom

        if is_h_frame:
            px_frame = bytes((accent_r, accent_g, accent_b))
            px_bg = bytes((base_r, base_g, base_b))
            row.extend(px_bg * border_margin)
            row.extend(px_frame * (width - 2 * border_margin))
            row.extend(px_bg * border_margin)
        elif is_accent_bar:
            px_bg = bytes((base_r, base_g, base_b))
            px_acc = bytes((min(255, accent_r + 35), min(255, accent_g + 35), min(255, accent_b + 35)))
            px_frame = bytes((accent_r, accent_g, accent_b))
            bar_x0 = 76
            bar_x1 = 216
            for x in range(width):
                if (border_margin <= x < inner_margin) or (width - inner_margin <= x < width - border_margin):
                    row.extend(px_frame)
                elif bar_x0 <= x < bar_x1:
                    row.extend(px_acc)
                else:
                    row.extend(px_bg)
        elif border_margin < y < height - border_margin:
            px_bg = bytes((base_r, base_g, base_b))
            px_frame = bytes((accent_r, accent_g, accent_b))
            row.extend(px_bg * border_margin)
            row.extend(px_frame * (inner_margin - border_margin))
            row.extend(px_bg * (width - 2 * inner_margin))
            row.extend(px_frame * (inner_margin - border_margin))
            row.extend(px_bg * border_margin)
        else:
            row.extend(bytes((base_r, base_g, base_b)) * width)
        rows.append(bytes(row))

    raw_pixels = b"".join(rows)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8-bit RGB
    idat = zlib.compress(raw_pixels, level=6)
    return (
        PNG_SIG
        + make_png_chunk(b"IHDR", ihdr)
        + make_png_chunk(b"IDAT", idat)
        + make_png_chunk(b"IEND", b"")
    )


def ensure_png_bytes(image_path, fallback_seed="SillyTavern"):
    """Load PNG bytes from image_path; auto-convert JPG/BMP/GIF/WebP if possible, else fallback."""
    if not image_path:
        return generate_minimalist_cover_png(seed_text=fallback_seed), "generated_cover"
    p = Path(image_path)
    if not p.is_file():
        raise ValueError(f"指定的封面图片不存在：{image_path}")
    raw = p.read_bytes()
    if raw.startswith(PNG_SIG):
        return raw, "source_png"

    # Attempt Pillow conversion if installed
    try:
        from PIL import Image  # type: ignore

        with Image.open(io.BytesIO(raw)) as im:
            buf = io.BytesIO()
            im.convert("RGBA").save(buf, format="PNG")
            return buf.getvalue(), "converted_via_pillow"
    except Exception:
        pass

    # Attempt Windows .NET System.Drawing conversion for JPEG/BMP/GIF
    if os.name == "nt":
        with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
            tmp_png = Path(tmp.name)
        try:
            ps_cmd = (
                "Add-Type -AssemblyName System.Drawing; "
                f"$img = [System.Drawing.Image]::FromFile({json.dumps(str(p.resolve()))}); "
                f"try {{ $img.Save({json.dumps(str(tmp_png.resolve()))}, [System.Drawing.Imaging.ImageFormat]::Png) }} "
                "finally { $img.Dispose() }"
            )
            proc = subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
                capture_output=True,
                timeout=15,
            )
            if proc.returncode == 0 and tmp_png.is_file():
                conv = tmp_png.read_bytes()
                if conv.startswith(PNG_SIG):
                    return conv, "converted_via_dotnet"
        except Exception:
            pass
        finally:
            tmp_png.unlink(missing_ok=True)

    raise ValueError(f"封面图片不是标准 PNG 格式且自动转换失败，请提供 .png 格式图片：{image_path}")


def build_safe_avatar_preview_data_url(avatar_path, max_bytes=360000):
    """Build a bounded data:image/... URL (<512KB) so Native Messaging responses never exceed 1MB."""
    p = Path(avatar_path)
    if not p.is_file():
        return ""
    raw = p.read_bytes()
    if len(raw) <= max_bytes and raw.startswith(PNG_SIG):
        return "data:image/png;base64," + base64.b64encode(raw).decode("ascii")
    try:
        from PIL import Image  # type: ignore

        with Image.open(io.BytesIO(raw)) as im:
            im = im.convert("RGB")
            im.thumbnail((420, 620))
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=82)
            jb = buf.getvalue()
            if len(jb) <= max_bytes:
                return "data:image/jpeg;base64," + base64.b64encode(jb).decode("ascii")
    except Exception:
        pass
    if os.name == "nt":
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as tmp:
            tmp_jpg = Path(tmp.name)
        try:
            ps_cmd = (
                "Add-Type -AssemblyName System.Drawing; "
                f"$img = [System.Drawing.Image]::FromFile({json.dumps(str(p.resolve()))}); "
                "try { "
                "$ratio = [Math]::Min(420.0 / [Math]::Max(1, $img.Width), 620.0 / [Math]::Max(1, $img.Height)); "
                "if ($ratio -gt 1.0) { $ratio = 1.0 }; "
                "$w = [Math]::Max(1, [int]($img.Width * $ratio)); $h = [Math]::Max(1, [int]($img.Height * $ratio)); "
                "$bmp = New-Object System.Drawing.Bitmap($w, $h); "
                "try { $g = [System.Drawing.Graphics]::FromImage($bmp); $g.DrawImage($img, 0, 0, $w, $h); $g.Dispose(); "
                f"$bmp.Save({json.dumps(str(tmp_jpg.resolve()))}, [System.Drawing.Imaging.ImageFormat]::Jpeg) }} finally {{ $bmp.Dispose() }} "
                "} finally { $img.Dispose() }"
            )
            proc = subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
                capture_output=True,
                timeout=15,
            )
            if proc.returncode == 0 and tmp_jpg.is_file():
                jb = tmp_jpg.read_bytes()
                if len(jb) <= max_bytes:
                    return "data:image/jpeg;base64," + base64.b64encode(jb).decode("ascii")
        except Exception:
            pass
        finally:
            tmp_jpg.unlink(missing_ok=True)
    return ""


def _decode_b64_json(b64_text):
    clean = re.sub(r"\s+", "", str(b64_text or ""))
    pad = (-len(clean)) % 4
    if pad:
        clean += "=" * pad
    decoded = base64.b64decode(clean).decode("utf-8")
    return json.loads(decoded)


def parse_png_card(png_bytes):
    """Extract {'ccv3': dict|None, 'chara': dict|None, 'clean_png': bytes} from PNG bytes."""
    if not png_bytes.startswith(PNG_SIG):
        raise ValueError("输入文件不是有效的 PNG 图像")
    pos = 8
    total = len(png_bytes)
    found = {"ccv3": None, "chara": None}
    clean_chunks = [PNG_SIG]

    while pos + 8 <= total:
        length, ctype = struct.unpack(">I4s", png_bytes[pos : pos + 8])
        end_data = pos + 8 + length
        end_crc = end_data + 4
        if end_crc > total:
            raise ValueError("PNG 文件块损坏或被截断")
        data = png_bytes[pos + 8 : end_data]
        raw_chunk = png_bytes[pos:end_crc]
        pos = end_crc

        drop_chunk = False
        if ctype in (b"tEXt", b"zTXt", b"iTXt"):
            nul = data.find(b"\x00")
            if nul > 0:
                keyword = data[:nul].decode("latin1", errors="replace")
                key_low = keyword.lower()
                if key_low in ("chara", "ccv3"):
                    drop_chunk = True
                    text_payload = None
                    try:
                        if ctype == b"tEXt":
                            text_payload = data[nul + 1 :].decode("latin1")
                        elif ctype == b"zTXt":
                            comp_method = data[nul + 1]
                            if comp_method == 0:
                                text_payload = zlib.decompress(data[nul + 2 :]).decode("latin1")
                        elif ctype == b"iTXt":
                            comp_flag = data[nul + 1]
                            rest = data[nul + 3 :]
                            nul_lang = rest.find(b"\x00")
                            if nul_lang >= 0:
                                rest2 = rest[nul_lang + 1 :]
                                nul_trans = rest2.find(b"\x00")
                                if nul_trans >= 0:
                                    body_bytes = rest2[nul_trans + 1 :]
                                    if comp_flag == 1:
                                        body_bytes = zlib.decompress(body_bytes)
                                    text_payload = body_bytes.decode("utf-8")
                        if text_payload:
                            found[key_low] = _decode_b64_json(text_payload)
                    except Exception as exc:
                        raise ValueError(f"解析 PNG {keyword} 数据块失败：{exc}") from exc
                elif key_low.startswith("chara-ext-"):
                    drop_chunk = True

        if not drop_chunk:
            clean_chunks.append(raw_chunk)
        if ctype == b"IEND":
            break

    return {
        "ccv3": found["ccv3"],
        "chara": found["chara"],
        "clean_png": b"".join(clean_chunks),
    }


def inject_png_card_chunks(png_bytes, v2_dict, v3_dict):
    """Strip any existing chara/ccv3 chunks and inject fresh chara + ccv3 tEXt chunks before IEND."""
    parsed = parse_png_card(png_bytes)
    clean = parsed["clean_png"]
    b64_v2 = base64.b64encode(json.dumps(v2_dict, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).decode("ascii")
    b64_v3 = base64.b64encode(json.dumps(v3_dict, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).decode("ascii")

    chara_chunk = make_png_text_chunk("chara", b64_v2)
    ccv3_chunk = make_png_text_chunk("ccv3", b64_v3)

    out = [PNG_SIG]
    pos = 8
    injected = False
    while pos + 8 <= len(clean):
        length, ctype = struct.unpack(">I4s", clean[pos : pos + 8])
        end_crc = pos + 12 + length
        if ctype == b"IEND" and not injected:
            out.append(chara_chunk)
            out.append(ccv3_chunk)
            injected = True
        out.append(clean[pos:end_crc])
        pos = end_crc
        if ctype == b"IEND":
            break
    if not injected:
        out.append(chara_chunk)
        out.append(ccv3_chunk)
        out.append(make_png_chunk(b"IEND", b""))
    return b"".join(out)


def _is_js_regex_key(key_str):
    s = str(key_str or "").strip()
    return len(s) >= 3 and s.startswith("/") and s.rfind("/") > 0


def _compile_js_regex_to_python(key_str, case_sensitive_default=False):
    """Compile a `/pattern/flags` JS regex trigger key into Python `re.Pattern` for simulation & recursion checks."""
    s = str(key_str or "").strip()
    if not _is_js_regex_key(s):
        return None
    last_slash = s.rfind("/")
    pat_body = s[1:last_slash]
    flags_str = s[last_slash + 1 :]
    py_flags = 0
    if "i" in flags_str:
        py_flags |= re.IGNORECASE
    if "m" in flags_str:
        py_flags |= re.MULTILINE
    if "s" in flags_str:
        py_flags |= re.DOTALL
    try:
        return re.compile(pat_body, py_flags)
    except re.error:
        return None


def _extract_tavern_helper_scripts(th_obj):
    """Read scripts list from either dict (`{\"scripts\": [...]}`) or tuple-list (`[[\"scripts\", [...]], ...]`) shape."""
    if isinstance(th_obj, dict):
        scripts = th_obj.get("scripts")
        return scripts if isinstance(scripts, list) else []
    if isinstance(th_obj, list):
        for pair in th_obj:
            if isinstance(pair, (list, tuple)) and len(pair) == 2 and pair[0] == "scripts" and isinstance(pair[1], list):
                return pair[1]
    return []


def _opt_int(val, lo=0, hi=999999, default=0):
    if val is None or val == "":
        return default
    try:
        return max(lo, min(hi, int(val)))
    except (TypeError, ValueError):
        return default


def _opt_nullable_int(val, lo=0, hi=999999):
    if val is None or val == "":
        return None
    try:
        return max(lo, min(hi, int(val)))
    except (TypeError, ValueError):
        return None


def _opt_nullable_bool(val):
    if val is None:
        return None
    if isinstance(val, bool):
        return val
    return None


def normalize_lorebook_entry(raw_entry, idx=0):
    """Normalize either a CCv2/V3 character_book entry, a standalone SillyTavern World Info entry,
    or our clean source-dir entry into a canonical internal dictionary while preserving ALL advanced ST scheduling fields."""
    if not isinstance(raw_entry, dict):
        raise ValueError(f"世界书条目 #{idx} 必须是 JSON 对象")
    ext = raw_entry.get("extensions") if isinstance(raw_entry.get("extensions"), dict) else {}
    aliases = {"uid", "key", "keysecondary", "disable", "position", "order"}

    def pick_ext(*names, default=None):
        aliases.update(names)
        for n in names:
            if n in raw_entry and raw_entry[n] is not None:
                return raw_entry[n]
            if n in ext and ext[n] is not None:
                return ext[n]
        return default

    raw_keys = raw_entry.get("keys") if "keys" in raw_entry else raw_entry.get("key", [])
    if isinstance(raw_keys, str):
        keys = [k.strip() for k in raw_keys.split(",") if k.strip()]
    elif isinstance(raw_keys, list):
        keys = [str(k).strip() for k in raw_keys if str(k).strip()]
    else:
        keys = []

    raw_sec = raw_entry.get("secondary_keys") if "secondary_keys" in raw_entry else raw_entry.get("keysecondary", [])
    if isinstance(raw_sec, str):
        sec_keys = [k.strip() for k in raw_sec.split(",") if k.strip()]
    elif isinstance(raw_sec, list):
        sec_keys = [str(k).strip() for k in raw_sec if str(k).strip()]
    else:
        sec_keys = []

    if "enabled" in raw_entry:
        enabled = bool(raw_entry["enabled"])
    elif "disable" in raw_entry:
        enabled = not bool(raw_entry["disable"])
    else:
        enabled = True

    constant = bool(raw_entry.get("constant", False))
    selective = bool(raw_entry.get("selective", bool(sec_keys)))

    pos_mode = raw_entry.get("position_mode")
    if not pos_mode:
        ext_pos = ext.get("position")
        raw_pos = raw_entry.get("position")
        if isinstance(ext_pos, int) and ext_pos in ST_INT_TO_POSITION_STR:
            pos_mode = ST_INT_TO_POSITION_STR[ext_pos]
        elif isinstance(raw_pos, int) and raw_pos in ST_INT_TO_POSITION_STR:
            pos_mode = ST_INT_TO_POSITION_STR[raw_pos]
        elif isinstance(raw_pos, str) and raw_pos in POSITION_STR_TO_ST_INT:
            pos_mode = raw_pos
        else:
            pos_mode = "before_char" if constant else "after_char"
    if pos_mode not in POSITION_STR_TO_ST_INT:
        pos_mode = "after_char"

    depth = _opt_int(pick_ext("depth", default=4), 0, 999, 4)

    raw_role = pick_ext("role", default=0)
    if isinstance(raw_role, str):
        role_str = raw_role.lower() if raw_role.lower() in ROLE_STR_TO_INT else "system"
    elif isinstance(raw_role, int):
        role_str = INT_TO_ROLE_STR.get(raw_role, "system")
    else:
        role_str = "system"

    raw_logic = pick_ext("selective_logic", "selectiveLogic", default=0)
    if isinstance(raw_logic, str) and raw_logic.upper() in SELECTIVE_LOGIC_TO_INT:
        logic_str = raw_logic.upper()
    elif isinstance(raw_logic, int) and raw_logic in INT_TO_SELECTIVE_LOGIC:
        logic_str = INT_TO_SELECTIVE_LOGIC[raw_logic]
    else:
        logic_str = "AND_ANY"

    insertion_order = _opt_int(raw_entry.get("insertion_order", raw_entry.get("order", 100)), -99999, 999999, 100)
    entry_id = _opt_int(raw_entry.get("id", raw_entry.get("uid", idx)), 0, 99999999, idx)

    exclude_rec = bool(pick_ext("exclude_recursion", "excludeRecursion", default=False))
    prevent_rec = bool(pick_ext("prevent_recursion", "preventRecursion", default=False))
    delay_rec = bool(pick_ext("delay_until_recursion", "delayUntilRecursion", default=False))
    probability = _opt_int(pick_ext("probability", default=100), 0, 100, 100)
    use_probability = bool(pick_ext("use_probability", "useProbability", default=True))

    # Advanced ST scheduling, timed effects, and inclusion group fields (losslessly preserved!)
    sticky = _opt_int(pick_ext("sticky", default=0), 0, 9999, 0)
    cooldown = _opt_int(pick_ext("cooldown", default=0), 0, 9999, 0)
    delay = _opt_int(pick_ext("delay", default=0), 0, 9999, 0)
    group = str(pick_ext("group", default="") or "")
    group_override = bool(pick_ext("group_override", "groupOverride", default=False))
    group_weight = _opt_int(pick_ext("group_weight", "groupWeight", default=100), 0, 100000, 100)
    use_group_scoring = bool(pick_ext("use_group_scoring", "useGroupScoring", default=False))
    scan_depth = _opt_nullable_int(pick_ext("scan_depth", "scanDepth", default=None), 0, 999)
    case_sensitive = _opt_nullable_bool(pick_ext("case_sensitive", "caseSensitive", default=None))
    match_whole_words = _opt_nullable_bool(pick_ext("match_whole_words", "matchWholeWords", default=None))
    automation_id = str(pick_ext("automation_id", "automationId", default="") or "")
    vectorized = bool(pick_ext("vectorized", default=False))
    ignore_budget = bool(pick_ext("ignore_budget", "ignoreBudget", default=False))
    outlet_name = str(pick_ext("outlet_name", "outletName", default="") or "")
    raw_triggers = pick_ext("triggers", default=[])
    triggers = [str(t) for t in raw_triggers if str(t).strip()] if isinstance(raw_triggers, list) else []
    char_filter = pick_ext("character_filter", "characterFilter", default=None)
    if not isinstance(char_filter, dict):
        char_filter = None

    match_flags = {
        "match_persona_description": bool(pick_ext("match_persona_description", "matchPersonaDescription", default=False)),
        "match_character_description": bool(pick_ext("match_character_description", "matchCharacterDescription", default=False)),
        "match_character_personality": bool(pick_ext("match_character_personality", "matchCharacterPersonality", default=False)),
        "match_character_depth_prompt": bool(pick_ext("match_character_depth_prompt", "matchCharacterDepthPrompt", default=False)),
        "match_scenario": bool(pick_ext("match_scenario", "matchScenario", default=False)),
        "match_creator_notes": bool(pick_ext("match_creator_notes", "matchCreatorNotes", default=False)),
    }

    use_regex = bool(raw_entry.get("use_regex", any(_is_js_regex_key(k) for k in keys)))
    comment = str(raw_entry.get("comment") or raw_entry.get("name") or f"条目 {idx + 1}").strip()
    content = str(raw_entry.get("content") or "")

    entry = {
        "id": entry_id,
        "display_index": pick_ext("display_index", "displayIndex", default=idx),
        "comment": comment,
        "enabled": enabled,
        "constant": constant,
        "selective": selective,
        "selective_logic": logic_str,
        "keys": keys,
        "secondary_keys": sec_keys,
        "position_mode": pos_mode,
        "depth": depth,
        "role": role_str,
        "insertion_order": insertion_order,
        "probability": probability,
        "use_probability": use_probability,
        "exclude_recursion": exclude_rec,
        "prevent_recursion": prevent_rec,
        "delay_until_recursion": delay_rec,
        "sticky": sticky,
        "cooldown": cooldown,
        "delay": delay,
        "group": group,
        "group_override": group_override,
        "group_weight": group_weight,
        "use_group_scoring": use_group_scoring,
        "scan_depth": scan_depth,
        "case_sensitive": case_sensitive,
        "match_whole_words": match_whole_words,
        "automation_id": automation_id,
        "vectorized": vectorized,
        "ignore_budget": ignore_budget,
        "outlet_name": outlet_name,
        "triggers": triggers,
        "character_filter": char_filter,
        **match_flags,
        "use_regex": use_regex,
        "content": content,
    }
    extra = {k: v for k, v in raw_entry.items() if k not in entry and k not in aliases and k not in ("extensions", "extra_fields")}
    if isinstance(raw_entry.get("extra_fields"), dict):
        extra.update(raw_entry["extra_fields"])
    if extra:
        entry["extra_fields"] = extra
    extensions = {k: v for k, v in ext.items() if k not in aliases}
    if extensions:
        entry["extensions"] = extensions
    return entry


def to_cc_book_entry(norm_entry, idx):
    """Convert canonical lorebook entry to CCv2/CCv3 embedded character_book.entries element."""
    st_pos = POSITION_STR_TO_ST_INT.get(norm_entry["position_mode"], 1)
    cc_pos = "before_char" if st_pos == 0 else "after_char"
    role_int = ROLE_STR_TO_INT.get(norm_entry["role"], 0)
    logic_int = SELECTIVE_LOGIC_TO_INT.get(norm_entry["selective_logic"], 0)
    ext = {
        **norm_entry.get("extensions", {}),
        "position": st_pos,
        "exclude_recursion": bool(norm_entry["exclude_recursion"]),
        "display_index": norm_entry.get("display_index", idx),
        "probability": int(norm_entry["probability"]),
        "useProbability": bool(norm_entry.get("use_probability", True)),
        "depth": int(norm_entry["depth"]),
        "selectiveLogic": logic_int,
        "group": str(norm_entry.get("group") or ""),
        "group_override": bool(norm_entry.get("group_override", False)),
        "group_weight": int(norm_entry.get("group_weight", 100)),
        "prevent_recursion": bool(norm_entry["prevent_recursion"]),
        "delay_until_recursion": bool(norm_entry["delay_until_recursion"]),
        "scan_depth": norm_entry.get("scan_depth", None),
        "match_whole_words": norm_entry.get("match_whole_words", None),
        "use_group_scoring": bool(norm_entry.get("use_group_scoring", False)),
        "case_sensitive": norm_entry.get("case_sensitive", None),
        "automation_id": str(norm_entry.get("automation_id") or ""),
        "role": role_int,
        "vectorized": bool(norm_entry.get("vectorized", False)),
        "sticky": int(norm_entry.get("sticky", 0)),
        "cooldown": int(norm_entry.get("cooldown", 0)),
        "delay": int(norm_entry.get("delay", 0)),
        "ignore_budget": bool(norm_entry.get("ignore_budget", False)),
        "outlet_name": str(norm_entry.get("outlet_name") or ""),
        "triggers": list(norm_entry.get("triggers") or []),
        "match_persona_description": bool(norm_entry.get("match_persona_description", False)),
        "match_character_description": bool(norm_entry.get("match_character_description", False)),
        "match_character_personality": bool(norm_entry.get("match_character_personality", False)),
        "match_character_depth_prompt": bool(norm_entry.get("match_character_depth_prompt", False)),
        "match_scenario": bool(norm_entry.get("match_scenario", False)),
        "match_creator_notes": bool(norm_entry.get("match_creator_notes", False)),
    }
    if isinstance(norm_entry.get("character_filter"), dict):
        ext["character_filter"] = norm_entry["character_filter"]
    return {
        **norm_entry.get("extra_fields", {}),
        "id": norm_entry["id"],
        "keys": list(norm_entry["keys"]),
        "secondary_keys": list(norm_entry["secondary_keys"]),
        "comment": norm_entry["comment"],
        "content": norm_entry["content"],
        "constant": bool(norm_entry["constant"]),
        "selective": bool(norm_entry["selective"]),
        "insertion_order": int(norm_entry["insertion_order"]),
        "enabled": bool(norm_entry["enabled"]),
        "position": cc_pos,
        "use_regex": bool(norm_entry["use_regex"]),
        "extensions": ext,
    }


def to_standalone_worldbook(norm_entries, meta):
    """Convert canonical lorebook entries list to standalone SillyTavern World Info JSON."""
    entries_obj = {}
    for idx, item in enumerate(norm_entries):
        st_pos = POSITION_STR_TO_ST_INT.get(item["position_mode"], 1)
        role_int = ROLE_STR_TO_INT.get(item["role"], 0)
        logic_int = SELECTIVE_LOGIC_TO_INT.get(item["selective_logic"], 0)
        rec = {
            "addMemo": True,
            **item.get("extra_fields", {}),
            "uid": item["id"],
            "key": list(item["keys"]),
            "use_regex": item["use_regex"],
            "keysecondary": list(item["secondary_keys"]),
            "comment": item["comment"],
            "content": item["content"],
            "constant": bool(item["constant"]),
            "vectorized": bool(item.get("vectorized", False)),
            "selective": bool(item["selective"]),
            "selectiveLogic": logic_int,
            "order": int(item["insertion_order"]),
            "position": st_pos,
            "disable": not bool(item["enabled"]),
            "excludeRecursion": bool(item["exclude_recursion"]),
            "preventRecursion": bool(item["prevent_recursion"]),
            "delayUntilRecursion": bool(item["delay_until_recursion"]),
            "probability": int(item["probability"]),
            "useProbability": bool(item.get("use_probability", True)),
            "depth": int(item["depth"]),
            "group": str(item.get("group") or ""),
            "groupOverride": bool(item.get("group_override", False)),
            "groupWeight": int(item.get("group_weight", 100)),
            "scanDepth": item.get("scan_depth", None),
            "caseSensitive": item.get("case_sensitive", None),
            "matchWholeWords": item.get("match_whole_words", None),
            "useGroupScoring": bool(item.get("use_group_scoring", False)),
            "automationId": str(item.get("automation_id") or ""),
            "role": role_int,
            "sticky": int(item.get("sticky", 0)),
            "cooldown": int(item.get("cooldown", 0)),
            "delay": int(item.get("delay", 0)),
            "ignoreBudget": bool(item.get("ignore_budget", False)),
            "outletName": str(item.get("outlet_name") or ""),
            "triggers": list(item.get("triggers") or []),
            "matchPersonaDescription": bool(item.get("match_persona_description", False)),
            "matchCharacterDescription": bool(item.get("match_character_description", False)),
            "matchCharacterPersonality": bool(item.get("match_character_personality", False)),
            "matchCharacterDepthPrompt": bool(item.get("match_character_depth_prompt", False)),
            "matchScenario": bool(item.get("match_scenario", False)),
            "matchCreatorNotes": bool(item.get("match_creator_notes", False)),
            "displayIndex": item.get("display_index", idx),
        }
        if item.get("extensions"):
            rec["extensions"] = item["extensions"]
        if isinstance(item.get("character_filter"), dict):
            rec["characterFilter"] = item["character_filter"]
        entries_obj[str(item["id"])] = rec
    return {**meta, "entries": entries_obj}


def normalize_regex_script(raw_script, idx=0):
    if not isinstance(raw_script, dict):
        raise ValueError(f"正则脚本 #{idx} 必须是 JSON 对象")
    placement = raw_script.get("placement")
    if not isinstance(placement, list) or not placement:
        placement = [2]
    placement = [int(x) for x in placement if isinstance(x, (int, float)) or str(x).isdigit()] or [2]
    return {
        "id": str(raw_script.get("id") or uuid.uuid4()),
        "scriptName": str(raw_script.get("scriptName") or f"角色局部正则 {idx + 1}").strip(),
        "findRegex": str(raw_script.get("findRegex") or ""),
        "replaceString": str(raw_script.get("replaceString") or ""),
        "trimStrings": [str(s) for s in (raw_script.get("trimStrings") or [])],
        "placement": placement,
        "disabled": bool(raw_script.get("disabled", False)),
        "markdownOnly": bool(raw_script.get("markdownOnly", True)),
        "promptOnly": bool(raw_script.get("promptOnly", False)),
        "runOnEdit": bool(raw_script.get("runOnEdit", True)),
        "substituteRegex": int(raw_script.get("substituteRegex", 0) or 0),
        "minDepth": raw_script.get("minDepth", None),
        "maxDepth": raw_script.get("maxDepth", None),
    }


def extract_lorebook_entries_from_any(book_obj):
    items = book_obj.get("lorebook_entries", book_obj.get("entries")) if isinstance(book_obj, dict) else book_obj
    if isinstance(items, dict):
        def _sort_key(kv):
            k, v = kv
            if isinstance(v, dict) and isinstance(v.get("displayIndex"), int):
                return (0, v["displayIndex"])
            return (1, int(k) if str(k).isdigit() else 999999, str(k))

        items = [{"uid": k, **v} for k, v in sorted(items.items(), key=_sort_key) if isinstance(v, dict)]
    if not isinstance(items, list):
        return []
    entries = [normalize_lorebook_entry(e, i) for i, e in enumerate(items) if isinstance(e, dict)]
    seen = set()
    next_id = count(max((e["id"] for e in entries), default=-1) + 1)
    for entry in entries:
        if entry["id"] in seen:
            entry["id"] = next(next_id)
        seen.add(entry["id"])
    return entries


def normalize_lorebook_meta(book, default_name):
    return {
        **{k: v for k, v in book.items() if k not in ("kind", "entries", "lorebook_entries", "lorebook_meta")},
        "name": str(book.get("name") or default_name).strip(),
        "description": str(book.get("description") or ""),
        "scan_depth": int(book["scan_depth"]) if book.get("scan_depth") not in (None, "") else 4,
        "token_budget": int(book["token_budget"]) if book.get("token_budget") not in (None, "") else 20000,
        "recursive_scanning": bool(book.get("recursive_scanning", False)),
    }


def normalize_card_dict(raw_obj):
    """Normalize V1 / V2 / V3 card JSON (or standalone worldbook JSON) into canonical structure."""
    if not isinstance(raw_obj, dict):
        raise ValueError("角色卡数据必须是 JSON 对象")

    if raw_obj.get("kind") == "worldbook" or ("entries" in raw_obj and "data" not in raw_obj and "first_mes" not in raw_obj):
        book = raw_obj.get("lorebook_meta", raw_obj)
        name = str(raw_obj.get("name") or book.get("name") or "独立世界书").strip()
        return {
            "kind": "worldbook",
            "name": name,
            "lorebook_meta": {**normalize_lorebook_meta(book, name), "name": name},
            "lorebook_entries": extract_lorebook_entries_from_any(raw_obj),
        }

    data = raw_obj.get("data") if isinstance(raw_obj.get("data"), dict) else {}
    ext = data.get("extensions") if isinstance(data.get("extensions"), dict) else {}
    if not ext and isinstance(raw_obj.get("extensions"), dict):
        ext = raw_obj["extensions"]

    def pick_str(key, alt_key=None, default=""):
        val = data.get(key)
        if val is None and alt_key:
            val = data.get(alt_key)
        if val is None:
            val = raw_obj.get(key)
        if val is None and alt_key:
            val = raw_obj.get(alt_key)
        return str(val) if val is not None else default

    tags = data.get("tags") if isinstance(data.get("tags"), list) else (raw_obj.get("tags") if isinstance(raw_obj.get("tags"), list) else [])
    alt_greetings = data.get("alternate_greetings") if isinstance(data.get("alternate_greetings"), list) else (raw_obj.get("alternate_greetings") if isinstance(raw_obj.get("alternate_greetings"), list) else [])
    group_greetings = data.get("group_only_greetings") if isinstance(data.get("group_only_greetings"), list) else (raw_obj.get("group_only_greetings") if isinstance(raw_obj.get("group_only_greetings"), list) else [])

    raw_depth_prompt = ext.get("depth_prompt") if isinstance(ext.get("depth_prompt"), dict) else (raw_obj.get("depth_prompt") if isinstance(raw_obj.get("depth_prompt"), dict) else {})
    depth_prompt = {
        "prompt": str(raw_depth_prompt.get("prompt") or ""),
        "depth": int(raw_depth_prompt.get("depth", 4) if raw_depth_prompt.get("depth") is not None else 4),
        "role": str(raw_depth_prompt.get("role") or "system").lower(),
    }
    if depth_prompt["role"] not in ROLE_STR_TO_INT:
        depth_prompt["role"] = "system"

    if isinstance(raw_obj.get("lorebook_entries"), list):
        lorebook_entries = extract_lorebook_entries_from_any(raw_obj["lorebook_entries"])
        book = raw_obj.get("lorebook_meta") if isinstance(raw_obj.get("lorebook_meta"), dict) else {}
    else:
        book = data.get("character_book") if isinstance(data.get("character_book"), dict) else raw_obj.get("character_book")
        lorebook_entries = extract_lorebook_entries_from_any(book)

    lorebook_meta = normalize_lorebook_meta(book or {}, f"{pick_str('name', default='角色')}世界书")

    raw_regex = raw_obj.get("regex_scripts") if isinstance(raw_obj.get("regex_scripts"), list) else (ext.get("regex_scripts") if isinstance(ext.get("regex_scripts"), list) else [])
    regex_scripts = [normalize_regex_script(r, i) for i, r in enumerate(raw_regex) if isinstance(r, dict)]

    preserved_ext = {
        k: v
        for k, v in ext.items()
        if k not in ("talkativeness", "fav", "depth_prompt", "regex_scripts")
    }
    if isinstance(raw_obj.get("extra_extensions"), dict):
        preserved_ext = {**preserved_ext, **raw_obj["extra_extensions"]}

    metadata = data or raw_obj
    v3_fields = {key: metadata[key] for key in CCV3_METADATA if key in metadata}
    if isinstance(metadata.get("assets"), list):
        v3_fields["assets"] = [
            asset for asset in metadata["assets"]
            if isinstance(asset, dict) and asset.get("uri") and asset["uri"] != "ccdefault:" and not _extract_embedded_zip_rel(asset["uri"])
        ]
    charx_assets = raw_obj.get("charx_assets") if isinstance(raw_obj.get("charx_assets"), list) else []

    return {
        "kind": "card",
        **v3_fields,
        "name": pick_str("name", default="未命名角色").strip() or "未命名角色",
        "description": pick_str("description"),
        "personality": pick_str("personality"),
        "scenario": pick_str("scenario"),
        "first_mes": pick_str("first_mes"),
        "mes_example": pick_str("mes_example"),
        "creator_notes": pick_str("creator_notes", "creatorcomment"),
        "system_prompt": pick_str("system_prompt"),
        "post_history_instructions": pick_str("post_history_instructions"),
        "alternate_greetings": [str(g) for g in alt_greetings],
        "group_only_greetings": [str(g) for g in group_greetings if str(g).strip()],
        "tags": [str(t).strip() for t in tags if str(t).strip()],
        "creator": pick_str("creator"),
        "character_version": pick_str("character_version", default="1.0.0") or "1.0.0",
        "talkativeness": ext.get("talkativeness", raw_obj.get("talkativeness", "0.5")),
        "fav": bool(ext.get("fav", raw_obj.get("fav", False))),
        "depth_prompt": depth_prompt,
        "lorebook_meta": lorebook_meta,
        "lorebook_entries": lorebook_entries,
        "regex_scripts": regex_scripts,
        "extra_extensions": preserved_ext,
        "charx_assets": charx_assets,
        "creation_date": data.get("creation_date") or raw_obj.get("creation_date"),
    }


def _sanitize_zip_rel_path(rel_path):
    clean = str(rel_path or "").replace("\\", "/").lstrip("/")
    parts = [p for p in clean.split("/") if p and p not in (".", "..")]
    if not parts:
        return ""
    safe_parts = [re.sub(r'[<>:"|?*\x00-\x1f]+', "_", p) for p in parts]
    return "/".join(safe_parts)


def _extract_embedded_zip_rel(uri):
    s = str(uri or "").strip()
    for prefix in CHARX_URI_PREFIXES:
        if s.startswith(prefix):
            return _sanitize_zip_rel_path(s[len(prefix) :])
    return ""


def load_input_file(input_path):
    """Load .png, .charx (including SFX/hybrid ZIP), or .json into (canonical_dict, clean_png_bytes_or_None, extra_charx_blobs)."""
    p = Path(input_path)
    if not p.is_file():
        raise ValueError(f"找不到输入文件：{input_path}")
    suffix = p.suffix.lower()
    raw = p.read_bytes()

    if (suffix == ".png" or raw.startswith(PNG_SIG)) and suffix != ".charx":
        parsed = parse_png_card(raw)
        card_raw = parsed["ccv3"] or parsed["chara"]
        if not card_raw:
            raise ValueError(f"PNG 文件中未检测到 chara 或 ccv3 角色卡数据块：{input_path}")
        if parsed["ccv3"] and parsed["chara"]:
            v3_data = parsed["ccv3"].get("data") if isinstance(parsed["ccv3"].get("data"), dict) else {}
            v2_data = parsed["chara"].get("data") if isinstance(parsed["chara"].get("data"), dict) else parsed["chara"]
            for k, v in v2_data.items():
                if k not in v3_data or v3_data[k] in (None, "", []):
                    v3_data[k] = v
        return normalize_card_dict(card_raw), parsed["clean_png"], {}

    zip_offset = raw.find(ZIP_SIG) if (suffix == ".charx" or raw[:4] == ZIP_SIG) else -1
    if zip_offset >= 0:
        zip_buf = raw[zip_offset:]
        with zipfile.ZipFile(io.BytesIO(zip_buf), "r") as zf:
            names = zf.namelist()
            if "card.json" not in names:
                raise ValueError("CHARX 压缩包内缺少根目录 card.json")
            card_raw = json.loads(zf.read("card.json").decode("utf-8-sig"))
            icon_bytes = None
            icon_zip_path = ""
            extra_blobs = {}
            charx_assets_meta = []

            data_assets = (card_raw.get("data") or {}).get("assets") or []
            for asset in data_assets:
                if not isinstance(asset, dict):
                    continue
                rel_z = _extract_embedded_zip_rel(asset.get("uri"))
                a_type = str(asset.get("type") or "").strip().lower()
                if rel_z and rel_z in names:
                    blob = zf.read(rel_z)
                    if icon_bytes is None and a_type in ("icon", "main", ""):
                        if blob.startswith(PNG_SIG):
                            icon_bytes = blob
                            icon_zip_path = rel_z
                            continue
                    extra_blobs[rel_z] = blob
                    charx_assets_meta.append({
                        "type": asset.get("type") or "misc",
                        "name": asset.get("name") or Path(rel_z).stem,
                        "ext": asset.get("ext") or Path(rel_z).suffix.lstrip(".") or "png",
                        "zip_path": rel_z,
                    })

            # Also preserve any additional non-OSX files under assets/ not listed in data.assets
            known_paths = {icon_zip_path, *extra_blobs.keys(), "card.json"}
            for n in names:
                if n.endswith("/") or n.startswith("__MACOSX") or n in known_paths:
                    continue
                safe_n = _sanitize_zip_rel_path(n)
                if not safe_n:
                    continue
                blob = zf.read(n)
                if icon_bytes is None and n.lower().endswith(".png") and blob.startswith(PNG_SIG):
                    icon_bytes = blob
                    continue
                if safe_n.startswith("assets/") or safe_n.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp3", ".ogg", ".wav")):
                    extra_blobs[safe_n] = blob
                    charx_assets_meta.append({
                        "type": "emotion" if "emotion" in safe_n.lower() or "sprite" in safe_n.lower() else ("background" if "bg" in safe_n.lower() or "background" in safe_n.lower() else "misc"),
                        "name": Path(safe_n).stem,
                        "ext": Path(safe_n).suffix.lstrip(".") or "bin",
                        "zip_path": safe_n,
                    })

            norm_card = normalize_card_dict(card_raw)
            norm_card["charx_assets"] = charx_assets_meta
            return norm_card, icon_bytes, extra_blobs

    text = raw.decode("utf-8-sig")
    obj = json.loads(text)
    return normalize_card_dict(obj), None, {}


def write_source_project(source_dir, card, clean_png=None, extra_charx_blobs=None):
    """Unpack canonical card or worldbook into clean, human- & diff-friendly project files."""
    src = Path(source_dir)
    src.mkdir(parents=True, exist_ok=True)
    (src / "greetings").mkdir(exist_ok=True)
    (src / "lorebook").mkdir(exist_ok=True)
    (src / "regex").mkdir(exist_ok=True)
    (src / "assets").mkdir(exist_ok=True)

    written = []

    def write_txt(rel, content):
        target = src / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("w", encoding="utf-8", newline="\n") as f:
            f.write(content)
        written.append(rel)

    if card.get("kind") == "worldbook":
        write_txt("lorebook/meta.json", json.dumps(card["lorebook_meta"], ensure_ascii=False, indent=2) + "\n")
        write_txt("lorebook/entries.json", json.dumps(card["lorebook_entries"], ensure_ascii=False, indent=2) + "\n")
        return written

    extra_ext = dict(card.get("extra_extensions") or {})
    tavern_helper_data = extra_ext.pop("tavern_helper", None)

    manifest = {
        "name": card["name"],
        "creator": card.get("creator", ""),
        "character_version": card.get("character_version", "1.0.0"),
        "tags": card.get("tags", []),
        "talkativeness": card.get("talkativeness", "0.5"),
        "fav": card.get("fav", False),
        "depth_prompt": card.get("depth_prompt", {"prompt": "", "depth": 4, "role": "system"}),
        "lorebook_meta": card.get(
            "lorebook_meta",
            {
                "name": f"{card['name']}世界书",
                "description": "",
                "scan_depth": 4,
                "token_budget": 20000,
                "recursive_scanning": False,
            },
        ),
        "extra_extensions": extra_ext,
    }
    for key in (*CCV3_METADATA, "assets"):
        if key in card:
            manifest[key] = card[key]
    if card.get("charx_assets"):
        manifest["charx_assets"] = card["charx_assets"]
    if card.get("creation_date"):
        manifest["creation_date"] = card["creation_date"]

    write_txt("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    write_txt("description.md", card.get("description", ""))
    write_txt("personality.md", card.get("personality", ""))
    write_txt("scenario.md", card.get("scenario", ""))
    write_txt("system_prompt.md", card.get("system_prompt", ""))
    write_txt("post_history_instructions.md", card.get("post_history_instructions", ""))
    write_txt("creator_notes.md", card.get("creator_notes", ""))
    write_txt("mes_example.md", card.get("mes_example", ""))

    for old_g in (src / "greetings").glob("*.md"):
        old_g.unlink(missing_ok=True)
    write_txt("greetings/00_first_mes.md", card.get("first_mes", ""))
    for i, alt in enumerate(card.get("alternate_greetings", []), start=1):
        write_txt(f"greetings/{i:02d}_alt.md", alt)

    for old_gg in (src / "group_greetings").glob("*.md"):
        old_gg.unlink(missing_ok=True)
    for i, grp in enumerate(card.get("group_only_greetings", []), start=1):
        write_txt(f"group_greetings/{i:02d}_group.md", grp)

    write_txt("lorebook/entries.json", json.dumps(card.get("lorebook_entries", []), ensure_ascii=False, indent=2) + "\n")
    write_txt("regex/scripts.json", json.dumps(card.get("regex_scripts", []), ensure_ascii=False, indent=2) + "\n")

    if tavern_helper_data is not None:
        write_txt("tavern_helper/scripts.json", json.dumps(tavern_helper_data, ensure_ascii=False, indent=2) + "\n")
    else:
        (src / "tavern_helper" / "scripts.json").unlink(missing_ok=True)

    if clean_png:
        avatar_p = src / "assets" / "avatar.png"
        avatar_p.write_bytes(clean_png)
        written.append("assets/avatar.png")

    if isinstance(extra_charx_blobs, dict) and extra_charx_blobs:
        charx_root = (src / "assets" / "charx").resolve()
        for rel_z, blob in extra_charx_blobs.items():
            safe_rel = _sanitize_zip_rel_path(rel_z)
            if not safe_rel:
                continue
            dest = (charx_root / safe_rel).resolve()
            if str(dest).startswith(str(charx_root)):
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(blob)
                written.append(f"assets/charx/{safe_rel}")

    return written


def read_source_project(source_dir):
    """Assemble canonical card dict from an unpacked/initialized source project directory."""
    src = Path(source_dir)
    if not src.is_dir():
        raise ValueError(f"找不到源码目录：{source_dir}")

    manifest_path = src / "manifest.json"
    if not manifest_path.is_file():
        entries_only = src / "lorebook" / "entries.json"
        if entries_only.is_file():
            raw_entries = json.loads(entries_only.read_text(encoding="utf-8-sig"))
            meta_p = src / "lorebook" / "meta.json"
            meta = json.loads(meta_p.read_text(encoding="utf-8-sig")) if meta_p.is_file() else {}
            return normalize_card_dict({
                "kind": "worldbook",
                "name": meta.get("name") or src.name,
                "lorebook_meta": meta,
                "lorebook_entries": raw_entries,
            })
        raise ValueError(f"源码目录缺少 manifest.json：{source_dir}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8-sig"))

    def read_opt(rel):
        p = src / rel
        if not p.is_file():
            return ""
        return p.read_text(encoding="utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")

    def read_greetings(folder):
        files = (p for p in (src / folder).glob("*") if p.is_file() and p.suffix.lower() == ".md")
        ordered = sorted(files, key=lambda p: re.sub(r"^\d+", lambda m: m[0].zfill(9), p.name.casefold()))
        return [p.read_text(encoding="utf-8-sig").replace("\r\n", "\n").replace("\r", "\n") for p in ordered]

    greetings = read_greetings("greetings")

    entries_path = src / "lorebook" / "entries.json"
    raw_entries = json.loads(entries_path.read_text(encoding="utf-8-sig")) if entries_path.is_file() else []

    regex_path = src / "regex" / "scripts.json"
    raw_regex = []
    if regex_path.is_file():
        parsed_r = json.loads(regex_path.read_text(encoding="utf-8-sig"))
        if isinstance(parsed_r, list):
            raw_regex = parsed_r
    regex_scripts = [normalize_regex_script(r, i) for i, r in enumerate(raw_regex)]

    extra_extensions = dict(manifest.get("extra_extensions") if isinstance(manifest.get("extra_extensions"), dict) else {})
    th_path = src / "tavern_helper" / "scripts.json"
    if th_path.is_file():
        try:
            th_data = json.loads(th_path.read_text(encoding="utf-8-sig"))
        except json.JSONDecodeError as exc:
            raise ValueError(f"tavern_helper/scripts.json JSON 格式无效：{exc}") from exc
        if not isinstance(th_data, (dict, list)):
            raise ValueError("tavern_helper/scripts.json 必须是 JSON 对象或键值对数组")
        extra_extensions["tavern_helper"] = th_data

    raw_dp = manifest.get("depth_prompt") if isinstance(manifest.get("depth_prompt"), dict) else {}
    depth_prompt = {
        "prompt": str(raw_dp.get("prompt") or ""),
        "depth": int(raw_dp.get("depth", 4) if raw_dp.get("depth") is not None else 4),
        "role": str(raw_dp.get("role") or "system").lower(),
    }
    if depth_prompt["role"] not in ROLE_STR_TO_INT:
        depth_prompt["role"] = "system"

    raw_lm = manifest.get("lorebook_meta") if isinstance(manifest.get("lorebook_meta"), dict) else {}
    name_str = str(manifest.get("name") or "未命名角色").strip() or "未命名角色"

    charx_assets = manifest.get("charx_assets") if isinstance(manifest.get("charx_assets"), list) else []

    return {
        "kind": "card",
        **{k: manifest[k] for k in (*CCV3_METADATA, "assets") if k in manifest},
        "name": name_str,
        "description": read_opt("description.md"),
        "personality": read_opt("personality.md"),
        "scenario": read_opt("scenario.md"),
        "first_mes": greetings[0] if greetings else read_opt("first_mes.md"),
        "mes_example": read_opt("mes_example.md"),
        "creator_notes": read_opt("creator_notes.md"),
        "system_prompt": read_opt("system_prompt.md"),
        "post_history_instructions": read_opt("post_history_instructions.md"),
        "alternate_greetings": greetings[1:],
        "group_only_greetings": [g for g in read_greetings("group_greetings") if g.strip()],
        "tags": [str(t).strip() for t in (manifest.get("tags") or []) if str(t).strip()],
        "creator": str(manifest.get("creator") or "").strip(),
        "character_version": str(manifest.get("character_version") or "1.0.0").strip() or "1.0.0",
        "talkativeness": manifest.get("talkativeness", "0.5"),
        "fav": bool(manifest.get("fav", False)),
        "depth_prompt": depth_prompt,
        "lorebook_meta": normalize_lorebook_meta(raw_lm, f"{name_str}世界书"),
        "lorebook_entries": extract_lorebook_entries_from_any(raw_entries),
        "regex_scripts": regex_scripts,
        "extra_extensions": extra_extensions,
        "charx_assets": charx_assets,
        "creation_date": manifest.get("creation_date"),
    }


def _match_single_key(key_str, text, case_sensitive=False, match_whole_words=False):
    ks = str(key_str or "").strip()
    if not ks:
        return False
    if _is_js_regex_key(ks):
        rx = _compile_js_regex_to_python(ks, case_sensitive_default=case_sensitive)
        return bool(rx and rx.search(text))
    if match_whole_words and not CJK_OR_KANA_RE.search(ks):
        flags = 0 if case_sensitive else re.IGNORECASE
        pat = r"(?<![0-9A-Za-z_])" + re.escape(ks) + r"(?![0-9A-Za-z_])"
        return bool(re.search(pat, text, flags))
    if case_sensitive:
        return ks in text
    return ks.casefold() in text.casefold()


def _entry_matches_corpus(entry, text):
    if not text:
        return False
    cs = bool(entry.get("case_sensitive"))
    mww = bool(entry.get("match_whole_words", False))
    keys = entry.get("keys") or []
    primary_hit = any(_match_single_key(k, text, cs, mww) for k in keys)
    if not primary_hit:
        return False
    sec_keys = entry.get("secondary_keys") or []
    if not entry.get("selective") or not sec_keys:
        return True
    logic = str(entry.get("selective_logic") or "AND_ANY").upper()
    hits = [_match_single_key(sk, text, cs, mww) for sk in sec_keys]
    if logic == "AND_ALL":
        return all(hits)
    if logic == "NOT_ANY":
        return not any(hits)
    if logic == "NOT_ALL":
        return not all(hits)
    return any(hits)


def _detect_lorebook_recursion_hazards(enabled_entries):
    """Detect cycle / chain-explosion hazards and unreachable delay_until_recursion entries."""
    warnings = []
    advisories = []
    nodes = [
        (i, e)
        for i, e in enumerate(enabled_entries)
        if not e.get("constant") and (e.get("keys") or [])
    ]
    if not nodes:
        return warnings, advisories

    adj = {i: [] for i, _ in nodes}
    incoming_counts = {i: 0 for i, _ in nodes}
    titles = {i: (e.get("comment") or f"条目 #{i + 1}") for i, e in nodes}

    if len(nodes) >= 2:
        for src_i, src_e in nodes:
            if src_e.get("prevent_recursion"):
                continue
            body = src_e.get("content") or ""
            if not body.strip():
                continue
            for dst_i, dst_e in nodes:
                if dst_i == src_i or dst_e.get("exclude_recursion"):
                    continue
                if _entry_matches_corpus(dst_e, body):
                    adj[src_i].append(dst_i)
                    incoming_counts[dst_i] += 1

        reported_cycles = set()
        for a in adj:
            for b in adj[a]:
                if a in adj.get(b, []):
                    pair = tuple(sorted((a, b)))
                    if pair not in reported_cycles:
                        reported_cycles.add(pair)
                        warnings.append(
                            f"世界书存在双向递归互拉循环：「{titles[a]}」<->「{titles[b]}」，开启递归扫描时会相互唤醒，建议勾选 prevent_recursion 或移除正文中的触发词。"
                        )

        for start in adj:
            visited = {start}
            frontier = list(adj[start])
            while frontier:
                nxt = frontier.pop(0)
                if nxt in visited:
                    continue
                visited.add(nxt)
                for nb in adj.get(nxt, []):
                    if nb not in visited:
                        frontier.append(nb)
            pulled = len(visited) - 1
            if pulled >= 4:
                warnings.append(
                    f"世界书递归链过深：「{titles[start]}」单条触发后会链式拉起另外 {pulled} 条世界书，极易瞬间挤爆 Token 预算，建议为该条目开启 prevent_recursion。"
                )
                break

    for dst_i, dst_e in nodes:
        if dst_e.get("delay_until_recursion") and incoming_counts[dst_i] == 0:
            advisories.append(
                f"世界书「{titles[dst_i]}」开启了 delay_until_recursion，但未检测到任何其他条目正文能递归拉起它（入度为 0），开启递归后可能永远不会被触发。"
            )
    return warnings, advisories


def _strip_code_fence(text):
    s = str(text or "").strip()
    m = re.match(r"^```[A-Za-z0-9_-]*\s*\n([\s\S]*?)\n```\s*$", s)
    return m.group(1).strip() if m else s


def _validate_initvar_content(title, content):
    """Validate [InitVar] content as non-empty JSON or simple YAML key-value structure."""
    body = _strip_code_fence(content)
    if not body:
        return f"世界书「{title}」[InitVar] 初始化内容为空。"
    try:
        json.loads(body)
        return None
    except json.JSONDecodeError:
        if re.search(r"^\s*[^:#\s][^:]*:\s*", body, re.M):
            return None
        return f"世界书「{title}」[InitVar] 内容既不是有效 JSON，也未检测到有效的 YAML 键值结构。"


EJS_TOKEN_RE = re.compile(r"<%%|%%>|<%[-_=#]?|[-_]?%>")


def _check_ejs_delimiters(targets):
    """Check balanced `<% ... %>` EJS delimiters (including same-line & multiline tags and inverted order)."""
    has_ejs = False
    warnings = []
    for label, text in targets:
        if not text:
            continue
        opens = 0
        closes = 0
        depth = 0
        inverted = False
        for m in EJS_TOKEN_RE.finditer(text):
            tok = m.group(0)
            if tok in ("<%%", "%%>"):
                continue
            if tok.startswith("<%"):
                opens += 1
                depth += 1
            else:
                closes += 1
                depth -= 1
                if depth < 0:
                    inverted = True
        if opens or closes:
            has_ejs = True
            if opens != closes or inverted:
                detail = f"检测到 {opens} 个 `<%` 与 {closes} 个 `%>`"
                if inverted and opens == closes:
                    detail += "，且存在闭合顺序倒置"
                warnings.append(
                    f"{label} 的 EJS 模板分隔符未成对闭合（{detail}），导入 ST-Prompt-Template 后可能触发解析错误。"
                )
    return has_ejs, warnings


def validate_card_or_worldbook(item):
    """Run deterministic schema, token budget, recursion graph, macro, anti-AI-flavor, and anti-user-hijack checks."""
    errors = []
    warnings = []
    advisories = []

    entries = item.get("lorebook_entries", [])
    enabled_entries = [e for e in entries if e.get("enabled", True)]
    constant_entries = [e for e in enabled_entries if e.get("constant")]
    triggered_entries = [e for e in enabled_entries if not e.get("constant")]

    const_lore_tokens = sum(estimate_tokens(e.get("content", "")) for e in constant_entries)
    trig_token_list = [estimate_tokens(e.get("content", "")) for e in triggered_entries]

    for idx, entry in enumerate(entries):
        title = entry.get("comment") or f"条目 #{idx + 1}"
        if "[initvar]" in title.lower():
            init_err = _validate_initvar_content(title, entry.get("content", ""))
            if init_err:
                errors.append(init_err)

    for idx, entry in enumerate(enabled_entries):
        title = entry.get("comment") or f"条目 #{idx + 1}"
        title_low = title.lower()
        content = entry.get("content", "")
        if not content.strip() and not any(tag in title for tag in ("User档案", "User", "总结")):
            warnings.append(f"世界书「{title}」正文为空。")
        if (entry.get("secondary_keys") or []) and not entry.get("selective"):
            warnings.append(
                f"世界书「{title}」配置了次级关键词 (secondary_keys) 但未开启 selective，次级过滤不会生效。"
            )
        if not entry.get("constant"):
            keys = entry.get("keys") or []
            if not keys and not any(tag in title_low for tag in MVU_SPECIAL_TAGS):
                warnings.append(f"非常驻世界书「{title}」未配置任何触发关键词（keys 为空，在酒馆中永远不会触发）。")
            broad_hits = []
            for k in keys:
                ks = str(k).strip()
                if _is_js_regex_key(ks):
                    last_slash = ks.rfind("/")
                    pat_body = ks[1:last_slash]
                    flags_str = ks[last_slash + 1 :]
                    invalid_flags = set(flags_str) - JS_REGEX_ALLOWED_FLAGS
                    if invalid_flags:
                        errors.append(f"世界书「{title}」正则触发词 `{ks}` 含有非法标志：{''.join(sorted(invalid_flags))}")
                    if not pat_body:
                        errors.append(f"世界书「{title}」正则触发词 `{ks}` 内容为空。")
                    elif not invalid_flags and not re.search(r"\\[pP]\{", pat_body):
                        py_flags = 0
                        if "i" in flags_str:
                            py_flags |= re.IGNORECASE
                        if "m" in flags_str:
                            py_flags |= re.MULTILINE
                        if "s" in flags_str:
                            py_flags |= re.DOTALL
                        try:
                            re.compile(pat_body, py_flags)
                        except re.error as exc:
                            warnings.append(f"世界书「{title}」正则触发词 `{ks}` 语法无效或无法编译：{exc}")
                else:
                    if ks.casefold() in BROAD_STOPWORD_KEYS or (len(ks) == 1 and ord(ks) > 127):
                        broad_hits.append(ks)
            for sk in entry.get("secondary_keys") or []:
                sks = str(sk).strip()
                if _is_js_regex_key(sks):
                    last_slash = sks.rfind("/")
                    pat_body = sks[1:last_slash]
                    flags_str = sks[last_slash + 1 :]
                    invalid_flags = set(flags_str) - JS_REGEX_ALLOWED_FLAGS
                    if invalid_flags:
                        errors.append(f"世界书「{title}」次级正则触发词 `{sks}` 含有非法标志：{''.join(sorted(invalid_flags))}")
                    elif pat_body and not re.search(r"\\[pP]\{", pat_body):
                        py_flags = 0
                        if "i" in flags_str:
                            py_flags |= re.IGNORECASE
                        if "m" in flags_str:
                            py_flags |= re.MULTILINE
                        if "s" in flags_str:
                            py_flags |= re.DOTALL
                        try:
                            re.compile(pat_body, py_flags)
                        except re.error as exc:
                            warnings.append(f"世界书「{title}」次级正则触发词 `{sks}` 语法无效或无法编译：{exc}")
            has_selective_guard = bool(entry.get("selective")) and bool(entry.get("secondary_keys"))
            if broad_hits and not has_selective_guard:
                warnings.append(
                    f"世界书「{title}」包含过宽/单字触发词 `{broad_hits[0]}` 且未启用 selective + secondary_keys 组合过滤，极易引发每轮误触发，建议改为双字以上专有名词、正则或配合次级关键词。"
                )

    rec_warnings, rec_advisories = _detect_lorebook_recursion_hazards(enabled_entries)
    warnings.extend(rec_warnings)
    advisories.extend(rec_advisories)

    if item.get("kind") == "worldbook":
        wb_ejs_targets = [
            (f"世界书「{e.get('comment') or f'条目 #{i + 1}'}」", e.get("content", ""))
            for i, e in enumerate(enabled_entries)
        ]
        wb_has_ejs, wb_ejs_warnings = _check_ejs_delimiters(wb_ejs_targets)
        warnings.extend(wb_ejs_warnings)
        return {
            "valid": len(errors) == 0,
            "kind": "worldbook",
            "has_ejs": wb_has_ejs,
            "errors": errors,
            "warnings": warnings,
            "advisories": advisories,
            "token_report": {
                "permanent_total_tokens": const_lore_tokens,
                "constant_lorebook_tokens": const_lore_tokens,
                "lorebook_entries_triggered": len(triggered_entries),
                "triggered_lorebook_tokens_pool": sum(trig_token_list),
                "max_single_entry_tokens": max(trig_token_list + [const_lore_tokens, 0]),
                "entry_count_total": len(entries),
                "entry_count_constant": len(constant_entries),
                "entry_count_triggered": len(triggered_entries),
                "has_ejs": wb_has_ejs,
            },
        }

    name = str(item.get("name") or "").strip()
    if not name:
        errors.append("角色名称 (name) 不能为空。")

    desc = item.get("description", "")
    pers = item.get("personality", "")
    scen = item.get("scenario", "")
    sys_p = item.get("system_prompt", "")
    phi = item.get("post_history_instructions", "")
    dp_text = (item.get("depth_prompt") or {}).get("prompt", "")
    first_mes = item.get("first_mes", "")
    alt_greetings = item.get("alternate_greetings", [])
    mes_ex = item.get("mes_example", "")

    enabled_lore_chars = sum(len(str(e.get("content") or "").strip()) for e in enabled_entries)
    if len(desc.strip()) < 30 and enabled_lore_chars >= 80:
        advisories.append(
            f"检测到全世界书驱动卡架构 (worldbook_first)：主设定区精简/留空（{len(desc.strip())} 字），核心内容由启用世界书承载（共 {enabled_lore_chars} 字）。"
        )
    elif not desc.strip() and not first_mes.strip() and not any(g.strip() for g in alt_greetings) and not enabled_entries:
        errors.append("主设定、开场与启用的世界书不能同时为空。")
    if not first_mes.strip():
        warnings.append("主开场白 (greetings/00_first_mes.md) 为空，建议提供至少一条具有场景代入感的开场白。")

    ejs_targets = [
        ("description.md", desc),
        ("greetings/00_first_mes.md", first_mes),
    ] + [(f"greetings/{i:02d}_alt.md", g) for i, g in enumerate(alt_greetings, start=1)] + [
        (f"世界书「{e.get('comment') or f'条目 #{i + 1}'}」", e.get("content", ""))
        for i, e in enumerate(enabled_entries)
    ]
    has_ejs, ejs_warnings = _check_ejs_delimiters(ejs_targets)
    warnings.extend(ejs_warnings)

    desc_tokens = estimate_tokens(desc)
    base_perm_tokens = (
        desc_tokens
        + estimate_tokens(pers)
        + estimate_tokens(scen)
        + estimate_tokens(sys_p)
        + estimate_tokens(phi)
        + estimate_tokens(dp_text)
    )
    permanent_total = base_perm_tokens + const_lore_tokens

    # Token budget is strictly advisory (<= 20,000 recommended), NEVER a hard limit or strict blocker!
    if permanent_total > 20000:
        advisories.append(
            f"永驻上下文当前约 {permanent_total} Tokens（角色设定 {base_perm_tokens} + 常驻蓝灯世界书 {const_lore_tokens}），高于 20,000 Tokens 建议参考线（仅作体积提示，不限制大型卡正常打包）。"
        )

    macro_scan_fields = [
        ("description.md", desc),
        ("scenario.md", scen),
        ("greetings/00_first_mes.md", first_mes),
        ("mes_example.md", mes_ex),
        ("depth_prompt", dp_text),
    ] + [(f"greetings/{i:02d}_alt.md", g) for i, g in enumerate(alt_greetings, start=1)]

    single_macro_re = re.compile(r"(?<!\{)\{(char|user)\}(?!\})", re.I)
    for label, text in macro_scan_fields:
        if not text:
            continue
        if single_macro_re.search(text):
            warnings.append(f"{label} 中检测到单花括号宏 `{{char}}`/`{{user}}` 的疑似漏写（应为双花括号 `{{{{char}}}}` / `{{{{user}}}}`）。")

    if mes_ex.strip() and "<START>" not in mes_ex:
        warnings.append("mes_example.md 未包含 `<START>` 分隔符，建议在每组示例对话开头加上 `<START>` 以便酒馆按块弹性裁剪。")

    literary_fields = [
        ("description.md", desc),
        ("greetings/00_first_mes.md", first_mes),
        ("mes_example.md", mes_ex),
    ] + [(f"greetings/{i:02d}_alt.md", g) for i, g in enumerate(alt_greetings, start=1)]

    ai_flavor_hits = []
    for label, text in literary_fields:
        if not text:
            continue
        em_dash_count = text.count("——")
        char_len = max(1, len(text))
        density = em_dash_count * 1000.0 / char_len
        if em_dash_count >= 4 and density > 3.2:
            msg = f"{label} 破折号 `——` 密度偏高（共 {em_dash_count} 处，约 {density:.1f} 处/千字），建议改用短句和动作衔接以消除翻译腔。"
            warnings.append(msg)
            ai_flavor_hits.append({"field": label, "rule": "破折号密度过高", "count": em_dash_count})

        for rule_name, regex in AI_CLICHE_PATTERNS:
            matches = regex.findall(text)
            if matches:
                sample = matches[0] if isinstance(matches[0], str) else str(matches[0])
                msg = f"{label} 检测到高频 AI 套话【{rule_name}】（命中 {len(matches)} 处，如“{sample}”），建议替换为贴合人物身份的具体细节动作。"
                warnings.append(msg)
                ai_flavor_hits.append({"field": label, "rule": rule_name, "count": len(matches), "sample": sample})

    greeting_fields = [("greetings/00_first_mes.md", first_mes)] + [
        (f"greetings/{i:02d}_alt.md", g) for i, g in enumerate(alt_greetings, start=1)
    ]
    for label, text in greeting_fields:
        if not text:
            continue
        for rule_name, regex in USER_HIJACK_PATTERNS:
            m = regex.search(text)
            if m:
                warnings.append(
                    f"{label} 疑似存在越权代控玩家风险【{rule_name}】（片段：“{m.group(0)[:28]}”），请确认未替 `{{{{user}}}}` 说台词或做心理决定。"
                )

    regex_scripts = item.get("regex_scripts", [])
    for idx, rs in enumerate(regex_scripts):
        sname = rs.get("scriptName") or f"正则 #{idx + 1}"
        find_rx = str(rs.get("findRegex") or "").strip()
        if bool(rs.get("disabled")):
            if not find_rx:
                advisories.append(f"已停用的局部正则「{sname}」尚未填写 findRegex（停用状态下不影响打包）。")
            continue
        if not find_rx:
            errors.append(f"局部正则「{sname}」的 findRegex 不能为空。")
        elif _is_js_regex_key(find_rx):
            last_slash = find_rx.rfind("/")
            pat_body = find_rx[1:last_slash]
            flags_str = find_rx[last_slash + 1 :]
            invalid_flags = set(flags_str) - JS_REGEX_ALLOWED_FLAGS
            if invalid_flags:
                errors.append(f"局部正则「{sname}」含有非法正则标志：{''.join(sorted(invalid_flags))}")
            if not pat_body:
                errors.append(f"局部正则「{sname}」正则表达式主体为空。")
            elif not re.search(r"\\[pP]\{", pat_body):
                py_flags = 0
                if "i" in flags_str:
                    py_flags |= re.IGNORECASE
                if "m" in flags_str:
                    py_flags |= re.MULTILINE
                if "s" in flags_str:
                    py_flags |= re.DOTALL
                try:
                    re.compile(pat_body, py_flags)
                except re.error as exc:
                    warnings.append(f"局部正则「{sname}」findRegex 在 Python 预检中无法编译（若含 JS 专属正则语法请在酒馆实测确认）：{exc}")
        elif not re.search(r"\\[pP]\{", find_rx):
            try:
                re.compile(find_rx)
            except re.error as exc:
                warnings.append(f"局部正则「{sname}」findRegex 在 Python 预检中无法编译（若含 JS 专属正则语法请在酒馆实测确认）：{exc}")

        if not rs.get("markdownOnly") and not rs.get("promptOnly"):
            warnings.append(f"局部正则「{sname}」同时关闭了 markdownOnly 与 promptOnly，该脚本既不修改显示也不修改提示词。")

        min_d = rs.get("minDepth")
        max_d = rs.get("maxDepth")
        if min_d is not None and max_d is not None:
            try:
                if float(min_d) > float(max_d):
                    warnings.append(f"局部正则「{sname}」的 minDepth ({min_d}) 大于 maxDepth ({max_d})，将永远不会生效。")
            except (TypeError, ValueError):
                pass

        if not rs.get("markdownOnly") and HTML_LEAK_RE.search(str(rs.get("replaceString") or "")):
            warnings.append(f"局部正则「{sname}」replaceString 含 HTML 标签但未开启 markdownOnly，可能向大模型泄露前端标签并浪费 Token，请改为 markdownOnly: true, promptOnly: false。")

    # MVU consistency check
    all_titles_low = "\n".join(str(e.get("comment") or "").lower() for e in entries)
    rule_corpus_low = "\n".join(
        [
            str(e.get("content") or "") for e in enabled_entries
        ]
        + [desc, sys_p, phi, dp_text]
    ).lower()
    has_mvu_rules = (
        "<updatevariable>" in rule_corpus_low
        or "<json_patch>" in rule_corpus_low
        or "[mvu_update]" in all_titles_low
    )
    if has_mvu_rules:
        extra_ext_obj = item.get("extra_extensions") or {}
        th_scripts = _extract_tavern_helper_scripts(
            extra_ext_obj.get("tavern_helper") or extra_ext_obj.get("TavernHelper")
        )
        has_zod_init = any(
            isinstance(sc, dict) and "registerMvuSchema" in str(sc.get("content") or "")
            for sc in th_scripts
        )
        has_initvar = "[initvar]" in all_titles_low
        if not has_initvar and not has_zod_init:
            warnings.append("检测到 MVU 变量更新规则，但缺少 [InitVar] 初始变量条目或 registerMvuSchema Zod 初始化脚本。")
        has_mvu_regex = any(
            not rs.get("disabled")
            and re.search(r"updatevariable|<update\b|\\<update", str(rs.get("findRegex") or ""), re.I)
            for rs in regex_scripts
        )
        if not has_mvu_regex:
            warnings.append("检测到 MVU 变量更新规则，但缺少隐藏/剥离 <UpdateVariable> 或 <update> 的局部正则脚本。")

    dp_tokens = estimate_tokens(dp_text)
    phi_tokens = estimate_tokens(phi)
    alt_toks = [estimate_tokens(g) for g in alt_greetings]
    return {
        "valid": len(errors) == 0,
        "kind": "card",
        "name": name,
        "has_ejs": has_ejs,
        "errors": errors,
        "warnings": warnings,
        "advisories": advisories,
        "ai_flavor_hits": ai_flavor_hits,
        "token_report": {
            "permanent_total_tokens": permanent_total,
            "recommended_permanent_budget": 20000,
            "description_tokens": desc_tokens,
            "base_persona_tokens": base_perm_tokens,
            "depth_prompt_tokens": dp_tokens,
            "post_history_instructions_tokens": phi_tokens,
            "constant_lorebook_tokens": const_lore_tokens,
            "mes_example_tokens": estimate_tokens(mes_ex),
            "first_mes_tokens": estimate_tokens(first_mes),
            "alternate_greetings_count": len(alt_greetings),
            "alternate_greetings_avg_tokens": int(round(sum(alt_toks) / len(alt_toks))) if alt_toks else 0,
            "lorebook_entries_total": len(entries),
            "lorebook_entries_constant": len(constant_entries),
            "lorebook_entries_triggered": len(triggered_entries),
            "triggered_lorebook_tokens_pool": sum(trig_token_list),
            "regex_scripts_count": len(regex_scripts),
            "has_ejs": has_ejs,
        },
    }


def scan_cliches_interactive(item, *, categories=None, custom_terms=None):
    """Locate AI cliches / voice stock phrases with exact character offsets and surrounding context WITHOUT modifying any text."""
    enabled_cats = set(categories) if isinstance(categories, list) else set(CLICHE_CATEGORY_LABELS.keys())
    targets = []
    if item.get("kind") != "worldbook":
        targets.extend([
            ("field", "description", "角色核心设定 (description)", item.get("description", "")),
            ("field", "personality", "性格摘要 (personality)", item.get("personality", "")),
            ("field", "scenario", "舞台情境 (scenario)", item.get("scenario", "")),
            ("field", "first_mes", "主开场白 (#1)", item.get("first_mes", "")),
        ])
        for idx, alt in enumerate(item.get("alternate_greetings") or []):
            targets.append(("alt_greeting", idx, f"差分开场白 (#{idx + 1})", alt))
        targets.append(("field", "mes_example", "示例对话 (mes_example)", item.get("mes_example", "")))

    for idx, entry in enumerate(item.get("lorebook_entries") or []):
        title = entry.get("comment") or f"条目 #{idx + 1}"
        if not entry.get("enabled", True) and "[initvar]" in title.lower():
            continue
        targets.append(("lorebook", idx, f"世界书 #{idx + 1} · {title}", entry.get("content", "")))

    active_rules = [r for r in INTERACTIVE_CLICHE_RULES if r[0] in enabled_cats]
    if "custom" in enabled_cats and isinstance(custom_terms, list):
        for raw_term in custom_terms:
            term = str(raw_term or "").strip()
            if not term:
                continue
            if _is_js_regex_key(term):
                rx = _compile_js_regex_to_python(term)
            else:
                rx = re.compile(re.escape(term))
            if rx is not None:
                active_rules.append(("custom", f"自定义：{term[:20]}", rx, ""))

    hits = []
    counts = {k: 0 for k in CLICHE_CATEGORY_LABELS}
    seq = 0

    for t_type, t_key, t_label, text in targets:
        if not text:
            continue
        occupied = []
        for cat, rule_name, rx, default_rep in active_rules:
            for m in rx.finditer(text):
                s, e = m.start(), m.end()
                if s >= e:
                    continue
                # Prevent duplicate overlapping spans on the exact same range in the same target
                if any(not (e <= os_ or s >= oe_) for os_, oe_ in occupied):
                    continue
                occupied.append((s, e))
                matched = m.group(0)
                if default_rep == "__NEG_POS_EXTRACT_B__" and m.lastindex and m.lastindex >= 3:
                    suggested = m.group(3).strip()
                else:
                    suggested = default_rep

                ctx_start = max(0, s - 28)
                ctx_end = min(len(text), e + 28)
                before = ("…" if ctx_start > 0 else "") + text[ctx_start:s].replace("\n", " ")
                after = text[e:ctx_end].replace("\n", " ") + ("…" if ctx_end < len(text) else "")

                seq += 1
                counts[cat] = counts.get(cat, 0) + 1
                hits.append({
                    "hit_id": f"h_{seq}",
                    "category": cat,
                    "category_label": CLICHE_CATEGORY_LABELS.get(cat, cat),
                    "rule_name": rule_name,
                    "target_type": t_type,
                    "target_key": t_key,
                    "target_label": t_label,
                    "start": s,
                    "end": e,
                    "matched_text": matched,
                    "context_before": before,
                    "context_after": after,
                    "suggested_replacement": suggested,
                })

    # Sort hits cleanly in document reading order
    target_order = {(t[0], str(t[1])): idx for idx, t in enumerate(targets)}
    hits.sort(key=lambda h: (target_order.get((h["target_type"], str(h["target_key"])), 9999), h["start"]))
    return {
        "total_hits": len(hits),
        "summary_by_category": {k: v for k, v in counts.items() if v > 0},
        "category_labels": CLICHE_CATEGORY_LABELS,
        "hits": hits,
    }


def simulate_lorebook_triggers(item, messages, *, recursive=None, turn_count=None, negative_messages=None):
    """Simulate SillyTavern World Info trigger activation & token cost against sample dialogue messages."""
    if isinstance(messages, str):
        msg_list = [messages] if messages.strip() else []
    elif isinstance(messages, list):
        msg_list = [str(m) for m in messages if str(m).strip()]
    else:
        msg_list = []

    if isinstance(negative_messages, str):
        neg_list = [negative_messages] if negative_messages.strip() else []
    elif isinstance(negative_messages, list):
        neg_list = [str(m) for m in negative_messages if str(m).strip()]
    else:
        neg_list = []

    meta = item.get("lorebook_meta") or {}
    meta_scan_depth = _opt_nullable_int(meta.get("scan_depth"), 0, 999)
    effective_turns = max(1, len(msg_list)) if turn_count is None else max(0, int(turn_count))
    use_recursion = bool(meta.get("recursive_scanning", True)) if recursive is None else bool(recursive)

    def _entry_corpus(entry, src_msgs):
        entry_sd = _opt_nullable_int(entry.get("scan_depth"), 0, 999)
        sd = entry_sd if entry_sd is not None else meta_scan_depth
        if sd is not None and sd > 0 and len(src_msgs) > sd:
            return "\n".join(src_msgs[-sd:])
        return "\n".join(src_msgs)

    def _build_hit_info(idx, entry):
        return {
            "index": idx,
            "comment": entry.get("comment") or f"条目 #{idx + 1}",
            "position_mode": entry.get("position_mode", "after_char"),
            "depth": entry.get("depth", 4),
            "tokens": estimate_tokens(entry.get("content", "")),
            "group": entry.get("group", "").strip(),
            "group_weight": int(entry.get("group_weight", 100)),
            "sticky": int(entry.get("sticky", 0)),
            "cooldown": int(entry.get("cooldown", 0)),
            "probability": int(entry.get("probability", 100)),
            "use_probability": bool(entry.get("use_probability", True)),
        }

    entries = item.get("lorebook_entries") or []
    constant_hits = []
    direct_hits = []
    recursive_hits = []
    delayed_skipped = []
    suppressed_by_group = []
    group_winners = {}
    eligible = {}
    false_triggers = []

    for idx, entry in enumerate(entries):
        if not entry.get("enabled", True):
            continue
        entry_delay = int(entry.get("delay") or 0)
        if entry_delay > effective_turns:
            delayed_skipped.append({
                "index": idx,
                "comment": entry.get("comment") or f"条目 #{idx + 1}",
                "delay": entry_delay,
                "turn_count": effective_turns,
            })
            continue
        eligible[idx] = entry
        if neg_list and not entry.get("constant") and not entry.get("delay_until_recursion"):
            if _entry_matches_corpus(entry, _entry_corpus(entry, neg_list)):
                false_triggers.append({
                    "index": idx,
                    "comment": entry.get("comment") or f"条目 #{idx + 1}",
                    "matched_in": "negative_messages",
                })

    rec_text = ""
    for hop in range(4 if use_recursion else 1):
        candidates = []
        for idx, entry in eligible.items():
            if hop:
                if entry.get("exclude_recursion") or not _entry_matches_corpus(entry, rec_text):
                    continue
            elif not entry.get("constant"):
                if entry.get("delay_until_recursion") or not _entry_matches_corpus(entry, _entry_corpus(entry, msg_list)):
                    continue
            candidates.append(_build_hit_info(idx, entry))

        # Resolve each group before any candidate can activate the next hop.
        for hit in sorted(candidates, key=lambda h: (-h["group_weight"], -entries[h["index"]].get("insertion_order", 100), h["index"])):
            group = hit["group"]
            if group:
                group_winners.setdefault(group, hit)

        rec_buffers = []
        for hit in candidates:
            idx = hit["index"]
            entry = eligible.pop(idx)
            group = hit["group"]
            winner = group_winners.get(group)
            if winner and winner["index"] != idx:
                suppressed_by_group.append({
                    "index": idx,
                    "comment": hit["comment"],
                    "group": group,
                    "group_weight": hit["group_weight"],
                    "tokens": hit["tokens"],
                    "winner_index": winner["index"],
                    "winner_comment": winner["comment"],
                })
                continue
            if not entry.get("prevent_recursion"):
                rec_buffers.append(entry.get("content", ""))
            if hop:
                hit["hop"] = hop
                recursive_hits.append(hit)
                continue
            (constant_hits if entry.get("constant") else direct_hits).append(hit)
        if not rec_buffers:
            break
        rec_text = "\n".join(rec_buffers)

    const_tokens = sum(x["tokens"] for x in constant_hits)
    trig_tokens = sum(x["tokens"] for x in direct_hits) + sum(x["tokens"] for x in recursive_hits)
    base_persona = (
        estimate_tokens(item.get("description", ""))
        + estimate_tokens(item.get("personality", ""))
        + estimate_tokens(item.get("scenario", ""))
        + estimate_tokens(item.get("system_prompt", ""))
        + estimate_tokens(item.get("post_history_instructions", ""))
        + estimate_tokens((item.get("depth_prompt") or {}).get("prompt", ""))
    )
    return {
        "ok": True,
        "action": "simulate",
        "recursive_scanning": use_recursion,
        "turn_count": effective_turns,
        "constant_activated": constant_hits,
        "direct_triggered": direct_hits,
        "recursion_triggered": recursive_hits,
        "delayed_skipped": delayed_skipped,
        "suppressed_by_group": suppressed_by_group,
        "false_triggers": false_triggers,
        "token_summary": {
            "base_persona_tokens": base_persona,
            "constant_lorebook_tokens": const_tokens,
            "triggered_lorebook_tokens": trig_tokens,
            "total_prompt_context_tokens": base_persona + const_tokens + trig_tokens,
        },
    }


def compile_v2_and_v3_payloads(card, *, for_charx=False, extra_charx_assets=None):
    """Build spec-compliant CCv2 (`chara`) and CCv3 (`ccv3`) dictionaries from canonical card."""
    now_ts = int(time.time())
    created_ts = int(card.get("creation_date") or now_ts)
    entries = card.get("lorebook_entries", [])
    meta = card.get("lorebook_meta") or {}

    character_book = None
    if entries:
        character_book = {
            "extensions": {},
            **meta,
            "entries": [to_cc_book_entry(e, i) for i, e in enumerate(entries)],
        }

    dp = card.get("depth_prompt") or {"prompt": "", "depth": 4, "role": "system"}
    extensions = {
        **(card.get("extra_extensions") or {}),
        "talkativeness": card.get("talkativeness", "0.5"),
        "fav": bool(card.get("fav", False)),
        "world": character_book["name"] if character_book else card.get("extra_extensions", {}).get("world", ""),
        "depth_prompt": {
            "prompt": str(dp.get("prompt") or ""),
            "depth": int(dp.get("depth", 4) if dp.get("depth") is not None else 4),
            "role": str(dp.get("role") or "system"),
        },
    }
    if card.get("regex_scripts"):
        extensions["regex_scripts"] = [normalize_regex_script(r, i) for i, r in enumerate(card["regex_scripts"])]

    shared_data = {
        "name": card["name"],
        "description": card.get("description", ""),
        "personality": card.get("personality", ""),
        "scenario": card.get("scenario", ""),
        "first_mes": card.get("first_mes", ""),
        "mes_example": card.get("mes_example", ""),
        "creator_notes": card.get("creator_notes", ""),
        "system_prompt": card.get("system_prompt", ""),
        "post_history_instructions": card.get("post_history_instructions", ""),
        "alternate_greetings": list(card.get("alternate_greetings", [])),
        "tags": list(card.get("tags", [])),
        "creator": card.get("creator", ""),
        "character_version": card.get("character_version", "1.0.0"),
        "extensions": extensions,
    }
    if character_book is not None:
        shared_data["character_book"] = character_book

    v2_payload = {
        "name": card["name"],
        "description": card.get("description", ""),
        "personality": card.get("personality", ""),
        "scenario": card.get("scenario", ""),
        "first_mes": card.get("first_mes", ""),
        "mes_example": card.get("mes_example", ""),
        "creatorcomment": card.get("creator_notes", ""),
        "avatar": "none",
        "chat": "",
        "talkativeness": card.get("talkativeness", "0.5"),
        "fav": bool(card.get("fav", False)),
        "tags": list(card.get("tags", [])),
        "spec": "chara_card_v2",
        "spec_version": "2.0",
        "data": json.loads(json.dumps(shared_data)),
    }

    # Official CCv3 spec (`kwaroran/character-card-spec-v3`) mandates single-d `embeded://` for CHARX!
    icon_uri = "embeded://assets/icon/main.png" if for_charx else "ccdefault:"
    assets_list = [
        {
            "type": "icon",
            "uri": icon_uri,
            "name": "main",
            "ext": "png",
        }
    ]
    assets_list.extend(card.get("assets", []))
    if for_charx and extra_charx_assets:
        for aux in extra_charx_assets:
            zp = _sanitize_zip_rel_path(aux.get("zip_path"))
            if not zp or zp == "assets/icon/main.png":
                continue
            assets_list.append({
                "type": str(aux.get("type") or "misc"),
                "uri": f"embeded://{zp}",
                "name": str(aux.get("name") or Path(zp).stem),
                "ext": str(aux.get("ext") or Path(zp).suffix.lstrip(".") or "png"),
            })

    v3_data = {
        **json.loads(json.dumps(shared_data)),
        **{k: card[k] for k in CCV3_METADATA if k in card},
        "group_only_greetings": list(card.get("group_only_greetings", [])),
        "creation_date": created_ts,
        "modification_date": now_ts,
        "assets": assets_list,
    }
    v3_payload = {
        "spec": "chara_card_v3",
        "spec_version": "3.0",
        "name": card["name"],
        "description": card.get("description", ""),
        "personality": card.get("personality", ""),
        "scenario": card.get("scenario", ""),
        "first_mes": card.get("first_mes", ""),
        "mes_example": card.get("mes_example", ""),
        "creatorcomment": card.get("creator_notes", ""),
        "avatar": "none",
        "talkativeness": card.get("talkativeness", "0.5"),
        "fav": bool(card.get("fav", False)),
        "tags": list(card.get("tags", [])),
        "data": v3_data,
    }
    return v2_payload, v3_payload


def _build_default_yaml_description(name):
    return (
        "<info>\n<character>\n```yaml\n"
        f"{json.dumps(name, ensure_ascii=False)}:\n"
        f"  姓名: {json.dumps(name, ensure_ascii=False)}\n"
        "  称呼:\n"
        "    - \"（外人/职场称呼）\"\n"
        "    - \"（熟人/挚友称呼）\"\n"
        "    - \"（{{user}} 的称呼，按关系选填）\"\n"
        "  自称: \"我\"\n"
        "  基础档案: {年龄: \"\", 身高: \"\", 生日: \"\", 核心身份: \"\"}\n\n"
        "  经历与选择:\n"
        "    过去: \"（一次改变其看法的经历，今天仍会影响什么选择）\"\n"
        "    现在: \"（眼下要做成的事、阻力和愿意承担的代价）\"\n"
        "    交集: \"（与 {{user}} 相遇的缘由，多开场只写共同事实）\"\n"
        "  外在呈现: \"（挑选能在场景中辨认此人的外貌或生活细节）\"\n"
        "  性格与矛盾:\n"
        "    最在意的事: \"（在两难中优先保住什么）\"\n"
        "    常有的误判: \"（容易误会什么，如何发现自己弄错了）\"\n"
        "    关系中的底线: \"（即使亲近也不轻易改变的原则）\"\n"
        "```\n</character>\n</info>"
    )


def action_init(params):
    name = str(params.get("name") or "未命名角色").strip() or "未命名角色"
    style = str(params.get("style") or params.get("var_dialect") or "immersive").strip().lower()
    if not style:
        style = "immersive"
    effective_style = "mvu_initvar" if style == "mvu" else ("immersive" if style == "auto" else style)
    lore_strategy = str(params.get("lore_strategy") or "auto").strip().lower() or "auto"
    content_format = str(params.get("content_format") or "auto").strip().lower() or "auto"
    creator = str(params.get("creator") or "").strip()
    tags = [str(t).strip() for t in (params.get("tags") or []) if str(t).strip()]

    base_guard = (
        f"[扮演准则：仅描写 {{{{char}}}} 及场景 NPC 的言行与感知；"
        f"严禁代写 {{{{user}}}} 的台词、心理活动或未声明的决定；"
        f"保持非全知视角，{{{{char}}}} 不知晓未亲眼所见或未获告知的信息。]"
    )
    regex_scripts = []
    extra_extensions = {}
    lorebook_entries = [
        {
            "comment": "好好说话·语言引擎与去人机规范",
            "constant": True,
            "keys": [],
            "position_mode": "at_depth",
            "depth": 2,
            "role": "system",
            "insertion_order": 300,
            "exclude_recursion": True,
            "prevent_recursion": True,
            "content": (
                f"<language_guidelines character=\"{name}\">\n"
                "日常说话: （写一句具体的邀约，体现称呼、句长与节奏）\n"
                "有分歧时: （被误解后会追问、解释还是离开？给一句台词）\n"
                "关系变化: （同一件事，对生人和亲近的人各会怎么说）\n"
                "让台词回应当下的人和事，不复读例句。\n"
                "</language_guidelines>"
            ),
        },
        {
            "comment": "防OOC·关系阶段与行为修正",
            "constant": True,
            "keys": [],
            "position_mode": "before_char",
            "depth": 4,
            "role": "system",
            "insertion_order": 150,
            "exclude_recursion": True,
            "prevent_recursion": True,
            "content": (
                f"<core_logic character=\"{name}\">\n"
                "起点: （以当前开场为准，彼此知道什么，还有什么误会）\n"
                "变化: （哪件具体的事会改变信任，改变后有什么可见的选择）\n"
                "边界: （明确何时主动、何时拒绝，如何回应对方的拒绝）\n"
                "分歧与修复: （哪些行为会损伤关系，需要什么实际行动才能弥补）\n"
                "普通接触不预设亲密意愿，保留 {{user}} 的回应和决定。\n"
                "</core_logic>"
            ),
        },
        {
            "comment": "独立生活与故事契机",
            "constant": True,
            "keys": [],
            "position_mode": "after_char",
            "depth": 4,
            "role": "system",
            "insertion_order": 120,
            "exclude_recursion": True,
            "prevent_recursion": True,
            "content": (
                f"<lifestyle character=\"{name}\">\n"
                "日常目标: （即使 {{user}} 不在场，今天也会去做的事）\n"
                "常去地点与剧情契机: （一处常去的地方，一件打乱计划的事）\n"
                "关系网: （一个有自己诉求的人，会怎样改变角色的选择）\n"
                "生活习惯: （在什么情况下会出现，何时又会打破习惯）\n"
                "</lifestyle>"
            ),
        },
    ]

    default_yaml_desc = _build_default_yaml_description(name)
    description_text = default_yaml_desc
    mes_example_text = f"<START>\n{{{{user}}}}: \n{{{{char}}}}: "

    if content_format == "xml_prose":
        description_text = (
            f'<character_profile name="{name}">\n'
            "<identity_and_address>\n"
            f"{name}，自称“我”。外人、熟人与 {{{{user}}}} 各自有不同的称呼，写清核心身份与日常社交位置。\n"
            "</identity_and_address>\n"
            "<history_and_choices>\n"
            "用两段自然叙述写明改变其判断的一段往事、眼下必须办成的事、面临的阻力，以及与 {{user}} 相遇的共同缘由。\n"
            "</history_and_choices>\n"
            "<appearance_and_habits>\n"
            "只挑选能在具体场景中被看见或听见的外在特征与生活习惯，避免堆砌泛化形容词。\n"
            "</appearance_and_habits>\n"
            "<contradictions_and_boundaries>\n"
            "写清两难时优先保住的事、容易产生的误判与修正方式，以及即使关系亲近也不会轻易放弃的原则。\n"
            "</contradictions_and_boundaries>\n"
            "</character_profile>"
        )
        lorebook_entries[0]["content"] = (
            f'<language_guidelines character="{name}">\n'
            "日常说话时用符合身份的句长与停顿发出具体邀约；被误解时先按角色性格追问或解释，再用行动修正。"
            "面对陌生人与亲近的人，同一件事应当呈现出可见的措辞与距离差异。让台词回应当下，不复读例句。\n"
            "</language_guidelines>"
        )
        lorebook_entries[1]["content"] = (
            f'<core_logic character="{name}">\n'
            "以当前开场为准记录双方已知事实与未解误会。写明什么实际事件会改变信任、哪些行为会损伤关系，"
            "以及如何通过可观察的履约重新建立共识。普通接触不预设亲密意愿，保留 {{user}} 的回应与决定。\n"
            "</core_logic>"
        )
        lorebook_entries[2]["content"] = (
            f'<lifestyle character="{name}">\n'
            "即使 {{user}} 不在场，角色今天仍有要兑现的日程与常去地点。写明一个有自己诉求的熟人，"
            "以及在什么情况下会打破原本习惯、引发新的剧情契机。\n"
            "</lifestyle>"
        )
    elif content_format == "markdown":
        description_text = (
            f"# 角色主档案：{name}\n\n"
            "## 身份与称呼\n"
            f"- 姓名：{name}\n"
            "- 自称：我\n"
            "- 称呼层级：外人称呼 / 熟人称呼 / 对 {{user}} 的称呼（按关系阶段变化）\n"
            "- 年龄与核心身份：（填写年龄、职业或处境）\n\n"
            "## 过往经历与当下选择\n"
            "- 过去：（一次改变判断的关键经历，以及今天仍留下的影响）\n"
            "- 现在：（眼下要做成的事、阻力和愿意承担的代价）\n"
            "- 交集：（与 {{user}} 相遇的共同事实）\n\n"
            "## 外在细节与生活习惯\n"
            "- （挑选能在场景中辨认人物的外貌细节、器物或作息习惯）\n\n"
            "## 内在矛盾与底线\n"
            "- 最在意的事：（两难时优先保住什么）\n"
            "- 常有的误判：（容易误会什么，如何发现并修正）\n"
            "- 关系底线：（即使亲近也不轻易退让的原则）\n"
        )
    elif content_format == "worldbook_first":
        description_text = ""
        lorebook_entries.insert(
            0,
            {
                "comment": f"【常驻·核心人设】{name}人物主档案",
                "constant": True,
                "keys": [],
                "position_mode": "before_char",
                "depth": 4,
                "role": "system",
                "insertion_order": 200,
                "exclude_recursion": True,
                "prevent_recursion": True,
                "content": default_yaml_desc,
            },
        )
    elif content_format == "ejs_dynamic":
        ejs_stage_block = (
            "\n<%_ const aff = Number(getvar('好感度') ?? 0); if (aff >= 60) { _%>\n"
            "当前阶段（亲近/高信任）：愿意主动分享真实打算并腾出独处空间，但仍保留原有原则与底线。\n"
            "<%_ } else { _%>\n"
            "当前阶段（观察/克制）：保持恰当社交距离，先看对方是否守约再决定是否透露私事。\n"
            "<%_ } _%>"
        )
        lorebook_entries[1]["content"] = (
            f"<core_logic character=\"{name}\">\n"
            "起点: （以当前开场为准，彼此知道什么，还有什么误会）\n"
            "变化: （哪件具体的事会改变信任，改变后有什么可见的选择）\n"
            "边界: （明确何时主动、何时拒绝，如何回应对方的拒绝）\n"
            "普通接触不预设亲密意愿，保留 {{user}} 的回应和决定。"
            f"{ejs_stage_block}\n"
            "</core_logic>"
        )
    elif content_format == "plist_alichat":
        description_text = (
            f"[角色: {name}; 身份: （核心身份）; 年龄: （年龄）; "
            "特质: （关键矛盾与性格特征）; 习惯: （可辨认的日常动作）; "
            "目标: （眼下要做的事）; 底线: （不轻易退让的原则）]"
        )
        mes_example_text = (
            "<START>\n"
            "{{user}}: 你今天有空吗？\n"
            f"{{{{char}}}}: （动作与日常回应，体现 {name} 的句长、称呼与当前安排。）\n"
            "<START>\n"
            "{{user}}: 刚才那件事你是不是误会我了？\n"
            f"{{{{char}}}}: （先呈现本能误判，再根据具体事实修正态度。）\n"
            "<START>\n"
            "{{user}}: 能不能破例帮我一次？\n"
            f"{{{{char}}}}: （体现边界感、条件与代价，不无条件迎合。）"
        )

    if effective_style == "immersive" and lore_strategy == "green_modular":
        lorebook_entries.append(
            {
                "comment": "核心活动地点与故事钩子",
                "constant": False,
                "keys": [f"{name}住处", "工作台"],
                "position_mode": "before_char",
                "depth": 4,
                "role": "system",
                "insertion_order": 100,
                "exclude_recursion": True,
                "prevent_recursion": True,
                "content": (
                    f"location: {name}的核心活动场所\n"
                    "exterior: （周边环境、进出动线与辨识标记）\n"
                    "interior: （室内陈设、光线气味与常放物品）\n"
                    "significance: （此处对角色意味着什么，藏着哪段过往或约定）\n"
                    "story_hooks: （到访此地时可能触发的事件、线索或突发打断）"
                ),
            }
        )

    greeting_tail = ""

    if effective_style == "statusbar":
        base_guard += (
            "\n[每次回复正文结束后，另起一行严格按以下单行格式输出实时状态："
            "<st_bar>时间：...｜地点：...｜衣着/状态：...｜好感与心绪：...</st_bar>]"
        )
        greeting_tail = "\n\n<st_bar>时间：初遇当晚 21:30｜地点：初始场景｜衣着/状态：常态｜好感与心绪：中立审视 (0)</st_bar>"
        regex_scripts.append(
            normalize_regex_script(
                {
                    "scriptName": "原生极简状态栏渲染",
                    "findRegex": r"/<st_bar>\s*时间[：:]([^｜|\n]+)[｜|]地点[：:]([^｜|\n]+)[｜|]衣着\/状态[：:]([^｜|\n]+)[｜|]好感与心绪[：:]([^<\n]+)<\/st_bar>/g",
                    "replaceString": (
                        '<details class="st-card-bar" open style="margin-top:12px;padding:10px 14px;border-radius:8px;'
                        "border:1px solid rgba(128,128,128,0.28);background:rgba(128,128,128,0.08);font-size:0.88em;"
                        'line-height:1.55;box-sizing:border-box;max-width:100%;">'
                        '<summary style="cursor:pointer;font-weight:600;opacity:0.88;user-select:none;">$1 · $2</summary>'
                        '<div style="margin-top:6px;padding-top:6px;border-top:1px solid rgba(128,128,128,0.18);display:grid;gap:4px;">'
                        '<div><span style="opacity:0.68;">当前状态：</span>$3</div>'
                        '<div><span style="opacity:0.68;">心绪变化：</span>$4</div>'
                        "</div></details>"
                    ),
                    "placement": [2],
                    "markdownOnly": True,
                    "promptOnly": False,
                    "runOnEdit": True,
                },
                0,
            )
        )
    elif effective_style == "mvu_initvar":
        lorebook_entries.insert(
            0,
            normalize_lorebook_entry(
                {
                    "comment": "[InitVar] 初始持久化变量表",
                    "constant": False,
                    "enabled": False,
                    "keys": ["__init_var__"],
                    "position_mode": "before_char",
                    "insertion_order": 1,
                    "content": json.dumps(
                        {
                            "世界": {"时间": "第1天 傍晚", "地点": "初始地点"},
                            name: {"好感度": 0, "信任度": 10, "当前状态": "平静", "关键记忆": []},
                            "_范围说明": {
                                "好感度": "0~100，单轮日常变动 -3~+3，重大事件不超过 ±10",
                                "信任度": "0~100，单轮变动 -3~+3",
                            },
                        },
                        ensure_ascii=False,
                        indent=2,
                    ),
                },
                0,
            ),
        )
        lorebook_entries.append(
            normalize_lorebook_entry(
                {
                    "comment": "[MVU] 变量更新规则",
                    "constant": True,
                    "keys": [],
                    "position_mode": "at_depth",
                    "depth": 2,
                    "role": "system",
                    "insertion_order": 900,
                    "exclude_recursion": True,
                    "prevent_recursion": True,
                    "content": (
                        "[变量更新规则：每次正文结束后输出 <UpdateVariable>...</UpdateVariable> 更新变化字段；"
                        "单轮日常互动好感度与信任度变动限制在 -3 至 +3 之间，重大事件不超过 ±10，无变化字段勿重复输出。]"
                    ),
                },
                len(lorebook_entries),
            )
        )
        regex_scripts.append(
            normalize_regex_script(
                {
                    "scriptName": "折叠 MVU 变量更新块",
                    "findRegex": r"/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/g",
                    "replaceString": "",
                    "placement": [2],
                    "markdownOnly": True,
                    "promptOnly": False,
                    "runOnEdit": True,
                },
                0,
            )
        )
    elif effective_style == "mvu_zod":
        js_char_key = json.dumps(name, ensure_ascii=False)
        zod_script = (
            "import { registerMvuSchema } from 'https://testingcf.jsdelivr.net/gh/StageDog/tavern_resource/dist/util/mvu_zod.js';\n\n"
            "const charKey = " + js_char_key + ";\n"
            "const clamp = (val, min, max) => Math.max(min, Math.min(max, val));\n"
            "const clampDelta = (prev, next, maxDelta) => clamp(next, prev - maxDelta, prev + maxDelta);\n\n"
            "export const Schema = z.object({\n"
            "  世界: z.object({\n"
            "    时间: z.string().default('第1天 傍晚'),\n"
            "    地点: z.string().default('初始地点'),\n"
            "  }).default({}),\n"
            "  [charKey]: z.object({\n"
            "    好感度: z.coerce.number().min(0).max(100).default(0),\n"
            "    信任度: z.coerce.number().min(0).max(100).default(10),\n"
            "    当前状态: z.string().default('平静'),\n"
            "    关键记忆: z.array(z.string()).default([]),\n"
            "  }).default({}),\n"
            "});\n\n"
            "$(() => {\n"
            "  registerMvuSchema(Schema);\n"
            "  eventOn(Mvu.events.VARIABLE_UPDATE_ENDED, (newVars, oldVars) => {\n"
            "    const prevChar = oldVars?.stat_data?.[charKey];\n"
            "    const nextChar = newVars?.stat_data?.[charKey];\n"
            "    if (!prevChar || !nextChar) return;\n"
            "    if (typeof prevChar.好感度 === 'number' && typeof nextChar.好感度 === 'number') {\n"
            "      nextChar.好感度 = clamp(clampDelta(prevChar.好感度, nextChar.好感度, 5), 0, 100);\n"
            "    }\n"
            "    if (typeof prevChar.信任度 === 'number' && typeof nextChar.信任度 === 'number') {\n"
            "      nextChar.信任度 = clamp(clampDelta(prevChar.信任度, nextChar.信任度, 5), 0, 100);\n"
            "    }\n"
            "  });\n"
            "});\n"
        )
        extra_extensions["tavern_helper"] = {
            "scripts": [
                {
                    "id": f"mvu_zod_{uuid.uuid4().hex[:8]}",
                    "type": "script",
                    "enabled": True,
                    "name": f"{name} · MVU Zod 变量架构",
                    "content": zod_script,
                    "info": "需启用 TavernHelper 与 MagVarUpdate",
                    "button": {"enabled": False, "buttons": []},
                    "data": {},
                }
            ],
            "variables": {},
        }
        lorebook_entries.append(
            normalize_lorebook_entry(
                {
                    "comment": "[mvu_update] 变量更新与状态占位规则",
                    "constant": True,
                    "keys": [],
                    "position_mode": "at_depth",
                    "depth": 2,
                    "role": "system",
                    "insertion_order": 900,
                    "exclude_recursion": True,
                    "prevent_recursion": True,
                    "content": (
                        f"[MVU Zod 变量更新规则（RFC 6902 JSON Patch）：\n"
                        f"每次回复正文结束后，另起一行输出更新块与状态占位标签：\n"
                        f"<update><json_patch>[{{\"op\":\"replace\",\"path\":\"/{name}/好感度\",\"value\":5}}]</json_patch></update>\n"
                        "<StatusPlaceHolderImpl/>\n"
                        "数值护栏：好感度与信任度范围 0~100，单轮变动限制在 -5 至 +5 之间（日常 -3~+3），无变化字段勿重复输出。\n"
                        "阶段映射：0~20 疏离观察｜21~40 一般熟人｜41~60 愿意合作｜61~80 信任亲近｜81~100 深度托付（仍保留角色底线）。]"
                    ),
                },
                len(lorebook_entries),
            )
        )
        regex_scripts.extend(
            [
                normalize_regex_script(
                    {
                        "scriptName": "剥离 MVU JSON Patch 更新块",
                        "findRegex": r"/<update>[\s\S]*?<\/update>/g",
                        "replaceString": "",
                        "placement": [2],
                        "markdownOnly": True,
                        "promptOnly": True,
                        "runOnEdit": True,
                    },
                    0,
                ),
                normalize_regex_script(
                    {
                        "scriptName": "渲染 MVU 状态栏占位符",
                        "findRegex": r"/<StatusPlaceHolderImpl\s*\/?>/g",
                        "replaceString": (
                            '<div class="st-mvu-status" style="margin-top:10px;padding:8px 12px;border-radius:8px;'
                            "border:1px solid rgba(128,128,128,0.28);background:rgba(128,128,128,0.08);"
                            'font-size:0.84em;line-height:1.5;box-sizing:border-box;max-width:100%;">'
                            '<span style="opacity:0.78;">状态面板占位 · 请在酒馆启用 TavernHelper 与 MagVarUpdate 实时渲染</span>'
                            "</div>"
                        ),
                        "placement": [2],
                        "markdownOnly": True,
                        "promptOnly": False,
                        "runOnEdit": True,
                    },
                    1,
                ),
            ]
        )
        greeting_tail = "\n\n<StatusPlaceHolderImpl/>"
    elif effective_style == "native_st_var":
        lorebook_entries.append(
            normalize_lorebook_entry(
                {
                    "comment": "[变量初始化与读取]",
                    "constant": True,
                    "keys": [],
                    "position_mode": "before_char",
                    "depth": 4,
                    "role": "system",
                    "insertion_order": 190,
                    "exclude_recursion": True,
                    "prevent_recursion": True,
                    "content": (
                        "[原生 ST 变量状态（零插件）：\n"
                        "若尚未初始化，默认：{{setvar::好感度::0}}{{setvar::信任度::10}}{{setvar::当前阶段::初遇}}\n"
                        "当前读取：好感度={{getvar::好感度}}（0~100）｜信任度={{getvar::信任度}}（0~100）｜当前阶段={{getvar::当前阶段}}]"
                    ),
                },
                len(lorebook_entries),
            )
        )
        lorebook_entries.append(
            normalize_lorebook_entry(
                {
                    "comment": "[原生变量更新规则]",
                    "constant": True,
                    "keys": [],
                    "position_mode": "at_depth",
                    "depth": 2,
                    "role": "system",
                    "insertion_order": 900,
                    "exclude_recursion": True,
                    "prevent_recursion": True,
                    "content": (
                        "[原生变量更新规则：每次正文结束后，仅在数值确实变化时输出隐藏标签：\n"
                        "<st_var_set>{{setvar::好感度::新数值}}{{setvar::信任度::新数值}}</st_var_set>\n"
                        "单轮日常变动限制在 -3 至 +3 之间，无变化时勿输出该标签。]"
                    ),
                },
                len(lorebook_entries),
            )
        )
        regex_scripts.append(
            normalize_regex_script(
                {
                    "scriptName": "隐藏原生 ST 变量更新标签",
                    "findRegex": r"/<st_var_set>[\s\S]*?<\/st_var_set>/g",
                    "replaceString": "",
                    "placement": [2],
                    "markdownOnly": True,
                    "promptOnly": True,
                    "runOnEdit": True,
                },
                0,
            )
        )

    skeleton = {
        "kind": "card",
        "name": name,
        "creator": creator,
        "character_version": "1.0.0",
        "tags": tags,
        "talkativeness": "0.5",
        "fav": False,
        "description": description_text,
        "personality": "",
        "scenario": "",
        "system_prompt": "",
        "post_history_instructions": "",
        "creator_notes": f"由酒馆角色卡工坊构建（模式：{style}，世界书策略：{lore_strategy}，格式：{content_format}）。",
        "mes_example": mes_example_text,
        "first_mes": f"（写眼前发生的事、角色的选择和一句能让对方接话的台词）{greeting_tail}",
        "alternate_greetings": [],
        "group_only_greetings": [],
        "depth_prompt": {
            "prompt": base_guard,
            "depth": 2 if effective_style == "statusbar" else 4,
            "role": "system",
        },
        "lorebook_meta": {
            "name": f"{name}世界书",
            "description": "",
            "scan_depth": 4,
            "token_budget": 20000,
            "recursive_scanning": False,
        },
        "lorebook_entries": [normalize_lorebook_entry(e, i) for i, e in enumerate(lorebook_entries)],
        "regex_scripts": regex_scripts,
        "extra_extensions": extra_extensions,
    }
    source_dir = _new_source_dir(params, name)
    files = write_source_project(source_dir, skeleton)
    register_studio_project(source_dir, skeleton)
    return {
        "ok": True,
        "action": "init",
        "style": style,
        "lore_strategy": lore_strategy,
        "content_format": content_format,
        "name": name,
        "source_dir": str(source_dir),
        "output_dir": str(source_dir.parent / "dist"),
        "files_written": files,
    }


def action_unpack(params):
    input_path = params.get("input_path")
    if not input_path:
        raise ValueError("unpack 操作需要传入 input_path（支持 .png / .json / .charx）")
    in_p = Path(input_path).resolve()
    card, clean_png, extra_blobs = load_input_file(in_p)
    default_dir = None if params.get("use_studio_workspace") else in_p.parent / f"{safe_filename(in_p.stem)}_src"
    source_dir = _new_source_dir(params, card["name"], default_dir)

    files = write_source_project(source_dir, card, clean_png=clean_png, extra_charx_blobs=extra_blobs)
    register_studio_project(source_dir, card)
    report = validate_card_or_worldbook(card)
    return {
        "ok": True,
        "action": "unpack",
        "kind": card.get("kind"),
        "name": card.get("name"),
        "source_dir": str(source_dir),
        "output_dir": str(source_dir.parent / "dist"),
        "extracted_avatar": bool(clean_png),
        "charx_asset_count": len(extra_blobs),
        "files_written": files,
        "validation": report,
    }


def action_validate(params):
    if params.get("source_dir"):
        item = read_source_project(params["source_dir"])
    elif params.get("input_path"):
        item, _, _ = load_input_file(params["input_path"])
    elif isinstance(params.get("card"), dict):
        item = normalize_card_dict(params["card"])
    else:
        raise ValueError("validate 操作请提供 source_dir、input_path 或 card 对象")

    report = validate_card_or_worldbook(item)
    return {
        "ok": report["valid"],
        "action": "validate",
        **report,
    }


def action_scan_cliches(params):
    if isinstance(params.get("card"), dict):
        item = normalize_card_dict(params["card"])
    elif params.get("source_dir"):
        item = read_source_project(params["source_dir"])
    elif params.get("input_path"):
        item, _, _ = load_input_file(params["input_path"])
    else:
        raise ValueError("scan_cliches 需要传入 card、source_dir 或 input_path")

    scan_res = scan_cliches_interactive(
        item,
        categories=params.get("categories"),
        custom_terms=params.get("custom_terms"),
    )
    return {
        "ok": True,
        "action": "scan_cliches",
        "name": item.get("name", ""),
        **scan_res,
    }


def action_simulate(params):
    if isinstance(params.get("card"), dict):
        item = normalize_card_dict(params["card"])
    elif params.get("source_dir"):
        item = read_source_project(params["source_dir"])
    elif params.get("input_path"):
        item, _, _ = load_input_file(params["input_path"])
    else:
        raise ValueError("simulate 需要传入 card、source_dir 或 input_path")
    return simulate_lorebook_triggers(
        item,
        params.get("messages") or params.get("text") or "",
        recursive=params.get("recursive"),
        turn_count=params.get("turn_count"),
        negative_messages=params.get("negative_messages"),
    )


def action_list_projects(params):
    seen = set()
    projects = []

    def add_candidate_src(src_path, updated_hint=0):
        try:
            sp = Path(src_path).resolve()
            if not sp.is_dir():
                return
            has_manifest = (sp / "manifest.json").is_file()
            has_wb = (sp / "lorebook" / "entries.json").is_file()
            if not has_manifest and not has_wb:
                return
            key = os.path.normcase(str(sp))
            if key in seen:
                return
            seen.add(key)
            card = read_source_project(sp)
            mtime_ms = int((sp / ("manifest.json" if has_manifest else "lorebook/entries.json")).stat().st_mtime * 1000)
            projects.append({
                "source_dir": str(sp),
                "output_dir": str((sp.parent / "dist").resolve()),
                "name": card.get("name") or sp.parent.name or sp.name,
                "kind": card.get("kind") or "card",
                "lorebook_count": len(card.get("lorebook_entries") or []),
                "greetings_count": (1 if str(card.get("first_mes") or "").strip() else 0) + len(card.get("alternate_greetings") or []),
                "has_avatar": (sp / "assets" / "avatar.png").is_file(),
                "updated_at": max(updated_hint, mtime_ms),
            })
        except Exception:
            pass

    idx_path = _studio_index_path()
    if idx_path.is_file():
        try:
            raw_list = json.loads(idx_path.read_text(encoding="utf-8"))
            if isinstance(raw_list, list):
                for rec in raw_list:
                    if isinstance(rec, dict) and rec.get("source_dir"):
                        add_candidate_src(rec["source_dir"], int(rec.get("updated_at") or 0))
        except Exception:
            pass

    scan_roots = []
    if params.get("project_root"):
        pr = Path(params["project_root"])
        scan_roots.extend([pr / "cards", pr])
    if params.get("studio_root"):
        scan_roots.append(Path(params["studio_root"]))
    scan_roots.append(_default_studio_workspace_dir())

    if not os.environ.get("GEMINI_OFFICE_GLOBAL_HOME"):
        desk = Path.home() / "Desktop"
        if desk.is_dir():
            scan_roots.extend([desk / "酒馆制卡", desk / "cards"])

    for root in scan_roots:
        try:
            if not root.is_dir():
                continue
            add_candidate_src(root)
            for child in root.iterdir():
                if not child.is_dir():
                    continue
                add_candidate_src(child)
                add_candidate_src(child / "src")
        except Exception:
            pass

    projects.sort(key=lambda x: x.get("updated_at", 0), reverse=True)
    return {
        "ok": True,
        "action": "list_projects",
        "studio_workspace": str(_default_studio_workspace_dir()),
        "projects": projects[:40],
    }


def action_load_project(params):
    source_dir = params.get("source_dir")
    input_path = params.get("input_path")
    if input_path and not source_dir:
        in_p = Path(input_path).resolve()
        if in_p.is_dir():
            source_dir = in_p
        else:
            unpacked = action_unpack({
                **params,
                "use_studio_workspace": True,
            })
            source_dir = unpacked["source_dir"]

    if not source_dir:
        raise ValueError("load_project 需要传入 source_dir 或 input_path")

    src = Path(source_dir).resolve()
    if not (src / "manifest.json").is_file() and not (src / "lorebook" / "entries.json").is_file() and (src / "src").is_dir():
        src = src / "src"

    card = read_source_project(src)
    register_studio_project(src, card)
    validation = validate_card_or_worldbook(card)
    avatar_file = src / "assets" / "avatar.png"
    avatar_preview = build_safe_avatar_preview_data_url(avatar_file) if avatar_file.is_file() else ""
    charx_dir = src / "assets" / "charx"
    charx_count = sum(1 for f in charx_dir.rglob("*") if f.is_file()) if charx_dir.is_dir() else 0

    return {
        "ok": True,
        "action": "load_project",
        "source_dir": str(src),
        "output_dir": str((src.parent / "dist").resolve()),
        "has_avatar": avatar_file.is_file(),
        "avatar_preview": avatar_preview,
        "charx_asset_count": charx_count,
        "card": card,
        "validation": validation,
    }


def action_save_project(params):
    raw_card = params.get("card")
    if not isinstance(raw_card, dict):
        raise ValueError("save_project 需要传入 card 对象")
    card = normalize_card_dict(raw_card)
    src = Path(params["source_dir"]).resolve() if params.get("source_dir") else _new_source_dir(params, card["name"])
    # Preserve existing charx_assets metadata if caller didn't override it
    if not card.get("charx_assets") and (src / "manifest.json").is_file():
        try:
            prev_m = json.loads((src / "manifest.json").read_text(encoding="utf-8-sig"))
            if isinstance(prev_m.get("charx_assets"), list):
                card["charx_assets"] = prev_m["charx_assets"]
        except Exception:
            pass

    clean_png = None
    if params.get("avatar_path"):
        clean_png, _ = ensure_png_bytes(params["avatar_path"], fallback_seed=card["name"])

    files = write_source_project(src, card, clean_png=clean_png)
    register_studio_project(src, card)
    validation = validate_card_or_worldbook(card)
    avatar_file = src / "assets" / "avatar.png"
    return {
        "ok": True,
        "action": "save_project",
        "source_dir": str(src),
        "output_dir": str((src.parent / "dist").resolve()),
        "files_written": files,
        "has_avatar": avatar_file.is_file(),
        "avatar_preview": build_safe_avatar_preview_data_url(avatar_file) if (clean_png and avatar_file.is_file()) else None,
        "card": card,
        "validation": validation,
    }


def action_merge_worldbook(params):
    wb_data = params.get("worldbook_data")
    if wb_data is None and params.get("worldbook_path"):
        wb_p = Path(params["worldbook_path"]).resolve()
        if not wb_p.is_file():
            raise ValueError(f"找不到要导入的世界书文件：{wb_p}")
        wb_data = json.loads(wb_p.read_text(encoding="utf-8-sig"))
    if wb_data is None:
        raise ValueError("merge_worldbook 需要提供 worldbook_data 或 worldbook_path")

    incoming = extract_lorebook_entries_from_any(wb_data)
    sel = params.get("selected_indices")
    if isinstance(sel, list):
        sel_set = {int(i) for i in sel if isinstance(i, int) or str(i).isdigit()}
        incoming = [e for idx, e in enumerate(incoming) if idx in sel_set]

    if params.get("preview_only"):
        return {
            "ok": True,
            "action": "merge_worldbook",
            "preview_only": True,
            "entries": incoming,
            "count": len(incoming),
        }

    if isinstance(params.get("card"), dict):
        card = normalize_card_dict(params["card"])
    elif params.get("source_dir"):
        card = read_source_project(params["source_dir"])
    else:
        raise ValueError("merge_worldbook 合并时请提供 card 或 source_dir")

    existing = list(card.get("lorebook_entries") or [])
    existing_sigs = {(e.get("comment", "").strip(), tuple(e.get("keys") or [])) for e in existing}
    added = 0
    for entry in incoming:
        sig = (entry.get("comment", "").strip(), tuple(entry.get("keys") or []))
        if sig in existing_sigs and not params.get("allow_duplicates"):
            continue
        existing.append(entry)
        existing_sigs.add(sig)
        added += 1

    card["lorebook_entries"] = extract_lorebook_entries_from_any(existing)
    if params.get("source_dir"):
        write_source_project(params["source_dir"], card)
        register_studio_project(params["source_dir"], card)

    return {
        "ok": True,
        "action": "merge_worldbook",
        "added_count": added,
        "total_entries": len(existing),
        "card": card,
        "validation": validate_card_or_worldbook(card),
    }


def action_pack_worldbook(params):
    if isinstance(params.get("entries"), (list, dict)):
        return _pack_worldbook(params, normalize_card_dict({
            "name": params.get("name") or "世界书",
            "entries": params["entries"],
            "lorebook_meta": params.get("lorebook_meta", {}),
        }))
    if isinstance(params.get("card"), dict):
        return _pack_worldbook(params, normalize_card_dict(params["card"]))
    if params.get("source_dir"):
        return _pack_worldbook(params, read_source_project(params["source_dir"]))
    if params.get("input_path"):
        src_item, _, _ = load_input_file(params["input_path"])
        return _pack_worldbook(params, src_item)
    raise ValueError("pack_worldbook 需要传入 source_dir、card、entries 或 input_path")


def _pack_worldbook(params, card):
    wb_name = str(params.get("name") or card["lorebook_meta"]["name"]).strip()
    validation = validate_card_or_worldbook({**card, "kind": "worldbook"})
    if not validation["valid"]:
        return {"ok": False, "action": "pack_worldbook", "error": "世界书校验未通过", "validation": validation}

    out_path = params.get("output_path")
    if not out_path:
        out_dir = Path(params.get("output_dir") or (Path(params["source_dir"]).parent / "dist" if params.get("source_dir") else ".")).resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        out_path = str(out_dir / f"{safe_filename(wb_name, 'worldbook')}.worldbook.json")
    else:
        out_path = str(Path(out_path).resolve())
        Path(out_path).parent.mkdir(parents=True, exist_ok=True)

    standalone = to_standalone_worldbook(card["lorebook_entries"], {**card["lorebook_meta"], "name": wb_name})
    Path(out_path).write_text(json.dumps(standalone, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {
        "ok": True,
        "action": "pack_worldbook",
        "name": wb_name,
        "output_path": out_path,
        "output_dir": str(Path(out_path).parent),
        "artifacts": {"worldbook_json": out_path},
        "validation": validation,
    }


def _collect_charx_extra_files(source_dir, card):
    """Collect preserved auxiliary CHARX sprites/backgrounds/audio from `<source_dir>/assets/charx/`."""
    if not source_dir:
        return [], {}
    charx_root = (Path(source_dir).resolve() / "assets" / "charx").resolve()
    if not charx_root.is_dir():
        return [], {}

    declared = {
        _sanitize_zip_rel_path(a.get("zip_path")): a
        for a in (card.get("charx_assets") or [])
        if isinstance(a, dict) and _sanitize_zip_rel_path(a.get("zip_path"))
    }
    meta_list = []
    blobs = {}
    for fp in sorted(charx_root.rglob("*")):
        if not fp.is_file():
            continue
        rel = fp.relative_to(charx_root).as_posix()
        safe_rel = _sanitize_zip_rel_path(rel)
        if not safe_rel or safe_rel == "assets/icon/main.png":
            continue
        blobs[safe_rel] = fp.read_bytes()
        if safe_rel in declared:
            meta_list.append(declared[safe_rel])
        else:
            meta_list.append({
                "type": "emotion" if ("emotion" in safe_rel.lower() or "sprite" in safe_rel.lower()) else ("background" if ("bg" in safe_rel.lower() or "background" in safe_rel.lower()) else "misc"),
                "name": fp.stem,
                "ext": fp.suffix.lstrip(".") or "png",
                "zip_path": safe_rel,
            })
    return meta_list, blobs


def action_pack(params):
    source_dir = params.get("source_dir")
    if isinstance(params.get("card"), dict) and source_dir:
        card = normalize_card_dict(params["card"])
        if not card.get("charx_assets") and (Path(source_dir) / "manifest.json").is_file():
            try:
                prev_m = json.loads((Path(source_dir) / "manifest.json").read_text(encoding="utf-8-sig"))
                if isinstance(prev_m.get("charx_assets"), list):
                    card["charx_assets"] = prev_m["charx_assets"]
            except Exception:
                pass
    elif source_dir:
        card = read_source_project(source_dir)
    elif isinstance(params.get("card"), dict):
        card = normalize_card_dict(params["card"])
    else:
        raise ValueError("pack 操作需要传入 source_dir 或 card 对象")

    save_edits = source_dir and isinstance(params.get("card"), dict)
    if card.get("kind") == "worldbook":
        result = _pack_worldbook(params, card)
        if result["ok"] and save_edits:
            write_source_project(source_dir, card)
        return result

    validation = validate_card_or_worldbook(card)
    if not validation["valid"]:
        return {"ok": False, "action": "pack", "error": "角色卡存在硬性结构错误，打包已中止", "validation": validation}
    if params.get("strict") is True and validation["warnings"]:
        return {"ok": False, "action": "pack", "error": "strict 模式下存在质检警告，请精修后重试", "validation": validation}

    formats = params.get("formats")
    if not isinstance(formats, list) or not formats:
        formats = ["png", "json", "worldbook"]
        if params.get("include_charx"):
            formats.append("charx")
    fmt_set = {str(f).strip().lower() for f in formats}

    if not fmt_set.intersection({"png", "json", "charx"}):
        if "worldbook" not in fmt_set:
            return {"ok": False, "action": "pack", "error": "请选择有效的导出格式"}
        if not card.get("lorebook_entries"):
            return {"ok": False, "action": "pack", "error": "当前角色卡没有可导出的世界书条目", "artifacts": {}}

    if params.get("output_dir"):
        out_dir = Path(params["output_dir"]).resolve()
    elif source_dir:
        out_dir = (Path(source_dir).resolve().parent / "dist").resolve()
    else:
        out_dir = Path.cwd().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    needs_cover = bool({"png", "charx"} & fmt_set)
    png_cover_bytes = None
    cover_source = "none"
    if needs_cover:
        avatar_candidate = params.get("avatar_path")
        if not avatar_candidate and source_dir:
            default_av = Path(source_dir) / "assets" / "avatar.png"
            if default_av.is_file():
                avatar_candidate = str(default_av)
        png_cover_bytes, cover_source = ensure_png_bytes(avatar_candidate, fallback_seed=card["name"])

    v2_payload, v3_payload = compile_v2_and_v3_payloads(card, for_charx=False)
    base_name = safe_filename(params.get("filename") or card["name"], "character_card")

    artifacts = {}

    if "png" in fmt_set:
        embedded_png = inject_png_card_chunks(png_cover_bytes, v2_payload, v3_payload)
        verify_back = parse_png_card(embedded_png)
        if not verify_back["chara"] or not verify_back["ccv3"]:
            raise RuntimeError("PNG 双块回读自检失败")
        png_out = out_dir / f"{base_name}.png"
        png_out.write_bytes(embedded_png)
        artifacts["png"] = str(png_out)

    if "json" in fmt_set:
        json_out = out_dir / f"{base_name}.card.json"
        json_out.write_text(json.dumps(v3_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        artifacts["card_json"] = str(json_out)

    if "worldbook" in fmt_set and card.get("lorebook_entries"):
        wb_out = out_dir / f"{base_name}.worldbook.json"
        standalone = to_standalone_worldbook(card["lorebook_entries"], card["lorebook_meta"])
        wb_out.write_text(json.dumps(standalone, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        artifacts["worldbook_json"] = str(wb_out)

    if "charx" in fmt_set:
        extra_meta, extra_blobs = _collect_charx_extra_files(source_dir, card)
        _, v3_charx_payload = compile_v2_and_v3_payloads(card, for_charx=True, extra_charx_assets=extra_meta)
        charx_out = out_dir / f"{base_name}.charx"
        with zipfile.ZipFile(charx_out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("card.json", json.dumps(v3_charx_payload, ensure_ascii=False, indent=2).encode("utf-8"))
            zf.writestr("assets/icon/main.png", png_cover_bytes)
            for rel_z, blob in extra_blobs.items():
                zf.writestr(rel_z, blob)
        artifacts["charx"] = str(charx_out)

    if save_edits:
        write_source_project(source_dir, card)
    if source_dir:
        register_studio_project(source_dir, card, output_dir=out_dir)

    return {
        "ok": True,
        "action": "pack",
        "name": card["name"],
        "cover_source": cover_source,
        "output_dir": str(out_dir),
        "artifacts": artifacts,
        "validation": validation,
    }


def dispatch(params):
    action = str((params or {}).get("action") or "validate").strip().lower()
    if action == "init":
        return action_init(params)
    if action == "unpack":
        return action_unpack(params)
    if action in ("validate", "inspect"):
        return action_validate(params)
    if action == "scan_cliches":
        return action_scan_cliches(params)
    if action == "simulate":
        return action_simulate(params)
    if action == "list_projects":
        return action_list_projects(params)
    if action == "load_project":
        return action_load_project(params)
    if action == "save_project":
        return action_save_project(params)
    if action == "merge_worldbook":
        return action_merge_worldbook(params)
    if action == "pack":
        return action_pack(params)
    if action == "pack_worldbook":
        return action_pack_worldbook(params)
    raise ValueError(
        f"不支持的 action：{action}（可选 init / unpack / validate / scan_cliches / simulate / list_projects / load_project / save_project / merge_worldbook / pack / pack_worldbook）"
    )


def main():
    parser = argparse.ArgumentParser(description="SillyTavern Character Card & Worldbook Engine")
    parser.add_argument("--params", type=str, default="", help="JSON string of parameters")
    args, _ = parser.parse_known_args()

    raw_json = args.params or os.environ.get("SKILL_PARAMS_JSON", "")
    if not raw_json and not sys.stdin.isatty():
        raw_json = sys.stdin.read().strip()
    params = json.loads(raw_json) if raw_json else {}

    try:
        result = dispatch(params)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        if not result.get("ok", True):
            sys.exit(1)
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.exit(1)


if __name__ == "__main__":
    main()
