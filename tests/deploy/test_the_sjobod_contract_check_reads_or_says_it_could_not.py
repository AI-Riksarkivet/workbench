"""The Sjöbod contract check (`scripts/sjobod_contract.py`) never reports a contract it could not read as a changed door.

A door that changed is exit 1 and means the workbench must change; a contract that could not be read is exit 2 and means
nothing about the workbench. These pin the two ways a read contract can still not be one: a document whose reference
names nothing in it, and an image that names no Sjöbod commit to read the prose files at.

Where Sjöbod's repository is, git does not say: a checkout names it in `SJOBOD_CONTRACT_SOURCE`, a local checkout or a git
URL, both read through the real git here (the URL as `file://`, fetched as a remote is).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from scripts.sjobod_contract import ROOT, SOURCE_SETTING, Contract, ContractUnreadableError, UsedDoor, UsedDoors, check, commit_of, sjobod_repository


def test_a_document_whose_reference_names_nothing_in_it_is_unreadable_not_a_changed_door() -> None:
    door: dict[str, object] = {"get": {"responses": {"200": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/Listing"}}}}}}}
    vendored: dict[str, object] = {"paths": {"/v1/namespace/{id}/list": door}, "components": {"schemas": {"Listing": {"type": "object"}}}}
    dangling = json.loads(json.dumps(vendored))
    del dangling["components"]["schemas"]["Listing"]
    used = UsedDoors(doors=[UsedDoor(method="get", path="/v1/namespace/{id}/list", by="the test")], terms=[])

    def contract(openapi: dict[str, object]) -> Contract:
        return Contract(where="here", commit="c", openapi=openapi, prose={"COMMIT-EVENTS.md": "", "WRITE-GOVERNANCE.md": ""})

    with pytest.raises(ContractUnreadableError, match="#/components/schemas/Listing"):
        check(contract(vendored), contract(dangling), used)


@pytest.mark.parametrize(
    ("image", "commit"),
    [
        pytest.param("localhost:5000/lance-rest-catalog:2bedfbaac", "2bedfbaac", id="tagged-by-its-commit"),
        pytest.param("localhost:5000/lance-rest-catalog@sha256:" + "ab" * 32, None, id="pinned-by-digest"),
        pytest.param("localhost:5000/lance-rest-catalog:latest", None, id="tagged-by-a-name"),
    ],
)
def test_only_an_image_tagged_by_a_commit_names_the_sjobod_commit_it_was_built_from(image: str, commit: str | None) -> None:
    assert commit_of(image) == commit


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True).stdout.strip()


def _commit(repo: Path, text: str) -> str:
    (repo / "docs").mkdir(exist_ok=True)
    (repo / "docs" / "COMMIT-EVENTS.md").write_text(text, encoding="utf-8")
    _git(repo, "add", "docs")
    _git(repo, "commit", "--quiet", "-m", text)
    return _git(repo, "rev-parse", "HEAD")


@pytest.fixture
def sjobod_checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A Sjöbod stand-in: one commit on `main`, served to a fetch with a filter and by object id, as a forge serves it."""
    config = tmp_path / "gitconfig"
    config.write_text("[user]\n\tname = test\n\temail = test@example.invalid\n", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    repo = tmp_path / "sjobod"
    repo.mkdir()
    _git(repo, "init", "--quiet", "--initial-branch=main")
    _git(repo, "config", "uploadpack.allowFilter", "true")
    _git(repo, "config", "uploadpack.allowAnySHA1InWant", "true")
    return repo


def test_with_no_source_named_the_check_fails_naming_the_setting() -> None:
    env = {k: v for k, v in os.environ.items() if k != SOURCE_SETTING}
    run = subprocess.run([sys.executable, "scripts/sjobod_contract.py"], cwd=ROOT, env=env, capture_output=True, text=True, check=False)

    assert run.returncode == 2
    assert f"{SOURCE_SETTING} is not set" in run.stderr
    assert "no switch to skip" in run.stderr


@pytest.mark.parametrize("kind", ["checkout", "url"])
def test_a_source_is_read_at_its_main_and_at_a_short_commit(sjobod_checkout: Path, kind: str) -> None:
    first = _commit(sjobod_checkout, "first")
    second = _commit(sjobod_checkout, "second")
    source = str(sjobod_checkout) if kind == "checkout" else sjobod_checkout.as_uri()

    with sjobod_repository(source) as sjobod:
        assert sjobod.main() == second
        assert sjobod.file(first[:9], "COMMIT-EVENTS.md") == "first"


def test_a_checkout_s_main_is_its_origin_main_as_last_fetched(sjobod_checkout: Path) -> None:
    _commit(sjobod_checkout, "local")
    fetched = _commit(sjobod_checkout, "fetched")
    _git(sjobod_checkout, "update-ref", "refs/remotes/origin/main", fetched)
    _git(sjobod_checkout, "reset", "--quiet", "--hard", "HEAD~1")

    with sjobod_repository(str(sjobod_checkout)) as sjobod:
        assert sjobod.main() == fetched


def test_a_commit_the_source_lacks_is_unreadable_and_says_to_fetch_it(sjobod_checkout: Path) -> None:
    _commit(sjobod_checkout, "only")

    with sjobod_repository(str(sjobod_checkout)) as sjobod, pytest.raises(ContractUnreadableError, match="holds no commit 0123456789; fetch it"):
        sjobod.file("0123456789", "COMMIT-EVENTS.md")


def test_a_commit_off_a_url_s_main_is_unreadable_and_says_only_main_was_fetched(sjobod_checkout: Path) -> None:
    _commit(sjobod_checkout, "on main")
    _git(sjobod_checkout, "checkout", "--quiet", "-b", "side")
    aside = _commit(sjobod_checkout, "aside")

    with sjobod_repository(sjobod_checkout.as_uri()) as sjobod, pytest.raises(ContractUnreadableError, match="the only one fetched"):
        sjobod.file(aside[:9], "COMMIT-EVENTS.md")


def _run_with_source(source: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, SOURCE_SETTING: source, "KUBECONFIG": "/nonexistent"}
    return subprocess.run([sys.executable, "scripts/sjobod_contract.py"], cwd=ROOT, env=env, capture_output=True, text=True, check=False)


@pytest.mark.parametrize(
    ("source", "says"),
    [
        pytest.param("{tmp}/nowhere", "no such directory", id="a-path-that-does-not-exist"),
        pytest.param("{tmp}/outer/inner", "not a git repository", id="a-directory-inside-another-repository"),
        pytest.param("file://{tmp}/nowhere.git", "readable without a credential? set SJOBOD_CONTRACT_SOURCE", id="a-url-that-does-not-answer"),
        pytest.param("https://reader:secret@git.example.invalid/sjobod.git", "names a user or a password", id="a-url-with-a-credential"),
        pytest.param("reader@git.example.invalid:sjobod.git", "names a user or a password", id="an-scp-address-with-a-user"),
    ],
)
def test_a_source_that_cannot_be_read_fails_naming_it(tmp_path: Path, source: str, says: str) -> None:
    (tmp_path / "outer" / "inner").mkdir(parents=True)
    _git(tmp_path / "outer", "init", "--quiet")
    named = source.format(tmp=tmp_path)

    run = _run_with_source(named)

    assert run.returncode == 2
    assert says in run.stderr
    assert named in run.stderr or SOURCE_SETTING in run.stderr
