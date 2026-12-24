"""Escape-free Codex V4A multi-file patcher with fuzzy hunk matching and atomic ReplaceFileW + .bak rollback."""
import ast
from bisect import bisect_left, bisect_right
import codecs
import difflib
from fnmatch import fnmatchcase
import json
import os
import re
import shutil
import subprocess
from contextlib import nullcontext
from dataclasses import dataclass, field
from pathlib import Path

from code_project import (commit_plan_locked, encode_edit_text, extract_checkpoint_session_meta, file_hash, file_version,
                          finish_patch, list_patch_checkpoints, project_path,
                          recover_overlapping_pending, sha, source, undo_patch)
from job_lock import locked_paths
from project_space import canonical_path_locks, display_path, workstation_mode


MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_PATCH_BYTES = 8 * 1024 * 1024
MAX_PATCH_FILES = 64

_BEGIN_MARKER = "*** Begin Patch"
_END_MARKER = "*** End Patch"
_ADD_PREFIX = "*** Add File: "
_UPDATE_PREFIX = "*** Update File: "
_DELETE_PREFIX = "*** Delete File: "
_MOVE_PREFIX = "*** Move to: "
_EOF_MARKER = "*** End of File"

_UNIFIED_HUNK_RE = re.compile(
    r"^@@\s+-(?P<old>\d+)(?:,(?P<old_count>\d+))?\s+\+(?P<new>\d+)(?:,(?P<new_count>\d+))?\s+@@(?P<label>.*)$"
)
_MAX_CLOSE_MATCH_CANDIDATES = 2000
_MAX_CLOSE_MATCH_LINE_LEN = 240
_UNICODE_PUNCT = str.maketrans({
    "\u2018": "'",
    "\u2019": "'",
    "\u201a": "'",
    "\u201b": "'",
    "\u201c": '"',
    "\u201d": '"',
    "\u201e": '"',
    "\u201f": '"',
    "\u2010": "-",
    "\u2011": "-",
    "\u2012": "-",
    "\u2013": "-",
    "\u2014": "-",
    "\u2015": "-",
    "\u2212": "-",
    "\u00a0": " ",
    "\u2002": " ",
    "\u2003": " ",
    "\u2009": " ",
    "\u202f": " ",
    "\u3000": " ",
})


@dataclass
class Hunk:
    context: str = ""
    old_lines: list = field(default_factory=list)
    new_lines: list = field(default_factory=list)
    is_eof: bool = False
    old_start: int | None = None


@dataclass
class FileOp:
    kind: str  # "add" | "update" | "delete"
    path: str
    move_to: str | None = None
    add_lines: list = field(default_factory=list)
    hunks: list = field(default_factory=list)


_FENCE_OPEN_RE = re.compile(r"^(`{3,}|~{3,})([^\n]*)$")
_GO_PATCH_OPEN_RE = re.compile(r"^<go_patch\b[^>]*>$", re.IGNORECASE)


def _strip_fence(text):
    """Unwrap an optional ``` / ```` / ~~~~ markdown fence or <go_patch> envelope and normalize newlines."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("patch 需要非空补丁文本（*** Begin Patch ... *** End Patch）")
    if len(encode_edit_text(text, "utf-8", "补丁")) > MAX_PATCH_BYTES:
        raise ValueError("单次 patch 超过 8 MiB 上限")
    cleaned = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    lines = cleaned.split("\n")
    if len(lines) >= 3:
        first = lines[0].strip()
        last = lines[-1].strip()
        m_open = _FENCE_OPEN_RE.match(first)
        if m_open:
            fence_tok = m_open.group(1)
            fence_ch = fence_tok[0]
            if len(last) >= len(fence_tok) and set(last) == {fence_ch}:
                lines = lines[1:-1]
                if lines and re.fullmatch(r"turn:[A-Za-z0-9_-]+", lines[0].strip()):
                    lines = lines[1:]
                cleaned = "\n".join(lines).strip()
                return cleaned
        if _GO_PATCH_OPEN_RE.match(first) and last.lower() == "</go_patch>":
            lines = lines[1:-1]
            if lines and re.fullmatch(r"turn:[A-Za-z0-9_-]+", lines[0].strip()):
                lines = lines[1:]
            cleaned = "\n".join(lines).strip()
            return cleaned
    return cleaned


def _parse_hunk_header(line):
    m = _UNIFIED_HUNK_RE.match(line)
    if m:
        return m.group("label").strip()
    if line == "@@":
        return ""
    if line.startswith("@@ "):
        return line[3:].strip()
    if line.startswith("@@"):
        return line[2:].strip()
    return None


def _strip_diff_prefix(raw):
    text = raw.strip().split("\t", 1)[0].strip()
    if text.startswith('"') and text.endswith('"') and len(text) >= 2:
        text = text[1:-1]
    if text in ("/dev/null", "dev/null"):
        return "/dev/null"
    if text.startswith(("a/", "b/")):
        return text[2:]
    return text


def _parse_unified_hunks(lines, start_i):
    """Parse one file's unified-diff hunks respecting @@ -a,b +c,d @@ line budgets.

    Tracking remaining old/new counts ensures deleted lines starting with '-- ' (emitted as '--- ...'
    in unified diffs, e.g. YAML/SQL/Lua/Markdown/CLI flags) are parsed as deletions rather than
    truncating the hunk as a new file header.
    """
    hunks = []
    i = start_i
    n = len(lines)
    while i < n and not lines[i].startswith(("diff --git ", "--- ")):
        cur = lines[i]
        m = _UNIFIED_HUNK_RE.match(cur)
        if not m:
            i += 1
            continue
        rem_old = int(m.group("old_count")) if m.group("old_count") is not None else 1
        rem_new = int(m.group("new_count")) if m.group("new_count") is not None else 1
        hunk = Hunk(context=m.group("label").strip(), old_start=int(m.group("old")))
        i += 1
        while i < n and (rem_old > 0 or rem_new > 0):
            hl = lines[i]
            if hl.startswith("\\ No newline at end of file"):
                i += 1
                continue
            if hl.startswith("diff --git ") or _UNIFIED_HUNK_RE.match(hl):
                break
            if hl.startswith(" "):
                hunk.old_lines.append(hl[1:])
                hunk.new_lines.append(hl[1:])
                rem_old -= 1
                rem_new -= 1
            elif hl.startswith("-"):
                if rem_old <= 0 and hl.startswith("--- ") and i + 1 < n and lines[i + 1].startswith("+++ "):
                    break
                hunk.old_lines.append(hl[1:])
                rem_old -= 1
            elif hl.startswith("+"):
                hunk.new_lines.append(hl[1:])
                rem_new -= 1
            elif hl == "":
                hunk.old_lines.append("")
                hunk.new_lines.append("")
                rem_old -= 1
                rem_new -= 1
            else:
                break
            i += 1
        if i < n and lines[i].startswith("\\ No newline at end of file"):
            i += 1
        hunks.append(hunk)
    return hunks, i


def _parse_unified_diff(lines):
    """Parse standard unified / git diff format into FileOp objects."""
    ops = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        if line.startswith("diff --git "):
            i += 1
            old_path = None
            new_path = None
            rename_from = None
            rename_to = None
            while i < n and not lines[i].startswith(("diff --git ", "--- ", "@@ ")):
                cur = lines[i]
                if cur.startswith("rename from "):
                    rename_from = cur[len("rename from "):].strip()
                elif cur.startswith("rename to "):
                    rename_to = cur[len("rename to "):].strip()
                i += 1
            if i < n and lines[i].startswith("--- "):
                old_path = _strip_diff_prefix(lines[i][4:])
                i += 1
                if i < n and lines[i].startswith("+++ "):
                    new_path = _strip_diff_prefix(lines[i][4:])
                    i += 1
            hunks, i = _parse_unified_hunks(lines, i)
            if old_path == "/dev/null" and new_path and new_path != "/dev/null":
                added = [ln for h in hunks for ln in h.new_lines]
                ops.append(FileOp(kind="add", path=new_path, add_lines=added))
            elif new_path == "/dev/null" and old_path and old_path != "/dev/null":
                ops.append(FileOp(kind="delete", path=old_path))
            elif rename_from and rename_to and not hunks:
                ops.append(FileOp(kind="update", path=rename_from, move_to=rename_to, hunks=[]))
            elif (old_path or rename_from) and hunks:
                src_p = rename_from or old_path
                dst_p = rename_to or (new_path if new_path and new_path != src_p else None)
                ops.append(FileOp(kind="update", path=src_p, move_to=dst_p, hunks=hunks))
            continue
        if line.startswith("--- ") and i + 1 < n and lines[i + 1].startswith("+++ "):
            old_path = _strip_diff_prefix(lines[i][4:])
            new_path = _strip_diff_prefix(lines[i + 1][4:])
            i += 2
            hunks, i = _parse_unified_hunks(lines, i)
            if old_path == "/dev/null" and new_path and new_path != "/dev/null":
                added = [ln for h in hunks for ln in h.new_lines]
                ops.append(FileOp(kind="add", path=new_path, add_lines=added))
            elif new_path == "/dev/null" and old_path and old_path != "/dev/null":
                ops.append(FileOp(kind="delete", path=old_path))
            elif old_path and hunks:
                dst_p = new_path if new_path and new_path != old_path else None
                ops.append(FileOp(kind="update", path=old_path, move_to=dst_p, hunks=hunks))
            continue
        i += 1
    if not ops:
        raise ValueError("补丁缺少起始标记 *** Begin Patch，且未识别到有效的 unified diff")
    if len(ops) > MAX_PATCH_FILES:
        raise ValueError(f"单次 patch 最多修改 {MAX_PATCH_FILES} 个文件")
    return ops


def parse_patch(text):
    """Parse Codex V4A patch syntax (or standard unified git diff) into a list of FileOp objects."""
    cleaned = _strip_fence(text)
    lines = cleaned.split("\n")
    start_idx = None
    end_idx = None
    for idx, line in enumerate(lines):
        if line.strip() == _BEGIN_MARKER:
            start_idx = idx
            break
    if start_idx is None:
        if any(ln.startswith(("diff --git ", "--- ")) for ln in lines) and any(_UNIFIED_HUNK_RE.match(ln) for ln in lines):
            return _parse_unified_diff(lines)
        raise ValueError("补丁缺少起始标记 *** Begin Patch")
    for idx in range(len(lines) - 1, start_idx, -1):
        if lines[idx].rstrip(" \t") == _END_MARKER:
            end_idx = idx
            break
    if end_idx is None:
        raise ValueError("补丁缺少结束标记 *** End Patch")

    body = lines[start_idx + 1 : end_idx]
    ops = []
    i = 0
    n = len(body)
    while i < n:
        line = body[i]
        if not line.strip():
            i += 1
            continue
        if line.startswith(_ADD_PREFIX):
            raw_path = line[len(_ADD_PREFIX) :].strip()
            if not raw_path:
                raise ValueError("Add File 缺少文件路径")
            i += 1
            added = []
            while i < n and not body[i].startswith("*** "):
                cur = body[i]
                if cur == "":
                    j = i + 1
                    while j < n and body[j] == "":
                        j += 1
                    if j == n or body[j].startswith("*** "):
                        i = j
                        break
                if not cur.startswith("+"):
                    raise ValueError(f"Add File ({raw_path}) 内容行必须以 '+' 开头：{cur[:80]}")
                added.append(cur[1:])
                i += 1
            ops.append(FileOp(kind="add", path=raw_path, add_lines=added))
        elif line.startswith(_DELETE_PREFIX):
            raw_path = line[len(_DELETE_PREFIX) :].strip()
            if not raw_path:
                raise ValueError("Delete File 缺少文件路径")
            i += 1
            ops.append(FileOp(kind="delete", path=raw_path))
        elif line.startswith(_UPDATE_PREFIX):
            raw_path = line[len(_UPDATE_PREFIX) :].strip()
            if not raw_path:
                raise ValueError("Update File 缺少文件路径")
            i += 1
            move_to = None
            if i < n and body[i].startswith(_MOVE_PREFIX):
                move_to = body[i][len(_MOVE_PREFIX) :].strip()
                if not move_to:
                    raise ValueError(f"Update File ({raw_path}) 的 Move to 缺少目标路径")
                i += 1
            hunks = []
            current = None
            while i < n:
                cur = body[i]
                if cur.startswith((_ADD_PREFIX, _UPDATE_PREFIX, _DELETE_PREFIX, _BEGIN_MARKER, _END_MARKER)):
                    break
                if cur.rstrip(" \t") == _EOF_MARKER:
                    if current is None:
                        raise ValueError(f"Update File ({raw_path}) 中 *** End of File 缺少前导 hunk")
                    current.is_eof = True
                    hunks.append(current)
                    current = None
                    i += 1
                    continue
                if cur.startswith("@@"):
                    if current is not None:
                        hunks.append(current)
                    ctx = _parse_hunk_header(cur)
                    unified = _UNIFIED_HUNK_RE.match(cur)
                    current = Hunk(context=ctx or "", old_start=int(unified.group("old")) if unified else None)
                    i += 1
                    continue
                if cur == "":
                    # Tolerate trailing blank separator lines between sections; inside a hunk treat as blank context.
                    if current is not None:
                        # Look ahead: if next non-empty line is a new file header, stop this hunk.
                        j = i + 1
                        while j < n and body[j] == "":
                            j += 1
                        if j < n and body[j].startswith("@@"):
                            i = j
                            continue
                        if j >= n or body[j].startswith((_ADD_PREFIX, _UPDATE_PREFIX, _DELETE_PREFIX)):
                            i = j
                            break
                        current.old_lines.append("")
                        current.new_lines.append("")
                    i += 1
                    continue
                prefix = cur[0]
                if prefix in (" ", "-", "+"):
                    if current is None:
                        current = Hunk(context="")
                    payload = cur[1:]
                    if prefix == " ":
                        current.old_lines.append(payload)
                        current.new_lines.append(payload)
                    elif prefix == "-":
                        current.old_lines.append(payload)
                    else:
                        current.new_lines.append(payload)
                    i += 1
                    continue
                raise ValueError(f"Update File ({raw_path}) 遇到无法解析的补丁行：{cur[:80]}")
            if current is not None:
                hunks.append(current)
            if not hunks and not move_to:
                raise ValueError(f"Update File ({raw_path}) 缺少修改片段（@@ hunk）")
            ops.append(FileOp(kind="update", path=raw_path, move_to=move_to, hunks=hunks))
        else:
            raise ValueError(f"补丁指令无效：{line[:80]}")

    if not ops:
        raise ValueError("补丁中不包含任何文件操作")
    if len(ops) > MAX_PATCH_FILES:
        raise ValueError(f"单次补丁最多支持 {MAX_PATCH_FILES} 个文件操作")
    return ops


def _norm_fuzzy(line):
    return " ".join(line.translate(_UNICODE_PUNCT).strip().split())


_LINE_NORMALIZERS = {2: lambda line: line.rstrip(" \t"), 3: str.strip, 4: _norm_fuzzy, 5: str.casefold}


class _PatchLineIndex:
    """All hunks in an edit match the same original file, before replacements are applied."""

    def __init__(self, lines):
        self.forms = {1: lines}
        self.postings = {}

    def form(self, tier):
        if tier not in self.forms:
            normalize = _LINE_NORMALIZERS[tier]
            self.forms[tier] = [normalize(line) for line in self.forms[1]]
        return self.forms[tier]

    def anchor_positions(self, tier, key):
        # Stripped keys cover exact and trailing-space matches too. Fuzzy punctuation needs its own index.
        index_tier = 4 if tier == 4 else 3
        if index_tier not in self.postings:
            postings = {}
            for pos, text in enumerate(self.form(index_tier)):
                if not text:
                    continue
                previous = postings.get(text)
                if previous is None:
                    postings[text] = pos
                elif isinstance(previous, int):
                    postings[text] = [previous, pos]
                else:
                    previous.append(pos)
            self.postings[index_tier] = postings
        positions = self.postings[index_tier].get(key, ())
        return (positions,) if isinstance(positions, int) else positions


def _tier5_similarity_seek(lines, pattern, start, *, hinted=None, index=None):
    """Tier-5 bounded difflib.SequenceMatcher alignment (>=0.92 similarity and >=0.08 unique margin)."""
    plen = len(pattern)
    n = len(lines)
    if plen == 0 or plen > n:
        return None
    pat_text = "\n".join(pattern)
    if plen < 2 and len(pat_text.strip()) < 12:
        return None
    max_start = n - plen
    if max_start <= 2000:
        candidates = range(0, max_start + 1)
    else:
        chosen = []
        seen = set()
        center = max(0, min(max_start, hinted if hinted is not None else start))
        for idx in range(max(0, center - 400), min(max_start + 1, center + 401)):
            chosen.append(idx)
            seen.add(idx)
        anchor_line = next((ln.strip() for ln in pattern if len(ln.strip()) >= 6), "")
        tokens = sorted({tok for tok in re.findall(r"[A-Za-z0-9_\u4e00-\u9fff]{3,}", anchor_line)}, key=len, reverse=True)
        if tokens:
            tok_low = tokens[0].casefold()
            hits = 0
            folded = (index or _PatchLineIndex(lines)).form(5)
            for idx in range(0, max_start + 1):
                if idx in seen:
                    continue
                if any(tok_low in folded[idx + k] for k in range(plen)):
                    chosen.append(idx)
                    seen.add(idx)
                    hits += 1
                    if hits >= 400:
                        break
        candidates = chosen

    scored = []
    for idx in candidates:
        cand_text = "\n".join(lines[idx : idx + plen])
        sm = difflib.SequenceMatcher(None, pat_text, cand_text)
        if sm.quick_ratio() < 0.88:
            continue
        ratio = sm.ratio()
        if ratio >= 0.80:
            scored.append((ratio, idx))
    if not scored:
        return None
    scored.sort(key=lambda item: (-item[0], abs(item[1] - (hinted if hinted is not None else start))))
    best_ratio, best_idx = scored[0]
    if best_ratio < 0.92:
        return None
    # Find strongest non-overlapping runner-up region (windows overlapping best_idx share lines with it).
    second_best = 0.0
    for ratio, idx in scored[1:]:
        if abs(idx - best_idx) >= plen:
            second_best = ratio
            break
    if (best_ratio - second_best) < 0.08:
        return None
    return best_idx


def _seek_sequence(lines, pattern, start, eof=False, *, hinted=None, allow_tier5=True, index=None):
    """5-tier fuzzy sequence locator (exact -> rstrip -> strip -> normalized punct/space -> bounded SequenceMatcher)
    with hunk.old_start proximity tiebreak on multi-match. Returns (index, tier) or (None, 0)."""
    if not pattern:
        return len(lines) if eof else min(start, len(lines)), 1
    plen = len(pattern)
    n = len(lines)
    if plen > n:
        return None, 0

    index = index or _PatchLineIndex(lines)
    last = n - plen
    lo = max(0, min(start, last))
    if hinted is None:
        bands = [(None, [(lo, last)])]
    else:
        bands = [(50, [(hinted - 50, hinted + 50)]),
                 (300, [(hinted - 300, hinted - 51), (hinted + 51, hinted + 300)]),
                 (None, [(lo, hinted - 301), (hinted + 301, last)])]
    anchor = next((i for i, line in enumerate(pattern) if line.strip()), None)
    for tier in (1, 2, 3, 4):
        haystack = index.form(tier)
        needle = list(pattern) if tier == 1 else [_LINE_NORMALIZERS[tier](line) for line in pattern]
        if eof and haystack[last:last + plen] == needle:
            return last, tier
        matches = []
        for radius, ranges in bands:
            for left, right in ranges:
                left, right = max(lo, left), min(last, right)
                if left > right:
                    continue
                if radius is not None or anchor is None:
                    candidates = range(left, right + 1)
                else:
                    positions = index.anchor_positions(tier, needle[anchor].strip())
                    a = bisect_left(positions, left + anchor)
                    b = bisect_right(positions, right + anchor)
                    candidates = (positions[i] - anchor for i in range(a, b))
                for pos in candidates:
                    if haystack[pos] == needle[0] and all(haystack[pos + k] == needle[k] for k in range(1, plen)):
                        matches.append(pos)
            if hinted is not None and matches:
                nearest = sorted(matches, key=lambda pos: abs(pos - hinted))[:2]
                distance = abs(nearest[0] - hinted)
                # No position outside this band can overturn the original two-to-one tiebreak.
                if distance <= 40 and (radius is None or 2 * distance <= radius):
                    if len(nearest) == 1 or abs(nearest[1] - hinted) >= max(1, 2 * distance):
                        return nearest[0], tier
        if len(matches) == 1:
            return matches[0], tier
        if len(matches) > 1:
            sample_locs = []
            for pos in sorted(matches)[:3]:
                end_ln = min(n, pos + plen)
                first_txt = lines[pos][:80] if pos < n else ""
                sample_locs.append(f"L{pos + 1}-L{end_ln}: {first_txt!r}")
            raise ValueError(f"补丁上下文匹配多处（{len(matches)} 处），请给出唯一上下文或准确行号；匹配位置：{', '.join(sample_locs)}")

    if allow_tier5:
        t5 = _tier5_similarity_seek(lines, pattern, start, hinted=hinted, index=index)
        if t5 is not None:
            return t5, 5
    return None, 0


def _indent_prefix(line):
    return line[: len(line) - len(line.lstrip(" \t"))]


def _adjust_fuzzy_indent(matched_old, pattern_old, new_lines):
    """If fuzzy match shifted leading indent uniformly, carry that indent shift to new_lines."""
    deltas = set()
    for actual, pat in zip(matched_old, pattern_old):
        if not actual.strip() or not pat.strip():
            continue
        ai, pi = _indent_prefix(actual), _indent_prefix(pat)
        if ai.startswith(pi):
            deltas.add(("add", ai[len(pi) :]))
        elif pi.startswith(ai):
            deltas.add(("sub", pi[len(ai) :]))
        else:
            return new_lines
    if len(deltas) != 1:
        return new_lines
    op, diff = next(iter(deltas))
    if not diff:
        return new_lines
    adjusted = []
    for line in new_lines:
        if not line.strip():
            adjusted.append(line)
        elif op == "add":
            adjusted.append(diff + line)
        elif line.startswith(diff):
            adjusted.append(line[len(diff) :])
        else:
            return new_lines
    return adjusted


def _bounded_close_matches(needle, file_lines, *, hint=0, n=3, cutoff=0.35):
    """Bound difflib.get_close_matches to at most _MAX_CLOSE_MATCH_CANDIDATES short lines so 80k-line files never freeze."""
    if not file_lines:
        return []
    query = (needle or "")[:_MAX_CLOSE_MATCH_LINE_LEN]
    total = len(file_lines)
    if total <= _MAX_CLOSE_MATCH_CANDIDATES:
        indices = range(total)
    else:
        chosen = []
        seen = set()
        tokens = sorted({tok for tok in re.findall(r"[A-Za-z0-9_\u4e00-\u9fff]{3,}", query)}, key=len, reverse=True)
        if tokens:
            anchor = tokens[0].casefold()
            for idx, ln in enumerate(file_lines):
                if anchor in ln[:_MAX_CLOSE_MATCH_LINE_LEN].casefold():
                    chosen.append(idx)
                    seen.add(idx)
                    if len(chosen) >= _MAX_CLOSE_MATCH_CANDIDATES // 2:
                        break
        center = max(0, min(total - 1, hint or 0))
        half = (_MAX_CLOSE_MATCH_CANDIDATES - len(chosen)) // 2
        lo = max(0, center - half)
        hi = min(total, lo + (_MAX_CLOSE_MATCH_CANDIDATES - len(chosen)))
        for idx in range(lo, hi):
            if idx not in seen:
                chosen.append(idx)
                seen.add(idx)
        indices = chosen

    # Map truncated unique candidate text -> first 1-based line number
    by_text = {}
    for idx in indices:
        sample = file_lines[idx][:_MAX_CLOSE_MATCH_LINE_LEN]
        if sample and sample not in by_text:
            by_text[sample] = idx + 1
    near = difflib.get_close_matches(query, list(by_text.keys()), n=n, cutoff=cutoff)
    return [(by_text[sample], sample[:120]) for sample in near]


def _bounded_edit_clues(file_lines, old_lines, *, hint=0, n=3, radius=2):
    """Return up to n nearest candidate line ranges (with compact numbered snippets) for hunk mismatch recovery."""
    if not file_lines:
        return []
    total = len(file_lines)
    anchors = []
    seen_anchors = set()
    nonempty = [ln for ln in (old_lines or []) if isinstance(ln, str) and ln.strip()]
    # Prioritize first non-empty line plus up to 2 longest distinctive anchor lines.
    ordered = []
    if nonempty:
        ordered.append(nonempty[0])
        for ln in sorted(nonempty[1:], key=lambda s: len(s.strip()), reverse=True):
            ordered.append(ln)
    elif old_lines:
        ordered.append(str(old_lines[0]))
    for ln in ordered:
        trimmed = ln.strip()[:_MAX_CLOSE_MATCH_LINE_LEN]
        if trimmed and trimmed not in seen_anchors:
            seen_anchors.add(trimmed)
            anchors.append(trimmed)
            if len(anchors) >= 3:
                break
    if not anchors:
        return []

    # Collect bounded candidate line indices around hint + anchor token hits.
    if total <= _MAX_CLOSE_MATCH_CANDIDATES:
        candidate_indices = list(range(total))
    else:
        chosen = []
        seen_idx = set()
        tokens = []
        for anc in anchors:
            for tok in sorted({t for t in re.findall(r"[A-Za-z0-9_\u4e00-\u9fff]{3,}", anc)}, key=len, reverse=True)[:2]:
                low = tok.casefold()
                if low not in tokens:
                    tokens.append(low)
        for tok in tokens[:4]:
            for idx, ln in enumerate(file_lines):
                if idx in seen_idx:
                    continue
                if tok in ln[:_MAX_CLOSE_MATCH_LINE_LEN].casefold():
                    chosen.append(idx)
                    seen_idx.add(idx)
                    if len(chosen) >= _MAX_CLOSE_MATCH_CANDIDATES // 2:
                        break
            if len(chosen) >= _MAX_CLOSE_MATCH_CANDIDATES // 2:
                break
        center = max(0, min(total - 1, hint or 0))
        half = (_MAX_CLOSE_MATCH_CANDIDATES - len(chosen)) // 2
        lo = max(0, center - half)
        hi = min(total, lo + (_MAX_CLOSE_MATCH_CANDIDATES - len(chosen)))
        for idx in range(lo, hi):
            if idx not in seen_idx:
                chosen.append(idx)
                seen_idx.add(idx)
        candidate_indices = chosen

    block_query = "\n".join(ln.strip() for ln in nonempty[:8])[:600]
    block_len = max(1, min(len(old_lines or [1]), 8))
    hint_pos = max(0, min(total - 1, hint or 0))

    scored = []
    for idx in candidate_indices:
        line_sample = file_lines[idx].strip()[:_MAX_CLOSE_MATCH_LINE_LEN]
        if not line_sample:
            continue
        best_line_score = 0.0
        for anc in anchors:
            sm = difflib.SequenceMatcher(None, anc, line_sample)
            if sm.quick_ratio() >= 0.35:
                r = sm.ratio()
                if r > best_line_score:
                    best_line_score = r
        if best_line_score < 0.35:
            continue
        win_lo = max(0, idx - 1)
        win_hi = min(total, idx + block_len + 1)
        win_text = "\n".join(ln.strip() for ln in file_lines[win_lo:win_hi])[:600]
        block_score = difflib.SequenceMatcher(None, block_query, win_text).ratio() if block_query else best_line_score
        score = 0.55 * best_line_score + 0.45 * block_score
        scored.append((score, -abs(idx - hint_pos), idx))

    if not scored:
        # Fallback to single-line close matches if block similarity didn't cross threshold
        fallback = _bounded_close_matches(anchors[0], file_lines, hint=hint_pos, n=n, cutoff=0.3)
        scored = [(0.35, 0, ln_no - 1) for ln_no, _ in fallback]

    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    clues = []
    used_ranges = []
    span_half = max(1, radius)
    for _, _, idx in scored:
        r_start = max(0, idx - span_half)
        r_end = min(total - 1, idx + max(span_half, min(block_len, 4)))
        if any(not (r_end < u0 or r_start > u1) for u0, u1 in used_ranges):
            continue
        used_ranges.append((r_start, r_end))
        snippet_lines = [f"{ln_i + 1}| {file_lines[ln_i][:100]}" for ln_i in range(r_start, min(r_end + 1, r_start + 5))]
        clues.append({
            "range": f"L{r_start + 1}-L{r_end + 1}",
            "start_line": r_start + 1,
            "end_line": r_end + 1,
            "snippet": " / ".join(snippet_lines),
        })
        if len(clues) >= n:
            break
    return clues


def _format_edit_clues(clues):
    if not clues:
        return "无相近候选行"
    return "; ".join(f"{c['range']}: [{c['snippet']}]" for c in clues)


def _quick_js_syntax_check(text, rel_path):
    """Zero-cost fallback JS/MJS bracket & unclosed-string balance check when node is unavailable."""
    stack = []
    pairs = {"(": ")", "[": "]", "{": "}"}
    closing = {")": "(", "]": "[", "}": "{"}
    i = 0
    n = len(text)
    line = 1
    in_str = None
    in_line_comment = False
    in_block_comment = False
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if ch == "\n":
            line += 1
            in_line_comment = False
            if in_str in ("'", '"'):
                return {"path": rel_path, "kind": "js_syntax", "line": line - 1, "message": f"Unterminated string literal ({in_str}) on line {line - 1}"}
            i += 1
            continue
        if in_line_comment:
            i += 1
            continue
        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                i += 2
            else:
                i += 1
            continue
        if in_str is not None:
            if ch == "\\":
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch == "/" and nxt == "/":
            in_line_comment = True
            i += 2
            continue
        if ch == "/" and nxt == "*":
            in_block_comment = True
            i += 2
            continue
        if ch in ("'", '"', "`"):
            in_str = ch
            i += 1
            continue
        if ch in pairs:
            stack.append((ch, line))
        elif ch in closing:
            if not stack or stack[-1][0] != closing[ch]:
                return {"path": rel_path, "kind": "js_syntax", "line": line, "message": f"Unexpected closing '{ch}' at line {line}"}
            stack.pop()
        i += 1
    if in_block_comment:
        return {"path": rel_path, "kind": "js_syntax", "line": line, "message": "Unterminated block comment /* ... */"}
    if in_str is not None:
        return {"path": rel_path, "kind": "js_syntax", "line": line, "message": f"Unterminated string/template literal ({in_str})"}
    if stack:
        opener, open_line = stack[-1]
        return {"path": rel_path, "kind": "js_syntax", "line": open_line, "message": f"Unclosed '{opener}' opened at line {open_line}"}
    return None


def _quick_html_syntax_check(text, rel_path):
    """Lightweight HTML syntax check catching unclosed <script>/<style> or severe tag mismatches."""
    from html.parser import HTMLParser

    void_tags = {
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr",
    }
    strict_balance = {"html", "head", "body", "script", "style", "table", "thead", "tbody", "tr", "ul", "ol", "select", "form", "svg", "canvas"}

    class _Checker(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=False)
            self.stack = []
            self.issue = None

        def handle_starttag(self, tag, attrs):
            if self.issue:
                return
            t = tag.lower()
            if t not in void_tags and t in strict_balance:
                self.stack.append((t, self.getpos()[0]))

        def handle_endtag(self, tag):
            if self.issue:
                return
            t = tag.lower()
            if t not in strict_balance:
                return
            if not self.stack:
                self.issue = (self.getpos()[0], f"Unexpected closing </{t}> tag at line {self.getpos()[0]}")
                return
            if self.stack[-1][0] == t:
                self.stack.pop()
                return
            for idx in range(len(self.stack) - 1, -1, -1):
                if self.stack[idx][0] == t:
                    unclosed_tag, unclosed_line = self.stack[-1]
                    self.issue = (
                        self.getpos()[0],
                        f"Mismatched closing </{t}> at line {self.getpos()[0]} (unclosed <{unclosed_tag}> opened at line {unclosed_line})",
                    )
                    return
            self.issue = (self.getpos()[0], f"Unexpected closing </{t}> tag at line {self.getpos()[0]}")

    parser = _Checker()
    try:
        parser.feed(text)
        parser.close()
    except Exception as exc:
        return {"path": rel_path, "kind": "html_syntax", "line": parser.getpos()[0], "message": str(exc)[:240]}
    if parser.issue:
        line, msg = parser.issue
        return {"path": rel_path, "kind": "html_syntax", "line": line, "message": msg[:240]}
    if parser.stack:
        tag, open_line = parser.stack[-1]
        if tag in ("script", "style", "svg", "html", "body", "head", "table", "form", "select"):
            return {
                "path": rel_path,
                "kind": "html_syntax",
                "line": open_line,
                "message": f"Unclosed <{tag}> opened at line {open_line}",
            }
    return None


_NODE_BATCH_SYNTAX = r"""
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const types = new Map();
function packageType(dir) {
  if (types.has(dir)) return types.get(dir);
  let type;
  try { type = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).type || 'auto'; }
  catch {
    const up = path.dirname(dir);
    type = up === dir || path.basename(dir) === 'node_modules' ? 'auto' : packageType(up);
  }
  types.set(dir, type);
  return type;
}
const results = [];
for (const file of JSON.parse(fs.readFileSync(0, 'utf8'))) {
  let source;
  try { source = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, ''); }
  catch { results.push(false); continue; }
  const ext = path.extname(file).toLowerCase();
  const type = ext === '.mjs' ? 'module' : ext === '.cjs' ? 'commonjs' : packageType(path.dirname(file));
  try {
    if (type === 'module') new vm.SourceTextModule(source, {identifier:file});
    else {
      try { vm.compileFunction(source, ['exports','require','module','__filename','__dirname'], {filename:file}); }
      catch (err) {
        if (type === 'commonjs') throw err;
        try { new vm.SourceTextModule(source, {identifier:file}); }
        catch { throw err; }
      }
    }
    results.push(null);
  } catch (err) {
    const first = String(err.stack || '').split('\n')[0], match = first.match(/:(\d+)(?::\d+)?$/);
    results.push({message:'SyntaxError: ' + String(err.message).slice(0,220), line:match ? Number(match[1]) : null});
  }
}
process.stdout.write(JSON.stringify(results));
"""


def _batch_js_syntax(plan):
    paths = [p for p, _, after in plan if after is not None and len(after) <= 1024 * 1024
             and p.suffix.lower() in (".js", ".cjs", ".mjs") and p.is_file()]
    node = (shutil.which("node.exe") or shutil.which("node")) if paths else None
    if not node:
        return {}
    try:
        proc = subprocess.run([node, "--no-warnings", "--experimental-vm-modules", "-e", _NODE_BATCH_SYNTAX],
                              input=json.dumps([str(p.resolve()) for p in paths]).encode(),
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1.5 + 0.15 * len(paths),
                              creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        results = json.loads(proc.stdout) if proc.returncode == 0 else []
        return {p: item for p, item in zip(paths, results) if item is None or isinstance(item, dict)}
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return {}


def check_post_edit_syntax(plan, *, root=None, on_disk=True):
    """Run fast, zero/low-cost post-edit syntax validation on written .py, .json, .js/.ts, and .html files."""
    plan = tuple(plan)
    warnings = []
    js_results = _batch_js_syntax(plan) if on_disk else {}
    for path, _, after in plan:
        if after is None or len(after) > 1024 * 1024:
            continue
        ext = path.suffix.lower()
        if ext not in (".py", ".pyw", ".pyi", ".json", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".html", ".htm"):
            continue
        rel = display_path(root, path)
        if ext in (".py", ".pyw", ".pyi"):
            try:
                text = after.decode("utf-8-sig")
            except UnicodeDecodeError:
                text = after.decode("utf-8", errors="replace")
            try:
                ast.parse(text, filename=rel)
            except SyntaxError as exc:
                msg = str(exc.msg or exc)
                if exc.lineno:
                    msg = f"{msg} (line {exc.lineno})"
                warnings.append({
                    "path": rel,
                    "kind": "python_syntax",
                    "line": exc.lineno,
                    "column": exc.offset,
                    "message": msg[:240],
                })
        elif ext == ".json":
            try:
                text = after.decode("utf-8-sig")
                json.loads(text)
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                line = getattr(exc, "lineno", None)
                col = getattr(exc, "colno", None)
                msg = getattr(exc, "msg", str(exc))
                if line is not None:
                    msg = f"{msg} (line {line}, col {col})" if col is not None else f"{msg} (line {line})"
                warnings.append({
                    "path": rel,
                    "kind": "json_syntax",
                    "line": line,
                    "column": col,
                    "message": str(msg)[:240],
                })
        elif ext in (".js", ".mjs", ".cjs"):
            if path in js_results:
                if js_results[path] is not None:
                    warnings.append({"path": rel, "kind": "js_syntax", **js_results[path]})
            else:
                text = after.decode("utf-8-sig", errors="replace")
                w = _quick_js_syntax_check(text, rel)
                if w is not None:
                    warnings.append(w)
        elif ext in (".ts", ".tsx"):
            text = after.decode("utf-8-sig", errors="replace")
            w = _quick_js_syntax_check(text, rel)
            if w is not None:
                w["kind"] = "ts_syntax"
                warnings.append(w)
        elif ext in (".html", ".htm"):
            text = after.decode("utf-8-sig", errors="replace")
            w = _quick_html_syntax_check(text, rel)
            if w is not None:
                warnings.append(w)
    return warnings


def _split_lines_preserving_endings(value):
    """Split text into (bodies, endings) where bodies[i] + endings[i] reconstructs value byte-for-byte."""
    if not value:
        return [], []
    raw_lines = value.splitlines(keepends=True)
    bodies = []
    endings = []
    for ln in raw_lines:
        body = ln.rstrip("\r\n")
        bodies.append(body)
        endings.append(ln[len(body):])
    return bodies, endings


def _dominant_newline(endings, fallback="\n"):
    crlf = sum(1 for e in endings if e == "\r\n")
    lf = sum(1 for e in endings if e == "\n")
    if crlf > lf:
        return "\r\n"
    if lf > 0:
        return "\n"
    if crlf > 0:
        return "\r\n"
    return fallback


def _match_editorconfig_section(section_glob, rel_posix, filename):
    """Match a simple .editorconfig section glob (supporting {a,b} alternatives and * / **)."""
    pat = section_glob.strip().replace("\\", "/")
    if not pat:
        return False
    alts = [pat]
    expanded = []
    while alts:
        cur = alts.pop()
        m = re.search(r"\{([^{}]*,[^{}]*)\}", cur)
        if m:
            for piece in m.group(1).split(","):
                alts.append(cur[:m.start()] + piece + cur[m.end():])
            if len(alts) + len(expanded) > 64:
                break
        else:
            expanded.append(cur)
    rel_low = rel_posix.casefold()
    name_low = filename.casefold()
    for choice in expanded:
        c = choice.lstrip("/").casefold()
        if "/" in c:
            if fnmatchcase(rel_low, c):
                return True
        else:
            if fnmatchcase(name_low, c) or fnmatchcase(rel_low, c):
                return True
    return False


def _editorconfig_prefs(target_path, root=None):
    """Inspect .editorconfig files from target_path.parent up to root for end_of_line and charset."""
    eol = "\n"
    bom = b""
    stop_dir = Path(root).resolve() if root is not None else None
    chain = []
    cur = target_path.parent.resolve()
    for _ in range(16):
        ec = cur / ".editorconfig"
        if ec.is_file():
            chain.append((cur, ec))
            try:
                head_txt = ec.read_bytes()[:65536].decode("utf-8-sig", errors="ignore")
                if re.search(r"(?im)^\s*root\s*=\s*true\s*$", head_txt):
                    break
            except OSError:
                pass
        if stop_dir is not None and cur == stop_dir:
            break
        if cur.parent == cur:
            break
        cur = cur.parent
    # Apply from outermost to innermost so nearer .editorconfig wins.
    for ec_dir, ec_file in reversed(chain):
        try:
            text = ec_file.read_bytes()[:65536].decode("utf-8-sig", errors="ignore")
            rel_posix = target_path.resolve().relative_to(ec_dir).as_posix()
        except (OSError, ValueError):
            continue
        active = False
        for raw_ln in text.splitlines():
            s = raw_ln.strip()
            if not s or s.startswith(("#", ";")):
                continue
            if s.startswith("[") and s.endswith("]"):
                active = _match_editorconfig_section(s[1:-1], rel_posix, target_path.name)
                continue
            if not active or "=" not in s:
                continue
            k, v = (part.strip().lower() for part in s.split("=", 1))
            if k == "end_of_line":
                if v == "crlf":
                    eol = "\r\n"
                elif v == "lf":
                    eol = "\n"
                elif v == "cr":
                    eol = "\r"
            elif k == "charset":
                if v == "utf-8-bom":
                    bom = codecs.BOM_UTF8
                elif v == "utf-8":
                    bom = b""
    return eol, bom


def apply_hunks_to_text(value, hunks, filename="<file>", *, meta=None):
    """Apply V4A hunks to text, preserving untouched lines' exact line endings and trailing newline."""
    file_lines, file_ends = _split_lines_preserving_endings(value)
    line_index = _PatchLineIndex(file_lines)
    dominant_nl = _dominant_newline(file_ends, fallback="\n")
    had_trailing_nl = bool(file_ends and file_ends[-1] != "")

    replacements = []
    cursor = 0
    for hunk_idx, hunk in enumerate(hunks, 1):
        search_from = cursor
        hinted = max(0, hunk.old_start - 1) if hunk.old_start is not None else None
        exact_hint = (hinted is not None and bool(hunk.old_lines) and
                      (not hunk.is_eof or hinted + len(hunk.old_lines) == len(file_lines)) and
                      file_lines[hinted:hinted + len(hunk.old_lines)] == hunk.old_lines)
        ctx_tier = 1
        if hunk.context and not exact_hint:
            try:
                ctx_pos, ctx_tier = _seek_sequence(file_lines, [hunk.context], cursor, eof=False, hinted=hinted, allow_tier5=False, index=line_index)
                if ctx_pos is None and cursor > 0:
                    ctx_pos, ctx_tier = _seek_sequence(file_lines, [hunk.context], 0, eof=False, hinted=hinted, allow_tier5=False, index=line_index)
            except ValueError:
                if hunk.old_lines:
                    ctx_pos = None
                else:
                    raise
            if ctx_pos is None:
                if not hunk.old_lines:
                    clues = _bounded_edit_clues(file_lines, [hunk.context], hint=hinted or cursor, n=3)
                    raise ValueError(f"{filename} 第 {hunk_idx} 个 hunk 找不到上下文锚点「{hunk.context[:80]}」；候选行范围：{_format_edit_clues(clues)}")
                search_from = cursor
            else:
                search_from = ctx_pos

        if not hunk.old_lines:
            if hunk.old_start is not None and not hunk.is_eof:
                insert_at = hunk.old_start
                if insert_at > len(file_lines):
                    raise ValueError(f"{filename} 第 {hunk_idx} 个 hunk 的插入行号超出文件")
            else:
                insert_at = len(file_lines) if hunk.is_eof or not hunk.context else min(len(file_lines), search_from + 1)
            replacements.append((insert_at, insert_at, list(hunk.new_lines), [], ctx_tier))
            cursor = insert_at
            continue

        if exact_hint:
            pos, tier = hinted, 1
        else:
            # An unanchored unified hunk may have shifted in either direction.
            first_from = 0 if (hinted is not None and not hunk.context) else search_from
            pos, tier = _seek_sequence(file_lines, hunk.old_lines, first_from, eof=hunk.is_eof, hinted=hinted, index=line_index)
            if pos is None and first_from > 0:
                pos, tier = _seek_sequence(file_lines, hunk.old_lines, 0, eof=hunk.is_eof, hinted=hinted, index=line_index)
        if pos is None:
            clues = _bounded_edit_clues(file_lines, hunk.old_lines, hint=hinted or search_from, n=3)
            raise ValueError(f"{filename} 第 {hunk_idx} 个 hunk 匹配失败，请核对上下文；候选行范围：{_format_edit_clues(clues)}")

        end = pos + len(hunk.old_lines)
        new_block = list(hunk.new_lines)
        if tier >= 3:
            new_block = _adjust_fuzzy_indent(file_lines[pos:end], hunk.old_lines, new_block)
        replacements.append((pos, end, new_block, file_lines[pos:end], tier))
        cursor = end

    # Sort and ensure non-overlapping spans, then apply from bottom to top preserving untouched lines' exact endings.
    replacements.sort(key=lambda r: (r[0], r[1]))
    for prev, nxt in zip(replacements, replacements[1:]):
        if prev[1] > nxt[0]:
            raise ValueError(f"{filename} 中存在重叠的补丁片段（第 {prev[0]+1}-{prev[1]} 行与第 {nxt[0]+1}-{nxt[1]} 行）")

    if meta is not None:
        line_shifts = []
        cum_delta = 0
        applied = []
        for start, end, new_block, orig_span, tier in replacements:
            # One-based inclusive post-edit lines. A deletion spans an empty interval.
            first = start + cum_delta + 1
            delta = len(new_block) - (end - start)
            applied.append({"start_line": first, "end_line": first + len(new_block) - 1,
                            "delta": delta, "tier": tier})
            diff_m = difflib.SequenceMatcher(None, orig_span, new_block, autojunk=False)
            for tag, i1, i2, j1, j2 in diff_m.get_opcodes():
                if tag == "equal":
                    continue
                line_shifts.append({
                    "old_start": start + i1 + 1,
                    "old_count": i2 - i1,
                    "new_start": start + cum_delta + j1 + 1,
                    "new_count": j2 - j1,
                })
            cum_delta += delta
        meta["hunks"] = applied
        if any(h["tier"] >= 4 for h in applied):
            meta["fuzzy_matched"] = True
        meta["line_shifts"] = line_shifts

    result_bodies = list(file_lines)
    result_ends = list(file_ends)
    for start, end, new_block, _, _tier in reversed(replacements):
        span_ends = result_ends[start:end]
        local_nl = _dominant_newline(span_ends, fallback=dominant_nl) if span_ends else dominant_nl
        orig_span_bodies = result_bodies[start:end]
        # Map unchanged context lines inside this hunk back to their original line endings.
        matcher = difflib.SequenceMatcher(None, orig_span_bodies, new_block, autojunk=False)
        new_ends = [local_nl] * len(new_block)
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                for offset_k in range(i2 - i1):
                    orig_end = span_ends[i1 + offset_k]
                    new_ends[j1 + offset_k] = orig_end if orig_end else local_nl
        # If replacing at EOF of a file that had no trailing newline, preserve no-trailing-newline on final line.
        touches_eof = (end == len(result_bodies))
        if touches_eof and not had_trailing_nl and value and new_ends:
            new_ends[-1] = ""
        # If inserting at EOF after an existing line that lacked a trailing newline, terminate that preceding line.
        if start == end == len(result_bodies) and start > 0 and new_block and result_ends[-1] == "":
            result_ends[-1] = dominant_nl
            if not had_trailing_nl and new_ends:
                new_ends[-1] = ""
        result_bodies[start:end] = new_block
        result_ends[start:end] = new_ends

    if not result_bodies:
        return ""
    # Ensure non-final lines always have a newline separator.
    for i in range(len(result_ends) - 1):
        if not result_ends[i]:
            result_ends[i] = dominant_nl
    if not value and result_ends and not result_ends[-1]:
        result_ends[-1] = dominant_nl
    return "".join(b + e for b, e in zip(result_bodies, result_ends))


def check_write_access():
    if workstation_mode() == "readonly":
        raise ValueError("当前电脑权限为只读，无法应用补丁")
    if (Path(__file__).resolve().parents[1] / "desktop-stop.txt").exists():
        raise ValueError("桌面操作已急停")


def apply_patch(root, args, receipts, locked, atomic_json, read_json, canonical_digest, *, desktop=None):
    """Validate and atomically apply a Codex V4A multi-file patch with ReplaceFileW + .bak rollback,
    sorted per-canonical-path locks, and first-class undo / checkpoints."""
    action = args.get("action")
    session_meta = extract_checkpoint_session_meta(args)
    if action == "undo":
        return undo_patch(
            root,
            args.get("checkpoint_id") or "latest",
            force=bool(args.get("force", False)),
            receipts=receipts,
            desktop=desktop,
            run_id=session_meta.get("run_id"),
            chat_session_id=session_meta.get("chat_session_id"),
            worker_id=session_meta.get("worker_id"),
        )
    if action == "checkpoints":
        return list_patch_checkpoints(
            root, receipts=receipts, limit=args.get("limit") or 30,
            run_id=session_meta.get("run_id"),
            chat_session_id=session_meta.get("chat_session_id"),
            worker_id=session_meta.get("worker_id"),
        )

    preview = args.get("preview", False)
    if type(preview) is not bool:
        raise ValueError("preview 需要布尔值")
    overwrite_add = args.get("overwrite", False)
    if type(overwrite_add) is not bool:
        raise ValueError("overwrite 需要布尔值")
    if not preview:
        check_write_access()

    patch_text = args.get("patch")
    ops = parse_patch(patch_text)

    base_dir = None
    if args.get("cwd"):
        base_dir = project_path(root, args["cwd"], desktop=desktop)
        if not base_dir.is_dir():
            raise ValueError("cwd 指定的目录不存在")

    def resolve_target(raw_path):
        if (root is not None and base_dir is not None and not Path(raw_path).is_absolute()
                and not re.match(r"^(?:project|desktop|downloads):", raw_path, re.IGNORECASE)):
            raw_path = str(base_dir / raw_path)
        return project_path(root, raw_path, desktop=desktop, base=base_dir)

    # Pre-validate all paths before locking or reading.
    resolved_ops = []
    seen_sources = set()
    seen_dests = set()
    lock_targets = []
    moved_to = {os.path.normcase(str(resolve_target(op.move_to))) for op in ops if op.move_to is not None}
    replaced = {os.path.normcase(str(resolve_target(op.path))) for op in ops if op.kind == "delete"} & moved_to
    for op in ops:
        src_path = resolve_target(op.path)
        lock_targets.append(src_path)
        src_key = os.path.normcase(str(src_path))
        if src_key in seen_sources:
            raise ValueError(f"补丁中重复操作同一文件：{op.path}")
        seen_sources.add(src_key)
        dest_path = None
        if op.move_to is not None:
            dest_path = resolve_target(op.move_to)
            lock_targets.append(dest_path)
            dest_key = os.path.normcase(str(dest_path))
            if dest_key in seen_dests:
                raise ValueError(f"补丁中多个操作指向同一目标路径：{op.move_to}")
            seen_dests.add(dest_key)
        elif not (op.kind == "delete" and src_key in replaced):
            if src_key in seen_dests:
                raise ValueError(f"补丁目标路径发生冲突：{op.path}")
            seen_dests.add(src_key)
        resolved_ops.append((op, src_path, dest_path))

    receipt_payload = {
        "patch": _strip_fence(patch_text),
        "root": str(root) if root else None,
        "cwd": str(base_dir) if base_dir else None,
        **({"overwrite": True} if overwrite_add else {}),
    }
    raw_req_id = args.get("request_id")
    if raw_req_id is not None:
        if not isinstance(raw_req_id, str) or not 1 <= len(raw_req_id.strip()) <= 128 or "\0" in raw_req_id:
            raise ValueError("request_id 需要 1–128 字符的非空字符串")
        receipt_payload["request_id"] = raw_req_id.strip()
    receipt_key = canonical_digest(receipt_payload)

    lock = (
        nullcontext()
        if preview
        else canonical_path_locks(lock_targets, lock_fn=locked, wait_seconds=12.0, busy_message="目标文件正在写入补丁，请稍后重试 apply_patch")
    )
    with lock:
        if not preview:
            check_write_access()
        recover_overlapping_pending(root, receipts, lock_targets, read_json, atomic_json, preview=preview, desktop=desktop)
        receipt = receipts / (receipt_key + ".json")
        if receipt.is_file():
            prior = read_json(receipt)
            changed = []
            all_reverted = bool(prior.get("files"))
            for row in prior["files"]:
                path = project_path(root, row["path"], desktop=desktop)
                cur_hash = file_hash(path)
                if cur_hash != row["sha256"] or ("name_after" in row and path.resolve().name != row["name_after"]):
                    changed.append(row["path"])
                if cur_hash != row.get("base_sha256") or (
                    "name_before" in row and path.exists() and path.resolve().name != row["name_before"]
                ):
                    all_reverted = False
            if not changed:
                return {**prior, "ok": True, "phase": "preview" if preview else "already_applied", "reused": True}
            if not all_reverted:
                return {"ok": False, "phase": "output_changed", "changed": changed,
                        "error": "该补丁已应用过，当前文件又有更改，请重新读取后生成新补丁或传入新的 request_id"}
            # Every target file was cleanly reverted to its exact pre-patch base_sha256: fall through and re-apply!

        plan = []
        case_names = {}
        hunks_by_path = {}
        edit_through_specs = []
        before_versions = {}
        def read_base(path):
            before_versions.setdefault(path, file_version(path))
            return source(path)
        summary = {"added": [], "updated": [], "moved": [], "deleted": []}
        for op, src_path, dest_path in resolved_ops:
            if op.kind == "add":
                before = None
                if src_path.exists():
                    if not overwrite_add:
                        raise ValueError(f"Add File 目标已存在，请改用 Update File：{src_path.name}")
                    if not src_path.is_file():
                        raise ValueError(f"Add File 覆写目标不是普通文件：{src_path.name}")
                    raw_existing, _, _, _ = read_base(src_path)
                    before = sha(raw_existing)
                add_eol, add_bom = _editorconfig_prefs(src_path, root=root)
                content = (add_eol.join(op.add_lines) + add_eol) if op.add_lines else ""
                after = add_bom + encode_edit_text(content, "utf-8", src_path.name)
                if len(after) > MAX_FILE_BYTES:
                    raise ValueError(f"新增文件超过 8 MiB 上限：{src_path.name}")
                plan.append((src_path, before, after))
                rel_disp = display_path(root, src_path)
                edit_through_specs.append({
                    "target": src_path,
                    "rel_path": rel_disp,
                    "sha256": sha(after),
                    "full_overwrite": True,
                    "line_shifts": [],
                })
                if before is not None:
                    summary["updated"].append(rel_disp)
                else:
                    summary["added"].append(rel_disp)
            elif op.kind == "delete":
                if not src_path.is_file():
                    raise ValueError(f"Delete File 目标不存在：{src_path.name}")
                raw, _, _, _ = read_base(src_path)
                rel_disp = display_path(root, src_path)
                if os.path.normcase(str(src_path)) not in replaced:
                    plan.append((src_path, sha(raw), None))
                    edit_through_specs.append({
                        "target": src_path,
                        "rel_path": rel_disp,
                        "sha256": None,
                        "full_overwrite": True,
                        "deleted": True,
                        "line_shifts": [],
                    })
                summary["deleted"].append(rel_disp)
            else:  # update (with optional move_to)
                if not src_path.is_file():
                    raise ValueError(f"Update File 目标不存在：{src_path.name}")
                raw, value, encoding, bom = read_base(src_path)
                before = sha(raw)
                file_meta = {}
                if op.hunks:
                    updated_text = apply_hunks_to_text(value, op.hunks, filename=src_path.name, meta=file_meta)
                    hunks_by_path[dest_path or src_path] = file_meta["hunks"]
                    after = bom + encode_edit_text(updated_text, encoding, src_path.name)
                else:
                    after = raw
                if len(after) > MAX_FILE_BYTES:
                    raise ValueError(f"修改后文件超过 8 MiB 上限：{src_path.name}")
                after_sha = sha(after)
                if dest_path is not None and os.path.normcase(str(dest_path)) != os.path.normcase(str(src_path)):
                    replacing = os.path.normcase(str(dest_path)) in replaced
                    if dest_path.exists() and not replacing:
                        raise ValueError(f"Move to 目标已存在：{dest_path.name}")
                    # Transactional move: create destination first, then remove source (keeping .bak of source).
                    dest_before = sha(read_base(dest_path)[0]) if replacing else None
                    plan.append((dest_path, dest_before, after))
                    plan.append((src_path, before, None))
                    src_disp = display_path(root, src_path)
                    dst_disp = display_path(root, dest_path)
                    edit_through_specs.append({
                        "target": dest_path,
                        "rel_path": dst_disp,
                        "sha256": after_sha,
                        "full_overwrite": True,
                        "line_shifts": [],
                    })
                    edit_through_specs.append({
                        "target": src_path,
                        "rel_path": src_disp,
                        "sha256": None,
                        "full_overwrite": True,
                        "deleted": True,
                        "line_shifts": [],
                    })
                    summary["moved"].append({"from": src_disp, "to": dst_disp})
                else:
                    plan.append((src_path, before, after))
                    shifts = file_meta.get("line_shifts") or []
                    too_many = len(shifts) > 256
                    if dest_path is not None and Path(op.move_to).name != src_path.name:
                        wanted = Path(op.move_to).name
                        case_names[src_path] = wanted
                        renamed_target = src_path.with_name(wanted)
                        dst_disp = display_path(root, renamed_target)
                        edit_through_specs.append({
                            "target": renamed_target,
                            "rel_path": dst_disp,
                            "sha256": after_sha,
                            "full_overwrite": too_many,
                            "line_shifts": [] if too_many else shifts,
                        })
                        summary["moved"].append({"from": display_path(root, src_path), "to": dst_disp})
                    else:
                        rel_disp = display_path(root, src_path)
                        edit_through_specs.append({
                            "target": src_path,
                            "rel_path": rel_disp,
                            "sha256": after_sha,
                            "full_overwrite": too_many,
                            "line_shifts": [] if too_many else shifts,
                        })
                        summary["updated"].append(rel_disp)

        result = commit_plan_locked(
            root, plan, receipt_key, receipts, atomic_json, preview=preview,
            base=base_dir, case_names=case_names, summary=summary, session_meta=session_meta,
            hunks_by_path=hunks_by_path,
            before_versions=before_versions, after_hashes={s["target"]: s["sha256"] for s in edit_through_specs},
        )
        syntax_warnings = check_post_edit_syntax(plan, root=root, on_disk=not preview and not args.get("_background_diagnostics"))
        edit_through = []
        if not preview and edit_through_specs:
            from file_ops import _build_edit_through_entry, build_post_write_etag
            for spec in edit_through_specs:
                post_etag = None if spec.get("deleted") else build_post_write_etag(spec["target"], spec.get("sha256"))
                edit_through.append(_build_edit_through_entry(
                    spec["target"],
                    post_etag,
                    full_overwrite=spec["full_overwrite"],
                    line_shifts=spec["line_shifts"],
                    rel_path=spec.get("rel_path"),
                    deleted=bool(spec.get("deleted")),
                ))
        return {
            "ok": True,
            **result,
            "summary": summary,
            "syntax_warnings": syntax_warnings,
            **({"fuzzy_matched": True} if any(row.get("fuzzy_matched") for row in result["files"]) else {}),
            **({"_edit_through": edit_through} if edit_through else {}),
        }
