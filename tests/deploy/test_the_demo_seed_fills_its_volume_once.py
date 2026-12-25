"""The chart's demo Job fills its volume once per dataset: a run writes each demo dataset the volume lacks and leaves
every one it holds as it is.

The Job (`chart/templates/demo.yaml`) runs `scripts/seed_demo_corpus.py --once <volume>` on every release that changes
its spec, so a reinstall or an upgrade from git must converge on the data already there: add a dataset the seeder
learned since, and never rewrite tables a person's annotations name. Driven as the Job runs it: the seeder as a process
over one directory, every file under it read before and after the run.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import lance
import lance_namespace
import pyarrow as pa
from lance.query import PhraseQuery
from lance_namespace import DropNamespaceRequest, DropTableRequest

from scripts.seed_demo_corpus import fresh_table, pages_dataset, recordings_dataset, seed_dataset, spoken_recordings
from tests.tones import toned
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


def _unindexed(table: lance.LanceDataset) -> int:
    """How many rows of ``table`` its one index does not cover."""
    [index] = table.describe_indices()
    return table.stats.index_stats(index.name)["num_unindexed_rows"]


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
    """A volume filled before the seeder knew the letters and the films: the next run writes those two and marks them, and
    keeps every other file byte for byte."""
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    lakehouse = lance_namespace.connect("dir", {"root": str(volume / "lakehouse")})
    for namespace, tables in (("letters", ["paragraphs"]), ("films", ["films", "shots"])):
        for table in tables:
            lakehouse.drop_table(DropTableRequest(id=["demo", namespace, table]))
        lakehouse.drop_namespace(DropNamespaceRequest(id=["demo", namespace]))
        (volume / ".seeded.d" / f"lakehouse-{namespace}").unlink()
    # The directory catalog's own manifest records the tables the run adds: every other file is a dataset's, and is kept.
    kept = {name: stat for name, stat in _files(volume).items() if not name.startswith(("lakehouse/__manifest/", ".seeding"))}

    run = _seed_once(volume)

    after = _files(volume)
    assert run.returncode == 0, run.stderr
    assert [line for line in run.stdout.splitlines() if line.startswith("seeded")] == ["seeded lakehouse demo$films", "seeded lakehouse demo$letters"]
    assert {name: stat for name, stat in after.items() if name in kept} == kept
    assert {".seeded.d/lakehouse-films", ".seeded.d/lakehouse-letters"} <= set(after)


def test_two_seeds_at_once_write_each_dataset_once(tmp_path: Path) -> None:
    """Two Jobs over one empty volume (a reinstall while the first still runs): the second waits for the first's lock and
    finds every dataset marked, so each is written once and the volume reads as one seed left it."""
    volume = tmp_path / "demo"
    first, second = _started(volume), _started(volume)

    runs = [first.communicate_result(), second.communicate_result()]

    assert [r.returncode for r in runs] == [0, 0], [r.stderr for r in runs]
    written = sorted(line for r in runs for line in r.stdout.splitlines() if line.startswith("seeded"))
    assert len(written) == 14 and len(set(written)) == 14, written
    assert sorted(path.name for path in (volume / ".seeded.d").iterdir()) == [
        "archive",
        "lakehouse-corpus",
        "lakehouse-corpus-graph-v1",
        "lakehouse-corpus-large-sheet",
        "lakehouse-corpus-sampling",
        "lakehouse-corpus-thumbnails",
        "lakehouse-corpus-vectors",
        "lakehouse-films",
        "lakehouse-letters",
        "lakehouse-phrases",
        "lakehouse-recordings",
        "lakehouse-recordings-v2",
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


def test_a_corpus_an_earlier_seeder_wrote_gains_its_pages_thumbnails_in_place(tmp_path: Path) -> None:
    """A volume whose page corpus was written before the seeder drew its pages small, the large sheet's among them: the next
    run adds the two columns to the rows that are there and declares them, and rewrites no other file."""
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    lakehouse = lance_namespace.connect("dir", {"root": str(volume / "lakehouse")})
    table = ["demo", "corpus", "chunks"]
    chunks = lance.dataset(namespace_client=lakehouse, table_id=table)
    pages = chunks.to_table(columns=["doc_id", "chunk_id"], with_row_id=True).to_pylist()
    whole = json.loads(chunks.schema.metadata[DESCRIPTOR_METADATA_KEY])
    chunks.drop_columns(["thumb", "thumb_mime"])
    chunks.update_schema_metadata({DESCRIPTOR_METADATA_KEY.decode(): json.dumps({role: said for role, said in whole.items() if role != "frames"})})
    (volume / ".seeded.d" / "lakehouse-corpus-thumbnails").unlink()
    data = {name: stat for name, stat in _files(volume).items() if name.endswith((".lance", ".blob"))}

    run = _seed_once(volume)

    after = lance.dataset(namespace_client=lakehouse, table_id=table)
    rows = after.to_table(columns=["doc_id", "chunk_id", "thumb", "thumb_mime"], with_row_id=True).to_pylist()
    # Each a PNG of its own size, its IHDR's width and height.
    sizes = {(int.from_bytes(row["thumb"][16:20]), int.from_bytes(row["thumb"][20:24])) for row in rows if row["doc_id"] != "c5d17e0a3f9b2864"}
    [sheet] = [row["thumb"] for row in rows if row["doc_id"] == "c5d17e0a3f9b2864"]
    assert (run.returncode, run.stdout.strip()) == (0, "seeded lakehouse demo$corpus page thumbnails (added to its rows)")
    assert [{key: row[key] for key in ("doc_id", "chunk_id", "_rowid")} for row in rows] == pages
    assert (sizes, int.from_bytes(sheet[16:20]), int.from_bytes(sheet[20:24])) == ({(600, 800)}, 800, 560)
    assert {row["thumb_mime"] for row in rows} == {"image/png"}
    assert json.loads(after.schema.metadata[DESCRIPTOR_METADATA_KEY]) == whole
    assert {name: stat for name, stat in _files(volume).items() if name in data} == data


def test_a_volume_whose_text_index_finds_no_phrase_has_it_built_again_over_the_rows_that_are_there(tmp_path: Path) -> None:
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    lakehouse = lance_namespace.connect("dir", {"root": str(volume / "lakehouse")})
    lance.dataset(namespace_client=lakehouse, table_id=["demo", "corpus", "chunks"]).create_scalar_index("text", "INVERTED")
    (volume / ".seeded.d" / "lakehouse-phrases").unlink()
    kept = {name: stat for name, stat in _files(volume).items() if not name.startswith(".seed") and not name.endswith("latest_version_hint.json")}

    run = _seed_once(volume)

    pages = lance.dataset(namespace_client=lakehouse, table_id=["demo", "corpus", "chunks"])
    # The large sheet's page, which was appended after the corpus was first indexed.
    found = pages.to_table(columns=["title"], full_text_query=PhraseQuery("hamnen och farleden", "text")).column("title").to_pylist()
    assert (run.returncode, run.stdout.strip()) == (0, "seeded lakehouse text indexes that find phrases (built again on demo$corpus$chunks)"), run.stderr
    assert found == ["Karta af Hamnen och Farleden 1705"]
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


def test_recordings_an_earlier_seeder_wrote_in_tones_gain_their_speech_in_place(tmp_path: Path) -> None:
    """A volume whose recordings are their definition's first version, a steady tone in place of each voice: the next run
    gives each recording its voices, and each segment, turn and word the moments it is said at, as new versions of the
    rows that are there, and rewrites no other file."""
    volume = tmp_path / "demo"
    assert _seed_once(volume).returncode == 0
    root = {"root": str(volume / "lakehouse")}
    lakehouse = lance_namespace.connect("dir", root)
    tones = recordings_dataset([toned(one) for one in spoken_recordings()])
    seed_dataset(lakehouse, ["demo", "recordings"], tones)
    (volume / ".seeded.d" / "lakehouse-recordings-v2").unlink()

    def opened(table: str, version: int | None = None) -> lance.LanceDataset:
        return lance.dataset(namespace_client=lakehouse, table_id=["demo", "recordings", table], version=version)

    def sounds(version: int | None = None) -> dict[str, bytes | None]:
        ds = opened("recordings", version)
        docs = ds.to_table(columns=["doc_id"]).column("doc_id").to_pylist()
        blobs = ds.take_blobs("audio", indices=list(range(len(docs))))
        return {doc: None if blob is None else blob.readall() for doc, blob in zip(docs, blobs, strict=True)}

    def row_ids(table: str) -> pa.Table:
        keys = tones.keys[table]
        return opened(table).to_table(columns=keys, with_row_id=True).sort_by([(key, "ascending") for key in keys])

    toned_version = opened("recordings").version
    ids = {table: row_ids(table) for table in tones.tables}
    kept = {
        name: stat
        for name, stat in _files(volume).items()
        if not any(f"recordings${table}" in name for table in tones.tables) and not name.startswith((".seeded", ".seeding"))
    }

    run = _seed_once(volume)

    assert (run.returncode, run.stdout.strip()) == (0, "seeded lakehouse demo$recordings speech (written to segments, turns, recordings)"), run.stderr
    assert {table: row_ids(table) for table in tones.tables} == ids
    assert sounds() == {one.doc_id: one.sound for one in spoken_recordings()}
    assert sounds(toned_version) == {one.doc_id: toned(one).sound for one in spoken_recordings()}
    # Found by its words where it is said now, every row under the one index, and the dataset still described.
    segments = opened("segments")
    found = segments.to_table(columns=["start", "end"], full_text_query=PhraseQuery("fartyg som lastade salt", "text")).to_pylist()
    assert [(round(row["start"], 2), round(row["end"], 2)) for row in found] == [(4.52, 9.35)]
    assert _unindexed(segments) == 0
    assert DESCRIPTOR_METADATA_KEY in (segments.schema.metadata or {})
    assert {name: stat for name, stat in _files(volume).items() if name in kept} == kept

    # A run cut short after it wrote the segments and before their index was over them.
    said = segments.to_table()
    segments.merge_insert(tones.keys["segments"]).when_matched_update_all().execute(said)
    assert _unindexed(opened("segments")) == said.num_rows
    (volume / ".seeded.d" / "lakehouse-recordings-v2").unlink()

    finished = _seed_once(volume)

    assert (finished.returncode, finished.stdout.strip()) == (0, "seeded lakehouse demo$recordings speech (written to segments)"), finished.stderr
    assert _unindexed(opened("segments")) == 0
