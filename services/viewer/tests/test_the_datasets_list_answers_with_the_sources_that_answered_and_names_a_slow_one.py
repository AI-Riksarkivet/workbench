"""The datasets list answers within its deadline with every source that answered, and names one that did not.

Driven through the real viewer app over HTTP, on a lakehouse whose catalog takes listings and holds them (the stand-in
lakehouse over pylance's own REST doors, `tests.stand_in_lakehouse`), beside a lance-namespace directory catalog and a
bare table that answer at once. Seen live (#131): a lakehouse answering its listings after 10 s each held the whole
list past the app's read timeout, and the page showed nothing. The list must answer by its deadline, with the sources
that answered and the held one named with why; a person's lists asked while their earlier walk still waits read that
walk rather than ask the catalog again, never hold up another person's list of the same source, and a listing that
never returns gives its slot back on the registry's clock, so the source lists again once its catalog answers.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Annotated, Any

import pyarrow as pa
import pytest
from fastapi import Header
from fastapi.testclient import TestClient
from pydantic import BaseModel, ConfigDict

from tests.media_catalog import LAKE, write_table
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from viewer.api import security
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry
from workbench.media.state import AppState


#: The deadline the suite gives a list a held source answers late, short so it costs the test little: the bound under
#: test is the deadline's, whatever its value.
DEADLINE_S = 0.5
#: The deadline of a list expected whole, which answers as soon as its walks end, so it costs no time: generous, so a
#: cold walk on a loaded host is never cut.
WHOLE_S = 30.0
#: Room for the app's own work around the deadline on a loaded host, far under the 30 s a held catalog call is waited.
SLACK_S = 2.0
#: What the sources that answer at once list.
OTHERS = [("archive", ["archive~"], [], None), ("scans", ["scans~"], [], None)]
LATE = f"it did not answer within {DEADLINE_S:g} s"

Listing = list[tuple[str, list[str], list[object], str | None]]


class Clock:
    """The registry's clock, which a test moves."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


class Held(BaseModel):
    """The viewer over the held lakehouse, its catalog, and the registry's clock, which a test moves."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: TestClient
    lakehouse: StandInLakehouse
    clock: Clock
    monkeypatch: pytest.MonkeyPatch

    def listed(self, who: str = "alice", *, whole: bool = False) -> Listing:
        """``who``'s list; under :data:`WHOLE_S` when it is expected whole, else :data:`DEADLINE_S`."""
        self.monkeypatch.setattr(registry, "DISCOVERY_DEADLINE_S", WHOLE_S if whole else DEADLINE_S)
        response = self.client.get("/api/datasets", headers={"x-test-caller": who})
        assert response.status_code == 200, response.text
        return _listed(response.json())

    def timed(self, who: str = "alice", *, whole: bool = False) -> tuple[Listing, float]:
        started = time.monotonic()
        listed = self.listed(who, whole=whole)
        return listed, time.monotonic() - started


def _caller(who: Annotated[str, Header(alias="x-test-caller")] = "alice") -> LakehouseCaller:
    return LakehouseCaller(subject=f"keycloak~{who}", token=lambda: who)


def _listed(answer: dict[str, Any]) -> Listing:
    return [(source["name"], [dataset["id"] for dataset in source["datasets"]], source["unlisted"], source["unanswered"]) for source in answer["sources"]]


@pytest.fixture
def held(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Held]:
    write_table(tmp_path / "lake", ["acme", "corpus", "chunks"], pa.table({"doc_id": ["d1"]}))
    write_table(tmp_path / "archive", ["notes"], pa.table({"x": [1]}))
    write_table(tmp_path / "loose", ["scans"], pa.table({"y": [1]}))
    monkeypatch.setattr(registry, "DISCOVERY_DEADLINE_S", DEADLINE_S)
    release = threading.Event()
    clock = Clock()
    with stand_in_lakehouse(tmp_path / "lake") as lakehouse:
        sources = [
            {"kind": "sjobod", "name": LAKE, "uri": lakehouse.url},
            {"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(tmp_path / "archive")}},
            {"kind": "tables", "name": "scans", "uri": str(tmp_path / "loose" / "scans.lance")},
        ]
        settings = ViewerSettings.model_validate({"WORKBENCH_SOURCES": sources})
        app = create_viewer_app(settings, AppState(settings=settings, registry=registry.DatasetRegistry(settings, clock=clock)))
        app.dependency_overrides[security._deps.lakehouse_caller] = _caller
        lakehouse.hold_listings = release
        try:
            with TestClient(app) as client:
                yield Held(client=client, lakehouse=lakehouse, clock=clock, monkeypatch=monkeypatch)
        finally:
            release.set()


def test_a_held_source_is_named_and_the_others_answer_within_the_deadline(held: Held) -> None:
    listed, took = held.timed()

    assert took < DEADLINE_S + SLACK_S, f"the list took {took:.1f} s"
    assert listed == [("lake", [], [], LATE), *OTHERS]


def test_a_persons_lists_while_their_walk_waits_read_that_walk_and_ask_the_catalog_nothing_more(held: Held) -> None:
    """Twice as many lists as a source may be walked for at once, all by one person while the catalog holds their
    listing: each answers within the deadline with the others listed, and the catalog was asked one listing."""
    asks = 2 * registry.SURVEYS_PER_SOURCE

    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=asks) as pool:
        listed = list(pool.map(lambda _: held.listed(), range(asks)))
    took = time.monotonic() - started

    assert took < DEADLINE_S + SLACK_S, f"{asks} lists took {took:.1f} s"
    assert listed == [[("lake", [], [], LATE), *OTHERS]] * asks
    assert held.lakehouse.held_most == 1


def test_one_person_whose_listings_the_catalog_holds_never_holds_up_anothers_list(held: Held) -> None:
    held.lakehouse.held_bearers = {"alice"}
    for _ in range(registry.SURVEYS_PER_SOURCE + 1):
        held.listed("alice")

    assert held.listed("bob", whole=True) == [("lake", ["lake~acme$corpus"], [], None), *OTHERS]


def _abandon(held: Held, walks: int) -> list[tuple[str, list[str], list[object], str | None]]:
    """``walks`` lists of the lakehouse whose listings never return, the registry's clock moved past each one's slot."""
    late = []
    for _ in range(walks):
        late.append(held.listed()[0])
        held.clock.now += DEADLINE_S + registry.SLOT_GRACE_S + 1
    return late


def test_a_listing_that_never_returns_gives_its_slot_back_and_the_source_lists_once_its_catalog_answers(held: Held) -> None:
    """Listings that never return: each walk gives its slot back once the registry's clock passes its deadline and
    grace, and once the catalog answers new listings the source is listed again, the held ones still held."""
    walks = registry.ABANDONED_PER_SOURCE - 1

    late = _abandon(held, walks)
    held.lakehouse.hold_listings = None

    assert late == [("lake", [], [], LATE)] * walks
    assert held.listed(whole=True) == [("lake", ["lake~acme$corpus"], [], None), *OTHERS]
    assert held.lakehouse.held_now == walks


def _listed_once_it_answers(held: Held) -> Listing:
    """The lakehouse's list once its abandoned walks have ended, which they do soon after their listings are let go."""
    give_up = time.monotonic() + SLACK_S * 5
    while (listed := held.listed(whole=True))[0][3] == registry.NOT_ANSWERING and time.monotonic() < give_up:
        continue
    return listed


def test_a_source_holding_as_many_abandoned_walks_as_it_may_is_asked_nothing_until_one_ends_and_says_so_in_the_log(
    held: Held, caplog: pytest.LogCaptureFixture
) -> None:
    """Each abandoned walk is a warning naming its source and the count, and reaching the cap one more; a list then
    names the source as not answering at once, without waiting its deadline or asking the catalog, and once the held
    listings end the source lists again."""
    caplog.set_level(logging.WARNING, logger="workbench.lancekit.registry")
    release = held.lakehouse.hold_listings
    assert release is not None
    _abandon(held, registry.ABANDONED_PER_SOURCE)

    refused, took = held.timed(whole=True)
    held.listed(whole=True)
    asked = held.lakehouse.held_now
    release.set()
    held.lakehouse.hold_listings = None
    warned = [record.getMessage() for record in caplog.records if record.name == "workbench.lancekit.registry" and record.levelno == logging.WARNING]

    assert (refused[0], asked) == (("lake", [], [], registry.NOT_ANSWERING), registry.ABANDONED_PER_SOURCE)
    assert took < SLACK_S, f"a source asked nothing was waited for {took:.1f} s"
    assert warned == [
        *(
            f"source lake: a walk of it is still waiting on its catalog {registry.SLOT_GRACE_S:g} s past its deadline and is abandoned; {n} abandoned now"
            for n in range(1, registry.ABANDONED_PER_SOURCE + 1)
        ),
        f"source lake: {registry.ABANDONED_PER_SOURCE} abandoned walks still wait on its catalog; it is asked nothing until one of them ends",
    ]
    assert _listed_once_it_answers(held) == [("lake", ["lake~acme$corpus"], [], None), *OTHERS]


def test_a_list_joining_its_own_walk_past_that_walks_deadline_answers_it_at_once(held: Held) -> None:
    held.listed()
    held.clock.now += DEADLINE_S + 1

    listed, took = held.timed(whole=True)

    assert took < SLACK_S, f"a walk past its deadline was waited for {took:.1f} s"
    assert listed == [("lake", [], [], LATE), *OTHERS]


def test_a_walk_cut_by_its_deadline_lists_what_it_found_by_then(held: Held) -> None:
    held.lakehouse.held_paths = re.compile(r"/v1/namespace/acme\$corpus/list")

    assert held.listed() == [("lake", ["lake~acme$corpus"], [], LATE), *OTHERS]


def test_a_source_walked_for_as_many_people_as_it_may_tells_the_next_to_try_again_and_lists_once_a_walk_ends(held: Held) -> None:
    """As many people as a source may be walked for hold its slots; the next is told to try again in a moment, and a
    list of theirs waiting for a slot takes one once the held walks end."""
    release = held.lakehouse.hold_listings
    assert release is not None
    people = [f"person-{n}" for n in range(registry.SURVEYS_PER_SOURCE)]
    with ThreadPoolExecutor(max_workers=len(people)) as pool:
        holding = list(pool.map(lambda who: held.listed(who)[0], people))
    refused = held.listed("ida")[0]
    with ThreadPoolExecutor(max_workers=1) as pool:
        waiting = pool.submit(held.listed, "ida", whole=True)
        held.lakehouse.hold_listings = None
        release.set()
        listed = waiting.result()

    assert holding == [("lake", [], [], LATE)] * len(people)
    assert refused == ("lake", [], [], registry.STILL_WAITING)
    assert listed == [("lake", ["lake~acme$corpus"], [], None), *OTHERS]
