"""The platform's secret store (OpenBao), as a workbench pod reaches it: as itself, on its projected ServiceAccount token.

A pod logs in at the store's Kubernetes auth method (`POST auth/<mount>/login`, its role and the token the kubelet
projects for the store's audience) and holds the store token the login returns in memory, never in the environment
and never on a volume. Every call presents it. Two things are asked of the store under it:

- **a database login** (:class:`IssuedLogins`): `GET <mount>/creds/<role>` issues a login role of its own with a
  password and a lease, which the store drops at the lease's end (its revocation statement). A connection pool takes
  the login it holds at each NEW connection, and asks for the next one before the held one can outlive a connection
  made with it: a login is used for new connections only while what is left of its life covers the pool's
  connection lifetime and a margin, so no connection outlives its login and no pod restarts.
- **a signature and its check** (the viewer's media links, `viewer.services.signed_media`): the store's transit key
  signs and verifies, and the key never leaves it.

THE STORE TOKEN IS MADE AGAIN, NEVER RENEWED. A login is made when none is held and again once half its lease is used,
with the projected token as its file holds it then (the kubelet rotates it). A lease the store ties to a token ends when
that token does, so a login issued under a token is used no longer than that token lives (:class:`StoreAnswer`). A call
the store refuses with 403 under a held token (a store replaced, which forgot its tokens) logs in once more and asks
again; a second 403 is the store's answer.

MEASURED on OpenBao 2.2.0 (`bao server -dev`, 2026-12-03): transit `sign` answers `vault:v<n>:<base64>` for an ed25519
key; `verify` answers 200 `{"valid": true}` for a good signature of any version from `min_decryption_version` on, 200
`{"valid": false}` for a bad one, and 400 for a version under `min_decryption_version` ("disallowed by policy (too
old)"), one past the latest ("version is too new") and a malformed one ("no prefix"). A key's `min_decryption_version`
retires every version under it at once. Read again on 2.7.4 (2026-12-28), the same: a sign, a good and a bad signature,
one of a retired version, and the 403 of a token the store does not hold.
"""

import json
import logging
import ssl
import threading
import time
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Any, Final, Self

import httpx
import psycopg
from psycopg.rows import TupleRow
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, model_validator

from workbench import signals
from workbench.governed.pooled import TracedAsyncCursor, TracedCursor


log = logging.getLogger(__name__)

#: How long one call to the store may take, each phase (connect, write, read) bounded by it.
CALL_SECONDS: Final = 5.0
#: The shortest and longest store token a login is taken with. A role written with no `token_ttl` issues one at the
#: store's default of weeks, a credential that does not rotate, so such a login is refused.
SHORTEST_TOKEN_SECONDS: Final = 60
LONGEST_TOKEN_SECONDS: Final = 3600
#: A login is made again once this share of its lease is used, so a lease read under it outlives the read by half the
#: token's lease at least.
RENEWED_AT: Final = 1 / 2
#: What a database login keeps in hand beyond the pool's connection lifetime when it is judged still usable for a new
#: connection: a connection being made, and clocks that differ.
LOGIN_MARGIN_SECONDS: Final = 60.0
#: The 4xx answers that say "not now" rather than "no".
_COME_BACK: Final = frozenset({httpx.codes.REQUEST_TIMEOUT, httpx.codes.TOO_MANY_REQUESTS})


class SecretStoreError(RuntimeError):
    """The store did not serve a call."""


class SecretStoreUnanswered(SecretStoreError):
    """The store gave no answer: it could not be reached, ran out the call's time, asked to be called back, or answered
    a server error. It says nothing of what was asked."""


class SecretStoreRefused(SecretStoreError):
    """The store answered no (a 4xx): the store's own word on what was asked, with the reasons it gave."""

    def __init__(self, path: str, status: int, errors: list[str]) -> None:
        self.path = path
        self.status = status
        self.errors = errors
        super().__init__(f"the secret store refused {path} ({status}): {'; '.join(errors) or 'no reason given'}")


class StoreLogin(BaseModel):
    """Where the store is and who this pod logs in to it as: names only, the identity a projected token file."""

    model_config = ConfigDict(frozen=True)

    address: str = Field(pattern=r"^https?://[^\s/]+(/[^\s]*)?$")
    #: The Kubernetes auth role the store binds to this pod's ServiceAccount.
    role: str = Field(min_length=1)
    #: The mount of the store's Kubernetes auth method.
    auth_mount: str = Field(default="kubernetes", pattern=r"^[a-z0-9][a-z0-9_./-]*$")
    #: The projected ServiceAccount token a login presents, read at each login.
    token_file: Path
    #: The CA the store's certificate is checked against, and then the only one; unset, the image's bundle.
    ca_file: Path | None = None


class StoreAnswer(BaseModel):
    """One answer of the store: its data, the lease it carries (0 for none), and when the token that read it ends, on
    the session's clock, since a lease the store issued under a token ends with it."""

    data: dict[str, Any]
    lease_duration: int = Field(ge=0)
    token_ends: float


class _Login(BaseModel):
    token: SecretStr
    issued: float
    lease: int

    @property
    def ends(self) -> float:
        return self.issued + self.lease

    @property
    def due(self) -> float:
        return self.issued + self.lease * RENEWED_AT


class _Auth(BaseModel):
    client_token: SecretStr
    lease_duration: int = Field(ge=SHORTEST_TOKEN_SECONDS, le=LONGEST_TOKEN_SECONDS)


class _LoginAnswer(BaseModel):
    auth: _Auth


class SecretStore:
    """One process's session with the store: a login held while its lease lasts, and calls under it. Thread-safe."""

    def __init__(self, login: StoreLogin, *, clock: Callable[[], float] = time.monotonic) -> None:
        """Open a session that has logged in to nothing yet.

        Raises:
            OSError: the CA file ``login`` names cannot be read.
            ssl.SSLError: that file holds no certificate.
        """
        self._settings = login
        self._clock = clock
        verify: ssl.SSLContext | bool = True if login.ca_file is None else ssl.create_default_context(cafile=str(login.ca_file))
        # `trust_env=False`: a login carries the pod's identity token, so only the declared settings say where it goes
        # and what it trusts, never an ambient proxy or CA variable; and no redirect is followed.
        self._client = httpx.Client(base_url=f"{login.address.rstrip('/')}/v1/", verify=verify, trust_env=False, timeout=CALL_SECONDS)
        self._held: _Login | None = None
        self._lock = threading.Lock()

    @property
    def role(self) -> str:
        return self._settings.role

    def read(self, path: str) -> StoreAnswer:
        """``GET <path>`` under this pod's login.

        Raises:
            SecretStoreRefused: the store answered no.
            SecretStoreUnanswered: it gave no answer.
        """
        return self._call("GET", path, None)

    def write(self, path: str, body: dict[str, Any]) -> StoreAnswer:
        """``POST <path>`` with ``body`` under this pod's login.

        Raises:
            SecretStoreRefused: the store answered no.
            SecretStoreUnanswered: it gave no answer.
        """
        return self._call("POST", path, body)

    def close(self) -> None:
        self._client.close()

    def _call(self, method: str, path: str, body: dict[str, Any] | None) -> StoreAnswer:
        login, made_now = self._login(fresh=False)
        try:
            return self._ask(method, path, body, login)
        except SecretStoreRefused as refused:
            if refused.status != httpx.codes.FORBIDDEN or made_now:
                raise
        # A 403 under a token held from before: the store may have been replaced and forgotten it, so one new login
        # asks again, and its answer stands.
        return self._ask(method, path, body, self._login(fresh=True, stale=login)[0])

    def _ask(self, method: str, path: str, body: dict[str, Any] | None, login: _Login) -> StoreAnswer:
        answer = self._send(method, path, body, {"X-Vault-Token": login.token.get_secret_value()})
        try:
            return StoreAnswer(data=answer.get("data") or {}, lease_duration=answer.get("lease_duration") or 0, token_ends=login.ends)
        except ValidationError as exc:
            raise SecretStoreUnanswered(f"the secret store answered {path} with no answer of its shape") from exc

    def _login(self, *, fresh: bool, stale: _Login | None = None) -> tuple[_Login, bool]:
        """The login to call under, and whether it was made by this call."""
        with self._lock:
            held = self._held
            if held is not None and not (fresh and held is stale) and self._clock() < held.due:
                return held, False
            jwt = self._settings.token_file.read_text(encoding="utf-8").strip()
            issued = self._clock()
            answer = self._send("POST", f"auth/{self._settings.auth_mount}/login", {"role": self._settings.role, "jwt": jwt}, {})
            try:
                auth = _LoginAnswer.model_validate(answer).auth
            except ValidationError as exc:
                raise SecretStoreRefused(
                    f"auth/{self._settings.auth_mount}/login",
                    httpx.codes.OK,
                    [f"a login whose token lives {SHORTEST_TOKEN_SECONDS} to {LONGEST_TOKEN_SECONDS} s is required, and the store answered another"],
                ) from exc
            self._held = _Login(token=auth.client_token, issued=issued, lease=auth.lease_duration)
            return self._held, True

    def _send(self, method: str, path: str, body: dict[str, Any] | None, headers: dict[str, str]) -> dict[str, Any]:
        try:
            response = self._client.request(method, path, json=body, headers=headers)
        except httpx.HTTPError as exc:
            raise SecretStoreUnanswered(f"the secret store did not answer {path}: {type(exc).__name__}") from exc
        if response.status_code >= httpx.codes.INTERNAL_SERVER_ERROR or response.status_code in _COME_BACK:
            raise SecretStoreUnanswered(f"the secret store answered {path} with {response.status_code}")
        if response.status_code == httpx.codes.NO_CONTENT:
            return {}
        try:
            parsed = response.json()
        except json.JSONDecodeError as exc:
            raise SecretStoreUnanswered(f"the secret store answered {path} with no JSON") from exc
        if not isinstance(parsed, dict):
            raise SecretStoreUnanswered(f"the secret store answered {path} with no JSON object")
        if response.is_error:
            errors = parsed.get("errors")
            raise SecretStoreRefused(path, response.status_code, [str(e) for e in errors] if isinstance(errors, list) else [])
        return parsed


class DatabaseLogin(BaseModel):
    """A login the store's database engine issued: its role, its password, until when it may open a connection, and when
    the store drops it (``ends``, by the same clock)."""

    model_config = ConfigDict(frozen=True)

    username: str = Field(min_length=1)
    password: SecretStr
    usable_until: float
    ends: float


class _Creds(BaseModel):
    username: str = Field(min_length=1)
    password: SecretStr


class IssuedLogins:
    """The database logins one pool takes, from one `creds` path of the store's database engine. Thread-safe."""

    def __init__(self, store: SecretStore, path: str, *, connection_lifetime: float, clock: Callable[[], float] = time.monotonic) -> None:
        """``path`` is the engine's `creds/<role>`; ``connection_lifetime`` the longest a pooled connection lives."""
        self._store = store
        self._path = path
        self._lifetime = connection_lifetime
        self._clock = clock
        self._held: DatabaseLogin | None = None
        self._ends: dict[str, float] = {}
        self._lock = threading.Lock()

    def current(self) -> DatabaseLogin:
        """The login a new connection opens with: the held one while what is left of its life covers a connection's, else
        a new one the store issues now.

        Raises:
            SecretStoreRefused: the store answered no, or issued a login too short-lived to open a connection with.
            SecretStoreUnanswered: it gave no answer.
        """
        with self._lock:
            held = self._held
            if held is not None and self._clock() < held.usable_until:
                return held
            read_at = self._clock()
            with signals.polled(signals.Poll.DATABASE_LOGIN):
                answer = self._store.read(self._path)
            try:
                creds = _Creds.model_validate(answer.data)
            except ValidationError as exc:
                raise SecretStoreUnanswered(f"the secret store answered {self._path} with no login") from exc
            ends = min(read_at + answer.lease_duration, answer.token_ends) if answer.lease_duration else answer.token_ends
            usable_until = ends - self._lifetime - LOGIN_MARGIN_SECONDS
            if usable_until <= read_at:
                raise SecretStoreRefused(
                    self._path,
                    httpx.codes.OK,
                    [f"the login ends {ends - read_at:.0f} s after its issue, too soon for a connection that lives {self._lifetime:.0f} s"],
                )
            self._held = DatabaseLogin(username=creds.username, password=creds.password, usable_until=usable_until, ends=ends)
            self._ends[creds.username] = ends
            # Only the logins a connection may still be open on are remembered.
            for name in [name for name, end in self._ends.items() if end <= read_at]:
                del self._ends[name]
            return self._held

    def ends(self, username: object) -> float | None:
        """When the store drops the login ``username`` this pool was issued, or ``None`` for one it does not know."""
        with self._lock:
            return self._ends.get(str(username))

    def forget(self, username: object) -> None:
        """Stop using the held login when it is ``username``: the database refused a connection made with it (the store
        revoked it early, or a store that restarted forgot it), so the next connection asks the store for a new one."""
        with self._lock:
            if self._held is not None and self._held.username == username:
                self._held = None


@lru_cache(maxsize=8)
def session(login: StoreLogin) -> SecretStore:
    """The process's one session for ``login``: a pod logs in as one identity, so every pool and signer it runs shares the
    store token, and one login serves them all.

    Raises:
        OSError: the CA file ``login`` names cannot be read.
    """
    return SecretStore(login)


#: How long a pooled database connection lives before the pool replaces it: the bound on how long a connection outlives
#: the login it was made with being retired for a new one, and so on how much of a login's lease it must leave.
CONNECTION_LIFETIME_SECONDS: Final = 600.0

#: How long before its login ends a pooled connection is last handed out: longer than the longest transaction the
#: workbench runs on one (the annotator's statements are cut at 30 s, its lock waits at 10 s, and a request's
#: transaction runs a few of them), so a transaction never outlives the login it began on.
TRANSACTION_MARGIN_SECONDS: Final = 120.0


class PoolLogin(BaseModel):
    """Who a pool's connections log in as: a login the store issues at `logins` (a database engine's `creds/<role>`), or,
    with no store, a role ``user`` the database trusts on its loopback (the local stack's and the offline suite's
    server). ``role`` is the role every session acts as (`-c role=<role>`), so what it creates is that role's and an
    issued login owns nothing when the store drops it."""

    model_config = ConfigDict(frozen=True)

    store: StoreLogin | None = None
    logins: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9_./-]*/creds/[a-z0-9][a-z0-9_.-]*$")
    user: str | None = Field(default=None, min_length=1)
    role: str | None = Field(default=None, pattern=r"^[a-z_][a-z0-9_]*$")

    @model_validator(mode="after")
    def _one_way_in(self) -> Self:
        if (self.logins is None) == (self.user is None):
            raise ValueError("a database is logged in to with a login the secret store issues or as a loopback user, exactly one")
        if self.logins is not None and self.store is None:
            raise ValueError("a login the secret store issues needs the store: WORKBENCH_SECRET_STORE_ADDR")
        return self


class PoolLogins:
    """The credential a pool's NEW connection takes, made at that moment (`ConnectionPool(kwargs=...)`)."""

    def __init__(self, login: PoolLogin, *, pool: str, clock: Callable[[], float] = time.monotonic) -> None:
        """``pool`` is the pool's name, as its connections' spans say it.

        Raises:
            OSError: the store's CA file cannot be read.
        """
        self._login = login
        self._pool = pool
        self._clock = clock
        self._issued = (
            None
            if login.logins is None or login.store is None
            else IssuedLogins(session(login.store), login.logins, connection_lifetime=CONNECTION_LIFETIME_SECONDS, clock=clock)
        )

    def _ending(self, conn: psycopg.Connection[TupleRow] | psycopg.AsyncConnection[TupleRow]) -> bool:
        ends = getattr(conn, "login_ends", None)
        return ends is not None and self._clock() >= ends - TRANSACTION_MARGIN_SECONDS

    def check_login(self, conn: psycopg.Connection[TupleRow]) -> None:
        """A sync pool's check of a connection before it is handed out (`_check_session`), and that its login does not
        end within `TRANSACTION_MARGIN_SECONDS`.

        MEASURED with psycopg_pool 3.3.3 (2026-12-03): ``max_lifetime`` is judged when a connection is returned, not when
        an idle one is handed out, so a connection idle in the pool is handed out past it, its login perhaps about to
        be dropped; so the login's end is judged here, and the connection closed and replaced.

        Raises:
            psycopg.Error: the connection is broken, its login gone or about to end.
        """
        if self._ending(conn):
            conn.close()
            raise psycopg.OperationalError("the connection's login ends before a transaction on it would")
        _check_session(conn)

    async def acheck_login(self, conn: psycopg.AsyncConnection[TupleRow]) -> None:
        """`check_login` for an async pool.

        Raises:
            psycopg.Error: the connection is broken, its login gone or about to end.
        """
        if self._ending(conn):
            await conn.close()
            raise psycopg.OperationalError("the connection's login ends before a transaction on it would")
        await _acheck_session(conn)

    def _login_ends(self, username: object) -> float | None:
        return None if self._issued is None else self._issued.ends(username)

    @property
    def role_option(self) -> str:
        """The libpq `options` entry that makes every session act as the pool's role, or nothing."""
        return "" if self._login.role is None else f" -c role={self._login.role}"

    def forget(self, username: object) -> None:
        """A connection made as ``username`` was refused (`IssuedLogins.forget`)."""
        if self._issued is not None:
            self._issued.forget(username)

    def connection_class(self) -> type[psycopg.Connection[TupleRow]]:
        """The connection a sync pool makes, which forgets its login when the database refuses it."""
        logins = self

        class LoginConnection(psycopg.Connection[TupleRow]):
            #: When the store drops the login this connection was made with; ``None`` for a loopback user's.
            login_ends: float | None = None
            pool_name: str = logins._pool

            @classmethod
            def connect(cls, conninfo: str = "", **kwargs: Any) -> Self:
                try:
                    conn = super().connect(conninfo, **kwargs)
                except psycopg.OperationalError:
                    logins.forget(kwargs.get("user"))
                    raise
                conn.login_ends = logins._login_ends(kwargs.get("user"))
                conn.cursor_factory = TracedCursor
                return conn

        return LoginConnection

    def async_connection_class(self) -> type[psycopg.AsyncConnection[TupleRow]]:
        """The connection an async pool makes, which forgets its login when the database refuses it."""
        logins = self

        class LoginConnection(psycopg.AsyncConnection[TupleRow]):
            #: When the store drops the login this connection was made with; ``None`` for a loopback user's.
            login_ends: float | None = None
            pool_name: str = logins._pool

            @classmethod
            async def connect(cls, conninfo: str = "", **kwargs: Any) -> Self:
                try:
                    conn = await super().connect(conninfo, **kwargs)
                except psycopg.OperationalError:
                    logins.forget(kwargs.get("user"))
                    raise
                conn.login_ends = logins._login_ends(kwargs.get("user"))
                conn.cursor_factory = TracedAsyncCursor
                return conn

        return LoginConnection

    def kwargs(self) -> dict[str, Any]:
        """``user`` and, for an issued login, ``password`` of the next connection.

        Raises:
            psycopg.OperationalError: the store issued no login; the pool counts it as a connection that failed and
                tries again, as it does a database it cannot reach.
        """
        if self._issued is None:
            return {"user": self._login.user}
        try:
            issued = self._issued.current()
        except SecretStoreError as exc:
            raise psycopg.OperationalError(f"no database login: {exc}") from exc
        return {"user": issued.username, "password": issued.password.get_secret_value()}


def _check_session(conn: psycopg.Connection[TupleRow]) -> None:
    """That a connection's login still exists, closing it when not.

    MEASURED on PostgreSQL 17.6 (2026-12-03): a login role dropped under an open session leaves the session answering an
    empty query and ``SELECT 1``, and failing ``invalid role OID`` on what reads its session user (an INSERT among
    them), so the pool's own empty-query check passes a connection that cannot write. And psycopg_pool 3.3.3 puts a
    connection that failed its check but is still idle back in the pool (`_return_connection` discards only a broken
    one), where it fails every check after: so a connection whose login is gone is closed here, and the pool replaces it.

    Raises:
        psycopg.Error: the connection is broken, or its login is gone.
    """
    autocommit = conn.autocommit
    try:
        conn.autocommit = True
        conn.execute("SELECT session_user")
        conn.autocommit = autocommit
    except psycopg.Error:
        conn.close()
        raise


async def _acheck_session(conn: psycopg.AsyncConnection[TupleRow]) -> None:
    """`_check_session` for an async pool.

    Raises:
        psycopg.Error: the connection is broken, or its login is gone.
    """
    autocommit = conn.autocommit
    try:
        await conn.set_autocommit(True)
        await conn.execute("SELECT session_user")
        await conn.set_autocommit(autocommit)
    except psycopg.Error:
        await conn.close()
        raise


class SecretStoreSettings:
    """The platform's secret store, as a service names it (``WORKBENCH_SECRET_STORE_*``): names only, the identity a
    projected token file. A plain mixin, like the other settings mixins, so the service's class keeps its config."""

    #: The store's address. Unset, this service asks no store for anything: no database login is issued it (only a
    #: loopback login names its user, the local stack's), and the viewer signs no media link.
    secret_store_addr: str | None = Field(default=None, alias="WORKBENCH_SECRET_STORE_ADDR")
    #: The Kubernetes auth role this pod logs in as, which the store binds to its ServiceAccount.
    secret_store_role: str | None = Field(default=None, alias="WORKBENCH_SECRET_STORE_ROLE")
    secret_store_auth_mount: str = Field(default="kubernetes", alias="WORKBENCH_SECRET_STORE_AUTH_MOUNT")
    #: The pod's projected ServiceAccount token for the store's audience, read at each login.
    secret_store_token_file: Path | None = Field(default=None, alias="WORKBENCH_SECRET_STORE_TOKEN_FILE")
    secret_store_ca_file: Path | None = Field(default=None, alias="WORKBENCH_SECRET_STORE_CA_FILE")

    @model_validator(mode="after")
    def _a_store_names_who_logs_in(self) -> Self:
        if self.secret_store_addr is not None and not (self.secret_store_role and self.secret_store_token_file):
            raise ValueError(
                "WORKBENCH_SECRET_STORE_ADDR names a store this pod logs in to as itself: set WORKBENCH_SECRET_STORE_ROLE to its role there "
                "and WORKBENCH_SECRET_STORE_TOKEN_FILE to its projected token"
            )
        return self

    def store_login(self) -> StoreLogin | None:
        """Who this service logs in to the store as, or ``None`` when it names no store."""
        if self.secret_store_addr is None or self.secret_store_role is None or self.secret_store_token_file is None:
            return None
        return StoreLogin(
            address=self.secret_store_addr,
            role=self.secret_store_role,
            auth_mount=self.secret_store_auth_mount,
            token_file=self.secret_store_token_file,
            ca_file=self.secret_store_ca_file,
        )


__all__ = [
    "CONNECTION_LIFETIME_SECONDS",
    "TRANSACTION_MARGIN_SECONDS",
    "DatabaseLogin",
    "IssuedLogins",
    "PoolLogin",
    "PoolLogins",
    "SecretStore",
    "SecretStoreError",
    "SecretStoreRefused",
    "SecretStoreSettings",
    "SecretStoreUnanswered",
    "StoreAnswer",
    "StoreLogin",
    "session",
]
