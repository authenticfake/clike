# utils/sanitize.py
"""The content of a generated file as the model meant it.

A model sometimes wraps a whole file in a markdown fence (```python … ```). That one outer wrapper is
removed; nothing else is: fences inside a file are content (a Markdown README that ends with a code
block, a docstring or a template string with a fenced example), and removing them corrupted files.
The file keeps its own text, without a byte-order mark or blank lines around it, and ends with
exactly one newline (linters and formatters require it).
"""

import re
from pathlib import Path

# a fence line: ``` or ~~~ with an optional language
_FENCE_LINE_RE = re.compile(r"^\s*(```+|~~~+)\s*([A-Za-z0-9._+-]*)\s*$")
# a Markdown file is unwrapped only from a fence that says it is Markdown (or names nothing)
_MARKDOWN_EXTS = {".md", ".markdown", ".mdx"}
_MARKDOWN_TAGS = {"", "md", "markdown", "mdx"}


def _outer_fence(lines: list) -> bool:
    """Whether the first and last lines are one fence pair wrapping the whole file."""
    if len(lines) < 2:
        return False
    first, last = _FENCE_LINE_RE.match(lines[0]), _FENCE_LINE_RE.match(lines[-1])
    return bool(first and last and not last.group(2) and last.group(1)[0] == first.group(1)[0]
                and len(last.group(1)) >= len(first.group(1)))


def sanitize_for_path(path: str, content: str) -> str:
    text = str(content or "").lstrip("﻿")
    lines = text.splitlines()
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    if _outer_fence(lines):
        tag = _FENCE_LINE_RE.match(lines[0]).group(2).lower()
        inner_fences = sum(1 for line in lines[1:-1] if _FENCE_LINE_RE.match(line))
        markdown = Path(path).suffix.lower() in _MARKDOWN_EXTS
        # a Markdown file that starts and ends with its own code blocks is not wrapped: only a fence that
        # says markdown, or a bare one with nothing fenced inside, is a wrapper
        if not markdown or (tag in _MARKDOWN_TAGS - {""} and inner_fences % 2 == 0) or (tag == "" and inner_fences == 0):
            lines = lines[1:-1]
            while lines and not lines[0].strip():
                lines.pop(0)
            while lines and not lines[-1].strip():
                lines.pop()
    return ("\n".join(lines) + "\n") if lines else ""
