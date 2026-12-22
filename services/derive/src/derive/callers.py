"""Who may ask `derive`: a pod whose ServiceAccount token names `derive`'s audience and an admitted subject.

Every request's token is verified (signature, issuer, audience and expiry) against the keys that the cluster's
ServiceAccount issuer publishes.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import Depends, Request
from lance_namespace import UnauthenticatedError

from derive.config import DeriveSettings
from workbench.exceptions import ForbiddenError
from workbench.governed.oidc import OIDCVerifier


log = logging.getLogger(__name__)

#: How often the issuer's discovery document is read again. The verifier reads its keys every minute by itself.
DISCOVERY_SECONDS = 300


def caller_verifier(settings: DeriveSettings) -> OIDCVerifier | None:
    """The verifier of `derive`'s callers, or ``None`` with sign-in off."""
    if settings.caller_issuer is None:
        log.warning("derive admits every caller: WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED is set, for a local stack only")
        return None
    overrides = {settings.caller_issuer: settings.caller_keys_url} if settings.caller_keys_url else None
    return OIDCVerifier(
        settings.caller_issuer,
        settings.audience,
        DISCOVERY_SECONDS,
        discovery_overrides=overrides,
        allow_insecure=settings.caller_keys_allow_http,
    )


def _bearer(request: Request) -> str:
    scheme, _, token = (request.headers.get("authorization") or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise UnauthenticatedError("derive is asked only with a pod's token for its audience")
    return token.strip()


def require_caller(request: Request) -> str:
    """The admitted subject the request's token names, or ``"unauthenticated"`` with sign-in off.

    Raises:
        UnauthenticatedError: There is no token, or it does not verify for `derive`'s audience (401).
        ForbiddenError: The token names a subject that is not admitted (403).
        ProviderUnavailableError: The issuer's keys were read too long ago to judge by (503).
    """
    settings: DeriveSettings = request.app.state.settings
    verifier: OIDCVerifier | None = request.app.state.callers
    if verifier is None:
        return "unauthenticated"
    claims = verifier.verify(_bearer(request))
    if claims.sub not in settings.callers:
        raise ForbiddenError(f"{claims.sub} may not ask derive")
    return claims.sub


Caller = Annotated[str, Depends(require_caller)]

__all__ = ["Caller", "caller_verifier", "require_caller"]
