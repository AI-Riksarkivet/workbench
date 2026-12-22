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


if TYPE_CHECKING:
    from fastapi import FastAPI, Request


def by_subject(request: Request) -> str:
    """The bucket a request counts in: the person ``request.state.subject`` names, else the client's address."""
    subject = getattr(request.state, "subject", None)
    if subject:
        return f"user:{subject}"
    client = request.client
    return f"ip:{client.host}" if client else "ip:unknown"


def make_limiter() -> Limiter:
    """A limiter that counts by :func:`by_subject`, in this process's memory."""
    return Limiter(key_func=by_subject)


limiter = make_limiter()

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
