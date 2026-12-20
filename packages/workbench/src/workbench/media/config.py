"""The media services' settings: what the viewer, search and the annotator share, on the kit's `Settings`.

Read once by each service's own getter (`viewer.core.config.get_viewer_settings` and its siblings); routers read it off
``state.settings`` (the injected :class:`~workbench.media.state.AppState`). Only env-varying values live here —
algorithmic constants (RRF k, probe tokens, column-exclude sets) stay as module constants in their feature packages.

Every name is a ``WORKBENCH_*`` one; what only one service reads is that service's own (``VIEWER_*``, ``SEARCH_*``,
``ANNOTATOR_*``, on its own class).
"""

from __future__ import annotations

from pathlib import Path
from typing import ClassVar, Final, Literal, Self

from pydantic import Field, PrivateAttr, model_validator

from workbench.config import Settings as ServiceSettings
from workbench.descriptors import DescriptorReads
from workbench.governed.proof_records import ProofRecords
from workbench.governed.secret_store import PoolLogin, SecretStoreSettings
from workbench.governed.settings import GovernedAuthSettings, LakehouseTokenSettings
from workbench.media.memory import BASELINE_BYTES, CALLER_SESSIONS, DEFAULT_LIMIT_BYTES, OWN_SESSION_BYTES, MemoryBudget
from workbench.sources import RaskSource, Source, SourceIdentity, Sources, workbench_decides


_LOOPBACK: Final = frozenset({"127.0.0.1", "::1", "localhost"})


def _refuse_unsafe_session(prefix: str, host: str | None, sslmode: str, ca_file: Path | None, logins: str | None, user: str | None) -> None:
    """Refuse a session to the annotator's database (``<prefix>_*``) that trusts an unverified server or a login with no
    credential off the loopback.

    Raises:
        ValueError: naming the setting at fault.
    """
    if host is None:
        return
    if sslmode == "verify-full" and ca_file is None:
        raise ValueError(f"{prefix}_SSLMODE=verify-full needs {prefix}_CA_FILE: the CA the database's certificate is checked against")
    if sslmode == "disable" and host not in _LOOPBACK:
        raise ValueError(f"{prefix}_SSLMODE=disable is for a database on the loopback; {host} is not")
    if (logins is None) == (user is None):
        raise ValueError(f"set exactly one of {prefix}_LOGINS (the secret store issues the logins) and {prefix}_USER (a loopback role)")
    if user is not None and host not in _LOOPBACK:
        raise ValueError(f"{prefix}_USER logs in with no credential, which only a database on the loopback takes; {host} is not")


class MediaSettings(SecretStoreSettings, ServiceSettings):
    """The settings every media service reads: the kit's (`workbench.config.Settings`: CORS, docs, the body cap, the
    audit trail, telemetry), the sources, and the model servers the viewer reports on and search queries."""

    #: The text-embedding and reranking model servers: search's semantic and reranked queries, and the viewer's health
    #: badge, which reports whether each answers.
    embed_url: str = Field(default="http://127.0.0.1:8001", alias="WORKBENCH_EMBED_URL")
    rerank_url: str = Field(default="http://127.0.0.1:8002", alias="WORKBENCH_RERANK_URL")
    #: How long one search may wait on the model servers in all, its embedding and its rerank together: each call is
    #: given what is left (`search.services.encoders.base.Deadline`), and a search past it answers 503. The route in
    #: front of search must outlast it (the chart's `media.search.routeTimeoutSeconds`).
    models_deadline_seconds: float = Field(default=100.0, gt=0, le=600, alias="WORKBENCH_MODELS_DEADLINE_SECONDS")
    #: Where a dataset's descriptor may be given as a file (`<dataset id>.json`) instead of stamped on its table.
    descriptor_dir: Path = Field(default=Path("config/descriptors"), alias="WORKBENCH_DESCRIPTOR_DIR")
    #: The annotator's PostgreSQL, where the descriptors people set are kept (`workbench.descriptors`), read as a role that
    #: may only select them. Unset, no person's descriptor is read here and every dataset without a file or a stamp is a
    #: plain table. Names only: each connection logs in with a login the secret store issues (`*_LOGINS`).
    descriptors_host: str | None = Field(default=None, alias="WORKBENCH_DESCRIPTORS_HOST")
    #: What this service answers while the descriptors' database cannot be reached: a dataset it cannot check is shown
    #: as a plain table (reading data never waits on that database), or the read is refused 503 with Retry-After. The
    #: service's choice, never a deployment's: the viewer and search show; the annotator, whose doors would read a
    #: missing descriptor as "this dataset cannot be labelled", refuses.
    descriptor_outage_reads_plain: ClassVar[bool] = True
    descriptors_port: int = Field(default=5432, ge=1, le=65535, alias="WORKBENCH_DESCRIPTORS_PORT")
    descriptors_database: str = Field(default="annotator", min_length=1, alias="WORKBENCH_DESCRIPTORS_DATABASE")
    #: The secret store's `creds/<role>` path that issues this service's logins to the descriptors, each a role of its
    #: own that the store drops when its lease ends; or, for a database on the loopback with no store (the local stack),
    #: the role ``WORKBENCH_DESCRIPTORS_USER`` it trusts there. Exactly one of the two.
    descriptors_logins: str | None = Field(default=None, alias="WORKBENCH_DESCRIPTORS_LOGINS")
    descriptors_user: str | None = Field(default=None, alias="WORKBENCH_DESCRIPTORS_USER")
    #: The role every descriptors session acts as (`-c role=`): the base role an issued login is a member of.
    descriptors_role: str | None = Field(default=None, alias="WORKBENCH_DESCRIPTORS_ROLE")
    descriptors_sslmode: Literal["disable", "verify-full"] = Field(default="verify-full", alias="WORKBENCH_DESCRIPTORS_SSLMODE")
    descriptors_ca_file: Path | None = Field(default=None, alias="WORKBENCH_DESCRIPTORS_CA_FILE")
    #: The annotator's database, where every replica of every service records the DPoP proofs it accepts, so one is
    #: accepted once across them (`workbench.governed.proof_records`). Unset, this process records them in its own
    #: memory, which only a single process may rely on; the chart names it whenever authentication is on.
    proofs_host: str | None = Field(default=None, alias="WORKBENCH_PROOFS_HOST")
    proofs_port: int = Field(default=5432, ge=1, le=65535, alias="WORKBENCH_PROOFS_PORT")
    proofs_database: str = Field(default="annotator", min_length=1, alias="WORKBENCH_PROOFS_DATABASE")
    #: The secret store's `creds/<role>` path that issues this service's logins to record proofs; or, for a database on
    #: the loopback with no store (the local stack), the role ``WORKBENCH_PROOFS_USER`` it trusts there. Exactly one.
    proofs_logins: str | None = Field(default=None, alias="WORKBENCH_PROOFS_LOGINS")
    proofs_user: str | None = Field(default=None, alias="WORKBENCH_PROOFS_USER")
    #: The role every proofs session acts as (`-c role=`): this service's own recorder, which may insert and sweep the
    #: proofs and read nothing else.
    proofs_role: str | None = Field(default=None, alias="WORKBENCH_PROOFS_ROLE")
    proofs_sslmode: Literal["disable", "verify-full"] = Field(default="verify-full", alias="WORKBENCH_PROOFS_SSLMODE")
    proofs_ca_file: Path | None = Field(default=None, alias="WORKBENCH_PROOFS_CA_FILE")
    #: The request-body ceiling for the media apps.
    #:
    #: Search takes a query image as a MULTIPART UPLOAD, and a file part is spooled to a SpooledTemporaryFile in FULL
    #: before the handler is entered, so the handler's own `read(cap + 1)` bounds its memory and cannot bound the
    #: landing zone: the cap at the door does.
    #:
    #: 32 MiB, not the factory's 64: it stays ABOVE search's `_MAX_IMAGE_BYTES` (25 MiB) so the handler's own 400, which
    #: names the limit in the caller's terms, is still the message an oversize image gets, rather than a bare 413 from
    #: the door.
    max_body_bytes: int = Field(default=32 * 1024 * 1024, ge=0, alias="WORKBENCH_MAX_BODY_BYTES")
    #: The one memory budget of the data answers this pod keeps (`workbench.lancekit.answers.Answers`): every kept answer
    #: (search's hits, the atlas's points, a derived view, the knowledge graph's engine, a page of rows) shares it, the
    #: least recently used dropped first, and an answer larger than half of it is served and never kept. `0` keeps none; every
    #: answer is still tagged and revalidated. The chart sets it per service from `media.<service>.answerBytes`, sized
    #: against the pod's memory limit.
    answer_bytes: int = Field(default=192 * 1024 * 1024, ge=0, alias="WORKBENCH_ANSWER_BYTES")
    #: The pod's memory limit, which the chart renders from the container's own ``resources.limits.memory`` (the
    #: downward API), and which the pod's one memory budget divides (`workbench.media.memory`). A process that names none
    #: assumes the chart's viewer limit.
    memory_limit_bytes: int = Field(default=DEFAULT_LIMIT_BYTES, gt=0, alias="WORKBENCH_MEMORY_LIMIT_BYTES")

    #: The sources the media plane reads (`workbench.sources`): the declaration git holds, as the file the deployment
    #: mounts (``WORKBENCH_SOURCES_FILE``) or, for a test or a one-off run, its ``sources`` list inline
    #: (``WORKBENCH_SOURCES``, JSON). Exactly one of the two.
    sources_file: Path | None = Field(default=None, alias="WORKBENCH_SOURCES_FILE")
    sources_inline: list[Source] | None = Field(default=None, alias="WORKBENCH_SOURCES")
    #: The dataset a request that names none reads, written ``<source>~<namespace>``; unset, such a request is a 404.
    default_dataset: str | None = Field(default=None, alias="WORKBENCH_DEFAULT_DATASET")

    _sources: Sources = PrivateAttr()
    _memory: MemoryBudget = PrivateAttr()

    @model_validator(mode="after")
    def _read_sources(self) -> Self:
        """The declaration, read and checked at load: a deployment that names no source, names it twice, or names a default
        dataset no source could hold fails here rather than at its first request."""
        if (self.sources_file is None) == (self.sources_inline is None):
            raise ValueError("set exactly one of WORKBENCH_SOURCES_FILE (the declaration's file) and WORKBENCH_SOURCES (its sources, inline)")
        self._sources = Sources.read(self.sources_file) if self.sources_file is not None else Sources(items=list(self.sources_inline or []))
        if self.default_dataset is not None:
            self._sources.dataset(self.default_dataset)
        return self

    @property
    def sources(self) -> Sources:
        return self._sources

    def reads_through_lancedb(self) -> bool:
        """Whether the service opens tables through lancedb (`workbench.lancekit.registry.DatasetHandle.open_table`), so
        its callers' pairs make a lancedb session beside their lance one; a service that never does gives its lance
        sessions the whole share."""
        return True

    def own_session_count(self) -> int:
        """How many Lance sessions the service holds at once as itself, beside its callers' kept ones."""
        return 0

    def reserved_memory(self) -> dict[str, int]:
        """What the pod holds besides its callers' Lance sessions' caches, by name: a service adds its own heavy work."""
        own = {"own sessions": self.own_session_count() * OWN_SESSION_BYTES} if self.own_session_count() else {}
        return {"baseline": BASELINE_BYTES, "answers": self.answer_bytes, **own}

    @model_validator(mode="after")
    def _memory_fits(self) -> Self:
        """The pod's budget, checked at load: settings whose parts do not fit the pod's limit fail here, naming it, rather
        than when the pod is killed for memory (`workbench.media.memory.MemoryBudget.of`)."""
        self._memory = MemoryBudget.of(
            self.memory_limit_bytes, self.reserved_memory(), CALLER_SESSIONS * len(self._sources.items), lancedb=self.reads_through_lancedb()
        )
        return self

    @property
    def memory(self) -> MemoryBudget:
        """The pod's one memory budget: the room its callers' Lance sessions share (`workbench.lancekit.sessions`)."""
        return self._memory

    @model_validator(mode="after")
    def _state_sessions_verify_their_server(self) -> Self:
        _refuse_unsafe_session(
            "WORKBENCH_DESCRIPTORS", self.descriptors_host, self.descriptors_sslmode, self.descriptors_ca_file, self.descriptors_logins, self.descriptors_user
        )
        _refuse_unsafe_session("WORKBENCH_PROOFS", self.proofs_host, self.proofs_sslmode, self.proofs_ca_file, self.proofs_logins, self.proofs_user)
        return self

    def descriptor_reads(self) -> DescriptorReads | None:
        """How this service reads the descriptors people set, or ``None`` when it reads none."""
        if self.descriptors_host is None:
            return None
        return DescriptorReads(
            host=self.descriptors_host,
            port=self.descriptors_port,
            database=self.descriptors_database,
            login=PoolLogin(store=self.store_login(), logins=self.descriptors_logins, user=self.descriptors_user, role=self.descriptors_role),
            sslmode=self.descriptors_sslmode,
            ca_file=self.descriptors_ca_file,
            application_name="workbench-media",
        )

    def proof_records(self, service: str) -> ProofRecords | None:
        """Where this service records the DPoP proofs it accepts, or ``None`` when no proofs' database is named (refused at start with sign-in on)."""
        if self.proofs_host is None:
            return None
        return ProofRecords(
            host=self.proofs_host,
            port=self.proofs_port,
            database=self.proofs_database,
            login=PoolLogin(store=self.store_login(), logins=self.proofs_logins, user=self.proofs_user, role=self.proofs_role),
            sslmode=self.proofs_sslmode,
            ca_file=self.proofs_ca_file,
            application_name=f"workbench-{service}-proofs",
        )

    @property
    def reads_lakehouse(self) -> bool:
        """Whether a lakehouse catalog is read over its REST door, which authenticates every caller: the workbench's own
        reads and writes there need its client."""
        lakehouse = self._sources.lakehouse
        return lakehouse is not None and lakehouse.uri is not None

    @property
    def reads_lakehouse_as_person(self) -> bool:
        """Whether that lakehouse is read as the person (``identity: person``): a person's read then needs a way to present
        their token. A lakehouse read as the workbench needs none of theirs."""
        lakehouse = self._sources.lakehouse
        return lakehouse is not None and lakehouse.uri is not None and lakehouse.identity is SourceIdentity.PERSON


class GovernedMediaSettings(GovernedAuthSettings, LakehouseTokenSettings, MediaSettings):
    """A media service's settings with the person it serves: the viewer's, search's and the annotator's base.

    A source no catalog decides for per person (`workbench.sources.workbench_decides`) is read only by its declared
    readers, which only the workbench's own OpenFGA can answer; with authorization off every check allows. So a service
    that signs people in and declares such a source refuses to start without that store, rather than serve the source
    to every signed-in person. A ``rask`` directory catalog read as nobody (``identity: none``) is decided by no one at all,
    so with sign-in on it is refused outright. Sign-in off (`WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED`, the local stack)
    serves everyone as `anon` and needs no store.
    """

    @model_validator(mode="after")
    def _every_source_is_decided_for_a_signed_in_person(self) -> Self:
        if not self.oidc_enabled:
            return self
        stand_ins = sorted(source.name for source in self.sources.items if isinstance(source, RaskSource) and source.identity is SourceIdentity.NONE)
        if stand_ins:
            raise ValueError(
                f"the sources {stand_ins} are directory catalogs standing in for a lakehouse, which authenticate nobody and are "
                "decided by nobody: a development stand-in for sign-in off, never served to signed-in people"
            )
        if not self.fga_enabled:
            decided = sorted(source.name for source in self.sources.items if workbench_decides(source))
            if decided:
                raise ValueError(
                    f"the sources {decided} are read only by their declared readers, which the workbench's own OpenFGA decides: "
                    "set WORKBENCH_FGA_ENABLED and its store, or the service would serve them to every signed-in person"
                )
        return self
