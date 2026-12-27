"""The synthetic datasets of the scale reading (`scripts/readings/seed_scale_corpus.py`, `make scale-readings`) are written once per
version of the generator and open as the reading reads them: seeded at a tiny size into a lance-namespace directory
catalog, seeded again (nothing written), seeded in another shape (written again), declared as the reading declares its
source, and read back through the real viewer over HTTP, the dataset is listed, opens stamped with its descriptor's
atlas, and the atlas's chunk list and chunks carry every row's point in the last shape's fragments.
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from scripts.readings.seed_scale_corpus import ScaleDataset, seed
from tests.arrow_answer import chunk_rows, meta, read_by_chunks
from tests.openbao import WorkbenchStore
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app


def test_a_scale_dataset_is_written_once_per_shape_and_opens_stamped_with_every_row_on_its_atlas(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    properties = {"root": str(tmp_path / "scale")}
    in_three = {"tiny": ScaleDataset(rows=2500, write_rows=1000)}
    in_five = {"tiny": ScaleDataset(rows=2500, write_rows=500)}

    written = [seed(str(tmp_path), in_three, properties), seed(str(tmp_path), in_three, properties), seed(str(tmp_path), in_five, properties)]

    sources = [{"kind": "namespace", "name": "scale", "impl": "dir", "properties": properties}]
    settings = ViewerSettings.model_validate({"WORKBENCH_SOURCES": sources, **secret_store.viewer(tmp_path)})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as client:
        listed = [d["id"] for source in client.get("/api/datasets").json()["sources"] for d in source["datasets"]]
        opened = client.get("/api/datasets/scale~tiny").json()
        assert (opened["stamped"], sorted(opened["tables"])) == (True, ["chunks", "documents"])
        atlas = client.get("/api/datasets/scale~tiny/descriptor").json()["declared"]["atlas"]
        manifest, chunks = read_by_chunks(client, "/api/atlas/points", {"dataset": "scale~tiny"})

    assert written == [["tiny"], [], ["tiny"]]
    assert listed == ["scale~tiny"]
    assert [(a["name"], a["table"], a["x"], a["y"], a["cluster"]) for a in atlas] == [("text", "chunks", "atlas_x", "atlas_y", "atlas_cluster")]
    assert (meta(manifest, "count"), manifest.num_rows, len(chunk_rows(chunks))) == (2500, 5, 2500)
