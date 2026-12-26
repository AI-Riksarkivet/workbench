"""The demo loader fills a lakehouse with the demo datasets through its catalog's doors, and converges on them.

The chart's development Job (`chart/templates/demo-lakehouse.yaml`) runs `python -m scripts.load_demo_lakehouse` as the
loader's own pod against Sjöbod's catalog. Here the catalog is the stand-in lakehouse (`tests/stand_in_lakehouse.py`:
pylance's REST adapter over a directory catalog, admitting only a cluster's ServiceAccount token for the catalog's
audience, as Sjöbod does), so the loader runs as the Job runs it: a process that presents its projected token, read from
its file, and writes with stock pylance. What the stand-in does not do is Sjöbod's: it vends no credential, judges no
commit at `version/create` and keeps no ownership, so those are read back on the development estate's live run.
"""

from __future__ import annotations

import subprocess
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from urllib.parse import urlsplit

import lance
import pyarrow as pa
import pytest
from lance_namespace import (
    CreateNamespaceRequest,
    DeclareTableRequest,
    DescribeTableRequest,
    DropTableRequest,
    LanceNamespace,
    ListNamespacesRequest,
    ListTablesRequest,
)

from scripts.load_demo_lakehouse import LOADED_BY, TableState, columns, table_state
from scripts.seed_demo_corpus import DATASETS, DemoDataset, recordings_dataset, spoken_recordings
from tests.identity import ServiceAccountIssuer
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from tests.tones import toned
from workbench.lancekit.catalog import connect_catalog
from workbench.lancekit.descriptor import DESCRIPTOR_METADATA_KEY


ROOT = Path(__file__).resolve().parents[2]
NAMESPACE = ["workbench-demo", "demo"]
#: The keys only the lakehouse writes (Sjöbod's reserved `lineage.*` and `sjobod.*`) and the workbench's descriptor stamp.
NEVER_WRITTEN = ("lineage.", "sjobod.", DESCRIPTOR_METADATA_KEY.decode())


#: The loader Job's ServiceAccount (`<release>-demo-load`), which the lakehouse's writer grant on `workbench-demo` names (`deploy/lakehouse-tenant.yaml`).
LOADER_ACCOUNT = "workbench-demo-load"


@pytest.fixture
def lakehouse(tmp_path: Path, cluster: ServiceAccountIssuer) -> Iterator[StandInLakehouse]:
    """The catalog's REST door over a directory catalog that holds the warehouse `workbench-demo`, as a lakehouse holds it."""
    with stand_in_lakehouse(tmp_path / "lakehouse", cluster) as running:
        connect_catalog(running.inside, token=None).create_namespace(CreateNamespaceRequest(id=["workbench-demo"]))
        yield running


@pytest.fixture
def command(lakehouse: StandInLakehouse, tmp_path: Path) -> list[str]:
    """The loader's command line as the Job runs it, its pod's projected token a file."""
    token = lakehouse.projected(LOADER_ACCOUNT, tmp_path / "identity" / "token")
    # fmt: off
    return [
        sys.executable, "-m", "scripts.load_demo_lakehouse",
        "--catalog", lakehouse.url, "--namespace", "$".join(NAMESPACE), "--token-file", str(token.path),
    ]
    # fmt: on


@pytest.fixture
def load(command: list[str]) -> Callable[[], subprocess.CompletedProcess[str]]:
    """The loader run to its end."""
    return lambda: subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=300, check=False)


@pytest.fixture
def client(lakehouse: StandInLakehouse) -> LanceNamespace:
    return connect_catalog(lakehouse.inside, token=None)


@pytest.fixture(scope="module")
def definitions() -> dict[str, DemoDataset]:
    return {name: build() for name, build in DATASETS.items()}


def _table(client: LanceNamespace, dataset: str, table: str) -> lance.LanceDataset:
    return lance.dataset(namespace_client=client, table_id=[*NAMESPACE, dataset, table])


def _versions(client: LanceNamespace, definitions: dict[str, DemoDataset]) -> dict[str, int]:
    return {f"{name}${table}": _table(client, name, table).version for name, dataset in definitions.items() for table in dataset.tables}


def _blobs(schema: pa.Schema) -> list[str]:
    """The blob columns of ``schema``: Lance's blob v2 extension type, whose cells are read with `take_blobs`."""
    return [field.name for field in schema if isinstance(field.type, pa.BaseExtensionType)]


def test_a_first_load_writes_the_four_datasets_unstamped_and_a_second_writes_nothing(
    load: Callable[[], subprocess.CompletedProcess[str]], client: LanceNamespace, lakehouse: StandInLakehouse, definitions: dict[str, DemoDataset]
) -> None:
    first = load()
    loaded = _versions(client, definitions)

    second = load()

    assert first.returncode == 0, first.stderr
    for name, dataset in definitions.items():
        assert sorted(client.list_tables(ListTablesRequest(id=[*NAMESPACE, name])).tables or []) == sorted(dataset.tables)
        for table, defined in dataset.tables.items():
            ds = _table(client, name, table)
            blobs = _blobs(defined.schema)
            plain = [column for column in defined.column_names if column not in blobs]
            assert ds.schema.equals(defined.schema, check_metadata=False), f"{name}${table}"
            assert ds.to_table(columns=plain).equals(defined.select(plain)), f"{name}${table}"
            # Each cell holds the same kind of file as the definition's (its first bytes; the films are encoded anew on
            # each build, so their bytes differ from one build to the next), and none is empty.
            for column in blobs:
                read = [None if blob is None else blob.readall()[:4] for blob in ds.take_blobs(column, indices=list(range(defined.num_rows)))]
                assert read == [cell["data"][:4] for cell in defined.column(column).to_pylist()], f"{name}${table}.{column}"
            written = {key.decode() for key in ds.schema.metadata or {}} | {key.decode() for field in ds.schema for key in field.metadata or {}}
            assert [key for key in written if key.startswith(NEVER_WRITTEN)] == [], f"{name}${table}"
            # The recordings' definition is its second version.
            assert (ds.schema.metadata or {})[LOADED_BY.encode()].decode() == f"{name}/{table}" + ("@2" if name == "recordings" else "")
        assert [(ix.field_names, ix.details["with_position"]) for ix in _table(client, name, dataset.text_table).describe_indices()] == [(["text"], True)]
    # The model loop's inputs, as the demo source carries them: a score by its model on most pages, an embedding on each.
    chunks = _table(client, "corpus", "chunks").to_table(columns=["model_score", "embedding"])
    assert (chunks.column("model_score").null_count, chunks.num_rows) == (1, 10)
    assert chunks.schema.field("embedding").type == pa.list_(pa.float32(), 16)
    assert set(lakehouse.principals) == {f"kubernetes~system:serviceaccount:workbench:{LOADER_ACCOUNT}"}, "the loader wrote as its own pod"
    assert (second.returncode, second.stdout.strip(), second.stderr) == (0, "workbench-demo$demo holds every demo dataset: nothing written", "")
    assert _versions(client, definitions) == loaded


def test_a_load_cut_short_is_finished_and_nothing_it_wrote_is_written_again(
    load: Callable[[], subprocess.CompletedProcess[str]], client: LanceNamespace, definitions: dict[str, DemoDataset]
) -> None:
    """A run stopped part way leaves whole tables (one create is one commit) and may leave a table without its index, and
    an earlier loader's index finds no phrase: the next run writes what is missing and nothing else."""
    assert load().returncode == 0
    client.drop_table(DropTableRequest(id=[*NAMESPACE, "films", "films"]))
    segments = _table(client, "recordings", "segments")
    segments.drop_index(segments.describe_indices()[0].name)
    _table(client, "corpus", "chunks").create_scalar_index("text", "INVERTED")
    kept = _versions(client, {name: dataset for name, dataset in definitions.items() if name != "films"})
    del kept["recordings$segments"], kept["corpus$chunks"]

    run = load()

    assert (run.returncode, run.stderr) == (0, "")
    assert run.stdout.splitlines() == [
        "indexed workbench-demo$demo$corpus$chunks on text",
        "indexed workbench-demo$demo$recordings$segments on text",
        "created workbench-demo$demo$films$films (2 rows)",
    ]
    assert {table: version for table, version in _versions(client, definitions).items() if table in kept} == kept


def test_recordings_an_earlier_loader_wrote_in_tones_gain_their_speech_in_place(
    load: Callable[[], subprocess.CompletedProcess[str]], client: LanceNamespace, definitions: dict[str, DemoDataset]
) -> None:
    """The recordings as a loader of their definition's first version left them, a steady tone in place of each voice and
    marks that name no version: the next run brings their rows to the definition's and marks them with its version, and
    the run after it writes nothing. While one of the three is not as the loader wrote it, all are left: the moments two
    hold are those of the sound the third does."""
    assert load().returncode == 0
    tones = recordings_dataset([toned(one) for one in spoken_recordings()])
    for table, data in tones.tables.items():
        table_id = [*NAMESPACE, "recordings", table]
        client.drop_table(DropTableRequest(id=table_id))
        marked = data.replace_schema_metadata({LOADED_BY: f"recordings/{table}"})
        lance.write_dataset(marked, namespace_client=client, table_id=table_id, mode="create", data_storage_version="2.2", enable_stable_row_ids=True)
    _table(client, "recordings", "segments").create_scalar_index("text", "INVERTED", with_position=True)
    _table(client, "recordings", "recordings").add_columns({"note": "'a person added it'"})
    before = _versions(client, definitions)

    held = load()

    together = "a dataset's tables are brought to version 2 of their definition together, and not all are as the loader wrote them: recordings"
    assert (held.returncode, held.stdout) == (1, "")
    assert held.stderr.splitlines() == [
        f"left as it is: workbench-demo$demo$recordings$segments: {together}",
        f"left as it is: workbench-demo$demo$recordings$turns: {together}",
        "left as it is: workbench-demo$demo$recordings$recordings: its columns are not its definition's",
    ]
    assert _versions(client, definitions) == before

    _table(client, "recordings", "recordings").drop_columns(["note"])
    others = _versions(client, {name: dataset for name, dataset in definitions.items() if name != "recordings"})

    run = load()
    renewed = _versions(client, definitions)
    again = load()

    assert (run.returncode, run.stderr) == (0, "")
    assert run.stdout.splitlines() == [
        "renewed workbench-demo$demo$recordings$segments (8 rows)",
        "renewed workbench-demo$demo$recordings$turns (8 rows)",
        "renewed workbench-demo$demo$recordings$recordings (3 rows)",
    ]
    for table, defined in definitions["recordings"].tables.items():
        ds, order = _table(client, "recordings", table), [(key, "ascending") for key in tones.keys[table]]
        plain = [column for column in defined.column_names if column not in _blobs(defined.schema)]
        assert ds.to_table(columns=plain).sort_by(order).equals(defined.select(plain).sort_by(order)), table
        assert (ds.schema.metadata or {})[LOADED_BY.encode()] == f"recordings/{table}@2".encode()
    sounds = _table(client, "recordings", "recordings").take_blobs("audio", indices=[0, 1, 2])
    assert [None if blob is None else blob.readall()[:4] for blob in sounds] == [b"fLaC"] * 3
    assert (again.returncode, again.stdout.strip(), again.stderr) == (0, "workbench-demo$demo holds every demo dataset: nothing written", "")
    assert _versions(client, definitions) == renewed
    assert {table: version for table, version in renewed.items() if table in others} == others


def _not_the_loaders(client: LanceNamespace, load: Callable[[], subprocess.CompletedProcess[str]]) -> str:
    del load
    for depth in (2, 3):
        client.create_namespace(CreateNamespaceRequest(id=[*NAMESPACE, "letters"][:depth]))
    lance.write_dataset(pa.table({"note": ["a person's own"]}), namespace_client=client, table_id=[*NAMESPACE, "letters", "paragraphs"], mode="create")
    return "left as it is: workbench-demo$demo$letters$paragraphs: the loader did not create it (no workbench.demo_loader mark)"


def _other_rows(client: LanceNamespace, load: Callable[[], subprocess.CompletedProcess[str]]) -> str:
    assert load().returncode == 0
    _table(client, "letters", "paragraphs").delete("chunk_id = 1")
    return "left as it is: workbench-demo$demo$letters$paragraphs: it holds 2 rows, and its definition 3"


def _other_columns(client: LanceNamespace, load: Callable[[], subprocess.CompletedProcess[str]]) -> str:
    assert load().returncode == 0
    _table(client, "letters", "paragraphs").add_columns({"note": "'a person added it'"})
    return "left as it is: workbench-demo$demo$letters$paragraphs: its columns are not its definition's"


@pytest.mark.parametrize(
    "arrange",
    [
        pytest.param(_not_the_loaders, id="not-the-loaders"),
        pytest.param(_other_columns, id="other-columns"),
        pytest.param(_other_rows, id="other-rows"),
    ],
)
def test_a_table_the_loader_would_rewrite_is_left_as_it_is_and_named(
    arrange: Callable[[LanceNamespace, Callable[[], subprocess.CompletedProcess[str]]], str],
    load: Callable[[], subprocess.CompletedProcess[str]],
    client: LanceNamespace,
    definitions: dict[str, DemoDataset],
) -> None:
    """A table at a demo table's name that is not as the loader writes it is never overwritten, dropped, appended to or
    indexed: the run writes everything else, names it, and fails, so the Job says the lakehouse did not converge."""
    refusal = arrange(client, load)
    before = _table(client, "letters", "paragraphs")
    held = (before.version, before.to_table())

    run = load()

    after = _table(client, "letters", "paragraphs")
    assert (run.returncode, run.stderr.strip()) == (1, refusal)
    assert (after.version, after.to_table()) == held
    others = {name: dataset for name, dataset in definitions.items() if name != "letters"}
    assert sorted(_versions(client, others)) == sorted(f"{name}${table}" for name, dataset in others.items() for table in dataset.tables)


def test_a_declared_table_holding_no_version_is_filled(load: Callable[[], subprocess.CompletedProcess[str]], client: LanceNamespace) -> None:
    """A table declared and never committed at a demo name (a create stopped between its declare and its write, the
    catalog's or a stock writer's): it holds no data, so the loader writes its first version into the declaration, and
    the run converges. The local catalog answers ``is_only_declared`` to a describe with ``check_declared`` and writes a
    create into a declaration, as Sjöbod's describe and create doors do (`tables.py` describe, `creation.py` create, at
    Sjöbod's d778bff6a)."""
    assert load().returncode == 0
    client.drop_table(DropTableRequest(id=[*NAMESPACE, "films", "films"]))
    client.declare_table(DeclareTableRequest(id=[*NAMESPACE, "films", "films"]))
    assert table_state(client, [*NAMESPACE, "films", "films"]) is TableState.DECLARED

    run = load()

    assert (run.returncode, run.stderr) == (0, "")
    assert run.stdout.splitlines() == ["created workbench-demo$demo$films$films (2 rows) into its declaration, which held no version"]
    films = _table(client, "films", "films")
    assert (films.count_rows(), (films.schema.metadata or {})[LOADED_BY.encode()]) == (2, b"films/films")


def test_columns_are_compared_by_name_and_type_alone() -> None:
    """A blob v2 column reads as Lance's extension type or, to a reader without it, as its storage struct marked by its
    extension name; either is the same column, and so is one carrying metadata its writer or the store added. Another
    type is another column."""
    defined = pa.schema([pa.field("doc_id", pa.utf8()), lance.blob_field("image")])
    as_stored = pa.schema(
        [
            pa.field("doc_id", pa.utf8(), metadata={b"lance-encoding:compression": b"zstd"}),
            pa.field("image", defined.field("image").type.storage_type, metadata={b"ARROW:extension:name": b"lance.blob.v2"}),
        ],
        metadata={b"lineage.dataset_id": b"x"},
    )
    retyped = pa.schema([pa.field("doc_id", pa.large_utf8()), lance.blob_field("image")])

    assert (columns(as_stored) == columns(defined), columns(retyped) == columns(defined)) == (True, False)


def test_a_table_that_fails_is_named_and_every_other_is_still_written(load: Callable[[], subprocess.CompletedProcess[str]], client: LanceNamespace) -> None:
    """A table whose handling raises (here its manifest is unreadable) is named with what it raised, and the run goes on:
    the tables after it are still written, and the run fails."""
    assert load().returncode == 0
    location = client.describe_table(DescribeTableRequest(id=[*NAMESPACE, "corpus", "topics"])).location
    assert location is not None
    for manifest in (Path(urlsplit(location).path) / "_versions").glob("*.manifest"):
        manifest.write_bytes(b"")
    client.drop_table(DropTableRequest(id=[*NAMESPACE, "letters", "paragraphs"]))

    run = load()

    assert run.returncode == 1
    assert [line.split(": ")[:2] for line in run.stderr.splitlines()] == [["failed", "workbench-demo$demo$corpus$topics"]], run.stderr
    assert run.stdout.splitlines() == ["created workbench-demo$demo$letters$paragraphs (3 rows)", "indexed workbench-demo$demo$letters$paragraphs on text"]


def test_an_index_the_catalog_refuses_to_commit_fails_its_table_once_saying_so(
    load: Callable[[], subprocess.CompletedProcess[str]], client: LanceNamespace, lakehouse: StandInLakehouse, definitions: dict[str, DemoDataset]
) -> None:
    """The catalog refusing a stock client's commit at ``version/create`` reaches pylance 15 as a commit whose outcome is
    unknown, not as the refusal: the loader reads the table back, finds no index, and fails that table saying the catalog
    did not commit it, once, while every table is still created."""
    lakehouse.refusals = {"version/create": "unsupported manifest feature flags: 262144"}

    run = load()

    indexed = [f"workbench-demo$demo${name}${dataset.text_table}" for name, dataset in definitions.items()]
    failed = [line.split(": ", 2) for line in run.stderr.splitlines() if line.startswith("failed: ")]
    assert run.returncode == 1
    assert sorted(table for _, table, _ in failed) == sorted(indexed), run.stderr
    assert {why.partition(" (")[0] for _, _, why in failed} == {
        "IndexNotCommittedError: the catalog did not commit its index on text: pylance could not tell whether the commit applied, and the table holds no such index"
    }
    assert [
        (_table(client, name, dataset.text_table).version, _table(client, name, dataset.text_table).describe_indices()) for name, dataset in definitions.items()
    ] == [(1, [])] * len(definitions)


def test_two_loads_at_once_write_each_table_once_and_both_succeed(command: list[str], client: LanceNamespace, definitions: dict[str, DemoDataset]) -> None:
    """Two runs over an empty lakehouse (a Job's pod beside another still ending): `CreateTable` refuses a table the other
    created, and the refused run judges it as any table that is there, so each table is created once and both converge."""
    runs = [subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(2)]

    answers = [run.communicate(timeout=300) for run in runs]

    assert [(run.returncode, err) for run, (_, err) in zip(runs, answers, strict=True)] == [(0, ""), (0, "")]
    created = sorted(line for out, _ in answers for line in out.splitlines() if line.startswith("created"))
    assert created == sorted(
        f"created workbench-demo$demo${name}${table} ({data.num_rows} rows)" for name, dataset in definitions.items() for table, data in dataset.tables.items()
    )
    assert [len(_table(client, name, dataset.text_table).describe_indices()) for name, dataset in definitions.items()] == [1] * len(definitions)


def test_a_load_waits_for_its_warehouse_and_its_grant_and_then_writes(
    command: list[str], lakehouse: StandInLakehouse, client: LanceNamespace, definitions: dict[str, DemoDataset]
) -> None:
    """The Job starts as soon as the release is applied, before the lakehouse's administrator has declared its warehouse and its `writer`
    grant: the catalog answers the namespace's create 404 (no warehouse) and then 403 (no grant), and the loader asks again,
    saying what it waits for, until both are in place."""
    lakehouse.refused_next = {"namespace/create": [(404, 1), (403, 15)]}

    run = subprocess.run([*command, "--wait-seconds", "60"], cwd=ROOT, capture_output=True, text=True, timeout=300, check=False)

    assert (run.returncode, run.stderr) == (0, "")
    waited = [line.split(": ", 1)[0] for line in run.stdout.splitlines() if line.startswith("waiting")]
    assert waited == ["waiting for the warehouse 'workbench-demo' and this pod's writer grant on it"] * 2, run.stdout
    assert sorted(f"{name}${table}" for name, dataset in definitions.items() for table in dataset.tables) == sorted(_versions(client, definitions))


def test_a_load_whose_warehouse_never_comes_fails_naming_it_and_writes_nothing(command: list[str], lakehouse: StandInLakehouse, client: LanceNamespace) -> None:
    lakehouse.refused_next = {"namespace/create": [(403, 15)] * 100}

    run = subprocess.run([*command, "--wait-seconds", "3"], cwd=ROOT, capture_output=True, text=True, timeout=300, check=False)

    assert run.returncode == 1
    assert run.stderr.startswith(
        "load_demo_lakehouse: workbench-demo$demo: the warehouse 'workbench-demo', or this pod's writer grant on it, was not in place within 3 s: PermissionDeniedError"
    ), run.stderr
    assert client.list_namespaces(ListNamespacesRequest(id=["workbench-demo"])).namespaces in (None, [])
