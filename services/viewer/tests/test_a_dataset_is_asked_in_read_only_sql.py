"""A person asks a dataset's tables in SQL: what it answers, what it refuses and says, and what it can reach.

Driven through the real viewer app over HTTP on real Lance tables, each statement run by the real engine in the process
the viewer starts for it. The bounds are the door's own; where a test needs one struck soon it lowers that number.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
import lance
import lance_namespace
import numpy as np
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from tests.arrow_answer import meta, read_table
from tests.loopback import listening, served
from tests.media_catalog import RefusingCatalog, lake, lakehouse_dir, lakehouse_rest, lose_rows, namespace_client, write_table
from tests.stand_in_lakehouse import stand_in_lakehouse
from tests.telemetry_sinks import MemorySinks
from tests.vending_catalog import VendingCatalog, keyed_store, vend
from viewer.api import security
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from viewer.services import queries
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry
from workbench.lancekit.introspect import TableAt


QUERY = f"/api/datasets/{lake('acme$corpus')}/query"
#: A table multiplied by itself: 10^12 rows of a hundred, which nothing but a bound ends.
EXPLODING = "SELECT count(*) FROM pages a, pages b, pages c, pages d, pages e, pages f WHERE a.n + b.n + c.n + d.n + e.n + f.n = -1"
#: A hundred rows squared, and squared again, thirty times over.
DOUBLING = (
    "WITH c0 AS (SELECT n FROM pages)" + "".join(f", c{i} AS (SELECT a.n FROM c{i - 1} a, c{i - 1} b)" for i in range(1, 31)) + " SELECT count(*) FROM c30"
)


def _pages() -> pa.Table:
    return pa.table(
        {
            "page_id": [f"p{n:03}" for n in range(100)],
            "doc_id": [f"d{n % 4}" for n in range(100)],
            "n": pa.array(range(100), pa.int64()),
            "note": [f"page {n} of a book" for n in range(100)],
        }
    )


def _documents() -> pa.Table:
    return pa.table(
        {"doc_id": ["d0", "d1", "d2", "d3"], "title": ["Ash", "Birch", "Cedar", "Dogwood"], "scan": lance.blob_array([b"one", b"two", b"three", b"four"])}
    )


@pytest.fixture
def catalog(tmp_path: Path) -> Path:
    write_table(tmp_path, ["acme", "corpus", "pages"], _pages())
    write_table(tmp_path, ["acme", "corpus", "documents"], _documents())
    write_table(tmp_path, ["acme", "corpus", "ticked"], pa.table({"a`b": [1]}))
    write_table(tmp_path, ["acme", "payroll", "salaries"], pa.table({"who": ["ada"], "pay": [7]}))
    return tmp_path


def _app(root: Path, **over: object) -> FastAPI:
    settings = ViewerSettings.model_validate({**lakehouse_dir(root), **over})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    return app


@pytest.fixture
def client(catalog: Path) -> Iterator[TestClient]:
    with TestClient(_app(catalog)) as test_client:
        yield test_client


def _ask(client: TestClient, sql: str, **page: Any) -> httpx.Response:
    return client.post(QUERY, json={"language": "sql", "text": sql, **page})


def _refused(client: TestClient, sql: str) -> dict[str, Any]:
    answer = _ask(client, sql)
    assert answer.status_code == 422, answer.text[:300]
    return answer.json()


@pytest.mark.parametrize(
    ("sql", "rows"),
    [
        pytest.param("SELECT count(*) AS pages FROM pages", [{"pages": 100}], id="a-count"),
        pytest.param(
            "SELECT doc_id, count(*) AS pages, max(n) AS last FROM pages WHERE n >= 50 GROUP BY doc_id",
            [
                {"doc_id": "d0", "pages": 12, "last": 96},
                {"doc_id": "d1", "pages": 12, "last": 97},
                {"doc_id": "d2", "pages": 13, "last": 98},
                {"doc_id": "d3", "pages": 13, "last": 99},
            ],
            id="a-group-by",
        ),
        pytest.param(
            "SELECT d.title, count(*) AS pages FROM pages p JOIN documents d USING (doc_id) WHERE p.n < 6 GROUP BY d.title ORDER BY pages DESC, d.title LIMIT 3",
            [{"title": "Ash", "pages": 2}, {"title": "Birch", "pages": 2}, {"title": "Cedar", "pages": 1}],
            id="a-join",
        ),
        pytest.param("-- the last page\n(SELECT page_id FROM Pages ORDER BY N DESC LIMIT 1);", [{"page_id": "p099"}], id="a-comment-and-another-case"),
        pytest.param(
            "WITH a AS (SELECT n FROM pages), b AS (SELECT n FROM a WHERE n > 97), c AS (SELECT * FROM b) SELECT * FROM c",
            [{"n": 98}, {"n": 99}],
            id="nested-ctes",
        ),
        pytest.param("SELECT 'p' || 1 AS made, NULL AS nothing, [1, 2] AS list", [{"made": "p1", "nothing": None, "list": [1, 2]}], id="no-table"),
        pytest.param("SELECT page_id FROM pages WHERE n < 0", [], id="no-row"),
        pytest.param("SELECT n FROM pages ORDER BY n DESC LIMIT 20000 / 10000", [{"n": 99}, {"n": 98}], id="a-limit-that-is-worked-out"),
        pytest.param(
            "SELECT n, arrow_cast(n, 'Float16') AS half, arrow_cast(n, 'Decimal64(5, 1)') AS few FROM pages WHERE n < 2",
            [{"n": 0, "half": 0.0, "few": Decimal("0.0")}, {"n": 1, "half": 1.0, "few": Decimal("1.0")}],
            id="numbers-of-kinds-nothing-orders",
        ),
        pytest.param("(SELECT n FROM pages WHERE n > 97 ORDER BY n DESC) UNION ALL (SELECT 5)", [{"n": 5}, {"n": 98}, {"n": 99}], id="a-union-of-ordered-rows"),
    ],
)
def test_a_question_is_answered_with_its_rows(client: TestClient, sql: str, rows: list[dict[str, Any]]) -> None:
    assert read_table(_ask(client, sql)).to_pylist() == rows


@pytest.mark.parametrize(
    ("sql", "reason", "detail"),
    [
        pytest.param("INSERT INTO pages VALUES ('p', 'd', 1, 'x')", "statement", "INSERT is not run here", id="insert"),
        pytest.param("DELETE FROM pages", "statement", "DELETE is not run here", id="delete"),
        pytest.param("DROP TABLE pages", "statement", "DROP is not run here", id="drop"),
        pytest.param("COPY pages TO '{out}'", "statement", "COPY is not run here", id="copy"),
        pytest.param("COPY (SELECT 1) TO '{out}' STORED AS CSV", "statement", "COPY is not run here", id="copy-of-a-query"),
        pytest.param("CREATE EXTERNAL TABLE x STORED AS CSV LOCATION '/etc/passwd'", "statement", "CREATE is not run here", id="create-external-table"),
        pytest.param("SET datafusion.execution.batch_size = 1", "statement", "SET is not run here", id="set"),
        pytest.param("EXPLAIN ANALYZE SELECT * FROM pages", "statement", "EXPLAIN is not run here", id="explain-analyze"),
        pytest.param("/* /* */ SELECT 1 */ EXPLAIN SELECT * FROM pages", "statement", "EXPLAIN is not run here", id="explain-behind-a-nested-comment"),
        pytest.param("DESCRIBE pages", "statement", "DESCRIBE is not run here", id="describe"),
        pytest.param("-- nothing", "empty", "There is no statement to run", id="nothing"),
        pytest.param("SELECT 1; DROP TABLE pages", "plan", "only supports a single SQL statement", id="two-statements"),
        pytest.param("WITH gone AS (DELETE FROM pages) SELECT * FROM gone", "plan", "", id="a-write-in-a-cte"),
        pytest.param("SELECT * FROM (EXPLAIN SELECT * FROM pages)", "plan", "", id="explain-in-a-subquery"),
        pytest.param("SELECT * FROM '/etc/passwd'", "plan", "Table '/etc/passwd' not found.", id="a-file"),
        pytest.param("SELECT * FROM read_csv('/etc/passwd')", "plan", "read_csv", id="a-file-through-a-function"),
        pytest.param("SELECT * FROM read_parquet('https://example.org/x.parquet')", "plan", "read_parquet", id="a-url"),
        pytest.param("SELECT * FROM 's3://bucket/x.lance'", "plan", "not found", id="a-store"),
        pytest.param("SELECT * FROM information_schema.tables", "plan", "not found", id="the-engines-own-tables"),
        pytest.param("SHOW TABLES", "statement", "SHOW is not run here", id="show-tables"),
        pytest.param("SELECT * FROM salaries", "plan", "Table 'salaries' not found.", id="another-datasets-table"),
        pytest.param('SELECT * FROM "acme$payroll$salaries"', "plan", "not found", id="another-datasets-table-by-its-id"),
        pytest.param("SELECT scan FROM documents", "media", "scan holds media", id="a-media-column"),
        pytest.param("SELECT d.scan['blob_uri'] FROM documents d", "media", "scan holds media", id="where-a-media-cell-lies"),
        pytest.param("SELECT lower(n) FROM pages", "plan", "(DataType: Int64). No function", id="a-text-function-of-a-number"),
        pytest.param("SELECT n / 0 FROM pages", "run", "Divide by zero", id="a-division-by-zero"),
        pytest.param("SELECT to_timestamp('s3://' || note) FROM pages", "run", "Error parsing timestamp from 's3://", id="a-place-for-a-time"),
        pytest.param("SELECT to_timestamp('s3://' || note, '%Y') FROM pages", "run", "Error parsing timestamp from 's3://", id="a-place-for-a-year"),
        pytest.param("SELECT ('s3://' || note)::decimal(5, 2) FROM pages", "run", "a book” cannot be read as a decimal number.", id="a-place-for-a-decimal"),
        pytest.param("SELECT regexp_replace(note, 's3://(' || note, '') FROM pages", "run", "Regex parse error: s3://(page", id="a-place-for-a-pattern"),
        pytest.param('SELECT "a`b" FROM ticked', "run", "The column a`b is not read here: its name holds a backtick.", id="a-column-no-engine-reads"),
        pytest.param(f"SELECT {'(' * 4000}1{')' * 4000}", "plan", "nested too deeply", id="parentheses-four-thousand-deep"),
        pytest.param(DOUBLING, "memory", "more than the 336 MiB of memory", id="a-stack-of-ctes-each-joined-to-itself"),
    ],
)
def test_what_is_no_read_of_the_datasets_own_tables_is_refused_by_name(
    client: TestClient, catalog: Path, tmp_path_factory: pytest.TempPathFactory, sql: str, reason: str, detail: str
) -> None:
    out = tmp_path_factory.mktemp("out") / "copied"
    before = sorted(str(path) for path in catalog.rglob("*"))

    problem = _refused(client, sql.replace("{out}", str(out)))

    assert (problem["reason"], problem["type"]) == (reason, "about:blank#query-refused")
    assert detail in problem["detail"]
    assert "datafusion" not in problem["detail"] and str(catalog) not in problem["detail"]
    assert (out.exists(), sorted(str(path) for path in catalog.rglob("*"))) == (False, before)


def test_a_table_the_caller_may_not_read_is_as_absent_as_one_there_is_not(client: TestClient, catalog: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lakehouse = RefusingCatalog(catalog)
    lakehouse.refused = {"documents"}
    monkeypatch.setattr(registry, "connect_as", lambda source, caller: lakehouse)

    refused, absent = _refused(client, "SELECT * FROM documents"), _refused(client, "SELECT * FROM nonesuch")

    assert (refused["detail"], absent["detail"]) == ("Table 'documents' not found.", "Table 'nonesuch' not found.")
    assert {k: v for k, v in refused.items() if k not in ("detail", "at")} == {k: v for k, v in absent.items() if k not in ("detail", "at")}


@pytest.mark.parametrize(
    ("sql", "at"),
    [
        pytest.param("SELECT n\nFROM pages\n  WHER n > 1", (3, 8, 1), id="where-the-parser-stopped"),
        pytest.param("SELECT n,\n  p.titel FROM pages p", (2, 5, 5), id="a-column-there-is-not"),
        pytest.param("SELECT 'titel', \"titel\" FROM pages", (1, 17, 7), id="a-quoted-column-not-the-text-like-it"),
        pytest.param("SELECT d.title FROM pages p JOIN documents d USING (doc_id) WHERE p.title = 'Ash'", (1, 69, 5), id="a-column-that-another-table-has"),
        pytest.param('SELECT p."no title" FROM pages p', (1, 10, 10), id="a-column-of-two-words"),
        pytest.param("SELECT n * 2 AS twice FROM pages WHERE twice > 2", (1, 40, 5), id="a-name-the-answer-is-given"),
        pytest.param("SELECT n FROM\n  papers", (2, 3, 6), id="a-table-there-is-not"),
        pytest.param("SELECT lenght(note) FROM pages", (1, 8, 6), id="a-function-there-is-not"),
        pytest.param('SELECT "a`b" FROM ticked', (1, 8, 5), id="a-column-no-engine-reads"),
    ],
)
def test_a_refusal_names_the_place_in_the_text_it_is_about(client: TestClient, sql: str, at: tuple[int, int, int]) -> None:
    problem = _refused(client, sql)

    assert (problem["at"]["line"], problem["at"]["column"], problem["at"]["length"]) == at


def test_a_star_leaves_a_media_column_out_and_says_so(client: TestClient) -> None:
    answer = read_table(_ask(client, "SELECT * FROM documents ORDER BY doc_id LIMIT 1"))

    assert answer.to_pylist() == [{"doc_id": "d0", "title": "Ash"}]
    assert meta(answer, "page")["left_out"] == ["scan"]


@pytest.mark.parametrize(
    ("sql", "bound", "value"),
    [
        pytest.param("SELECT a.n, b.n, c.n FROM pages a, pages b, pages c", "rows a query answers", "10,000", id="rows"),
        pytest.param("SELECT repeat(a.note, 1000) AS wide FROM pages a, pages b LIMIT 5000", "size of a query's answer", "16 MiB", id="bytes"),
    ],
)
def test_an_answer_past_its_bound_is_cut_there_and_says_which(client: TestClient, sql: str, bound: str, value: str) -> None:
    response = _ask(client, sql, limit=1)

    page = meta(read_table(response), "page")
    assert page["cut"] == {"bound": bound, "value": value}
    assert json.loads(response.headers["X-Read-Summary"])["cut"] == [{"bound": bound, "value": value}]
    assert 500 <= page["total"] <= queries.MAX_ROWS


@pytest.mark.parametrize(
    ("end", "first"),
    [
        pytest.param("; -- the last", [99, 98, 99, 99], id="an-order"),
        pytest.param(" LIMIT 20000", [99, 98, 99, 99], id="a-limit-past-the-bound"),
        pytest.param(" LIMIT 20000 OFFSET 1", [98, 99, 99, 97], id="a-limit-and-an-offset"),
        pytest.param(" OFFSET 1", [98, 99, 99, 97], id="an-offset"),
    ],
)
def test_an_answer_that_is_cut_is_the_first_rows_the_statement_orders(client: TestClient, end: str, first: list[int]) -> None:
    answer = read_table(_ask(client, f"SELECT b.n FROM pages a, pages b, pages c ORDER BY a.n + b.n + c.n DESC, b.n{end}", limit=4))

    # The sums of three of 0 to 99, the highest first: 297 once, then 296 in three ways and 295 in six.
    assert (meta(answer, "page")["total"], answer.column("n").to_pylist()) == (10_000, first)


def test_every_column_of_a_table_of_wide_vectors_is_answered_up_to_the_bound(client: TestClient, catalog: Path) -> None:
    """Rows of 16 KiB, 192 MB of them: what the engine would read ahead passes the memory a query may hold."""
    vector = pa.FixedSizeListArray.from_arrays(pa.array(np.random.default_rng(1).random(1000 * 4096, np.float32)), 4096)
    batch = pa.record_batch({"n": pa.array(range(1000), pa.int32()), "v": vector})
    write_table(catalog, ["acme", "corpus", "wide"], pa.Table.from_batches([batch] * 12))

    given = {"n": {"type": "integer", "value": "12000"}}
    limited = _ask(client, "SELECT *, $n AS asked FROM wide LIMIT $N", limit=1, parameters=given)
    others = [_ask(client, f"SELECT * FROM wide{end}", limit=1) for end in ("", " OFFSET 1", " LIMIT 11000 OFFSET 1")]

    assert [answer.status_code for answer in (limited, *others)] == [200] * 4
    assert read_table(limited).column("asked").to_pylist() == [12000]
    for page in (meta(read_table(answer), "page") for answer in (limited, *others)):
        assert page["cut"] == {"bound": "size of a query's answer", "value": "16 MiB"}
        assert 1000 < page["total"] < 1024


def test_a_query_past_its_time_or_one_rows_size_is_stopped_by_name(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    row = _refused(client, "SELECT repeat('x', 17000000)")
    monkeypatch.setattr(queries, "QUERY_SECONDS", 1.0)
    recursion = _refused(client, "WITH RECURSIVE r AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r) SELECT count(*) FROM r")

    assert (row["reason"], recursion["reason"]) == ("bytes", "deadline")
    assert "16 MiB" in row["detail"] and "1 s" in recursion["detail"]


@pytest.mark.parametrize(
    "sql",
    [
        pytest.param("SELECT doc_id, n FROM pages UNION ALL SELECT title, 1 FROM documents", id="a-union"),
        pytest.param("SELECT note, count(*) AS c FROM pages GROUP BY note", id="a-group-by"),
        pytest.param("SELECT p.n, d.title FROM pages p JOIN documents d ON p.doc_id = d.doc_id", id="a-join"),
    ],
)
def test_a_later_page_asked_of_another_replica_is_the_same_answers(client: TestClient, catalog: Path, sql: str) -> None:
    whole = read_table(_ask(client, sql, limit=200))
    with TestClient(_app(catalog)) as other:
        first = read_table(_ask(client, sql, limit=60))
        second = _ask(other, sql, offset=60, limit=60, answer=meta(first, "page")["answer"])

    assert json.loads(second.headers["X-Read-Summary"]).get("kept") is None
    assert first.to_pylist() + read_table(second).to_pylist() == whole.to_pylist()[:120]


def test_a_later_page_of_rows_that_are_not_the_same_ones_is_refused_and_never_joined_on(client: TestClient, catalog: Path) -> None:
    sql = "SELECT n, random() AS chance FROM pages"
    first = read_table(_ask(client, sql, limit=10))
    answer = meta(first, "page")["answer"]
    with TestClient(_app(catalog)) as other:
        elsewhere = _ask(other, sql, offset=10, limit=10, answer=answer)
    here, again = _ask(client, sql, offset=10, limit=10, answer=answer), read_table(_ask(client, sql, limit=10))
    of_no_moment = _ask(client, "SELECT n FROM pages", answer="0" * 32)

    assert (elsewhere.status_code, elsewhere.json()["type"]) == (409, "about:blank#query-answer-changed")
    assert "depends on the moment" in elsewhere.json()["detail"] and "the same ones" not in elsewhere.json()["detail"]
    assert "with an ORDER BY that tells every row apart, in array_agg too," in of_no_moment.json()["detail"]
    assert meta(read_table(here), "page")["answer"] == answer
    assert meta(again, "page")["answer"] != answer


def test_a_query_reads_each_table_at_the_version_the_page_names(client: TestClient, catalog: Path) -> None:
    pages = lance.dataset(namespace_client=namespace_client(catalog), table_id=["acme", "corpus", "pages"])
    before = TableAt.of(pages).written
    pages.delete("n >= 10")

    then = client.post(QUERY, params={"at": f"pages@{before}"}, json={"language": "sql", "text": "SELECT count(*) AS c FROM pages"})
    now = _ask(client, "SELECT count(*) AS c FROM pages")

    assert (read_table(then).to_pylist(), read_table(now).to_pylist()) == ([{"c": 100}], [{"c": 10}])


def _process_that_repeats_what_it_is_given(module: str, *, env: dict[str, str]) -> subprocess.Popen[bytes]:
    """A query's process that crashes, saying in its last words the whole job it was handed."""
    crash = "import sys; sys.exit(sys.stdin.read())"
    return subprocess.Popen([sys.executable, "-c", crash], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)


def test_a_query_is_on_the_audit_trail_with_its_tables_and_nothing_it_says_or_reads_is_logged(
    client: TestClient, catalog: Path, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    whisper = {"said": {"type": "text", "value": "s3://a whisper"}}
    with caplog.at_level(logging.INFO):
        _ask(client, "SELECT n FROM pages WHERE note = 'a secret'")
        _ask(client, "SELECT n FROM pages WHERE note = $said", parameters=whisper)
        _ask(client, "DROP TABLE pages")
        client.post(QUERY, json={"language": "cypher", "text": "MATCH (p:Page) RETURN p"})
        _ask(client, "SELECT n FROM pages WHERE n = $said", parameters=whisper)
        of_a_cell = _ask(client, "SELECT n FROM pages WHERE note = 3").json()
        lose_rows(catalog, "pages")
        _ask(client, "SELECT n FROM pages WHERE note <> 'a secret'")
        monkeypatch.setattr(queries, "spawn", _process_that_repeats_what_it_is_given)
        _ask(client, "SELECT n FROM pages WHERE note < 'a secret'")

    trail = [vars(record) for record in caplog.records if record.name == "workbench.audit"]
    told = [[r[f"audit.{of}"] for of in ("resource", "language", "tables", "outcome", "ended")] for r in trail if r["audit.action"] == "dataset.query"]
    assert told == [
        [lake("acme$corpus"), "sql", "pages", "success", "answered"],
        [lake("acme$corpus"), "sql", "pages", "success", "answered"],
        [lake("acme$corpus"), "sql", "", "failure", "statement"],
        [lake("acme$corpus"), "cypher", "", "failure", "graph"],
        [lake("acme$corpus"), "sql", "pages", "failure", "plan"],
        [lake("acme$corpus"), "sql", "pages", "failure", "run"],
        [lake("acme$corpus"), "sql", "pages", "failure", "ServiceUnavailableError"],
        [lake("acme$corpus"), "sql", "pages", "failure", "ended"],
    ]
    assert of_a_cell["detail"].endswith("of a book” cannot be read as a whole number.")
    assert not [record for record in caplog.records for said in ("a secret", "a whisper", "of a book") if said in str(vars(record))]
    lost, crashed = (vars(record) for record in caplog.records if record.name == queries.__name__)
    assert (list(lost["tables"]), lost["why"], crashed["ended"]) == (["pages"], ["not found"], "with exit status 1")


def test_each_query_is_counted_by_its_language_and_how_it_ended(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    sinks = MemorySinks()
    with sinks.of_this_process():
        _ask(client, "SELECT count(*) AS n FROM pages")
        _ask(client, "DELETE FROM pages")
        slots = client.app.state.resources.derived_slots
        with ExitStack() as held:
            for _ in range(slots.capacity):
                held.enter_context(slots.acquire())
            _ask(client, "SELECT count(*) + 1 AS n FROM pages")

    counts = {(labels["language"], labels["outcome"]): value for labels, value in sinks.points("workbench.queries")}
    assert {how: times for how, times in counts.items() if times} == {("sql", "answered"): 1, ("sql", "refused"): 1, ("sql", "busy"): 1}
    assert counts["cypher", "failed"] == 0


def _query_processes() -> list[Path]:
    """The query processes this one started and has not ended, as `/proc` lists them."""
    found = []
    for status in Path("/proc").glob("[0-9]*/status"):
        try:
            mine = f"\nPPid:\t{os.getpid()}\n" in status.read_text(encoding="utf-8")
            if mine and b"viewer.services.query_process" in (status.parent / "cmdline").read_bytes():
                found.append(status.parent)
        except OSError:
            continue
    return found


def _until[T](found: Callable[[], T]) -> T:
    deadline = time.monotonic() + 10
    while not (value := found()):
        assert time.monotonic() < deadline, "it did not come about within 10 s"
        time.sleep(0.005)
    return value


def test_a_query_whose_caller_leaves_is_ended_and_gives_its_place_back(catalog: Path) -> None:
    """One place, taken by a query that would run to its deadline: another is refused while it runs, and answered once
    its caller has left."""
    body = json.dumps({"language": "sql", "text": EXPLODING})
    head = f"POST {QUERY} HTTP/1.1\r\nHost: viewer\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n"
    with listening() as sock, served(_app(catalog), sock) as url, httpx.Client(base_url=url, timeout=30) as other:
        with socket.create_connection(sock.getsockname()) as leaver:
            leaver.sendall((head + body).encode())
            _until(_query_processes)
            refused = other.post(QUERY, json={"language": "sql", "text": "SELECT 1 AS one"})
        left = time.monotonic()
        _until(lambda: not _query_processes())
        ended_in = time.monotonic() - left
        answered = _until(lambda: r if (r := other.post(QUERY, json={"language": "sql", "text": "SELECT 1 AS one"})).status_code == 200 else None)

    assert (refused.status_code, refused.headers["Retry-After"]) == (503, "5")
    assert ended_in < 5, "the query ran on until its own deadline"
    assert read_table(answered).to_pylist() == [{"one": 1}]


def test_a_query_reads_what_it_needs_on_the_vended_credential_which_no_other_process_can_see(monkeypatch: pytest.MonkeyPatch) -> None:
    """On an object store the query's process reads with the key the catalog vended the caller, only the columns it
    needs, and holds the key in neither its command line nor its environment, nor anything of the service's."""
    monkeypatch.setenv("WORKBENCH_A_SETTING", "of-the-service")
    rows = 200_000
    table = pa.table({"n": pa.array(range(rows), pa.int32()), "wide": [hashlib.sha256(str(n).encode()).hexdigest() for n in range(rows)]})
    with keyed_store({"vended"}, table) as (store, location):
        catalog = VendingCatalog(location, {"caller": vend(store.url, "vended")})
        settings = ViewerSettings.model_validate(lakehouse_rest(catalog.url))
        app = create_viewer_app(settings)
        app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~caller", token=lambda: "caller")
        try:
            with TestClient(app) as client:
                door = "/api/datasets/lake~wh$ns/query"
                client.get("/api/datasets/lake~wh$ns")
                read_before = store.answered
                answer = client.post(door, json={"language": "sql", "text": "SELECT sum(n) AS total FROM chunks"})
                read = store.answered - read_before
                asked = threading.Thread(
                    target=lambda: client.post(
                        door, json={"language": "sql", "text": "SELECT count(*) FROM chunks a, chunks b, chunks c WHERE a.n + b.n + c.n = -1"}
                    )
                )
                monkeypatch.setattr(queries, "QUERY_SECONDS", 2.0)
                asked.start()
                (process,) = _until(_query_processes)
                visible = (process / "cmdline").read_bytes() + (process / "environ").read_bytes()
                asked.join()
        finally:
            catalog.close()

    assert read_table(answer).to_pylist() == [{"total": rows * (rows - 1) // 2}]
    assert set(store.keys) == {"vended"}
    # The other column is 12.8 MB of digests, which take 6.4 MB however they are stored.
    assert 100_000 < read < 1_500_000
    assert b"query_process" in visible
    assert not any(secret in visible for secret in (b"vended", b"secret-of", b"of-the-service", store.url.encode()))


def test_a_version_the_lakehouse_committed_is_read_from_where_it_lies(catalog: Path) -> None:
    """A version committed through a catalog that manages its tables' versions is in the table's own ``_versions``, which
    is where a query, handed no catalog, opens it."""
    with stand_in_lakehouse(catalog) as lakehouse:
        door = lance_namespace.connect("rest", {"uri": lakehouse.url})
        committed = lance.write_dataset(_pages().slice(0, 5), namespace_client=door, table_id=["acme", "corpus", "pages"], mode="append")
        app = create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(lakehouse.url)))
        app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~ada", token=lambda: "ada")
        with TestClient(app) as client:
            answer = _ask(client, "SELECT count(*) AS c FROM pages")

    assert (committed.version, read_table(answer).to_pylist()) == (2, [{"c": 105}])


def test_a_table_the_service_reads_as_itself_is_open_to_no_query(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "the-pods-own")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "its-secret")
    with keyed_store({"the-pods-own"}, pa.table({"n": [1]})) as (store, location):
        options = {key: value for key, value in vend(store.url, "").items() if "key" not in key}
        catalog = VendingCatalog(location, {"caller": options})
        app = create_viewer_app(ViewerSettings.model_validate(lakehouse_rest(catalog.url)))
        app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~caller", token=lambda: "caller")
        try:
            with TestClient(app) as client:
                refused = client.post("/api/datasets/lake~wh$ns/query", json={"language": "sql", "text": "SELECT n FROM chunks"})
        finally:
            catalog.close()

    assert (refused.status_code, refused.json()["reason"]) == (422, "source"), refused.text
    assert "the workbench's own identity" in refused.json()["detail"]
