"""The item the annotator's model tests ask about, and what the running stand-in endpoint was sent: shared by the assist
and judge tests through the fixtures of `services/annotator/tests/conftest.py` (`endpoint`, `asks`, `client_for`)."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Protocol, cast
from uuid import uuid4

import pyarrow as pa
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel

from annotator.projects.issued import IssuedProposal
from annotator.projects.models import MODEL_SOURCE, Shape
from annotator.projects.ontology import LabelClass


SOURCE = "scans"
DATASET = f"{SOURCE}~acme$proj1"
DOC = "a" * 16
UNIT = f"{DOC}/0/19"
QUERY = {"project": "p1", "dataset": DATASET}
WORK = {"project": "p1", "task": "t1", "dataset": DATASET}
#: The unit's frame: what a model is sent, byte for byte.
PICTURE = b"\x89PNG\r\n\x1a\n-a-picture"
#: The model a dataset built with `vectors` says made its embeddings.
EMBEDDER = "stand-in-embedder"


class StandIn(BaseModel):
    """The running stand-in endpoint: its address, and every call it was sent since a test last took it."""

    url: str
    asks: list[dict[str, object]]


class Build(Protocol):
    """Builds the client of an annotator whose project p1 holds task t1 (`client_for`)."""

    def __call__(
        self,
        endpoint: str | None,
        *,
        timeout: float = 30.0,
        tools: Sequence[str] = ("bbox", "polygon"),
        presents: str = "the-annotators-own-token",
        picture: bytes = PICTURE,
        judge: str = "",
        tools_of: dict[str, Sequence[str]] | None = None,
        more_docs: Sequence[str] = (),
        vectors: Mapping[str, Sequence[float]] | None = None,
        confidences: Mapping[str, float] | None = None,
        scored_by: str = "",
        searchable: bool = False,
        default_dataset: bool = False,
        vectors_apart: bool = False,
        named_by: pa.DataType | None = None,
        classes: Sequence[LabelClass] | None = None,
        still: bool = False,
    ) -> TestClient: ...


def issued(*shapes: Shape, answer: str = "answer") -> list[IssuedProposal]:
    """``shapes``, a model's proposals, as the assist door records them when the model answers them on an item
    (`AnnotatorStore.issue_proposals`): what a save may then bring as the model's rows, under their ids."""
    return [
        IssuedProposal(
            proposal_id=s.shape_id,
            answer_id=answer,
            model=(s.source or "").removeprefix(MODEL_SOURCE),
            version=s.model_version or "",
            score=s.confidence or 0.0,
            shape_type=s.shape_type,
            label=s.label or "",
            text=s.text or "",
            x=s.x or 0.0,
            y=s.y or 0.0,
            width=s.width or 0.0,
            height=s.height or 0.0,
            polygon=s.polygon,
        )
        for s in shapes
    ]


def issue(client: TestClient, task_id: str, *rows: Shape | Mapping[str, object], answer: str | None = None) -> None:
    """Record ``rows`` (shapes, or the save door's rows) as proposals a model answered on ``task_id``, through the running
    app's store, as the assist door does: each call one answer, unless ``answer`` names it."""
    app, portal = cast("FastAPI", client.app), client.portal
    assert portal is not None, "the client is not running the app"
    fields = set(Shape.model_fields)
    shapes = [r if isinstance(r, Shape) else Shape.model_validate({k: v for k, v in r.items() if k in fields} | {"shape_id": r["id"]}) for r in rows]
    portal.call(app.state.store.issue_proposals, task_id, issued(*shapes, answer=answer or uuid4().hex))
