"""The commit-msg check (`scripts/test_delta.py`) on a real git repository with the check installed as its commit-msg
hook: a commit's ``Tests:`` line is held to the tests its staged diff adds and removes, pytest's collection for Python
and the declarations for vitest and Playwright; and the declaration rule's distinct cases."""

from __future__ import annotations

import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

from scripts.test_delta import declared


SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "test_delta.py"

PYTHON_BEFORE = """
def test_one() -> None:
    pass


def test_two() -> None:
    pass
"""
#: One test removed, one parametrized over three cases added: two more collected.
PYTHON_AFTER = """
import pytest


def test_one() -> None:
    pass


@pytest.mark.parametrize("n", [1, 2, 3])
def test_each(n: int) -> None:
    pass
"""
VITEST_AFTER = """
describe('a thing', () => {
	it('does one', () => {});
	it.each([1, 2])('does %s', () => {});
});
"""
PLAYWRIGHT_AFTER = """
test.describe('a page', () => {
	test('opens', async () => {});
});
"""


def _git(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=False)


def _write(root: Path, files: dict[str, str]) -> None:
    for path, text in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(textwrap.dedent(text), encoding="utf-8")
    assert _git(root, "add", "--all").returncode == 0


def _commit(root: Path, message: str, *flags: str) -> subprocess.CompletedProcess[str]:
    return _git(root, "commit", "--quiet", *flags, "-m", message)


@pytest.fixture
def repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A repository with pytest's settings, one Python test file of two tests, and the check as its commit-msg hook."""
    config = tmp_path / "gitconfig"
    config.write_text("[user]\n\tname = test\n\temail = test@example.invalid\n", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    root = tmp_path / "repo"
    root.mkdir()
    assert _git(root, "init", "--quiet").returncode == 0
    hook = root / ".git" / "hooks" / "commit-msg"
    hook.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{SCRIPT}" "$1" --root "{root}"\n', encoding="utf-8")
    hook.chmod(0o755)
    _write(root, {"pyproject.toml": '[tool.pytest.ini_options]\naddopts = "--import-mode=importlib"\n', "tests/test_thing.py": PYTHON_BEFORE})
    assert _commit(root, "test: two tests\n\nTests: Python +2, vitest 0, Playwright 0").returncode == 0
    return root


@pytest.mark.parametrize(
    ("message", "refusal"),
    [
        pytest.param("Tests: Python +2, vitest +2, Playwright +1 (each case of each).", None, id="right"),
        pytest.param("Tests: Python +1, vitest +2, Playwright +1.", "the staged diff makes it: Tests: Python +2, vitest +2, Playwright +1", id="wrong"),
        pytest.param("", "states no Tests: line; add: Tests: Python +2, vitest +2, Playwright +1", id="missing"),
        pytest.param("Tests: +5", "is not in the form", id="malformed"),
        pytest.param("Tests: Python +2, vitest +2, Playwright +1\nTests: Python +2, vitest +2, Playwright +1", "has 2 Tests: lines", id="twice"),
    ],
)
def test_a_commit_is_refused_unless_its_tests_line_is_what_its_staged_diff_adds_and_removes(repo: Path, message: str, refusal: str | None) -> None:
    _write(repo, {"tests/test_thing.py": PYTHON_AFTER, "frontend/app/src/thing.test.ts": VITEST_AFTER, "frontend/app/e2e/page.spec.ts": PLAYWRIGHT_AFTER})

    done = _commit(repo, f"feat: more tests\n\n{message}")

    assert (done.returncode == 0, refusal is None or refusal in done.stderr) == (refusal is None, True), done.stderr


def test_a_commit_touching_no_test_needs_no_line_and_an_amend_is_judged_against_the_parent_of_the_commit_it_replaces(repo: Path) -> None:
    _write(repo, {"README.md": "words\n"})
    untested = _commit(repo, "docs: a readme")
    zeros = _commit(repo, "docs: nothing\n\nTests: Python 0, vitest 0, Playwright 0", "--allow-empty")
    _write(repo, {"tests/test_thing.py": PYTHON_AFTER})
    added = _commit(repo, "test: more\n\nTests: Python +2, vitest 0, Playwright 0")
    amended = _commit(repo, "test: more, reworded\n\nTests: Python +2, vitest 0, Playwright 0", "--amend")
    amended_wrongly = _commit(repo, "test: more, reworded\n\nTests: Python 0, vitest 0, Playwright 0", "--amend")

    assert [c.returncode for c in (untested, zeros, added, amended)] == [0, 0, 0, 0], [c.stderr for c in (untested, zeros, added, amended)]
    assert amended_wrongly.returncode != 0
    assert "Tests: Python +2, vitest 0, Playwright 0" in amended_wrongly.stderr


def test_a_symbol_the_commit_renames_is_imported_on_each_side_from_that_sides_own_tree(repo: Path) -> None:
    _write(
        repo,
        {
            "tests/helpers.py": "def old_name() -> int:\n    return 1\n",
            "tests/test_helped.py": "from tests.helpers import old_name\n\n\ndef test_old() -> None:\n    assert old_name() == 1\n",
        },
    )
    assert _commit(repo, "test: a helper\n\nTests: Python +1, vitest 0, Playwright 0").returncode == 0
    renamed = "from tests.helpers import new_name\n\n\ndef test_new() -> None:\n    assert new_name() == 1\n\n\ndef test_again() -> None:\n    assert new_name() == 1\n"
    _write(repo, {"tests/helpers.py": "def new_name() -> int:\n    return 1\n", "tests/test_helped.py": renamed})

    wrong = _commit(repo, "refactor: rename the helper\n\nTests: Python 0, vitest 0, Playwright 0")
    done = _commit(repo, "refactor: rename the helper\n\nTests: Python +1, vitest 0, Playwright 0")

    assert (done.returncode, done.stderr) == (0, "")
    assert "the staged diff makes it: Tests: Python +1, vitest 0, Playwright 0" in wrong.stderr


@pytest.mark.parametrize(
    ("suite", "text", "count"),
    [
        pytest.param("vitest", "it('a', f); test(`b ${x}`, f); it.skip('c', f); test.concurrent.only(\"d\", f);", 4, id="vitest-titled-calls"),
        pytest.param("vitest", "it.each([1, 2])('a %s', f); test.each<[number]>([[1]])('b', f); it.skip.each`x`('c', f);", 3, id="vitest-each-is-one"),
        pytest.param("vitest", "describe('a', f); beforeEach(f); it(name, f); vi.test('x'); afterAll(f);", 0, id="vitest-not-tests"),
        pytest.param(
            "vitest",
            "// it('gone', f);\n/** it('named in prose') */\nconst glob = '**/api/*'; it('kept', f);\nit('also kept', f); // */",
            2,
            id="vitest-comments",
        ),
        pytest.param("Playwright", "test('a', f);\ntest(\n\t'b',\n\tf,\n);\ntest.fixme('c', f); test.slow(`d`, f);", 4, id="playwright-titled-calls"),
        pytest.param(
            "Playwright",
            "test.describe('a', f); test.beforeEach(f); await test.step('s', f); test.skip(cond, 'why'); test.use({}); base.test('x')",
            0,
            id="playwright-not-tests",
        ),
    ],
)
def test_a_vitest_or_playwright_test_is_a_titled_declaration(suite: str, text: str, count: int) -> None:
    assert declared("vitest" if suite == "vitest" else "Playwright", text) == count
