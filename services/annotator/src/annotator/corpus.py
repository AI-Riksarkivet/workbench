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
from collections.abc import Collection
from typing import TYPE_CHECKING, NamedTuple, Self

import lance
import lance_namespace
from pydantic import BaseModel, ConfigDict

from workbench.exceptions import ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.absence import reads_as_absent
from workbench.lancekit.catalog import OpeningNamespace, bounded
from workbench.lancekit.descriptor import Declared, SamplingBinding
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
    #: The table ``declared`` is told of the items of, by its name in the dataset, where that is not the default search's
    #: (:meth:`of_items_from`).
    items_from: str | None = None

    @property
    def items_table(self) -> str | None:
        """The table an item that records none was read from, the default search's, by its qualified name."""
        search = self.declared.search
        return self.handle.qualified_table(search.row_table) if search is not None else None

    def of_items_from(self, table: str | None) -> Self | None:
        """The corpus as it is told of the items read from ``table`` (`ItemSource.table`, a qualified name; the default
        search's where an item records none): the search that lists them first, and of what the dataset holds for sampling
        only what stands in their own table, since one key in two tables is two items. ``None`` where no search lists its
        items by that table any more."""
        if table is None or table == self.items_table:
            return self
        searches = self.declared.searches
        listing = next((search for search in searches if self.handle.qualified_table(search.row_table) == table), None)
        if listing is None:
            return None
        sampling, own = self.declared.sampling, listing.row_table
        if sampling is not None:
            scores, embeddings = sampling.scores, sampling.embeddings
            sampling = SamplingBinding(
                scores=scores if scores and scores.table == own else None, embeddings=embeddings if embeddings and embeddings.table == own else None
            )
        first = [listing, *(search for search in searches if search is not listing)]
        return self.model_copy(update={"declared": self.declared.model_copy(update={"searches": first, "sampling": sampling}), "items_from": own})


def item_dataset(where: str | None, default: str | None) -> str | None:
    """The dataset an item is of: the one its source names, else the deployment's default (an item sent naming none). The
    one rule every door reads an item's dataset by, and the name a send writes into the item's source, so a project's
    item of a row is keyed by one spelling of its dataset (`tasks_one_item_per_table_row`)."""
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
    #: Whether it is the dataset's default search's, which an item recorded with no table was read from.
    default: bool = False


class ItemsOf(NamedTuple):
    """Where a send's items were read: a dataset, and the table of it the sender names (None names none)."""

    dataset: str
    table: str | None = None


class Inputs(BaseModel):
    """What the caller's sources show of the places a send's items were read: the input table of each, and why the items of
    each dataset in ``refused`` cannot be sent."""

    found: dict[ItemsOf, InputTable | None]
    refused: dict[str, str]


def _is_table(client: lance_namespace.LanceNamespace, located: Located) -> bool:
    """Whether the catalog holds a table at ``located``, which a lakehouse names by its warehouse, its namespace and itself."""
    if len(located.identifier) < (3 if isinstance(located.source, SjobodSource) else 1):
        return False
    try:
        _table_uuid(client, located.source, located.identifier)
    except (lance_namespace.TableNotFoundError, lance_namespace.PermissionDeniedError):
        return False
    return True


def input_tables(state: AppState, places: Collection[ItemsOf], caller: LakehouseCaller) -> Inputs | None:
    """For each of ``places`` its source shows the caller, the table its items' captured version is a version of.

    A dataset (a namespace, possibly nested, or a source's root) is named by its source (`workbench.sources`), in a
    lakehouse with its warehouse first. Its items are the rows of its searches' tables, and each records the one the sender
    names, or the default search's: the table and version it was read from, from any source marked annotatable. A publish
    names a lakehouse's as its lineage inputs, which a target under the run rule requires, and writes every item's into its
    rows (`annotator.projects.publish`). None for a dataset that declares no search.

    ``refused`` says why no item of a dataset can be sent: it has no descriptor, its items are texts its tables do not
    hold, a sender names a table that lists none of its items, or the name is a table's, which no door opens an item by. A
    name in neither is one the caller cannot open on the canvas: absent, refused, or of a source not marked annotatable.
    None when a catalog could not be asked.
    """
    sources = state.settings.sources
    found: dict[ItemsOf, InputTable | None] = {}
    refused: dict[str, str] = {}
    for name in sorted({place.dataset for place in places}):
        try:
            located = sources.locate(name)
            client = connect_as(located.source, caller)
            try:
                corpus, lost = _labelled(state, name, caller)
            except NotFoundError:
                if _is_table(client, located):
                    holder = f"{located.source.name}{SOURCE_SEPARATOR}{located.source.delimiter.join(located.identifier[:-1])}"
                    refused[name] = f"{name} is a table, and items are sent by the dataset that holds it, {holder}"
                continue
            if lost is not None:
                refused[name] = f"the items of {name} have no text to label: {lost}"
                continue
            listed = {search.row_table for search in corpus.declared.searches}
            for place in (place for place in places if place.dataset == name):
                default = corpus.declared.search.row_table if corpus.declared.search else None
                table = place.table or default
                if table is None:
                    found[place] = None
                elif table in listed:
                    uuid = _table_uuid(client, located.source, corpus.handle.table_id(table))
                    found[place] = InputTable(name=corpus.handle.qualified_table(table), uuid=uuid, default=table == default)
                else:
                    refused[name] = f"{table} is not a table {name} lists its items by"
        except NoDescriptor as exc:
            refused[name] = str(exc)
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
    return Inputs(found=found, refused=refused)


def unheld_versions(state: AppState, captured: set[tuple[str, int]], caller: LakehouseCaller) -> list[str] | None:
    """Which of ``captured`` (a table and the version a sender says they saw of it) the catalog does not hold, as the
    caller; None when the catalog could not be asked.

    A sender names the version of the table they were looking at, and a publish names it as its run's input, so the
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
