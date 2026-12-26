"""The forbidden-names check (`scripts/forbidden_names.py`) on a real git repository: what it reads, what it skips, and
the allow-list's rules. The names are assembled from the check's own parts, so this file holds neither."""

from __future__ import annotations

import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

from scripts.forbidden_names import ALLOW_FILE, HEAD, OLD, TAIL


NAME = f"{HEAD.capitalize()}{TAIL}et"
SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "forbidden_names.py"


def _check(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, str(SCRIPT), "--root", str(root)], capture_output=True, text=True, check=False)


def _git(root: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=True)


@pytest.fixture
def repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A repository holding an empty allow-list, a clean tracked file and an ignored folder."""
    config = tmp_path / "gitconfig"
    config.write_text("[user]\n\tname = test\n\temail = test@example.invalid\n", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    root = tmp_path / "repo"
    (root / "scripts").mkdir(parents=True)
    (root / ALLOW_FILE).write_text("# nothing allowed\n", encoding="utf-8")
    (root / ".gitignore").write_text("ignored/\n", encoding="utf-8")
    (root / "README.md").write_text("clean\n", encoding="utf-8")
    _git(root, "init", "--quiet")
    _git(root, "add", ".")
    _git(root, "commit", "--quiet", "-m", "start")
    return root


def _tracked(root: Path, path: str, data: bytes) -> None:
    (root / path).write_bytes(data)
    _git(root, "add", path)


def _link(root: Path, path: str, target: str) -> None:
    (root / path).symlink_to(target)


@pytest.mark.parametrize(
    ("place", "finding"),
    [
        pytest.param(lambda r: _tracked(r, "notes.md", f"made at {NAME}\n".encode()), "notes.md:1:", id="tracked"),
        pytest.param(lambda r: (r / "draft.md").write_text(f"\n\nby {NAME.upper()}\n", encoding="utf-8"), "draft.md:3:", id="untracked"),
        pytest.param(lambda r: (r / "blob.bin").write_bytes(b"\x00\xff\xfe" + NAME.encode() + b"\x00"), "blob.bin:1:", id="binary"),
        pytest.param(lambda r: (r / "wrapped.md").write_text(f"{HEAD}\n{TAIL}\n", encoding="utf-8"), "wrapped.md:1:", id="across-a-line-break"),
        pytest.param(lambda r: _link(r, "elsewhere", f"/srv/{NAME}/x"), "elsewhere:1:", id="a-link's-target"),
        pytest.param(lambda r: (r / f"{HEAD}-{TAIL}.txt").write_text("clean\n", encoding="utf-8"), "in the file's path", id="path"),
    ],
)
def test_a_name_anywhere_git_lists_fails_the_check(repo: Path, place: Callable[[Path], object], finding: str) -> None:
    place(repo)

    run = _check(repo)

    assert run.returncode == 1
    assert finding in run.stderr


@pytest.mark.parametrize(
    "text",
    [
        pytest.param(f"headers = {{'x-{OLD}-job': job}}", id="a-header"),
        pytest.param(f'schema["{OLD}.uuid"]', id="a-key"),
        pytest.param(f"export {OLD.upper()}_CONTRACT_SOURCE=x", id="a-setting"),
        pytest.param(f"class {OLD.capitalize()}Source:", id="a-class"),
        pytest.param(f"The{OLD.capitalize()} {OLD}ContractSource", id="in-camel-case"),
        pytest.param(f"a table in {OLD}.", id="a-word-in-a-sentence"),
    ],
)
def test_the_lakehouses_old_name_fails_the_check(repo: Path, text: str) -> None:
    _tracked(repo, "client.txt", f"clean\n{text}\n".encode())

    run = _check(repo)

    assert run.returncode == 1
    assert "client.txt:2:" in run.stderr


def test_a_word_that_only_holds_the_old_names_letters_passes(repo: Path) -> None:
    _tracked(repo, "app.ts", f"renewO{OLD[0]}{OLD[1:].capitalize()}(); // {OLD}et a{OLD}\n".encode())

    run = _check(repo)

    assert run.returncode == 0, run.stderr


def test_a_file_gitignore_excludes_is_not_read(repo: Path) -> None:
    (repo / "ignored").mkdir()
    (repo / "ignored" / "cache.txt").write_text(NAME, encoding="utf-8")

    run = _check(repo)

    assert run.returncode == 0, run.stderr
    assert "0 matches exempted" in run.stdout


def test_an_allowed_text_is_exempt_and_counted(repo: Path) -> None:
    _tracked(repo, "pin.json", f'{{"ui": "github:{NAME}/ui#{"a" * 40}"}}\n'.encode())
    (repo / ALLOW_FILE).write_text("pin.json\tgithub:[\\w.-]+/ui#[0-9a-f]{40}\n", encoding="utf-8")

    run = _check(repo)

    assert run.returncode == 0, run.stderr
    assert "1 matches exempted" in run.stdout


def test_another_mention_in_an_allow_listed_file_fails(repo: Path) -> None:
    _tracked(repo, "pin.json", f'{{"ui": "github:{NAME}/ui#{"a" * 40}", "by": "{NAME}"}}\n'.encode())
    (repo / ALLOW_FILE).write_text("pin.json\tgithub:[\\w.-]+/ui#[0-9a-f]{40}\n", encoding="utf-8")

    run = _check(repo)

    assert run.returncode == 1
    assert "pin.json:1:" in run.stderr


@pytest.mark.parametrize(
    ("allow", "why"),
    [
        pytest.param("gone.json\tgithub:x\n", "names paths git does not list: gone.json", id="an-unknown-path"),
        pytest.param("README.md\n", "an entry is `<path><TAB><regex>`", id="an-entry-with-no-regex"),
        pytest.param(None, "is missing", id="no-allow-list"),
    ],
)
def test_an_allow_list_that_cannot_be_applied_fails_before_judging(repo: Path, allow: str | None, why: str) -> None:
    if allow is None:
        (repo / ALLOW_FILE).unlink()
    else:
        (repo / ALLOW_FILE).write_text(allow, encoding="utf-8")

    run = _check(repo)

    assert run.returncode == 2
    assert why in run.stderr
