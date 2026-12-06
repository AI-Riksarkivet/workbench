"""Search's settings: the media services' shared ones (``WORKBENCH_*``) and its own (``SEARCH_*``)."""

from functools import lru_cache

from workbench.media.config import GovernedMediaSettings


class SearchSettings(GovernedMediaSettings):
    """The search service's config: the media plane's, the workbench's sign-in and store, and its client for lakehouse tokens.

    A lakehouse read as the person decides what they may search, on a token search exchanges or passes on for them; every
    other source is searched only by its declared readers, which the workbench's own OpenFGA decides
    (`GovernedMediaSettings`).
    """


@lru_cache
def get_search_settings() -> SearchSettings:
    return SearchSettings()
