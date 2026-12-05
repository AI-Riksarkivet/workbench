"""Search's settings: the media services' shared ones (``WORKBENCH_*``) and its own (``SEARCH_*``)."""

from functools import lru_cache

from workbench.media.config import GovernedMediaSettings, MediaSettings


class SearchSettings(GovernedMediaSettings):
    """The search service's config: the media plane's, the workbench's sign-in and store, and its client for lakehouse tokens.

    A lakehouse read as the person decides what they may search, on a token search exchanges or passes on for them; every
    other source is searched only by its declared readers, which the workbench's own OpenFGA decides
    (`GovernedMediaSettings`).
    """


def search_settings(settings: MediaSettings) -> SearchSettings:
    """``settings`` as search's own: the state search serves from is built from them (`search.main`)."""
    if not isinstance(settings, SearchSettings):
        raise TypeError(f"search serves from SearchSettings, not {type(settings).__name__}")
    return settings


@lru_cache
def get_search_settings() -> SearchSettings:
    return SearchSettings()
