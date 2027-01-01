"""A publish's write whose answer was lost is sent again under its key, and the lakehouse answers it from its record.

The publish's unknown-outcome branch, against the real lakehouse rather than the suite's stand-in: the annotator's
transport (`annotator.projects.lakehouse.CatalogPublisher`) writes a table's create as the annotator's own identity, a
token of its ServiceAccount, through a proxy on the loopback that passes the create to the catalog and then answers in
the catalog's place that the commit's outcome is unknown (500, code 18), as a catalog that committed and could not say
so answers. The transport sends the same bytes again under the same `Idempotency-Key`, and the table holds one commit
of the batch, which is the version the transport reports and the one the lakehouse's lineage holds the run of. The key
has a record bound to that request: another request sent under it afterwards is refused (400, code 13), where a create
with no record of its key would be answered as the `exist_ok` create it is.

Every write lands in the run's own scratch tenant: its admin grants the annotator's ServiceAccount writer on the
tenant's media namespace for the run, and the tenant is removed with the table afterwards.
"""

from __future__ import annotations

import asyncio
import http.server
import json
import re
import threading
import uuid
from collections.abc import Generator, Iterator
from contextlib import contextmanager

import httpx
import lakehouse_doors
import lance
import pytest
from lakehouse_doors import CATALOG, Identity, Tenant, ok
from pydantic import BaseModel

from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA
from annotator.projects.saga import PublishRun
from tests.published import body_of


pytestmark = [
    pytest.mark.e2e,
    pytest.mark.annotator,
    pytest.mark.skipif(not all(lakehouse_doors.SIGN_IN.values()), reason="run by `make dev-live-suite`, which names every LANCE_E2E_* value it needs"),
]

#: The request headers the proxy does not pass on: the connection's own, which its client sets again.
HOP_BY_HOP = frozenset({"host", "content-length", "connection", "transfer-encoding", "keep-alive"})
IDEMPOTENCY_KEY = "idempotency-key"
CREATE = re.compile(r"/v1/table/[^/]+/create")


class Create(BaseModel):
    """One table create the proxy passed on: where it went, the headers it carried, its body and the catalog's status."""

    path: str
    headers: dict[str, str]
    body: bytes
    status: int


class LosesTheFirstCreatesAnswer:
    """A proxy to the catalog that passes every request on and answers the first table create's, once the catalog has
    answered it, with the spec's unknown outcome (500, code 18) instead."""

    def __init__(self) -> None:
        self.creates: list[Create] = []
        proxy = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def _pass_on(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else None
                headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
                with httpx.Client(timeout=120) as client:
                    answer = client.request(self.command, f"{CATALOG}{self.path}", content=body, headers=headers)
                status, content, kind = answer.status_code, answer.content, answer.headers.get("content-type", "application/json")
                if self.command == "POST" and CREATE.fullmatch(self.path.partition("?")[0]):
                    proxy.creates.append(Create(path=self.path, headers=headers, body=body or b"", status=status))
                    if len(proxy.creates) == 1:
                        status, kind = 500, "application/json"
                        content = json.dumps({"error": "the commit's outcome is unknown", "code": 18}).encode()
                self.send_response(status)
                self.send_header("content-type", kind)
                self.send_header("content-length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)

            do_GET = do_POST = _pass_on  # noqa: N815 - the stdlib's handler names

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - the stdlib's parameter name
                return None

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"

    @contextmanager
    def serving(self) -> Generator[str]:
        threading.Thread(target=self._server.serve_forever, daemon=True).start()
        try:
            yield self.url
        finally:
            self._server.shutdown()


@pytest.fixture(scope="module")
def tenant() -> Iterator[Tenant]:
    yield from lakehouse_doors.provisioned("lost", grants=())


def test_a_create_whose_answer_was_lost_is_answered_from_the_lakehouses_record_and_lands_once(tenant: Tenant) -> None:
    workbench = Identity.workbench()
    ok(tenant.admin.http.post(f"{CATALOG}/management/v1/namespace/{tenant.media}/access/grant", json={"user": workbench.principal, "relation": "writer"}))
    table_id = f"{tenant.media}$labels"
    tenant.tables.append(table_id)
    rows = [
        dict.fromkeys(PUBLISHED_LABELS_SCHEMA.names)
        | {"project_id": "p1", "task_id": f"t{i}", "shape_type": "bbox", "polygon": [], "item_keys": [], "attributes": "{}", "links": "[]", "difficult": False}
        for i in range(2)
    ]
    run = PublishRun(run_id=str(uuid.uuid4()))
    proxy = LosesTheFirstCreatesAnswer()

    with proxy.serving() as url:
        publisher = CatalogPublisher(url, source="lake", session=lance.Session(), token=lambda: workbench.bearer)
        version = asyncio.run(publisher.write_batch(table_id, body_of(rows, {}), create=True, key=str(uuid.uuid4()), run=run))

    first = proxy.creates[0]
    another = httpx.post(f"{CATALOG}{first.path}", content=body_of(rows[:1], {}), headers=first.headers, timeout=120)

    dataset = lance.dataset(namespace_client=workbench.namespace(), table_id=table_id.split("$"))
    provenance = ok(workbench.http.get(f"{CATALOG}/management/v1/table/{table_id}/provenance", params={"version": version}))
    sent = [(c.status, c.headers[IDEMPOTENCY_KEY], c.body) for c in proxy.creates]
    assert sent == [(200, first.headers[IDEMPOTENCY_KEY], first.body)] * 2
    assert ([v["version"] for v in dataset.versions()], dataset.count_rows()) == ([version], 2)
    assert (another.status_code, another.json().get("code")) == (400, 13), another.text
    assert provenance["run_id"] == run.run_id
