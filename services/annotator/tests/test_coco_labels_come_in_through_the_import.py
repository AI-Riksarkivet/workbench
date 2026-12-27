"""`scripts/coco_to_annotations.py` writes what the import door takes: COCO's boxes and outlines become a claimed item's draft."""

import json
from pathlib import Path

from fastapi.testclient import TestClient

from scripts.coco_to_annotations import main
from tests.annotator_state import stored_work


def test_an_images_coco_annotations_are_that_items_draft_once_converted_and_imported(work_client: TestClient, tmp_path: Path) -> None:
    source, converted = tmp_path / "instances.json", tmp_path / "labels.arrow"
    ring = [1.0, 1.0, 9.0, 1.0, 9.0, 7.0]
    source.write_text(
        json.dumps(
            {
                "categories": [{"id": 7, "name": "seal"}],
                "annotations": [
                    {"id": 1, "image_id": 42, "category_id": 7, "bbox": [1, 2, 3, 4]},
                    {"id": 2, "image_id": 42, "category_id": 7, "bbox": [1, 1, 8, 6], "segmentation": [ring]},
                    {"id": 3, "image_id": 43, "category_id": 7, "bbox": [0, 0, 1, 1]},
                ],
            }
        )
    )

    assert main([str(source), "--image", "42", "-o", str(converted)]) == 0
    answer = work_client.post("/tasks/t1/import", content=converted.read_bytes(), headers={"content-type": "application/vnd.apache.arrow.stream"})

    assert answer.status_code == 200, answer.text
    drawn = {s["shape_id"]: s for s in stored_work(work_client, "t1")["shapes"]}
    assert {key: (s["shape_type"], s["label"]) for key, s in drawn.items()} == {"coco-1": ("bbox", "seal"), "coco-2": ("polygon", "seal")}
    assert [drawn["coco-1"][side] for side in ("x", "y", "width", "height")] == [1, 2, 3, 4]
    assert drawn["coco-2"]["polygon"] == ring
