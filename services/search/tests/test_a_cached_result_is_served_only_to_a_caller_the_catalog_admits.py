"""Kept hits are served only to a caller whom the catalog admits to the tables they were read from."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pyarrow as pa
import pytest

from search.services.answer_keys import search_key
from search.services.spec import SearchSpec
from tests.media_catalog import lakehouse_rest, write_table
from tests.vending_catalog import VendingCatalog
from workbench.exceptions import ForbiddenError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import Answers, table_bytes
from workbench.lancekit.registry import DatasetRegistry
from workbench.media.config import MediaSettings


_DESCRIPTOR = {"identity": {"key_fields": ["doc_id"]}, "search": {"row_table": "chunks"}}
_ROWS = pa.table({"doc_id": ["a"]}, schema=pa.schema([("doc_id", pa.string())], metadata={b"lance_media.descriptor": json.dumps(_DESCRIPTOR).encode()}))


def test_a_refused_caller_is_not_served_what_another_caller_cached(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # Already expired, so no open is reused and every request asks the catalog again.
    expired = {"expires_at_millis": str(int(time.time() * 1000))}
    catalog = VendingCatalog(write_table(tmp_path, ["wh", "ns", "chunks"], _ROWS).uri, {"caller-a": expired, "caller-b": expired})
    settings = MediaSettings.model_validate({**lakehouse_rest(catalog.url)})
    registry = DatasetRegistry(settings)
    as_a, as_b = (registry.get("lake~wh$ns", LakehouseCaller(subject=f"keycloak~{t}", token=lambda t=t: t)) for t in ("caller-a", "caller-b"))
    answers = Answers(1 << 20)
    spec = SearchSpec.model_validate({"q": "cat"})
    warmed = answers.get_or_build(search_key(settings, as_a, spec, None, None), lambda: pa.table({"doc_id": ["a"]}), table_bytes)
    catalog.answers["caller-b"] = "refuse"

    with pytest.raises(ForbiddenError):
        search_key(settings, as_b, spec, None, None)

    catalog.close()
    assert warmed.num_rows == 1
    assert answers.size > 0
