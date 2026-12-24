"""Canonical project ignore directory table and nested .gitignore matcher."""
from dataclasses import dataclass
from fnmatch import fnmatchcase
from pathlib import Path
import os

# Canonical noisy / generated / dependency directories omitted by default during discovery & search.
DEFAULT_OMIT_DIRS = frozenset({
    "node_modules",
    ".git",
    ".gemini-staging",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "dist",
    "build",
    "target",
    "out",
    "coverage",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".turbo",
    ".next",
    ".nuxt",
    ".svelte-kit",
    "bin",
    "obj",
    ".tox",
    ".cache",
    "__pycache__",
})

DEFAULT_OMIT_GLOBS = ("*.egg-info",)
_MAX_GITIGNORE_BYTES = 512 * 1024


def is_default_omit_dir(name, *, omit_dirs=None):
    """True when directory basename is in DEFAULT_OMIT_DIRS or matches *.egg-info."""
    if not name:
        return False
    low = name.casefold()
    table = DEFAULT_OMIT_DIRS if omit_dirs is None else omit_dirs
    if low in table:
        return True
    return low.endswith(".egg-info")


def rg_default_ignore_globs(*, omit_dirs=None):
    """Return ripgrep --glob exclusion arguments for DEFAULT_OMIT_DIRS and *.egg-info."""
    table = DEFAULT_OMIT_DIRS if omit_dirs is None else omit_dirs
    args = []
    for name in sorted(table):
        args.extend(["--glob", f"!**/{name}/**"])
    for pat in DEFAULT_OMIT_GLOBS:
        args.extend(["--glob", f"!**/{pat}/**"])
    return args


@dataclass(frozen=True)
class IgnoreRule:
    pattern: str
    base_rel: str  # casefolded POSIX relative prefix of the directory containing .gitignore, "" for root
    negated: bool
    dir_only: bool
    anchored: bool
    has_slash: bool
    segments: tuple


def _strip_unescaped_trailing_spaces(line):
    i = len(line)
    while i > 0 and line[i - 1] == " ":
        # Count preceding backslashes; odd count means the space is escaped.
        bs = 0
        j = i - 2
        while j >= 0 and line[j] == "\\":
            bs += 1
            j -= 1
        if bs % 2 == 1:
            break
        i -= 1
    out = line[:i]
    # Unescape trailing "\ "
    return out.replace("\\ ", " ")


def parse_gitignore_line(raw_line, base_rel=""):
    """Parse one .gitignore line into an IgnoreRule, or None if blank/comment."""
    if not isinstance(raw_line, str):
        return None
    line = raw_line.rstrip("\r\n")
    line = _strip_unescaped_trailing_spaces(line)
    if not line:
        return None
    if line.startswith("#"):
        return None
    negated = False
    if line.startswith("\\#") or line.startswith("\\!"):
        line = line[1:]
    elif line.startswith("!"):
        negated = True
        line = line[1:]
    if not line:
        return None
    dir_only = line.endswith("/")
    if dir_only:
        line = line.rstrip("/")
    if not line:
        return None
    anchored = line.startswith("/")
    if anchored:
        line = line.lstrip("/")
    if not line:
        return None
    line = line.replace("\\", "/")
    has_slash = "/" in line
    norm_pat = line.casefold()
    segs = tuple(seg for seg in norm_pat.split("/") if seg != "")
    if not segs:
        return None
    norm_base = base_rel.replace("\\", "/").strip("/").casefold() if base_rel else ""
    return IgnoreRule(
        pattern=norm_pat,
        base_rel=norm_base,
        negated=negated,
        dir_only=dir_only,
        anchored=anchored,
        has_slash=has_slash,
        segments=segs,
    )


def parse_gitignore_lines(lines, base_rel=""):
    rules = []
    for raw in lines:
        rule = parse_gitignore_line(raw, base_rel=base_rel)
        if rule is not None:
            rules.append(rule)
    return tuple(rules)


def load_gitignore_rules(folder, base_rel=""):
    """Load and parse <folder>/.gitignore if it exists as a regular readable file."""
    try:
        ignore_file = Path(folder) / ".gitignore"
        if not ignore_file.is_file():
            return ()
        with ignore_file.open("rb") as fh:
            raw = fh.read(_MAX_GITIGNORE_BYTES)
        text = raw.decode("utf-8-sig", errors="ignore")
        return parse_gitignore_lines(text.splitlines(), base_rel=base_rel)
    except OSError:
        return ()


def extend_rules(parent_rules, folder, rel_prefix=""):
    """Return parent_rules plus any rules from <folder>/.gitignore scoped to rel_prefix."""
    local_rules = load_gitignore_rules(folder, base_rel=rel_prefix)
    if not local_rules:
        return parent_rules
    return tuple(parent_rules) + local_rules


def _match_segments(pat_segs, path_segs):
    """Match pattern segments (supporting '**' multi-segment wildcards) against path segments."""
    positions = {0}
    n = len(path_segs)
    for seg in pat_segs:
        if seg == "**":
            positions = set(range(min(positions), n + 1))
        else:
            positions = {i + 1 for i in positions if i < n and fnmatchcase(path_segs[i], seg)}
        if not positions:
            return False
    return n in positions


def rule_matches(rule, rel_posix, name, is_dir):
    """Evaluate a single IgnoreRule against a relative POSIX path."""
    if rule.dir_only and not is_dir:
        return False
    norm_rel = rel_posix.replace("\\", "/").strip("/").casefold()
    if not norm_rel:
        return False
    if rule.base_rel:
        prefix = rule.base_rel + "/"
        if not norm_rel.startswith(prefix):
            return False
        sub_rel = norm_rel[len(prefix):]
    else:
        sub_rel = norm_rel
    if not sub_rel:
        return False
    if rule.anchored or rule.has_slash:
        sub_segs = tuple(sub_rel.split("/"))
        return _match_segments(rule.segments, sub_segs)
    low_name = (name or sub_rel.rsplit("/", 1)[-1]).casefold()
    return fnmatchcase(low_name, rule.pattern)


def is_ignored(rel_posix, name, is_dir, rules):
    """Evaluate stacked .gitignore rules (last matching rule wins, supporting '!' negation)."""
    if not rules:
        return False
    ignored = False
    for rule in rules:
        if rule_matches(rule, rel_posix, name, is_dir):
            ignored = not rule.negated
    return ignored


class GitIgnoreMatcher:
    """Stateful nested .gitignore + DEFAULT_OMIT_DIRS matcher for a workspace root."""

    def __init__(self, root_dir, *, include_default_omits=True, omit_dirs=None):
        self.root = Path(root_dir).resolve()
        self.include_default_omits = bool(include_default_omits)
        self.omit_dirs = DEFAULT_OMIT_DIRS if omit_dirs is None else frozenset(d.casefold() for d in omit_dirs)
        self._dir_cache = {}
        self._dir_cache[""] = load_gitignore_rules(self.root, base_rel="")

    def rules_for(self, rel_dir=""):
        """Return cumulative stacked IgnoreRules from root down to rel_dir (POSIX relative path)."""
        norm = rel_dir.replace("\\", "/").strip("/")
        key = norm.casefold()
        if key in self._dir_cache:
            return self._dir_cache[key]
        parts = norm.split("/") if norm else []
        cur_rules = self._dir_cache[""]
        cur_rel = ""
        cur_path = self.root
        for part in parts:
            cur_rel = f"{cur_rel}/{part}" if cur_rel else part
            cur_path = cur_path / part
            ck = cur_rel.casefold()
            if ck not in self._dir_cache:
                self._dir_cache[ck] = extend_rules(cur_rules, cur_path, cur_rel)
            cur_rules = self._dir_cache[ck]
        return cur_rules

    def is_omitted_dir(self, name):
        if not self.include_default_omits:
            return False
        return is_default_omit_dir(name, omit_dirs=self.omit_dirs)

    def is_ignored(self, rel_posix, *, is_dir=False):
        """Check whether rel_posix (relative to root) is ignored by DEFAULT_OMIT_DIRS or any ancestor .gitignore."""
        norm = rel_posix.replace("\\", "/").strip("/")
        if not norm:
            return False
        parts = norm.split("/")
        # Check every ancestor directory first (if a parent directory is ignored, descendants are ignored).
        cur_rel = ""
        for idx, part in enumerate(parts):
            last = idx == len(parts) - 1
            entry_is_dir = is_dir if last else True
            parent_rel = cur_rel
            cur_rel = f"{cur_rel}/{part}" if cur_rel else part
            if entry_is_dir and self.is_omitted_dir(part):
                return True
            rules = self.rules_for(parent_rel)
            if is_ignored(cur_rel, part, entry_is_dir, rules):
                return True
        return False
