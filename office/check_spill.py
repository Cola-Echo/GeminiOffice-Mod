"""Managed check-log handles and bounded character pages over immutable original bytes."""
import codecs
import errno
import hashlib
import json
import mmap
import os
import re
import tempfile
from bisect import bisect_right
from collections import OrderedDict
from contextlib import ExitStack
from itertools import chain
from pathlib import Path
from threading import Lock

from diagnostic_slicer import _ANSI_RE as _TEXT_ANSI, _CSI_CUF_RE, clean_terminal_output

_ID = re.compile(r"spill_cl(link|ref)_([a-z0-9-]{1,16})_([01])_([0-9a-f]{24})\Z")
_ANSI = _TEXT_ANSI.pattern.encode("ascii")
_ANSI_RE = re.compile(_ANSI)
_BOUNDARY = re.compile(_ANSI + rb"|\n")
_CONTROL = re.compile(_ANSI + rb"|[\r\n]")
_NON_PLAIN = re.compile(rb"[\x80-\xff\x1b\r]")
_NON_ASCII = re.compile(rb"[\x80-\xff]")
_CURSOR = re.compile(_CSI_CUF_RE.pattern.encode("ascii"))
_LINE_ENDINGS = "\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029"
_STRIDE = 64 * 1024
_CACHE = OrderedDict()
_LOCK = Lock()


def options(spill_id):
    return _ID.fullmatch(spill_id)


def _identity(stat):
    return hashlib.sha256(f"{stat.st_dev}:{stat.st_ino}:{stat.st_size}:{stat.st_mtime_ns}".encode()).hexdigest()[:24]


def register(log, directory, encoding, per_line):
    codec = codecs.lookup(encoding).name
    if not re.fullmatch(r"[a-z0-9-]{1,16}", codec):
        raise ValueError("不支持的检查日志编码")
    directory.mkdir(parents=True, exist_ok=True)
    identity = _identity(log.stat())
    suffix = f"_{codec}_{int(bool(per_line))}_{identity}"
    sid = "spill_cllink" + suffix
    target = directory / (sid + ".txt")
    created = False
    try:
        os.link(log, target)
        created = True
    except FileExistsError:
        if not os.path.samefile(log, target):
            raise OSError("检查日志句柄冲突")
    except OSError as exc:
        if (exc.errno not in (errno.EXDEV, errno.ENOTSUP, errno.EPERM, errno.EACCES)
                and getattr(exc, "winerror", None) not in (1, 17, 50)):
            raise
        # On a filesystem without hardlinks, record only a state-owned immutable log identity.
        root = directory.parent.resolve()
        source = log.resolve()
        if source.name != "output.log" or not source.is_relative_to(root):
            raise
        sid = "spill_clref" + suffix
        target = directory / (sid + ".txt")
        payload = json.dumps(source.relative_to(root).as_posix(), ensure_ascii=True)
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile("w", dir=directory, suffix=".tmp", delete=False, encoding="ascii") as tmp:
                tmp_path = Path(tmp.name)
                tmp.write(payload)
            os.replace(tmp_path, target)
            created = True
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)
    try:
        if _identity((target if sid.startswith("spill_cllink_") else log).stat()) != identity:
            raise OSError("检查日志在发布期间发生变化")
    except OSError:
        if created:
            target.unlink(missing_ok=True)
        raise
    return sid


def preserve_reference_on_retry(log, directory):
    try:
        identity = _identity(log.stat())
    except FileNotFoundError:
        return
    if next(directory.glob(f"spill_clref_*_{identity}.txt"), None) is not None:
        archived = log.with_name(f"output-{identity}.log")
        os.replace(log, archived)
        return archived


def _spaces(data, start, end):
    # Only cursor-forward affects the rendered text. Avoid allocating arbitrary OSC payloads.
    if end-start < 3 or data[start:start+2] != b"\x1b[" or data[end-1:end] != b"C":
        return 0
    match = _CURSOR.fullmatch(data, start, end)
    if not match:
        return 0
    start, end = match.span(1)
    nonzero = re.compile(rb"[1-9]").search(data, start, end)
    if not nonzero:
        return 1
    return min(240, int(data[nonzero.start():end])) if end-nonzero.start() <= 3 else 240


def _visible(data, start, end):
    """Yield retained progress-line segments and newlines, using offsets even for a 16 MiB line."""
    first = last = start
    saved = None
    nonempty = False
    for m in _CONTROL.finditer(data, start, end):
        a, b = m.span()
        nonempty |= a > last
        if data[a] == 27:
            nonempty |= bool(_spaces(data, a, b))
        else:
            if nonempty:
                saved = (first, a)
            if data[a] == 10:
                if saved:
                    yield saved
                yield (a, b)
                saved = None
            first, nonempty = b, False
        last = b
    if nonempty or end > last:
        saved = (first, end)
    if saved:
        yield saved


def _valid_utf8(data, start, end):
    decoder = codecs.getincrementaldecoder("utf-8")()
    try:
        for i in range(start, end, _STRIDE):
            decoder.decode(data[i:min(end, i+_STRIDE)], i+_STRIDE >= end)
        return True
    except UnicodeDecodeError:
        return False


def _decoded(data, start, end, encoding):
    decoder = codecs.getincrementaldecoder(encoding)(errors="replace")
    for i in range(start, end, _STRIDE):
        yield decoder.decode(data[i:min(i+_STRIDE, end)], i+_STRIDE >= end)


def _render(data, start, end, encoding, mixed):
    if end-start <= 2*_STRIDE:
        from code_checks import _decode_output
        yield clean_terminal_output(_decode_output(data[start:end], encoding, per_line=mixed)[0])
        return
    for first, last in _visible(data, start, end):
        codec = "utf-8" if mixed and _valid_utf8(data, first, last) else encoding
        previous = first
        for m in _ANSI_RE.finditer(data, first, last):
            a, b = m.span()
            yield from _decoded(data, previous, a, codec)
            spaces = _spaces(data, a, b)
            if spaces:
                yield " " * spaces
            previous = b
        yield from _decoded(data, previous, last, codec)


def _char_count(data, start, end, encoding, mixed):
    # The common ASCII/CRLF case needs no Unicode decoding to compute the exact total.
    if _NON_PLAIN.search(data, start, end) is None:
        return end-start
    if end-start <= 2*_STRIDE:
        raw = data[start:end]
        if raw.isascii() and b"\x1b" not in raw:
            cr = raw.count(b"\r")
            if cr == raw.count(b"\r\n"):
                return len(raw)-cr
    count = 0
    for first, last in _visible(data, start, end):
        if _NON_ASCII.search(data, first, last) is None:
            count += last-first
            for m in _ANSI_RE.finditer(data, first, last):
                a, b = m.span()
                count -= b-a-_spaces(data, a, b)
        else:
            # Multibyte text needs a decoder to establish character offsets. Retain only counts.
            count += sum(map(len, _render(data, first, last, encoding, mixed)))
    return count


class Reader:
    def __init__(self, target, match):
        self.resources = ExitStack()
        kind, self.encoding, mixed, identity = match.groups()
        self.mixed = mixed == "1"
        try:
            if kind == "ref":
                if target.stat().st_size > 32768:
                    raise ValueError("检查日志引用无效")
                root = target.parent.parent.resolve()
                target = (root / json.loads(target.read_text("ascii"))).resolve()
                if target.name != "output.log" or not target.is_relative_to(root):
                    raise ValueError("检查日志引用不在状态目录")
                try:
                    fh = self.resources.enter_context(target.open("rb"))
                except FileNotFoundError:
                    fh = None
                if fh is None or _identity(os.fstat(fh.fileno())) != identity:
                    if fh is not None:
                        fh.close()
                    try:
                        fh = self.resources.enter_context(target.with_name(f"output-{identity}.log").open("rb"))
                    except FileNotFoundError as exc:
                        raise ValueError("检查日志已更改，请重新取得回执") from exc
            else:
                fh = self.resources.enter_context(target.open("rb"))
            stat = os.fstat(fh.fileno())
            if _identity(stat) != identity:
                raise ValueError("检查日志已更改，请重新取得回执")
            self.raw = self.resources.enter_context(mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ)) if stat.st_size else b""
            cache_key = (identity, self.encoding, self.mixed)
            with _LOCK:
                index = _CACHE.get(cache_key)
                if index is not None:
                    _CACHE.move_to_end(cache_key)
            if index is None:
                raw_offsets, char_offsets = [0], [0]
                size = stat.st_size
                plain = _NON_PLAIN.search(self.raw) is None
                if plain:
                    # Plain ASCII offsets are already byte offsets, even for an unterminated line.
                    raw_offsets.append(size)
                    char_offsets.append(size)
                else:
                    # Checkpoints fall after complete lines and never inside an ANSI sequence.
                    for m in _BOUNDARY.finditer(self.raw):
                        end = m.end()
                        if end-raw_offsets[-1] >= _STRIDE and self.raw[m.start()] == 10:
                            raw_offsets.append(end)
                    if raw_offsets[-1] != size:
                        raw_offsets.append(size)
                    for start, end in zip(raw_offsets, raw_offsets[1:]):
                        chars = _char_count(self.raw, start, end, self.encoding, self.mixed)
                        char_offsets.append(char_offsets[-1]+chars)
                index = {"raw": raw_offsets, "chars": char_offsets, "plain": plain}
                with _LOCK:
                    _CACHE[cache_key] = index
                    if len(_CACHE) > 16:
                        _CACHE.popitem(last=False)
            self.index = index
            self.raw_offsets, self.char_offsets = index["raw"], index["chars"]
            self.total = self.char_offsets[-1]
        except BaseException:
            self.resources.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.resources.close()

    def chunks(self, offset=0):
        if self.index["plain"]:
            for i in range(offset, self.total, _STRIDE):
                yield self.raw[i:i+_STRIDE].decode("ascii")
            return
        i = bisect_right(self.char_offsets, offset)-1
        skip = offset-self.char_offsets[i]
        for i in range(i, len(self.raw_offsets)-1):
            for text in _render(self.raw, self.raw_offsets[i], self.raw_offsets[i+1], self.encoding, self.mixed):
                if skip >= len(text):
                    skip -= len(text)
                else:
                    yield text[skip:]
                    skip = 0

    def page(self, offset, limit):
        if self.index["plain"]:
            return self.raw[offset:offset+limit].decode("ascii")
        parts = []
        for text in self.chunks(offset):
            parts.append(text[:limit])
            limit -= len(parts[-1])
            if not limit:
                break
        return "".join(parts)

    def line_window(self, start_line, limit):
        """Return the bounded text needed for a line page, or None for a possible JSON envelope."""
        index = self.index.get("lines")
        if index is None:
            marks = [(1, 0)]
            line, offset = 1, 0
            ended = True
            check_json = True
            for chunk in self.chunks():
                if check_json:
                    first = chunk.lstrip()
                    if first.startswith("{"):
                        return None
                    check_json = not first
                for part in chunk.splitlines(keepends=True):
                    offset += len(part)
                    ended = part[-1] in _LINE_ENDINGS
                    if ended:
                        line += 1
                        if offset - marks[-1][1] >= _STRIDE:
                            marks.append((line, offset))
            index = (line - int(ended), marks)
            with _LOCK:
                self.index["lines"] = index
        total, marks = index
        if start_line > total:
            return total, ""
        line, offset = marks[bisect_right(marks, (start_line, self.total))-1]
        for chunk in self.chunks(offset):
            if line == start_line:
                break
            for part in chunk.splitlines(keepends=True):
                offset += len(part)
                if part[-1] in _LINE_ENDINGS:
                    line += 1
                    if line == start_line:
                        break
            if line == start_line:
                break
        # One extra character lets the shared formatter report a truncated final line exactly.
        return total, self.page(offset, limit + 1)

    def search(self, pattern, needle, offset, limit, max_matches):
        matches = []
        line, position, consumed, budget = 1, 0, offset, limit
        carry = ""
        for chunk in chain(self.chunks(), (None,)):
            text = carry + (chunk or "")
            cut = len(text) if chunk is None else max(0, len(text)-len(needle)+1)
            for match in pattern.finditer(text, max(0, consumed-position)):
                if match.start() >= cut:
                    break
                start, end = position+match.start(), position+match.end()
                left = max(0, start-120)
                width = min(self.total, end+240)-left
                if matches and (len(matches) >= max_matches or width > budget):
                    return matches, start
                matches.append({"offset": start, "end": end, "line": line+text.count("\n", 0, match.start()),
                                "excerpt": self.page(left, min(limit, width))})
                consumed, budget = end, budget-min(limit, width)
            position += cut
            line += text.count("\n", 0, cut)
            carry = text[cut:]
        return matches, None
