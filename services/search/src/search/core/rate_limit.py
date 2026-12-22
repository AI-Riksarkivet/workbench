"""Search's rate limit: how many searches, whose bucket they count in, and the 429 past it.

The search routes share one bucket, so asking them in turn buys no more searches. The bucket is kept in this process's
memory, so N replicas allow up to N times the rate. The limiter is a module global because its decorator is evaluated as
the router is imported.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

from fastapi.responses import JSONResponse
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded

from workbench.exceptions import DomainError, problem_response
from workbench.governed.deps import ANONYMOUS_SUBJECT


if TYPE_CHECKING:
    from fastapi import FastAPI, Request


def _by_person(request: Request) -> str:
    """The bucket a request counts in: the person who sent it, or the client's address where nobody signs in.

    Everyone arrives from the gateway's address, so a limited route that resolves no person fails here rather than count
    everyone as one.
    """
    subject: str = request.state.subject
    if subject != ANONYMOUS_SUBJECT:
        return f"person:{subject}"
    client = request.client
    return f"address:{client.host}" if client else "address:unknown"


limiter = Limiter(key_func=_by_person)

#: More than a person refining a query sends, and far less than a script does.
SEARCH_LIMIT = "30/minute"
SEARCH_SCOPE = "search"

#: The ``Retry-After`` of a refusal that names none: the length of `SEARCH_LIMIT`'s window.
DEFAULT_RETRY_AFTER_SECONDS: Final = "60"


class RateLimited(DomainError):
    """The caller sent more requests than the limit allows."""

    status_code = 429
    title = "Too Many Requests"
    problem_type = "about:blank#rate-limited"


def register_rate_limiting(app: FastAPI, limiter: Limiter) -> None:
    """Answer ``limiter``'s refusals on ``app`` as problem+json with a ``Retry-After``."""
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, _rate_limited)


async def _rate_limited(_request: Request, exc: Exception) -> JSONResponse:
    retry_after = DEFAULT_RETRY_AFTER_SECONDS
    detail = "rate limit exceeded"
    if isinstance(exc, RateLimitExceeded):
        detail = f"rate limit exceeded: {exc.detail}"
        headers = getattr(exc, "headers", None) or {}
        retry_after = str(headers.get("Retry-After", retry_after))
    return problem_response(RateLimited(detail, headers={"Retry-After": retry_after}))
