"""A read of a dataset that finds it described anew is made once more, on the request that found it.

A handle learns that a table of its dataset has other columns, another stated key or another stamp as it opens the table
(`workbench.lancekit.registry.DescribedAnewError`), when the read may already have gone by the old ones. By then the
caller's handle is the dataset opened again, so the same read made from its start answers by what stands. It is the read
alone that runs again, below the request's dependencies: a proof of the caller's token is accepted once
(`workbench.governed.dpop`).

Each such read asks its sources what it asks once (`workbench.lancekit.one_read`), whatever it reads a table for.
"""

from __future__ import annotations

import functools
import inspect
from collections.abc import Callable
from typing import Any, cast

from fastapi.routing import APIRoute

from workbench.lancekit.one_read import one_read
from workbench.lancekit.registry import DescribedAnewError


def once_more[**P, R](read: Callable[P, R]) -> Callable[P, R]:
    """``read``, run a second time where the first found its dataset described anew; what the second meets stands. For a
    call that changes nothing and uses up nothing it is given (an upload read to its end answers nothing again)."""
    if inspect.iscoroutinefunction(read):

        @functools.wraps(read)
        async def awaited(*args: P.args, **kwargs: P.kwargs) -> object:
            with one_read():
                try:
                    return await read(*args, **kwargs)
                except DescribedAnewError:
                    return await read(*args, **kwargs)

        return cast("Callable[P, R]", awaited)

    @functools.wraps(read)
    def called(*args: P.args, **kwargs: P.kwargs) -> R:
        with one_read():
            try:
                return read(*args, **kwargs)
            except DescribedAnewError:
                return read(*args, **kwargs)

    return called


class ReadRoute(APIRoute):
    """The route of a door that only reads (:func:`once_more`): ``APIRouter(route_class=ReadRoute)``."""

    def __init__(self, path: str, endpoint: Callable[..., object], **options: Any) -> None:  # noqa: ANN401 - a route's own options
        super().__init__(path, once_more(endpoint), **options)
