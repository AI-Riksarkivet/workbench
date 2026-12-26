"""The demo datasets are the reference for what a complete description is: each exists with its writer's stamp (the
local seed) and without (the lakehouse loader writes the same tables unstamped). A person describing an unstamped one,
answering only what the suggestion asks and answering it as the stamp does, ends with the stamp's descriptor in
everything that changes what the app shows; what still differs is a choice the form does not offer, listed here with
its reason.

The four datasets of `scripts/seed_demo_corpus.py`'s ``DATASETS`` are written unstamped, each with its full-text index as
the loader builds it (`scripts/load_demo_lakehouse.py`), into a lance-namespace directory catalog declared as the
lakehouse; the suggestion is read through the real viewer app over HTTP (``GET /api/datasets/{id}/descriptor/suggestion``),
and the answers are built by `workbench.lancekit.declaring.declare`, the function the annotator's ``PUT
/descriptors/{dataset}`` builds a person's descriptor with, then judged against the tables as that door judges it.
"""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DATASETS, DemoDataset
from tests.media_catalog import lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.lancekit.declaring import declare, differing
from workbench.lancekit.descriptor import Declared, fit_descriptor
from workbench.lancekit.graph_contract import read_in
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.suggestion import Answers, AnswerValue, ChoiceState, DescriptorSuggestion


#: What a described demo dataset still differs from its stamp in, by dataset and path, with why: each a choice the form
#: does not offer, which only a person could make.
NOT_OFFERED: dict[str, dict[str, str]] = {
    "corpus": {
        # The suggestion finds the space by its columns (`atlas_x`, `atlas_y`, `atlas_cluster`) and names it by their stem;
        # the stamp's name for it ("text"), what it calls a topic and the other columns it colours points by are its writer's
        # words, not the tables'.
        "atlas.0.name": "an atlas's name is its writer's word: the suggestion names it by its columns' stem",
        "atlas.0.channels": "which columns an atlas colours its points by is a person's choice the form does not offer, its topics aside",
        "atlas.0.topics.0": "what an atlas calls a topic is its writer's word: one a person names is called as its column is",
    },
}


@pytest.fixture(scope="module")
def demo(tmp_path_factory: pytest.TempPathFactory) -> dict[str, DemoDataset]:
    """The four demo datasets, built once, as their definition gives them."""
    return {name: build() for name, build in DATASETS.items()}


@pytest.fixture(scope="module")
def client(tmp_path_factory: pytest.TempPathFactory, demo: dict[str, DemoDataset]) -> Iterator[TestClient]:
    root = tmp_path_factory.mktemp("lake")
    for name, dataset in demo.items():
        for table, data in dataset.tables.items():
            for namespace, descriptor in ((name, None), (f"{name}_stamped", dataset.declared.model_dump(mode="json"))):
                on_row_table = table == dataset.text_table
                written = write_table(root, ["acme", namespace, table], data, descriptor=descriptor if on_row_table else None)
                if on_row_table:
                    written.create_scalar_index("text", "INVERTED")
    settings = ViewerSettings.model_validate(lakehouse_dir(root))
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


def _stamp_answers(stamp: Declared, tables: dict[str, TableInfo]) -> dict[str, AnswerValue]:
    """What the stamp answers each choice a person could be asked, by the choice's path."""
    display, identity, caps = stamp.display, stamp.identity, stamp.capabilities
    search = stamp.search
    assert search is not None
    row = tables[search.row_table]
    doc = stamp.document
    doc_info = tables[doc.table] if doc is not None else None

    def held(info: TableInfo | None, field: str) -> bool:
        return info is not None and info.column(field) is not None

    topics = [channel.column for space in stamp.atlas if space.table == search.row_table for channel in space.topic_channels()]
    answers: dict[str, AnswerValue] = {
        "search.atlas_topics": [column for column in topics if column is not None],
        "document": None if doc is None else f"{doc.table}.{doc.media_blob}",
        "document.kind": None if doc is None else doc.kind,
        "document.mime": None if doc is None else doc.mime,
        "document.thumbnail": None if doc is None else doc.thumbnail,
        "document.thumbnail_mime": None if doc is None else doc.thumbnail_mime,
        "document.time_base": None if doc is None or doc.time_base is None else [doc.time_base.num, doc.time_base.den],
        "document.title": [f for f in display.title if held(doc_info, f)],
        "document.metadata": [m.model_dump() for m in display.metadata if held(doc_info, m.field)],
        "search": search.row_table,
        "search.fts": None if search.fts is None else search.fts.column,
        "search.filterable": list(search.filterable),
        "search.key_fields": list(identity.key_fields),
        "search.doc_key": identity.doc_key,
        "search.time": None if stamp.time is None else [stamp.time.start, stamp.time.end],
        "search.body": display.body,
        "search.caption": display.caption,
        "search.title": [f for f in display.title if held(row, f)],
        "search.metadata": [m.model_dump() for m in display.metadata if held(row, m.field)],
        "search.alignments": caps["alignments"].partition(".")[2] if "alignments" in caps else None,
        "frames": caps.get("frames"),
        "diarization": caps.get("diarization"),
        "topics": caps.get("topics"),
        "graph": stamp.graph,
    }
    sampling = stamp.sampling
    embeddings = sampling.embeddings if sampling else None
    scores = sampling.scores if sampling else None
    answers["embeddings"] = None if embeddings is None else f"{embeddings.table}.{embeddings.column}"
    if embeddings is not None:
        answers[f"vectors.{embeddings.table}.{embeddings.column}.model"] = embeddings.model
    answers["scores"] = None if scores is None else f"{scores.table}.{scores.column}"
    answers["scores.model"] = None if scores is None else scores.model
    return answers


def _asked_answers(suggestion: DescriptorSuggestion, want: dict[str, AnswerValue]) -> tuple[Answers, list[str]]:
    """The stamp's answers to the choices the suggestion asks, and to those alone, and the choices the stamp answers that
    the suggestion leaves absent (which the form shows as "Nothing fits", whatever a default makes of it): each option a
    choice takes (the document, the row table, the score column) is followed to the choices it brings."""
    answers: Answers = {}
    unoffered: list[str] = []

    def ask(path: str, choice: Any, key: Any = None) -> Any:
        if choice.state is ChoiceState.ABSENT and want.get(path):
            unoffered.append(path)
        if choice.state is ChoiceState.ASKED:
            answers[path] = want.get(path)
            return next((c for c in choice.candidates if key is not None and key(c) == answers[path]), None)
        return choice.value

    document = ask("document", suggestion.document, lambda d: f"{d.table}.{d.media_blob}")
    if document is not None:
        for role in ("kind", "mime", "thumbnail", "thumbnail_mime", "time_base", "title", "metadata"):
            ask(f"document.{role}", getattr(document, role))
    search = ask("search", suggestion.search, lambda s: s.row_table)
    assert search is not None, "the row table is a choice every description makes"
    for role in ("fts", "filterable", "key_fields", "doc_key", "time", "body", "caption", "title", "metadata", "alignments", "atlas_topics"):
        ask(f"search.{role}", getattr(search, role))
    ask("frames", suggestion.frames, lambda f: f"{f.table}.{f.picture}")
    for role in ("diarization", "topics", "embeddings", "graph"):
        ask(role, getattr(suggestion, role))
    for vector in suggestion.vectors:
        ask(f"vectors.{vector.table}.{vector.column}.model", vector.model)
    score = ask("scores", suggestion.scores, lambda s: f"{s.table}.{s.column}")
    if score is not None:
        ask("scores.model", score.model)
    return answers, unoffered


def _differences(stamped: Any, described: Any, path: str = "") -> dict[str, tuple[Any, Any]]:
    """Every leaf where two descriptors' dumps differ, by its dotted path."""
    if isinstance(stamped, dict) and isinstance(described, dict):
        return {k: v for key in stamped.keys() | described.keys() for k, v in _differences(stamped.get(key), described.get(key), f"{path}{key}.").items()}
    if isinstance(stamped, list) and isinstance(described, list) and len(stamped) == len(described):
        return {k: v for i, pair in enumerate(zip(stamped, described, strict=True)) for k, v in _differences(*pair, f"{path}{i}.").items()}
    return {} if stamped == described else {path.removesuffix("."): (stamped, described)}


@pytest.mark.parametrize("name", list(DATASETS))
def test_a_person_answering_what_is_asked_as_the_stamp_does_describes_a_demo_dataset_as_its_stamp(
    client: TestClient, demo: dict[str, DemoDataset], name: str
) -> None:
    dataset = lake(f"acme${name}")
    tables = {t: TableInfo.model_validate(info) for t, info in client.get(f"/api/datasets/{dataset}").json()["tables"].items()}
    response = client.get(f"/api/datasets/{dataset}/descriptor/suggestion")
    assert response.status_code == 200, response.text
    suggestion = DescriptorSuggestion.model_validate(response.json())
    stamp = read_in(demo[name].declared, tables)

    answers, unoffered = _asked_answers(suggestion, _stamp_answers(stamp, tables))
    described = declare(suggestion, answers)

    fitted = fit_descriptor(described, tables)
    assert (fitted.declared, fitted.unusable, fitted.left_out) == (described, {}, {})
    differences = _differences(stamp.model_dump(mode="json"), described.model_dump(mode="json"))
    assert (unoffered, {path: differences[path] for path in differences if path not in NOT_OFFERED.get(name, {})}) == ([], {})
    assert sorted(differences) == sorted(NOT_OFFERED.get(name, {}))


@pytest.mark.parametrize("name", list(DATASETS))
def test_an_override_that_changes_nothing_is_the_demo_datasets_stamp_itself(client: TestClient, demo: dict[str, DemoDataset], name: str) -> None:
    """What a person overrides a stamp from is the whole stamp, what no choice offers with it: only what they change does."""
    dataset = lake(f"acme${name}_stamped")
    suggestion = DescriptorSuggestion.model_validate(client.get(f"/api/datasets/{dataset}/descriptor/suggestion").json())
    stamp = Declared.model_validate(client.get(f"/api/datasets/{dataset}/descriptor").json()["declared"])

    described = declare(suggestion, {}, stamp)

    assert _differences(stamp.model_dump(mode="json"), described.model_dump(mode="json")) == {}
    assert differing(stamp, described) == []
