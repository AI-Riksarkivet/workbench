"""One request is one trace that holds its time in the database, in each table read and in every service asked, and no
word of what was asked.

The viewer, search and the annotator run as their pods do, signed in against a loopback issuer, on the workbench's own
OpenFGA and a real PostgreSQL, over the seeded demo corpus as a source outside the lakehouse, with the model stand-in as
search's model servers. What a service asks for no request (the issuer's keys every minute, a store found at its start) is
no trace at all.
"""

from __future__ import annotations

from collections.abc import Collection, Iterator
from pathlib import Path
from typing import Any

import lance_namespace
import pytest
from fastapi.testclient import TestClient
from opentelemetry.sdk.trace import ReadableSpan

from annotator.core.config import get_annotator_settings
from annotator.model_endpoint.stand_in import create_stand_in
from annotator.projects.models import AnnotationProject, ItemSource, MediaRef, ProjectState, Task, TaskState
from scripts.seed_demo_corpus import DOCUMENTS, seed
from tests.identity import IDP_ID, WORKBENCH_AUDIENCE, Provider
from tests.loopback import listening, served
from tests.media_services import running
from tests.openfga import OpenFgaServer, OpenFgaStore, openfga_binary
from tests.postgres import StateDatabase
from tests.telemetry_sinks import MemorySinks


ADA = f"{IDP_ID}~ada"
#: What taking a connection is named by, where it was a wait.
WAIT = "wait for a database connection"
DOC = str(DOCUMENTS[0]["doc_id"])
#: What a person types, kept out of everything exported: a class, and a page's words.
CLASS, WORDS = "marked-a91c", str(DOCUMENTS[0]["pages"][1])
#: And the name of a dataset there is none of.
MADE_UP = "typed-7c2e"


class _Estate:
    """The corpus and what the services are told of it: ``env`` the settings all share, ``token`` ada's."""

    def __init__(self, dataset: str, root: Path, env: dict[str, object], token: str) -> None:
        self.dataset, self.root, self.env, self.token = dataset, root, env, token
        self.signed_in = {"Authorization": f"Bearer {token}"}

    def never_said(self) -> Collection[str]:
        """What no span and no metric may hold: her token, what she typed, an item's key, and where the tables lie."""
        return (self.token, ADA, CLASS, WORDS[:24], DOC, MADE_UP, str(self.root))


@pytest.fixture
def estate(oidc_provider: Provider, openfga_store: OpenFgaStore, state_database: StateDatabase, tmp_path: Path) -> Iterator[_Estate]:
    root = tmp_path / "corpus-root"
    properties = {"root": str(root)}
    pages = seed(lance_namespace.connect("dir", properties), "demo")[0]
    reader = state_database.reader()
    state_database.migrate(reader=reader)
    openfga_store.write((f"user:{ADA}", "reader", "source:archive"), (f"user:{ADA}", "annotator", "project:p1"))
    with listening() as sock, served(create_stand_in(), sock) as models:
        env: dict[str, object] = {
            "WORKBENCH_SOURCES": [{"kind": "namespace", "name": "archive", "impl": "dir", "properties": properties, "annotatable": True}],
            "WORKBENCH_FGA_ENABLED": True,
            "WORKBENCH_FGA_API_URL": openfga_store.url,
            "WORKBENCH_FGA_STORE": openfga_store.name,
            "WORKBENCH_FGA_MODEL_ID": openfga_store.model_id,
            "WORKBENCH_OIDC_ENABLED": True,
            "WORKBENCH_OIDC_ISSUER": oidc_provider.issuer,
            "WORKBENCH_OIDC_AUDIENCE": WORKBENCH_AUDIENCE,
            "WORKBENCH_OIDC_IDP_ID": IDP_ID,
            "WORKBENCH_OIDC_ALLOW_INSECURE": True,
            "WORKBENCH_DPOP_REQUIRED": False,
            "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
            "WORKBENCH_OTEL_ENABLED": True,
            "WORKBENCH_EMBED_URL": models,
            "WORKBENCH_RERANK_URL": models,
            "WORKBENCH_DESCRIPTORS_HOST": state_database.host,
            "WORKBENCH_DESCRIPTORS_PORT": state_database.port,
            "WORKBENCH_DESCRIPTORS_DATABASE": state_database.database,
            "WORKBENCH_DESCRIPTORS_USER": reader,
            "WORKBENCH_DESCRIPTORS_SSLMODE": "disable",
        }
        yield _Estate(f"archive~{pages}", root, env, oidc_provider.mint("ada"))


def _the_one_trace(spans: Collection[ReadableSpan], route: str) -> list[ReadableSpan]:
    """The spans of the one request made of ``route``, every one of them under its server span, however deep."""
    [server] = [span for span in spans if span.name == route]
    under = {server.context.span_id}
    found: list[ReadableSpan] = []
    while more := [span for span in spans if span.parent is not None and span.parent.span_id in under and span not in found]:
        found += more
        under |= {span.context.span_id for span in more}
    assert {span.context.trace_id for span in found} == {server.context.trace_id}
    return found


def _said(sinks: MemorySinks) -> str:
    """Everything the spans and the metrics' labels say."""
    spans: list[Any] = [
        said
        for span in sinks.finished_spans()
        for said in (span.name, dict(span.attributes or {}), span.status.description, [(event.name, dict(event.attributes or {})) for event in span.events])
    ]
    data = sinks.metrics_data()
    labels = [
        dict(point.attributes or {})
        for resource in (data.resource_metrics if data else [])
        for scope in resource.scope_metrics
        for metric in scope.metrics
        for point in metric.data.data_points
    ]
    return repr(spans + labels)


def _of(span: ReadableSpan, name: str) -> Any:
    return (span.attributes or {}).get(name)


def _roots_that_are_no_request(sinks: MemorySinks) -> list[str]:
    return [span.name for span in sinks.finished_spans() if span.parent is None and span.kind.name != "SERVER"]


def test_a_search_is_one_trace_of_its_model_calls_its_table_reads_and_its_database(estate: _Estate, monkeypatch: pytest.MonkeyPatch) -> None:
    sinks = MemorySinks()
    with running("search", estate.env, monkeypatch, telemetry=sinks.sinks) as client:
        found = client.get(
            "/api/search", params={"dataset": estate.dataset, "q": WORDS, "mode": "semantic", "rerank": "true", "n": 5}, headers=estate.signed_in
        )
        spans, requests = sinks.finished_spans(), sinks.points("http.server.request.duration")
        polls = sinks.points("workbench.polls")
        absent = client.get("/api/search", params={"dataset": f"archive~{MADE_UP}", "q": WORDS}, headers=estate.signed_in)
        said = _said(sinks)

    assert (found.status_code, absent.status_code) == (200, 404), (found.text, absent.text)
    trace = _the_one_trace(spans, "GET /api/search")
    chunks = f"{estate.dataset}$chunks"
    # The authorization store, the embedding and the reranking server.
    assert [_of(span, "http.response.status_code") for span in trace if span.name == "POST"] == [200, 200, 200]
    # The ranking, then its rows: their numbers beside their texts.
    assert [_of(span, "workbench.read.rows") for span in trace if span.name == "lance.scan" and _of(span, "workbench.table") == chunks] == [5, 5, 5]
    # Opened on a thread of the pool a door's read runs on, and still in the trace.
    assert chunks in {_of(span, "workbench.table") for span in trace if span.name == "lance.open" and _of(span, "workbench.table.version")}
    assert {_of(span, "workbench.dataset") for span in trace if span.name == "open a dataset"} == {estate.dataset}
    assert [span.name for span in trace if _of(span, "db.system.name") and span.name != WAIT] == ["SELECT descriptors", "COMMIT"]
    assert _roots_that_are_no_request(sinks) == []
    assert {"issuer_keys", "authorization_store"} <= {labels["poll"] for labels, times in polls if times and labels["outcome"] == "answered"}
    # A pod's address or a host is no label: a series per pod outlives the pod.
    assert [sorted(labels) for labels, _ in requests] == [
        ["http.request.method", "http.response.status_code", "http.route", "network.protocol.version", "url.scheme"]
    ]
    assert [word for word in estate.never_said() if word in said] == []


@pytest.fixture
def annotator(estate: _Estate, state_database: StateDatabase, monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[TestClient, MemorySinks]]:
    """The annotator with project p1, whose task t1 ada holds."""
    for name, value in state_database.env().items():
        monkeypatch.setenv(name, value)
    get_annotator_settings.cache_clear()
    sinks = MemorySinks()
    with running("annotator", estate.env, monkeypatch, telemetry=sinks.sinks) as client:
        portal, store = client.portal, client.app.state.store
        assert portal is not None
        portal.call(store.create_project, AnnotationProject(project_id="p1", tenant="acme", slug="p1", state=ProjectState.LABELING))
        item = ItemSource(kind="chunks", keys=[f"{DOC}/0/0"], where=estate.dataset)
        portal.call(
            store.send_tasks, "p1", [Task(task_id="t1", project_id="p1", state=TaskState.CLAIMED, assignee=ADA, source=item, media=MediaRef(kind="image"))]
        )
        yield client, sinks
    get_annotator_settings.cache_clear()


def test_a_save_is_one_trace_of_the_authorization_the_table_read_and_each_statement(estate: _Estate, annotator: tuple[TestClient, MemorySinks]) -> None:
    client, sinks = annotator
    box = {"id": "b1", "shape_type": "bbox", "x": 1, "y": 1, "width": 5, "height": 5, "label": CLASS}

    saved = client.post(
        f"/api/annotations/{DOC}/0/0",
        params={"project": "p1", "task": "t1", "dataset": estate.dataset},
        json={"base_version": 0, "inserts": [box]},
        headers=estate.signed_in,
    )
    # The listing composes the class into its SQL as a literal.
    listed = client.get("/projects/p1/tasks", params={"label": CLASS}, headers=estate.signed_in)

    assert (saved.status_code, listed.status_code, listed.json()["total"]) == (200, 200, 1), (saved.text, listed.text)
    trace = _the_one_trace(sinks.finished_spans(), next(span.name for span in sinks.finished_spans() if span.name.startswith("POST /api/annotations")))
    assert [_of(span, "http.response.status_code") for span in trace if span.name == "POST"], "no call to the authorization store is in the trace"
    assert {_of(span, "workbench.table") for span in trace if span.name == "lance.open"} >= {f"{estate.dataset}$chunks"}
    statements = [span.name for span in trace if _of(span, "db.system.name")]
    assert {"SELECT tasks", "INSERT drafts", "INSERT draft_history", "COMMIT"} <= set(statements), statements
    assert _roots_that_are_no_request(sinks) == []
    assert [word for word in estate.never_said() if word in _said(sinks)] == []


def test_a_request_refused_for_load_is_counted_by_its_bound(
    estate: _Estate, annotator: tuple[TestClient, MemorySinks], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every connection of the pool is held past the wait for it: the request is told to come back, its trace shows the
    wait whole, and the pool and the refusal each say so, every other bound having been reported at 0 from the start."""
    client, sinks = annotator
    portal, pool = client.portal, client.app.state.store._pool
    assert portal is not None
    monkeypatch.setattr(pool, "timeout", 0.05)
    held = [portal.call(pool.getconn) for _ in range(pool.max_size)]
    sinks.spans.clear()
    refused = client.get("/projects/p1", headers=estate.signed_in)
    trace = _the_one_trace(sinks.finished_spans(), "GET /projects/{project_id}")
    in_use = {
        labels["db.client.connection.state"]: value
        for labels, value in sinks.points("db.client.connection.count")
        if labels["db.client.connection.pool.name"] == "annotator-state"
    }
    for connection in held:
        portal.call(pool.putconn, connection)
    after = client.get("/projects/p1", headers=estate.signed_in)

    assert (refused.status_code, refused.headers.get("retry-after"), after.status_code) == (503, "5", 200), refused.text
    [waited] = [span for span in trace if span.name == WAIT]
    assert (_of(waited, "error.type"), waited.status.status_code.name) == ("PoolTimeout", "ERROR")
    assert waited.start_time is not None and waited.end_time is not None and waited.end_time - waited.start_time >= 50_000_000
    counts = {labels["bound"]: value for labels, value in sinks.points("workbench.refusals")}
    assert {bound: value for bound, value in counts.items() if value} == {"database_pool": 1}
    assert counts["derived_builds"] == 0
    assert ({"db.client.connection.pool.name": "annotator-state"}, 1) in sinks.points("db.client.connection.timeouts")
    assert in_use == {"used": pool.max_size, "idle": 0}


def test_a_probe_is_no_trace_and_no_request_measured_though_it_asks_the_model_servers(estate: _Estate, monkeypatch: pytest.MonkeyPatch) -> None:
    sinks = MemorySinks()
    with running("viewer", estate.env, monkeypatch, telemetry=sinks.sinks) as client:
        answered = [client.get(door).status_code for door in ("/livez", "/readyz", "/api/health")]
        measured = sinks.points("http.server.request.duration")
        polls = {labels["outcome"]: times for labels, times in sinks.points("workbench.polls") if labels["poll"] == "model_server"}

    assert answered == [200, 200, 200]
    assert polls == {"answered": 2, "failed": 0}
    assert ([span.name for span in sinks.finished_spans()], measured) == ([], [])


def test_an_authorization_store_that_goes_away_after_the_start_is_counted_by_each_ask_it_leaves_unanswered(
    estate: _Estate, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    server = OpenFgaServer(openfga_binary(), tmp_path)
    try:
        own = OpenFgaStore(server.url)
        own.write((f"user:{ADA}", "reader", "source:archive"))
        env = {**estate.env, "WORKBENCH_FGA_API_URL": own.url, "WORKBENCH_FGA_STORE": own.name, "WORKBENCH_FGA_MODEL_ID": own.model_id}
        sinks = MemorySinks()

        def asked() -> dict[str, int]:
            return {labels["outcome"]: times for labels, times in sinks.points("workbench.polls") if labels["poll"] == "authorization_store"}

        with running("viewer", env, monkeypatch, telemetry=sinks.sinks) as client:
            read = client.get(f"/api/datasets/{estate.dataset}", headers=estate.signed_in)
            there = asked()
            server.close()
            refused = client.get(f"/api/datasets/{estate.dataset}", headers=estate.signed_in)
            gone = asked()
    finally:
        server.close()

    assert (read.status_code, refused.status_code) == (200, 503), (read.text, refused.text)
    # The store found at the start, and the one ask of the read.
    assert there == {"answered": 2, "failed": 0}
    assert gone == {"answered": 2, "failed": 1}
