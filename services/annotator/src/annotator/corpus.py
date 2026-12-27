"""The annotator's corpus: media datasets read as the person, through lance-namespace.

A media dataset is a namespace of a declared source (`workbench.sources`): a lakehouse's are always annotated, any
other source's only where git marks it annotatable (`workbench.sources.annotatable`). A lakehouse's is opened through
the namespace with the person's bearer (the media registry, :mod:`workbench.lancekit.registry`), so pylance asks
`DescribeTable` for the credential the catalog vends that person and reads with it, and a table the person may not read
is refused at the catalog. Any other source is read with no token through its confined namespace, after the workbench's
own check that the person reads it (`workbench.media.source_gate`). The annotator holds no store credential.

A dataset's declared roles (row identity, the document binding) come from the deployment's descriptor file, the
`lance_media.descriptor` stamp on one of its tables, or the descriptor a person who may write its tables set
(`workbench.descriptors`), checked against the tables before a route uses them. One with none is a plain table, whose
items cannot be sent or labelled until someone describes it (:class:`NoDescriptor`).
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

import lance
import lance_namespace
from pydantic import BaseModel, ConfigDict

from workbench.exceptions import ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.absence import reads_as_absent
from workbench.lancekit.catalog import OpeningNamespace, bounded
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.registry import TABLE_UUID_PROPERTY, DatasetHandle
from workbench.media.read_route import once_more
from workbench.media.state import dataset_handle
from workbench.sources import (
    SOURCE_SEPARATOR,
    Located,
    NamespaceSource,
    SjobodSource,
    TablesSource,
    annotatable,
    connect_as,  # noqa: TID251 - the annotator's own reads, outside WB-157
)


if TYPE_CHECKING:
    from workbench.media.state import AppState


logger = logging.getLogger(__name__)


class Corpus(BaseModel):
    """What a route needs of one media dataset: its id, its declared roles, and the person's handle on it, which every
    read and write of its tables goes through."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    id: str
    declared: Declared
    handle: DatasetHandle


def item_dataset(where: str | None, default: str | None) -> str | None:
    """The dataset an item is of: the one its source names, else the deployment's default (an item sent naming none). The
    one rule every door reads an item's dataset by, and the name a send writes into the item's source, so a project's
    item of a row is keyed by one spelling of its dataset (`tasks_one_item_per_row`)."""
    return where or default


class NoDescriptor(ConflictError):
    """A dataset with no descriptor: its items name no key the annotator could open them by."""


@once_more
def resolve(state: AppState, dataset_id: str | None, caller: LakehouseCaller) -> Corpus:
    """One media dataset, as the caller, by what it says of itself now (`DatasetHandle.described`). Blocking (catalog calls,
    a manifest read per table), so an async route runs it in the threadpool."""
    handle = dataset_handle(state, dataset_id, caller)
    if handle.descriptor.read_only is not None:
        # A source git does not mark annotatable (`workbench.sources.annotatable`) is never sent to a project, labelled
        # or published, so no write can follow from reading it.
        raise ConflictError(f"dataset {handle.id!r} cannot be annotated: {handle.descriptor.read_only}")
    descriptor = handle.described()
    if descriptor.declared is None:
        why = f" ({descriptor.problem})" if descriptor.problem else ""
        raise NoDescriptor(
            f"dataset {handle.id!r} has no descriptor it can use{why}: it is shown as a plain table, and its items cannot be sent or labelled "
            "until someone who may write its tables describes it"
        )
    return Corpus(id=handle.id, declared=descriptor.declared, handle=handle)


@once_more
def _labelled(state: AppState, dataset_id: str, caller: LakehouseCaller) -> tuple[Corpus, str | None]:
    """:func:`resolve` for a send, and why its items cannot be labelled where they are texts (nothing declares media for
    them) whose text its tables do not hold. Their table is opened to be judged, as it is now."""
    corpus = resolve(state, dataset_id, caller)
    if corpus.declared.document is None and corpus.declared.search is not None:
        corpus.handle.dataset(corpus.declared.search.row_table)
        return corpus, corpus.handle.descriptor.left_out.get("search.body")
    return corpus, None


def _lost_text_of(state: AppState, located: Located, caller: LakehouseCaller) -> str | None:
    """Why the rows of a table cannot be labelled where they are the texts of the dataset that holds it, by the same rule as
    :func:`_labelled`. None where no such dataset is described, or its items are the rows of another table."""
    *namespace, table = located.identifier
    try:
        corpus, lost = _labelled(state, f"{located.source.name}{SOURCE_SEPARATOR}{located.source.delimiter.join(namespace)}", caller)
    except (NotFoundError, ForbiddenError, ConflictError):
        return None
    search = corpus.declared.search
    return lost if search is not None and search.row_table == table else None


def _table_uuid(client: lance_namespace.LanceNamespace, source: SjobodSource | NamespaceSource | TablesSource, identifier: list[str]) -> str | None:
    """The table the catalog holds at ``identifier``, by the identity its source gives it (`table_identity`: a
    lakehouse's ``sjobod.uuid``, none elsewhere), or :class:`lance_namespace.TableNotFoundError` when it holds no table there.

    Asked with DescribeTable, which the spec answers TableNotFound for anything but a table, asking no credential (a
    classification reads no bytes) and bounded like every catalog call (`workbench.lancekit.catalog.bounded`, whose
    timeout is a ServiceUnavailableError, which `input_tables` reads as a check that did not run). TableExists and
    NamespaceExists are not: measured 2026-11-14 on lance-namespace's ``dir`` catalog (pylance 13.0.0), each answers
    yes for a nested namespace's id and for a table's id alike.
    """
    described = bounded(lambda: client.describe_table(lance_namespace.DescribeTableRequest(id=identifier, vend_credentials=False)))
    return (described.properties or {}).get(TABLE_UUID_PROPERTY) if isinstance(source, SjobodSource) else None


def not_annotatable(state: AppState, names: list[str]) -> list[str]:
    """Why each of ``names`` whose source is not marked annotatable cannot be annotated; a name naming no declared source
    is left to the catalog check, which answers it as unseen."""
    reasons: list[str] = []
    for name in names:
        try:
            source = state.settings.sources.locate(name).source
        except ValueError:
            continue
        if (reason := annotatable(source)) is not None:
            reasons.append(f"{name}: {reason}")
    return reasons


class InputTable(BaseModel):
    """The table an item's captured version is a version of: its qualified name, and the identity its source gives it."""

    model_config = ConfigDict(frozen=True)

    name: str
    #: A lakehouse's ``sjobod.uuid`` for it, as DescribeTable answered the sender; None where the source gives none.
    uuid: str | None = None


class Inputs(BaseModel):
    """What the caller's sources show of the names a send carries: each one's input table, and why the items of
    each dataset in ``plain`` cannot be sent."""

    found: dict[str, InputTable | None]
    plain: dict[str, str]


def input_tables(state: AppState, names: list[str], caller: LakehouseCaller) -> Inputs | None:
    """For each of ``names`` its source shows the caller, the table an item's captured version is a version of.

    A name is qualified by its source (`workbench.sources`) and, in a lakehouse, written with its warehouse first. A name
    its source holds as a table (in a lakehouse, one of three or more segments) is its own table; any other is a dataset
    (a namespace, possibly nested, or a source's root), whose items are rows of its default search's row table: the table
    whose version a sender captures (the zone's `rowTableVersion`). Every item thus records its table and version, from
    any source marked annotatable; a publish names a lakehouse's as its lineage inputs, which a target under the run rule
    requires, and writes every item's into its rows (`annotator.projects.publish`). None for a dataset that declares no
    search. A dataset with no descriptor, or whose items are texts its tables do not hold, is answered in ``plain``
    with why. A name missing from both is one the caller cannot open on the canvas: absent, refused, or of a source not
    marked annotatable. None when a catalog could not be asked.
    """
    sources = state.settings.sources
    found: dict[str, InputTable | None] = {}
    plain: dict[str, str] = {}
    for name in names:
        try:
            located = sources.locate(name)
            client = connect_as(located.source, caller)
            table: InputTable | None = None
            if len(located.identifier) >= (3 if isinstance(located.source, SjobodSource) else 1):
                try:
                    table = InputTable(name=name, uuid=_table_uuid(client, located.source, located.identifier))
                except lance_namespace.TableNotFoundError:
                    table = None
            if table is not None:
                lost = _lost_text_of(state, located, caller)
            else:
                corpus, lost = _labelled(state, name, caller)
                if search := corpus.declared.search:
                    row_table = corpus.handle.table_id(search.row_table)
                    table = InputTable(name=corpus.handle.qualified_table(search.row_table), uuid=_table_uuid(client, located.source, row_table))
            if lost is None:
                found[name] = table
            else:
                plain[name] = f"the items of {name} have no text to label: {lost}"
        except NoDescriptor as exc:
            plain[name] = str(exc)
        except (
            ValueError,
            lance_namespace.TableNotFoundError,
            lance_namespace.NamespaceNotFoundError,
            lance_namespace.PermissionDeniedError,
            NotFoundError,
            ForbiddenError,
            ConflictError,
        ):
            continue
        except (lance_namespace.LanceNamespaceError, ServiceUnavailableError):
            logger.warning("send could not ask the catalog about %s; not refusing on a check that did not run", name, exc_info=True)
            return None
    return Inputs(found=found, plain=plain)


def unheld_versions(state: AppState, captured: set[tuple[str, int]], caller: LakehouseCaller) -> list[str] | None:
    """Which of ``captured`` (a table and the version a sender says they saw of it) the catalog does not hold, as the
    caller; None when the catalog could not be asked.

    A sender names the version of the row table they were looking at, and a publish names it as its run's input, so the
    send accepts it only when the table has that version: opened at it through the namespace, as the caller, with Lance's
    own checkout (`lance.dataset(..., version=)`), which reads that version's manifest and finds none past the table's
    latest or one cleanup removed. Measured 2026-11-16 on the ``dir`` catalog (pylance 13.0.0): DescribeTable ignores
    the request's ``version`` there, while the checkout refuses a version the table does not have.
    """
    unheld: list[str] = []
    for table, version in sorted(captured):
        try:
            located = state.settings.sources.table_named(table)
        except ValueError:
            unheld.append(f"version {version} of {table}")
            continue
        client = connect_as(located.source, caller)
        if isinstance(located.source, SjobodSource):
            client = OpeningNamespace(client)
        try:
            session = state.registry.session(located.source)
            bounded(lambda c=client, i=located.identifier, v=version, s=session: lance.dataset(namespace_client=c, table_id=i, version=v, session=s))  # noqa: TID251 - the annotator's own reads, outside WB-157
        except (ValueError, OSError) as exc:
            if not reads_as_absent(exc):
                logger.warning("send could not read version %s of %s; not accepting a version it did not check", version, table, exc_info=True)
                return None
            unheld.append(f"version {version} of {table}")
        except (lance_namespace.LanceNamespaceError, ServiceUnavailableError):
            logger.warning("send could not ask the catalog about %s; not accepting a version it did not check", table, exc_info=True)
            return None
    return unheld
