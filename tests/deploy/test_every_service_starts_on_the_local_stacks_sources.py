"""Every service `make local` runs starts on the sources it declares, on the settings it has where no chart renders them.

The pod's memory budget is checked as a service loads its settings (`workbench.media.memory`), against the number of
sources it is given: one too many and the service refuses to start, which on the local stack nothing else would say.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from tests.media_services import SERVICES, running


DECLARED = Path(__file__).parents[2] / "scripts/local-sources.json"


@pytest.mark.parametrize("service", SERVICES)
def test_a_service_answers_that_it_lives_beside_the_local_stacks_sources(service: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("WORKBENCH_SOURCES")  # the suite's own; a declaration is given as a file or inline, never both
    with running(service, {"WORKBENCH_SOURCES_FILE": DECLARED}, monkeypatch) as client:
        assert client.get("/livez").status_code == 200
