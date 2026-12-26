"""The viewer's settings: the media services' shared ones (``WORKBENCH_*``) and its own (``VIEWER_*``)."""

from functools import lru_cache
from pathlib import Path
from typing import Final, Self

from pydantic import Field, HttpUrl, model_validator

from workbench.media.config import GovernedMediaSettings
from workbench.media.memory import HELD_OPEN_BYTES, MiB


#: What one derived view's build may hold at its peak, over the process's baseline. Measured 2026-12-07 on pylance 15.0.0
#: with the media image's allocator settings (`.docker/media.dockerfile`), one build at a time, each at the worst input
#: its read (96 MB of values) and its structure's bound (`viewer.services.derived_views.KEY_BYTES`, `PATH_LEVELS`,
#: `PATH_TEXT_BYTES`, each thinning the read evenly to fit) admit: an edge graph of 1,000,000 rows peaked +301 MiB, a
#: graph of 256-character ids +215, a parent tree of 400,000 short ids +249, a path tree of 1,000,000 distinct 16-level
#: paths +231 (1.2 s), one of 96 MB of distinct 120-character level names +207, an atlas by PCA over 64-wide vectors
#: +68 MiB and by two columns +53 MiB.
DERIVED_BUILD_BYTES: Final = 352 * MiB
#: How many of `derive`'s answers the viewer asks for and reads at once (`viewer.services.waveform`), a slot each from
#: the ask until the answer is kept; one past it is refused with 503 and Retry-After. As many as one `derive` decodes at
#: once (`DERIVE_DECODES`), which refuses the next itself.
DERIVE_READS: Final = 2
#: What one read of `derive`'s answer holds until it is kept: the answer's JSON as it arrived, the model it validates to,
#: and the Arrow table and stream made of them. Measured 2026-12-14 on the largest coarse build (1,048,576 base columns,
#: its coarse levels 2.75 MB of cells, 3.7 MB of JSON): 5.5 MB of Python objects and 6.9 MB of Arrow at their peak beside
#: the body, 16 MB in all; reserved with room for the parser's own.
DERIVE_READ_BYTES: Final = 24 * MiB
#: What the one sorted read at a time may hold (`viewer.services.plain_rows.SORT_HELD_BYTES` bounds the rows it keeps).
#: Measured 2026-12-07 on pylance 15.0.0 with the image's allocator settings and the sort's own scan options, at the
#: deepest offset each admits: +150 MB on the 10,000,000-row text column (offset 100,000), +218 MB on a 1,000,000-row
#: 350-character column (83,929) and +215 MB on 150,000 rows of repetitive 3,000-character text (9,977).
SORT_SLOT_BYTES: Final = 256 * MiB
#: How many (table, version) opens the viewer keeps for signed reads, least recently used dropped first.
SERVICE_OPENS: Final = 64
#: How many blob cells of those tables the viewer keeps open for the next range of the same link, least recently read
#: dropped first, and what each weighs. Measured 2026-12-26 on pylance 15.0.0 with the media image's allocator settings:
#: 2,000 cells of one table on an S3 store, each read once, held 8.8 MiB.
SERVICE_CELLS: Final = 512
HELD_CELL_BYTES: Final = 5 * 1024


class ViewerSettings(GovernedMediaSettings):
    """The viewer's config: the media plane's, the workbench's sign-in and store, and its client for tokens to the lakehouse.

    A lakehouse read as the person decides what they may see, on a token the viewer exchanges or passes on for them; every
    other source is read only by its declared readers, which the workbench's own OpenFGA decides (`GovernedMediaSettings`).
    """

    #: The secret store's transit mount holding the key media URLs are signed and verified with
    #: (`viewer.services.signed_media.MediaLinks`), and the key's name there. The key stays in the store, which the
    #: viewer reaches as itself (`WORKBENCH_SECRET_STORE_*`). Unset, the signing door answers 503.
    media_link_transit: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9_./-]*$", alias="VIEWER_MEDIA_LINK_TRANSIT")
    media_link_key: str = Field(default="media-links", pattern=r"^[a-z0-9][a-z0-9_.-]*$", alias="VIEWER_MEDIA_LINK_KEY")
    #: How many derived builds run at once (`workbench.build_slots`): a view set up on a table nobody stamped, a described
    #: dataset's knowledge graph built cold (`viewer.services.dataset_graph`), and a person's query
    #: (`viewer.services.queries`). Each is bounded and reserved :data:`DERIVED_BUILD_BYTES` of the pod's memory budget, and
    #: one past this many is refused with 503 and Retry-After. The chart sets it from `media.viewer.derivedBuilds`.
    derived_builds: int = Field(default=1, ge=1, le=8, alias="VIEWER_DERIVED_BUILDS")
    #: The most points of one atlas space a page reads whole (every chunk, held as it arrives); a space past it is drawn
    #: from its sample first, with detail filled in for the view. 1,048,576 holds the 1,000,000-point datasets of the scale
    #: reading whole, as before, at about 89 MB of the page's 256 MiB store (`docs/PERFORMANCE.md` § The data path at scale).
    #: The chart sets it from `media.viewer.atlasWholePoints`.
    atlas_whole_points: int = Field(default=1_048_576, ge=1, le=16_777_216, alias="VIEWER_ATLAS_WHOLE_POINTS")
    #: The most points of a space drawn from its sample the page holds in detail at once: the chunks that fill the view.
    #: 131,072 is four full chunks, about 13 MB of the page's store, and keeps each showing of the points held (the sample
    #: and the detail, recoloured whole) within a frame's budget at 10,000,000 points (`docs/design/data-path.md` §8.9).
    #: The chart sets it from `media.viewer.atlasDetailPoints`.
    atlas_detail_points: int = Field(default=131_072, ge=1, le=4_194_304, alias="VIEWER_ATLAS_DETAIL_POINTS")
    #: How long a signed media URL serves its object.
    media_url_ttl_seconds: int = Field(default=300, ge=10, le=3600, alias="VIEWER_MEDIA_URL_TTL_SECONDS")
    #: `derive`, which decodes a document's media for its waveform (`viewer.services.waveform`, ADR 0043): the
    #: viewer parses no media. Unset, the waveform door answers 503.
    derive_url: HttpUrl | None = Field(default=None, alias="VIEWER_DERIVE_URL")
    #: The pod's projected ServiceAccount token for `derive`'s audience, read at every call: how `derive` knows the
    #: viewer asked. Unset only beside a `derive` that admits every caller (a local stack).
    derive_token_file: Path | None = Field(default=None, alias="VIEWER_DERIVE_TOKEN_FILE")

    def reserved_memory(self) -> dict[str, int]:
        """The media plane's parts, the derived builds and reads of `derive`'s answers that may run at once, the one sort
        slot, and the opens and cells kept for signed reads."""
        return {
            **super().reserved_memory(),
            "derived builds": self.derived_builds * DERIVED_BUILD_BYTES,
            "derive answers": DERIVE_READS * DERIVE_READ_BYTES,
            "sort": SORT_SLOT_BYTES,
            "signed reads": SERVICE_OPENS * HELD_OPEN_BYTES + SERVICE_CELLS * HELD_CELL_BYTES,
        }

    @model_validator(mode="after")
    def _derive_reads_through_signed_links(self) -> Self:
        if self.derive_url is not None and self.media_link_transit is None:
            raise ValueError("VIEWER_DERIVE_URL: derive reads a cell through a signed media link, so set VIEWER_MEDIA_LINK_TRANSIT")
        return self

    @model_validator(mode="after")
    def _links_are_signed_in_a_store(self) -> Self:
        if self.media_link_transit is not None and self.secret_store_addr is None:
            raise ValueError("VIEWER_MEDIA_LINK_TRANSIT names a key in the secret store: set WORKBENCH_SECRET_STORE_ADDR")
        return self


@lru_cache
def get_viewer_settings() -> ViewerSettings:
    return ViewerSettings()
