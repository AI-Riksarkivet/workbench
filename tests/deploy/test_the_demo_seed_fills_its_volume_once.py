"""The chart's demo Job fills its volume once per dataset: a run writes each demo dataset the volume lacks and leaves
every one it holds as it is.

The Job (`chart/templates/demo.yaml`) runs `scripts/seed_demo_corpus.py --once <volume>` on every release that changes
its spec, so a reinstall or an upgrade from git must converge on the data already there: add a dataset the seeder
learned since, and never rewrite tables a person's annotations name. Driven as the Job runs it: the seeder as a process
over one directory, every file under it read before and after the run.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import lance
import lance_namespace
from lance_namespace import DropNamespaceRequest, DropTableRequest

from scripts.seed_demo_corpus import fresh_table, pages_dataset
from workbench.lancekit.descriptor import DESCRIPTOR_METADATA_KEY


ROOT = Path(__file__).resolve().parents[2]


def _seed_once(volume: Path) -> subprocess.CompletedProcess[str]:
    return _started(volume).communicate_result()


class _Run(subprocess.Popen[str]):
    def communicate_result(self) -> subprocess.CompletedProcess[str]:
        out, err = self.communicate(timeout=300)
        return subprocess.CompletedProcess(self.args, self.returncode, out, err)


def _started(volume: Path) -> _Run:
    """The seeder as the Job runs it, started and not waited for."""
    return _Run([sys.executable, str(ROOT / "scripts/seed_demo_corpus.py"), "--once", str(volume)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def _files(volume: Path) -> dict[str, tuple[int, int]]:
    return {str(path.relative_to(volume)): (path.stat().st_size, path.stat().st_mtime_ns) for path in sorted(volume.rglob("*")) if path.is_file()}


def test_a_second_seed_over_a_filled_volume_writes_nothing_and_exits_zero(tmp_path: Path) -> None:
    volume = tmp_path / "demo"
    first = _seed_once(volume)
    filled = _files(volume)

    second = _seed_once(volume)

    assert first.returncode == 0, first.stderr
    assert {name.split("/")[0] for name in filled} == {".seeded.d", ".seeding.lock", "archive", "lakehouse", "loose"}
    assert (second.returncode, second.stdout.strip()) == (0, f"{volume} holds every demo dataset (.seeded.d): nothing written")
    assert _files(volume) == filled


def test_a_volume_an_earlier_seeder_filled_gets_the_datasets_it_lacks_and_keeps_the_rest(tmp_path: Path) -> None:
    """A volume an earlier seeder filled at some commit: one `.seeded` file, and only the datasets that seeder knew. Here
    it wrote neither the letters nor the films (whatever it knew, the run reads what the volume holds, never a list). A
    first conversion is cut short part way through marking and leaves the old file; the next writes those two, keeps
    every other file byte for byte, leaves a marker per dataset and removes the old file last."""
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    shutil.rmtree(volume / ".seeded.d")
    (volume / ".seeded").write_text("seeded by scripts/seed_demo_corpus.py\n", encoding="utf-8")
    lakehouse = lance_namespace.connect("dir", {"root": str(volume / "lakehouse")})
    for namespace, tables in (("letters", ["paragraphs"]), ("films", ["films", "shots"])):
        for table in tables:
            lakehouse.drop_table(DropTableRequest(id=["demo", namespace, table]))
        lakehouse.drop_namespace(DropNamespaceRequest(id=["demo", namespace]))
    # The directory catalog's own manifest records the tables the run adds: every other file is a dataset's, and is kept.
    kept = {name: stat for name, stat in _files(volume).items() if not name.startswith((".seeded", "lakehouse/__manifest/", ".seeding"))}

    # A conversion cut short: the corpus's new marker cannot be written (a directory stands in its place), so the run
    # stops part way through marking; the earlier seeder's file must still be there for the next run to convert from.
    (volume / ".seeded.d" / "lakehouse-corpus").mkdir(parents=True)
    cut_short = _seed_once(volume)
    still_marked = (volume / ".seeded").is_file()
    (volume / ".seeded.d" / "lakehouse-corpus").rmdir()

    run = _seed_once(volume)

    after = _files(volume)
    assert (cut_short.returncode != 0, still_marked) == (True, True), cut_short.stdout
    assert run.returncode == 0, run.stderr
    assert [line for line in run.stdout.splitlines() if line.startswith("seeded")] == [
        "seeded lakehouse demo$films",
        "seeded lakehouse demo$letters",
        "seeded lakehouse time bases (already there)",
    ]
    assert {name: stat for name, stat in after.items() if name in kept} == kept
    assert not (volume / ".seeded").exists(), "the earlier seeder's file outlived the conversion"
    assert sorted(path.name for path in (volume / ".seeded.d").iterdir()) == [
        "archive",
        "lakehouse-corpus",
        "lakehouse-corpus-graph-v1",
        "lakehouse-corpus-large-sheet",
        "lakehouse-corpus-sampling",
        "lakehouse-corpus-vectors",
        "lakehouse-films",
        "lakehouse-letters",
        "lakehouse-recordings",
        "lakehouse-time-bases",
        "loose",
    ]


def test_two_seeds_at_once_write_each_dataset_once(tmp_path: Path) -> None:
    """Two Jobs over one empty volume (a reinstall while the first still runs): the second waits for the first's lock and
    finds every dataset marked, so each is written once and the volume reads as one seed left it."""
    volume = tmp_path / "demo"
    first, second = _started(volume), _started(volume)

    runs = [first.communicate_result(), second.communicate_result()]

    assert [r.returncode for r in runs] == [0, 0], [r.stderr for r in runs]
    written = sorted(line for r in runs for line in r.stdout.splitlines() if line.startswith("seeded"))
    assert len(written) == 11 and len(set(written)) == 11, written
    assert sorted(path.name for path in (volume / ".seeded.d").iterdir()) == [
        "archive",
        "lakehouse-corpus",
        "lakehouse-corpus-graph-v1",
        "lakehouse-corpus-large-sheet",
        "lakehouse-corpus-sampling",
        "lakehouse-corpus-vectors",
        "lakehouse-films",
        "lakehouse-letters",
        "lakehouse-recordings",
        "lakehouse-time-bases",
        "loose",
    ]


def test_a_corpus_an_earlier_seeder_wrote_gains_its_sampling_columns_in_place(tmp_path: Path) -> None:
    """A volume whose page corpus was written before the seeder gave it a score column and embeddings: the next run adds
    the two columns to the rows that are there, as new versions of the same table, and rewrites no other file."""
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    lakehouse = lance_namespace.connect("dir", {"root": str(volume / "lakehouse")})
    chunks = lance.dataset(namespace_client=lakehouse, table_id=["demo", "corpus", "chunks"])
    pages = chunks.to_table(columns=["doc_id", "chunk_id"]).to_pylist()
    chunks.drop_columns(["model_score", "embedding"])
    (volume / ".seeded.d" / "lakehouse-corpus-sampling").unlink()
    before = chunks.version
    kept = {name: stat for name, stat in _files(volume).items() if "corpus$chunks" not in name and not name.startswith((".seeded", ".seeding"))}

    run = _seed_once(volume)

    after = lance.dataset(namespace_client=lakehouse, table_id=["demo", "corpus", "chunks"])
    rows = after.to_table(columns=["doc_id", "chunk_id", "model_score", "embedding"]).to_pylist()
    assert (run.returncode, run.stdout.strip()) == (0, "seeded lakehouse demo$corpus sampling columns (added to its rows)")
    assert [{"doc_id": r["doc_id"], "chunk_id": r["chunk_id"]} for r in rows] == pages
    assert all(len(r["embedding"]) == 16 for r in rows)
    # Every fourth page of a volume is one a pipeline has not scored.
    assert [r["model_score"] is None for r in rows] == [r["chunk_id"] % 4 == 3 for r in rows]
    assert after.version > before
    assert {name: stat for name, stat in _files(volume).items() if name in kept} == kept


def test_a_corpus_an_earlier_seeder_wrote_gains_the_synthetic_graph_and_keeps_every_table_an_item_is_sent_from(tmp_path: Path) -> None:
    """A volume whose page corpus holds the definition's ten-entity graph, as every seeder before the synthetic one left
    it: the next run writes the synthetic graph's entities, relationships and mentions in their place, and leaves every
    other file, the corpus's pages, documents and graph chunks among them, byte for byte."""
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    lakehouse = lance_namespace.connect("dir", {"root": str(volume / "lakehouse")})
    small = pages_dataset().tables
    graph = ("kg_entities", "kg_relationships", "kg_mentions")
    for table in graph:
        fresh_table(lakehouse, ["demo", "corpus", table], small[table])
    (volume / ".seeded.d" / "lakehouse-corpus-graph-v1").unlink()
    kept = {
        name: stat
        for name, stat in _files(volume).items()
        if not any(f"corpus${table}" in name for table in graph) and not name.startswith((".seeded", ".seeding", "lakehouse/__manifest/"))
    }

    run = _seed_once(volume)

    held = {table: lance.dataset(namespace_client=lakehouse, table_id=["demo", "corpus", table]).count_rows() for table in graph}
    assert (run.returncode, run.stdout.strip()) == (
        0,
        "seeded lakehouse demo$corpus synthetic graph v1, 3,000 entities, 4,968 relationships, 7,901 mentions (written)",
    ), run.stderr
    assert held == {"kg_entities": 3000, "kg_relationships": 4968, "kg_mentions": 7901}
    assert {name: stat for name, stat in _files(volume).items() if name in kept} == kept


def test_recordings_and_films_an_earlier_seeder_wrote_gain_their_time_bases_in_place(tmp_path: Path) -> None:
    """A volume whose recordings and films were written before the seeder gave them a time base: the next run adds each
    one's two int32 columns to the documents that are there and names them in its stamp, as new versions of the same
    tables, and rewrites no other file."""
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    lakehouse = lance_namespace.connect("dir", {"root": str(volume / "lakehouse")})
    timed = {"recordings": ("recordings", "segments", "sample_num", "sample_den"), "films": ("films", "shots", "frame_num", "frame_den")}
    documents: dict[str, list[str]] = {}
    for name, (table, stamped, num, den) in timed.items():
        held = lance.dataset(namespace_client=lakehouse, table_id=["demo", name, table])
        documents[name] = held.to_table(columns=["doc_id"]).column("doc_id").to_pylist()
        held.drop_columns([num, den])
        stamp = lance.dataset(namespace_client=lakehouse, table_id=["demo", name, stamped])
        declared = json.loads((stamp.schema.metadata or {})[DESCRIPTOR_METADATA_KEY])
        stamp.update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): json.dumps(declared | {"document": declared["document"] | {"time_base": None}})})
    (volume / ".seeded.d" / "lakehouse-time-bases").unlink()
    kept = {
        name: stat
        for name, stat in _files(volume).items()
        if not any(f"{n}${t}" in name for n, (table, stamped, _num, _den) in timed.items() for t in (table, stamped))
        and not name.startswith((".seeded", ".seeding"))
    }

    run = _seed_once(volume)

    assert (run.returncode, run.stdout.strip()) == (0, "seeded lakehouse time bases (added to demo$recordings, demo$films)"), run.stderr
    for name, (table, stamped, num, den) in timed.items():
        rows = lance.dataset(namespace_client=lakehouse, table_id=["demo", name, table]).to_table(columns=["doc_id", num, den])
        stamp = json.loads((lance.dataset(namespace_client=lakehouse, table_id=["demo", name, stamped]).schema.metadata or {})[DESCRIPTOR_METADATA_KEY])
        assert (rows.column("doc_id").to_pylist(), str(rows.schema.field(num).type), str(rows.schema.field(den).type)) == (documents[name], "int32", "int32")
        assert stamp["document"]["time_base"] == {"num": num, "den": den}
    assert {(r["frame_num"], r["frame_den"]) for r in rows.to_pylist()} == {(1, 25)}, "every film holds its 1/25"
    assert {name: stat for name, stat in _files(volume).items() if name in kept} == kept
