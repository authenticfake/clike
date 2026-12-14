"""utils/sanitize.py: only one outer wrapper is removed; fences inside a file are content; one final newline."""

from utils.sanitize import sanitize_for_path


def test_a_file_wrapped_in_a_fence_is_unwrapped():
    assert sanitize_for_path("src/app.py", "```python\nprint('x')\n```") == "print('x')\n"
    assert sanitize_for_path("docs/README.md", "````markdown\n# T\n\n```bash\nrun\n```\n````\n") == "# T\n\n```bash\nrun\n```\n"
    assert sanitize_for_path("docs/A.md", "```markdown\n# A\n```") == "# A\n"


def test_fences_inside_a_file_are_content():
    readme = "# Setup\n\nRun:\n\n```bash\nmake test\n```\n"
    assert sanitize_for_path("docs/README.md", readme) == readme  # it ends with its own code block
    starts_and_ends = "```yaml\na: 1\n```\n\ntext\n\n```bash\nrun\n```\n"
    assert sanitize_for_path("docs/X.md", starts_and_ends) == starts_and_ends
    bare = "```\ncode one\n```\n\ntext\n\n```\ncode two\n```\n"
    assert sanitize_for_path("docs/Y.md", bare) == bare
    docstring = 'def f():\n    """Example:\n\n    ```python\n    f()\n    ```\n    """\n'
    assert sanitize_for_path("src/m.py", docstring) == docstring
    template = "const help = `\n```\nnpm test\n```\n`;\n"
    assert sanitize_for_path("src/help.ts", template) == template


def test_the_file_keeps_its_indentation_and_ends_with_one_newline():
    assert sanitize_for_path("src/a.yaml", "﻿\n\n  indented: true\n\n\n") == "  indented: true\n"
    assert sanitize_for_path("src/a.py", "x = 1") == "x = 1\n"
    assert sanitize_for_path("src/empty.py", "\n\n") == ""
