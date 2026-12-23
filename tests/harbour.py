"""A harbour's letters as a dataset with a graph, for the suites that read one: people and places, each numbered from 1 so
the two hold equal keys, the voyages between them in one table, who each person serves in the people's own table, and the
letters, which are the dataset's items, naming people. Its columns carry spaces and quotes, as a writer's may."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pyarrow as pa

from tests.media_catalog import lake, write_table


TABLES = {
    "people": pa.table({"no": [1, 2, 3], "full name": ["Ada", "Bo", "Cid"], "it's": ["CAPTAIN", "SAILOR", None], "serves": [None, 1, 1]}),
    "places": pa.table({"no": [1, 2], "called": ["Hamnen", "Tinget"]}),
    "voyages": pa.table({"who": [1, 1, 1, 2, 9], "to where": [1, 1, 1, 2, 1], "went": ["well", "", "badly", "", "nowhere"]}),
    "letters": pa.table(
        {"volume": ["v1", "v1", "v2"], "letter": ["a", "b", "c"], "text": ["Ada sails.", "Ada and Bo.", "Nobody."], "x": [0.0, 1.0, 2.0], "y": [0.0, 1.0, 2.0]}
    ),
    "named in": pa.table({"person": [1, 1, 2], "in": ["a", "b", "b"]}),
}
GRAPH: dict[str, Any] = {
    "nodes": [
        {"label": "Person", "table": "people", "key": "no", "name": "full name", "type": "it's"},
        {"label": "Ort", "table": "places", "key": "no", "name": "called"},
        {"label": "Letter", "table": "letters", "key": "letter", "passage": {"document": "volume", "text": "text"}},
    ],
    "relationships": [
        {"type": "SAILED_TO", "table": "voyages", "source": "Person", "target": "Ort", "source_key": "who", "target_key": "to where", "description": "went"},
        {"type": "SERVES", "table": "people", "source": "Person", "target": "Person", "source_key": "no", "target_key": "serves"},
        {"type": "NAMED_IN", "table": "named in", "source": "Person", "target": "Letter", "source_key": "person", "target_key": "in"},
    ],
}
#: The harbour's description but for its graph.
STAMP: dict[str, Any] = {
    "identity": {"key_fields": ["letter"], "doc_key": "volume"},
    "search": {"row_table": "letters"},
    "display": {"body": "text"},
}
DATASET = lake("wh$harbour")


def write_harbour(
    root: Path,
    graph: Mapping[str, Any] | None = GRAPH,
    *,
    without: tuple[str, ...] = (),
    tables: Mapping[str, pa.Table] | None = None,
    more: Mapping[str, Any] | None = None,
) -> None:
    """The harbour's tables, and those of ``tables`` in their place or beside them, in the directory catalog at ``root``,
    described with ``graph`` and ``more``; none of those named in ``without``."""
    for name, table in {**TABLES, **(tables or {})}.items():
        if name not in without:
            stamp = {**STAMP, **(more or {}), "graph": graph} if name == "letters" and graph else None
            write_table(root, ["wh", "harbour", name], table, descriptor=stamp)
