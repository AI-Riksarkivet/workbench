"""What the real viewer answers for the set-ups the app's browser suite draws, on the demo's own plain tables.

The app's Playwright suite runs against mock services (`frontend/app/e2e/mock-services.ts`), and a mock answers what
its author believed the viewer answers. For the set-ups a person draws on the demo's plain tables (the field survey's
observations and the bare scans table, `scripts/seed_demo_corpus.py`), the mock serves instead the viewer's own answers,
recorded here: the dataset's facts, its first page of rows, the profile, each set-up's drawn view and its check, and the
rows of every node drawn. For the labeling canvas over a recording and a video, the demo's stamped films and its
recordings in tones (`tests.tones`, six seconds a test knows every sample of): one recording's and one film's
descriptor, parts (their manifest and each chunk it lists), waveform (`viewer.services.waveform`), the recording's
spectrogram (`viewer.services.spectrogram`) and the film's own WebM bytes, as the signed link serves them
(`{"bytes": <base64>}`), so the canvas decodes and draws a real video. `scripts/record_derived_answers.py` writes them to
:data:`RECORDING`, and the viewer's suite holds that file to what the viewer answers now, so the browser draws what the
server sends. Beside them stands what it answers of the labels published from the suite's own letters and memos
(`tests.labels_recording`).

A version is named by its commit time too, which every seed writes anew, so each is recorded as :data:`COMMITTED`.

Each answer is keyed by its path and its query with the parameters sorted (:func:`answer_key`), as the mock looks it up.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

import lance_namespace

from scripts.seed_demo_corpus import (
    ARCHIVE_NAMESPACE,
    OBSERVATIONS,
    RECORDINGS,
    SCANS,
    recordings_dataset,
    seed,
    seed_archive,
    seed_dataset,
    seed_loose,
    spoken_recordings,
)
from tests.arrow_answer import streams
from tests.derive_service import viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.labels_recording import record_labels
from tests.tones import toned


#: Where the recording lives: beside the mock that serves it.
RECORDING = Path(__file__).resolve().parents[1] / "frontend" / "app" / "e2e" / "seeded-answers.json"

#: The commit time every table's version is recorded with: as long as one Lance answers, so an Arrow answer that names
#: it in its metadata keeps its layout.
COMMITTED = "2026-12-21T09:00:00.000001Z"

#: The two datasets, by the ids the recording's sources give them.
SURVEY = f"seeded~{'$'.join(ARCHIVE_NAMESPACE)}"
LOOSE = "loose~"

#: The recording and the film the canvas specs label, by dataset and document.
TIMED: tuple[tuple[str, str], ...] = (("lake~demo$recordings", "c41f0e2a9b7d3e15"), ("lake~demo$films", "f1a07c3e9d2b4e68"))

#: The set-ups the browser suite draws: what the forms suggest on each table, as the person confirms them.
SETUPS: dict[tuple[str, str], dict[str, dict[str, str]]] = {
    (SURVEY, OBSERVATIONS): {
        "atlas": {"vector": "embedding", "label": "note"},
        "graph": {"shape": "edges", "source": "shipped_from", "target": "shipped_to"},
        "tree": {"shape": "path", "node": "place", "separator": "/"},
    },
    (LOOSE, SCANS): {
        "atlas": {"vector": "embedding", "label": "scan"},
        "graph": {"shape": "self", "source": "scan", "target": "cites", "label": "scan"},
        "tree": {"shape": "parent", "node": "scan", "parent": "cites"},
    },
}


def answer_key(path: str, params: Mapping[str, str | list[str]]) -> str:
    """An answer's key: its path, and its query with the parameters sorted, the values of a repeated one in their order."""
    return f"{path}?{urlencode(sorted(params.items()), doseq=True)}" if params else path


def _tree_keys(node: dict[str, object]) -> list[str]:
    keys: list[str] = []
    stack = [node]
    while stack:
        here = stack.pop()
        if isinstance(here.get("id"), str):
            keys.append(str(here["id"]))
        children = here.get("children")
        if isinstance(children, list):
            stack.extend(children)
    return keys


def record(root: Path, store: Mapping[str, str], cluster: ServiceAccountIssuer) -> dict[str, dict[str, Any]]:
    """The demo's plain tables seeded under ``root``, and every answer the browser suite asks of them, from the viewer,
    which signs its media link in the secret store ``store`` names (`tests.openbao.WorkbenchStore.viewer`), beside the
    `derive` its waveforms are decoded by, whose callers ``cluster`` issues tokens to (`tests.derive_service`).

    Raises:
        AssertionError: The viewer answered one of them with anything but 200.
    """
    seed_archive(str(root / "archive"))
    scans = seed_loose(str(root / "loose"))
    lakehouse = {"root": str(root / "lake")}
    catalog = lance_namespace.connect("dir", lakehouse)
    seed(catalog, "demo")
    seed_dataset(catalog, ["demo", RECORDINGS], recordings_dataset([toned(one) for one in spoken_recordings()]))
    settings = {
        **store,
        "WORKBENCH_SOURCES": [
            {"kind": "namespace", "name": "seeded", "impl": "dir", "properties": {"root": str(root / "archive")}},
            {"kind": "tables", "name": "loose", "uri": scans},
            {"kind": "sjobod", "name": "lake", "dir": lakehouse["root"], "identity": "none"},
        ],
    }
    answers: dict[str, dict[str, Any]] = {}
    with viewer_and_derive(settings, cluster, root) as pair:
        client = pair.viewer

        def ask(path: str, params: dict[str, str]) -> Any:
            answer = client.get(path, params=params)
            assert answer.status_code == 200, f"{path} {params}: {answer.status_code} {answer.text[:300]}"
            if answer.headers["content-type"].startswith("application/json"):
                body = answer.json()
                answers[answer_key(path, params)] = {"json": body}
                return body
            answers[answer_key(path, params)] = {"arrow": base64.b64encode(answer.content).decode()}
            return answer.content

        for (dataset, table), setups in SETUPS.items():
            base = f"/api/datasets/{quote(dataset, safe='~')}"
            facts = ask(base, {})
            tables = facts["tables"] if facts is not None else None
            assert isinstance(tables, dict), f"{dataset}: no tables in its facts"
            version = f"{tables[table]['version']}@{tables[table]['committed_at']}"
            here = f"{base}/tables/{table}"
            ask(f"{base}/schema", {})
            ask(f"{here}/rows", {"offset": "0", "limit": "50", "version": version})
            ask(f"{here}/profile", {"version": version})
            for read, setup in setups.items():
                params = {**setup, "version": version}
                drawn = ask(f"{here}/{read}", params)
                if read == "atlas":
                    continue
                ask(f"{here}/{read}/check", params)
                if isinstance(drawn, bytes):
                    # The graph's two parts: its nodes first (`viewer.services.derived_views.graph_body`).
                    keys = [str(key) for key in streams(drawn)[0].column("id").to_pylist()]
                else:
                    hierarchy = drawn.get("hierarchy") if isinstance(drawn, dict) else None
                    keys = _tree_keys(hierarchy) if isinstance(hierarchy, dict) else []
                for key in keys:
                    ask(f"{here}/{read}/rows", {**params, "key": key, "offset": "0", "limit": "50"})
        for (dataset, doc), keys in zip(TIMED, (["0", "1"], ["0", "0"]), strict=True):
            # The task's own row, as the by-key door answers it: keyed by the unit, since the door is a POST.
            rows = client.post("/api/atlas/chunks/by-key", params={"dataset": dataset}, json={"keys": [{"doc_id": doc, "keys": keys}]})
            assert rows.status_code == 200, f"by-key {dataset}: {rows.status_code}"
            answers[answer_key("/api/atlas/chunks/by-key", {"dataset": dataset, "unit": "/".join([doc, *keys])})] = {
                "arrow": base64.b64encode(rows.content).decode()
            }
            ask(f"/api/datasets/{dataset}/descriptor", {})
            parts = ask("/api/doc-chunks", {"dataset": dataset, "key": doc})
            # Found, then fetched: each chunk the manifest lists (`docs/design/data-path.md` §8).
            for chunk in streams(parts)[0].to_pylist():
                where = {"dataset": dataset, "fragment": str(chunk["fragment"]), "start": str(chunk["start"]), "end": str(chunk["end"])}
                ask(f"/api/doc-chunks/{chunk['id']}", where)
            ask("/api/diarization", {"dataset": dataset, "key": doc})
            ask(f"/api/datasets/{dataset}/documents/peaks", {"key": doc})
            if dataset == TIMED[0][0]:
                # The recording's spectrogram: its plan, and the one tile six seconds hold at every level.
                ask(f"/api/datasets/{dataset}/documents/spectrogram", {"key": doc})
                ask(f"/api/datasets/{dataset}/documents/spectrogram/0/0", {"key": doc})
        [link] = client.post("/api/signed-media", json={"dataset": TIMED[1][0], "items": [{"role": "media", "doc_id": TIMED[1][1]}]}).json()["urls"]
        served = client.get(str(link["url"]))
        assert served.status_code == 200, f"the film: {served.status_code}"
        answers[f"/__media/{TIMED[1][1]}"] = {"bytes": base64.b64encode(served.content).decode()}
    labelled = root / "labelled"
    labelled.mkdir()
    return _committed_alike({**answers, **record_labels(labelled)})


def _commit_times(value: object) -> set[str]:
    if isinstance(value, dict):
        # A publish names its version as a read does, its commit time after the ``@`` (`TableAt.written`).
        times = {str(v).rpartition("@")[2] for k, v in value.items() if k in {"committed_at", "at"} and v}
        # When a count of labels was made (`GoneLabels`), which is no commit's.
        counted = {str(v) for k, v in value.items() if k == "made_at" and "gone" in value}
        return (times | counted).union(*(_commit_times(v) for v in value.values()))
    return set().union(*(_commit_times(v) for v in value)) if isinstance(value, list) else set()


def _committed_alike(answers: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """``answers`` with every commit time the facts and descriptors name put as :data:`COMMITTED`, wherever it stands: in
    an address, a JSON answer or an Arrow one's metadata."""
    alike: dict[str, dict[str, Any]] = {}
    times = _commit_times([answer.get("json") for answer in answers.values()])
    assert all(len(time) == len(COMMITTED) for time in times), times
    for key, answer in answers.items():
        for time in times:
            key = key.replace(quote(time, safe=""), quote(COMMITTED, safe=""))
            if "json" in answer:
                answer = {"json": json.loads(json.dumps(answer["json"]).replace(time, COMMITTED))}
            elif "arrow" in answer:
                answer = {"arrow": base64.b64encode(base64.b64decode(answer["arrow"]).replace(time.encode(), COMMITTED.encode())).decode()}
        alike[key] = answer
    return alike


def recorded() -> dict[str, dict[str, Any]]:
    """The recording as the browser suite's mock serves it."""
    return json.loads(RECORDING.read_text())


def write(answers: dict[str, dict[str, Any]]) -> None:
    """Write ``answers`` as the recording: one answer per line, so a change to one reads as one line of a diff."""
    lines = (json.dumps({key: answers[key]}, ensure_ascii=False, sort_keys=True)[1:-1] for key in sorted(answers))
    RECORDING.write_text("{\n" + ",\n".join(lines) + "\n}\n")
