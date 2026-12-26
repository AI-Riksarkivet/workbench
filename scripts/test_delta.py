"""Refuses a commit whose message's ``Tests:`` line is not the change in tests its staged diff makes.

    uv run python scripts/test_delta.py <commit message file> [--root <repository>]

Run by prek as a commit-msg hook (`prek.toml`), so it judges the index being committed, whoever or whatever edited the
files. The line names each suite's net change, in this order and form, anything after it free:

    Tests: Python +3, vitest 0, Playwright -1 (two merged into one)

A suite's number is the tests the staged files hold less the tests the same paths held in the commit's parent (HEAD,
or HEAD's parent for ``git commit --amend``), over the files the staged diff changes, each counted the same way on both
sides:

- **Python**: a ``test_*.py`` or ``*_test.py`` file under a ``tests/`` folder, counted as pytest collects it: every
  collected test id, so each parametrized case is one test. Each side is collected in its own tree, the parent's and the
  index's Python planes, root ``conftest.py`` and settings written to a temporary folder, so a test file imports its own
  side's modules (a symbol renamed in the commit resolves on both sides). A side that still cannot be collected is
  reported, and the line's Python number is taken as stated.
- **vitest**: a ``*.test.ts`` file under ``frontend/``, counted by its declarations: each ``it(`` or ``test(`` (with any of
  ``.only``, ``.skip``, ``.todo``, ``.fails``, ``.concurrent``, ``.sequential``) whose first argument is a string or
  template literal, and each ``it.each`` or ``test.each`` as one.
- **Playwright**: a ``*.spec.ts`` file under ``frontend/app/e2e/``, counted by its declarations: each ``test(`` (or
  ``test.only``, ``.skip``, ``.fixme``, ``.fail``, ``.slow``) whose first argument is a string or template literal; a
  ``test.describe``, a hook, ``test.step`` and a runtime ``test.skip(condition)`` are not tests.

A declaration inside a loop is one test, as written. A commit whose staged diff touches no test file may leave the line
out; one that touches any must carry it, and with all three numbers right. A merge's commit is not judged.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Final, Literal


type Suite = Literal["Python", "vitest", "Playwright"]
SUITES: Final[tuple[Suite, ...]] = ("Python", "vitest", "Playwright")

#: A literal title: a quote or a backtick after the call's parenthesis and any whitespace.
_TITLE: Final = r"\s*\(\s*['\"`]"
_VITEST: Final = re.compile(rf"(?<![\w.$])(?:it|test)(?:\.(?:only|skip|todo|fails|concurrent|sequential))*(?:{_TITLE}|\.each\b)")
_PLAYWRIGHT: Final = re.compile(rf"(?<![\w.$])test(?:\.(?:only|skip|fixme|fail|slow))?{_TITLE}")
_LINE: Final = re.compile(r"^Tests:\s*Python (?P<Python>[+-]\d+|0), vitest (?P<vitest>[+-]\d+|0), Playwright (?P<Playwright>[+-]\d+|0)\b")
#: A comment that starts its line: a declaration commented out, or named in prose, is not a test. One after code on a
#: line is left, since a string may hold its marks (a glob's ``**/api/*``).
_COMMENT: Final = re.compile(r"^[ \t]*//[^\n]*|^[ \t]*/\*.*?\*/", re.DOTALL | re.MULTILINE)


class CheckError(RuntimeError):
    """The staged files could not be counted, so nothing was judged."""


def suite_of(path: str) -> Suite | None:
    """The suite a repository path's tests belong to, or None for a file that holds none."""
    name = path.rsplit("/", 1)[-1]
    if path.endswith(".py") and "tests/" in f"/{path}" and (name.startswith("test_") or name.endswith("_test.py")):
        return "Python"
    if path.startswith("frontend/app/e2e/") and name.endswith(".spec.ts"):
        return "Playwright"
    if path.startswith("frontend/") and name.endswith(".test.ts"):
        return "vitest"
    return None


def declared(suite: Literal["vitest", "Playwright"], text: str) -> int:
    """The tests ``text`` declares, by the suite's rule (the module's docstring); a comment starting its line is not read."""
    pattern = _VITEST if suite == "vitest" else _PLAYWRIGHT
    return len(pattern.findall(_COMMENT.sub("", text)))


def stated(message: str) -> dict[Suite, int] | None:
    """The numbers the message's ``Tests:`` line states, or None when it has none.

    Raises:
        ValueError: The message has more than one such line, or one not in the line's form.
    """
    lines = [line for line in message.splitlines() if line.startswith("Tests:")]
    if not lines:
        return None
    if len(lines) > 1:
        raise ValueError(f"the message has {len(lines)} Tests: lines; it takes one")
    match = _LINE.match(lines[0])
    if match is None:
        raise ValueError(f"{lines[0]!r} is not in the form 'Tests: Python <n>, vitest <n>, Playwright <n>' (each 0, +N or -N)")
    return {suite: int(match[suite]) for suite in SUITES}


def line_for(delta: Mapping[Suite, int | None]) -> str:
    """The ``Tests:`` line that states ``delta`` (``?`` for a suite that could not be counted)."""

    def number(n: int | None) -> str:
        return "?" if n is None else f"{n:+d}" if n else "0"

    return "Tests: " + ", ".join(f"{suite} {number(delta[suite])}" for suite in SUITES)


def judge(message: str, delta: Mapping[Suite, int | None], touched: bool) -> str | None:
    """Why the message misstates ``delta`` (``touched``: the diff changes a test file), or None when it is right; a suite
    that could not be counted (None) takes the number the line states."""
    try:
        numbers = stated(message)
    except ValueError as error:
        return f"{error}; this commit's is: {line_for(delta)}"
    if numbers is None:
        return f"the commit changes test files and states no Tests: line; add: {line_for(delta)}" if touched else None
    if any(delta[suite] is not None and numbers[suite] != delta[suite] for suite in SUITES):
        return f"the Tests: line states {line_for(numbers).removeprefix('Tests: ')}; the staged diff makes it: {line_for(delta)}"
    return None


#: What a side's tree holds for pytest to collect its test files against: the Python planes, the scripts, the root conftest and the
#: settings, beside the top folder of each test file collected.
_TREE_ROOTS: Final = ("packages", "services", "tests", "scripts", "examples", "conftest.py", "pyproject.toml")


def _export(root: Path, base: str | None, paths: list[str], into: Path) -> None:
    """Write the tree pytest collects a side in to ``into``: ``base``'s (a commit or tree), or the index's when None.

    Raises:
        CheckError: git could not write it.
    """
    into.mkdir(parents=True)
    wanted = sorted({*_TREE_ROOTS, *(path.split("/", 1)[0] for path in paths)})
    if base is None:
        listed = _git(root, "ls-files", "-z", "--cached", "--", *wanted)
        written = subprocess.run(  # noqa: S603 - git, a literal subcommand and the paths git listed
            [shutil.which("git") or "git", "-C", str(root), "checkout-index", "-z", "--stdin", f"--prefix={into}/"],
            input=listed.stdout,
            capture_output=True,
            text=True,
            check=False,
        )
    else:
        present = set(_git(root, "ls-tree", "--name-only", base).stdout.splitlines())
        names = [name for name in wanted if name in present]
        if not names:
            return
        archive = subprocess.run(  # noqa: S603 - git and a literal subcommand
            [shutil.which("git") or "git", "-C", str(root), "archive", "--format=tar", base, "--", *names], capture_output=True, check=False
        )
        if archive.returncode != 0:
            raise CheckError(f"git archive {base} failed: {archive.stderr.decode(errors='replace').strip()}")
        written = subprocess.run(  # noqa: S603 - tar reading git's own archive
            [shutil.which("tar") or "tar", "-x", "-C", str(into)], input=archive.stdout, capture_output=True, check=False
        )
    if written.returncode != 0:
        raise CheckError(f"the {'index' if base is None else base} tree could not be written: {written.stderr!s}")


def collected(tree: Path, paths: list[str]) -> dict[str, int] | str:
    """How many tests pytest collects from each of ``paths`` in ``tree`` (one side's own tree, so each test file imports
    that side's modules), with that tree's settings and root conftest; or why it could not collect them."""
    if not paths:
        return {}
    plugin = ["-p", "conftest"] if (tree / "conftest.py").is_file() else []
    config = ["-c", str(tree / "pyproject.toml")] if (tree / "pyproject.toml").is_file() else []
    sources = [str(src) for plane in ("packages", "services") for src in sorted((tree / plane).glob("*/src"))]
    env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(tree), *sources])}
    env.pop("VIRTUAL_ENV", None)
    done = subprocess.run(  # noqa: S603 - this interpreter's pytest over a tree this run wrote
        [sys.executable, "-m", "pytest", "--collect-only", "-q", "-p", "no:cacheprovider", *config, "--rootdir", str(tree), *plugin, *paths],
        cwd=tree,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if done.returncode not in (0, 5):
        errors = [line for line in done.stdout.splitlines() if line.startswith(("E ", "ERROR "))]
        return "\n".join(errors[-12:]) or done.stderr[-2000:] or f"pytest exited {done.returncode}"
    counts = dict.fromkeys(paths, 0)
    for line in done.stdout.splitlines():
        path = line.split("::", 1)[0]
        if "::" in line and path in counts:
            counts[path] += 1
    return counts


def _git(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    git = shutil.which("git") or "git"
    return subprocess.run([git, "-C", str(root), *args], capture_output=True, text=True, check=False)  # noqa: S603 - git and a literal subcommand


def _show(root: Path, spec: str) -> str | None:
    shown = _git(root, "show", spec)
    return shown.stdout if shown.returncode == 0 else None


def _amending() -> bool:
    """Whether a ``git commit --amend`` started this hook: read from the process's ancestors where the system shows them
    (``/proc``), so an amend is judged against the commit it replaces' parent."""
    pid = os.getppid()
    for _ in range(8):
        try:
            argv = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
            status = Path(f"/proc/{pid}/status").read_text(encoding="utf-8")
        except OSError:
            return False
        if b"commit" in argv and b"--amend" in argv:
            return True
        parent = re.search(r"^PPid:\s*(\d+)", status, re.MULTILINE)
        if parent is None or int(parent[1]) <= 1:
            return False
        pid = int(parent[1])
    return False


def delta(root: Path, base: str) -> tuple[dict[Suite, int | None], dict[str, tuple[int, int]], list[str]]:
    """The staged diff's net change in tests per suite against ``base`` (None for a suite that could not be counted), each
    counted test file's (before, after), and why a side could not be counted.

    Raises:
        CheckError: The diff could not be read, or a side's tree could not be written.
    """
    diff = _git(root, "diff", "--cached", "--name-only", "--no-renames", "-z", base)
    if diff.returncode != 0:
        raise CheckError(f"git diff --cached failed: {diff.stderr.strip()}")
    files = {path: suite for path in diff.stdout.split("\0") if path and (suite := suite_of(path)) is not None}
    texts = {path: (_show(root, f"{base}:{path}"), _show(root, f":{path}")) for path in files}
    python: dict[str, dict[str, int] | str] = {}
    with tempfile.TemporaryDirectory(prefix="test-delta-") as tmp:
        for index, (side, tree_of) in enumerate((("before", base), ("after", None))):
            paths = [path for path, suite in files.items() if suite == "Python" and texts[path][index] is not None]
            if not paths:
                python[side] = {}
                continue
            tree = Path(tmp) / side
            _export(root, tree_of, paths, tree)
            python[side] = collected(tree, paths)
    problems = [f"the {side} side's Python tests could not be collected:\n{why}" for side, why in python.items() if isinstance(why, str)]
    per_file: dict[str, tuple[int, int]] = {}
    for path, suite in files.items():
        before, after = texts[path]
        if suite != "Python":
            per_file[path] = (declared(suite, before or ""), declared(suite, after or ""))
        elif isinstance(counted_before := python["before"], dict) and isinstance(counted_after := python["after"], dict):
            per_file[path] = (counted_before.get(path, 0), counted_after.get(path, 0))
    totals: dict[Suite, int | None] = dict.fromkeys(SUITES, 0)
    for path, (before_n, after_n) in per_file.items():
        totals[files[path]] = (totals[files[path]] or 0) + after_n - before_n
    if problems:
        totals["Python"] = None
    return totals, per_file, problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("message", type=Path, help="the commit message file git hands the commit-msg hook")
    parser.add_argument("--root", type=Path, default=Path.cwd(), help="the repository (default: the working directory)")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    if _git(root, "rev-parse", "-q", "--verify", "MERGE_HEAD").returncode == 0:
        return 0
    head = "HEAD~1" if _amending() and _git(root, "rev-parse", "-q", "--verify", "HEAD~1").returncode == 0 else "HEAD"
    if _git(root, "rev-parse", "-q", "--verify", head).returncode != 0:
        head = _git(root, "hash-object", "-t", "tree", "/dev/null").stdout.strip()
    message = "\n".join(line for line in args.message.read_text(encoding="utf-8").splitlines() if not line.startswith("#"))
    try:
        totals, per_file, problems = delta(root, head)
    except CheckError as error:
        print(f"test-delta: {error}", file=sys.stderr)
        return 2
    for problem in problems:
        print(f"test-delta: {problem}\ntest-delta: the Python number is taken as stated.", file=sys.stderr)
    wrong = judge(message, totals, touched=bool(per_file) or bool(problems))
    if wrong is None:
        return 0
    print(f"test-delta: {wrong}", file=sys.stderr)
    for path, (before, after) in sorted(per_file.items()):
        if before != after:
            print(f"  {path}: {before} -> {after}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
