"""One write a run has in a thread, which nothing can stop.

A run's writes block, so each goes to a thread of its own, and a thread goes on though the run that waits for it is told
to stop. A run that gave its lease up there would let another replica write the same rows beside it, and a plain S3 table
tells neither from the other. So a run told to stop waits for its write first, holding its lease."""

from __future__ import annotations

import asyncio
from collections.abc import Callable


class StillWriting(asyncio.CancelledError):
    """A run was told to stop a second time while its write was still in its thread: nobody knows whether the write will
    land, so the run's lease is not given up. It lapses, and by then the thread has ended with its process."""


async def written[T](write: Callable[[], T]) -> T:
    """What ``write`` answers, run in a thread. Cancelled, this waits for the thread before it ends as cancelled.

    Raises:
        StillWriting: It was cancelled again while it waited.
    """
    writing = asyncio.ensure_future(asyncio.to_thread(write))
    try:
        return await asyncio.shield(writing)
    except asyncio.CancelledError:
        if not writing.done():
            try:
                await asyncio.wait({writing})
            except asyncio.CancelledError:
                raise StillWriting from None
        if not writing.cancelled():
            # Looked at, or the event loop reports an error nobody took. What the write did is read from the table.
            writing.exception()
        raise
