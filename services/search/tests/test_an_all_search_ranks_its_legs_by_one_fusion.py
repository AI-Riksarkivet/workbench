"""An ``all`` search fuses its legs by rank, and gives a tie to the hit that the keyword leg put first."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pyarrow as pa
from fastapi.testclient import TestClient

from search.api.dependencies import get_embedder
from search.core.config import SearchSettings
from search.main import create_search_app
from search.services.encoders.base import Deadline
from search.services.fuse import DEFAULT_K
from tests.media_catalog import lakehouse_dir, write_table
from workbench.media.lifespan import make_media_state


_DESCRIPTOR = {
    "identity": {"key_fields": ["doc_id"]},
    "display": {"body": "text"},
    "search": {
        "row_table": "chunks",
        "fts": {"table": "chunks", "column": "text"},
        "vectors": {"semantic": {"table": "chunks", "column": "vec", "dim": 2, "query_encoder": "text"}},
    },
}


class _Encoder:
    """Embeds every query as one unit vector, so the vector leg ranks by the rows' own vectors."""

    def embed_text(self, texts: list[str], *, dim: int, deadline: Deadline) -> np.ndarray:
        return np.array([[1.0, 0.0] for _ in texts], dtype=np.float32)

    def embed_image(self, images: list[bytes], *, dim: int, deadline: Deadline) -> np.ndarray:
        return np.array([[1.0, 0.0] for _ in images], dtype=np.float32)


def test_an_all_search_fuses_its_legs_and_a_tie_goes_to_the_keyword_legs_first(tmp_path: Path) -> None:
    rows = pa.table(
        {
            # By keyword ``zeta`` is first, with the word twice, and ``alpha`` second. By vector ``alpha`` is first and
            # ``zeta`` second. ``other`` is found by vector alone.
            "doc_id": ["zeta", "alpha", "other"],
            "text": ["harbour harbour", "harbour and the long road to the sea", "a cart"],
            "vec": pa.array([[0.6, 0.8], [1.0, 0.0], [-1.0, 0.0]], pa.list_(pa.float32(), 2)),
        }
    )
    ds = write_table(tmp_path, ["wh", "corpus", "chunks"], rows, descriptor=_DESCRIPTOR)
    ds.create_scalar_index("text", index_type="INVERTED")
    settings = SearchSettings.model_validate({**lakehouse_dir(str(tmp_path))})
    app = create_search_app(make_media_state(settings), settings)
    app.dependency_overrides[get_embedder] = lambda: _Encoder

    with TestClient(app) as client:
        response = client.get("/api/search", params={"q": "harbour", "mode": "all", "dataset": "lake~wh$corpus", "n": "3"})

    assert response.status_code == 200, response.text
    hits = pa.ipc.open_stream(response.content).read_all().to_pylist()
    tie = 1.0 / (DEFAULT_K + 1) + 1.0 / (DEFAULT_K + 2)
    assert [(hit["doc_id"], hit["_rrf"]) for hit in hits] == [("zeta", tie), ("alpha", tie), ("other", 1.0 / (DEFAULT_K + 3))]
