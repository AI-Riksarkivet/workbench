"""How a publish run and an export run end, counted (`workbench.signals.Counted`) and said on the run's span."""

from __future__ import annotations

import asyncio
from collections.abc import Generator
from contextlib import contextmanager
from enum import StrEnum
from typing import Final

from opentelemetry.trace import Span
from pydantic import BaseModel

from annotator.projects.models import PublishFenced
from annotator.projects.publish import PublishRefusal
from workbench import signals
from workbench.exceptions import DomainError


class RunEnd(StrEnum):
    #: Everything is written and recorded.
    WRITTEN = "written"
    #: Somebody has something to change before it can be written: a grant, an item, the deployment's settings.
    REFUSED = "refused"
    FAILED = "failed"
    #: Another run holds the work now.
    MOVED = "moved"
    #: Cut by this process stopping; another run takes the work up.
    INTERRUPTED = "interrupted"


PUBLISHES: Final = signals.Counted("workbench.publishes", unit="{run}", description="Publish runs, by how they ended.", labels={"outcome": RunEnd})
EXPORTS: Final = signals.Counted("workbench.exports", unit="{run}", description="Export runs, by how they ended.", labels={"outcome": RunEnd})


class Ending(BaseModel):
    """How the run inside :func:`counted` ends where nothing is raised."""

    end: RunEnd = RunEnd.WRITTEN


def _end_of(exc: BaseException, moved: tuple[type[BaseException], ...]) -> RunEnd:
    if isinstance(exc, asyncio.CancelledError):
        return RunEnd.INTERRUPTED
    if isinstance(exc, (PublishFenced, *moved)):
        return RunEnd.MOVED
    if isinstance(exc, PublishRefusal) or (isinstance(exc, DomainError) and exc.status_code < 500):
        return RunEnd.REFUSED
    return RunEnd.FAILED


@contextmanager
def counted(runs: signals.Counted, span: Span, *moved: type[BaseException]) -> Generator[Ending]:
    """One run, counted in ``runs`` by how it ends and named on ``span``; ``moved`` are raised where another run holds the
    work now."""
    ending = Ending()
    try:
        yield ending
    except BaseException as exc:
        ending.end = _end_of(exc, moved)
        if ending.end is RunEnd.FAILED:
            signals.failed(span, exc)
        raise
    finally:
        runs.add(outcome=ending.end)
        span.set_attribute("workbench.run.outcome", str(ending.end))
