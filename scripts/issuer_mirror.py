"""The cluster's ServiceAccount issuer, its discovery document and key set, served to a verifier that carries no credential.
DEVELOPMENT ONLY.

    python -m scripts.issuer_mirror    # settings from WORKBENCH_ISSUER_MIRROR_* (below)

The workbench's development OpenFGA (`deploy/fixtures/openfga`) authenticates its clients by their pods' projected
ServiceAccount tokens (OIDC), and verifying one needs the issuer's keys. OpenFGA v1.23.1 fetches
``<issuer>/.well-known/openid-configuration`` and then its ``jwks_uri`` with a bare HTTP client and refuses to start when
either fails, and the k3s API server answers both 401 to a request with no bearer (measured 2026-10-05 by Sjöbod, whose
own mirror this follows: `lakehouse.governed.issuer_mirror` at Sjöbod `17734e3b9`). This process fetches them with its
own pod's token for the API server's audience and the cluster's CA, and serves them unauthenticated: the discovery
document with ``jwks_uri`` pointed at this mirror, and the key set as the API server serves it. Both are public material.
Nothing is cached, and the token is read from its file at every fetch, since the kubelet rotates it. The ``iss`` the
tokens carry stays the cluster's issuer, so OpenFGA names this mirror as its issuer URL and the cluster's issuer as an
alias (``authn.oidc.issuerAliases``).

A platform's cluster whose issuer serves discovery to anyone (a managed cluster's public OIDC issuer) needs no mirror:
its OpenFGA names that issuer.

``/readyz`` is ready while the issuer answers the mirror its discovery document, the one thing it depends on; ``/livez``
answers while the process serves.
"""

import logging
import ssl
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Final

import httpx
import uvicorn
from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pydantic_settings import BaseSettings, SettingsConfigDict


log = logging.getLogger("issuer_mirror")

DISCOVERY_PATH: Final = "/.well-known/openid-configuration"
#: Where the Kubernetes API server serves its key set; the mirror serves it at the same path.
JWKS_PATH: Final = "/openid/v1/jwks"


class MirrorSettings(BaseSettings):
    """Where the issuer is fetched, with what, and the URL verifiers reach the mirror by."""

    model_config = SettingsConfigDict(frozen=True, validate_by_name=True, validate_by_alias=True)

    #: Where the issuer's documents are fetched: the API server's in-cluster address.
    upstream: str = Field(alias="WORKBENCH_ISSUER_MIRROR_UPSTREAM")
    #: The URL verifiers reach this mirror by, which the served discovery document's ``jwks_uri`` names.
    public_url: str = Field(alias="WORKBENCH_ISSUER_MIRROR_PUBLIC_URL")
    #: The mirror pod's own projected token for the API server's audience, read at every fetch.
    token_file: Path = Field(alias="WORKBENCH_ISSUER_MIRROR_TOKEN_FILE")
    #: The cluster's CA, which the API server's certificate is verified against; unset, the system's.
    ca_file: Path | None = Field(default=None, alias="WORKBENCH_ISSUER_MIRROR_CA_FILE")
    port: int = Field(default=8080, alias="WORKBENCH_ISSUER_MIRROR_PORT")
    timeout_seconds: float = Field(default=10.0, gt=0, alias="WORKBENCH_ISSUER_MIRROR_TIMEOUT_SECONDS")


async def _upstream(request: Request) -> httpx.AsyncClient:
    return request.app.state.upstream


#: The one HTTP client the lifespan opened, which every fetch goes through. Module level, so FastAPI resolves it at
#: decoration (a route reads its parameters' annotations then).
UpstreamDep = Annotated[httpx.AsyncClient, Depends(_upstream)]


class IssuerUnansweredError(Exception):
    """The issuer did not answer the mirror's fetch with the document, or the mirror's own token could not be read."""


class _Discovery(BaseModel):
    """The issuer's discovery document: ``jwks_uri`` is the one field read; every other is served on as it came."""

    model_config = ConfigDict(extra="allow")

    jwks_uri: str


class _KeySet(BaseModel):
    """The issuer's key set (RFC 7517 § 5), served as it came."""

    model_config = ConfigDict(extra="allow")

    keys: list[dict[str, Any]]


async def _fetch[M: BaseModel](client: httpx.AsyncClient, url: str, token_file: Path, shape: type[M]) -> M:
    """One GET carrying the mirror's token, read now, its answer read as ``shape``.

    Raises:
        IssuerUnansweredError: the token could not be read, or the issuer did not answer 200 with the document.
    """
    try:
        token = token_file.read_text().strip()
    except OSError as exc:
        raise IssuerUnansweredError("the mirror's own token could not be read") from exc
    try:
        answer = await client.get(url, headers={"Authorization": f"Bearer {token}"})
    except httpx.HTTPError as exc:
        raise IssuerUnansweredError(f"the issuer did not answer {url}: {type(exc).__name__}") from exc
    if answer.status_code != 200:
        raise IssuerUnansweredError(f"the issuer answered {answer.status_code} to {url}")
    try:
        return shape.model_validate_json(answer.content)
    except ValidationError as exc:
        raise IssuerUnansweredError(f"the issuer answered {url} with a body that is not its document") from exc


def create_app(settings: MirrorSettings) -> FastAPI:
    """The mirror, fetching with one HTTP client its lifespan opens and closes."""

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        verify: ssl.SSLContext | bool = ssl.create_default_context(cafile=str(settings.ca_file)) if settings.ca_file else True
        async with httpx.AsyncClient(verify=verify, timeout=settings.timeout_seconds, follow_redirects=False) as client:
            app.state.upstream = client
            yield

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    async def discovered(client: httpx.AsyncClient) -> _Discovery:
        return await _fetch(client, f"{settings.upstream.rstrip('/')}{DISCOVERY_PATH}", settings.token_file, _Discovery)

    @app.exception_handler(IssuerUnansweredError)
    async def unanswered(request: Request, exc: IssuerUnansweredError) -> JSONResponse:
        log.warning("issuer_unanswered: %s", exc)
        body = {"type": "about:blank", "title": "Service Unavailable", "status": 503, "detail": "the issuer did not answer the mirror"}
        return JSONResponse(body, status_code=503, media_type="application/problem+json")

    @app.get(DISCOVERY_PATH)
    async def discovery(client: UpstreamDep) -> dict[str, Any]:
        document = await discovered(client)
        return {**document.model_dump(), "jwks_uri": f"{settings.public_url.rstrip('/')}{JWKS_PATH}"}

    @app.get(JWKS_PATH)
    async def jwks(client: UpstreamDep) -> dict[str, Any]:
        document = await discovered(client)
        return (await _fetch(client, document.jwks_uri, settings.token_file, _KeySet)).model_dump()

    @app.get("/livez")
    async def livez() -> dict[str, str]:
        return {"status": "live"}

    @app.get("/readyz")
    async def readyz(client: UpstreamDep) -> dict[str, str]:
        await discovered(client)
        return {"status": "ready"}

    return app


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    settings = MirrorSettings()
    uvicorn.run(create_app(settings), host="0.0.0.0", port=settings.port, access_log=False)


if __name__ == "__main__":
    main()
