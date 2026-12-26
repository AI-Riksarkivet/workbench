"""What the real viewer answers of labels published from the browser suite's own letters and memos.

The suite's mock viewer serves two datasets of its own (`frontend/app/e2e/mock-services.ts`): letters, whose pages a test
may play as a recording or a film, and memos, a corpus of texts. Labels of their items are published here as the annotator
publishes them (`tests.published`), into the stand-in lakehouse, and what the viewer answers of them is recorded beside
its other answers (`tests.derived_recording`): each dataset's publishes, and the labels each holds of the items the suite
opens. So what the browser draws is what a publish wrote and the viewer read.
"""

from __future__ import annotations

import base64
from collections.abc import Mapping, Sequence
from datetime import timedelta
from pathlib import Path
from typing import Any

import pyarrow as pa
from fastapi.testclient import TestClient

from annotator.projects.models import Shape
from annotator.projects.ontology import LabelClass
from tests.media_catalog import lake, lakehouse_rest, write_table
from tests.published import REVIEWED, labelled, project, publish
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.lancekit.keys import unit_key
from workbench.media_time import TimeBase


LETTERS, MEMOS = "acme$letters", "acme$memos"
LETTER = "letter-001"
MEMO = ("memo0", "1")
#: The memo's words as the mock's row holds them.
MEMO_TEXT = "Line 2: the harbour master writes of salt and grain."
#: A sample of the recording and a frame of the film the suite plays the letters as.
SAMPLE, FRAME = TimeBase(num=1, den=8000), TimeBase(num=1, den=25)

_LETTERS_STAMP = {"identity": {"doc_key": "doc_id", "key_fields": ["doc_id", "chunk_id"]}, "search": {"row_table": "chunks"}}
_MEMOS_STAMP = {"identity": {"doc_key": "memo_id", "key_fields": ["memo_id", "line"]}, "search": {"row_table": "memos"}}


def _box(shape_id: str, label: str, x: float, y: float, width: float, height: float, **more: Any) -> Shape:
    return Shape(shape_id=shape_id, shape_type="bbox", x=x, y=y, width=width, height=height, label=label, reviewer="dex~gina", **more)


def _outline(shape_id: str, label: str, points: list[float], **more: Any) -> Shape:
    """A polygon as the canvas writes one: its points, and the box around them."""
    xs, ys = points[::2], points[1::2]
    x, y = min(xs), min(ys)
    return Shape(
        shape_id=shape_id,
        shape_type="polygon",
        polygon=points,
        x=x,
        y=y,
        width=max(xs) - x,
        height=max(ys) - y,
        label=label,
        reviewer="dex~gina",
        **more,
    )


def _on_the_page() -> list[Shape]:
    """A page's: a box with its fields, an outline, a line of text with a span in it, and what the whole page is."""
    return [
        _box("ship", "ship", 20, 20, 60, 40, attributes={"flag": "red"}),
        _outline("crew", "crew", [100, 20, 140, 20, 140, 60, 100, 50]),
        _box("line", "line", 10, 110, 140, 30, text="The ships came into the harbour at dawn."),
        Shape(shape_id="word", shape_type="text", text="ships", parent_id="line", char_start=4, char_end=9, label="ship", reviewer="dex~gina"),
        Shape(shape_id="kind", shape_type="tag", label="logbook", reviewer="dex~gina"),
    ]


def _in_the_recording() -> list[Shape]:
    def region(shape_id: str, label: str, start: float, end: float) -> Shape:
        first, last = int(start * SAMPLE.den), int(end * SAMPLE.den)
        return Shape(shape_id=shape_id, shape_type="segment", label=label, reviewer="dex~gina", time_base=SAMPLE, time_start=first, time_end=last)

    return [region("bell", "bell", 1, 2.5), region("voice", "voice", 3.5, 5)]


def _in_the_film() -> list[Shape]:
    """One object followed from the left of the picture to its right over four seconds, then out of it, and an outline on
    its first frame alone."""

    def at(frame: int, x: float, width: float) -> Shape:
        return _box(f"boat-{frame}", "ship", x, 80, width, width, group="boat", time_start=frame, time_end=frame, time_base=FRAME)

    pinned = _outline("flag", "flag", [20, 20, 60, 20, 60, 50], time_start=0, time_end=0, time_base=FRAME)
    return [at(0, 20, 60), at(100, 220, 60), at(125, 0, 0), pinned]


def _in_the_memo(doc: str, *spans: tuple[str, int, int]) -> list[Shape]:
    words = Shape(shape_id=doc, shape_type="text", text=MEMO_TEXT, source="dataset", reviewer="dex~gina")
    marked = [
        Shape(shape_id=f"{doc}-{start}", shape_type="text", text=MEMO_TEXT[start:end], parent_id=doc, char_start=start, char_end=end, label=label)
        for label, start, end in spans
    ]
    return [words, *marked]


def _publishes(lakehouse: StandInLakehouse) -> None:
    """The letters' five publishes, one of a format no release here reads, and the memos' two, each made on a day
    of its own."""

    def send(
        slug: str,
        table: str,
        key: tuple[str, ...],
        shapes: list[Shape],
        day: int,
        *,
        base: TimeBase | None = None,
        said: dict[str, str] | None = None,
        above: Sequence[LabelClass] = (),
    ):
        placed = {klass.name for klass in above}
        used = dict.fromkeys(shape.label for shape in shapes if shape.label and shape.label not in placed)
        of = project(slug, classes=(*above, *used))
        items = [
            labelled(of, lake(table.rpartition("$")[0]), unit_key(key), shapes, base=base, table=lake(table), dataset_version=lakehouse.table(table).version)
        ]
        publish(lakehouse, of, items, publish_id=f"{day:012d}70008000000000000000", at=REVIEWED + timedelta(days=day), said=said)

    chunks, page = f"{LETTERS}$chunks", (LETTER, "0")
    # The ship stands under a class that only groups, each with a colour of its own.
    vessels = (LabelClass(name="vessel", group=True, colour="#2a7f62"), LabelClass(name="ship", parent="vessel", colour="#2f6fdb"))
    send("harbour-pages", chunks, page, _on_the_page(), 7, above=vessels)
    send("second-look", chunks, page, [_box("again", "ship", 24, 26, 60, 40)], 6)
    send("harbour-calls", chunks, page, _in_the_recording(), 5, base=SAMPLE)
    send("harbour-films", chunks, page, _in_the_film(), 4, base=FRAME)
    send("from-the-future", chunks, page, [_box("later", "ship", 0, 0, 9, 9)], 3, said={"annotation.format_version": "99"})
    memos = f"{MEMOS}$memos"
    send("harbour-words", memos, MEMO, _in_the_memo("memo", ("person", 12, 26), ("cargo", 37, 41)), 2)
    send("other-words", memos, MEMO, _in_the_memo("other", ("person", 8, 26)), 1)


def record_labels(root: Path) -> dict[str, dict[str, Any]]:
    """What the viewer answers of the labels published from the letters and the memos, by :func:`tests.derived_recording.answer_key`'s
    keys, a key's values in their order."""
    from tests.derived_recording import answer_key

    write_table(root, [*LETTERS.split("$"), "chunks"], pa.table({"doc_id": [LETTER, LETTER], "chunk_id": ["0", "1"]}), descriptor=_LETTERS_STAMP)
    write_table(root, [*MEMOS.split("$"), "memos"], pa.table({"memo_id": [MEMO[0]], "line": [MEMO[1]]}), descriptor=_MEMOS_STAMP)
    answers: dict[str, dict[str, Any]] = {}
    with stand_in_lakehouse(root) as lakehouse:
        _publishes(lakehouse)
        with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(lakehouse.url)))) as viewer:

            def ask(path: str, params: Mapping[str, str | list[str]]) -> Any:
                answer = viewer.get(path, params=params)
                assert answer.status_code == 200, f"{path} {params}: {answer.status_code} {answer.text[:300]}"
                body = answer.json() if answer.headers["content-type"].startswith("application/json") else None
                answers[answer_key(path, params)] = {"json": body} if body is not None else {"arrow": base64.b64encode(answer.content).decode()}
                return body

            for table, keys in ((LETTERS, ((LETTER, "0"), (LETTER, "1"))), (MEMOS, (MEMO,))):
                base = f"/api/datasets/{lake(table)}/labels"
                for one in ask(base, {})["publishes"]:
                    if one["undrawn"] is not None:
                        continue
                    named = {"table": one["table"], "version": one["at"]}
                    for key in keys:
                        for document in ({}, {"document": "true"}) if table == LETTERS else ({},):
                            ask(f"{base}/item", {**named, "key": list(key), **document})
                    ask(f"{base}/gone", named)
    return answers
