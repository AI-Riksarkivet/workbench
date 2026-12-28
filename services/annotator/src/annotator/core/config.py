"""Per-service settings — the shared media-library config plus the annotator's own knobs.

The annotator is a client of the lakehouse: it reads governed tables through the catalog's doors as the person, on a
token it exchanges for them or passes on, and publishes a project's accepted work as its own pod, on its projected
ServiceAccount token, naming the person in the commit. The work people do before that is its own, in its own Postgres
(`state_*`), so it labels with no lakehouse at all; only a publish needs one. So its settings name the catalog, the
delegation and that token's file (`LakehouseTokenSettings`), and never a store credential: a corpus is opened on the
credential the catalog vends.

It mixes in :class:`GovernedAuthSettings` for the person it serves: every entity the annotator keeps (projects, tasks,
claims, drafts) is keyed on who owns or claims it, and what they may do is the workbench's own store's answer.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Annotated, ClassVar, Literal, Self

from pydantic import Field, StringConstraints, model_validator

from annotator.model_endpoint.client import ModelEndpoint
from annotator.projects.models import ExportLocation
from workbench.config import Settings
from workbench.descriptors import DescriptorReads
from workbench.governed.secret_store import PoolLogin, SecretStoreSettings
from workbench.media.config import GovernedMediaSettings
from workbench.media.memory import OWN_SESSION_BYTES
from workbench.naming import CATALOG_DELIMITER, CONTROL_ID_PATTERN, is_safe_project
from workbench.sources import annotatable


_LOOPBACK = frozenset({"127.0.0.1", "::1", "localhost"})

#: A PostgreSQL role name as the settings take one: a plain identifier, so it is quoted nowhere it is used.
ROLE_PATTERN = r"^[a-z_][a-z0-9_]{0,62}$"


def refuse_unsafe_state_connection(host: str, sslmode: str, ca_file: Path | None, logins: str | None, user: str | None) -> None:
    """Refuse a state connection that could not verify its server, would cross the network unencrypted, or names not
    exactly one way in: a login the secret store issues, or a role a loopback server trusts.

    Raises:
        ValueError: what is wrong, by the settings' names.
    """
    if sslmode == "verify-full" and ca_file is None:
        raise ValueError("ANNOTATOR_STATE_SSLMODE=verify-full needs ANNOTATOR_STATE_CA_FILE: the CA the database's certificate is checked against")
    if sslmode == "disable" and host not in _LOOPBACK:
        raise ValueError(f"ANNOTATOR_STATE_SSLMODE=disable is for a database on the loopback; {host} is not")
    if (logins is None) == (user is None):
        raise ValueError("set exactly one of ANNOTATOR_STATE_LOGINS (the secret store issues the logins) and ANNOTATOR_STATE_USER (a loopback role)")
    if user is not None and host not in _LOOPBACK:
        raise ValueError(f"ANNOTATOR_STATE_USER logs in with no credential, which only a database on the loopback takes; {host} is not")


class AnnotatorSettings(GovernedMediaSettings):
    #: A descriptor that cannot be checked is a 503 here, never a plain table: the doors labelling a dataset's items
    #: would otherwise answer, mid-labelling, that it has no descriptor.
    descriptor_outage_reads_plain: ClassVar[bool] = False

    #: The largest request body the annotator reads. An item's whole work is held to 8 MiB (`state.store.MAX_DRAFT_BYTES`)
    #: and an import to this same bound once inflated, so a body twice that leaves room for JSON's own overhead and no
    #: room for a body whose content could never be kept; the media apps' 32 MiB is for uploads the annotator takes none of.
    max_body_bytes: int = Field(default=16 * 1024 * 1024, ge=0, alias="WORKBENCH_MAX_BODY_BYTES")

    #: The lakehouse warehouse every publish lands in: one of its own, which the lakehouse's administrator declares with
    #: the workbench's service identity as its writer (docs/DEPLOY.md), so the workbench holds a write grant
    #: there and nowhere else. A project's publish lands in its organisation's namespace of it, `<warehouse>$<org>`
    #: (:meth:`publish_target`), which the publish creates when missing, so one organisation's readers are granted that
    #: namespace and read no other's labels.
    publish_warehouse: str = Field(default="annotations", pattern=rf"^{CONTROL_ID_PATTERN}$", alias="ANNOTATOR_PUBLISH_WAREHOUSE")
    #: The most bytes one publish write's Arrow body is cut to (`annotator.projects.publish.batch_bounds`), decided when a
    #: publish first runs and kept by every later run of it. The catalog refuses a body over 256 MiB; a batch is held
    #: whole in this process and the catalog's while it is written, within `workbench.lancekit.catalog.WRITE_TIMEOUT_S`.
    publish_batch_bytes: int = Field(default=16 * 1024 * 1024, ge=1, le=128 * 1024 * 1024, alias="ANNOTATOR_PUBLISH_BATCH_BYTES")
    #: How long the lakehouse keeps an `Idempotency-Key`'s record, past which a resend under it runs as a new request:
    #: Sjöbod's `LANCE_IDEMPOTENCY_LIFETIME_SECONDS`, 86,400 by default (Sjöbod `services/catalog/src/catalog/core/config.py`
    #: at `28ac5c505`; the published contract states the key's semantics, not its lifetime). A batch first sent longer
    #: ago than this less an hour is not resent on its key's word: the table is read to tell whether it landed.
    lakehouse_key_lifetime_seconds: int = Field(default=86_400, ge=7_200, alias="ANNOTATOR_LAKEHOUSE_KEY_LIFETIME_SECONDS")

    #: The model endpoint assist asks, by the workbench's model protocol (`annotator.model_endpoint`, ADR 0023). The
    #: workbench deploys no model: unset, this deployment has no assist, and says so.
    model_endpoint_url: str | None = Field(default=None, pattern=r"^https?://[^\s]+$", alias="ANNOTATOR_MODEL_ENDPOINT_URL")
    #: A credential: the mounted file holding the token the annotator presents to the endpoint as itself (a projected
    #: ServiceAccount token for the endpoint's audience), read on every call. Required with an endpoint.
    model_endpoint_token_file: Path | None = Field(default=None, alias="ANNOTATOR_MODEL_ENDPOINT_TOKEN_FILE")
    #: How long an ask for proposals may take before the person is told the endpoint did not answer.
    model_endpoint_timeout_seconds: float = Field(default=30.0, gt=0, le=600, alias="ANNOTATOR_MODEL_ENDPOINT_TIMEOUT_SECONDS")

    #: The annotator's own Postgres, which holds its projects, tasks, drafts and claims (`annotator.state`). Unset, the
    #: project and task plane answers 503 naming it, and the read plane still serves. Every value here is a name, never
    #: a credential: each new connection logs in with a login the secret store issues at ``state_logins`` (a role of its
    #: own the store drops when its lease ends), or, for a database on the loopback with no store (the local stack and
    #: the offline suite), as the role ``state_user`` it trusts there. Exactly one of the two.
    state_host: str | None = Field(default=None, alias="ANNOTATOR_STATE_HOST")
    state_port: int = Field(default=5432, ge=1, le=65535, alias="ANNOTATOR_STATE_PORT")
    state_database: str = Field(default="annotator", min_length=1, alias="ANNOTATOR_STATE_DATABASE")
    state_logins: str | None = Field(default=None, alias="ANNOTATOR_STATE_LOGINS")
    state_user: str | None = Field(default=None, alias="ANNOTATOR_STATE_USER")
    #: The role every state session acts as (`-c role=`): the request role, which owns nothing and holds no DDL (the
    #: migrator owns the schema and grants it what requests do, `MigrateSettings`), so an issued login owns nothing when
    #: the store drops it.
    state_role: str | None = Field(default=None, alias="ANNOTATOR_STATE_ROLE")
    #: How the server is verified. `verify-full` by default, against `state_ca_file`: the annotator trusts a database
    #: by its certificate, never by its address. `disable` is for a server on the loopback only (the local stack).
    state_sslmode: Literal["disable", "verify-full"] = Field(default="verify-full", alias="ANNOTATOR_STATE_SSLMODE")
    state_ca_file: Path | None = Field(default=None, alias="ANNOTATOR_STATE_CA_FILE")
    #: The most connections one process holds.
    state_pool_size: int = Field(default=10, ge=2, le=100, alias="ANNOTATOR_STATE_POOL_SIZE")
    #: How long one statement may run, waiting included, before the database cancels it, so one slow query cannot hold
    #: a connection, a row lock or a request without end.
    state_statement_timeout_seconds: float = Field(default=30.0, gt=0, le=3600, alias="ANNOTATOR_STATE_STATEMENT_TIMEOUT_SECONDS")
    #: How long one statement may wait for another request's lock before the database cancels it.
    state_lock_timeout_seconds: float = Field(default=10.0, gt=0, le=3600, alias="ANNOTATOR_STATE_LOCK_TIMEOUT_SECONDS")

    #: How long a publish run's lease on its project lasts past each renewal. A live run renews it every third of it by
    #: a heartbeat whatever step it is in (`PublishRunner`), and before each step, send and wait, so the lease lapses
    #: only when its process stops renewing (frozen, or cut off from the database); every write of such a run is then
    #: fenced out (`PublishFence`) and another replica's re-drive takes the publish over within a lease and a sweep. Each
    #: step records its start (`publish_progress_at`, shown on the Publish screen), and every call it makes is bounded:
    #: a send by 120 s (`workbench.lancekit.catalog.WRITE_TIMEOUT_S`), a wait on a key an unfinished request holds by
    #: 160 s (`IN_FLIGHT_WAITS_S`), a store statement by its timeout.
    publish_lease_seconds: int = Field(default=300, ge=240, le=3600, alias="ANNOTATOR_PUBLISH_LEASE_SECONDS")
    #: How often each replica looks for publishes no live run holds, with jitter of up to a fifth either way.
    publish_redrive_seconds: float = Field(default=30.0, gt=0, le=600, alias="ANNOTATOR_PUBLISH_REDRIVE_SECONDS")
    #: The most publish runs one replica drives at once. Each run takes a pooled connection only for one store call at a
    #: time, and this keeps runs from crowding the pool requests are served from.
    publish_concurrency: int = Field(default=2, ge=1, le=20, alias="ANNOTATOR_PUBLISH_CONCURRENCY")

    #: Live updates (ADR 0040, `annotator.live`). The most live streams one replica holds, and the most of one person's
    #: (a tab with a project open holds one); one more is refused, 503 and 429, and that tab reads on focus instead.
    live_streams: int = Field(default=500, ge=1, le=10_000, alias="ANNOTATOR_LIVE_STREAMS")
    live_streams_per_person: int = Field(default=8, ge=1, le=100, alias="ANNOTATOR_LIVE_STREAMS_PER_PERSON")
    #: How long one stream lasts before it ends and the app opens the next, which passes the whole door again; a stream
    #: ends sooner when its token does.
    live_stream_seconds: float = Field(default=300.0, gt=0, le=3600, alias="ANNOTATOR_LIVE_STREAM_SECONDS")
    #: How often a quiet stream sends a comment line, so an intermediary's idle timeout does not cut it and the app
    #: can tell a stream that went silent from a project nobody is working in.
    live_heartbeat_seconds: float = Field(default=15.0, gt=0, le=60, alias="ANNOTATOR_LIVE_HEARTBEAT_SECONDS")
    #: How many changes may wait for one stream before its browser is judged not to be reading and the stream is dropped.
    live_backlog: int = Field(default=256, ge=1, le=10_000, alias="ANNOTATOR_LIVE_BACKLOG")
    #: How long one frame may take to leave: a browser that takes nothing for this long is not reading either.
    live_send_seconds: float = Field(default=10.0, gt=0, le=3600, alias="ANNOTATOR_LIVE_SEND_SECONDS")

    #: The platform's object store a project's accepted labels may be exported to besides the lakehouse (ADR 0039): its
    #: S3 address, path-style. Unset, this deployment has no S3 store, and an export says so.
    export_store_url: str | None = Field(default=None, pattern=r"^https?://[^\s/]+(:\d+)?/?$", alias="ANNOTATOR_EXPORT_STORE_URL")
    #: The store's STS address, where it is another than its S3 one (AWS's regional STS); unset, the S3 address.
    export_store_sts_url: str | None = Field(default=None, pattern=r"^https?://[^\s]+$", alias="ANNOTATOR_EXPORT_STORE_STS_URL")
    export_store_region: str = Field(default="us-east-1", pattern=r"^[a-z0-9-]{1,32}$", alias="ANNOTATOR_EXPORT_STORE_REGION")
    #: A credential: the mounted file holding the pod's projected ServiceAccount token for the store's audience, read at
    #: each exchange, which the store's STS (AssumeRoleWithWebIdentity) trades for keys that end with the session.
    export_store_token_file: Path | None = Field(default=None, alias="ANNOTATOR_EXPORT_STORE_TOKEN_FILE")
    #: The role the exchange names, where the store asks for one (AWS); a store that maps the token's subject to its
    #: policy, as RustFS does, ignores it.
    export_store_role_arn: str = Field(default="arn:aws:iam::000000000000:role/workbench-annotator", max_length=2048, alias="ANNOTATOR_EXPORT_STORE_ROLE_ARN")
    #: How long one exchanged session lasts (the store clamps it to at least 900 s); renewed at half of it.
    export_store_session_seconds: int = Field(default=900, ge=900, le=43_200, alias="ANNOTATOR_EXPORT_STORE_SESSION_SECONDS")
    #: Where the platform granted the workbench to write, as git declares it (`s3://<bucket>[/<prefix>]`): a target outside
    #: every one of these is refused before anything is written. The store's own policy is the enforcement.
    export_grants: list[ExportLocation] = Field(default_factory=list, max_length=32, alias="ANNOTATOR_EXPORT_GRANTS")
    #: How long an export run's lease on its record lasts past each renewal; a run renews it every third of it.
    #: The most export runs one replica writes at once; one more is refused until a run ends. Each run takes a pooled
    #: connection only for one store call at a time.
    export_concurrency: int = Field(default=2, ge=1, le=20, alias="ANNOTATOR_EXPORT_CONCURRENCY")
    export_lease_seconds: int = Field(default=300, ge=2, le=3600, alias="ANNOTATOR_EXPORT_LEASE_SECONDS")

    def reserved_memory(self) -> dict[str, int]:
        """The media plane's parts, and the session of each publish and export run there may be at once (`CatalogPublisher`,
        `ExportSession`)."""
        return {**super().reserved_memory(), "runs' own sessions": (self.publish_concurrency + self.export_concurrency) * OWN_SESSION_BYTES}

    @model_validator(mode="after")
    def _default_is_annotatable(self) -> Self:
        """A default dataset is what an item naming none is sent from, so it must be one that can be annotated: a
        lakehouse's, or one of a source git marks annotatable (`workbench.sources.annotatable`)."""
        if self.default_dataset is not None and (reason := annotatable(self.sources.locate(self.default_dataset).source)):
            raise ValueError(
                f"WORKBENCH_DEFAULT_DATASET {self.default_dataset!r} cannot be the annotator's default: {reason} (`annotatable: true` in the sources declaration)"
            )
        return self

    @model_validator(mode="after")
    def _an_export_store_is_reached_as_the_annotator(self) -> Self:
        """An export store is never reached without an identity: naming one names the token exchanged at it."""
        if self.export_store_url is not None and self.export_store_token_file is None:
            raise ValueError("ANNOTATOR_EXPORT_STORE_URL needs ANNOTATOR_EXPORT_STORE_TOKEN_FILE: the token the annotator exchanges at the store's STS")
        return self

    @model_validator(mode="after")
    def _an_endpoint_is_called_as_the_annotator(self) -> Self:
        """A model endpoint is never called without an identity: naming one names the token presented to it."""
        if self.model_endpoint_url is not None and self.model_endpoint_token_file is None:
            raise ValueError("ANNOTATOR_MODEL_ENDPOINT_URL needs ANNOTATOR_MODEL_ENDPOINT_TOKEN_FILE: the token the annotator presents to the endpoint")
        return self

    def publish_target(self, organisation: str) -> str:
        """The namespace ``organisation``'s publishes land in: ``<ANNOTATOR_PUBLISH_WAREHOUSE>$<organisation>``.

        Raises:
            ValueError: ``organisation`` is not a name a lakehouse namespace may take.
        """
        if not is_safe_project(organisation):
            raise ValueError(f"organisation {organisation!r} is not a name a lakehouse namespace takes (lowercase letters, digits and hyphens, 3-63)")
        return f"{self.publish_warehouse}{CATALOG_DELIMITER}{organisation}"

    @property
    def nowhere_to_publish(self) -> str | None:
        """Why no project can be published here, in the words a page, the door and a run each say; None where one can. A
        publish posts to the lakehouse's REST door, so a lakehouse read from a directory takes none either."""
        lakehouse = self.sources.lakehouse
        if lakehouse is not None and lakehouse.uri is not None:
            return None
        return (
            "There is nowhere to publish to: this workbench is connected to no lakehouse that can take the labels. "
            "They stay here until its operator connects one."
        )

    @property
    def key_trusted_seconds(self) -> float:
        """How long after a write was first sent its key is trusted to answer a resend: the lifetime less an hour."""
        return float(self.lakehouse_key_lifetime_seconds - 3_600)

    @property
    def model_endpoint(self) -> ModelEndpoint:
        """The deployment's model endpoint as assist calls it."""
        return ModelEndpoint(url=self.model_endpoint_url, token_file=self.model_endpoint_token_file, timeout_seconds=self.model_endpoint_timeout_seconds)

    @model_validator(mode="after")
    def _validate_state(self) -> Self:
        """A state connection that could not verify its server, or that would cross the network unencrypted, fails here,
        and so do publish runs that could take every pooled connection."""
        if self.publish_concurrency + self.export_concurrency >= self.state_pool_size:
            raise ValueError(
                f"ANNOTATOR_PUBLISH_CONCURRENCY ({self.publish_concurrency}) and ANNOTATOR_EXPORT_CONCURRENCY ({self.export_concurrency}) together must stay "
                f"below ANNOTATOR_STATE_POOL_SIZE ({self.state_pool_size}), so their runs never hold every connection requests are served from"
            )
        if self.publish_concurrency >= self.state_pool_size:
            raise ValueError(
                f"ANNOTATOR_PUBLISH_CONCURRENCY ({self.publish_concurrency}) must stay below ANNOTATOR_STATE_POOL_SIZE ({self.state_pool_size}), "
                "so publish runs never hold every connection requests are served from"
            )
        if self.state_host is not None:
            refuse_unsafe_state_connection(self.state_host, self.state_sslmode, self.state_ca_file, self.state_logins, self.state_user)
        return self

    def state_login(self) -> PoolLogin:
        """Who the state's connections log in as."""
        return PoolLogin(store=self.store_login(), logins=self.state_logins, user=self.state_user, role=self.state_role)

    def descriptor_reads(self) -> DescriptorReads | None:
        """The annotator reads the descriptors it keeps on its own state login."""
        if self.state_host is None:
            return None
        return DescriptorReads(
            host=self.state_host,
            port=self.state_port,
            database=self.state_database,
            login=self.state_login(),
            sslmode=self.state_sslmode,
            ca_file=self.state_ca_file,
            application_name="annotator",
        )


class MigrateSettings(SecretStoreSettings, Settings):
    """The release's migration Job (`python -m annotator.state.migrate`): the annotator's database by the same names a
    pod's settings give it, logged in to as the migrator (`ANNOTATOR_STATE_LOGINS` names the migrator's logins at the
    secret store, `ANNOTATOR_STATE_ROLE` the migrator's base role, which owns the schema), granting the request role
    the pods act as what requests do, and the descriptor reader its one read. Names only, never a credential."""

    state_host: str = Field(alias="ANNOTATOR_STATE_HOST")
    state_port: int = Field(default=5432, ge=1, le=65535, alias="ANNOTATOR_STATE_PORT")
    state_database: str = Field(default="annotator", min_length=1, alias="ANNOTATOR_STATE_DATABASE")
    state_logins: str | None = Field(default=None, alias="ANNOTATOR_STATE_LOGINS")
    state_user: str | None = Field(default=None, alias="ANNOTATOR_STATE_USER")
    #: The migrator's base role every session of the migration acts as; unset, the login's own role (a loopback
    #: superuser on the local stack, which is its own database's administrator).
    state_role: str | None = Field(default=None, pattern=ROLE_PATTERN, alias="ANNOTATOR_STATE_ROLE")
    state_sslmode: Literal["disable", "verify-full"] = Field(default="verify-full", alias="ANNOTATOR_STATE_SSLMODE")
    state_ca_file: Path | None = Field(default=None, alias="ANNOTATOR_STATE_CA_FILE")
    #: The request role the pods' sessions act as (their `ANNOTATOR_STATE_ROLE`): what it owns is moved to the migrator,
    #: and it is granted reads and writes of the rows and nothing more.
    request_role: str = Field(pattern=ROLE_PATTERN, alias="ANNOTATOR_MIGRATE_REQUEST_ROLE")
    #: The role the viewer and search read the descriptors people set as: granted SELECT on that table alone.
    descriptor_reader: str | None = Field(default=None, pattern=ROLE_PATTERN, alias="ANNOTATOR_STATE_DESCRIPTOR_READER")
    #: The roles the services record the DPoP proofs they accept as, one per service (a JSON list): granted INSERT,
    #: DELETE and a read of the expiry on that table alone, and every other role's hold on it taken.
    proof_recorders: list[Annotated[str, StringConstraints(pattern=ROLE_PATTERN)]] = Field(default_factory=list, alias="ANNOTATOR_STATE_PROOF_RECORDERS")
    #: The deployment's default dataset, given to the items an earlier release sent naming none (`schema.sql`).
    default_dataset: str | None = Field(default=None, alias="WORKBENCH_DEFAULT_DATASET")
    #: How long each of the migration's changes waits for a lock a request holds before the run fails, for the Job to
    #: run it again: set after the migration's own advisory lock, so a change never queues the requests behind it for
    #: longer than this, while a second run waits for the first as long as its Job lets it.
    lock_timeout_seconds: float = Field(default=10.0, gt=0, le=600, alias="ANNOTATOR_MIGRATE_LOCK_TIMEOUT_SECONDS")

    @model_validator(mode="after")
    def _validate_connection(self) -> Self:
        refuse_unsafe_state_connection(self.state_host, self.state_sslmode, self.state_ca_file, self.state_logins, self.state_user)
        if self.state_role == self.request_role:
            raise ValueError("ANNOTATOR_STATE_ROLE (the migrator) and ANNOTATOR_MIGRATE_REQUEST_ROLE (the pods' role) must be two roles")
        return self


@lru_cache
def get_annotator_settings() -> AnnotatorSettings:
    return AnnotatorSettings()
