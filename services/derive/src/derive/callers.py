"""Who may ask `derive`: a pod whose projected ServiceAccount token, for `derive`'s own audience, names an admitted subject.

Every request is verified (signature, issuer, audience, expiry) against the key set the cluster's ServiceAccount issuer
publishes, by the one verifier every workbench service judges a token with (`workbench.governed.oidc.OIDCVerifier`):
its keys read in the background and never on a request, a key the issuer drops refused within a minute. The key set is
public material, read with no credential, from the issuer or from where the deployment says it is published
(`DeriveSettings.caller_keys_url`, the development cluster's issuer mirror). A token for another audience, of another
subject, or none, is refused before anything is read.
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

#: How often the issuer's discovery document is read again, in seconds; its key set is read every minute.
DISCOVERY_SECONDS = 300


def caller_verifier(settings: DeriveSettings) -> OIDCVerifier | None:
    """The verifier of `derive`'s callers, or ``None`` with sign-in off (a local stack)."""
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
    """The admitted subject the request's token names; ``"unauthenticated"`` with sign-in off.

    Raises:
        UnauthenticatedError: no token, or one that does not verify for `derive`'s audience (401).
        ForbiddenError: a verified token of a subject not admitted (403).
        ProviderUnavailableError: the issuer's key set has not been read recently enough to judge by (503).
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
