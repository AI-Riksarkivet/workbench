"""The media plane's datasets on lance-namespace's stock directory catalog, for the offline suites.

The media services read datasets as catalog namespaces (``warehouse$namespace``) through a namespace client, and the
same code runs on the ``dir`` catalog as on the catalog's REST door. So a suite builds its datasets here, under
``tmp_path``, through the same doors, and declares the root as the deployment's lakehouse source (:func:`lakehouse_dir`,
named :data:`LAKE`), or a REST catalog as one (:func:`lakehouse_rest`). A dataset's id then carries the source:
``lake:acme$corpus`` (:func:`lake`).
"""

from __future__ import annotations

import contextlib
import json
from collections.abc import Mapping, Sequence
from pathlib import Path

import lance
import lance.namespace
import lance_namespace
import pyarrow as pa
from lance_namespace import (
    CreateNamespaceRequest,
    DescribeTableRequest,
    DescribeTableResponse,
    LanceNamespace,
    ListTablesRequest,
    ListTablesResponse,
    NamespaceAlreadyExistsError,
    PermissionDeniedError,
    TableNotFoundError,
)

from workbench.lancekit.confined import as_request


#: The lakehouse source's name in every suite.
LAKE = "lake"


def lake(identifier: str) -> str:
    """A dataset's or table's qualified name in the suites' lakehouse source."""
    return f"{LAKE}~{identifier}"


def lakehouse_dir(root: Path | str) -> dict[str, object]:
    """The settings declaring the directory catalog at ``root`` as the deployment's lakehouse (`workbench.sources`)."""
    return {"WORKBENCH_SOURCES": [{"kind": "sjobod", "name": LAKE, "dir": str(root), "identity": "none"}]}


def lakehouse_rest(uri: str) -> dict[str, object]:
    """The settings declaring the REST catalog at ``uri`` as the deployment's lakehouse, read as the person."""
    return {"WORKBENCH_SOURCES": [{"kind": "sjobod", "name": LAKE, "uri": uri}]}


def namespace_client(root: Path) -> LanceNamespace:
    """The directory catalog at ``root``."""
    return lance_namespace.connect("dir", {"root": str(root)})


def write_table(
    root: Path,
    table_id: Sequence[str],
    data: pa.Table,
    *,
    descriptor: Mapping[str, object] | None = None,
    external: bool = False,
    base: str | None = None,
) -> lance.LanceDataset:
    """Create ``table_id`` (its namespace's levels too, when the catalog lacks them) holding ``data``.

    Written as a media table is: file format 2.2 (blob v2 needs it) with stable row ids (the media routes take blobs by
    them). ``descriptor`` is stamped on the table's schema metadata, where the registry reads a dataset's declared roles.
    ``external`` lets a blob name an object by an absolute URI outside any registered base, as a pipeline that leaves its
    media in place writes it (`lance_docs/lance/guide/blob.md`: ``allow_external_blob_outside_bases``). ``base``
    registers a storage base the data files are written to (`lance_docs/lance/format/table/layout.md` § Base Path System).
    """
    client = namespace_client(root)
    for depth in range(1, len(table_id)):
        with contextlib.suppress(NamespaceAlreadyExistsError):
            client.create_namespace(CreateNamespaceRequest(id=list(table_id[:depth])))
    ds = lance.write_dataset(
        data,
        namespace_client=client,
        table_id=list(table_id),
        mode="create",
        data_storage_version="2.2",
        enable_stable_row_ids=True,
        allow_external_blob_outside_bases=external,
        initial_bases=[lance.DatasetBasePath(base, name="base", is_dataset_root=True)] if base else None,
        target_bases=["base"] if base else None,
    )
    if descriptor is not None:
        ds.update_schema_metadata({"lance_media.descriptor": json.dumps(descriptor)})
        ds = lance.dataset(namespace_client=client, table_id=list(table_id))
    return ds


def lose_rows(root: Path, table: str) -> None:
    """Take the files ``table``'s rows are in out of the catalog at ``root``, and leave its manifest: it opens as before, and
    no row of it can be read."""
    for file in root.glob(f"*${table}/data/*.lance"):
        file.unlink()


class RefusingCatalog(lance.namespace.DirectoryNamespace):
    """A catalog that lists every table and refuses the data of the ones named in ``refused``, as a lakehouse answers a
    caller who may describe a table but not read its rows (Sjöbod's `describer` level), measured on Sjöbod `c5dca08ee`
    2026-11-26: a describe that leaves the vend unset (pylance's open) is answered with no credential, so the open fails
    in the store; one that asks for the vend is refused, 403 code 15. The tables in ``hidden`` it leaves out of its listing
    and answers as not there, as a lakehouse does of those a caller may not describe. Each describe asked is counted by
    table."""

    def __init__(self, root: Path) -> None:
        super().__init__(root=str(root))
        self.refused: set[str] = set()
        self.hidden: set[str] = set()
        self.described: list[str] = []

    def list_tables(self, request: ListTablesRequest) -> ListTablesResponse:
        listed = super().list_tables(request)
        return listed.model_copy(update={"tables": [name for name in listed.tables if name not in self.hidden]})

    def describe_table(self, request: DescribeTableRequest) -> DescribeTableResponse:
        request = as_request(DescribeTableRequest, request)
        table = (request.id or [""])[-1]
        self.described.append(table)
        if table in self.hidden:
            raise TableNotFoundError("Table not found")
        if table in self.refused and request.vend_credentials:
            raise PermissionDeniedError(f"can_read_data required on table:{table} to vend credentials")
        if table in self.refused:
            raise OSError("LanceError(IO): Failed to get AWS credentials")
        return super().describe_table(request)
