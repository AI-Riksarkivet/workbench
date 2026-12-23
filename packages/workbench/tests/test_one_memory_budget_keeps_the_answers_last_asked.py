"""A pod's kept answers share one memory budget (`workbench.lancekit.answers.Answers`): the least recently asked are
dropped to make room, an answer larger than half the budget is served and never kept (and drops nothing on its way),
and a budget of 0 keeps none. Each answer is built once however many threads ask for it while it is built, kept or not,
and its failure reaches each of them once and is not kept; a cold build of one answer never holds up another (a large
knowledge graph takes seconds to read and build)."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

from hypothesis import given
from hypothesis import strategies as st

from workbench.lancekit.answers import AnswerKey, Answers, TableRead, request_digest


#: A fixed wait on purpose: the time the callers submitted are given to reach the build in flight before it is let
#: finish. A caller waiting on another's build blocks in that build's future, which no event marks, so the only proof
#: that they shared one build is that it was held open while they arrived; a build is held on an event, never a sleep.
JOIN_WINDOW = 0.2


def _key(name: str) -> AnswerKey:
    return AnswerKey(dataset="d", reads=(), request=name)


def test_the_budget_keeps_the_answers_last_asked_and_builds_each_once() -> None:
    answers = Answers(300)
    for name in ("a", "b", "c"):
        answers.get_or_build(_key(name), lambda: b"x" * 100, len)
    answers.get_or_build(_key("a"), lambda: b"rebuilt", len)  # asked again: the most recent now
    answers.get_or_build(_key("d"), lambda: b"x" * 100, len)  # room is made by dropping `b`, the least recent
    past_half = answers.get_or_build(_key("past half"), lambda: b"x" * 151, len)  # within the budget, past half of it
    oversized = answers.get_or_build(_key("huge"), lambda: b"x" * 1000, len)

    kept = {name: answers.get(_key(name)) is not None for name in ("a", "b", "c", "d", "past half", "huge")}
    held_a, held_bytes = answers.get(_key("a")), answers.size
    builds: list[int] = []
    building, release = threading.Event(), threading.Event()

    def held() -> bytes:
        builds.append(1)
        building.set()
        release.wait(timeout=10)
        return b"y"

    with ThreadPoolExecutor(max_workers=9) as pool:
        herd = [pool.submit(answers.get_or_build, _key("cold"), held, len) for _ in range(8)]
        building.wait(timeout=10)
        asked = pool.submit(answers.get_or_build, _key("other"), lambda: b"z", len)
        other = asked.result(timeout=5)  # answered while the cold build is still held, or a TimeoutError
        time.sleep(JOIN_WINDOW)
        release.set()
        cold = [future.result() for future in herd]
    cold_builds = len(builds)
    none_kept = Answers(0)
    release.clear()
    with ThreadPoolExecutor(max_workers=4) as pool:
        waiting = [pool.submit(none_kept.get_or_build, _key("a"), held, len) for _ in range(4)]
        time.sleep(JOIN_WINDOW)
        release.set()
        unkept = [future.result() for future in waiting]
    failures: list[int] = []
    release.clear()

    def failing() -> bytes:
        failures.append(1)
        release.wait(timeout=10)
        raise RuntimeError("the store is down")

    with ThreadPoolExecutor(max_workers=4) as pool:
        waiting = [pool.submit(answers.get_or_build, _key("down"), failing, len) for _ in range(4)]
        time.sleep(JOIN_WINDOW)
        release.set()
        failed = [future.exception() for future in waiting]
    again = answers.get_or_build(_key("down"), lambda: b"up", len)

    assert kept == {"a": True, "b": False, "c": True, "d": True, "past half": False, "huge": False}
    assert (held_a, held_bytes, len(past_half), len(oversized)) == (b"x" * 100, 300, 151, 1000)
    assert (cold, cold_builds) == ([b"y"] * 8, 1)
    assert other == b"z"
    assert (none_kept.get(_key("a")), none_kept.size) == (None, 0)
    assert (unkept, len(builds)) == ([b"y"] * 4, 2)
    assert ([type(exc) for exc in failed], len(failures), again) == ([RuntimeError] * 4, 1, b"up")


#: One read of an answer: the tables it read at their versions, and the columns it asked for.
_reads = st.lists(
    st.builds(
        TableRead,
        table=st.sampled_from(["lake~acme$pages", "lake~acme$chunks", "archive~field$pages"]),
        location=st.sampled_from(["/catalog/pages.lance", "s3://bucket/chunks.lance"]),
        version=st.integers(min_value=1, max_value=2**40),
        committed=st.sampled_from(["2026-12-01 10:00:00", "2026-12-01 10:00:01"]),
    ),
    min_size=1,
    max_size=3,
    unique_by=lambda read: read.table,
)
_columns = st.lists(st.text(min_size=1, max_size=8), min_size=1, max_size=4, unique=True)


def _keyed(reads: list[TableRead], columns: list[str]) -> AnswerKey:
    """The key an answer read from ``reads`` for ``columns`` is kept under, as `keyed_reads` makes it."""
    return AnswerKey(dataset='["lake","acme","pages"]', reads=tuple(reads), request=request_digest(None, columns))


@given(reads=_reads, columns=_columns, data=st.data())
def test_an_answer_read_at_another_version_or_for_other_columns_is_never_served_anothers_answer(
    reads: list[TableRead], columns: list[str], data: st.DataObject
) -> None:
    moved = data.draw(st.integers(min_value=0, max_value=len(reads) - 1))
    other_version = [read.model_copy(update={"version": read.version + data.draw(st.integers(1, 10))}) if i == moved else read for i, read in enumerate(reads)]
    other_columns = data.draw(_columns.filter(lambda picked: picked != columns))
    answers = Answers(1 << 20)
    answers.get_or_build(_keyed(reads, columns), lambda: b"first", len)

    served = [answers.get(_keyed(other_version, columns)), answers.get(_keyed(reads, other_columns))]

    assert served == [None, None]
    assert len({_keyed(reads, columns).etag, _keyed(other_version, columns).etag, _keyed(reads, other_columns).etag}) == 3


@given(reads=_reads, columns=_columns)
def test_the_same_read_again_is_served_the_answer_kept_under_the_same_tag(reads: list[TableRead], columns: list[str]) -> None:
    """The pair of the one above: a key that never matched anything would never share one, and keep nothing either."""
    answers = Answers(1 << 20)
    answers.get_or_build(_keyed(reads, columns), lambda: b"first", len)
    again = [read.model_copy() for read in reads], list(columns)

    served = answers.get(_keyed(*again))

    assert (served, _keyed(*again).etag) == (b"first", _keyed(reads, columns).etag)
