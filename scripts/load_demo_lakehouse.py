"""Load the demo datasets into a Sjöbod lakehouse through its catalog's doors, as the loader's own pod. DEVELOPMENT ONLY.

    python -m scripts.load_demo_lakehouse --catalog <the catalog's REST door> --namespace <warehouse>$<namespace> \\
        --token-file <the pod's projected ServiceAccount token for the lakehouse's audience>

The chart's development Job runs it (`chart/templates/demo-lakehouse.yaml`, `demo.lakehouse`), from the demo image,
which carries this file and the definitions it loads. It writes the demo datasets `scripts/seed_demo_corpus.py`'s
`DATASETS` defines (the page corpus, the recordings, the films and the letters), each a namespace of its own under
``--namespace`` (``workbench-demo$demo$corpus``, ...), with those definitions' tables, columns, rows and blobs, the page
corpus's score column and embedding among them, and each dataset's full-text index on its row table's ``text``. The
local seed writes more than those definitions: its page corpus also holds the large sheet, the query vectors and a
thumbnail of each page, added by steps of its own, which this loader does not write, since it never adds a row or a
column to a table (so a tile of the lakehouse's copy loads its page's own picture); and a
synthetic knowledge graph in place of the definition's ten entities, which this loader does not write either, since it
leaves and names any table that is not as its definition writes it, and the lakehouse's graph tables were loaded with the
ten. Each write goes through one of the doors `docs/sjobod/WRITE-GOVERNANCE.md` names for a client: a namespace through
`CreateNamespace`, a table through `CreateTable` (its rows as one Arrow IPC body, which the catalog writes and commits
in that one request, at file format 2.2 with stable row ids), and an index, or the rows of a definition's new version,
through stock pylance on the table opened through the namespace (written on this compute and committed through
``version/create``: the catalog's own index doors answer 406). A table is created through `CreateTable`, the first door
that page names, rather than pylance's ``write_dataset`` (``DeclareTable``, the vended credential, ``version/create``):
one request carries the table's rows and its mark, and leaves the catalog to write and commit them.

It stamps no descriptor: a person who may write a dataset's tables describes it in the app. No table carries a
``lineage.*`` or ``sjobod.*`` key, which the catalog refuses from a writer. Each table carries one key of its own in its
schema metadata, :data:`LOADED_BY`, naming which demo table it is, so the loader can tell its own tables from anyone
else's; it rides the IPC body's schema, so a table holds it from its first version.

**It converges, and writes only what is missing or out of date.** A table's state is read from `DescribeTable` with
``check_declared`` (:func:`table_state`): absent, declared and holding no version, or holding versions. An absent table
is created. A declared table holding no version is filled: `CreateTable` writes its first version into the declaration,
as Sjöbod's create door does for every declared table (its own create declares and then writes, so a catalog stopped
between the two leaves one, as does a stock writer stopped between its declare and its commit). Filling it overwrites
nothing, since it holds no data, and every demo table lives in the namespace the loader itself creates. A table of the
loader's whose mark names another version of its definition has its rows brought to this one's in place, each by its key
(`scripts.seed_demo_corpus.renew_table`), over a value someone changed in them since, which the table's version before
still holds, and then its mark: a run cut short between the two writes the same rows again. The tables of one dataset
are brought to a new version together, since they speak of each other (a segment's moments are those of its recording's
sound): while one of them is not as the loader wrote it, the others keep the version they have. A table of the loader's
with no full-text index that finds phrases gets one. A table that holds versions and is not as the loader writes it (no
mark, other columns, another row count; :func:`columns` says what columns must agree on) is never overwritten, dropped,
appended to or indexed. A table that is left, or whose handling fails, is named on stderr and the run goes on with the
rest, then exits 1, so the Job says the lakehouse did not converge. A second run over a loaded lakehouse writes nothing
and exits 0.

Two runs at once (an upgrade's Job beside a previous one still ending) cannot double-write: `CreateTable` in create mode
refuses a table that holds a version, a namespace's create one that exists, and Lance's commit one index of two built at
once, and the run that is refused reads back what the other wrote and judges it as it judges anything already there. Two
that bring one table to a new version write the same rows.

An index commit whose outcome pylance cannot tell is judged by the table too. When the catalog refuses a stock client's
``version/create``, pylance 15.0.0 does not raise the catalog's refusal: it reads the version back, finds none, and
raises a ``RuntimeError`` saying the commit's result is unknown, the catalog's reason only in Lance's own warning
(measured 2026-12-03 on pylance 15.0.0 against the stand-in lakehouse refusing ``version/create`` 400 code 13). The
loader then reads the table back: an index there landed, and one absent was not committed, which fails that table with
that said, once, and the run goes on with the rest.

The warehouse, the first segment of ``--namespace``, and the loader's ``writer`` grant there are the lakehouse's
administrator's to declare (docs/DEPLOY.md § What the workbench needs from a lakehouse), and neither is created here. The
Job runs as soon as the release is applied, whether or not they stand yet, so the loader first waits for both (:func:`await_own_namespace`, ``--wait-seconds``):
until they are in place the catalog refuses the namespace's create 404 (the warehouse's names are absent) or 403 (no
grant), and the loader asks again, saying what it waits for, and fails naming them once the wait is spent. The token is the
loader's own: its pod's projected ServiceAccount token for the lakehouse's audience, which the lakehouse names
`kubernetes~system:serviceaccount:<ns>:<sa>`, read from its file before every catalog call (`ServiceToken`,
`connect_catalog`), so a token the kubelet rotated during a run is the next call's.
"""

from __future__ import annotations

import argparse
import re
import sys
import time
from enum import StrEnum
from pathlib import Path
from typing import Final

import lance
import pyarrow as pa
from lance.commit import CommitConflictError
from lance_namespace import (
    ConcurrentModificationError,
    CreateNamespaceRequest,
    CreateTableRequest,
    DescribeTableRequest,
    LanceNamespace,
    NamespaceAlreadyExistsError,
    NamespaceExistsRequest,
    NamespaceNotFoundError,
    PermissionDeniedError,
    TableAlreadyExistsError,
    TableNotFoundError,
)
from pydantic import BaseModel, Field

from scripts.seed_demo_corpus import DATASETS, DemoDataset, finds_phrases, renew_table
from workbench.governed.token_exchange import ServiceToken
from workbench.lancekit.catalog import connect_catalog
from workbench.naming import CATALOG_DELIMITER


#: The schema-metadata key each table the loader creates carries: its own mark (:func:`mark_of`), which no catalog
#: reserves and no reader of the table needs.
LOADED_BY: Final = "workbench.demo_loader"
#: The column of a dataset's row table its full-text index is on.
TEXT: Final = "text"


class TableState(StrEnum):
    """A table's state, as the catalog's version list tells it."""

    ABSENT = "absent"
    DECLARED = "declared"
    VERSIONED = "versioned"


class LoadReport(BaseModel):
    """What one run did: each write it made, and each table it left as it is or could not handle and why, each said as it
    happens (on stdout and stderr), so the Job's log shows how far a run that was cut short came."""

    written: list[str] = Field(default_factory=list)
    left: list[str] = Field(default_factory=list)

    def wrote(self, line: str) -> None:
        self.written.append(line)
        print(line, flush=True)

    def leave(self, line: str) -> None:
        self.left.append(line)
        print(line, file=sys.stderr, flush=True)


def load(client: LanceNamespace, namespace: list[str]) -> LoadReport:
    """Bring each demo dataset under ``namespace`` to its definition, writing only what is missing.

    A dataset or table whose handling raises is named in the report with what it raised, and the run goes on with the
    rest: one bad table never hides the others."""
    report = LoadReport()
    _ensure_namespace(client, namespace)
    for name, build in DATASETS.items():
        dataset = build()
        try:
            _ensure_namespace(client, [*namespace, name])
        except Exception as exc:  # one dataset's failure is reported, and the others are still loaded
            report.leave(f"failed: {CATALOG_DELIMITER.join([*namespace, name])}: {type(exc).__name__}: {exc}")
            continue
        for table in dataset.tables:
            table_id = [*namespace, name, table]
            try:
                _converge(client, table_id, name, table, dataset, report=report)
            except Exception as exc:  # one table's failure is reported, and the others are still loaded
                report.leave(f"failed: {CATALOG_DELIMITER.join(table_id)}: {type(exc).__name__}: {exc}")
    return report


def mark_of(name: str, table: str, version: int) -> str:
    """The mark of ``table`` of the dataset ``name`` as ``version`` of its definition writes it: ``<name>/<table>``, and
    from the second on ``@<version>`` after it."""
    return f"{name}/{table}" if version == 1 else f"{name}/{table}@{version}"


def _converge(client: LanceNamespace, table_id: list[str], name: str, table: str, dataset: DemoDataset, *, report: LoadReport) -> None:
    """Bring the table at ``table_id`` to ``table`` of ``dataset``, the definition ``name``: its rows, its mark, and its
    full-text index where it is the dataset's text table."""
    data, mark = dataset.tables[table], mark_of(name, table, dataset.version)
    named = CATALOG_DELIMITER.join(table_id)
    state = table_state(client, table_id)
    if state is not TableState.VERSIONED:
        # A declared table holding no version holds nothing to overwrite: `CreateTable` writes its first version into
        # the declaration, as the catalog's create door does for any declared table.
        marked = data.replace_schema_metadata({**(data.schema.metadata or {}), LOADED_BY: mark})
        try:
            client.create_table(CreateTableRequest(id=table_id, mode="create"), _ipc(marked))
        except (TableAlreadyExistsError, ConcurrentModificationError):
            # Another run wrote it since it was read (a catalog refuses the create as existing, or as concurrent with the
            # other's): judged below as any table that holds a version.
            if table_state(client, table_id) is not TableState.VERSIONED:
                raise
        else:
            filled = " into its declaration, which held no version" if state is TableState.DECLARED else ""
            report.wrote(f"created {named} ({data.num_rows} rows){filled}")
    ds = lance.dataset(namespace_client=client, table_id=table_id)
    if (why := _not_as_defined(ds, mark, data)) is not None:
        report.leave(f"left as it is: {named}: {why}")
        return
    if _mark(ds) != mark:
        if others := _left(client, table_id[:-1], name, dataset):
            together = f"a dataset's tables are brought to version {dataset.version} of their definition together"
            report.leave(f"left as it is: {named}: {together}, and not all are as the loader wrote them: {', '.join(others)}")
            return
        renew_table(client, table_id, data, dataset.keys[table])
        ds = lance.dataset(namespace_client=client, table_id=table_id)
        ds.update_schema_metadata({LOADED_BY: mark})
        report.wrote(f"renewed {named} ({data.num_rows} rows)")
    if table == dataset.text_table and not finds_phrases(ds):
        try:
            ds.create_scalar_index(TEXT, "INVERTED", with_position=True)
        except CommitConflictError:
            # Another run's index committed first: it is there now, or this raises.
            if not finds_phrases(lance.dataset(namespace_client=client, table_id=table_id)):
                raise
        except RuntimeError as exc:
            if not is_commit_outcome_unknown(exc):
                raise
            if not finds_phrases(lance.dataset(namespace_client=client, table_id=table_id)):
                raise IndexNotCommittedError(
                    f"the catalog did not commit its index on {TEXT}: pylance could not tell whether the commit applied, and the table holds no "
                    "such index (a refusal's reason is in Lance's warning in this log)"
                ) from exc
            report.wrote(f"indexed {named} on {TEXT}")
        else:
            report.wrote(f"indexed {named} on {TEXT}")


#: How pylance 15.0.0 words a commit whose outcome it could not tell (``lance-table-runtime`` ``commit/transaction.rs``):
#: ``Commit result for version <n> is unknown: the commit may or may not have been applied; ...``.
COMMIT_OUTCOME_UNKNOWN: Final = re.compile(r"Commit result for version \d+ is unknown")


class IndexNotCommittedError(RuntimeError):
    """An index the catalog did not commit, read back from the table after pylance could not tell the commit's outcome."""


def is_commit_outcome_unknown(exc: RuntimeError) -> bool:
    """Whether ``exc`` is pylance saying a commit's outcome is unknown, which only reading the table settles."""
    return COMMIT_OUTCOME_UNKNOWN.search(str(exc)) is not None


def table_state(client: LanceNamespace, table_id: list[str]) -> TableState:
    """The state of the table at ``table_id``: absent, declared and holding no version, or holding versions.

    Asked of `DescribeTable` with ``check_declared``, which the spec answers with ``is_only_declared``
    (`lance_docs/ns_catalog/spec.yaml` DescribeTableRequest; Sjöbod's describe judges it from the store, and lance's `dir`
    catalog answers it too, measured 2026-11-30 on pylance 13.0.0). Only a 404 is absent: any other refusal (a 403)
    raises, and the table is reported as failed."""
    try:
        described = client.describe_table(DescribeTableRequest(id=table_id, check_declared=True, vend_credentials=False))
    except TableNotFoundError:
        return TableState.ABSENT
    return TableState.DECLARED if described.is_only_declared else TableState.VERSIONED


def _ipc(table: pa.Table) -> bytes:
    """``table`` as the Arrow IPC stream `CreateTable` takes as its body."""
    sink = pa.BufferOutputStream()
    with pa.ipc.new_stream(sink, table.schema) as writer:
        writer.write_table(table)
    return sink.getvalue().to_pybytes()


#: How often the loader asks again while its warehouse or its grant there is not in place.
WAIT_POLL_SECONDS: Final = 2.0


class NotInPlaceError(Exception):
    """The loader's warehouse, or its ``writer`` grant there, was not in place within the wait."""


def await_own_namespace(client: LanceNamespace, namespace: list[str], *, wait_seconds: float) -> None:
    """Create the namespace every dataset is under, asking again every :data:`WAIT_POLL_SECONDS` while the catalog refuses
    it for a warehouse that does not stand yet (404) or a grant not yet made (403), and saying so on stdout whenever the
    refusal changes.

    Raises:
        NotInPlaceError: Still refused once ``wait_seconds`` have passed, naming the warehouse and the last refusal.
    """
    warehouse = namespace[0]
    deadline = time.monotonic() + wait_seconds
    said: str | None = None
    while True:
        try:
            _ensure_namespace(client, namespace)
            return
        except (PermissionDeniedError, NamespaceNotFoundError) as exc:
            refusal = f"{type(exc).__name__}: {exc}"
            left = deadline - time.monotonic()
            if left <= 0:
                missing = f"the warehouse {warehouse!r}, or this pod's writer grant on it, was not in place within {wait_seconds:g} s"
                raise NotInPlaceError(f"{missing}: {refusal}") from exc
            if refusal != said:
                print(f"waiting for the warehouse {warehouse!r} and this pod's writer grant on it: {refusal}", flush=True)
                said = refusal
            time.sleep(min(WAIT_POLL_SECONDS, left))


def _ensure_namespace(client: LanceNamespace, namespace: list[str]) -> None:
    """Create each level of ``namespace`` below its warehouse that the catalog lacks."""
    for depth in range(2, len(namespace) + 1):
        try:
            client.namespace_exists(NamespaceExistsRequest(id=namespace[:depth]))
        except NamespaceNotFoundError:
            try:
                client.create_namespace(CreateNamespaceRequest(id=namespace[:depth]))
            except (NamespaceAlreadyExistsError, ConcurrentModificationError):
                # Another run created it between the two calls: it is there, or this raises.
                client.namespace_exists(NamespaceExistsRequest(id=namespace[:depth]))


#: The Arrow extension name Lance gives a blob v2 column (`lance_docs/lance/guide/blob.md` § Version Compatibility).
BLOB_V2: Final = "lance.blob.v2"


def columns(schema: pa.Schema) -> list[tuple[str, str]]:
    """What a table's columns must agree on with its definition: each one's name and type, and nothing a writer or the
    store adds (field and schema metadata, encodings). A blob v2 column is its extension name, whether it reads as
    Lance's extension type or as its storage struct marked by ``ARROW:extension:name``, as a reader without the
    extension registered sees it."""
    return [(field.name, BLOB_V2 if _is_blob(field) else str(field.type)) for field in schema]


def _is_blob(field: pa.Field) -> bool:
    return getattr(field.type, "extension_name", None) == BLOB_V2 or (field.metadata or {}).get(b"ARROW:extension:name") == BLOB_V2.encode()


def _mark(ds: lance.LanceDataset) -> str | None:
    carried = (ds.schema.metadata or {}).get(LOADED_BY.encode())
    return None if carried is None else carried.decode()


def _not_as_defined(ds: lance.LanceDataset, mark: str, data: pa.Table) -> str | None:
    """Why the table ``ds`` is not the loader's table ``mark``, of any version of its definition, with the columns and as
    many rows as ``data``, or ``None`` when it is."""
    carried = _mark(ds)
    if carried is None:
        return f"the loader did not create it (no {LOADED_BY} mark)"
    if carried.partition("@")[0] != mark.partition("@")[0]:
        return f"its {LOADED_BY} mark names {carried!r}"
    if columns(ds.schema) != columns(data.schema):
        return "its columns are not its definition's"
    if (rows := ds.count_rows()) != data.num_rows:
        return f"it holds {rows} rows, and its definition {data.num_rows}"
    return None


def _left(client: LanceNamespace, namespace: list[str], name: str, dataset: DemoDataset) -> list[str]:
    """The tables of ``dataset``, the definition ``name``, that hold a version under ``namespace`` and are not as the
    loader writes them."""
    left: list[str] = []
    for table, data in dataset.tables.items():
        table_id = [*namespace, table]
        if table_state(client, table_id) is not TableState.VERSIONED:
            continue
        ds = lance.dataset(namespace_client=client, table_id=table_id)
        if _not_as_defined(ds, mark_of(name, table, dataset.version), data) is not None:
            left.append(table)
    return left


def main() -> None:
    parser = argparse.ArgumentParser(prog="load_demo_lakehouse", description="Load the demo datasets into a lakehouse through its catalog's doors.")
    parser.add_argument("--catalog", required=True, help="the catalog's REST door")
    parser.add_argument("--namespace", required=True, help="<warehouse>$<namespace>: the namespace the datasets are loaded under")
    parser.add_argument("--token-file", required=True, type=Path, help="the pod's projected ServiceAccount token for the lakehouse's audience")
    parser.add_argument(
        "--wait-seconds", type=float, default=0.0, help="how long to wait for the warehouse and this pod's writer grant there (default: ask once)"
    )
    args = parser.parse_args()
    namespace = args.namespace.split(CATALOG_DELIMITER)
    if len(namespace) < 2 or not all(namespace):
        parser.error(f"--namespace {args.namespace!r} is not <warehouse>{CATALOG_DELIMITER}<namespace>")
    own = ServiceToken(path=args.token_file)
    client = connect_catalog(args.catalog, token=own.read)
    try:
        await_own_namespace(client, namespace, wait_seconds=args.wait_seconds)
        report = load(client, namespace)
    except NotInPlaceError as exc:
        raise SystemExit(f"load_demo_lakehouse: {CATALOG_DELIMITER.join(namespace)}: {exc}") from exc
    except Exception as exc:  # the namespace every dataset is under could not be made: said in one line
        raise SystemExit(f"load_demo_lakehouse: {CATALOG_DELIMITER.join(namespace)}: {type(exc).__name__}: {exc}") from exc
    if report.left:
        raise SystemExit(1)
    if not report.written:
        print(f"{args.namespace} holds every demo dataset: nothing written")


if __name__ == "__main__":
    main()
