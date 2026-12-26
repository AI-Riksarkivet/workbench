"""The annotator, driven from its own release, works the lakehouse through its public doors only.

The annotator is a client of the lakehouse like Label Studio would be: it keeps its projects, tasks and roles in its own
state, reads a governed media table through the catalog as the person, keeps the work people do in its own database,
and publishes as its own pod, on its ServiceAccount's projected token, into the warehouse the deployment publishes to, on
which the lakehouse declares that ServiceAccount writer (`deploy/lakehouse-tenant.yaml` on the development estate). Which principal that
is, the catalog says (`GET /management/v1/me` on that token). One drive, against a deployed lakehouse:

* a scratch tenant's admin seeds a governed media dataset (a chunks table stamped with its descriptor), grants the
  annotating person reader on it, and grants the annotator's ServiceAccount reader on it, the publish's input;
* the admin, an admin of the workbench's organisation, creates a project; the annotating person, a member of no
  organisation, cannot see it until the admin grants them a role on the project, which is the annotator's own decision;
* the admin sends the item and assigns it to the person, who saves an annotation on its unit: the annotator keeps it in
  the task's draft, in its own database, and writes nothing to the lakehouse;
* the person submits; the admin accepts, freezes the project and publishes it, and the annotator's ServiceAccount
  commits the published table, naming the selected version of the row table as its input;
* every table the drive wrote is read back through the catalog with pylance's stock client, and the published
  version's provenance through the lakehouse's lineage door, which the annotator also read back and kept.

The published table stays in the publish warehouse when the scratch tenant is torn down: its admin holds no grant there.

Run against the development estate by `make dev-live-suite`, which names every endpoint and credential
(`scripts/dev_live_suite.py`); unset, the suite skips.
"""

from __future__ import annotations

import io
import json
import os
import time
from collections.abc import Iterator
from typing import Any

import lakehouse_doors
import lance
import pyarrow as pa
import pytest
import requests
from lakehouse_doors import CATALOG, Identity, Tenant, ok, sjobod_properties
from pydantic import BaseModel

from workbench.lancekit.descriptor import DESCRIPTOR_METADATA_KEY


ANNOTATOR = os.environ.get("LANCE_E2E_ANNOTATOR_URL", "").rstrip("/")
#: The host the annotator's route is published under at the Gateway (`route.hostnames`), when the URL is the Gateway's
#: own address; empty when the URL's host is that name.
ANNOTATOR_HOST = os.environ.get("LANCE_E2E_ANNOTATOR_HOST", "")
#: The deployment's Sjöbod source (`workbench.sources`): every dataset the annotator is told of is `<source>~<namespace>`.
SOURCE = os.environ.get("LANCE_E2E_SOURCE", "")
#: The workbench's organisation the suite's projects are made in, which the suite's admin administers (`auth.fga.orgs`).
ORG = os.environ.get("LANCE_E2E_ORG", "")
#: The annotator's `ANNOTATOR_PUBLISH_WAREHOUSE`: a project's publish lands in its organisation's namespace of it.
PUBLISH_WAREHOUSE = os.environ.get("LANCE_E2E_PUBLISH_WAREHOUSE", "annotations")
SETTLE_SECONDS = float(os.environ.get("LANCE_E2E_SETTLE_SECONDS", "180"))

pytestmark = [
    pytest.mark.e2e,
    pytest.mark.annotator,
    pytest.mark.skipif(
        not all({**lakehouse_doors.SIGN_IN, "LANCE_E2E_ANNOTATOR_URL": ANNOTATOR, "LANCE_E2E_SOURCE": SOURCE, "LANCE_E2E_ORG": ORG}.values()),
        reason="run by `make dev-live-suite`, which names every LANCE_E2E_* value it needs",
    ),
]

#: The media dataset's declared row identity, and the one searchable table that carries it.
DESCRIPTOR = {"identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"]}, "searches": [{"name": "default", "row_table": "chunks"}]}
IDENTITY = [("doc_id", pa.string()), ("speech_id", pa.int64()), ("chunk_id", pa.int64())]
UNIT = ("d1", 0, 0)
LABEL = "seal"


class Drive(BaseModel):
    """What the drive did and what came of it, read once it ended."""

    project_id: str
    #: The annotating person's answer for the project before and after the admin granted them a role on it (a project
    #: someone may not view answers as one that does not exist).
    refused: int
    admitted: int
    #: The principal the catalog names the annotator's ServiceAccount by.
    workbench: str
    #: The person's work as the canvas read it back from the annotator after their save.
    saved: list[dict[str, Any]]
    #: The version of the corpus's row table the person selected the item from.
    selected: int
    #: The published table, read back as the workbench, what its commit carries, the lakehouse's provenance of its
    #: version, and the lineage the annotator kept on the project.
    published_table: str
    published: list[dict[str, Any]]
    published_commit: dict[str, Any]
    provenance: dict[str, Any]
    lineage: dict[str, Any]


def _stream(table: pa.Table) -> bytes:
    sink = io.BytesIO()
    with pa.ipc.new_stream(sink, table.schema) as writer:
        writer.write_table(table)
    return sink.getvalue()


def _create_table(admin: Identity, table_id: str, table: pa.Table) -> None:
    answer = admin.http.post(
        f"{CATALOG}/v1/table/{table_id}/create", data=_stream(table), headers={"content-type": "application/vnd.apache.arrow.stream"}, timeout=60
    )
    ok(answer)


def _seed_corpus(tenant: Tenant) -> None:
    """The governed media dataset: chunks stamped with the descriptor."""
    chunks = pa.Table.from_pylist(
        [{"doc_id": UNIT[0], "speech_id": UNIT[1], "chunk_id": UNIT[2], "text": "a line"}],
        schema=pa.schema([*IDENTITY, ("text", pa.string())], metadata={DESCRIPTOR_METADATA_KEY: json.dumps(DESCRIPTOR).encode()}),
    )
    table_id = f"{tenant.media}$chunks"
    _create_table(tenant.admin, table_id, chunks)
    tenant.tables.append(table_id)


def _grant(admin: Identity, namespace: str, user: str, relation: str) -> None:
    ok(admin.http.post(f"{CATALOG}/management/v1/namespace/{namespace}/access/grant", json={"user": user, "relation": relation}))


def _annotator(identity: Identity) -> requests.Session:
    session = requests.Session()
    session.headers["authorization"] = f"Bearer {identity.bearer}"
    if ANNOTATOR_HOST:
        session.headers["host"] = ANNOTATOR_HOST
    return session


def _answer(response: requests.Response, expected: int = 200) -> dict[str, Any]:
    assert response.status_code == expected, f"{response.request.method} {response.request.url} -> {response.status_code}: {response.text[:500]}"
    return response.json()


def _commit(identity: Identity, table_id: str) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """A table's rows and the `sjobod.*` properties of its newest commit, read through the catalog by ``identity``."""
    dataset = lance.dataset(namespace_client=identity.namespace(), table_id=table_id.split("$"))
    transaction = dataset.read_transaction(dataset.version)
    assert transaction is not None, f"{table_id} version {dataset.version} has no transaction to read"
    return dataset.to_table().to_pylist(), sjobod_properties(transaction.transaction_properties or {})


def _published(admin: requests.Session, project_id: str) -> dict[str, Any]:
    """The project once its publish ended, read until it is published or failed."""
    deadline = time.monotonic() + SETTLE_SECONDS
    while True:
        project = _answer(admin.get(f"{ANNOTATOR}/projects/{project_id}", timeout=30))["project"]
        if project["state"] in {"published", "publish_failed"}:
            return project
        assert time.monotonic() < deadline, f"project {project_id} is still {project['state']} after {SETTLE_SECONDS:.0f} s"
        time.sleep(3)


@pytest.fixture(scope="module")
def tenant() -> Iterator[Tenant]:
    yield from lakehouse_doors.provisioned("annot", grants=("reader",))


@pytest.fixture(scope="module")
def drive(tenant: Tenant) -> Iterator[Drive]:
    """The drive, and the project archived after it: its state is the annotator's, which the tenant's teardown never reaches."""
    admin, person = tenant.admin, tenant.job
    workbench = lakehouse_doors.Identity.workbench()
    _seed_corpus(tenant)
    # The publish names the corpus as its input, which the lakehouse takes only from a writer that may read it.
    _grant(admin, tenant.media, workbench.principal, "reader")

    as_admin, as_person = _annotator(admin), _annotator(person)
    created = as_admin.post(f"{ANNOTATOR}/projects", json={"tenant": ORG, "slug": "seals"}, timeout=30)
    project_id = str(_answer(created, 201)["project_id"])
    refused = as_person.get(f"{ANNOTATOR}/projects/{project_id}", timeout=30).status_code
    _answer(as_admin.put(f"{ANNOTATOR}/projects/{project_id}/members", json={"user": person.principal, "relation": "annotator"}, timeout=30))
    admitted = as_person.get(f"{ANNOTATOR}/projects/{project_id}", timeout=30).status_code

    # The item carries the version of the corpus's row table the person selected from, as the app captures it, which
    # the publish names as its input.
    selected = lance.dataset(namespace_client=person.namespace(), table_id=[*tenant.media.split("$"), "chunks"]).version
    key = "/".join(map(str, UNIT))
    dataset = f"{SOURCE}~{tenant.media}"
    source = {"kind": "chunks", "keys": [key], "where": dataset, "dataset_version": selected}
    [task_id] = _answer(
        as_admin.post(f"{ANNOTATOR}/projects/{project_id}/items", json={"items": [{"source": source, "media": {"kind": "image"}}]}, timeout=60), 201
    )["task_ids"]
    _answer(as_admin.post(f"{ANNOTATOR}/projects/{project_id}/events", json={"event": "open"}, timeout=30))
    _answer(as_admin.post(f"{ANNOTATOR}/tasks/{task_id}/events", json={"event": "assign", "assignee": person.principal}, timeout=30))

    # The person annotates the unit their task holds: the annotator keeps it in the task's draft, after its own check on
    # the project and the task, and the lakehouse hears nothing of it.
    unit = f"{ANNOTATOR}/api/annotations/{key}"
    scope = {"project": project_id, "task": task_id, "dataset": dataset}
    loaded = as_person.get(unit, params=scope, timeout=60)
    assert loaded.status_code == 200, f"GET {unit} -> {loaded.status_code}: {loaded.text[:300]}"
    save = {"inserts": [{"id": "a1", "shape_type": "bbox", "x": 10, "y": 10, "width": 20, "height": 20, "label": LABEL}]}
    save["base_version"] = int(loaded.headers["X-Annotations-Version"])
    _answer(as_person.post(unit, params=scope, json=save, timeout=60))
    saved = pa.ipc.open_stream(as_person.get(unit, params=scope, timeout=60).content).read_all().to_pylist()

    _answer(as_person.post(f"{ANNOTATOR}/tasks/{task_id}/events", json={"event": "submit"}, timeout=30))
    _answer(as_admin.post(f"{ANNOTATOR}/tasks/{task_id}/events", json={"event": "accept"}, timeout=30))
    _answer(as_admin.post(f"{ANNOTATOR}/projects/{project_id}/events", json={"event": "freeze"}, timeout=30))
    _answer(as_admin.post(f"{ANNOTATOR}/projects/{project_id}/events", json={"event": "publish"}, timeout=30))
    project = _published(as_admin, project_id)
    assert project["state"] == "published", f"the publish failed: {project.get('publish_error') or project}"
    published_table = str(project["published"]["table_id"])
    version = int(project["published"]["version"])

    published, published_commit = _commit(workbench, published_table)
    provenance = ok(workbench.http.get(f"{CATALOG}/management/v1/table/{published_table}/provenance", params={"version": version}))
    yield Drive(
        project_id=project_id,
        refused=refused,
        admitted=admitted,
        workbench=workbench.principal,
        saved=saved,
        selected=selected,
        published_table=published_table,
        published=published,
        published_commit=published_commit,
        provenance=provenance,
        lineage=project["published"]["lineage"],
    )
    _answer(as_admin.post(f"{ANNOTATOR}/projects/{project_id}/events", json={"event": "archive"}, timeout=30))


def test_the_annotator_works_the_lakehouse_through_its_public_doors(drive: Drive, tenant: Tenant) -> None:
    """What the annotator must do on a lakehouse, read off the one drive.

    The annotator decides its own project roles: a person of no organisation cannot see the project until the admin
    grants them a role on it. Work in progress stays in the annotator: the person's save is read back from it, and reaches the
    lakehouse only in the publish. It holds no store credential: the publish is written through the catalog as
    the workbench's client, so the catalog announces it as that client, and the published rows name who annotated and who
    reviewed from the task's own record. The publish lands in the deployment's publish warehouse, naming the selected
    version of the row table as its input, and the lakehouse's lineage holds its run and that input, as the annotator
    read it back.
    """
    assert (drive.refused, drive.admitted) == (404, 200)
    assert [(row["id"], row["label"]) for row in drive.saved] == [("a1", LABEL)]
    rows = [(row["annotation_id"], row["project_id"], row["label"], row["annotated_by"], row["reviewed_by"]) for row in drive.published]
    assert rows == [("a1", drive.project_id, LABEL, tenant.job.principal, tenant.admin.principal)]
    assert drive.published_table.startswith(f"{PUBLISH_WAREHOUSE}${ORG}$")
    assert drive.published_commit.get("sjobod.author") == drive.workbench
    # The input as the catalog recorded it, compared as one id whatever segments it was split into.
    inputs = [("$".join(entry["table"]), entry["version"]) for entry in drive.published_commit.get("sjobod.inputs") or []]
    assert inputs == [(f"{tenant.media}$chunks", drive.selected)]
    held = [(entry["name"], entry["version"]) for entry in drive.provenance["inputs"]]
    assert (drive.provenance["job"], held) == ("annotate.publish", [(f"{tenant.media}$chunks", drive.selected)])
    assert (drive.lineage["holds"], drive.lineage["problem"]) == (True, None)
