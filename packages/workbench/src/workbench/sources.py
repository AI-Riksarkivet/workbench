"""The sources a deployment reads: each a lance-namespace or a Lance table, declared in git, read through one seam.

A deployment names its sources in one declaration (``WORKBENCH_SOURCES_FILE``, a JSON file the chart renders from its
values and the local stack writes from a file), each by a name and a kind:

- ``sjobod``: a Sjöbod lakehouse. Its catalog is the lakehouse's REST door (``uri``), reached through pylance's
  ``RestNamespace`` with the identity the source names: the person's own token under the deployment's delegation, the
  service's own projected ServiceAccount token, or none. ``dir`` names a directory catalog laid out as Sjöbod lays its catalog
  out (``<warehouse>$<namespace>``), a stand-in for development and the offline suite with nobody to authenticate.
- ``namespace``: any lance-namespace implementation, by the name or class path ``lance_namespace.connect`` takes and its
  properties (`lance_docs/ns_catalog/namespace/index.md`; the directory and REST ones are native).
- ``tables``: a bare Lance table (a path ending ``.lance``) or a directory of them, by URI, read through lance-namespace's
  directory catalog in its V1 shape (`lance_docs/ns_catalog/catalog/dir/index.md` § V1: every ``<name>.lance`` under the
  root is a table of the root namespace) with the manifest off, so a read never writes one.

THE ONE SWITCH. Everything Sjöbod-specific belongs to the ``sjobod`` kind alone: a token addressed to the lakehouse, the
``x-lance-originator`` and ``x-sjobod-*`` context headers, the warehouse-first id rule, and publish.
Every other source is plain lance-namespace or plain Lance, read with no token through a namespace that can only read
(`workbench.lancekit.confined`), only tables it lists, only under the locations git declares, and only on the storage
options git declares (:func:`connect_source`).

WHAT IS LABELLED. A lakehouse's datasets are always annotated. Any other source's are only where git marks the source
``annotatable: true`` (:func:`annotatable`): its rows are still only read. The work people do on any source's items is
the annotator's own, in its own database, so labeling needs no lakehouse; only a publish does, and lands in one.

WHO DECIDES A READ. A ``sjobod`` source read as the person (``identity: person``) is the lakehouse's to decide, on the
person's own token. Every other source, and a ``sjobod`` source read as the workbench (``identity: service``), has no
catalog that knows the person, so the workbench's own OpenFGA decides: ``reader`` on ``source:<name>``, which the model
writer converges from each source's ``readers`` (organisations and people, :class:`SourceReaders`); a source that names
no reader is read by nobody (:func:`workbench_decides`). ``identity: none`` is a directory stand-in's alone, for
development.

A dataset is a namespace of a source holding tables, at any depth including the root; its id is the source's name, a
``~``, and the namespace's id joined by the source's delimiter (``lake~acme$corpus``, ``archive~``), so two sources never
collide and a link names where its data came from. Every segment of an id a request names is checked before any
catalog sees it (`workbench.source_names`).

WHERE ITS MEDIA LIES. A row may name its media outside its table (an External blob); it is read only under a location the
source declares (:func:`media_locations`: its tables' own, and each ``media`` entry's), and ``media`` says where media a
table names under a prefix lives now (:class:`MediaRewrite`, applied by `workbench.lancekit.blob_reads`).

No credential is declared: every property and storage option is held to an allow-list (`workbench.source_keys`), and a
location carries no user, password, query or fragment. A ``sjobod`` source's token comes from the person or the
workbench's client, and a store credential from the catalog's vend or the workload's own identity.
"""

from __future__ import annotations

import json
import os
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Literal, Self

import lance_namespace
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from workbench.exceptions import ForbiddenError, ServiceUnavailableError
from workbench.governed.principal import PrincipalKey
from workbench.lancekit.catalog import connect_catalog
from workbench.lancekit.confined import ConfinedNamespace, OutsideDeclaredBase, split_location, within
from workbench.lancekit.walk import Escapes, Missing, Unreadable, open_directory_beneath
from workbench.naming import CATALOG_DELIMITER
from workbench.source_keys import check_location, check_media_location, check_media_reach, check_properties, check_storage, without_a_credential
from workbench.source_names import SOURCE_SEPARATOR, check_segments


if TYPE_CHECKING:
    from collections.abc import Callable

    import lance
    from lance_namespace import LanceNamespace

    from workbench.governed.token_exchange import LakehouseCaller


#: A source's name: a DNS label, so it survives every place an id travels (a URL path segment, a table digest, a log).
SourceName = Annotated[str, StringConstraints(pattern=r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")]

#: An organisation id, as the workbench's organisations are declared (`workbench.governed.auth.write_model`).
OrgId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,64}$")]


class SourceKind(StrEnum):
    SJOBOD = "sjobod"
    NAMESPACE = "namespace"
    TABLES = "tables"


class SourceIdentity(StrEnum):
    """Who a ``sjobod`` source is read as."""

    #: The person, on their own token under the deployment's delegation (exchanged, or passed on).
    PERSON = "person"
    #: The service's own identity, its pod's projected token: every person reads what the workbench's grants admit.
    SERVICE = "service"
    #: Nobody: a directory catalog standing in for a lakehouse in development, which authenticates no one.
    NONE = "none"


class SourceReaders(BaseModel):
    """Who may read a source the workbench decides for: the members of these organisations, and these people."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    orgs: list[OrgId] = Field(default_factory=list)
    people: list[PrincipalKey] = Field(default_factory=list)


class MediaRewrite(BaseModel):
    """Where the external media a source's tables name under ``prefix`` is read now: ``location``.

    A blob v2 cell may name an object outside its table (`lance_docs/lance/format/table/blob.md` § External Resolution),
    by the path of the machine that wrote it. The location is itself a place the source is declared to read media from
    (:func:`media_locations`); the prefix only matches what the table says, whole path segments at a time. An entry that
    moves media (its location is not its prefix) moves it to a local path: pylance 13.0.0's Python API reads an object a
    table does not name only through a table, so a store's object is read only where its row names it.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    prefix: str
    location: str

    @model_validator(mode="after")
    def _allowed(self) -> Self:
        check_media_location(self.prefix, local=False)
        check_media_location(self.location, local=self.location != self.prefix)
        check_media_reach(self.location)
        return self


class _Source(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    name: SourceName
    #: What a person reading the dataset list sees beside the name.
    title: str = ""
    #: Who may read it, where the workbench decides (:func:`workbench_decides`); none named, nobody reads it.
    readers: SourceReaders = Field(default_factory=SourceReaders)
    #: Where its tables' external media is read now, the first entry whose prefix matches applied
    #: (`workbench.lancekit.blob_reads`).
    media: list[MediaRewrite] = Field(default_factory=list)


class SjobodSource(_Source):
    """A Sjöbod lakehouse: its catalog's REST door, or a directory catalog standing in for it."""

    kind: Literal[SourceKind.SJOBOD] = SourceKind.SJOBOD
    uri: str | None = None
    dir: Path | None = None
    delimiter: str = Field(default=CATALOG_DELIMITER, min_length=1)
    identity: SourceIdentity = SourceIdentity.PERSON

    @model_validator(mode="after")
    def _one_catalog(self) -> Self:
        if (self.uri is None) == (self.dir is None):
            raise ValueError(f"Sjöbod source {self.name!r} names exactly one of `uri` (the lakehouse catalog's REST door) and `dir` (a directory catalog)")
        if self.dir is not None and self.identity is not SourceIdentity.NONE:
            raise ValueError(f"Sjöbod source {self.name!r} is a directory catalog, which authenticates nobody: its identity is `none`")
        if self.uri is not None:
            check_location(self.uri)
            if self.identity is SourceIdentity.NONE:
                raise ValueError(f"Sjöbod source {self.name!r} is a lakehouse's REST door, which is read as the person or the workbench, never as nobody")
        if self.identity is SourceIdentity.PERSON and (self.readers.orgs or self.readers.people):
            raise ValueError(f"Sjöbod source {self.name!r} is read as the person, so the lakehouse decides who reads it: it names no `readers`")
        return self


class _LabelledOnlyIfMarked(_Source):
    #: Whether its datasets may be sent to a project and labelled (:func:`annotatable`): off unless git marks it.
    annotatable: bool = False


class NamespaceSource(_LabelledOnlyIfMarked):
    """A lance-namespace implementation the allow-list knows (`workbench.source_keys`), by name, and its properties."""

    kind: Literal[SourceKind.NAMESPACE] = SourceKind.NAMESPACE
    impl: str = Field(min_length=1)
    properties: dict[str, str] = Field(default_factory=dict)
    #: Object-store options its tables are read on, in place of any the catalog answers.
    storage: dict[str, str] = Field(default_factory=dict)
    #: Where its tables may lie: a DescribeTable naming a location under none of these is refused. A directory catalog's
    #: is its root; every other implementation names its own.
    locations: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _allowed(self) -> Self:
        check_properties(self.impl, self.properties)
        check_storage(self.storage)
        for location in self.locations:
            check_location(location)
        if self.impl == "dir" and "root" not in self.properties:
            raise ValueError(f"source {self.name!r} is a directory catalog and names no `root`")
        if self.impl != "dir" and not self.locations:
            raise ValueError(f"source {self.name!r} names no `locations`: the store prefixes its tables may be read under")
        return self

    @property
    def roots(self) -> list[str]:
        return [self.properties["root"]] if self.impl == "dir" and not self.locations else list(self.locations)

    @property
    def delimiter(self) -> str:
        """The delimiter the implementation joins an id with: its ``delimiter`` property, else the spec's default
        (`lance_docs/ns_catalog/spec.yaml`: "When not specified, the `$` delimiter must be used")."""
        return self.properties.get("delimiter") or CATALOG_DELIMITER


class TablesSource(_LabelledOnlyIfMarked):
    """A bare Lance table (a URI ending ``.lance``) or a directory of them, read through the directory catalog's V1 shape."""

    kind: Literal[SourceKind.TABLES] = SourceKind.TABLES
    uri: str = Field(min_length=1)
    #: Object-store options (`lance_docs/lance/guide/object_store.md`), each passed as the directory catalog's
    #: ``storage.<name>`` property: a region, an endpoint, never a key.
    storage: dict[str, str] = Field(default_factory=dict)

    @field_validator("storage")
    @classmethod
    def _allowed_storage(cls, value: dict[str, str]) -> dict[str, str]:
        return check_storage(value)

    @field_validator("uri")
    @classmethod
    def _plain_uri(cls, value: str) -> str:
        return check_location(value)

    @property
    def delimiter(self) -> str:
        return CATALOG_DELIMITER

    @property
    def root(self) -> str:
        """The directory the catalog reads: the URI itself, or a single table's parent."""
        return self.uri.rstrip("/").rsplit("/", 1)[0] if self.single is not None else self.uri

    @property
    def single(self) -> str | None:
        """The one table a ``.lance`` URI names (its name without the suffix), or ``None`` for a directory."""
        last = self.uri.rstrip("/").rsplit("/", 1)[-1]
        return last.removesuffix(".lance") if last.endswith(".lance") and len(last) > len(".lance") else None


type Source = Annotated[SjobodSource | NamespaceSource | TablesSource, Field(discriminator="kind")]


class Located(BaseModel):
    """A qualified name resolved: its source and the id within it (a namespace's, or a table's)."""

    model_config = ConfigDict(frozen=True)

    source: SjobodSource | NamespaceSource | TablesSource
    identifier: list[str]


class Sources(BaseModel):
    """Every source one process reads, by name; at most one lakehouse."""

    model_config = ConfigDict(frozen=True)

    items: list[Source] = Field(min_length=1)

    @model_validator(mode="after")
    def _distinct(self) -> Self:
        names = [source.name for source in self.items]
        if len(set(names)) != len(names):
            raise ValueError(f"source names must be distinct: {names}")
        if sum(isinstance(source, SjobodSource) for source in self.items) > 1:
            # One lakehouse is where a publish lands, so a second would leave it undecided.
            raise ValueError("at most one source is a Sjöbod lakehouse")
        return self

    @classmethod
    def read(cls, path: Path) -> Sources:
        """The declaration at ``path``: ``{"sources": [...]}``. A local path a source names relative (a lakehouse's ``dir``, a
        directory catalog's ``root``, a ``tables`` source's ``uri``) is read from the declaration's own directory, so one
        file declares a set of sources laid out beside it."""
        base = path.parent
        declared = cls(items=json.loads(path.read_text())["sources"])
        return cls(items=[_beside(source, base) for source in declared.items])

    @property
    def lakehouse(self) -> SjobodSource | None:
        """The Sjöbod source, which alone holds the annotation tables and is published to."""
        return next((source for source in self.items if isinstance(source, SjobodSource)), None)

    def named(self, name: str) -> SjobodSource | NamespaceSource | TablesSource:
        """Raises:
        ValueError: No source has that name."""
        found = next((source for source in self.items if source.name == name), None)
        if found is None:
            raise ValueError(f"no source is named {name!r}")
        return found

    def locate(self, qualified: str) -> Located:
        """``<source>~<id>`` as its source and the id within it, split on the source's delimiter; the empty id is the root.

        Raises:
            ValueError: The name carries no source, names no declared one, or holds an empty segment.
        """
        name, separator, rest = qualified.partition(SOURCE_SEPARATOR)
        if not separator:
            raise ValueError(f"{qualified!r} names no source: write it <source>{SOURCE_SEPARATOR}<id>")
        source = self.named(name)
        identifier = check_segments(rest.split(source.delimiter) if rest else [], source.delimiter)
        return Located(source=source, identifier=identifier)

    def dataset(self, qualified: str) -> Located:
        """A dataset's id resolved; a lakehouse dataset is warehouse-qualified, since a one-segment name in Sjöbod is a
        warehouse, which serves no tables (`docs/sjobod/COMMIT-EVENTS.md`).

        Raises:
            ValueError: As :meth:`locate`, or a lakehouse id with fewer than two segments.
        """
        located = self.locate(qualified)
        if isinstance(located.source, SjobodSource) and len(located.identifier) < 2:
            delimiter = located.source.delimiter
            raise ValueError(f"lakehouse dataset {qualified!r} is not warehouse-qualified: write it {located.source.name}:<warehouse>{delimiter}<namespace>")
        return located

    def table(self, qualified_dataset: str, table: str) -> Located:
        """One table of a dataset.

        Raises:
            ValueError: As :meth:`dataset`, or the table name is empty or carries the source's delimiter, which would split
                it into another namespace server-side.
        """
        located = self.dataset(qualified_dataset)
        check_segments([table], located.source.delimiter)
        return Located(source=located.source, identifier=[*located.identifier, table])

    def table_named(self, qualified: str) -> Located:
        """A table by its qualified name (``<source>~<namespace>$<table>``): a lakehouse table is three or more segments,
        and a source naming one ``.lance`` table holds that table alone.

        Raises:
            ValueError: As :meth:`locate`, or the name cannot be a table of its source.
        """
        located = self.locate(qualified)
        source, identifier = located.source, located.identifier
        if not identifier or (isinstance(source, SjobodSource) and len(identifier) < 3):
            raise ValueError(f"{qualified!r} is not a table of source {source.name!r}")
        if isinstance(source, TablesSource) and source.single is not None and identifier != [source.single]:
            raise ValueError(f"source {source.name!r} holds the one table {source.single!r}")
        return located


def _local(location: str) -> bool:
    return "://" not in location and not Path(location).is_absolute()


def _beside(source: SjobodSource | NamespaceSource | TablesSource, base: Path) -> SjobodSource | NamespaceSource | TablesSource:
    if isinstance(source, SjobodSource) and source.dir is not None and not source.dir.is_absolute():
        return source.model_copy(update={"dir": base / source.dir})
    if isinstance(source, NamespaceSource) and source.impl == "dir" and _local(root := source.properties.get("root", "/")):
        return source.model_copy(update={"properties": {**source.properties, "root": str(base / root)}})
    if isinstance(source, TablesSource) and _local(source.uri):
        return source.model_copy(update={"uri": str(base / source.uri)})
    return source


def qualify(source: SjobodSource | NamespaceSource | TablesSource, identifier: list[str]) -> str:
    """The qualified name of ``identifier`` in ``source``."""
    return f"{source.name}{SOURCE_SEPARATOR}{source.delimiter.join(identifier)}"


def workbench_decides(source: SjobodSource | NamespaceSource | TablesSource) -> bool:
    """Whether the workbench's own OpenFGA decides who reads ``source`` (``reader`` on ``source:<name>``): every source no
    catalog decides for per person, a lakehouse read as the workbench among them."""
    if isinstance(source, SjobodSource):
        return source.identity is SourceIdentity.SERVICE
    return True


def lists_alike(source: SjobodSource | NamespaceSource | TablesSource) -> bool:
    """Whether ``source`` lists to every caller what it lists to the workbench, so a table its listing leaves out is one it
    does not hold: every source but a lakehouse read as the person, which lists each caller only what they may describe and
    answers a table its reader may not see as one that is not there (Sjöbod's route guard, `refused_read_as_absent`, to any
    identity, the workbench's own among them)."""
    return not (isinstance(source, SjobodSource) and source.identity is SourceIdentity.PERSON)


def require_admitted(source: SjobodSource | NamespaceSource | TablesSource, caller: LakehouseCaller) -> None:
    """Refuse (403) a read of ``source`` the workbench decides for (:func:`workbench_decides`) by a caller its store did not
    admit (``caller.admitted``, from `workbench.media.source_gate.admit`). Every read of a source resolves it here first,
    a dataset's (`workbench.lancekit.registry.DatasetRegistry.get`) and a table's (:func:`connect_as`) alike, so the
    source a door reads is the source that was checked, whatever the request named.

    Raises:
        ForbiddenError: The source is the workbench's to decide and the caller is not one of its readers.
    """
    if workbench_decides(source) and source.name not in caller.admitted:
        raise ForbiddenError(f"{caller.subject} may not read source {source.name!r}")


def connect_as(source: SjobodSource | NamespaceSource | TablesSource, caller: LakehouseCaller) -> LanceNamespace:
    """``caller``'s namespace client on ``source`` (:func:`connect_source` on their tokens), once :func:`require_admitted`
    lets them read it.

    Raises:
        ForbiddenError: As :func:`require_admitted`.
    """
    require_admitted(source, caller)
    return connect_source(source, person=caller.token, service=caller.service)


def media_locations(source: SjobodSource | NamespaceSource | TablesSource) -> list[str]:
    """Where an external blob of ``source``'s tables may be read from: the locations its tables are declared to lie under
    (a lakehouse's REST door declares none: its tables' own locations are what it vends) and each ``media`` location."""
    if isinstance(source, SjobodSource):
        declared = [str(source.dir)] if source.dir is not None else []
    elif isinstance(source, NamespaceSource):
        declared = source.roots
    else:
        declared = [source.root]
    return [*declared, *(rewrite.location for rewrite in source.media)]


def _is_local(location: str) -> bool:
    return split_location(location)[0] == "file://"


def _beneath(location: str, roots: list[str]) -> bool:
    """Whether ``location`` lies under one of ``roots`` as spelled, and, when it is local, is a directory there reached
    from its top root through no link (`workbench.lancekit.walk`). A local one that is not there, or cannot be walked,
    is not admitted: the check admits nothing it could not verify."""
    if not within(location, roots):
        return False
    if not _is_local(location):
        return True
    try:
        os.close(open_directory_beneath(split_location(location)[1], roots))
    except (Escapes, Missing, Unreadable):
        # Admitted only what was verified: a base not there yet could be made a link once its version is pinned, and
        # one that cannot be walked could hide one.
        return False
    return True


def require_bases_declared(ds: lance.LanceDataset, source: SjobodSource | NamespaceSource | TablesSource, table: str) -> list[str]:
    """The storage bases ``ds``'s manifest registers, once each lies where ``source`` admits it: under the locations it
    declares (:func:`media_locations`) or the table's own root, a local one reached through no link below them. A shallow
    clone names its source table as a base, and a branch lives under the table's own ``tree/``
    (`lance_docs/lance/format/table/layout.md` § Base Path System, `branch_tag.md` § Branch Datasets), so a clone of a
    table the source declares and every branch are read. A lakehouse read at its REST door declares no locations: Sjöbod
    registers a table's bases itself and refuses one a writer plants (Sjöbod's
    `test_a_planted_base_is_refused_and_freezes_nothing`, `test_an_external_blob_base_is_authorized_per_table`), and vends
    the store credential for each, so a base there is admitted on the table's own scheme, never a local path.

    Raises:
        OutsideDeclaredBase: A base lies elsewhere (403): the table is not read.
    """
    bases = [str(base.path) for base in ds.base_paths().values()]
    if isinstance(source, SjobodSource) and source.uri is not None:
        scheme = split_location(ds.uri)[0].split("://")[0]
        outside = [base for base in bases if _is_local(base) or split_location(base)[0].split("://")[0] != scheme]
    else:
        reach = [*media_locations(source), ds.uri]
        outside = [base for base in bases if not _beneath(base, reach)]
    if outside:
        raise OutsideDeclaredBase(f"source {source.name!r} does not admit table {table!r}: it registers a storage base outside the locations it declares")
    return bases


def annotatable(source: SjobodSource | NamespaceSource | TablesSource) -> str | None:
    """Why a dataset of ``source`` cannot be annotated, or ``None`` when it can: a lakehouse's always can, and any other
    source's only when git marks it ``annotatable``."""
    if isinstance(source, SjobodSource) or source.annotatable:
        return None
    words = source.name.replace("_", " ").replace("-", " ").strip() or source.name
    # As the app calls a source: its title, else its name in words (`#lib/dataset-label.ts` `inWords`).
    shown = source.title or f"{words[0].upper()}{words[1:]}"
    return f"{shown} can be read here but not labeled: whoever runs the workbench may allow labeling it"


def connect_source(
    source: SjobodSource | NamespaceSource | TablesSource,
    *,
    person: Callable[[], str] | None,
    service: Callable[[], str] | None,
    headers: dict[str, str] | None = None,
) -> LanceNamespace:
    """The namespace client ``source`` is read through, presenting the token its identity names.

    ``person`` and ``service`` answer the person's and the workbench's own token for the lakehouse; only a ``sjobod`` source
    over REST ever presents one, and only the one its identity names. ``headers`` (``x-lance-originator``, the run rule's)
    are the lakehouse's context headers, refused for any other source.

    Every other source is reached through :class:`~workbench.lancekit.confined.ConfinedNamespace`: read-only, only the
    tables it lists, under the locations it is declared to read, on the storage options it is declared with.

    Raises:
        TypeError: ``headers`` were given for a source other than a lakehouse.
        ServiceUnavailableError: A lakehouse read as the workbench, and the process names no client to read it as.
    """
    if isinstance(source, SjobodSource):
        if source.dir is not None:
            return lance_namespace.connect("dir", {"root": str(source.dir)})
        if source.uri is None:
            raise TypeError("a Sjöbod source's validator admits none without a catalog")
        if source.identity is SourceIdentity.SERVICE and service is None:
            raise ServiceUnavailableError(f"source {source.name!r} is read as the workbench, and this service mounts no token of its own")
        token = service if source.identity is SourceIdentity.SERVICE else person
        return connect_catalog(source.uri, token=token, delimiter=source.delimiter, headers=headers)
    if headers:
        raise TypeError(f"source {source.name!r} is not a lakehouse: it takes no lakehouse context header")
    options = without_a_credential(source.storage)
    storage = {f"storage.{k}": v for k, v in options.items()}
    if isinstance(source, NamespaceSource):
        inner = lance_namespace.connect(source.impl, dict(source.properties) | (storage if source.impl == "dir" else {}))
        return ConfinedNamespace(inner, name=source.name, roots=source.roots, storage=options, only=None, delimiter=source.delimiter)
    inner = lance_namespace.connect("dir", {"root": source.root, "manifest_enabled": "false", "dir_listing_enabled": "true"} | storage)
    return ConfinedNamespace(inner, name=source.name, roots=[source.root], storage=options, only=source.single, delimiter=source.delimiter)


__all__ = [
    "SOURCE_SEPARATOR",
    "Located",
    "MediaRewrite",
    "NamespaceSource",
    "SjobodSource",
    "Source",
    "SourceIdentity",
    "SourceKind",
    "SourceReaders",
    "Sources",
    "TablesSource",
    "annotatable",
    "connect_as",
    "connect_source",
    "media_locations",
    "qualify",
    "require_admitted",
    "require_bases_declared",
    "workbench_decides",
]
