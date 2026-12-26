"""A table opened for one person is never served on another person's credential, and each call carries its own trace.

The registry reads a dataset through a namespace client that presents the person's own token for the lakehouse, which
the service exchanged for them at the identity provider (RFC 8693), and the catalog vends that person's store credential
on DescribeTable. So what it caches (the handle, its client, its opens) is keyed on the person, and a token exchanged for
one person is never presented for another: a second person is answered on their own exchanged token by the catalog and
signs on their own vended key at the store, which refuses a key it did not admit.

Driven over real sockets, because pylance's REST and S3 clients are Rust: what the identity provider, the catalog and the
store receive is observable only at a server (``tests.identity``, ``tests.vending_catalog``).
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path

import pyarrow as pa
import pytest
from opentelemetry import trace
from opentelemetry.trace import NonRecordingSpan, SpanContext, TraceFlags

from tests.identity import CLIENT_ID, CLIENT_SECRET, LAKEHOUSE_AUDIENCE, BrowserKey, Provider, remember_verified
from tests.media_catalog import lakehouse_rest, write_table
from tests.vending_catalog import BUCKET, REGION, VendingCatalog, keyed_store, vend
from workbench.exceptions import ForbiddenError
from workbench.governed.token_exchange import LakehouseCaller, LakehouseTokens
from workbench.lancekit.registry import DatasetRegistry
from workbench.media.config import MediaSettings
from workbench.source_keys import without_a_credential


_DESCRIPTOR = {"identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"}, "search": {"row_table": "chunks"}}
_ROWS = pa.table({"doc_id": ["a", "b"]}, schema=pa.schema([("doc_id", pa.string())], metadata={b"lance_media.descriptor": json.dumps(_DESCRIPTOR).encode()}))


def _registry(catalog: VendingCatalog, monkeypatch: pytest.MonkeyPatch) -> DatasetRegistry:
    return DatasetRegistry(MediaSettings.model_validate({**lakehouse_rest(catalog.url)}))


def _caller(token: str) -> LakehouseCaller:
    return LakehouseCaller(subject=f"keycloak~{token}", token=lambda: token)


def test_a_token_exchanged_for_one_person_is_never_presented_for_another(monkeypatch: pytest.MonkeyPatch, oidc_provider: Provider, tmp_path: Path) -> None:
    secret = tmp_path / "client-secret"
    secret.write_text(CLIENT_SECRET)
    tokens = LakehouseTokens(issuer=oidc_provider.issuer, audience=LAKEHOUSE_AUDIENCE, client_id=CLIENT_ID, client_secret_file=str(secret))
    for person in ("a", "b"):
        remember_verified(tokens, f"keycloak~{person}", oidc_provider.mint(person, jkt=BrowserKey().jkt))
    exchanged = {person: tokens.for_person(f"keycloak~{person}") for person in ("a", "b")}
    people = {person: LakehouseCaller(subject=f"keycloak~{person}", token=lambda p=person: tokens.for_person(f"keycloak~{p}")) for person in ("a", "b")}

    with keyed_store({"KEY-OF-A"}, _ROWS) as (store, location):
        catalog = VendingCatalog(location, {exchanged["a"]: vend(store.url, "KEY-OF-A"), exchanged["b"]: vend(store.url, "KEY-OF-B")})
        registry = _registry(catalog, monkeypatch)
        assert registry.get("lake~wh$ns", people["a"]).dataset("chunks").count_rows() == 2
        catalog.calls.clear()
        store.keys.clear()

        # The store refuses B's own key; served A's open, A's session, A's token or A's key, B would read the two rows.
        with pytest.raises((OSError, ValueError), match="403 Forbidden"):
            registry.get("lake~wh$ns", people["b"]).dataset("chunks").count_rows()

        catalog.close()
    assert {bearer for _op, bearer, _trace in catalog.calls} == {f"Bearer {exchanged['b']}"}
    assert set(store.keys) == {"KEY-OF-B"}
    # One exchange per person, each of that person's own workbench token, and none since: the cache answered the reads.
    assert [(r["grant_type"], r["subject_token"].count("."), r["audience"]) for r in oidc_provider.requests] == [
        ("urn:ietf:params:oauth:grant-type:token-exchange", 2, LAKEHOUSE_AUDIENCE)
    ] * 2


def test_each_catalog_call_carries_the_trace_context_it_was_made_in(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    catalog = VendingCatalog(write_table(tmp_path, ["wh", "ns", "chunks"], _ROWS).uri, {"caller-a": {}})
    handle = _registry(catalog, monkeypatch).get("lake~wh$ns", _caller("caller-a"))
    catalog.calls.clear()
    spans = [SpanContext(trace_id=trace_id, span_id=0x1, is_remote=False, trace_flags=TraceFlags(TraceFlags.SAMPLED)) for trace_id in (0xA1, 0xB2)]

    for span in spans:
        with trace.use_span(NonRecordingSpan(span)):
            handle.table_identity("chunks")
            # Opened anew, on the threads its catalog calls and Lance's own are made on.
            handle._forget_open("chunks")
            handle.dataset("chunks")

    catalog.close()
    asked = [(operation, traceparent and int(traceparent.split("-")[1], 16)) for operation, _bearer, traceparent in catalog.calls]
    assert [trace_id for _operation, trace_id in asked] == [0xA1] * (len(asked) // 2) + [0xB2] * (len(asked) // 2), asked
    assert len(asked) >= 4


@pytest.fixture
def local_table(tmp_path: Path) -> Iterator[str]:
    yield write_table(tmp_path, ["wh", "ns", "chunks"], _ROWS).uri


def test_a_lakehouse_token_reaches_the_lakehouse_and_another_source_is_read_on_what_git_declares(monkeypatch: pytest.MonkeyPatch) -> None:
    """The person's and the workbench's tokens are addressed to the lakehouse: another REST catalog the deployment
    declares (a lance-namespace source, `workbench.sources`) is sent neither, and what it answers about storage is not
    used either: its tables are read on the storage options git declares, with the workload's own credential (here the
    process environment's key), never on a key the catalog hands out."""
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "KEY-OF-WORKLOAD")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "secret-of-workload")
    with keyed_store({"KEY-OF-LAKE", "KEY-OF-WORKLOAD"}, _ROWS) as (store, location):
        lakehouse = VendingCatalog(location, {"person-token": vend(store.url, "KEY-OF-LAKE")})
        # The other catalog answers any bearer, and hands out a key of its own: neither may be used.
        handed_out = vend(store.url, "KEY-OF-OTHER")
        other = VendingCatalog(location, {"": handed_out, "person-token": handed_out, "service-token": handed_out})
        declared = {"aws_endpoint": store.url, "aws_region": REGION, "allow_http": "true", "client_max_retries": "0"}
        sources = [
            {"kind": "sjobod", "name": "lake", "uri": lakehouse.url},
            {"kind": "namespace", "name": "other", "impl": "rest", "properties": {"uri": other.url}, "storage": declared, "locations": [f"s3://{BUCKET}/"]},
        ]
        registry = DatasetRegistry(MediaSettings.model_validate({"WORKBENCH_SOURCES": sources}))
        caller = LakehouseCaller(subject="keycloak~person", token=lambda: "person-token", service=lambda: "service-token", admitted=frozenset({"other"}))
        try:
            rows = registry.get("lake~wh$ns", caller).dataset("chunks").count_rows()
            store.keys.clear()
            rows_other = registry.get("other~wh$ns", caller).dataset("chunks").count_rows()
        finally:
            lakehouse.close()
            other.close()

    assert (rows, rows_other) == (2, 2)
    assert ({bearer for _op, bearer, _trace in lakehouse.calls}, {bearer for _op, bearer, _trace in other.calls}) == ({"Bearer person-token"}, {None})
    assert set(store.keys) == {"KEY-OF-WORKLOAD"}


def test_a_public_store_is_read_unsigned_and_no_machine_is_asked_for_a_credential(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """A source declared to be read unsigned asks nobody for a credential: the machine's metadata service, which Lance's
    chain asks last and which off AWS never answers, costs every open a second."""
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_EC2_METADATA_DISABLED"):
        monkeypatch.delenv(name, raising=False)
    for name in ("AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE"):
        monkeypatch.setenv(name, str(tmp_path / "none"))
    with keyed_store({None}, _ROWS) as (store, location):
        monkeypatch.setenv("AWS_EC2_METADATA_SERVICE_ENDPOINT", store.url)
        declared = {"aws_endpoint": store.url, "aws_region": REGION, "allow_http": "true", "client_max_retries": "0", "aws_skip_signature": "true"}
        sources = [{"kind": "tables", "name": "public", "uri": location, "storage": declared}]
        registry = DatasetRegistry(MediaSettings.model_validate({"WORKBENCH_SOURCES": sources}))
        rows = registry.get("public~", LakehouseCaller(subject="keycloak~person", admitted=frozenset({"public"}))).dataset("chunks").count_rows()

    assert (rows, set(store.keys)) == (2, {None})
    assert [path for path in store.paths if path.startswith("/latest/")] == []


@pytest.mark.parametrize(
    ("declared", "named"),
    [
        ({"base_1.aws_skip_signature": "true", "base_2.aws_region": "eu-north-1"}, {"base_1.aws_provider_scheme": "ecs"}),
        ({"base_1.skip_signature": "true", "base_1.aws_provider_scheme": "irsa"}, {}),
        ({"base_1.skip_signature": "true", "aws_provider_scheme": "irsa"}, {}),
        ({"aws_skip_signature": "true", "base_1.aws_skip_signature": "false"}, {}),
    ],
    ids=["an unsigned base", "a base that names its provider", "a source that names every base's", "a signed base of an unsigned source"],
)
def test_a_provider_is_named_for_what_is_read_unsigned_and_for_nothing_signed(declared: dict[str, str], named: dict[str, str]) -> None:
    assert without_a_credential(declared) == declared | named


def test_a_table_another_source_places_outside_its_declared_locations_is_refused(local_table: str) -> None:
    """A catalog that is not a lakehouse is trusted for listing, not for where its tables lie: one it describes at a
    location under none of the source's declared ``locations`` is refused before Lance reads anything there."""
    catalog = VendingCatalog(local_table, {"": {}})
    sources = [{"kind": "namespace", "name": "other", "impl": "rest", "properties": {"uri": catalog.url}, "locations": ["s3://elsewhere/"]}]
    registry = DatasetRegistry(MediaSettings.model_validate({"WORKBENCH_SOURCES": sources}))
    try:
        with pytest.raises(ForbiddenError, match="outside the ones it is declared to read"):
            registry.get("other~wh$ns", LakehouseCaller(subject="keycloak~person", admitted=frozenset({"other"}))).dataset("chunks")
    finally:
        catalog.close()
