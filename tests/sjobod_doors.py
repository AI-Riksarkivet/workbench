"""What a stand-in lakehouse holds every request it serves to: a door and headers `docs/sjobod/used-doors.json` declares.

The contract check (`scripts/sjobod_contract.py`) fails when a door the workbench uses changes in the lakehouse, and it
knows which doors those are only from that file. So every stand-in that answers the workbench's lakehouse calls over
HTTP (`tests.stand_in_lakehouse`, `tests.vending_catalog`, the catalog a test serves itself through :class:`DoorLedger`,
and a respx router through :func:`lakehouse_router`) records each request on a door, or with an ``x-sjobod-*`` or
``x-lance-*`` header, the file does not declare, and fails the test that made it when it closes: a call the workbench
starts making is declared, and so checked, before it lands.
"""

from __future__ import annotations

import json
from collections.abc import Generator, Mapping
from contextlib import contextmanager
from functools import cache

import respx

from scripts.sjobod_contract import OPENAPI, VENDORED, UsedDoors, template_of


#: The header prefixes that carry Sjöbod's or Lance's own context, every one of which the workbench must declare.
CONTEXT_PREFIXES = ("x-sjobod-", "x-lance-")


@cache
def _declared() -> UsedDoors:
    return UsedDoors.declared()


@cache
def _spec() -> dict[str, object]:
    return json.loads((VENDORED / OPENAPI).read_text(encoding="utf-8"))


def undeclared(method: str, path: str, headers: Mapping[str, str]) -> list[str]:
    """What of one request (``path`` as it arrived, percent-encoded) `docs/sjobod/used-doors.json` does not declare."""
    found: list[str] = []
    template = template_of(_spec(), method, path)
    if template is None:
        found.append(f"{method.upper()} {path}: no door of the vendored contract")
    elif _declared().door(method, template) is None:
        found.append(f"{method.upper()} {template}: a door docs/sjobod/used-doors.json does not declare")
    terms = set(_declared().terms)
    found.extend(
        f"{method.upper()} {path}: the header {name} docs/sjobod/used-doors.json does not declare"
        for name in (n.lower() for n in headers)
        if name.startswith(CONTEXT_PREFIXES) and name not in terms
    )
    return found


class DoorLedger:
    """The undeclared calls one stand-in served; :meth:`close` fails when there were any."""

    def __init__(self) -> None:
        self.found: list[str] = []

    def record(self, method: str, path: str, headers: Mapping[str, str]) -> None:
        self.found.extend(undeclared(method, path, headers))

    def close(self) -> None:
        if self.found:
            raise AssertionError("the workbench called the lakehouse outside docs/sjobod/used-doors.json:\n  " + "\n  ".join(sorted(set(self.found))))


@contextmanager
def lakehouse_router(*, assert_all_called: bool) -> Generator[respx.MockRouter]:
    """A strict respx router standing in for the lakehouse (every call routed), held to the declared doors when it
    closes."""
    with respx.mock(assert_all_mocked=True, assert_all_called=assert_all_called) as router:
        yield router
        # Read before the router closes, which forgets its calls.
        calls = list(router.calls)
    ledger = DoorLedger()
    for call in calls:
        ledger.record(call.request.method, call.request.url.raw_path.decode("ascii").partition("?")[0], call.request.headers)
    ledger.close()
