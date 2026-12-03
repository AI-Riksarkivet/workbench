"""The viewer's settings: the media services' shared ones (``WORKBENCH_*``) and its own (``VIEWER_*``)."""

from functools import lru_cache
from typing import Self

from pydantic import Field, model_validator

from workbench.media.config import GovernedMediaSettings, MediaSettings


class ViewerSettings(GovernedMediaSettings):
    """The viewer's config: the media plane's, the workbench's sign-in and store, and its client for tokens to the lakehouse.

    A lakehouse read as the person decides what they may see, on a token the viewer exchanges or passes on for them; every
    other source is read only by its declared readers, which the workbench's own OpenFGA decides (`GovernedMediaSettings`).
    """

    #: The one MEMORY ceiling the viewer's drawn answers share: the stamped atlas's `/points` payloads and the views a
    #: person sets up on a table nobody stamped (their atlas, graph, tree and profile) are kept within it together, the
    #: least recently used dropped first, and an answer larger than it is never kept. The entry counts are only the
    #: lookup bounds. `0` disables the byte bound only. The chart sets it from `media.viewer.cacheBytes`, sized against
    #: the pod's memory limit.
    cache_bytes: int = Field(default=192 * 1024 * 1024, ge=0, alias="VIEWER_CACHE_BYTES")

    #: The secret store's transit mount holding the key media URLs are signed and verified with
    #: (`viewer.services.signed_media.MediaLinks`), and the key's name there. The key stays in the store, which the
    #: viewer reaches as itself (`WORKBENCH_SECRET_STORE_*`). Unset, the signing door answers 503.
    media_link_transit: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9_./-]*$", alias="VIEWER_MEDIA_LINK_TRANSIT")
    media_link_key: str = Field(default="media-links", pattern=r"^[a-z0-9][a-z0-9_.-]*$", alias="VIEWER_MEDIA_LINK_KEY")
    #: How many views set up on a table nobody stamped are built at once (`viewer.services.build_slots`): each is bounded
    #: (`viewer.services.derived_views`; the heaviest measured at about 330 MB on a 3,000,000-row table), and a build
    #: past this many is refused with 503 and Retry-After. The chart sets it from `media.viewer.derivedBuilds`.
    derived_builds: int = Field(default=2, ge=1, le=8, alias="VIEWER_DERIVED_BUILDS")
    #: How long a signed media URL serves its object.
    media_url_ttl_seconds: int = Field(default=300, ge=10, le=3600, alias="VIEWER_MEDIA_URL_TTL_SECONDS")

    @model_validator(mode="after")
    def _links_are_signed_in_a_store(self) -> Self:
        if self.media_link_transit is not None and self.secret_store_addr is None:
            raise ValueError("VIEWER_MEDIA_LINK_TRANSIT names a key in the secret store: set WORKBENCH_SECRET_STORE_ADDR")
        return self


def viewer_settings(settings: MediaSettings) -> ViewerSettings:
    """``settings`` as the viewer's own: the state a viewer serves from is built from them (`viewer.main`)."""
    if not isinstance(settings, ViewerSettings):
        raise TypeError(f"the viewer serves from ViewerSettings, not {type(settings).__name__}")
    return settings


@lru_cache
def get_viewer_settings() -> ViewerSettings:
    return ViewerSettings()
