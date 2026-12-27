"""Search's settings, read once from the environment."""

from functools import lru_cache
from typing import Final

from pydantic import Field

from workbench.lancekit.scans import SCAN_SLOT_BYTES, SCAN_SLOTS
from workbench.media.config import GovernedMediaSettings
from workbench.media.memory import MiB


#: The address space the process that reads a searched picture may map, one at a time (`search.services.encoders.image`),
#: which the pod reserves: room for a page of A4 at 600 dots an inch, 35 million pixels, in most kinds of file. Measured
#: 2026-12-25 on Pillow 13.0.0: such a page held 168 MiB as a JPEG, 190 as a PNG and 362 as a progressive JPEG in full
#: colour; as WebP it needs more and is refused.
PICTURE_BYTES: Final = 480 * MiB


class SearchSettings(GovernedMediaSettings):
    """The settings of every service that reads sources for signed-in people, on search's own pod."""

    #: The pod's memory limit, as the chart renders it; where nothing does, the chart's own limit for search, 3Gi.
    memory_limit_bytes: int = Field(default=3072 * MiB, gt=0, alias="WORKBENCH_MEMORY_LIMIT_BYTES")

    def reserved_memory(self) -> dict[str, int]:
        return {**super().reserved_memory(), "one picture": PICTURE_BYTES, "filter": SCAN_SLOTS * SCAN_SLOT_BYTES}


@lru_cache
def get_search_settings() -> SearchSettings:
    return SearchSettings()
