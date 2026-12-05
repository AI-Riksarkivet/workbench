"""A pod's kept answers share one memory budget (`workbench.lancekit.answers.Answers`): the least recently asked are
dropped to make room, an answer larger than the whole budget is served and never kept (and drops nothing on its way),
and a budget of 0 keeps none. Each answer is built once however many threads ask for it while it is built, kept or not,
and its failure reaches each of them once and is not kept; a cold build of one answer never holds up another (a
knowledge graph's engine takes about 20 s to build)."""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

from workbench.lancekit.answers import AnswerKey, Answers


def _key(name: str) -> AnswerKey:
    return AnswerKey(dataset="d", reads=(), request=name)


def test_the_budget_keeps_the_answers_last_asked_and_builds_each_once() -> None:
    answers = Answers(300)
    for name in ("a", "b", "c"):
        answers.get_or_build(_key(name), lambda: b"x" * 100, len)
    answers.get_or_build(_key("a"), lambda: b"rebuilt", len)  # asked again: the most recent now
    answers.get_or_build(_key("d"), lambda: b"x" * 100, len)  # room is made by dropping `b`, the least recent
    oversized = answers.get_or_build(_key("huge"), lambda: b"x" * 1000, len)

    kept = {name: answers.get(_key(name)) is not None for name in ("a", "b", "c", "d", "huge")}
    held_a, held_bytes = answers.get(_key("a")), answers.size
    builds: list[int] = []

    def slow() -> bytes:
        builds.append(1)
        time.sleep(0.5)
        return b"y"

    with ThreadPoolExecutor(max_workers=9) as pool:
        herd = [pool.submit(answers.get_or_build, _key("cold"), slow, len) for _ in range(8)]
        started = time.monotonic()
        other = answers.get_or_build(_key("other"), lambda: b"z", len)
        other_took = time.monotonic() - started
        cold = [future.result() for future in herd]
    cold_builds = len(builds)
    none_kept = Answers(0)
    with ThreadPoolExecutor(max_workers=4) as pool:
        started = time.monotonic()
        unkept = [future.result() for future in [pool.submit(none_kept.get_or_build, _key("a"), slow, len) for _ in range(4)]]
        unkept_took = time.monotonic() - started
    failures: list[int] = []

    def failing() -> bytes:
        failures.append(1)
        time.sleep(0.3)
        raise RuntimeError("the store is down")

    with ThreadPoolExecutor(max_workers=4) as pool:
        failed = [future.exception() for future in [pool.submit(answers.get_or_build, _key("down"), failing, len) for _ in range(4)]]
    again = answers.get_or_build(_key("down"), lambda: b"up", len)

    assert kept == {"a": True, "b": False, "c": True, "d": True, "huge": False}
    assert (held_a, held_bytes, len(oversized)) == (b"x" * 100, 300, 1000)
    assert (cold, cold_builds) == ([b"y"] * 8, 1)
    assert (other, other_took < 0.25) == (b"z", True)
    assert (none_kept.get(_key("a")), none_kept.size) == (None, 0)
    assert (unkept, len(builds), unkept_took < 0.9) == ([b"y"] * 4, 2, True)
    assert ([type(exc) for exc in failed], len(failures), again) == ([RuntimeError] * 4, 1, b"up")
