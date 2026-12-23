"""A browser is told "unchanged" only of an answer this very code would make: any release of it gives every answer a new tag."""

from __future__ import annotations

from typing import TYPE_CHECKING

from workbench.lancekit.answers import code_digest


if TYPE_CHECKING:
    from pathlib import Path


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
