"""Response models for the system endpoints (``/api/health``, ``/api/documents``)."""

from __future__ import annotations

from pydantic import BaseModel


class VllmPing(BaseModel):
    """Best-effort reachability of one vLLM server (embed or rerank). Whether it answered, and nothing else: the probe
    answers anyone, so where the server is and why it failed stay in the service's log."""

    ok: bool


class DbFacts(BaseModel):
    """Row counts + table list behind the status badge."""

    path: str
    tables: list[str]
    chunks: int
    documents: int


class HealthResponse(BaseModel):
    """Status-badge payload: both vLLM pings, plus DB facts WHEN a dataset resolves.

    ``db`` is optional because ``/api/health`` is the media plane's liveness probe and must answer 200
    on a deployment with no corpus loaded (the chart's default ``explorer.corpus.mode=emptyDir``). It used
    to be required, which forced the endpoint to resolve a dataset before it could answer at all — so
    an empty corpus turned the probe the media + annotator zones poll on every page load into a 404
    (live-proof 2026-07-28, defect 4). ``db_error`` says that no dataset could be read, so the badge can say
    "no dataset" instead of "backend unreachable"; the exception behind it stays in the service's log.
    """

    db: DbFacts | None = None
    db_error: str | None = None
    embed: VllmPing
    rerank: VllmPing
