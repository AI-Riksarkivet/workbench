"""A link `derive` is handed reads the one cell it was signed for, and only until it expires: the parser's reach is one cell
for the link's lifetime, and it holds nothing else to read with.

Driven through the real viewer and `derive` on their sockets (`tests.derive_service`): `derive` reads a cell through the
viewer's signed media door on the link alone, the door every signed read takes (a browser's `<img>` and `<video>` too).
The same signature over the other recording's payload, a signature altered, and a link past its expiry are each refused
by the door on `derive`'s first read, and `derive` answers the door's reason. A person's waveform whose link the door
refuses is answered 403 by the viewer with that reason, not as `derive` being unavailable. The link's own cell, read as
the viewer's pod, is `test_derive_admits_only_the_viewers_pod.py`'s ``the-viewer``.
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import httpx
import pytest
from services.derive.tests.conftest import DATASET

from tests.derive_service import Pair, viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.openbao import WorkbenchStore
from viewer.api.v1.endpoints import derived_views
from viewer.services import signed_media


def _links(pair: Pair) -> dict[str, str]:
    """The viewer's links for both recordings, by document: each a token, ``<payload>.<version>.<signature>``."""
    items = [{"role": "media", "doc_id": doc} for doc in ("light", "heavy")]
    urls = pair.viewer.post("/api/signed-media", json={"dataset": DATASET, "items": items}).json()["urls"]
    return {doc: str(url["url"]).rsplit("/", 1)[1] for doc, url in zip(("light", "heavy"), urls, strict=True)}


def _asked(pair: Pair, link: str) -> httpx.Response:
    headers = {"Authorization": f"Bearer {pair.viewer_token.read_text()}"}
    return httpx.post(f"{pair.derive}/api/v1/peaks", json={"link": link}, headers=headers, timeout=60)


def _another_cells_payload(pair: Pair, monkeypatch: pytest.MonkeyPatch) -> httpx.Response:
    links = _links(pair)
    _payload, version, signature = links["light"].split(".")
    return _asked(pair, f"{links['heavy'].split('.')[0]}.{version}.{signature}")


def _tampered_signature(pair: Pair, monkeypatch: pytest.MonkeyPatch) -> httpx.Response:
    link = _links(pair)["light"]
    return _asked(pair, link[:-2] + ("AA" if not link.endswith("AA") else "BB"))


def _expired(pair: Pair, monkeypatch: pytest.MonkeyPatch) -> httpx.Response:
    link = _links(pair)["light"]
    later = signed_media.now() + 3600
    monkeypatch.setattr(signed_media, "now", lambda: later)
    return _asked(pair, link)


def _expired_through_the_viewer(pair: Pair, monkeypatch: pytest.MonkeyPatch) -> httpx.Response:
    # The viewer signs `derive`'s link already past its expiry, so the door refuses `derive`'s first read.
    monkeypatch.setattr(derived_views, "DERIVE_LINK_SECONDS", -60)
    return pair.viewer.get(f"/api/datasets/{DATASET}/documents/light/peaks")


EXPIRED = "the media door refused this link: the media URL has expired"
MISMATCHED = "the media door refused this link: the media URL's signature does not match"
CASES: dict[str, tuple[Callable[[Pair, pytest.MonkeyPatch], httpx.Response], str]] = {
    "another-cell": (_another_cells_payload, MISMATCHED),
    "tampered-signature": (_tampered_signature, MISMATCHED),
    "expired": (_expired, EXPIRED),
    "expired-through-the-viewer": (_expired_through_the_viewer, EXPIRED),
}


@pytest.mark.parametrize("case", list(CASES))
def test_a_link_reads_no_other_cell_and_nothing_once_expired(
    tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer, recordings: dict[str, object], monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    ask, detail = CASES[case]
    with viewer_and_derive({**recordings, **secret_store.viewer(tmp_path)}, cluster, tmp_path) as pair:
        answer = ask(pair, monkeypatch)

    assert (answer.status_code, answer.headers["content-type"], answer.json()["detail"]) == (403, "application/problem+json", detail)
