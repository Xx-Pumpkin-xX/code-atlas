#!/usr/bin/env python3
"""Code Atlas static analyser for Python and shell repositories (standard library only, Python >= 3.9).

Two sub-commands:

    python atlas.py analyze <root> [-o <root>/.code-atlas/atlas.json] [--exclude DIR ...]
    python atlas.py check   <root> [--narrative <root>/.code-atlas/narrative.json]

``analyze`` extracts FACTS from the code, never interpretations:

* files (Python, shell), their size and first docstring line
* symbols: functions, classes, methods, shell functions, with exact start/end lines
* imports, resolved to files of the repository where possible
* calls made inside each symbol, resolved to repository symbols where possible
* entry points: ``if __name__ == "__main__"`` scripts and their argparse options
* file input/output: calls that read or write files (open, pandas, numpy, torch, joblib, json, ...)
* shell scripts: which Python scripts / shell scripts they run, with which arguments

``check`` validates a narrative written by Claude (or by hand) against those facts: every code
reference must name a file of the atlas, and a symbol or line range that exists in that file.
Line ranges of references that name a symbol are re-derived from the atlas, so a narrative can
never point at code that is not there.
"""
from __future__ import annotations

import argparse
import ast
import fnmatch
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import warnings
from pathlib import Path

ATLAS_VERSION = 1

DEFAULT_EXCLUDE_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".mypy_cache", ".pytest_cache",
    ".ipynb_checkpoints", ".tox", ".eggs", "build", "dist", ".code-atlas", ".idea", ".vscode",
}
MAX_FILE_BYTES = 1_500_000

# --- file input/output detection -------------------------------------------------------------
# Matched on the LAST attribute of the called name (``pd.read_csv`` -> ``read_csv``) unless the
# full dotted name is listed. "read"/"write" are the direction of data relative to the program.
READ_CALLS = {
    "read_csv", "read_table", "read_parquet", "read_excel", "read_json", "read_feather", "read_pickle",
    "read_hdf", "read_sql", "loadtxt", "genfromtxt", "fromfile", "read_text", "read_bytes",
    "read_inventory", "read_events", "imread", "open_dataset", "open_rasterio", "safe_load",
    "load_workbook", "read_file", "read_sac", "iterdir", "glob", "rglob", "listdir", "scandir",
}
READ_DOTTED = {
    "np.load", "numpy.load", "torch.load", "joblib.load", "pickle.load", "json.load", "yaml.load",
    "obspy.read", "read", "h5py.File", "rasterio.open", "xr.open_dataset", "Image.open",
    "cv2.imread", "pd.read_csv", "sio.loadmat", "scipy.io.loadmat", "loadmat",
}
WRITE_CALLS = {
    "to_csv", "to_parquet", "to_excel", "to_json", "to_feather", "to_pickle", "to_hdf", "to_sql",
    "savetxt", "savez", "savez_compressed", "savefig", "write_text", "write_bytes", "imwrite",
    "to_netcdf", "save_model", "save_pretrained", "tofile", "write_raster", "makedirs", "mkdir",
}
WRITE_DOTTED = {
    "np.save", "numpy.save", "torch.save", "joblib.dump", "pickle.dump", "json.dump", "yaml.dump",
    "yaml.safe_dump", "shutil.copy", "shutil.copyfile", "shutil.move", "sio.savemat", "savemat",
}
# file system "writes" that only create folders are kept but flagged, so the viewer can hide them
DIR_ONLY = {"makedirs", "mkdir"}
LISTING = {"iterdir", "glob", "rglob", "listdir", "scandir"}

PATH_WORDS = re.compile(
    r"(path|file|dir|folder|out|output|input|src|dest|root|flatfile|model|ckpt|checkpoint|weights|"
    r"csv|json|run|cache|grid|data|log|save|load|table|cal|test|target|source|manifest|config)",
    re.I,
)


# =============================================================================================
# helpers
# =============================================================================================
def dotted_name(node: ast.AST) -> str | None:
    """``a.b.c`` for Name/Attribute chains, ``f().x`` style receivers give ``?.x``."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
    elif isinstance(node, ast.Call):
        inner = dotted_name(node.func)
        parts.append((inner or "?") + "()")
    else:
        parts.append("?")
    return ".".join(reversed(parts))


def unparse(node: ast.AST | None, limit: int = 160) -> str | None:
    if node is None:
        return None
    try:
        s = ast.unparse(node)
    except Exception:  # pragma: no cover - very old/odd nodes
        return None
    s = " ".join(s.split())
    return s if len(s) <= limit else s[: limit - 1] + "…"


def literal(node: ast.AST | None):
    if node is None:
        return None
    try:
        v = ast.literal_eval(node)
    except Exception:
        return unparse(node, 80)
    if isinstance(v, (str, int, float, bool)) or v is None:
        return v
    if isinstance(v, (list, tuple)) and all(isinstance(x, (str, int, float, bool)) for x in v):
        return list(v)
    return unparse(node, 80)


def first_line(doc: str | None) -> str | None:
    if not doc:
        return None
    for line in doc.strip().splitlines():
        if line.strip():
            return line.strip()[:240]
    return None


def list_files(root: Path, extra_exclude: list[str]) -> list[Path]:
    """Tracked + untracked-but-not-ignored files when ``root`` is a git work tree, else a walk."""
    files: list[Path] | None = None
    try:
        out = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-co", "--exclude-standard", "-z"],
            capture_output=True, check=True, timeout=60,
        ).stdout
        files = [root / p for p in out.decode("utf-8", "replace").split("\0") if p]
    except Exception:
        files = None
    if files is None:
        files = []
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in DEFAULT_EXCLUDE_DIRS and not d.startswith(".venv")]
            files.extend(Path(dirpath) / f for f in filenames)
    keep = []
    for f in files:
        rel = f.relative_to(root).as_posix()
        parts = rel.split("/")
        if any(p in DEFAULT_EXCLUDE_DIRS or p.startswith(".venv") for p in parts[:-1]):
            continue
        if any(fnmatch.fnmatch(rel, pat) or rel.startswith(pat.rstrip("/") + "/") for pat in extra_exclude):
            continue
        if not f.is_file():
            continue
        keep.append(f)
    return sorted(keep)


def file_kind(path: Path) -> str | None:
    if path.suffix == ".py":
        return "python"
    if path.suffix in (".sh", ".bash"):
        return "shell"
    if path.suffix == "":
        try:
            head = path.open("rb").read(80)
        except OSError:
            return None
        if head.startswith(b"#!") and (b"bash" in head or b"/sh" in head):
            return "shell"
        if head.startswith(b"#!") and b"python" in head:
            return "python"
    return None


# =============================================================================================
# Python
# =============================================================================================
class PyFileAnalyser(ast.NodeVisitor):
    """One pass over a module: symbols, imports, calls per symbol, argparse, file I/O."""

    def __init__(self, rel: str, tree: ast.Module, n_lines: int):
        self.rel = rel
        self.tree = tree
        self.n_lines = n_lines
        self.symbols: list[dict] = []
        self.imports: list[dict] = []
        self.io: list[dict] = []
        self.args: list[dict] = []
        self.is_main = False
        self.main_line = None
        self.scope: list[dict] = []  # stack of symbol dicts
        self.alias: dict[str, str] = {}  # local name -> dotted module or module.attr

    # --- scope helpers ---
    def current(self) -> dict | None:
        return self.scope[-1] if self.scope else None

    def qual(self, name: str) -> str:
        return ".".join([s["name"] for s in self.scope] + [name])

    def _symbol(self, node, kind: str) -> dict:
        start = min([node.lineno] + [d.lineno for d in getattr(node, "decorator_list", [])])
        sym = {
            "name": node.name,
            "qualname": self.qual(node.name),
            "kind": kind,
            "start": start,
            "end": getattr(node, "end_lineno", node.lineno),
            "doc": first_line(ast.get_docstring(node)),
            "calls": [],
        }
        if kind in ("function", "method"):
            a = node.args
            names = [x.arg for x in a.posonlyargs + a.args + a.kwonlyargs]
            if a.vararg:
                names.append("*" + a.vararg.arg)
            if a.kwarg:
                names.append("**" + a.kwarg.arg)
            sym["args"] = names
            sym["returns"] = unparse(node.returns, 80)
            sym["async"] = isinstance(node, ast.AsyncFunctionDef)
        if kind == "class":
            sym["bases"] = [unparse(b, 60) for b in node.bases]
        decos = [unparse(d, 60) for d in getattr(node, "decorator_list", [])]
        if decos:
            sym["decorators"] = decos
        return sym

    # --- visitors ---
    def visit_FunctionDef(self, node):
        parent = self.current()
        kind = "method" if parent and parent["kind"] == "class" else "function"
        sym = self._symbol(node, kind)
        self.symbols.append(sym)
        self.scope.append(sym)
        self.generic_visit(node)
        self.scope.pop()

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node):
        sym = self._symbol(node, "class")
        self.symbols.append(sym)
        self.scope.append(sym)
        self.generic_visit(node)
        self.scope.pop()

    def visit_Import(self, node):
        for a in node.names:
            self.imports.append({"module": a.name, "names": [], "line": node.lineno, "level": 0})
            self.alias[a.asname or a.name.split(".")[0]] = a.name if a.asname else a.name.split(".")[0]
        self.generic_visit(node)

    def visit_ImportFrom(self, node):
        mod = node.module or ""
        names = [a.name for a in node.names]
        self.imports.append({"module": mod, "names": names, "line": node.lineno, "level": node.level})
        for a in node.names:
            self.alias[a.asname or a.name] = (("." * node.level) + mod + "." + a.name).strip(".") if mod else ("." * node.level) + a.name
        self.generic_visit(node)

    def visit_If(self, node):
        t = node.test
        if (
            isinstance(t, ast.Compare)
            and isinstance(t.left, ast.Name)
            and t.left.id == "__name__"
            and any(isinstance(c, ast.Constant) and c.value == "__main__" for c in t.comparators)
        ):
            self.is_main = True
            self.main_line = node.lineno
        self.generic_visit(node)

    def visit_Call(self, node):
        name = dotted_name(node.func) or "?"
        cur = self.current()
        if cur is not None:
            cur["calls"].append({"name": name, "line": node.lineno})
        last = name.split(".")[-1]
        self._argparse(node, last)
        self._io(node, name, last)
        self.generic_visit(node)

    # --- argparse ---
    def _argparse(self, node: ast.Call, last: str):
        if last != "add_argument":
            return
        flags = [a.value for a in node.args if isinstance(a, ast.Constant) and isinstance(a.value, str)]
        if not flags:
            return
        kw = {k.arg: k.value for k in node.keywords if k.arg}
        dest = (kw.get("dest") and literal(kw["dest"])) or flags[-1].lstrip("-").replace("-", "_")
        default = literal(kw.get("default"))
        opt = {
            "flags": flags,
            "dest": dest,
            "line": node.lineno,
            "default": default,
            "help": literal(kw.get("help")),
            "type": unparse(kw.get("type"), 40),
            "required": literal(kw.get("required")) is True or not flags[0].startswith("-"),
            "nargs": literal(kw.get("nargs")),
            "choices": literal(kw.get("choices")),
            "action": literal(kw.get("action")),
        }
        text = " ".join(str(x) for x in [dest, opt["help"] or "", default or ""])
        opt["path_like"] = bool(
            PATH_WORDS.search(str(dest))
            or (isinstance(default, str) and ("/" in default or "." in default[-6:]))
            or (opt["type"] or "").endswith("Path")
        ) and opt["action"] not in ("store_true", "store_false") and "help" not in str(dest)
        opt["direction"] = guess_direction(text)
        self.args.append(opt)

    # --- file I/O ---
    def _io(self, node: ast.Call, name: str, last: str):
        kind = None
        api = name
        if name in ("open", "io.open", "codecs.open", "gzip.open", "bz2.open") or last == "open" and name.endswith(("Path.open", ".open")) and name not in READ_DOTTED:
            mode = None
            if len(node.args) >= 2:
                mode = literal(node.args[1])
            for k in node.keywords:
                if k.arg == "mode":
                    mode = literal(k.value)
            if name in ("open", "io.open", "codecs.open", "gzip.open", "bz2.open"):
                mode = mode if isinstance(mode, str) else "r"
                kind = "write" if any(c in mode for c in "wax+") else "read"
            elif isinstance(mode, str):
                kind = "write" if any(c in mode for c in "wax+") else "read"
            else:
                kind = None
        elif name in WRITE_DOTTED or last in WRITE_CALLS or name.endswith(tuple("." + d for d in WRITE_DOTTED)):
            kind = "write"
        elif name in READ_DOTTED or last in READ_CALLS or name.endswith(tuple("." + d for d in READ_DOTTED if "." in d)):
            kind = "read"
        if kind is None:
            return
        target = None
        if last in ("to_csv", "to_parquet", "to_excel", "to_json", "to_feather", "to_pickle", "to_hdf",
                    "savefig", "write_text", "write_bytes", "to_netcdf", "tofile", "mkdir",
                    "read_text", "read_bytes", "iterdir", "glob", "rglob") and isinstance(node.func, ast.Attribute):
            # receiver is the data (to_csv) or the path (Path.write_text)
            if last in ("write_text", "write_bytes", "mkdir", "read_text", "read_bytes", "iterdir", "glob", "rglob"):
                target = unparse(node.func.value)
                if last in ("glob", "rglob") and node.args:
                    target = f"{target} / {unparse(node.args[0])}"
            else:
                target = unparse(node.args[0]) if node.args else unparse(_kw(node, "path_or_buf", "fname", "path"))
        elif name in ("torch.save", "joblib.dump", "pickle.dump", "json.dump", "yaml.dump", "yaml.safe_dump", "np.save",
                      "numpy.save") or last in ("savez", "savez_compressed", "savetxt"):
            # (obj, path) for torch.save/joblib.dump/json.dump(obj, fh); np.save(path, arr)
            if last in ("save", "savez", "savez_compressed", "savetxt") and name.split(".")[0] in ("np", "numpy"):
                target = unparse(node.args[0]) if node.args else None
            else:
                target = unparse(node.args[1]) if len(node.args) > 1 else unparse(_kw(node, "f", "filename", "fp"))
        else:
            target = unparse(node.args[0]) if node.args else unparse(_kw(node, "path", "filepath", "file", "fname", "filename"))
        cur = self.current()
        if api.startswith("?") or "()" in api:
            api = "Path." + last if last in ("mkdir", "write_text", "write_bytes", "read_text", "read_bytes", "open",
                                              "glob", "rglob", "iterdir") else last
        self.io.append({
            "kind": kind,
            "api": api,
            "target": target,
            "line": node.lineno,
            "symbol": cur["qualname"] if cur else None,
            "dir_only": last in DIR_ONLY,
            "listing": last in LISTING,
        })


def _kw(node: ast.Call, *names):
    for k in node.keywords:
        if k.arg in names:
            return k.value
    return None


def guess_direction(text: str) -> str | None:
    t = text.lower()
    if re.search(r"\b(out|output|dest|save|write|export)\b|_out\b|^out", t):
        return "output"
    if re.search(r"\b(in|input|src|source|load|read|flatfile|cal|test|run|dataset|weights|model|grid|ckpt)\b", t):
        return "input"
    return None


def analyse_python(path: Path, rel: str, text: str) -> dict:
    n_lines = text.count("\n") + (0 if text.endswith("\n") else 1)
    info = {"path": rel, "lang": "python", "lines": n_lines}
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            tree = ast.parse(text, filename=rel)
    except SyntaxError as e:
        info["error"] = f"SyntaxError line {e.lineno}: {e.msg}"
        return info
    a = PyFileAnalyser(rel, tree, n_lines)
    a.visit(tree)
    info["doc"] = first_line(ast.get_docstring(tree))
    info["docstring"] = (ast.get_docstring(tree) or "")[:1500] or None
    info["symbols"] = a.symbols
    info["imports"] = a.imports
    info["io"] = a.io
    info["entry"] = {"is_main": a.is_main, "main_line": a.main_line, "argparse": a.args} if (a.is_main or a.args) else None
    info["_alias"] = a.alias
    return info


# =============================================================================================
# shell
# =============================================================================================
SHELL_FUNC = re.compile(r"^\s*(?:function\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{?\s*$")
PY_CALL = re.compile(r"(?:^|[\s;&|(`$])(?:[\w./${}-]*/)?(?:python3?|py)(?:\s+-[uOBI]+)*\s+(-m\s+[\w.]+|[^\s;&|]+\.py)\b(.*)")
SH_CALL = re.compile(r"(?:^|[\s;&|(])(?:bash|sh|source|\.)\s+([^\s;&|]+\.sh)\b(.*)")
VAR_ASSIGN = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=\"?\$\{\1:-([^}]*)\}\"?")


def logical_lines(text: str) -> list[tuple[int, str]]:
    """Join backslash-continued lines; return (first line number, joined text)."""
    out, buf, start = [], [], None
    for i, raw in enumerate(text.splitlines(), 1):
        line = raw.rstrip()
        if start is None:
            start = i
        if line.endswith("\\"):
            buf.append(line[:-1])
            continue
        buf.append(line)
        out.append((start, " ".join(s.strip() for s in buf)))
        buf, start = [], None
    if buf:
        out.append((start, " ".join(buf)))
    return out


def analyse_shell(path: Path, rel: str, text: str) -> dict:
    lines = text.splitlines()
    info = {"path": rel, "lang": "shell", "lines": len(lines)}
    # header comment block = documentation
    doc = []
    for line in lines[1:40] if lines and lines[0].startswith("#!") else lines[:40]:
        if line.startswith("#"):
            doc.append(line.lstrip("#").strip())
        elif line.strip() == "":
            if doc:
                continue
        else:
            break
    info["docstring"] = "\n".join(doc).strip()[:1500] or None
    info["doc"] = first_line(info["docstring"])
    # functions: name() {  ... matching closing brace at column 0 or same indentation
    symbols = []
    for i, line in enumerate(lines, 1):
        m = SHELL_FUNC.match(line)
        if not m:
            continue
        depth, end = 0, i
        for j in range(i, len(lines) + 1):
            s = re.sub(r"'[^']*'|\"(?:\\.|[^\"])*\"|#.*$", "", lines[j - 1])
            depth += s.count("{") - s.count("}")
            if depth <= 0 and "{" in "".join(lines[i - 1:j]):
                end = j
                break
        symbols.append({"name": m.group(1), "qualname": m.group(1), "kind": "shell-function",
                        "start": i, "end": end, "doc": None, "calls": []})
    # settings with defaults: VAR="${VAR:-default}"
    settings = []
    for i, line in enumerate(lines, 1):
        m = VAR_ASSIGN.match(line)
        if m:
            settings.append({"name": m.group(1), "default": m.group(2), "line": i})
    # invocations
    runs = []
    for ln, line in logical_lines(text):
        code = re.sub(r"(^|\s)#.*$", "", line)
        if not code.strip():
            continue
        enclosing = next((s["qualname"] for s in symbols if s["start"] <= ln <= s["end"]), None)
        for m in PY_CALL.finditer(code):
            target = m.group(1).strip()
            module = target[3:].strip() if target.startswith("-m") else None
            rest = m.group(2).strip()
            rest = re.split(r"\s(?:>>?|2>|&&|\|\||\|)\s?", rest)[0]
            runs.append({"line": ln, "kind": "python", "script": None if module else target, "module": module,
                         "args": shell_args(rest), "command": f"python {target} {rest}".strip()[:400],
                         "symbol": enclosing})
        for m in SH_CALL.finditer(code):
            rest = re.split(r"\s(?:>>?|2>|&&|\|\||\|)\s?", m.group(2).strip())[0]
            runs.append({"line": ln, "kind": "shell", "script": m.group(1), "module": None, "args": shell_args(rest),
                         "command": f"bash {m.group(1)} {rest}".strip()[:400], "symbol": enclosing})
        # calls to shell functions defined here
        for s in symbols:
            if re.search(rf"(^|[\s;&|(]){re.escape(s['name'])}(\s|$|;)", code) and not SHELL_FUNC.match(line):
                if enclosing and enclosing != s["name"]:
                    caller = next(x for x in symbols if x["qualname"] == enclosing)
                    caller["calls"].append({"name": s["name"], "line": ln})
        # redirections to log files = outputs
    io = []
    for ln, line in logical_lines(text):
        for m in re.finditer(r"(?<![<>&0-9])(>>?|2>|&>)\s*([^\s;&|]+)", line):
            tgt = m.group(2)
            if tgt in ("/dev/null", "&1", "&2") or tgt.startswith("&"):
                continue
            enclosing = next((s["qualname"] for s in symbols if s["start"] <= ln <= s["end"]), None)
            io.append({"kind": "write", "api": "shell redirect", "target": tgt, "line": ln, "symbol": enclosing,
                       "dir_only": False, "listing": False})
    info["symbols"] = symbols
    info["imports"] = []
    info["io"] = io
    info["runs"] = runs
    info["settings"] = settings
    info["entry"] = {"is_main": True, "main_line": 1, "argparse": []}
    return info


def shell_args(rest: str) -> list[dict]:
    """``--out x --n 5 file`` -> [{"flag": "--out", "value": "x"}, ...]; keeps quoting as text."""
    toks = re.findall(r"\"[^\"]*\"|'[^']*'|\S+", rest)
    out, i = [], 0
    while i < len(toks):
        t = toks[i]
        if t.startswith("-"):
            vals = []
            j = i + 1
            while j < len(toks) and not toks[j].startswith("-"):
                vals.append(toks[j].strip("\"'"))
                j += 1
            out.append({"flag": t, "value": " ".join(vals) if vals else None})
            i = j
        else:
            out.append({"flag": None, "value": t.strip("\"'")})
            i += 1
    return out[:40]


# =============================================================================================
# repository-level resolution
# =============================================================================================
def build_module_index(files: list[dict]) -> dict[str, str]:
    """Map possible import names to repository paths, for every package root we can guess."""
    index: dict[str, str] = {}
    py = [f["path"] for f in files if f["lang"] == "python"]
    for rel in py:
        parts = rel[:-3].split("/")
        if parts[-1] == "__init__":
            parts = parts[:-1]
        # every suffix of the path is a possible module name (scripts often add their dir to sys.path)
        for k in range(len(parts)):
            name = ".".join(parts[k:])
            if name and name not in index:
                index[name] = rel
    return index


def resolve_import(imp: dict, rel: str, index: dict[str, str], pyset: set[str]) -> str | None:
    if imp["level"]:
        base = Path(rel).parent
        for _ in range(imp["level"] - 1):
            base = base.parent
        cand = (base / imp["module"].replace(".", "/")) if imp["module"] else base
        for c in (cand.with_suffix(".py").as_posix(), (cand / "__init__.py").as_posix()):
            if c in pyset:
                return c
        # from . import x  -> x.py next to the file
        for n in imp["names"]:
            c = (cand / f"{n}.py").as_posix()
            if c in pyset:
                return c
        return None
    mod = imp["module"]
    # prefer the module that sits next to the importing file (sys.path.insert(0, here) idiom)
    here = Path(rel).parent
    local = (here / mod.replace(".", "/"))
    for c in (local.with_suffix(".py").as_posix(), (local / "__init__.py").as_posix()):
        if c in pyset:
            return c
    if mod in index:
        return index[mod]
    for n in imp["names"]:
        if f"{mod}.{n}" in index:
            return index[f"{mod}.{n}"]
    return None


def resolve_calls(files: list[dict]):
    """Resolve call names to repository symbols ("path::qualname"), best effort."""
    by_path = {f["path"]: f for f in files}
    sym_index: dict[str, dict[str, dict]] = {}
    for f in files:
        sym_index[f["path"]] = {s["qualname"]: s for s in f.get("symbols", [])}
    edges = []
    for f in files:
        if f["lang"] != "python" or "symbols" not in f:
            continue
        alias = f.get("_alias", {})
        imp_files = {}
        for imp in f["imports"]:
            if imp.get("resolved"):
                imp_files[imp["module"]] = imp["resolved"]
                for n in imp["names"]:
                    imp_files[n] = imp["resolved"]
        local = sym_index[f["path"]]
        for s in f["symbols"]:
            resolved = []
            seen = set()
            for c in s["calls"]:
                name = c["name"]
                head, _, tail = name.partition(".")
                target = None
                if name in local:
                    target = (f["path"], name)
                elif head == "self" and tail:
                    cls = s["qualname"].split(".")[0]
                    q = f"{cls}.{tail}"
                    if q in local:
                        target = (f["path"], q)
                elif head in imp_files:
                    p = imp_files[head]
                    q = tail if tail else name
                    # "from x import f" -> name == f
                    if not tail and name in sym_index.get(p, {}):
                        target = (p, name)
                    elif tail and tail in sym_index.get(p, {}):
                        target = (p, tail)
                    elif not tail:
                        target = None
                if target and target[1] in sym_index.get(target[0], {}):
                    key = f"{target[0]}::{target[1]}"
                    c["target"] = key
                    if key not in seen and key != f"{f['path']}::{s['qualname']}":
                        seen.add(key)
                        resolved.append(key)
            s["calls_resolved"] = resolved
            for k in resolved:
                edges.append([f"{f['path']}::{s['qualname']}", k])
            # keep the raw call list short: unique names with first line
            uniq = {}
            for c in s["calls"]:
                uniq.setdefault(c["name"], c)
            s["calls"] = list(uniq.values())[:80]
    for f in files:
        f.pop("_alias", None)
    return edges


def resolve_runs(files: list[dict]):
    """Shell -> script edges; mark which entry points are run by which shell lines."""
    paths = {f["path"] for f in files}
    module_index = build_module_index(files)
    edges = []
    invoked_by: dict[str, list] = {}
    for f in files:
        for r in f.get("runs", []):
            target = None
            if r["script"]:
                s = r["script"].lstrip("./")
                s = re.sub(r"^\$\{?[A-Za-z_]+\}?/", "", s)
                if s in paths:
                    target = s
                else:
                    # relative to the script's own folder or its parents
                    base = Path(f["path"]).parent
                    for _ in range(4):
                        c = (base / s).as_posix()
                        if c in paths:
                            target = c
                            break
                        base = base.parent
            elif r["module"]:
                target = module_index.get(r["module"])
            r["target"] = target
            if target:
                edges.append([f["path"], target, r["line"]])
                invoked_by.setdefault(target, []).append({"file": f["path"], "line": r["line"], "symbol": r.get("symbol"),
                                                         "command": r["command"]})
    return edges, invoked_by


# =============================================================================================
# analyse command
# =============================================================================================
def analyse(root: Path, exclude: list[str]) -> dict:
    t0 = time.time()
    root = root.resolve()
    all_files = list_files(root, exclude)
    files = []
    other = {}
    for p in all_files:
        kind = file_kind(p)
        rel = p.relative_to(root).as_posix()
        if kind is None:
            ext = p.suffix.lower() or "(none)"
            other[ext] = other.get(ext, 0) + 1
            continue
        try:
            if p.stat().st_size > MAX_FILE_BYTES:
                files.append({"path": rel, "lang": kind, "lines": None, "skipped": "too large"})
                continue
            raw = p.read_bytes()
        except OSError as e:
            files.append({"path": rel, "lang": kind, "lines": None, "skipped": str(e)})
            continue
        text = raw.decode("utf-8", "replace")
        info = analyse_python(p, rel, text) if kind == "python" else analyse_shell(p, rel, text)
        info["sha1"] = hashlib.sha1(raw).hexdigest()[:12]
        files.append(info)

    pyset = {f["path"] for f in files if f["lang"] == "python"}
    index = build_module_index(files)
    import_edges = []
    for f in files:
        for imp in f.get("imports", []):
            r = resolve_import(imp, f["path"], index, pyset)
            imp["resolved"] = r
            if r and r != f["path"]:
                import_edges.append([f["path"], r])
    call_edges = resolve_calls(files)
    run_edges, invoked_by = resolve_runs(files)

    entrypoints = []
    for f in files:
        e = f.get("entry")
        if not e:
            continue
        if f["lang"] == "python" and not e["is_main"]:
            continue
        entrypoints.append({
            "file": f["path"],
            "lang": f["lang"],
            "doc": f.get("doc"),
            "options": len(e.get("argparse", [])),
            "invoked_by": invoked_by.get(f["path"], []),
        })

    # data files named in code: string constants that look like paths, from I/O targets + argparse defaults
    data_refs = {}
    for f in files:
        for io in f.get("io", []):
            if io.get("dir_only"):
                continue
            for s in re.findall(r"[\"']([^\"']+\.[A-Za-z0-9]{1,8})[\"']", io.get("target") or ""):
                d = data_refs.setdefault(s, {"name": s, "read_by": [], "written_by": []})
                (d["written_by"] if io["kind"] == "write" else d["read_by"]).append({"file": f["path"], "line": io["line"]})
        for a in (f.get("entry") or {}).get("argparse", []):
            if isinstance(a.get("default"), str) and re.search(r"\.[A-Za-z0-9]{1,8}$|/", a["default"]) and a.get("path_like"):
                d = data_refs.setdefault(a["default"], {"name": a["default"], "read_by": [], "written_by": []})
                lst = d["written_by"] if a.get("direction") == "output" else d["read_by"]
                lst.append({"file": f["path"], "line": a["line"], "via": a["flags"][0]})

    stats = {
        "python_files": sum(1 for f in files if f["lang"] == "python"),
        "shell_files": sum(1 for f in files if f["lang"] == "shell"),
        "lines": sum(f.get("lines") or 0 for f in files),
        "symbols": sum(len(f.get("symbols", [])) for f in files),
        "io_sites": sum(len(f.get("io", [])) for f in files),
        "entrypoints": len(entrypoints),
        "other_files": dict(sorted(other.items(), key=lambda kv: -kv[1])[:20]),
        "seconds": round(time.time() - t0, 2),
    }
    git = {}
    try:
        git["head"] = subprocess.run(["git", "-C", str(root), "rev-parse", "--short", "HEAD"], capture_output=True,
                                     text=True, timeout=10).stdout.strip() or None
        git["branch"] = subprocess.run(["git", "-C", str(root), "rev-parse", "--abbrev-ref", "HEAD"],
                                       capture_output=True, text=True, timeout=10).stdout.strip() or None
    except Exception:
        pass
    readme = None
    for name in ("README.md", "readme.md", "README.rst", "README.txt"):
        p = root / name
        if p.is_file():
            readme = {"path": name, "text": p.read_text("utf-8", "replace")[:4000]}
            break
    return {
        "atlas_version": ATLAS_VERSION,
        "root_name": root.name,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "git": git,
        "stats": stats,
        "readme": readme,
        "files": files,
        "entrypoints": entrypoints,
        "data_refs": sorted(data_refs.values(), key=lambda d: d["name"])[:400],
        "graph": {"imports": sorted(set(map(tuple, import_edges))), "calls": call_edges, "runs": run_edges},
    }


# =============================================================================================
# digest: a compact Markdown view of the atlas, the text Claude reads first
# =============================================================================================
def digest(atlas: dict, max_chars: int = 400_000) -> str:
    out = []
    s = atlas["stats"]
    out.append(f"# Code Atlas digest: {atlas['root_name']}")
    out.append(f"{s['python_files']} Python files, {s['shell_files']} shell files, {s['lines']} lines, "
               f"{s['symbols']} symbols, {s['entrypoints']} entry points. Generated {atlas['generated_at']}"
               + (f", git {atlas['git'].get('branch')}@{atlas['git'].get('head')}" if atlas.get("git") else "") + ".")
    if s.get("other_files"):
        out.append("Other files (not analysed): " + ", ".join(f"{k} {v}" for k, v in s["other_files"].items()))
    out.append("\nLine numbers are 1-based and exact. `A -> B` = A calls/runs B. I/O `W`=writes, `R`=reads.\n")
    out.append("## Entry points (scripts you can run) and who runs them")
    for e in atlas["entrypoints"]:
        by = "; ".join(f"{x['file']}:{x['line']}" for x in e["invoked_by"][:4])
        out.append(f"- `{e['file']}` ({e['lang']}, {e['options']} options){' — ' + e['doc'] if e.get('doc') else ''}"
                   + (f" ← run by {by}" if by else ""))
    # group files by top folder to keep the reader oriented
    out.append("\n## Files")
    for f in atlas["files"]:
        head = f"\n### {f['path']} ({f['lang']}, {f.get('lines')} lines)"
        if f.get("skipped") or f.get("error"):
            out.append(head + f" — {f.get('skipped') or f.get('error')}")
            continue
        out.append(head + (f" — {f['doc']}" if f.get("doc") else ""))
        e = f.get("entry")
        if e and e.get("argparse"):
            opts = []
            for o in e["argparse"]:
                d = o.get("default")
                tag = {"input": " [in]", "output": " [out]"}.get(o.get("direction") or "", "") if o.get("path_like") else ""
                opts.append(f"{o['flags'][0]}{'=' + str(d) if d not in (None, '') else ''}{' (required)' if o.get('required') else ''}{tag} L{o['line']}")
            out.append("CLI: " + ", ".join(opts))
        if f.get("settings"):
            out.append("Settings: " + ", ".join(f"{x['name']}={x['default']} L{x['line']}" for x in f["settings"][:30]))
        local_imports = [i["resolved"] for i in f.get("imports", []) if i.get("resolved")]
        if local_imports:
            out.append("Imports (repo): " + ", ".join(sorted(set(local_imports))))
        ext = sorted({i["module"].split(".")[0] for i in f.get("imports", []) if not i.get("resolved") and i["module"]})
        if ext:
            out.append("Imports (external): " + ", ".join(ext[:25]))
        for sym in f.get("symbols", []):
            calls = ", ".join(k.replace(f["path"] + "::", "") for k in sym.get("calls_resolved", [])[:12])
            line = f"- {sym['kind']} `{sym['qualname']}` L{sym['start']}-{sym['end']}"
            if sym.get("args"):
                line += f" ({', '.join(a for a in sym['args'] if a != 'self')[:120]})"
            if sym.get("doc"):
                line += f": {sym['doc']}"
            if calls:
                line += f" -> {calls}"
            out.append(line)
        for r in f.get("runs", []):
            out.append(f"- L{r['line']}{' in ' + r['symbol'] if r.get('symbol') else ''} runs "
                       f"{r.get('target') or r.get('script') or r.get('module')}: `{r['command'][:220]}`")
        ios = [i for i in f.get("io", []) if not i.get("dir_only")]
        if ios:
            out.append("I/O: " + "; ".join(
                f"{'W' if i['kind'] == 'write' else 'R'} {i['api']}({(i.get('target') or '')[:90]}) L{i['line']}"
                for i in ios[:25]) + (f"; … {len(ios) - 25} more" if len(ios) > 25 else ""))
    text = "\n".join(out)
    if len(text) > max_chars:
        text = text[:max_chars] + "\n\n[digest truncated: read atlas.json or the files for the rest]"
    return text


# =============================================================================================
# check command
# =============================================================================================
def check(root: Path, atlas: dict, narrative: dict) -> dict:
    """Validate and normalise every code reference of a narrative. Returns a report and mutates refs."""
    files = {f["path"]: f for f in atlas["files"]}
    problems, n_ok, n_fixed = [], 0, 0

    def check_ref(ref: dict, where: str):
        nonlocal n_ok, n_fixed
        path = (ref.get("file") or "").lstrip("./")
        ref["file"] = path
        f = files.get(path)
        if f is None:
            # allow non-analysed files (configs, notebooks) when they exist on disk
            p = root / path
            if path and p.is_file():
                n_lines = sum(1 for _ in p.open("rb"))
                ref.setdefault("start", 1)
                ref.setdefault("end", min(n_lines, ref["start"] + 40))
                if ref["start"] < 1 or ref["end"] > n_lines or ref["start"] > ref["end"]:
                    ref["status"] = "bad"
                    problems.append({"where": where, "ref": path, "problem": f"lines outside 1..{n_lines}"})
                else:
                    ref["status"] = "ok"
                    n_ok += 1
                return
            ref["status"] = "bad"
            problems.append({"where": where, "ref": path, "problem": "file not found"})
            return
        sym_name = ref.get("symbol")
        if sym_name:
            sym = next((s for s in f.get("symbols", []) if s["qualname"] == sym_name), None)
            if sym is None:
                sym = next((s for s in f.get("symbols", []) if s["name"] == sym_name), None)
            if sym is None:
                ref["status"] = "bad"
                problems.append({"where": where, "ref": f"{path}::{sym_name}", "problem": "symbol not in file"})
                return
            if ref.get("start") is None:
                ref["start"], ref["end"] = sym["start"], sym["end"]
            elif ref.get("start") != sym["start"] or ref.get("end") != sym["end"]:
                if sym["start"] <= ref["start"] <= (ref.get("end") or ref["start"]) <= sym["end"]:
                    ref["end"] = ref.get("end") or ref["start"]
                    pass  # a sub-range inside the symbol is fine
                else:
                    ref["start"], ref["end"] = sym["start"], sym["end"]
                    n_fixed += 1
                    ref["status"] = "fixed"
                    return
            ref["symbol"] = sym["qualname"]
            ref["status"] = "ok"
            n_ok += 1
            return
        n = f.get("lines") or 0
        s, e = ref.get("start"), ref.get("end")
        if s is None:
            ref["start"], ref["end"] = 1, min(n, 40)
            ref["status"] = "ok"
            n_ok += 1
            return
        e = e or s
        if not (1 <= s <= e <= n):
            ref["status"] = "bad"
            problems.append({"where": where, "ref": f"{path}:{s}-{e}", "problem": f"lines outside 1..{n}"})
            return
        ref["end"] = e
        ref["status"] = "ok"
        n_ok += 1

    def walk_io(items, where):
        for it in items or []:
            for r in it.get("refs", []) or []:
                check_ref(r, where)

    ids = set()
    for c in narrative.get("components", []):
        if c.get("id") in ids:
            problems.append({"where": c.get("id"), "ref": None, "problem": "duplicate component id"})
        ids.add(c.get("id"))
        for r in c.get("code", []) or []:
            check_ref(r, c.get("id"))
        walk_io(c.get("inputs"), c.get("id"))
        walk_io(c.get("outputs"), c.get("id"))
        step_ids = {s.get("id") for s in c.get("steps", [])}
        for s in c.get("steps", []):
            where = f"{c.get('id')}/{s.get('id')}"
            for r in s.get("code", []) or []:
                check_ref(r, where)
            walk_io(s.get("inputs"), where)
            walk_io(s.get("outputs"), where)
            for n in s.get("next", []) or []:
                if n not in step_ids:
                    problems.append({"where": where, "ref": n, "problem": "next points to unknown step"})
    for fl in narrative.get("flows", []):
        for k in ("from", "to"):
            if fl.get(k) not in ids:
                problems.append({"where": "flows", "ref": fl.get(k), "problem": f"flow.{k} is not a component id"})
    narrative["check"] = {
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "atlas_generated_at": atlas.get("generated_at"),
        "refs_ok": n_ok,
        "refs_fixed": n_fixed,
        "problems": problems,
    }
    return narrative["check"]


# =============================================================================================
# CLI
# =============================================================================================
def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("analyze", help="extract facts into atlas.json")
    a.add_argument("root")
    a.add_argument("-o", "--out", help="default: <root>/.code-atlas/atlas.json")
    a.add_argument("--exclude", nargs="*", default=[])
    c = sub.add_parser("check", help="validate narrative.json against atlas.json (rewrites it with statuses)")
    c.add_argument("root")
    c.add_argument("--atlas", help="default: <root>/.code-atlas/atlas.json")
    c.add_argument("--narrative", help="default: <root>/.code-atlas/narrative.json")
    args = p.parse_args(argv)
    root = Path(args.root)
    if args.cmd == "analyze":
        atlas = analyse(root, args.exclude)
        out = Path(args.out) if args.out else root / ".code-atlas" / "atlas.json"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(atlas, ensure_ascii=False, separators=(",", ":")), "utf-8")
        out.with_name("atlas.digest.md").write_text(digest(atlas), "utf-8")
        gi = out.parent / ".gitignore"
        if not gi.exists():
            gi.write_text("# generated by Code Atlas; keep narrative.json if you want to share it\natlas.json\natlas.digest.md\n", "utf-8")
        s = atlas["stats"]
        print(json.dumps({"out": str(out), **{k: v for k, v in s.items() if k != "other_files"}}, ensure_ascii=False))
        return 0
    atlas_path = Path(args.atlas) if args.atlas else root / ".code-atlas" / "atlas.json"
    nar_path = Path(args.narrative) if args.narrative else root / ".code-atlas" / "narrative.json"
    atlas = json.loads(atlas_path.read_text("utf-8"))
    narrative = json.loads(nar_path.read_text("utf-8"))
    report = check(root.resolve(), atlas, narrative)
    nar_path.write_text(json.dumps(narrative, ensure_ascii=False, indent=1), "utf-8")
    print(json.dumps({"narrative": str(nar_path), **{k: (v if k != "problems" else len(v)) for k, v in report.items()}},
                     ensure_ascii=False))
    for pr in report["problems"][:30]:
        print(f"  ! {pr['where']}: {pr['ref']} -> {pr['problem']}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
