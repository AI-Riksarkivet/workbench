"""A browser is told "unchanged" only of an answer this very code would make: any release of it gives every answer a new tag."""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi.testclient import TestClient

from tests.media_catalog import lakehouse_rest
from viewer.core.config import ViewerSettings
from viewer.main import build_app
from workbench.lancekit import answers
from workbench.lancekit.answers import code_digest


if TYPE_CHECKING:
    from collections.abc import Iterable
    from pathlib import Path

    import pytest


def _package(root: Path, **modules: str) -> Path:
    package = root / "viewer"
    for name, text in modules.items():
        path = package.joinpath(*name.split("__")).with_suffix(".py")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return package


def test_a_change_to_any_module_or_library_that_makes_an_answer_is_another_revision(tmp_path: Path) -> None:
    code = {"main": "ROWS = 1", "services__rows": "KIND = 'number'"}
    libraries = [("pyarrow", "25.0.0"), ("pylance", "15.0.0")]
    released = code_digest([_package(tmp_path / "released", **code)], libraries)

    replica = _package(tmp_path / "replica", **code)
    (replica / "main.cpython-313.pyc").write_bytes(b"compiled")
    assert code_digest([replica], reversed(libraries)) == released

    others = [
        code_digest([_package(tmp_path / "changed", **code | {"services__rows": "KIND = 'decimal'"})], libraries),
        code_digest([_package(tmp_path / "moved", main=code["main"], rows=code["services__rows"])], libraries),
        code_digest([replica], [("pyarrow", "25.0.0"), ("pylance", "15.0.1")]),
    ]
    assert len({released, *others}) == 4


def test_a_pod_knows_its_codes_revision_before_it_takes_a_request(monkeypatch: pytest.MonkeyPatch) -> None:
    """Worked out by the reads, it was worked out by every one that came before the first had it, for seconds."""
    worked_out: list[str] = []
    of: set[str] = set()

    def counted(packages: Iterable[Path], libraries: Iterable[tuple[str, str]]) -> str:
        packages = list(packages)
        of.update(package.name for package in packages)
        worked_out.append(code_digest(packages, libraries))
        return worked_out[-1]

    monkeypatch.setattr(answers, "code_digest", counted)
    answers.revision.cache_clear()
    settings = ViewerSettings.model_validate(
        {**lakehouse_rest("http://127.0.0.1:1"), "WORKBENCH_OIDC_ENABLED": False, "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": True}
    )

    monkeypatch.setattr("viewer.main.get_viewer_settings", lambda: settings)

    with TestClient(build_app(settings)):
        at_start = list(worked_out)

    assert at_start == [answers.revision()]
    # Every package here that makes an answer: one left out changes with no tag.
    assert of == {"workbench", "lance_atlas", "viewer", "search"}
