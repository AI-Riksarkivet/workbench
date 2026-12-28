"""One annotator replica as a test runs it: the project, live, save and task doors over a test's own database and
OpenFGA store, the caller named by the test. In the suite's process (:func:`replica_app`) or in a process of its own
under uvicorn (:func:`served_replica`), so a change made through one replica can reach another's stream only through
the database they share.

The caller is the test's: in process, whoever the test's ``who`` names; in a process of its own, the person the request's
``x-test-person`` header names (the replica runs nowhere but the test's loopback).
"""

from __future__ import annotations

import asyncio
import logging
import os
import socket
import subprocess
import sys
import time
from collections.abc import AsyncGenerator, Awaitable, Callable, Generator, Mapping
from contextlib import asynccontextmanager, contextmanager
from typing import Final

import httpx
from fastapi import FastAPI, Request
from pydantic import BaseModel, SecretStr

from annotator.annotations import save
from annotator.api.security import authenticate, current_subject, get_authorizer
from annotator.api.v1.endpoints import live, projects
from annotator.api.v1.endpoints import tasks as task_doors
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.main import live_hub
from annotator.state.store import AnnotatorStore
from tests.loopback import listening, url_of
from tests.media_catalog import lakehouse_dir
from workbench.exceptions import register_handlers
from workbench.governed import fga
from workbench.governed.identity import Caller
from workbench.governed.oidc import IDToken
from workbench.governed.principal import Principal
from workbench.media.state import AppState
from workbench.ns_errors import install_problem_handlers


#: Long past any test: a token that does not end within it.
FAR: Final = 4_102_444_800
#: The header a replica in a process of its own reads its caller from.
PERSON_HEADER: Final = "x-test-person"
#: How long a replica's start, or a frame on its way, is waited for. A ceiling for a broken build, never a pace.
ARRIVES_WITHIN: Final = 30.0


class Store(BaseModel):
    """The test's OpenFGA store, as a replica reaches it."""

    url: str
    store_id: str
    model_id: str


class Caught(BaseModel):
    """Who calls next, and when their token ends."""

    who: str = "anon"
    expires: int = FAR


def replica_app(
    settings: AnnotatorSettings,
    lakehouse: str,
    store: Store,
    caller: Callable[[Request], Caught],
    *,
    listen_seconds: float = 3600.0,
    wait: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> FastAPI:
    """One replica: its state store and live hub over ``settings``'s database, the directory catalog at ``lakehouse``
    as its lakehouse, ``store`` its authorizer, and ``caller`` who each request is."""

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.resources = AppState(settings=AnnotatorSettings.model_validate(lakehouse_dir(lakehouse)))
        app.state.authz = fga.Authorizer(fga.make_client(store.url, credential_file=None, store_id=store.store_id, model_id=store.model_id))
        app.state.store = await AnnotatorStore.open(settings)
        app.state.live = live_hub(app, app.state.store, settings, listen_seconds=listen_seconds, wait=wait)
        app.state.live.start()
        await asyncio.wait_for(app.state.live.heard(), ARRIVES_WITHIN)
        yield
        await app.state.live.close()
        await app.state.store.close()
        await app.state.authz.close()

    def subject(request: Request) -> str:
        return caller(request).who

    def authenticated(request: Request) -> Caller:
        caught = caller(request)
        claims = IDToken.model_validate({"iss": "i", "sub": caught.who, "aud": "workbench", "exp": caught.expires, "iat": 1})
        return Caller(principal=Principal.parse(caught.who), claims=claims, access_token=SecretStr("t"))

    def authorizer(request: Request) -> fga.Authorizer:
        return request.app.state.authz

    app = FastAPI(lifespan=lifespan)
    register_handlers(app)
    install_problem_handlers(app, logging.getLogger(__name__))
    for router in (projects.router, live.router, save.router, task_doors.router):
        app.include_router(router)
    app.dependency_overrides[current_subject] = subject
    app.dependency_overrides[authenticate] = authenticated
    app.dependency_overrides[get_authorizer] = authorizer
    return app


def create() -> FastAPI:
    """The replica a process of its own serves (`uvicorn --factory`): its database from the annotator's settings in the
    environment, its lakehouse and store from ``TEST_REPLICA_LAKEHOUSE`` and ``TEST_REPLICA_FGA`` (a :class:`Store` as
    JSON), its caller from each request's :data:`PERSON_HEADER`."""
    return replica_app(
        get_annotator_settings(),
        os.environ["TEST_REPLICA_LAKEHOUSE"],
        Store.model_validate_json(os.environ["TEST_REPLICA_FGA"]),
        lambda request: Caught(who=f"keycloak~{request.headers[PERSON_HEADER]}"),
    )


@contextmanager
def served_replica(state_env: Mapping[str, str], lakehouse: str, store: Store) -> Generator[httpx.Client]:
    """A replica in a process of its own under uvicorn, on ``state_env``'s database, until the block ends: a client of
    its socket, ready once the replica listens on the database's channel (its lifespan waits for that before it serves).
    Its socket listens from here to the end, inherited by the process, so no other test can take its port (`tests.loopback`)."""
    with listening() as sock, _replica(state_env, lakehouse, store, sock) as client:
        yield client


@contextmanager
def _replica(state_env: Mapping[str, str], lakehouse: str, store: Store, sock: socket.socket) -> Generator[httpx.Client]:
    env = {**os.environ, **state_env, "TEST_REPLICA_LAKEHOUSE": lakehouse, "TEST_REPLICA_FGA": store.model_dump_json()}
    command = [sys.executable, "-m", "uvicorn", "--factory", "tests.annotator_replica:create", f"--fd={sock.fileno()}", "--log-level=warning"]
    server = subprocess.Popen(command, env=env, pass_fds=(sock.fileno(),))  # noqa: S603 - the suite's own interpreter and arguments
    address = url_of(sock)
    try:
        deadline = time.monotonic() + ARRIVES_WITHIN
        while True:
            if server.poll() is not None:
                raise RuntimeError(f"the replica ended with status {server.returncode} before it answered on {address}")
            try:
                httpx.get(f"{address}/projects/none/live", headers={PERSON_HEADER: "nobody"}, timeout=1)
                break
            except httpx.TransportError:
                pass
            if time.monotonic() > deadline:
                raise RuntimeError(f"the replica did not answer on {address} within {ARRIVES_WITHIN:.0f} s")
            time.sleep(0.05)
        with httpx.Client(base_url=address, timeout=ARRIVES_WITHIN) as client:
            yield client
    finally:
        server.terminate()
        try:
            server.wait(timeout=15)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()
