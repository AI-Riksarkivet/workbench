"""A pipeline reads what the workbench published with stock pylance, signed in as a person, and nothing of the workbench.

`scripts/read_published.py` runs as a person runs it: a process that signs them in by the authorization code grant with
PKCE on a loopback redirect (the Dex-shaped loopback provider, `tests/identity.py`, standing in for the person's
browser too), connects to the catalog with `lance_namespace.connect("rest", ...)` and opens the table with
`lance.dataset(namespace_client=...)`. The catalog is the stand-in lakehouse over a directory catalog
(`tests/stand_in_lakehouse.py`), holding a table the publisher wrote through its doors. What it does not do is Sjöbod's:
it checks no bearer and vends no store credential, so the token is read off the requests it received, and the store's
address is the live run's (`docs/PUBLISHED-LABELS.md` § Reading it).
"""

from __future__ import annotations

import asyncio
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

import httpx
import jwt
import lance
import lance_namespace
import pyarrow.parquet as pq
import pytest
from lance_namespace import CreateNamespaceRequest

from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.models import Shape
from annotator.projects.ontology import LabelClass
from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA, encode_batch
from annotator.projects.saga import PublishRun
from tests.identity import LAKEHOUSE_AUDIENCE, READER_SUBJECT, Provider
from tests.loopback import free_port
from tests.published import labelled, project, publish
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from workbench.lancekit.catalog import connect_catalog


ROOT = Path(__file__).resolve().parents[2]
TABLE = "annotations$acme$vasa_0123456789ab"


@pytest.fixture
def lakehouse(tmp_path: Path) -> Iterator[StandInLakehouse]:
    """A lakehouse holding one publish: two rows, written as the publisher writes them."""
    with stand_in_lakehouse(tmp_path / "lakehouse") as running:
        catalog = connect_catalog(running.url, token=None)
        catalog.create_namespace(CreateNamespaceRequest(id=["annotations"]))
        catalog.create_namespace(CreateNamespaceRequest(id=["annotations", "acme"]))
        rows = [dict.fromkeys(PUBLISHED_LABELS_SCHEMA.names) | {"task_id": f"t{i}", "label": "ship", "item_keys": [f"k{i}"]} for i in range(2)]
        body = encode_batch(rows, {"annotation.row_count": "2"})
        run = PublishRun(run_id="0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a07")
        asyncio.run(
            CatalogPublisher(running.url, source="lake", session=lance.Session()).write_batch(
                TABLE, body, create=True, key="6f1c3b9e-2d4a-5b8c-9e0f-1a2b3c4d5e6f", run=run
            )
        )
        yield running


def _signing_in(provider: Provider, lakehouse: StandInLakehouse, out: Path) -> tuple[subprocess.Popen[str], str]:
    """The script started and waiting for the person's sign-in: the process and the address it says to sign in at.

    The script takes its redirect's port as a number (the client registers it), so it is started on a free one; one that
    another process took before the script bound it ends the script with errno 98 before it says where to sign in, and
    it is started again on another port, at most three times (`tests.loopback`)."""
    failures: list[str] = []
    for _ in range(3):
        port = free_port()
        provider.reader_redirect = f"http://127.0.0.1:{port}/callback"
        command = [sys.executable, "-m", "scripts.read_published", "--catalog", lakehouse.url, "--table", TABLE]
        command += ["--issuer", provider.address, "--port", str(port), "--audience-scope", f"audience:server:client_id:{LAKEHOUSE_AUDIENCE}"]
        command += ["--out", str(out), "--no-browser"]
        reader = subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)  # noqa: S603 - the test's own command
        assert reader.stderr is not None
        line = reader.stderr.readline()
        if line.startswith("Sign in at: "):
            return reader, line.removeprefix("Sign in at: ").strip()
        _, stderr = reader.communicate(timeout=30)
        failures.append(line + stderr)
        if "Address already in use" not in stderr:
            break
    raise AssertionError(f"the script never asked for a sign-in: {failures}")


def test_a_person_signs_in_with_pkce_and_reads_a_whole_publish(lakehouse: StandInLakehouse, tmp_path: Path) -> None:
    provider = Provider("dex")
    out = tmp_path / "labels.parquet"
    try:
        reader, address = _signing_in(provider, lakehouse, out)
        # The person's browser: it follows the provider's redirect to the script's loopback.
        httpx.get(address, follow_redirects=True, timeout=30).raise_for_status()
        stdout, stderr = reader.communicate(timeout=60)
    finally:
        provider.close()

    bearers = {b.removeprefix("Bearer ") for b in lakehouse.bearers if b}
    assert len(bearers) == 1, "every catalog call carries the person's one token"
    [claims] = [jwt.decode(token, options={"verify_signature": False}) for token in bearers]
    assert (reader.returncode, stdout.splitlines()[0]) == (0, f"{TABLE} version 1: 2 rows (whole)"), stderr
    assert (claims["sub"], LAKEHOUSE_AUDIENCE in claims["aud"]) == (READER_SUBJECT, True), "the catalog was read as the person, for its audience"
    assert pq.read_table(out).column("item_keys").to_pylist() == [["k0"], ["k1"]]


def test_every_label_under_a_class_is_read_with_one_filter(tmp_path: Path) -> None:
    """The one question `docs/PUBLISHED-LABELS.md` gives for a branch, asked by a reader with stock pylance alone."""
    letter = LabelClass(name="Letter", parent="Document")
    of = project(classes=[LabelClass(name="Document", group=True), letter, LabelClass(name="Private letter", parent="Letter"), LabelClass(name="Seal")])
    items = [labelled(of, "lake~acme$pages", label, [Shape(shape_type="tag", label=label)]) for label in ("Letter", "Private letter", "Seal", "")]
    with stand_in_lakehouse(tmp_path) as running:
        table = publish(running, of, items, publish_id="0123456789ab70008000000000000000").partition("~")[2]

        published = lance.dataset(namespace_client=lance_namespace.connect("rest", {"uri": running.url}), table_id=table.split("$"))
        found = published.to_table(columns=["label", "label_path"], filter="array_has(label_path, 'Letter')")

    assert found.to_pylist() == [
        {"label": "Letter", "label_path": ["Document", "Letter"]},
        {"label": "Private letter", "label_path": ["Document", "Letter", "Private letter"]},
    ]
