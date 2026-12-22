"""Search's settings, read once from the environment."""

from functools import lru_cache

from workbench.media.config import GovernedMediaSettings


class SearchSettings(GovernedMediaSettings):
    """The settings of every service that reads sources for signed-in people; search adds none of its own."""


@lru_cache
def get_search_settings() -> SearchSettings:
    return SearchSettings()
