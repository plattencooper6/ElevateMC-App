"""Excel (.xlsx) handling: sheet/row/cell extraction, targeted cell updates, cell-level diffs.

Locators: ``Sheet!B4`` for cells and ``Sheet!R4`` for whole rows (search chunks).
"""
from __future__ import annotations

import ast
import io
import operator
import re

from openpyxl import load_workbook
from openpyxl.utils import column_index_from_string, get_column_letter

CELL_RE = re.compile(r"^(?P<sheet>.+)!(?P<col>[A-Z]{1,3})(?P<row>\d+)$")
REF_RE = re.compile(r"(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?\$?([A-Z]{1,3})\$?(\d+)")
RANGE_RE = re.compile(
    r"^(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?"
    r"\$?([A-Z]{1,3})\$?(\d+):\$?([A-Z]{1,3})\$?(\d+)$"
)
FUNC_RE = re.compile(r"([A-Za-z][A-Za-z0-9_]*)\(([^()]*)\)")


def _load(data: bytes, data_only: bool = False):
    return load_workbook(io.BytesIO(data), data_only=data_only)


def _fmt(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, float):
        if v.is_integer():
            return str(int(v))
        return f"{v:.10g}"
    return str(v)


def _number(v) -> float | None:
    if isinstance(v, bool):
        return 1.0 if v else 0.0
    if isinstance(v, (int, float)):
        return float(v)
    if v is None:
        return None
    text = str(v).strip().replace(",", "").replace("$", "").replace(" ", "")
    if text.endswith("%"):
        try:
            return float(text[:-1]) / 100
        except ValueError:
            return None
    try:
        return float(text)
    except ValueError:
        return None


def _number_text(v: float) -> str:
    return str(int(v)) if float(v).is_integer() else f"{v:.10g}"


_BINOPS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod, ast.Pow: operator.pow,
}
_UNARY = {ast.UAdd: operator.pos, ast.USub: operator.neg, ast.Not: operator.not_}
_COMPARE = {
    ast.Eq: operator.eq, ast.NotEq: operator.ne, ast.Lt: operator.lt,
    ast.LtE: operator.le, ast.Gt: operator.gt, ast.GtE: operator.ge,
}


def _safe_eval(expr: str):
    """Evaluate a small arithmetic/comparison expression without using eval()."""
    def walk(node):
        if isinstance(node, ast.Expression):
            return walk(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float, str, bool)):
            return node.value
        if isinstance(node, ast.BinOp) and type(node.op) in _BINOPS:
            return _BINOPS[type(node.op)](walk(node.left), walk(node.right))
        if isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY:
            return _UNARY[type(node.op)](walk(node.operand))
        if isinstance(node, ast.Compare):
            left = walk(node.left)
            for op, comp in zip(node.ops, node.comparators):
                if type(op) not in _COMPARE:
                    raise ValueError("unsupported comparison")
                right = walk(comp)
                if not _COMPARE[type(op)](left, right):
                    return False
                left = right
            return True
        raise ValueError("unsupported formula expression")

    return walk(ast.parse(expr, mode="eval"))


def _split_args(text: str) -> list[str]:
    out, start, depth, quote = [], 0, 0, None
    for i, ch in enumerate(text):
        if quote:
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            out.append(text[start:i].strip())
            start = i + 1
    out.append(text[start:].strip())
    return out


class _FormulaBook:
    def __init__(self, workbook):
        self.workbook = workbook
        self.cache: dict[tuple[str, str, int], object] = {}
        self.stack: set[tuple[str, str, int]] = set()

    def raw(self, sheet: str, col: str, row: int):
        if sheet not in self.workbook.sheetnames:
            raise ValueError("unknown sheet")
        return self.workbook[sheet][f"{col}{row}"].value

    def value(self, sheet: str, col: str, row: int):
        key = (sheet, col, row)
        if key in self.cache:
            return self.cache[key]
        if key in self.stack:
            raise ValueError("circular formula")
        raw = self.raw(sheet, col, row)
        if isinstance(raw, str) and raw.startswith("="):
            self.stack.add(key)
            try:
                value = self.evaluate(raw, sheet)
            finally:
                self.stack.discard(key)
        else:
            value = raw
        self.cache[key] = value
        return value

    def range_values(self, start: str, end: str, default_sheet: str) -> list:
        m = RANGE_RE.match(f"{start}:{end}")
        if not m:
            return []
        sheet = m.group(1) or m.group(2) or default_sheet
        c1, r1 = column_index_from_string(m.group(3)), int(m.group(4))
        c2, r2 = column_index_from_string(m.group(5)), int(m.group(6))
        values = []
        for row in range(min(r1, r2), max(r1, r2) + 1):
            for col in range(min(c1, c2), max(c1, c2) + 1):
                values.append(self.value(sheet, get_column_letter(col), row))
        return values

    def _replace_refs(self, expr: str, sheet: str) -> str:
        def repl(m):
            target = m.group(1) or m.group(2) or sheet
            value = self.value(target, m.group(3), int(m.group(4)))
            number = _number(value)
            if number is not None:
                return _number_text(number)
            if value is None:
                return "0"
            return repr(str(value))
        return REF_RE.sub(repl, expr)

    def _eval_arg(self, arg: str, sheet: str):
        arg = arg.strip()
        range_match = RANGE_RE.match(arg)
        if range_match:
            sheet_name = range_match.group(1) or range_match.group(2) or sheet
            return self.range_values(
                f"{range_match.group(3)}{range_match.group(4)}",
                f"{range_match.group(5)}{range_match.group(6)}", sheet_name)
        if len(arg) >= 2 and arg[0] == arg[-1] and arg[0] in ("'", '"'):
            return arg[1:-1]
        return _safe_eval(self._replace_refs(arg, sheet))

    def _function(self, name: str, body: str, sheet: str):
        args = _split_args(body)
        lower = name.lower()
        if lower == "if":
            if len(args) < 2:
                raise ValueError("bad IF")
            condition = self._eval_arg(args[0], sheet)
            selected = args[1] if bool(condition) else (args[2] if len(args) > 2 else "0")
            return self._eval_arg(selected, sheet)
        if lower == "iferror":
            try:
                return self._eval_arg(args[0], sheet)
            except Exception:
                return self._eval_arg(args[1], sheet) if len(args) > 1 else ""
        values = []
        for arg in args:
            resolved = self._eval_arg(arg, sheet)
            if isinstance(resolved, list):
                values.extend(resolved)
            else:
                values.append(resolved)
        numbers = [n for n in (_number(v) for v in values) if n is not None]
        if lower == "sum":
            return sum(numbers)
        if lower == "average":
            return sum(numbers) / len(numbers) if numbers else 0
        if lower == "min":
            return min(numbers) if numbers else 0
        if lower == "max":
            return max(numbers) if numbers else 0
        if lower == "round":
            value = _number(values[0]) if values else 0
            digits = int(_number(values[1]) or 0) if len(values) > 1 else 0
            if value is None:
                return 0
            factor = 10 ** digits
            return (1 if value >= 0 else -1) * int(abs(value) * factor + 0.5) / factor
        if lower in ("abs", "sqrt"):
            value = _number(values[0]) if values else 0
            if value is None:
                return 0
            return abs(value) if lower == "abs" else value ** 0.5
        raise ValueError(f"unsupported formula function {name}")

    def evaluate(self, formula: str, sheet: str):
        expr = formula[1:] if formula.startswith("=") else formula
        guard = 0
        while True:
            match = FUNC_RE.search(expr)
            if not match:
                break
            guard += 1
            if guard > 40:
                raise ValueError("formula nesting too deep")
            replacement = self._function(match.group(1), match.group(2), sheet)
            if isinstance(replacement, str):
                text = repr(replacement)
            elif isinstance(replacement, bool):
                text = "TRUE" if replacement else "FALSE"
            else:
                text = _number_text(float(replacement))
            expr = expr[:match.start()] + text + expr[match.end():]
        return _safe_eval(self._replace_refs(expr, sheet))


def _display(v, number_format: str = "") -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    number = _number(v) if not isinstance(v, str) or not v.strip() else None
    if number is not None:
        fmt = number_format or ""
        if "%" in fmt:
            decimals = 1 if "0.0" in fmt else 0
            return f"{number * 100:.{decimals}f}%"
        if "$" in fmt:
            decimals = 2 if ("0.00" in fmt) else 0
            return f"${number:,.{decimals}f}"
        if "0.0" in fmt:
            return f"{number:.1f}"
        if "0.00" in fmt:
            return f"{number:.2f}"
        return _number_text(number)
    return _fmt(v)


def extract(data: bytes, max_rows: int = 500) -> list[dict]:
    """Return sheets with rows of cells (formula text + evaluated display value)."""
    wb_f, wb_v = _load(data), _load(data, data_only=True)
    book = _FormulaBook(wb_f)
    sheets = []
    for ws in wb_f.worksheets:
        wv = wb_v[ws.title]
        rows = []
        for r_idx, row in enumerate(ws.iter_rows(max_row=min(ws.max_row, max_rows)), start=1):
            cells = []
            for c in row:
                raw = c.value
                if raw is None:
                    cells.append(None)
                    continue
                is_formula = isinstance(raw, str) and raw.startswith("=")
                if is_formula:
                    cached = wv.cell(row=c.row, column=c.column).value
                    if cached is not None:
                        computed = cached
                    else:
                        try:
                            computed = book.value(ws.title, c.column_letter, c.row)
                        except Exception:
                            computed = None
                    shown = _display(computed, c.number_format)
                else:
                    shown = _display(raw, c.number_format)
                cells.append({"ref": f"{c.column_letter}{c.row}", "value": _fmt(raw),
                              "display": shown or "", "formula": is_formula})
            if any(cells):
                rows.append({"row": r_idx, "cells": cells})
        sheets.append({"name": ws.title, "max_col": ws.max_column, "rows": rows})
    return sheets


def cell_map(data: bytes) -> dict[str, str]:
    """{'Sheet!A1': 'value or =formula'} for every non-empty cell."""
    wb = _load(data)
    out = {}
    for ws in wb.worksheets:
        for row in ws.iter_rows():
            for c in row:
                if c.value is not None:
                    out[f"{ws.title}!{c.column_letter}{c.row}"] = _fmt(c.value)
    return out


def chunks_for_index(data: bytes) -> list[dict]:
    chunks = []
    for sh in extract(data, max_rows=5000):
        header = None
        for r in sh["rows"]:
            vals = [(c["ref"], c["display"]) for c in r["cells"] if c]
            if header is None:
                header = [v for _, v in vals]
            text = " | ".join(f"{ref}: {v}" for ref, v in vals)
            chunks.append({"locator": f"{sh['name']}!R{r['row']}", "label": f"{sh['name']} row {r['row']}",
                           "content": text})
    return chunks


def parse_ref(ref: str) -> tuple[str, str, int]:
    m = CELL_RE.match(ref.strip())
    if not m:
        raise ValueError(f"Bad cell reference '{ref}'. Use Sheet!B4")
    return m["sheet"].strip("'"), m["col"], int(m["row"])


def _coerce(v):
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return v
    s = str(v).strip()
    if s == "":
        return None
    if s.startswith("="):
        return s
    try:
        if re.fullmatch(r"-?\d+", s):
            return int(s)
        if re.fullmatch(r"-?\d*\.\d+", s):
            return float(s)
    except ValueError:
        pass
    return str(v)


def apply_edits(data: bytes, edits: list[dict]) -> bytes:
    """edits: [{locator: 'Sheet!B4', new_text: '42'}]. Only listed cells change; other formulas stay."""
    wb = _load(data)
    for e in edits:
        sheet, col, row = parse_ref(e["locator"])
        if sheet not in wb.sheetnames:
            raise ValueError(f"Sheet '{sheet}' not found")
        wb[sheet][f"{col}{row}"].value = _coerce(e["new_text"])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def preview_edits(data: bytes, edits: list[dict]) -> list[dict]:
    cm = cell_map(data)
    return [{"locator": e["locator"], "before": cm.get(e["locator"], ""), "after": _fmt(_coerce(e["new_text"])),
             "rationale": e.get("rationale", "")} for e in edits]


def diff_maps(a: dict[str, str], b: dict[str, str]) -> list[dict]:
    keys = sorted(set(a) | set(b), key=_sort_key)
    return [{"locator": k, "before": a.get(k, ""), "after": b.get(k, "")} for k in keys if a.get(k) != b.get(k)]


def _sort_key(ref: str):
    try:
        s, c, r = parse_ref(ref)
        return (s, r, column_index_from_string(c))
    except ValueError:
        return (ref, 0, 0)


__all__ = ["extract", "cell_map", "apply_edits", "preview_edits", "diff_maps", "parse_ref",
           "chunks_for_index", "get_column_letter"]
